"use strict";

const TextBuffer = require("../../buffer/text-buffer");
const waitWithSignal = require("../../base/wait-with-signal");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

class BufferOpening {
  constructor(signal) {
    this.signal = signal;
  }

  release() {
    const load = this.load;
    this.load = null;
    load?.release();
  }
}

// The read belongs to all concurrent opens of the same path. An editor
// claims it until its factory has retained the buffer. Direct project reads
// own their result independently, even without an editor.
class BufferLoad {
  static #preparing = new WeakMap();

  #controller = new AbortController();
  #result = Promise.withResolvers();
  #opens = 0;
  #owned = false;
  #buffer;

  constructor(remove) {
    this.remove = remove;
  }

  get signal() {
    return this.#controller.signal;
  }

  static claimExisting(buffer, opening) {
    // The path is indexed before grammar registration finishes. A reentrant
    // open must also see its failure, even for a direct project read.
    return this.#preparing.get(buffer)?.join(opening) ?? Promise.resolve(buffer);
  }

  #claim(opening) {
    if (!(opening instanceof BufferOpening)) {
      this.#owned = true;
      return;
    }
    this.#opens++;
    opening.load = this;
  }

  join(opening) {
    this.#claim(opening);
    if (!(opening instanceof BufferOpening)) return this.#result.promise;
    return waitWithSignal(this.#result.promise, opening.signal, () => {
      // Detach the last reader before an abort listener can retry. If
      // publication has begun, the editor factory's finally owns cleanup.
      if (!this.#buffer) opening.release();
    });
  }

  // Register before grammar assignment and did-add-buffer observers can
  // synchronously start a second open of this buffer.
  preparing(buffer) {
    this.#buffer = buffer;
    BufferLoad.#preparing.set(buffer, this);
  }

  resolve(buffer) {
    if (this.#owned) BufferLoad.#preparing.delete(buffer);
    this.remove();
    this.#result.resolve(buffer);
  }

  reject(error) {
    if (this.#buffer) BufferLoad.#preparing.delete(this.#buffer);
    this.remove();
    this.#result.reject(error);
  }

  cancel() {
    // A listener can immediately open the same path again.
    this.remove();
    this.#controller.abort();
  }

  release() {
    if (--this.#opens !== 0) return;
    const buffer = this.#buffer;
    if (buffer) BufferLoad.#preparing.delete(buffer);
    if (this.#owned) return;
    if (!buffer) {
      this.cancel();
    } else if (
      !buffer.isDestroyed() &&
      !buffer.isRetained() &&
      buffer.getFileState() === "unmodified"
    ) {
      buffer.destroy();
    }
  }
}

function cancellationError(cause) {
  return Object.assign(new Error("Project buffer load was cancelled", { cause }), {
    code: "ABORT_ERR",
  });
}

// Even synchronous grammar assignment can reset the project before a buffer
// is published. Both loading paths belong to the generation that started them.
function guardBufferLoad(project, signal) {
  const loads = project.loadPromisesByPath;
  const isCurrent = () =>
    project.isAlive() && project.loadPromisesByPath === loads && !signal?.aborted;
  const assertCurrent = () => {
    if (!isCurrent()) throw cancellationError();
  };
  assertCurrent();
  return {
    assertCurrent,
    fail(buffer, error) {
      const cancelled = !isCurrent();
      if (cancelled && error?.code !== "ABORT_ERR" && error?.errors?.[0]?.code !== "ABORT_ERR")
        error = cancellationError(error);
      if (!buffer || buffer.isDestroyed()) throw error;
      // Only a loader owns an unpublished buffer. An addBuffer caller can
      // retry with its own instance, and a listener may have retained a draft.
      if (!cancelled && (project.bufferIndex.entries.has(buffer) || buffer.isRetained()))
        throw error;
      const failures = [error];
      captureLifecycleError(failures, () => buffer.destroy());
      throwLifecycleErrors(failures, "Unable to dispose a failed project buffer load");
    },
  };
}

function buildBufferSync(project, absoluteFilePath) {
  const guard = guardBufferLoad(project);
  const options = { fileWatchClient: project.fileWatchClient };
  const buffer =
    absoluteFilePath == null
      ? new TextBuffer(options)
      : TextBuffer.loadSync(absoluteFilePath, options);
  try {
    return project.addBuffer(buffer, {}, guard.assertCurrent);
  } catch (error) {
    guard.fail(buffer, error);
  }
}

async function buildBuffer(project, absoluteFilePath, opening) {
  const loads = project.loadPromisesByPath;
  const existing = absoluteFilePath == null ? null : loads[absoluteFilePath];
  if (existing) return existing.join(opening);

  // Share the slot before starting I/O, including reentrant opens from
  // file providers. Untitled buffers have no shared path.
  const load = new BufferLoad(() => {
    if (loads[absoluteFilePath] === load) delete loads[absoluteFilePath];
  });
  const guard = guardBufferLoad(project, load.signal);
  if (absoluteFilePath != null) loads[absoluteFilePath] = load;
  const result = load.join(opening);
  const start = async () => {
    let buffer;
    try {
      if (absoluteFilePath != null) {
        buffer = await TextBuffer.load(absoluteFilePath, {
          fileWatchClient: project.fileWatchClient,
          signal: load.signal,
          initialFileSize: opening?.initialFileSize,
        });
      }
      const startup = project.packageManager.getPendingInitialActivation();
      if (startup) await waitWithSignal(startup, load.signal, () => undefined);
      guard.assertCurrent();
      buffer ??= new TextBuffer({ fileWatchClient: project.fileWatchClient });
      load.preparing(buffer);
      return project.addBuffer(buffer, {}, guard.assertCurrent);
    } catch (error) {
      // A destruction observer may immediately retry the same path.
      load.remove();
      guard.fail(buffer, error);
    }
  };
  start().then(
    (buffer) => load.resolve(buffer),
    (error) => load.reject(error),
  );
  return result;
}

module.exports = { BufferLoad, BufferOpening, buildBuffer, buildBufferSync };
