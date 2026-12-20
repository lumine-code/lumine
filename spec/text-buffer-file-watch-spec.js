const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough, Readable } = require("stream");
const TextBuffer = require("../src/text-buffer");
const FileDocumentRegistry = require("../src/file-document-registry");
const Workspace = require("../src/workspace");
const { conditionPromise } = require("./helpers/async-spec-helpers");

describe("TextBuffer deferred file observation", () => {
  let originalLumine;
  let directory;
  let buffer;
  let handles;
  let watchReady;

  beforeEach(() => {
    jasmine.useRealClock?.();
    originalLumine = globalThis.lumine;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "buffer-watch-regression-"));
    handles = [];
    watchReady = Promise.resolve();
    globalThis.lumine = {
      fileWatchClient: {
        watchFile(filePath) {
          const handle = {
            path: filePath,
            ready: watchReady,
            closed: Promise.resolve(),
            onDidChange(callback) {
              this.change = callback;
              return { dispose() {} };
            },
            onDidInvalidate(callback) {
              this.invalidate = callback;
              return { dispose() {} };
            },
            onDidError() {
              return { dispose() {} };
            },
            dispose() {},
          };
          handles.push(handle);
          return handle;
        },
      },
    };
  });

  afterEach(() => {
    buffer?.destroy();
    buffer = null;
    globalThis.lumine = originalLumine;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function source(text = "before") {
    return {
      text,
      exists: true,
      path: path.join(directory, "custom"),
      getPath() {
        return this.path;
      },
      existsSync() {
        return this.exists;
      },
      createReadStream() {
        return Readable.from([this.text]);
      },
      onDidChange(callback) {
        this.change = callback;
        return { dispose() {} };
      },
      onDidDelete(callback) {
        this.delete = callback;
        return { dispose() {} };
      },
    };
  }

  async function changedWhileSuspended(custom, text) {
    buffer.beginFileOperation();
    custom.text = text;
    custom.change();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(buffer.pendingFileReconcile).toBe(true);
    await buffer.endFileOperation();
  }

  for (const mode of ["async", "sync"]) {
    it(`initializes an allowed missing ${mode} load and reads a subsequent creation`, async () => {
      const filePath = path.join(directory, "not-created-yet");
      buffer = mode === "async" ? await TextBuffer.load(filePath) : TextBuffer.loadSync(filePath);
      expect(buffer.loaded).toBe(true);
      expect(buffer.didHaveFileOnDisk).toBe(false);
      fs.writeFileSync(filePath, "created after load");
      handles[0].change([{ action: "created", path: filePath }]);
      await conditionPromise(
        () => buffer.getText() === "created after load",
        "created file loaded",
      );
      expect(buffer.getText()).toBe("created after load");
      expect(buffer.getFileState()).toBe("unmodified");
    });
  }

  it("reports a deletion during an automatic read without emitting reload events", async () => {
    const filePath = path.join(directory, "deleted-during-read");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    await buffer.getFileWatchStartPromise();
    await conditionPromise(() => buffer.pendingFileLoads === 0, "initial file reads finished");

    let releaseRead;
    const readGate = new Promise((resolve) => {
      releaseRead = resolve;
    });
    const originalLoad = buffer.buffer.load;
    const load = spyOn(buffer.buffer, "load").and.callFake(function (...args) {
      return readGate.then(() => originalLoad.apply(this, args));
    });
    const states = [];
    const reloads = [];
    buffer.onDidChangeFileState((state) => states.push(state));
    buffer.onWillReload(() => reloads.push("will-reload"));
    buffer.onDidReload(() => reloads.push("did-reload"));

    handles[0].invalidate();
    expect(load).toHaveBeenCalledTimes(1);
    // The existence check succeeded, but the native reader has not opened the
    // file yet. Its real ENOENT must report deletion without a text reload.
    fs.unlinkSync(filePath);
    releaseRead();
    await conditionPromise(
      () => buffer.getFileState() === "removed" && buffer.pendingFileLoads === 0,
      "in-flight read observed deletion",
    );
    expect(buffer.getText()).toBe("before");
    expect(states).toEqual(["removed"]);
    expect(reloads).toEqual([]);

    fs.writeFileSync(filePath, "recreated on disk");
    handles[0].invalidate();
    await conditionPromise(
      () => buffer.getText() === "recreated on disk" && buffer.pendingFileLoads === 0,
      "recreated file reloaded",
    );
    expect(buffer.getFileState()).toBe("unmodified");
    expect(states).toEqual(["removed", "unmodified"]);
    expect(reloads).toEqual(["will-reload", "did-reload"]);
  });

  for (const newestFirst of [false, true]) {
    it(`cancels an obsolete reload before applying its contents (${newestFirst ? "newest" : "oldest"} finishes first)`, async () => {
      const custom = source();
      buffer = await TextBuffer.load(custom);
      const reads = [];
      custom.createReadStream = () => {
        const stream = new PassThrough();
        reads.push(stream);
        return stream;
      };
      const changes = [];
      buffer.onDidChange(({ changes: edits }) => changes.push(...edits));
      const older = buffer.reload();
      const newer = buffer.reload();
      if (newestFirst) {
        reads[1].end("newest");
        await newer;
        reads[0].end("obsolete");
        await older;
      } else {
        // Two reads of identical contents must still deliver the first patch.
        // Applying and then ignoring the obsolete read would leave the latest
        // read with an empty diff and lose both its event and undo history.
        reads[0].end("newest");
        await older;
        reads[1].end("newest");
        await newer;
      }
      expect(buffer.getText()).toBe("newest");
      expect(changes.length).toBeGreaterThan(0);
      buffer.undo();
      expect(buffer.getText()).toBe("before");
    });
  }

  for (const decodedText of ["before", "decoded differently"]) {
    it(`preserves edits made during an encoding reload when disk ${decodedText === "before" ? "matches" : "differs from"} the base`, async () => {
      const custom = source();
      buffer = await TextBuffer.load(custom);
      const pendingRead = new PassThrough();
      let firstRead = true;
      custom.createReadStream = () => {
        if (firstRead) {
          firstRead = false;
          return pendingRead;
        }
        return Readable.from([Buffer.from(decodedText, "utf16le")]);
      };
      const reloads = [];
      const states = [];
      buffer.onWillReload(() => reloads.push("will-reload"));
      buffer.onDidReload(() => reloads.push("did-reload"));
      buffer.onDidChangeFileState((state) => states.push(state));

      buffer.setEncoding("utf16le");
      expect(firstRead).toBe(false);
      expect(buffer.pendingFileLoads).toBe(1);
      buffer.append(" with unsaved edits");
      pendingRead.end(Buffer.from(decodedText, "utf16le"));
      await conditionPromise(() => buffer.pendingFileLoads === 0, "encoding load reconciled");

      const expectedState = decodedText === "before" ? "modified" : "conflicted";
      expect(buffer.getText()).toBe("before with unsaved edits");
      expect(buffer.getEncoding()).toBe("utf16le");
      expect(buffer.getFileState()).toBe(expectedState);
      expect(states).toEqual(
        expectedState === "modified" ? ["modified"] : ["modified", "conflicted"],
      );
      expect(reloads).toEqual([]);
      expect(buffer.undo()).toBe(true);
      expect(buffer.getText()).toBe("before");
      expect(buffer.getFileState()).toBe(
        expectedState === "modified" ? "unmodified" : "conflicted",
      );
      expect(buffer.undo()).toBe(false);
    });
  }

  it("defers watcher reconciliation until an explicit reload finishes", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    buffer.delete([
      [0, 0],
      [0, 2],
    ]);

    const reads = [];
    custom.createReadStream = () => {
      const stream = new PassThrough();
      reads.push(stream);
      return stream;
    };
    const events = [];
    buffer.onWillReload(() => events.push("will-reload"));
    buffer.onDidReload(() => events.push("did-reload"));

    const reload = buffer.reload();
    expect(reads.length).toBe(1);
    await buffer.reconcileWatchedFile();
    expect(reads.length).toBe(1);

    reads[0].end("after");
    await conditionPromise(() => reads.length === 2, "deferred reconciliation started");
    reads[1].end("after");
    await reload;
    expect(buffer.getText()).toBe("after");
    expect(events).toEqual(["will-reload", "did-reload"]);
  });

  it("waits for active native loads before preparing a file operation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    const stream = new PassThrough();
    custom.createReadStream = () => stream;

    const load = buffer.load({ internal: true });
    let prepared = false;
    const prepare = buffer.beginFileOperation().then(() => {
      prepared = true;
    });
    await Promise.resolve();
    expect(prepared).toBe(false);

    stream.end("obsolete");
    await Promise.all([load, prepare]);
    expect(prepared).toBe(true);
    expect(buffer.getText()).toBe("before");

    custom.createReadStream = () => Readable.from([custom.text]);
    await buffer.endFileOperation();
  });

  it("waits for file observation to arm before preparing a file operation", async () => {
    let armWatch;
    watchReady = new Promise((resolve) => {
      armWatch = resolve;
    });
    const filePath = path.join(directory, "watch-starting.txt");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    let prepared = false;
    const preparation = buffer.beginFileOperation().then(() => {
      prepared = true;
    });
    try {
      await new Promise(setImmediate);
      expect(prepared).toBe(false);
      expect(buffer.fileWatchOperationDepth).toBe(1);
      armWatch();
      await preparation;
      expect(prepared).toBe(true);
      // Startup reconciliation must defer while the operation is suspended,
      // rather than deadlocking readiness or loading its intermediate state.
      expect(buffer.pendingFileReconcile).toBe(true);
      fs.writeFileSync(filePath, "after operation");
    } finally {
      armWatch();
      await preparation;
      await buffer.endFileOperation();
    }
    expect(buffer.fileWatchOperationDepth).toBe(0);
    expect(buffer.getText()).toBe("after operation");
  });

  it("waits for native watch release and restores observation at the final path", async () => {
    const oldPath = path.join(directory, "before.txt");
    const newPath = path.join(directory, "after.txt");
    fs.writeFileSync(oldPath, "before");
    buffer = await TextBuffer.load(oldPath);
    await buffer.getFileWatchStartPromise();
    const originalWatcher = handles[0];
    const closed = Promise.withResolvers();
    originalWatcher.closed = closed.promise;
    spyOn(originalWatcher, "dispose");

    let prepared = false;
    await buffer.beginFileOperation();
    const preparation = buffer.beginFileOperation({ releaseWatch: true }).then(() => {
      prepared = true;
    });
    try {
      await conditionPromise(() => originalWatcher.dispose.calls.any(), "watch close requested");
      expect(prepared).toBe(false);
      closed.resolve();
      await preparation;
      expect(prepared).toBe(true);
      fs.renameSync(oldPath, newPath);
      buffer.setPath(newPath);
      fs.writeFileSync(newPath, "changed during move");
    } finally {
      closed.resolve();
      await preparation;
      await buffer.endFileOperation();
      expect(handles.length).toBe(1);
      await buffer.endFileOperation();
    }

    expect(handles.map((handle) => handle.path)).toEqual([oldPath, newPath]);
    expect(buffer.getText()).toBe("changed during move");
    fs.writeFileSync(newPath, "changed after move");
    handles[1].invalidate();
    await conditionPromise(() => buffer.getText() === "changed after move", "watch active again");
  });

  it("rejects preparation if the native watch could not close and reobserves the original path", async () => {
    const filePath = path.join(directory, "watch-close-error.txt");
    fs.writeFileSync(filePath, "unchanged");
    buffer = await TextBuffer.load(filePath);
    await buffer.getFileWatchStartPromise();
    const closed = Promise.withResolvers();
    handles[0].closed = closed.promise;
    const failure = new Error("Native watch could not close");
    spyOn(handles[0], "dispose").and.callFake(() => closed.reject(failure));

    try {
      await expectAsync(buffer.beginFileOperation({ releaseWatch: true })).toBeRejectedWith(
        failure,
      );
    } finally {
      await buffer.endFileOperation();
    }
    expect(handles.map((handle) => handle.path)).toEqual([filePath, filePath]);
    expect(buffer.getText()).toBe("unchanged");
  });

  function prepareWorkspaceMove(registry, move) {
    const workspace = {
      fileDocuments: registry,
      fileMoveReadiness: Promise.resolve(),
      fileMoveSettlements: new Set(),
      cancelPathOpensForFileMove() {},
      project: {
        repositoryRegistry: {
          beginFileMove: () => ({ ready: Promise.resolve(), complete: async () => {} }),
        },
      },
    };
    // Exercise the actual workspace/document preparation without unrelated
    // repository discovery accidentally providing the readiness barrier.
    return Workspace.prototype.beginFileMove.call(workspace, [move]);
  }

  it("rejects workspace move readiness before an executor can mutate the filesystem", async () => {
    let rejectWatch;
    watchReady = new Promise((_resolve, reject) => {
      rejectWatch = reject;
    });
    const filePath = path.join(directory, "failed-watch-start.txt");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    const failure = Object.assign(new Error("Watch startup realpath failed"), { code: "EBADF" });
    const registry = new FileDocumentRegistry();
    const registration = registerBuffer(registry);
    const move = { oldPath: filePath, newPath: filePath + ".moved" };
    const transaction = prepareWorkspaceMove(registry, move);
    const executeNext = jasmine.createSpy("executeNext").and.callFake(() => {
      fs.renameSync(move.oldPath, move.newPath);
      return { status: "applied" };
    });
    const execution = transaction.ready.then(executeNext, (error) => error);
    try {
      await new Promise(setImmediate);
      expect(executeNext).not.toHaveBeenCalled();
      rejectWatch(failure);
      const error = await execution;
      expect(Array.from(error?.errors || [error])).toContain(failure);
      expect(executeNext).not.toHaveBeenCalled();
      await expectAsync(transaction.complete([])).toBeRejected();
      expect(buffer.fileWatchOperationDepth).toBe(0);
      expect(buffer.getPath()).toBe(filePath);
      expect(fs.existsSync(move.oldPath)).toBe(true);
      expect(fs.existsSync(move.newPath)).toBe(false);
    } finally {
      rejectWatch(failure);
      await execution;
      await transaction.complete([]).catch(() => {});
      registration.dispose();
      registry.dispose();
    }
  });

  it("keeps an outer file operation suspended when nested watch readiness fails", async () => {
    const filePath = path.join(directory, "nested-watch-start.txt");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    await buffer.getFileWatchStartPromise();
    await buffer.beginFileOperation();
    const originalReady = buffer.fileWatchStartPromise;
    const failure = Object.assign(new Error("Nested watch startup failed"), { code: "EBADF" });
    buffer.fileWatchStartPromise = Promise.reject(failure);
    buffer.fileWatchStartPromise.catch(() => {});
    const registry = new FileDocumentRegistry();
    const registration = registerBuffer(registry);
    const transaction = prepareWorkspaceMove(registry, {
      oldPath: filePath,
      newPath: filePath + ".moved",
    });
    const executeNext = jasmine.createSpy("executeNext");
    const execution = transaction.ready.then(executeNext, (error) => error);
    try {
      expect(await execution).toBe(failure);
      expect(executeNext).not.toHaveBeenCalled();
      await expectAsync(transaction.complete([])).toBeRejected();
      // Failed preparation still owns its paired endFileOperation call. The
      // registry releases it once without also releasing the outer operation.
      expect(buffer.fileWatchOperationDepth).toBe(1);
    } finally {
      await execution;
      await transaction.complete([]).catch(() => {});
      buffer.fileWatchStartPromise = originalReady;
      await buffer.endFileOperation();
      registration.dispose();
      registry.dispose();
    }
    expect(buffer.fileWatchOperationDepth).toBe(0);
    expect(buffer.getPath()).toBe(filePath);
  });

  it("reconciles custom sources only after the outermost file operation ends", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    await buffer.beginFileOperation();
    await buffer.beginFileOperation();
    custom.text = "after nested operation";
    await buffer.endFileOperation();
    expect(buffer.fileWatchOperationDepth).toBe(1);
    expect(buffer.getText()).toBe("before");
    await buffer.endFileOperation();
    expect(buffer.fileWatchOperationDepth).toBe(0);
    expect(buffer.getText()).toBe("after nested operation");
  });

  for (const kind of ["unsaved buffer", "custom source"]) {
    it(`prepares and releases a ${kind} without native file observation`, async () => {
      buffer =
        kind === "unsaved buffer"
          ? new TextBuffer({ text: "before" })
          : await TextBuffer.load(source());
      await buffer.beginFileOperation();
      expect(buffer.fileWatchOperationDepth).toBe(1);
      await buffer.endFileOperation();
      expect(buffer.fileWatchOperationDepth).toBe(0);
      expect(buffer.getText()).toBe("before");
      expect(handles.length).toBe(0);
    });
  }

  it("waits for an active baseline read to close before moving its parent directory", async () => {
    const parent = path.join(directory, "current");
    const target = path.join(parent, "owned.txt");
    fs.mkdirSync(parent);
    fs.writeFileSync(target, "before");
    buffer = await TextBuffer.load(target);
    await buffer.getFileWatchStartPromise();
    buffer.append(" with unsaved edits");

    let readStarted;
    let releaseRead;
    const started = new Promise((resolve) => {
      readStarted = resolve;
    });
    const release = new Promise((resolve) => {
      releaseRead = resolve;
    });
    const compare = buffer.buffer.baseTextMatchesFile.bind(buffer.buffer);
    let stream;
    spyOn(buffer.buffer, "baseTextMatchesFile").and.callFake((filePath, encoding) => {
      if (stream) return compare(filePath, encoding);
      // Keep the real native read open at its callback boundary. Windows denies
      // a parent-directory rename while this ordinary child read is still open.
      stream = fs.createReadStream(filePath, {
        fs: {
          open: fs.open,
          close: fs.close,
          read(...args) {
            const callback = args.pop();
            fs.read(...args, (...result) => {
              readStarted();
              release.then(() => callback(...result));
            });
          },
        },
      });
      return compare(stream, encoding);
    });
    const reconcile = buffer.reconcileWatchedFile();
    const registry = new FileDocumentRegistry();
    const registration = registerBuffer(registry);
    const move = { oldPath: parent, newPath: path.join(directory, "moved"), isDirectory: true };
    let operation;
    let ready;
    let prepared = false;
    try {
      await started;
      operation = registry.beginFileMove([move]);
      ready = operation.ready.then(() => {
        prepared = true;
        expect(stream.closed).toBe(true);
      });
      await new Promise(setImmediate);
      expect(prepared).toBe(false);
      releaseRead();
      await ready;
      await fs.promises.rename(move.oldPath, move.newPath);
      await operation.complete([move]);
      expect(buffer.getPath()).toBe(path.join(move.newPath, "owned.txt"));
      expect(buffer.getText()).toBe("before with unsaved edits");
      expect(buffer.getFileState()).toBe("modified");
      expect(fs.readFileSync(buffer.getPath(), "utf8")).toBe("before");
    } finally {
      releaseRead();
      await reconcile;
      if (ready) await ready;
      await operation?.complete([]);
      registration.dispose();
      registry.dispose();
    }
  });

  it("keeps markers and history unchanged when a pending load observes an edit and rollback", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    const range = [
      [0, 1],
      [0, 3],
    ];
    const marker = buffer.markRange(range);
    const checkpoint = buffer.createCheckpoint();
    const stream = new PassThrough();
    custom.createReadStream = () => stream;
    const changes = [];
    buffer.onDidChangeText((event) => changes.push(event));

    const load = buffer.load({ internal: true });
    buffer.setText("staged source changes");
    expect(buffer.revertToCheckpoint(checkpoint)).toBe(true);
    marker.setRange(range);
    changes.length = 0;
    stream.end(custom.text);
    await load;

    expect(buffer.getText()).toBe(custom.text);
    expect(buffer.getFileState()).toBe("unmodified");
    expect(marker.getRange().serialize()).toEqual(range);
    expect(changes).toEqual([]);
    expect(buffer.undo()).toBe(false);
  });

  it("keeps markers and history unchanged when loading synchronously after an edit and rollback", () => {
    const file = path.join(directory, "synchronous-rollback.txt");
    fs.writeFileSync(file, "before");
    buffer = TextBuffer.loadSync(file);
    const range = [
      [0, 1],
      [0, 3],
    ];
    const marker = buffer.markRange(range);
    const checkpoint = buffer.createCheckpoint();
    buffer.setText("staged source changes");
    expect(buffer.revertToCheckpoint(checkpoint)).toBe(true);
    marker.setRange(range);
    const changed = jasmine.createSpy("changed");
    buffer.onDidChangeText(changed);

    buffer.loadSync();

    expect(buffer.getText()).toBe("before");
    expect(marker.getRange().serialize()).toEqual(range);
    expect(changed).not.toHaveBeenCalled();
    expect(buffer.undo()).toBe(false);
  });

  it("releases the pending load when a custom source cannot create its stream", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    const error = new Error("Custom source failed");
    custom.createReadStream = () => {
      throw error;
    };
    await expectAsync(buffer.reload()).toBeRejectedWith(error);
    expect(buffer.pendingFileLoads).toBe(0);
    expect(buffer.getText()).toBe("before");
    custom.createReadStream = () => Readable.from(["recovered"]);
    await buffer.reload();
    expect(buffer.getText()).toBe("recovered");
  });

  it("drains a custom source change deferred during a file operation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    await changedWhileSuspended(custom, "after operation");
    expect(buffer.getText()).toBe("after operation");
    expect(buffer.pendingFileReconcile).toBe(false);
  });

  it("drains a custom source deletion deferred during a file operation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    buffer.beginFileOperation();
    custom.exists = false;
    custom.delete();
    expect(buffer.getFileState()).toBe("unmodified");
    await buffer.endFileOperation();
    expect(buffer.getFileState()).toBe("removed");
    expect(buffer.getText()).toBe("before");
  });

  it("replaces the old native reconciliation closure when switching to a custom source", async () => {
    const filePath = path.join(directory, "old-source");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    const oldReconcile = buffer.reconcileWatchedFile;
    const custom = source();
    buffer.setFile(custom);
    await buffer.load();
    expect(buffer.reconcileWatchedFile).not.toBe(oldReconcile);
    await changedWhileSuspended(custom, "custom contents");
    expect(buffer.getText()).toBe("custom contents");
    await oldReconcile();
    expect(buffer.getText()).toBe("custom contents");
  });

  function registerBuffer(registry) {
    return registry.register({
      owner: buffer,
      getPath: () => buffer.getFileMovePath(),
      setPath: (target) => buffer.relocateFile(target),
      beginFileOperation: () => buffer.beginFileOperation(),
      endFileOperation: () => buffer.endFileOperation(),
    });
  }

  for (const emitRename of [false, true]) {
    it(`preserves an opted-in custom source through relocation${emitRename ? " with provider rename events" : ""}`, async () => {
      const custom = source("decoded contents");
      const renameListeners = new Set();
      custom.onDidRename = (callback) => {
        renameListeners.add(callback);
        return { dispose: () => renameListeners.delete(callback) };
      };
      custom.setPath = async (target) => {
        custom.path = target;
        if (emitRename) for (const callback of renameListeners) callback();
      };
      buffer = await TextBuffer.load(custom);
      buffer.append(" with unsaved edits");
      const pathChanged = jasmine.createSpy("path changed");
      buffer.onDidChangePath(pathChanged);
      const registry = new FileDocumentRegistry();
      const registration = registerBuffer(registry);
      const move = { oldPath: custom.path, newPath: path.join(directory, "relocated") };
      try {
        await registry.beginFileMove([move]).complete([move]);
        expect(buffer.file).toBe(custom);
        expect(buffer.getPath()).toBe(move.newPath);
        expect(buffer.getText()).toBe("decoded contents with unsaved edits");
        expect(buffer.getFileState()).toBe("modified");
        expect(pathChanged).toHaveBeenCalledOnceWith(move.newPath);
        // A provider may deliver a second asynchronous notification after its
        // setPath promise settles; it still represents the same path change.
        if (emitRename) for (const callback of renameListeners) callback();
        expect(pathChanged).toHaveBeenCalledTimes(1);
        buffer.undo();
        expect(buffer.getText()).toBe("decoded contents");
        expect(renameListeners.size).toBe(1);
      } finally {
        registration.dispose();
        registry.dispose();
      }
    });
  }

  it("excludes custom sources that do not opt in to filesystem relocation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    expect(buffer.getFileMovePath()).toBeNull();
    const registry = new FileDocumentRegistry();
    const registration = registerBuffer(registry);
    const oldPath = custom.path;
    const move = { oldPath, newPath: path.join(directory, "unrelated") };
    try {
      const operation = registry.beginFileMove([move]);
      expect(buffer.fileWatchOperationDepth).toBe(0);
      await operation.complete([move]);
      expect(buffer.file).toBe(custom);
      expect(buffer.getPath()).toBe(oldPath);
      expect(buffer.getText()).toBe("before");
    } finally {
      registration.dispose();
      registry.dispose();
    }
  });
});
