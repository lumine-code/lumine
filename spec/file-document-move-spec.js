const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const TextBuffer = require("../src/text-buffer");
const { conditionPromise } = require("./helpers/async-spec-helpers");
const { SaveCancelledError } = require("../src/save-errors");

describe("file document moves", () => {
  let root;
  let repositorySetupWork;
  beforeEach(async () => {
    jasmine.useRealClock();
    repositorySetupWork = [];
    const registry = lumine.project.repositoryRegistry;
    for (const method of ["scanProjectRoots", "discoverForPathWithRevision"]) {
      const run = registry[method].bind(registry);
      spyOn(registry, method).and.callFake((...args) => {
        const work = run(...args);
        repositorySetupWork.push(work);
        return work;
      });
    }
    root = fs.realpathSync.native(temp.mkdirSync("document-moves-"));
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
    it(`resolves an open of the moving ${requestedSide} to the retained document`, async () => {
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

      const onOpen = jasmine.createSpy("open completed");
      const requestedPath = requestedSide === "source" ? oldPath : newPath;
      const opening = workspace.open(requestedPath, { searchAllPanes: true });
      void opening.then(onOpen, onOpen);
      try {
        const unrelated = await workspace.open(path.join(root, "dir-other/a.txt"), {
          pane: otherPane,
          activatePane: false,
        });
        expect(unrelated.getText()).toBe("base");
        expect(onOpen).not.toHaveBeenCalled();
      } finally {
        await move.complete(confirmed);
      }

      expect(await opening).toBe(editor);
      expect(editor.getPath()).toBe(newPath);
      expect(editor.getText()).toBe("unsaved text");
    });
  }

  it("releases document settlement when opening the repository scope fails", async () => {
    const workspace = lumine.workspace;
    const editor = await openExisting("dir/a.txt");
    const oldPath = editor.getPath();
    const newPath = path.join(root, "renamed.txt");
    const failure = new Error("Unable to prepare repository move");
    spyOn(lumine.project.repositoryRegistry, "beginFileMove").and.throwError(failure);

    expect(() => workspace.beginFileMove([{ oldPath, newPath }])).toThrow(failure);

    await conditionPromise(() => workspace.fileDocuments.getPendingFileMoves(oldPath).length === 0);
    expect(editor.getBuffer().fileWatchOperationDepth).toBe(0);
    expect(editor.getPath()).toBe(oldPath);
  });

  it("releases both move scopes when the opener matcher throws after preparation starts", async () => {
    const workspace = lumine.workspace;
    const editor = await openExisting("dir/a.txt");
    const oldPath = editor.getPath();
    const newPath = path.join(root, "renamed.txt");
    const moves = [{ oldPath, newPath }];
    const failure = new Error("Unable to match an in-flight open");
    const match = spyOn(workspace, "cancelPathOpensForFileMove").and.throwError(failure);

    expect(() => workspace.beginFileMove(moves)).toThrow(failure);

    await conditionPromise(() => !workspace.hasPendingFileMoves());
    expect(workspace.fileDocuments.getPendingFileMoves(oldPath)).toEqual([]);
    expect(lumine.project.repositoryRegistry.isFileMoveDestination(newPath)).toBeFalse();
    expect(editor.getBuffer().fileWatchOperationDepth).toBe(0);
    expect(editor.getPath()).toBe(oldPath);

    match.and.callThrough();
    const retry = workspace.beginFileMove(moves);
    await retry.ready;
    await retry.complete();
  });

  for (const affected of [false, true]) {
    it(`matches an inaccessible pending open ${affected ? "inside" : "outside"} the moved directory`, async () => {
      const workspace = lumine.workspace;
      const pendingPath = path.join(root, affected ? "dir" : "dir-other", "a.txt");
      const oldPath = path.join(root, "dir");
      const newPath = path.join(root, "renamed");
      const confirmed = [{ oldPath, newPath, isDirectory: true }];
      const entered = Promise.withResolvers();
      const released = Promise.withResolvers();
      const openTextFile = workspace.openTextFile.bind(workspace);
      spyOn(workspace, "openTextFile").and.callFake(async (uri, ...args) => {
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
        realpath = spyOn(fs.realpathSync, "native").and.callFake((target, ...args) => {
          if (target === pendingPath) throw denied;
          return resolve(target, ...args);
        });

        move = workspace.beginFileMove(confirmed);
        realpath.and.callThrough();
        await move.ready;
        if (affected) expect(await opening).toBeUndefined();
        await fs.promises.rename(oldPath, newPath);
        await move.complete(confirmed);
      } finally {
        realpath?.and.callThrough();
        released.resolve();
        await move?.complete();
      }

      const opened = await opening;
      if (affected) expect(workspace.paneForURI(pendingPath)).toBeUndefined();
      else expect(opened.getPath()).toBe(pendingPath);
      expect((await workspace.open(path.join(newPath, "a.txt"))).getText()).toBe("base");
      expect(workspace.hasPendingFileMoves()).toBeFalse();
    });
  }

  it("retires an open still reading the source when a move starts", async () => {
    const workspace = lumine.workspace;
    const oldPath = path.join(root, "dir", "a.txt");
    const newPath = path.join(root, "renamed.txt");
    const confirmed = [{ oldPath, newPath }];
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const openTextFile = workspace.openTextFile.bind(workspace);
    spyOn(workspace, "openTextFile").and.callFake(async (uri, ...args) => {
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

    expect(await opening).toBeUndefined();
    expect(workspace.paneForURI(oldPath)).toBeUndefined();
    expect((await workspace.open(newPath)).getText()).toBe("base");
  });

  it("waits for repository observer metadata reads before moving the fixture", async () => {
    const target = path.join(root, "dir", "a.txt");
    const project = lumine.project;
    const lookup = project.repositoryForPathFromProviders.bind(project);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    // Providers can share metadata reads or move them to their own process.
    // Hold the discovery at the boundary the fixture actually needs to drain.
    spyOn(project, "repositoryForPathFromProviders").and.callFake(async (filePath, options) => {
      if (filePath === target && options?.refresh) {
        started.resolve();
        await release.promise;
      }
      return lookup(filePath, options);
    });
    // RepositoryPathObserver uses this public entry rather than discoverForPath.
    const discovery = project.repositoryRegistry.resolveForPath(target, { refresh: true });
    const drained = jasmine.createSpy("repository setup drained");
    let finishing;
    try {
      await started.promise;
      finishing = finishRepositorySetup().then(drained);
      await new Promise(setImmediate);
      expect(drained).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([discovery, finishing]);
    }
    expect(drained).toHaveBeenCalled();
  });

  it("waits for earlier lifecycle metadata reads before preparing a move", async () => {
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
    spyOn(fs.promises, "realpath").and.callFake(async (target, ...options) => {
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
      const ready = jasmine.createSpy("move ready");
      transaction.ready.then(ready);
      // Observe readiness after its own alias reads, rather than racing their
      // native completions with the lifecycle read this test deliberately holds.
      await aliasesFinished;
      await new Promise(setImmediate);
      expect(ready).not.toHaveBeenCalled();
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
      expect(laterFinished).toBe(false);
    } finally {
      releaseLater();
      await transaction.complete([]);
    }
  });

  it("releases move readiness in planned order when preparations finish in reverse order", async () => {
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
    spyOn(lumine.project.repositoryRegistry, "beginFileMove").and.callThrough();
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
      await lumine.project.repositoryRegistry.beginFileMove.calls.mostRecent().returnValue.ready;
      releaseSecond();
      await new Promise(setImmediate);
      expect(order).toEqual([]);
      releaseFirst();
      await Promise.all([first.ready, second.ready]);
      expect(order).toEqual(["first", "second"]);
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
      await expectAsync(first.ready).toBeRejectedWithError("preparation failed");
      await second.ready;
      await second.complete([]);
      await expectAsync(first.complete([])).toBeRejectedWithError("Unable to complete file move");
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
    expect(editor.getBuffer()).toBe(buffer);
    expect(editor.getPath()).toBe(effect.newPath);
    expect(editor.getText()).toBe("unsaved");
    expect(buffer.getFileState()).toBe("modified");
    editor.undo();
    expect(editor.getText()).toBe("base");
  });

  it("moves after the active native write closes and keeps a later edit on the new path", async () => {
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
    const watchClosed = jasmine.createSpy("file watch closed");
    if (process.platform === "win32") buffer.nativeFileWatcher.closed.then(watchClosed);
    spyOn(fs, "createWriteStream").and.callFake((target, options) => {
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
      const ready = jasmine.createSpy("move ready");
      transaction.ready.then(
        () => ready(writeStream.closed, watchClosed.calls.count()),
        () => {},
      );
      later = expectAsync(editor.save()).toBeRejectedWithError(SaveCancelledError);
      finishWrite.resolve();
      await closing.promise;
      await new Promise(setImmediate);
      expect(ready).not.toHaveBeenCalled();
      expect(fs.existsSync(newPath)).toBeFalse();

      finishClose.resolve();
      await Promise.all([saving, later, transaction.ready]);
      // Check the actual close events at readiness, before any filesystem
      // delay could mask a writer or watch that the transaction failed to drain.
      expect(ready).toHaveBeenCalledOnceWith(true, process.platform === "win32" ? 1 : 0);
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
      await expectAsync(editor.save()).toBeRejectedWithError(SaveCancelledError);
      expect(fs.existsSync(oldDirectory)).toBeFalse();
      await transaction.complete([move]);
      expect(editor.getPath()).toBe(newPath);
      expect(fs.existsSync(oldPath)).toBeFalse();
      expect(fs.readFileSync(newPath, "utf8")).toBe("saved snapshot");
      expect(editor.getText()).toBe("saved snapshot with a later edit");
      expect(buffer.getFileState()).toBe("modified");
      expect(buffer.serialize().digestWhenLastPersisted).toBe(digest);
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
    expect(editor.isDestroyed()).toBe(false);
    await transaction.complete([effect]);
    expect(editor.getPath()).toBe(effect.newPath);
    expect(editor.isDestroyed()).toBe(false);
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
    expect(moved.getPath()).toBe(path.join(root, "renamed", "a.txt"));
    expect(sibling.getPath()).toBe(path.join(root, "dir-other", "a.txt"));
  });

  it("keeps an externally renamed document at its original missing path", async () => {
    const editor = await open("source.txt");
    const original = editor.getPath();
    editor.setText("unsaved");
    fs.renameSync(original, path.join(root, "external.txt"));
    await conditionPromise(() => editor.getBuffer().getFileState() === "removed");
    expect(editor.getPath()).toBe(original);
    expect(editor.getText()).toBe("unsaved");
    await editor.save();
    expect(fs.readFileSync(original, "utf8")).toBe("unsaved");
  });

  it("reconciles invalidation without replacing unsaved contents", async () => {
    const file = path.join(root, "recovery.txt");
    fs.writeFileSync(file, "base");
    let invalidate;
    const subscription = () => ({ dispose() {} });
    spyOn(lumine.fileWatchClient, "watchFile").and.callFake((target) => ({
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
      expect(buffer.getText()).toBe("unsaved");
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
    expect(lumine.fileWatchClient.handles.size).toBe(before);
    expect(lumine.workspace.fileDocuments.documents.size).toBe(0);
  });
});
