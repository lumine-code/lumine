const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const File = require("./buffer-file");
const { watchFile } = require("../platform/file-watch/file-watch");
const { debounce } = require("./text-changes");

function subscribeToFile(owner, applyComparison) {
  const file = owner.file;
  const hasCustomWatch = file.onDidChange || file.onDidDelete || file.onDidRename;
  owner.nativeFileWatcher = null;
  owner.usesNativeFileWatch = !hasCustomWatch && typeof file.getPath === "function";
  let disposed = false;
  owner.reconcileWatchedFile = null;
  if (owner.fileSubscriptions) {
    // If we were to unsubscribe and immediately resubscribe, we might
    // trigger destruction and recreation of a native file watcher — which is
    // costly and unnecessary. We can avoid that cost by overlapping the
    // switch and only disposing of the old `CompositeDisposable` after the
    // new one has attached its subscriptions.
    owner.oldFileSubscriptions = owner.fileSubscriptions;
  }
  owner.fileSubscriptions = new CompositeDisposable();
  // Reset each time we resubscribe; the default-data-source branch below
  // replaces this with the new watcher's arm promise.
  owner.fileWatchStartPromise = Promise.resolve();

  const reconcileChange = async (checkForRemoval = false) => {
    if (disposed || owner.destroyed || owner.file !== file) return;
    if (
      owner.fileWatchOperationDepth ||
      owner.explicitReloadDepth > 0 ||
      owner.outstandingSaveCount > 0 ||
      !owner.loaded
    ) {
      owner.pendingFileReconcile = true;
      return;
    }
    owner.pendingFileReconcile = false;
    // Native reads report ENOENT themselves. Checking first blocks the
    // renderer and cannot guarantee the path still exists at open time.
    if (!(file instanceof File) && !file.existsSync()) {
      if (checkForRemoval && owner.didHaveFileOnDisk) onDidDelete();
      return;
    }
    const operationGeneration = ++owner.fileOperationGeneration;

    if (owner.fileState !== "unmodified") {
      // Read the file the same way `load` does. A custom data source (see
      // `setFile`) may transform its contents on the way in and out, so its
      // raw bytes on disk are not what the base text was loaded from —
      // comparing against the path would report a conflict for every save.
      const source = file instanceof File ? file.getPath() : () => file.createReadStream();
      let comparison;
      try {
        comparison = await owner.compareFileWithBaseText(source);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          if (operationGeneration === owner.fileOperationGeneration && owner.didHaveFileOnDisk)
            onDidDelete();
          return;
        }
        throw error;
      }
      if (
        owner.fileOperationGeneration !== operationGeneration ||
        owner.file !== file ||
        owner.isDestroyed()
      ) {
        return;
      }

      return applyComparison(file, comparison);
    } else {
      // This buffer was previously in sync with what was on disk, so we
      // can update its contents to match the new contents on disk. By
      // definition, this means there is no conflict if the load succeeds.
      return owner.load({ internal: true, observed: file instanceof File });
    }
  };
  const reportWatchError = (error) => {
    if (error.code === "ABORT_ERR" || owner.destroyed) return;
    let handled = false;
    owner.emitter.emit("will-throw-watch-error", {
      error,
      handle: () => {
        handled = true;
      },
    });
    if (!handled) console.error(error);
  };
  const requestReconcile = debounce(() => {
    void reconcileChange().catch(reportWatchError);
  }, owner.fileChangeDelay);
  const onDidChange = () => {
    if (!disposed && !owner.destroyed && owner.file === file) requestReconcile();
  };
  owner.fileSubscriptions.add(
    new Disposable(() => {
      disposed = true;
      requestReconcile.cancel();
    }),
  );

  const onDidDelete = () => {
    if (disposed || owner.destroyed || owner.file !== file) return;
    owner.didHaveFileOnDisk = true;
    if (
      owner.fileWatchOperationDepth ||
      owner.explicitReloadDepth > 0 ||
      (owner.pendingFileLoads > 0 && !owner.loaded) ||
      owner.outstandingSaveCount > 0
    ) {
      owner.pendingFileReconcile = true;
      return;
    }
    owner.fileOperationGeneration++;
    // Keep `this.file` so a regular Save recreates the same path. The
    // workspace owns the optional clean-tab auto-close policy.
    return owner.setFileState("removed");
  };

  const onDidRename = () => {
    if (disposed || owner.destroyed || owner.file !== file) return;
    owner.updatePathIndex();
    if (owner.relocatingFile === file) return;
    if (
      owner.fileRelocationNotice?.file === file &&
      owner.fileRelocationNotice.path === file.getPath()
    )
      return;
    owner.fileRelocationNotice = null;
    owner.emitter.emit("did-change-path", owner.getPath());
  };

  // Both filesystem and custom sources can defer notifications during load,
  // save or an explicit move. A single reconciliation path drains those
  // notifications when the operation finishes, including a deferred delete.
  const reconcileWatchedFile = () => reconcileChange(true).catch(reportWatchError);
  owner.reconcileWatchedFile = reconcileWatchedFile;

  if (hasCustomWatch) {
    // A custom data source (see `setFile`) supplies its own change
    // notifications; wire them straight through to the on-disk handlers.
    if (owner.file.onDidChange) owner.fileSubscriptions.add(owner.file.onDidChange(onDidChange));
    if (owner.file.onDidDelete) owner.fileSubscriptions.add(owner.file.onDidDelete(onDidDelete));
    if (owner.file.onDidRename) owner.fileSubscriptions.add(owner.file.onDidRename(onDidRename));
    if (owner.file.onWillThrowWatchError) {
      owner.fileSubscriptions.add(
        owner.file.onWillThrowWatchError((error) => {
          owner.emitter.emit("will-throw-watch-error", error);
        }),
      );
    }
  } else if (owner.usesNativeFileWatch && !owner.fileWatchClosedForMove) {
    const watcher = owner.fileWatchClient
      ? owner.fileWatchClient.watchFile(file.getPath())
      : watchFile(file.getPath());
    owner.nativeFileWatcher = watcher;
    // Catch up changes that raced with watcher startup before exposing the
    // watcher as ready. Otherwise callers can write immediately after
    // awaiting this promise while the startup reload still owns an older
    // snapshot of the file.
    owner.fileWatchStartPromise = watcher.ready.then(() => reconcileWatchedFile());
    owner.fileWatchStartPromise.catch(() => {});
    owner.fileSubscriptions.add(
      new Disposable(() => {
        disposed = true;
        watcher.dispose();
      }),
      watcher.onDidChange((events) => {
        if (events.some((event) => event.action === "deleted")) void reconcileWatchedFile();
        else onDidChange();
      }),
      watcher.onDidInvalidate(() => void reconcileWatchedFile()),
      watcher.onDidError(reportWatchError),
    );
  }

  if (owner.oldFileSubscriptions) {
    owner.oldFileSubscriptions.dispose();
    owner.oldFileSubscriptions = null;
  }
}

module.exports = { subscribeToFile };
