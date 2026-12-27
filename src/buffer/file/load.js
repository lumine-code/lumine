const File = require("./buffer-file");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { patchFromChanges } = require("../text-changes");
const { traverse, traversal } = require("../../text/point-arithmetic");
const { ChangeEvent, indexForPatchPoint } = require("../change-event");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

function textChangesOnlyPatch(patch) {
  if (!patch || patch.getChangeCount() === 0) return patch;
  // A file load can invert an edit and rollback into an identical replacement.
  // Applying that replacement to marker layers would still move their ranges.
  const changes = patch.getChanges();
  const textChanges = changes.filter((change) =>
    change.oldTextSource && change.newTextSource
      ? !change.oldTextSource.equals(change.newTextSource)
      : change.oldText !== change.newText,
  );
  return textChanges.length === changes.length ? patch : patchFromChanges(textChanges);
}

// Both readers call prepare immediately before replacing the store and publish
// immediately afterwards. No await can expose a new store with old markers.
function createLoad(owner, options) {
  const file = owner.file;
  const filePath = file.getPath();
  const pathRevision = owner.getPathRevision();
  const encoding = options.encoding ?? owner.getEncoding();
  const generation = owner.fileOperations.invalidate();
  const isCurrent = () =>
    owner.fileOperations.generation === generation &&
    owner.file === file &&
    owner.getPath() === filePath &&
    owner.getPathRevision() === pathRevision &&
    !owner.isDestroyed() &&
    !options.signal?.aborted &&
    (options.textRevision == null || owner.getTextRevision() === options.textRevision);

  let patch;
  let checkpoint = null;
  let changesText = false;
  let reading = true;
  let committed = false;
  const failures = [];

  function stillApplies(revision) {
    if (isCurrent() && revision === owner.getTextRevision()) return true;
    throwLifecycleErrors(failures, "An observer failed while the reload was superseded.");
    return false;
  }

  function prepare(_percent, candidate) {
    if (candidate === undefined) return isCurrent();
    reading = false;
    if (!isCurrent()) return false;
    patch = textChangesOnlyPatch(candidate);
    changesText = patch === null || patch.getChangeCount() > 0;
    // A live editor can acquire a file after construction. Only the static
    // factories load into a private buffer that cannot yet have observers.
    if (options.initial || (!changesText && !options.discardChanges)) return true;

    const revision = owner.getTextRevision();
    // These are notifications, not cancellation hooks. Finish publishing an
    // accepted patch before reporting an observer error to the caller.
    captureLifecycleError(failures, () => owner.emitter.emit("will-reload"));
    // A listener can replace the file, edit the document, destroy the buffer
    // or start another load. The patch still describes the original text.
    if (!stillApplies(revision)) return false;
    if (!changesText) return true;
    const previouslyEmitted = owner._emittedWillChangeEvent;
    try {
      captureLifecycleError(failures, () => owner.emitWillChangeEvent());
      if (!stillApplies(revision)) {
        owner._emittedWillChangeEvent = previouslyEmitted;
        return false;
      }
      if (!options.clearHistory) {
        checkpoint = owner.historyProvider.createCheckpoint({
          markers: owner.createMarkerSnapshot(),
          isBarrier: true,
        });
      }
      return true;
    } catch (error) {
      owner._emittedWillChangeEvent = previouslyEmitted;
      throw error;
    }
  }

  function publish(decodingErrors) {
    committed = true;
    if (file instanceof File) owner.didHaveFileOnDisk = true;
    if (changesText) owner._textRevision++;
    owner.recordLoadedDecoding(filePath, encoding, decodingErrors);
    const encodingChanged = options.encoding != null && encoding !== owner.getEncoding();
    if (encodingChanged) owner.encoding = encoding;
    if (options.encoding != null) {
      owner.historyProvider.clearUndoStack();
      owner.historyProvider.clearRedoStack();
    }
    captureLifecycleError(failures, () => finishLoading(owner, checkpoint, patch, options));
    if (encodingChanged && owner.file === file && owner.getEncoding() === encoding) {
      captureLifecycleError(failures, () => file.setEncoding?.(encoding));
      captureLifecycleError(failures, () => owner.emitter.emit("did-change-encoding", encoding));
    }
    throwLifecycleErrors(failures, "The file was reloaded but observers failed.");
  }

  function handleError(error) {
    // An observer can also throw ENOENT. Only a failed read means the file
    // vanished, and a superseded read no longer owns the file state.
    if (!reading) throw error;
    if (options.encoding != null && !isCurrent()) return;
    if (
      options.mustExist ||
      !(error.code === "ENOENT" || (owner.loaded && options.observed && error.code === "ENOTDIR"))
    )
      throw error;
    if (!isCurrent()) return;
    // A watch event may race with deletion. Keep the text until an explicit
    // discard and only publish reload events for that discard or initial load.
    const notify = !owner.loaded || options.discardChanges;
    const revision = owner.getTextRevision();
    if (notify) owner.emitter.emit("will-reload");
    if (!isCurrent() || revision !== owner.getTextRevision()) return;
    owner.loaded = true;
    if (options.discardChanges) clearTextForReload(owner);
    if (owner.didHaveFileOnDisk) owner.setFileState("removed");
    if (notify) owner.emitter.emit("did-reload");
    return owner;
  }

  async function complete() {
    if (committed) return owner;
    if (!reading || !isCurrent() || options.discardChanges || options.encoding != null) return;
    // A non-forced read can lose a race to a local edit. Compare the
    // unchanged base against the backing file to detect a genuine conflict.
    if (owner.loaded) {
      await owner.reconcileFileChangeAfterCancelledLoad(
        isCurrent,
        file,
        file instanceof File ? (owner.baseEncoding ?? encoding) : encoding,
      );
    }
    return owner;
  }

  return { file, filePath, encoding, prepare, publish, handleError, complete };
}

