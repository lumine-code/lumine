const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");
const { SaveCancelledError } = require("../../../src/buffer/file/save-errors");

describe("file document moves", () => {
  let root;
  let repositorySetupWork;
  beforeEach(async (t) => {
    repositorySetupWork = [];
    const registry = lumine.project.repositoryRegistry;
    for (const method of ["scanProjectRoots", "discoverForPathWithRevision"]) {
      const run = registry[method].bind(registry);
      t.mock.method(registry, method, (...args) => {
        const work = run(...args);
        repositorySetupWork.push(work);
        return work;
      });
    }
    root = fs.realpathSync.native(globalThis.createTempDirectory("document-moves-"));
    // Prepare this stable fixture before watcher discovery starts. Concurrent
    // native realpath reads on Windows can temporarily block a directory rename.
    for (const name of ["dir/a.txt", "dir-other/a.txt"]) {
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "base");
    }
    lumine.project.setPaths([root]);
    lumine.config.set("core.closeDeletedFileTabs", false);
    await lumine.project.getWatcherPromise(root);
    await finishRepositorySetup();
  });

  async function finishRepositorySetup() {
    // Watch readiness only arms filesystem observation. Let the real project
    // scan and buffer repository lookups release their metadata reads too.
    // Observe their shared revisioned entry: resolveForPath bypasses the
    // discoverForPath convenience wrapper used by other callers. Also drain any
    // follow-up work their completions start before a directory move.
    while (repositorySetupWork.length > 0) {
      await Promise.all(repositorySetupWork.splice(0));
    }
  }

  async function openExisting(name) {
    const editor = await lumine.workspace.open(path.join(root, name));
    await editor.getBuffer().getFileWatchStartPromise();
    await finishRepositorySetup();
    return editor;
  }

  async function open(name, contents = "base") {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return openExisting(name);
  }

  for (const requestedSide of ["source", "destination"]) {
    it(`resolves an open of the moving ${requestedSide} to the retained document`, async (t) => {
      const workspace = lumine.workspace;
      const editor = await openExisting("dir/a.txt");
      const otherPane = workspace.getActivePane().splitRight({ activate: false });
      editor.setText("unsaved text");
      const oldPath = editor.getPath();
      const newPath = path.join(root, "renamed.txt");
      const confirmed = [{ oldPath, newPath }];
      const move = workspace.beginFileMove(confirmed);
      await move.ready;
      fs.renameSync(oldPath, newPath);

      const onOpen = t.mock.fn();
      const requestedPath = requestedSide === "source" ? oldPath : newPath;
      const opening = workspace.open(requestedPath, { searchAllPanes: true });
      void opening.then(onOpen, onOpen);
      try {
        const unrelated = await workspace.open(path.join(root, "dir-other/a.txt"), {
          pane: otherPane,
          activatePane: false,
        });
        assert.equal(unrelated.getText(), "base");
        assert.equal(onOpen.mock.callCount(), 0);
      } finally {
        await move.complete(confirmed);
      }

      assert.equal(await opening, editor);
      assert.equal(editor.getPath(), newPath);
      assert.equal(editor.getText(), "unsaved text");
    });
  }

  it("releases document settlement when opening the repository scope fails", async (t) => {
    const workspace = lumine.workspace;
    const editor = await openExisting("dir/a.txt");
    const oldPath = editor.getPath();
    const newPath = path.join(root, "renamed.txt");
    const failure = new Error("Unable to prepare repository move");
    t.mock.method(
      lumine.project.repositoryRegistry,
      "beginFileMove",
      globalThis.mockResult.throw(failure),
    );

    assert.throws(
      () => workspace.beginFileMove([{ oldPath, newPath }]),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );

    await conditionPromise(() => workspace.fileDocuments.getPendingFileMoves(oldPath).length === 0);
    assert.equal(editor.getBuffer().fileWatchOperationDepth, 0);
    assert.equal(editor.getPath(), oldPath);
  });

  it("keeps a failed repository setup pending until its document watchers resume", async (t) => {
    const workspace = lumine.workspace;
    const oldPath = path.join(root, "dir/a.txt");
    const release = Promise.withResolvers();
    const resuming = Promise.withResolvers();
    const registration = workspace.registerFileDocument({
      owner: {},
      getPath: () => oldPath,
      setPath() {},
      endFileOperation() {
        resuming.resolve();
        return release.promise;
      },
    });
    const failure = new Error("Cannot reserve destination");
    t.mock.method(lumine.project.repositoryRegistry, "beginFileMove", () => {
      throw failure;
    });
    try {
      assert.throws(
        () => workspace.beginFileMove([{ oldPath, newPath: oldPath + ".moved" }]),
        (error) => error === failure,
      );
      const settled = t.mock.fn();
      const waiting = workspace.whenFileMovesSettled().then(settled);
      await resuming.promise;
      assert.equal(workspace.hasPendingFileMoves(), true);
      assert.equal(settled.mock.callCount(), 0);
      release.resolve();
      await waiting;
      assert.equal(workspace.hasPendingFileMoves(), false);
      assert.deepEqual(workspace.fileDocuments.getPendingFileMoves(oldPath), []);
    } finally {
      release.resolve();
      await workspace.whenFileMovesSettled();
      registration.dispose();
    }
  });

  it("releases both move scopes when the opener matcher throws after preparation starts", async (t) => {
    const workspace = lumine.workspace;
    const editor = await openExisting("dir/a.txt");
    const oldPath = editor.getPath();
    const newPath = path.join(root, "renamed.txt");
    const moves = [{ oldPath, newPath }];
    const failure = new Error("Unable to match an in-flight open");
    const match = t.mock.method(
      workspace,
      "cancelPathOpensForFileMove",
      globalThis.mockResult.throw(failure),
    );

    assert.throws(
      () => workspace.beginFileMove(moves),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );

    await conditionPromise(() => !workspace.hasPendingFileMoves());
    assert.deepEqual(workspace.fileDocuments.getPendingFileMoves(oldPath), []);
    assert.equal(lumine.project.repositoryRegistry.isFileMoveDestination(newPath), false);
    assert.equal(editor.getBuffer().fileWatchOperationDepth, 0);
    assert.equal(editor.getPath(), oldPath);

    match.mock.restore();
    const retry = workspace.beginFileMove(moves);
    await retry.ready;
    await retry.complete();
  });

  for (const affected of [false, true]) {
    it(`matches an inaccessible pending open ${affected ? "inside" : "outside"} the moved directory`, async (t) => {
      const workspace = lumine.workspace;
      const pendingPath = path.join(root, affected ? "dir" : "dir-other", "a.txt");
      const oldPath = path.join(root, "dir");
      const newPath = path.join(root, "renamed");
      const confirmed = [{ oldPath, newPath, isDirectory: true }];
      const entered = Promise.withResolvers();
      const released = Promise.withResolvers();
      const openTextFile = workspace.openTextFile.bind(workspace);
      t.mock.method(workspace, "openTextFile", async (uri, ...args) => {
        if (uri === pendingPath) {
          entered.resolve();
          await released.promise;
        }
        return openTextFile(uri, ...args);
      });
      const opening = workspace.open(pendingPath);
      let move, realpath;
      try {
        await entered.promise;
        const resolve = fs.realpathSync.native;
        const denied = Object.assign(new Error("Cannot resolve pending file"), { code: "EACCES" });
        realpath = t.mock.method(fs.realpathSync, "native", (target, ...args) => {
          if (target === pendingPath) throw denied;
          return resolve(target, ...args);
        });

        move = workspace.beginFileMove(confirmed);
        realpath.mock.restore();
        await move.ready;
        if (affected) assert.equal(await opening, undefined);
        await fs.promises.rename(oldPath, newPath);
        await move.complete(confirmed);
      } finally {
        realpath?.mock.restore();
        released.resolve();
        await move?.complete();
      }

      const opened = await opening;
      if (affected) assert.equal(workspace.paneForURI(pendingPath), undefined);
      else assert.equal(opened.getPath(), pendingPath);
      assert.equal((await workspace.open(path.join(newPath, "a.txt"))).getText(), "base");
      assert.equal(workspace.hasPendingFileMoves(), false);
    });
  }

  it("retires an open still reading the source when a move starts", async (t) => {
    const workspace = lumine.workspace;
    const oldPath = path.join(root, "dir", "a.txt");
    const newPath = path.join(root, "renamed.txt");
    const confirmed = [{ oldPath, newPath }];
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const openTextFile = workspace.openTextFile.bind(workspace);
    t.mock.method(workspace, "openTextFile", async (uri, ...args) => {
      if (uri === oldPath) {
        entered.resolve();
        await released.promise;
      }
      return openTextFile(uri, ...args);
    });
    const opening = workspace.open(oldPath);
    await entered.promise;
    const move = workspace.beginFileMove(confirmed);
    try {
      await move.ready;
      fs.renameSync(oldPath, newPath);
      await move.complete(confirmed);
    } finally {
      released.resolve();
    }

    assert.equal(await opening, undefined);
    assert.equal(workspace.paneForURI(oldPath), undefined);
    assert.equal((await workspace.open(newPath)).getText(), "base");
  });

  it("waits for repository observer metadata reads before moving the fixture", async (t) => {
    const target = path.join(root, "dir", "a.txt");
    const project = lumine.project;
    const lookup = project.repositoryForPathFromProviders.bind(project);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    // Providers can share metadata reads or move them to their own process.
    // Hold the discovery at the boundary the fixture actually needs to drain.
    t.mock.method(project, "repositoryForPathFromProviders", async (filePath, options) => {
      if (filePath === target && options?.refresh) {
        started.resolve();
        await release.promise;
      }
      return lookup(filePath, options);
    });
    // RepositoryPathObserver uses this public entry rather than discoverForPath.
    const discovery = project.repositoryRegistry.resolveForPath(target, { refresh: true });
    const drained = t.mock.fn();
    let finishing;
    try {
      await started.promise;
      finishing = finishRepositorySetup().then(drained);
      await new Promise(setImmediate);
      assert.equal(drained.mock.callCount(), 0);
    } finally {
      release.resolve();
      await Promise.all([discovery, finishing]);
    }
    assert.ok(drained.mock.callCount() > 0);
  });

  it("waits for earlier lifecycle metadata reads before preparing a move", async (t) => {
    const registry = lumine.project.repositoryRegistry;
    await registry.fileChangeValidationTail;
    const oldPath = path.join(root, "dir");
    const newPath = path.join(root, "renamed");
    const realpath = fs.promises.realpath.bind(fs.promises);
    let signalStarted, releaseRead, aliasesDone;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const release = new Promise((resolve) => {
      releaseRead = resolve;
    });
    const aliasesFinished = new Promise((resolve) => {
      aliasesDone = resolve;
    });
    let intercepted = false;
    let preparing = false;
    let destinationSeen = false;
    t.mock.method(fs.promises, "realpath", async (target, ...options) => {
      if (target === oldPath && !intercepted) {
        intercepted = true;
        signalStarted();
        await release;
      }
      if (preparing && target === newPath) destinationSeen = true;
      const result = await realpath(target, ...options);
      if (preparing && destinationSeen && target === root) aliasesDone();
      return result;
    });
    const lifecycle = registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: oldPath },
    ]);
    let transaction;
    try {
      await started;
      preparing = true;
      transaction = lumine.workspace.beginFileMove([{ oldPath, newPath, isDirectory: true }]);
      const ready = t.mock.fn();
      transaction.ready.then(ready);
      // Observe readiness after its own alias reads, rather than racing their
      // native completions with the lifecycle read this test deliberately holds.
      await aliasesFinished;
      await new Promise(setImmediate);
      assert.equal(ready.mock.callCount(), 0);
    } finally {
      releaseRead();
      await lifecycle;
      if (transaction) {
        await transaction.ready;
        await transaction.complete([]);
      }
    }
  });

  it("does not wait for later lifecycle work when preparing a move", async () => {
    const registry = lumine.project.repositoryRegistry;
    await registry.fileChangeValidationTail;
    const transaction = lumine.workspace.beginFileMove([
      {
        oldPath: path.join(root, "dir"),
        newPath: path.join(root, "renamed"),
        isDirectory: true,
      },
    ]);
    let releaseLater;
    let laterFinished = false;
    registry.fileChangeValidationTail = new Promise((resolve) => {
      releaseLater = resolve;
    }).then(() => {
      laterFinished = true;
    });
    try {
      await transaction.ready;
      assert.equal(laterFinished, false);
    } finally {
      releaseLater();
      await transaction.complete([]);
    }
  });

  it("releases move readiness in planned order when preparations finish in reverse order", async (t) => {
    let releaseFirst;
    let releaseSecond;
    const firstPreparation = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const secondPreparation = new Promise((resolve) => {
      releaseSecond = resolve;
    });
    const firstPath = path.join(root, "first.txt");
    const secondPath = path.join(root, "second.txt");
    const registrations = [
      lumine.workspace.registerFileDocument({
        owner: {},
        getPath: () => firstPath,
        setPath: () => {},
        beginFileOperation: () => firstPreparation,
      }),
      lumine.workspace.registerFileDocument({
        owner: {},
        getPath: () => secondPath,
        setPath: () => {},
        beginFileOperation: () => secondPreparation,
      }),
    ];
    t.mock.method(lumine.project.repositoryRegistry, "beginFileMove");
    const first = lumine.workspace.beginFileMove([
      { oldPath: firstPath, newPath: firstPath + ".moved" },
    ]);
    const second = lumine.workspace.beginFileMove([
      { oldPath: secondPath, newPath: secondPath + ".moved" },
    ]);
    const order = [];
    first.ready.then(() => order.push("first"));
    second.ready.then(() => order.push("second"));
    try {
      await lumine.project.repositoryRegistry.beginFileMove.mock.calls.at(-1).result.ready;
      releaseSecond();
      await new Promise(setImmediate);
      assert.deepEqual(order, []);
      releaseFirst();
      await Promise.all([first.ready, second.ready]);
      assert.deepEqual(order, ["first", "second"]);
      // Readiness does not wait for the first copy's completion.
      await second.complete([]);
      await first.complete([]);
    } finally {
      releaseFirst();
      releaseSecond();
      for (const transaction of [first, second]) await transaction.complete([]);
      for (const registration of registrations) registration.dispose();
    }
  });

  it("keeps later moves behind a pending first move when the middle preparation fails", async (t) => {
    const workspace = lumine.workspace;
    const gate = Promise.withResolvers();
    const failure = new Error("Middle preparation failed");
    const firstPath = path.join(root, "first.txt");
    const registration = workspace.registerFileDocument({
      owner: {},
      getPath: () => firstPath,
      setPath() {},
      beginFileOperation: () => gate.promise,
    });
    const middlePath = path.join(root, "middle.txt");
    t.mock.method(lumine.project.repositoryRegistry, "beginFileMove", ([{ oldPath }]) => ({
      ready: oldPath === middlePath ? Promise.reject(failure) : Promise.resolve(),
      async complete() {},
    }));
    const begin = (oldPath) => workspace.beginFileMove([{ oldPath, newPath: oldPath + ".moved" }]);
    const first = begin(firstPath);
    const middle = begin(middlePath);
    const last = begin(path.join(root, "last.txt"));
    const order = [];
    const started = Promise.all([
      first.ready.then(() => order.push("first")),
      last.ready.then(() => order.push("last")),
    ]);
    try {
      await assert.rejects(middle.ready, (error) => error === failure);
      await middle.complete();
      await new Promise(setImmediate);
      assert.deepEqual(order, []);
      gate.resolve();
      await started;
      assert.deepEqual(order, ["first", "last"]);
    } finally {
      gate.resolve();
      await Promise.all([first.complete(), middle.complete(), last.complete()]);
      registration.dispose();
    }
  });

  it("does not block later moves after an earlier preparation fails", async () => {
    const firstPath = path.join(root, "failed.txt");
    const registration = lumine.workspace.registerFileDocument({
      owner: {},
      getPath: () => firstPath,
      setPath: () => {},
      beginFileOperation: () => Promise.reject(new Error("preparation failed")),
    });
    const first = lumine.workspace.beginFileMove([
      { oldPath: firstPath, newPath: firstPath + ".moved" },
    ]);
    const second = lumine.workspace.beginFileMove([
      { oldPath: path.join(root, "other.txt"), newPath: path.join(root, "other-moved.txt") },
    ]);
    try {
      await assert.rejects(
        first.ready,
        (error) => error instanceof Error && error.message === "preparation failed",
      );
      await second.ready;
      await second.complete([]);
      await assert.rejects(
        first.complete([]),
        (error) => error instanceof Error && error.message === "Unable to complete file move",
      );
    } finally {
      registration.dispose();
    }
  });

  it("preserves dirty text and undo through a confirmed move", async () => {
    const editor = await open("source.txt");
    editor.setText("unsaved");
    const buffer = editor.getBuffer();
    const effect = {
      oldPath: editor.getPath(),
      newPath: path.join(root, "target.txt"),
      isDirectory: false,
    };
    const transaction = lumine.workspace.beginFileMove([effect]);
    await transaction.ready;
    fs.renameSync(effect.oldPath, effect.newPath);
    await transaction.complete([effect]);
    assert.equal(editor.getBuffer(), buffer);
    assert.equal(editor.getPath(), effect.newPath);
    assert.equal(editor.getText(), "unsaved");
    assert.equal(buffer.getFileState(), "modified");
    editor.undo();
    assert.equal(editor.getText(), "base");
  });

  it("moves after the active native write closes and keeps a later edit on the new path", async (t) => {
    const editor = await openExisting("dir/a.txt");
    const buffer = editor.getBuffer();
    const oldPath = editor.getPath();
    const oldDirectory = path.dirname(oldPath);
    const newDirectory = path.join(root, "saved-and-moved");
    const newPath = path.join(newDirectory, path.basename(oldPath));
    const move = { oldPath: oldDirectory, newPath: newDirectory, isDirectory: true };
    const writable = Promise.withResolvers();
    const finishWrite = Promise.withResolvers();
    const closing = Promise.withResolvers();
    const finishClose = Promise.withResolvers();
    const createWriteStream = fs.createWriteStream;
    let writeStream;
    const watchClosed = t.mock.fn();
    if (process.platform === "win32") buffer.nativeFileWatcher.closed.then(watchClosed);
    t.mock.method(fs, "createWriteStream", (target, options) => {
      if (target !== oldPath) return createWriteStream(target, options);
      writeStream = createWriteStream(target, {
        ...options,
        fs: {
          open: fs.open,
          write(...args) {
            writable.resolve();
            finishWrite.promise.then(() => fs.write(...args));
          },
          close(...args) {
            closing.resolve();
            finishClose.promise.then(() => fs.close(...args));
          },
        },
      });
      return writeStream;
    });
    editor.setText("saved snapshot");
    const saving = editor.save();
    let transaction;
    let later;
    try {
      await writable.promise;
      editor.setText("saved snapshot with a later edit");
      transaction = lumine.workspace.beginFileMove([move]);
      const ready = t.mock.fn();
      transaction.ready.then(
        () => ready(writeStream.closed, watchClosed.mock.callCount()),
        () => {},
      );
      later = assert.rejects(editor.save(), SaveCancelledError);
      finishWrite.resolve();
      await closing.promise;
      await new Promise(setImmediate);
      assert.equal(ready.mock.callCount(), 0);
      assert.equal(fs.existsSync(newPath), false);

      finishClose.resolve();
      await Promise.all([saving, later, transaction.ready]);
      // Check the actual close events at readiness, before any filesystem
      // delay could mask a writer or watch that the transaction failed to drain.
      assert.deepEqual(globalThis.callArgs(ready), [[true, process.platform === "win32" ? 1 : 0]]);
      const digest = buffer.serialize().digestWhenLastPersisted;
      // Windows can briefly deny a directory rename while another process
      // inspects the just-written file. Only retry that external fixture step.
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rename(oldDirectory, newDirectory);
          break;
        } catch (error) {
          if (process.platform !== "win32" || error.code !== "EPERM" || attempt >= 4) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
      await assert.rejects(editor.save(), SaveCancelledError);
      assert.equal(fs.existsSync(oldDirectory), false);
      await transaction.complete([move]);
      assert.equal(editor.getPath(), newPath);
      assert.equal(fs.existsSync(oldPath), false);
      assert.equal(fs.readFileSync(newPath, "utf8"), "saved snapshot");
      assert.equal(editor.getText(), "saved snapshot with a later edit");
      assert.equal(buffer.getFileState(), "modified");
      assert.equal(buffer.serialize().digestWhenLastPersisted, digest);
    } finally {
      finishWrite.resolve();
      finishClose.resolve();
      await Promise.all([saving, later, transaction?.complete([])]);
    }
  });

  it("does not close clean tabs when a move's delete arrives before completion", async () => {
    const editor = await open("source.txt");
    lumine.config.set("core.closeDeletedFileTabs", true);
    const effect = {
      oldPath: editor.getPath(),
      newPath: path.join(root, "target.txt"),
      isDirectory: false,
    };
    const transaction = lumine.workspace.beginFileMove([effect]);
    await transaction.ready;
    fs.renameSync(effect.oldPath, effect.newPath);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(editor.isDestroyed(), false);
    await transaction.complete([effect]);
    assert.equal(editor.getPath(), effect.newPath);
    assert.equal(editor.isDestroyed(), false);
  });

  it("retargets documents below moved directories without touching siblings", async () => {
    const moved = await openExisting("dir/a.txt");
    const sibling = await openExisting("dir-other/a.txt");
    const effect = {
      oldPath: path.join(root, "dir"),
      newPath: path.join(root, "renamed"),
      isDirectory: true,
    };
    const transaction = lumine.workspace.beginFileMove([effect]);
    await transaction.ready;
    // Allow transient native metadata reads to finish during the external move.
    await fs.promises.rename(effect.oldPath, effect.newPath);
    await transaction.complete([effect]);
    assert.equal(moved.getPath(), path.join(root, "renamed", "a.txt"));
    assert.equal(sibling.getPath(), path.join(root, "dir-other", "a.txt"));
  });

  it("keeps an externally renamed document at its original missing path", async () => {
    const editor = await open("source.txt");
    const original = editor.getPath();
    editor.setText("unsaved");
    fs.renameSync(original, path.join(root, "external.txt"));
    await conditionPromise(() => editor.getBuffer().getFileState() === "removed");
    assert.equal(editor.getPath(), original);
    assert.equal(editor.getText(), "unsaved");
    await editor.save();
    assert.equal(fs.readFileSync(original, "utf8"), "unsaved");
  });

  it("reconciles invalidation without replacing unsaved contents", async (t) => {
    const file = path.join(root, "recovery.txt");
    fs.writeFileSync(file, "base");
    let invalidate;
    const subscription = () => ({ dispose() {} });
    t.mock.method(lumine.fileWatchClient, "watchFile", (target) => ({
      path: target,
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      dispose() {},
      onDidChange: subscription,
      onDidError: subscription,
      onDidInvalidate(callback) {
        invalidate = callback;
        return subscription();
      },
    }));
    const buffer = await TextBuffer.load(file);
    try {
      buffer.setText("unsaved");
      fs.writeFileSync(file, "changed during outage");
      invalidate({ path: file, reason: "worker-restarted", generation: 2 });
      await conditionPromise(() => buffer.getFileState() === "conflicted");
      assert.equal(buffer.getText(), "unsaved");
    } finally {
      buffer.destroy();
    }
  });

  it("releases every document watch after repeated open and close", async () => {
    await lumine.fileWatchClient.settlePendingTeardown();
    const before = lumine.fileWatchClient.handles.size;
    for (let i = 0; i < 12; i++) {
      const editor = await open(`file-${i}.txt`);
      editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    assert.equal(lumine.fileWatchClient.handles.size, before);
    assert.equal(lumine.workspace.fileDocuments.documents.size, 0);
  });
});
