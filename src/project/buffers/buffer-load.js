"use strict";

const TextBuffer = require("../../buffer/text-buffer");
const waitWithSignal = require("../../base/wait-with-signal");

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
    this.#preparing.get(buffer)?.#claim(opening);
    return Promise.resolve(buffer);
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
    if (!this.#owned) BufferLoad.#preparing.set(buffer, this);
  }

  resolve(buffer) {
    this.remove();
    this.#result.resolve(buffer);
  }

  reject(error) {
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

async function buildBuffer(project, absoluteFilePath, opening) {
  const loads = project.loadPromisesByPath;
  let load;
  const isCurrent = () =>
    project.isAlive() && project.loadPromisesByPath === loads && !load?.signal.aborted;
  const cancellationError = (cause) =>
    Object.assign(new Error("Project buffer load was cancelled", { cause }), {
      code: "ABORT_ERR",
    });
  if (!isCurrent()) throw cancellationError();

  const publishBuffer = (buffer) => {
    let disposed = false;
    const assertCurrent = (cause) => {
      if (isCurrent()) return;
      const error = cancellationError(cause);
      if (!disposed && !buffer.isDestroyed()) {
        disposed = true;
        let cleanupFailure;
        try {
          buffer.destroy();
        } catch (cleanupError) {
          cleanupFailure = cleanupError;
        }
        if (cleanupFailure) {
          throw new AggregateError(
            [error, cleanupFailure],
            "Unable to dispose a cancelled buffer",
            {
              cause: error,
            },
          );
        }
      }
      throw error;
    };
    try {
      assertCurrent();
      return project.addBuffer(buffer, {}, assertCurrent);
    } catch (error) {
      if (error?.code !== "ABORT_ERR" && error?.errors?.[0]?.code !== "ABORT_ERR") {
        assertCurrent(error);
      }
      throw error;
    }
  };

  const existing = absoluteFilePath == null ? null : loads[absoluteFilePath];
  if (existing) return existing.join(opening);

  // Share the slot before starting I/O, including reentrant opens from
  // file providers. Untitled buffers have no shared path.
  load = new BufferLoad(() => {
    if (loads[absoluteFilePath] === load) delete loads[absoluteFilePath];
  });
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
    } catch (error) {
      buffer?.destroy();
      throw isCurrent() ? error : cancellationError(error);
    }
    if (!buffer) {
      if (!isCurrent()) throw cancellationError();
      buffer = new TextBuffer({ fileWatchClient: project.fileWatchClient });
    }
    load.preparing(buffer);
    return publishBuffer(buffer);
  };
  start().then(
    (buffer) => load.resolve(buffer),
    (error) => load.reject(error),
  );
  return result;
}

module.exports = { BufferLoad, BufferOpening, buildBuffer };
