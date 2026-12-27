const File = require("./buffer-file");
const Point = require("../text/point");
const Range = require("../text/range");
const { patchFromChanges } = require("./text-changes");
const { traverse, traversal } = require("../text/point-arithmetic");
const { ChangeEvent, indexForPatchPoint } = require("./change-event");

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

function loadSync(owner, options) {
  const operationGeneration = ++owner.fileOperationGeneration;
  owner.updateDidHaveFileOnDisk();
  let patch;
  let checkpoint = null;
  let changesText = false;
  try {
    try {
      const encoding = owner.getEncoding();
      const filePath = owner.getPath();
      patch = owner.buffer.loadSync(
        filePath,
        encoding,
        (_percent, patch) => {
          if (textChangesOnlyPatch(patch)?.getChangeCount() > 0) {
            changesText = true;
            checkpoint = owner.historyProvider.createCheckpoint({
              markers: owner.createMarkerSnapshot(),
              isBarrier: true,
            });
            owner.emitter.emit("will-reload");
            owner.emitWillChangeEvent();
          }
          return owner.fileOperationGeneration === operationGeneration && !owner.isDestroyed();
        },
        (decodingErrors) => {
          if (changesText) owner._textRevision++;
          owner.recordLoadedDecoding(filePath, encoding, decodingErrors);
        },
      );
    } finally {
      owner.cachedText = null;
    }
    patch = textChangesOnlyPatch(patch);
    owner.finishLoading(checkpoint, patch, options);
  } catch (error) {
    if ((!options || !options.mustExist) && error.code === "ENOENT") {
      owner.loaded = true;
      owner.emitter.emit("will-reload");
      if (options && options.discardChanges) clearTextForReload(owner);
      if (owner.didHaveFileOnDisk) owner.setFileState("removed");
      owner.emitter.emit("did-reload");
    } else {
      throw error;
    }
  }

  return owner;
}

async function load(owner, options) {
  const file = owner.file;
  const filePath = file.getPath();
  if (!options?.observed) owner.updateDidHaveFileOnDisk();
  owner.pendingFileLoads++;
  const loadCount = ++owner.loadCount;
  const operationGeneration = ++owner.fileOperationGeneration;
  const encoding = options?.encoding ?? owner.getEncoding();
  const isCurrent = () =>
    owner.loadCount === loadCount &&
    owner.fileOperationGeneration === operationGeneration &&
    owner.file === file &&
    owner.getPath() === filePath &&
    !owner.isDestroyed() &&
    (committed ||
      options?.textRevision == null ||
      owner.getTextRevision() === options.textRevision);

  let checkpoint = null;
  let patch;
  let guardedPatch;
  let changesText = false;
  let committed = false;
  let encodingChanged = false;
  try {
    const source = file instanceof File ? filePath : () => file.createReadStream();
    patch = await owner.buffer.load(
      source,
      {
        encoding,
        force: options && options.discardChanges,
        patch: owner.loaded,
        digestOnLoad: !owner.loaded,
        readAhead: options?.readAhead,
        signal: options?.signal,
        didLoad: (decodingErrors) => {
          if (file instanceof File) owner.didHaveFileOnDisk = true;
          if (changesText) owner._textRevision++;
          owner.recordLoadedDecoding(filePath, encoding, decodingErrors);
          encodingChanged = options?.encoding != null && encoding !== owner.getEncoding();
          if (encodingChanged) owner.encoding = encoding;
          committed = true;
        },
      },
      // The text loader calls this once more before applying its patch.
      // Ignoring an obsolete result only after it resolves is too late: it
      // would already have changed the base text and invalidated undo and
      // the diff returned by the next load.
      (_percentDone, patch) => {
        const current = isCurrent() && !options?.signal?.aborted;
        // The final guard receives the patch and returns straight into the
        // text reset; progress-only callbacks do not change the text.
        if (current && patch !== undefined) {
          guardedPatch = textChangesOnlyPatch(patch);
          changesText = patch === null || guardedPatch.getChangeCount() > 0;
        }
        return current;
      },
    );

    // If this is not the most recent load of this file, then we should bow
    // out and let the newer call to `load` handle the tasks below.
    if (!isCurrent() || (options?.encoding != null && !committed)) {
      return;
    }

    patch = guardedPatch ?? textChangesOnlyPatch(patch);

    // A non-forced reload can begin while the buffer is clean, then finish
    // after the user has edited it. The text store returns `null` in that
    // case so it does not overwrite the edit. Every caller, including an
    // encoding change, must compare the unchanged base text with the file
    // instead of treating the cancelled load as a successful reload.
    if (patch == null && owner.loaded && !options?.discardChanges) {
      await owner.reconcileFileChangeAfterCancelledLoad(
        loadCount,
        operationGeneration,
        file,
        file instanceof File ? (owner.baseEncoding ?? encoding) : encoding,
      );
      return owner;
    }

    if (options?.encoding != null) {
      owner.historyProvider.clearUndoStack();
      owner.historyProvider.clearRedoStack();
    }

    try {
      if (patch) {
        if (patch.getChangeCount() > 0) {
          checkpoint = owner.historyProvider.createCheckpoint({
            markers: owner.createMarkerSnapshot(),
            isBarrier: true,
          });
          owner.emitter.emit("will-reload");
          owner.emitWillChangeEvent();
        } else if (options && options.discardChanges) {
          owner.emitter.emit("will-reload");
        }
      }
      owner.finishLoading(checkpoint, patch, options);
    } finally {
      if (encodingChanged && owner.file === file && owner.getEncoding() === encoding) {
        file.setEncoding?.(encoding);
        owner.emitter.emit("did-change-encoding", encoding);
      }
    }
  } catch (error) {
    if (options?.encoding != null && !committed && (!isCurrent() || options.signal?.aborted)) {
      return;
    }
    if (
      !options?.mustExist &&
      (error.code === "ENOENT" || (owner.loaded && options?.observed && error.code === "ENOTDIR"))
    ) {
      if (!isCurrent()) return owner;
      // An automatic read can race with deletion. It leaves the text intact,
      // so only initial loads and explicit reloads publish reload events.
      const notifyReload = !owner.loaded || Boolean(options?.discardChanges);
      owner.loaded = true;
      if (notifyReload) owner.emitter.emit("will-reload");
      if (options && options.discardChanges) clearTextForReload(owner);
      if (owner.didHaveFileOnDisk) owner.setFileState("removed");
      if (notifyReload) owner.emitter.emit("did-reload");
    } else {
      throw error;
    }
  } finally {
    owner.pendingFileLoads--;
    if (owner.pendingFileLoads === 0) {
      for (const resolve of owner.fileLoadWaiters.splice(0)) resolve();
    }
    if (owner.pendingFileReconcile) queueMicrotask(() => void owner.reconcileWatchedFile?.());
  }

  return owner;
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

  if (owner.loaded && checkpoint == null && patch != null) {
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
    if (owner.loaded && patch && patch.getChangeCount() > 0) {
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

      attempt(() => require("./markers/marker-finalizers").run(owner));
      const markersSnapshot = owner.createMarkerSnapshot();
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

module.exports = { loadSync, load, finishLoading };
