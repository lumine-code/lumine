"use strict";

const { SaveCancelledError } = require("./save-errors");

// One per buffer. A read may be superseded, a writer must finish before the
// next writer starts, and a move must wait for every open file descriptor.
module.exports = class FileOperations {
  #owner;
  #generation = 0;
  #readWaiters = [];
  #saveSequence = 0;
  #lastWritten = 0;
  #reloadDepth = 0;
  #reconcileScheduled = false;

  pendingReads = 0;
  pendingSaves = 0;
  writeDone = null;
  moveDepth = 0;
  watchClosedForMove = null;
  pendingReconcile = false;

  constructor(owner) {
    this.#owner = owner;
  }

  get generation() {
    return this.#generation;
  }

  invalidate() {
    return ++this.#generation;
  }

  beginRead() {
    this.pendingReads++;
  }

  endRead() {
    if (--this.pendingReads === 0) {
      for (const resolve of this.#readWaiters.splice(0)) resolve();
    }
    this.#scheduleReconcile();
  }

  beginSave() {
    this.invalidate();
    this.pendingSaves++;
    return ++this.#saveSequence;
  }

  // Hooks may themselves save. Claim the writer only after the hooks have
  // finished and the preceding writer has released its recovery copy.
  beginWrite(request) {
    if (request < this.#lastWritten)
      throw new SaveCancelledError("Save cancelled because a newer save completed");
    if (this.moveDepth > 0)
      throw new SaveCancelledError("Save cancelled because a file operation is in progress");
    const { promise, resolve } = Promise.withResolvers();
    this.writeDone = promise;
    this.invalidate();
    return (succeeded, recoveryCleanup) => {
      const finish = () => {
        this.writeDone = null;
        resolve(succeeded);
      };
      if (recoveryCleanup) Promise.resolve(recoveryCleanup).then(finish, finish);
      else finish();
    };
  }

  recordWrite(request) {
    this.#lastWritten = request;
  }

  endSave() {
    this.pendingSaves--;
    if (this.#owner.destroyed && !this.pendingSaves) this.#owner.resetDestroyedText();
    this.#scheduleReconcile();
  }

  async reload(options) {
    const owner = this.#owner;
    this.#reloadDepth++;
    try {
      return await owner.load({ ...options, internal: true });
    } finally {
      if (--this.#reloadDepth === 0 && this.pendingReconcile) await owner.reconcileWatchedFile?.();
    }
  }

  // Deletion also applies to a new, unloaded file unless its initial
  // read still owns the file state.
  deferWatchEvent(deleted = false) {
    if (
      this.moveDepth ||
      this.#reloadDepth ||
      this.pendingSaves ||
      (!this.#owner.loaded && (!deleted || this.pendingReads))
    ) {
      this.pendingReconcile = true;
      return true;
    }
    this.pendingReconcile = false;
    return false;
  }

  #scheduleReconcile() {
    if (
      !this.pendingReconcile ||
      this.#reconcileScheduled ||
      this.#reloadDepth ||
      this.moveDepth ||
      this.pendingSaves
    )
      return;
    this.#reconcileScheduled = true;
    queueMicrotask(() => {
      this.#reconcileScheduled = false;
      if (this.pendingReconcile) void this.#owner.reconcileWatchedFile?.();
    });
  }

  async beginMove({ releaseWatch = false } = {}) {
    const owner = this.#owner;
    this.moveDepth++;
    this.invalidate();
    if (this.writeDone && !(await this.writeDone))
      throw new SaveCancelledError("File operation cancelled because an active save failed");
    while (this.pendingReads) await new Promise((resolve) => this.#readWaiters.push(resolve));
    await owner.fileWatchStartPromise;
    if (releaseWatch && !this.watchClosedForMove) {
      // A Windows watcher on a descendant can block a parent move.
      owner.nativeFileWatcher?.dispose();
      this.watchClosedForMove = owner.nativeFileWatcher?.closed ?? Promise.resolve();
    }
    if (this.watchClosedForMove) await this.watchClosedForMove;
  }

  async endMove() {
    if (!this.moveDepth || --this.moveDepth) return;
    const owner = this.#owner;
    const needsWatch = this.watchClosedForMove && owner.usesNativeFileWatch;
    this.watchClosedForMove = null;
    if (needsWatch && owner.file && !owner.destroyed) {
      owner.subscribeToFile();
      // Arming the replacement watch also reconciles changes made in the gap.
      await owner.fileWatchStartPromise;
      return;
    }
    await owner.fileWatchStartPromise;
    await owner.reconcileWatchedFile?.();
  }
};