function loadSync(owner, options = {}) {
  owner.updateDidHaveFileOnDisk();
  const read = createLoad(owner, options);
  try {
    owner.buffer.loadSync(read.filePath, read.encoding, read.prepare, read.publish);
  } catch (error) {
    return read.handleError(error);
  }
  return owner;
}

async function load(owner, options = {}) {
  if (!options.observed) owner.updateDidHaveFileOnDisk();
  const read = createLoad(owner, options);
  owner.fileOperations.beginRead();
  try {
    try {
      await owner.buffer.load(
        read.file instanceof File ? read.filePath : () => read.file.createReadStream(),
        {
          encoding: read.encoding,
          force: options.discardChanges,
          patch: !options.initial,
          digestOnLoad: !owner.loaded,
          readAhead: options.readAhead,
          signal: options.signal,
          didLoad: read.publish,
        },
        read.prepare,
      );
    } catch (error) {
      return read.handleError(error);
    }
    return await read.complete();
  } finally {
    owner.fileOperations.endRead();
  }
}

function clearTextForReload(owner) {
  if (owner.isEmpty()) return;
  owner.transact(() => {
    owner.emitWillChangeEvent();
    owner.applyChange(owner.buffer.prepareEdit(owner.getRange(), ""), {
      recordHistory: true,
      origin: "reload",
    });
  });
}

function finishLoading(owner, checkpoint, patch, options) {
  if (owner.isDestroyed()) {
    if (options && options.discardChanges) {
      owner.emitter.emit("did-reload");
    }
    return;
  }

  if (!options.initial && patch?.getChangeCount() === 0) {
    // The file was read successfully, but its contents were already equal
    // to the buffer's base text, so there is no patch or reload event.
    owner.digestWhenLastPersisted = owner.buffer.captureBaseDigest();
    owner.updateFileStateFromBuffer({ resolveStickyState: true });
    if (options && options.discardChanges) {
      owner.emitter.emit("did-reload");
    }
    return;
  }

  owner.digestWhenLastPersisted = owner.buffer.captureBaseDigest();
  owner.cachedText = null;
  let failure;
  const attempt = (callback) => {
    try {
      callback();
    } catch (error) {
      failure ??= error;
    }
  };
  try {
    if (!options.initial && patch && patch.getChangeCount() > 0) {
      const changes = patch.getChanges();

      if (options && options.clearHistory) {
        owner.historyProvider.clearUndoStack();
      } else {
        owner.historyProvider.pushPatch(patch);
      }

      if (changes) {
        owner.changesSinceLastDidChangeTextEvent.push(...changes);
        owner.changesSinceLastStoppedChangingEvent.push(...changes);
        owner.changeOriginsSinceLastDidChangeTextEvent.add("reload");
      }

      for (const change of changes) {
        if (owner.markerLayers != null) {
          for (const id in owner.markerLayers) {
            const markerLayer = owner.markerLayers[id];
            markerLayer.splice(
              change.newStart,
              traversal(change.oldEnd, change.oldStart),
              traversal(change.newEnd, change.newStart),
              change.newTextSource ?? change.newText,
            );
          }
        }
        const start = Point.fromObject(change.newStart);
        const startIndex = indexForPatchPoint(owner, start);
        owner.recordAppliedChange(
          Object.defineProperties(
            {
              startIndex,
              oldEndIndex: startIndex + (change.oldTextSource?.length ?? change.oldText.length),
              newEndIndex: startIndex + (change.newTextSource?.length ?? change.newText.length),
              oldRange: Range(
                start,
                traverse(start, traversal(change.oldEnd, change.oldStart)),
              ).freeze(),
              newRange: Range(start, change.newEnd).freeze(),
              get oldText() {
                return change.oldText;
              },
              get newText() {
                return change.newText;
              },
              origin: "reload",
            },
            {
              oldTextSource: { value: change.oldTextSource },
              newTextSource: { value: change.newTextSource },
            },
          ),
        );
      }

      attempt(() => require("../markers/marker-finalizers").run(owner));
      const markersSnapshot = owner.createMarkerSnapshot();
      if (checkpoint != null)
        owner.historyProvider.groupChangesSinceCheckpoint(checkpoint, {
          markers: markersSnapshot,
          deleteCheckpoint: true,
          returnChanges: false,
        });

      attempt(() => owner.emitDidChangeEvent(new ChangeEvent(owner, changes, "reload")));
      attempt(() => owner.updateFileStateFromBuffer({ resolveStickyState: true }));
      attempt(() => owner.emitDidChangeTextAndMarkerEvents(markersSnapshot));
    }
  } catch (error) {
    failure ??= error;
  } finally {
    owner.loaded = true;
    attempt(() => owner.updateFileStateFromBuffer({ resolveStickyState: true }));
    attempt(() => owner.emitter.emit("did-reload"));
  }
  if (failure) throw failure;
  return owner;
}

module.exports = { loadSync, load };
