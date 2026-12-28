const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough, Readable } = require("stream");
const TextBuffer = require("../../../src/buffer/text-buffer");
const FileDocumentRegistry = require("../../../src/workspace/items/file-document-registry");
const FileMoveCoordinator = require("../../../src/workspace/items/file-move-coordinator");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("TextBuffer deferred file observation", () => {
  let originalLumine;
  let directory;
  let buffer;
  let handles;
  let watchReady;

  beforeEach(() => {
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
    assert.equal(buffer.pendingFileReconcile, true);
    await buffer.endFileOperation();
  }

  for (const mode of ["async", "sync"]) {
    it(`initializes an allowed missing ${mode} load and reads a subsequent creation`, async () => {
      const filePath = path.join(directory, "not-created-yet");
      buffer = mode === "async" ? await TextBuffer.load(filePath) : TextBuffer.loadSync(filePath);
      assert.equal(buffer.loaded, true);
      assert.equal(buffer.didHaveFileOnDisk, false);
      fs.writeFileSync(filePath, "created after load");
      handles[0].change([{ action: "created", path: filePath }]);
      await conditionPromise(
        () => buffer.getText() === "created after load",
        "created file loaded",
      );
      assert.equal(buffer.getText(), "created after load");
      assert.equal(buffer.getFileState(), "unmodified");
    });
  }

  it("uses the first read to reconcile an armed watch for a large document", async (t) => {
    const file = path.join(directory, "armed.txt");
    fs.writeFileSync(file, "smaller since the probe");
    const read = t.mock.method(fs, "createReadStream");
    const check = t.mock.method(fs, "existsSync");
    buffer = await TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getText(), "smaller since the probe");
    assert.equal(buffer.pendingFileReconcile, false);
    assert.equal(read.mock.calls.filter(({ arguments: [name] }) => name === file).length, 1);
    assert.equal(check.mock.calls.filter(({ arguments: [name] }) => name === file).length, 0);
  });

  it("serializes the saved digest immediately while edits keep their own text", async (t) => {
    const file = path.join(directory, "saved.lst");
    const source = "\ufeff" + "x".repeat(65531) + "😀\r\nend";
    fs.writeFileSync(file, source);
    const expected = require("node:crypto")
      .createHash("sha256")
      .update(source, "utf16le")
      .digest("hex");
    const PendingDigest = require("../../../src/buffer/file/pending-digest");
    const advance = t.mock.method(PendingDigest.prototype, "advance");
    buffer = await TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    assert.equal(advance.mock.callCount(), 0);
    buffer.append("unsaved");
    const saved = buffer.serialize();
    assert.equal(saved.digestWhenLastPersisted, expected);
    assert.equal(buffer.digestWhenLastPersisted, expected);
    assert.equal(buffer.buffer.baseTextDigest(), expected);
    assert.equal(advance.mock.callCount(), 1);
    const restored = await TextBuffer.deserialize(saved);
    try {
      assert.equal(restored.getText(), source + "unsaved");
      assert.equal(restored.getFileState(), "modified");
    } finally {
      restored.destroy();
    }
  });

  it("stops a pending digest when a large buffer closes before its first slice", async (t) => {
    const file = path.join(directory, "closing.lst");
    fs.writeFileSync(file, "x".repeat(65537));
    const PendingDigest = require("../../../src/buffer/file/pending-digest");
    const stop = t.mock.method(PendingDigest.prototype, "stop");
    const advance = t.mock.method(PendingDigest.prototype, "advance");
    buffer = await TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    buffer.destroy();
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(advance.mock.callCount(), 0);
  });

  it("arms a large file across multiple timer ticks without a second read", async (t) => {
    const file = path.join(directory, "arming.txt");
    fs.writeFileSync(file, "first");
    const arm = Promise.withResolvers();
    watchReady = arm.promise;
    const read = t.mock.method(fs, "createReadStream");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const opening = TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    t.mock.timers.tick(32);
    await new Promise(setImmediate);
    assert.ok(!read.mock.calls.some((call) => call.arguments[0] === file));
    fs.writeFileSync(file, "later");
    arm.resolve();
    buffer = await opening;
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getText(), "later");
    assert.equal(read.mock.calls.filter((call) => call.arguments[0] === file).length, 1);
  });

  it("cancels a large opening while the watcher is still starting", async (t) => {
    const file = path.join(directory, "cancelled.txt");
    fs.writeFileSync(file, "first");
    const arm = Promise.withResolvers();
    watchReady = arm.promise;
    const read = t.mock.method(fs, "createReadStream");
    const controller = new AbortController();
    const opening = TextBuffer.load(file, {
      initialFileSize: 16 * 1024 * 1024,
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(opening, { name: "AbortError" });
    arm.resolve();
    await new Promise(setImmediate);
    assert.equal(handles.length, 1);
    assert.ok(!read.mock.calls.some((call) => call.arguments[0] === file));
  });

  it("reconciles an invalidation that arrives during the first watched read", async (t) => {
    const file = path.join(directory, "during.txt");
    fs.writeFileSync(file, "before");
    const entered = Promise.withResolvers();
    const first = new PassThrough();
    const read = t.mock.method(fs, "createReadStream");
    read.mock.mockImplementationOnce(() => {
      entered.resolve();
      return first;
    });
    const load = TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    await entered.promise;
    fs.writeFileSync(file, "changed");
    handles[0].invalidate();
    first.end("before");
    buffer = await load;
    await conditionPromise(
      () => buffer.getText() === "changed",
      "watcher caught a concurrent write",
    );
    assert.equal(read.mock.calls.filter(({ arguments: [name] }) => name === file).length, 2);
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("still opens on a slow watch and reconciles after the watcher finally arms", async () => {
    const file = path.join(directory, "slow.txt");
    fs.writeFileSync(file, "old");
    const arm = Promise.withResolvers();
    watchReady = arm.promise;
    buffer = await TextBuffer.load(file, { initialFileSize: 16 * 1024 * 1024 });
    assert.equal(buffer.getText(), "old");
    fs.writeFileSync(file, "current");
    arm.resolve();
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getText(), "current");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("waits for a replacement read when a watch event supersedes startup", async (t) => {
    const file = path.join(directory, "replaced.txt");
    fs.writeFileSync(file, "before");
    const arm = Promise.withResolvers();
    watchReady = arm.promise;
    buffer = await TextBuffer.load(file);
    const load = buffer.load.bind(buffer);
    const read = t.mock.method(buffer, "load");
    read.mock.mockImplementationOnce(async (options) => {
      const result = await load(options);
      fs.writeFileSync(file, "replaced");
      handles[0].change([{ action: "deleted", path: file }]);
      return result;
    });
    arm.resolve();
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getText(), "replaced");
    assert.equal(buffer.pendingFileLoads, 0);
    assert.equal(read.mock.callCount(), 2);
  });

  it("waits for the latest comparison before reporting a recovered empty edit reconciled", async (t) => {
    const file = path.join(directory, "recovered.txt");
    fs.writeFileSync(file, "original");
    buffer = await TextBuffer.load(file);
    await buffer.getFileWatchStartPromise();
    buffer.setText("");
    const snapshot = buffer.serialize({ textSnapshots: true, history: true });
    buffer.destroy();
    fs.unlinkSync(file);
    buffer = await TextBuffer.deserialize(snapshot);
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getFileState(), "removed");

    const states = [];
    buffer.onDidChangeFileState((state) => states.push(state));
    const compare = buffer.compareFileWithBaseText.bind(buffer);
    const read = t.mock.method(buffer, "compareFileWithBaseText");
    for (const [index, text] of ["intermediate", "external revision"].entries()) {
      read.mock.mockImplementationOnce(async (...args) => {
        const result = await compare(...args);
        fs.writeFileSync(file, text);
        handles.at(-1).invalidate();
        return result;
      }, index);
    }
    fs.writeFileSync(file, "");
    await buffer.reconcileWatchedFile();
    assert.equal(buffer.getFileState(), "conflicted");
    assert.deepEqual(states, ["conflicted"]);
    assert.equal(buffer.getText(), "");
    assert.equal(buffer.canSaveAutomatically(), false);
    assert.equal(fs.readFileSync(file, "utf8"), "external revision");
    assert.equal(read.mock.callCount(), 3);
  });

  it("treats a successful read as evidence of a creation since the file probe", async () => {
    const file = path.join(directory, "created.txt");
    fs.writeFileSync(file, "created");
    buffer = await TextBuffer.load(file, { initialFileSize: -1 });
    await buffer.getFileWatchStartPromise();
    await conditionPromise(() => buffer.pendingFileLoads === 0, "initial reads finished");
    assert.equal(buffer.didHaveFileOnDisk, true);
    fs.unlinkSync(file);
    await buffer.reconcileWatchedFile();
    assert.equal(buffer.getFileState(), "removed");
    assert.equal(buffer.getText(), "created");
  });

  it("does not mark an unsaved file removed before it has ever been on disk", async () => {
    const file = path.join(directory, "absent.txt");
    buffer = await TextBuffer.load(file, { initialFileSize: -1 });
    await buffer.getFileWatchStartPromise();
    buffer.setText("draft");
    await buffer.reconcileWatchedFile();
    assert.equal(buffer.getFileState(), "modified");
    assert.equal(buffer.didHaveFileOnDisk, false);
    assert.equal(buffer.getText(), "draft");
  });

  it("reports a deletion during an automatic read without emitting reload events", async (t) => {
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
    const load = t.mock.method(buffer.buffer, "load", function (...args) {
      return readGate.then(() => originalLoad.apply(this, args));
    });
    const states = [];
    const reloads = [];
    buffer.onDidChangeFileState((state) => states.push(state));
    buffer.onWillReload(() => reloads.push("will-reload"));
    buffer.onDidReload(() => reloads.push("did-reload"));

    handles[0].invalidate();
    assert.equal(load.mock.callCount(), 1);
    // The existence check succeeded, but the native reader has not opened the
    // file yet. Its real ENOENT must report deletion without a text reload.
    fs.unlinkSync(filePath);
    releaseRead();
    await conditionPromise(
      () => buffer.getFileState() === "removed" && buffer.pendingFileLoads === 0,
      "in-flight read observed deletion",
    );
    assert.equal(buffer.getText(), "before");
    assert.deepEqual(states, ["removed"]);
    assert.deepEqual(reloads, []);

    fs.writeFileSync(filePath, "recreated on disk");
    handles[0].invalidate();
    await conditionPromise(
      () => buffer.getText() === "recreated on disk" && buffer.pendingFileLoads === 0,
      "recreated file reloaded",
    );
    assert.equal(buffer.getFileState(), "unmodified");
    assert.deepEqual(states, ["removed", "unmodified"]);
    assert.deepEqual(reloads, ["will-reload", "did-reload"]);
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
      assert.equal(buffer.getText(), "newest");
      assert.ok(changes.length > 0);
      buffer.undo();
      assert.equal(buffer.getText(), "before");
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
      assert.equal(firstRead, false);
      assert.equal(buffer.pendingFileLoads, 1);
      buffer.append(" with unsaved edits");
      pendingRead.end(Buffer.from(decodedText, "utf16le"));
      await conditionPromise(() => buffer.pendingFileLoads === 0, "encoding load reconciled");

      const expectedState = decodedText === "before" ? "modified" : "conflicted";
      assert.equal(buffer.getText(), "before with unsaved edits");
      assert.equal(buffer.getEncoding(), "utf16le");
      assert.equal(buffer.getFileState(), expectedState);
      assert.deepEqual(
        states,
        expectedState === "modified" ? ["modified"] : ["modified", "conflicted"],
      );
      assert.deepEqual(reloads, []);
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "before");
      assert.equal(
        buffer.getFileState(),
        expectedState === "modified" ? "unmodified" : "conflicted",
      );
      assert.equal(buffer.undo(), false);
    });
  }

  it("allows the newest watch check to finish ahead of an obsolete custom read", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    const reads = [];
    custom.createReadStream = () => {
      const stream = new PassThrough();
      reads.push(stream);
      return stream;
    };
    const older = buffer.reconcileWatchedFile();
    const newer = buffer.reconcileWatchedFile();
    assert.equal(reads.length, 2);
    reads[1].end("newest");
    await newer;
    assert.equal(buffer.getText(), "newest");
    reads[0].end("obsolete");
    await older;
    assert.equal(buffer.getText(), "newest");
    assert.equal(buffer.pendingFileLoads, 0);
  });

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
    assert.equal(reads.length, 1);
    await buffer.reconcileWatchedFile();
    assert.equal(reads.length, 1);

    reads[0].end("after");
    await conditionPromise(() => reads.length === 2, "deferred reconciliation started");
    reads[1].end("after");
    await reload;
    assert.equal(buffer.getText(), "after");
    assert.deepEqual(events, ["will-reload", "did-reload"]);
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
    assert.equal(prepared, false);

    stream.end("obsolete");
    await Promise.all([load, prepare]);
    assert.equal(prepared, true);
    assert.equal(buffer.getText(), "before");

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
      assert.equal(prepared, false);
      assert.equal(buffer.fileWatchOperationDepth, 1);
      armWatch();
      await preparation;
      assert.equal(prepared, true);
      // Startup reconciliation must defer while the operation is suspended,
      // rather than deadlocking readiness or loading its intermediate state.
      assert.equal(buffer.pendingFileReconcile, true);
      fs.writeFileSync(filePath, "after operation");
    } finally {
      armWatch();
      await preparation;
      await buffer.endFileOperation();
    }
    assert.equal(buffer.fileWatchOperationDepth, 0);
    assert.equal(buffer.getText(), "after operation");
  });

  it("waits for native watch release and restores observation at the final path", async (t) => {
    const oldPath = path.join(directory, "before.txt");
    const newPath = path.join(directory, "after.txt");
    fs.writeFileSync(oldPath, "before");
    buffer = await TextBuffer.load(oldPath);
    await buffer.getFileWatchStartPromise();
    const originalWatcher = handles[0];
    const closed = Promise.withResolvers();
    originalWatcher.closed = closed.promise;
    t.mock.method(originalWatcher, "dispose", () => {});

    let prepared = false;
    await buffer.beginFileOperation();
    const preparation = buffer.beginFileOperation({ releaseWatch: true }).then(() => {
      prepared = true;
    });
    try {
      await conditionPromise(
        () => originalWatcher.dispose.mock.callCount() > 0,
        "watch close requested",
      );
      assert.equal(prepared, false);
      closed.resolve();
      await preparation;
      assert.equal(prepared, true);
      fs.renameSync(oldPath, newPath);
      buffer.setPath(newPath);
      fs.writeFileSync(newPath, "changed during move");
    } finally {
      closed.resolve();
      await preparation;
      await buffer.endFileOperation();
      assert.equal(handles.length, 1);
      await buffer.endFileOperation();
    }

    assert.deepEqual(
      handles.map((handle) => handle.path),
      [oldPath, newPath],
    );
    assert.equal(buffer.getText(), "changed during move");
    fs.writeFileSync(newPath, "changed after move");
    handles[1].invalidate();
    await conditionPromise(() => buffer.getText() === "changed after move", "watch active again");
  });

  it("rejects preparation if the native watch could not close and reobserves the original path", async (t) => {
    const filePath = path.join(directory, "watch-close-error.txt");
    fs.writeFileSync(filePath, "unchanged");
    buffer = await TextBuffer.load(filePath);
    await buffer.getFileWatchStartPromise();
    const closed = Promise.withResolvers();
    handles[0].closed = closed.promise;
    const failure = new Error("Native watch could not close");
    t.mock.method(handles[0], "dispose", () => closed.reject(failure));

    try {
      await assert.rejects(
        buffer.beginFileOperation({ releaseWatch: true }),
        (thrown) => thrown === failure,
      );
    } finally {
      await buffer.endFileOperation();
    }
    assert.deepEqual(
      handles.map((handle) => handle.path),
      [filePath, filePath],
    );
    assert.equal(buffer.getText(), "unchanged");
  });

  function prepareWorkspaceMove(registry, move) {
    // Repository discovery must not accidentally provide the readiness barrier.
    return new FileMoveCoordinator().begin([move], {
      documents: registry,
      repositories: {
        beginFileMove: () => ({ ready: Promise.resolve(), complete: async () => {} }),
      },
      cancelPathOpens() {},
    });
  }

  it("rejects workspace move readiness before an executor can mutate the filesystem", async (t) => {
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
    const executeNext = t.mock.fn(() => {
      fs.renameSync(move.oldPath, move.newPath);
      return { status: "applied" };
    });
    const execution = transaction.ready.then(executeNext, (error) => error);
    try {
      await new Promise(setImmediate);
      assert.equal(executeNext.mock.callCount(), 0);
      rejectWatch(failure);
      const error = await execution;
      assert.ok(Array.from(error?.errors || [error]).includes(failure));
      assert.equal(executeNext.mock.callCount(), 0);
      await assert.rejects(transaction.complete([]));
      assert.equal(buffer.fileWatchOperationDepth, 0);
      assert.equal(buffer.getPath(), filePath);
      assert.equal(fs.existsSync(move.oldPath), true);
      assert.equal(fs.existsSync(move.newPath), false);
    } finally {
      rejectWatch(failure);
      await execution;
      await transaction.complete([]).catch(() => {});
      registration.dispose();
      registry.dispose();
    }
  });

  it("keeps an outer file operation suspended when nested watch readiness fails", async (t) => {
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
    const executeNext = t.mock.fn();
    const execution = transaction.ready.then(executeNext, (error) => error);
    try {
      assert.equal(await execution, failure);
      assert.equal(executeNext.mock.callCount(), 0);
      await assert.rejects(transaction.complete([]));
      // Failed preparation still owns its paired endFileOperation call. The
      // registry releases it once without also releasing the outer operation.
      assert.equal(buffer.fileWatchOperationDepth, 1);
    } finally {
      await execution;
      await transaction.complete([]).catch(() => {});
      buffer.fileWatchStartPromise = originalReady;
      await buffer.endFileOperation();
      registration.dispose();
      registry.dispose();
    }
    assert.equal(buffer.fileWatchOperationDepth, 0);
    assert.equal(buffer.getPath(), filePath);
  });

  it("reconciles custom sources only after the outermost file operation ends", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    await buffer.beginFileOperation();
    await buffer.beginFileOperation();
    custom.text = "after nested operation";
    await buffer.endFileOperation();
    assert.equal(buffer.fileWatchOperationDepth, 1);
    assert.equal(buffer.getText(), "before");
    await buffer.endFileOperation();
    assert.equal(buffer.fileWatchOperationDepth, 0);
    assert.equal(buffer.getText(), "after nested operation");
  });

  for (const kind of ["unsaved buffer", "custom source"]) {
    it(`prepares and releases a ${kind} without native file observation`, async () => {
      buffer =
        kind === "unsaved buffer"
          ? new TextBuffer({ text: "before" })
          : await TextBuffer.load(source());
      await buffer.beginFileOperation();
      assert.equal(buffer.fileWatchOperationDepth, 1);
      await buffer.endFileOperation();
      assert.equal(buffer.fileWatchOperationDepth, 0);
      assert.equal(buffer.getText(), "before");
      assert.equal(handles.length, 0);
    });
  }

  it("waits for an active baseline read to close before moving its parent directory", async (t) => {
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
    t.mock.method(buffer.buffer, "baseTextMatchesFile", (filePath, encoding) => {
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
        assert.equal(stream.closed, true);
      });
      await new Promise(setImmediate);
      assert.equal(prepared, false);
      releaseRead();
      await ready;
      await fs.promises.rename(move.oldPath, move.newPath);
      await operation.complete([move]);
      assert.equal(buffer.getPath(), path.join(move.newPath, "owned.txt"));
      assert.equal(buffer.getText(), "before with unsaved edits");
      assert.equal(buffer.getFileState(), "modified");
      assert.equal(fs.readFileSync(buffer.getPath(), "utf8"), "before");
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
    assert.equal(buffer.revertToCheckpoint(checkpoint), true);
    marker.setRange(range);
    changes.length = 0;
    stream.end(custom.text);
    await load;

    assert.equal(buffer.getText(), custom.text);
    assert.equal(buffer.getFileState(), "unmodified");
    assert.deepEqual(marker.getRange().serialize(), range);
    assert.deepEqual(changes, []);
    assert.equal(buffer.undo(), false);
  });

  it("keeps markers and history unchanged when loading synchronously after an edit and rollback", (t) => {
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
    assert.equal(buffer.revertToCheckpoint(checkpoint), true);
    marker.setRange(range);
    const changed = t.mock.fn();
    buffer.onDidChangeText(changed);

    buffer.loadSync();

    assert.equal(buffer.getText(), "before");
    assert.deepEqual(marker.getRange().serialize(), range);
    assert.equal(changed.mock.callCount(), 0);
    assert.equal(buffer.undo(), false);
  });

  it("releases the pending load when a custom source cannot create its stream", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    const error = new Error("Custom source failed");
    custom.createReadStream = () => {
      throw error;
    };
    await assert.rejects(buffer.reload(), (thrown) => thrown === error);
    assert.equal(buffer.pendingFileLoads, 0);
    assert.equal(buffer.getText(), "before");
    custom.createReadStream = () => Readable.from(["recovered"]);
    await buffer.reload();
    assert.equal(buffer.getText(), "recovered");
  });

  it("drains a custom source change deferred during a file operation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    await changedWhileSuspended(custom, "after operation");
    assert.equal(buffer.getText(), "after operation");
    assert.equal(buffer.pendingFileReconcile, false);
  });

  it("drains a custom source deletion deferred during a file operation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    buffer.beginFileOperation();
    custom.exists = false;
    custom.delete();
    assert.equal(buffer.getFileState(), "unmodified");
    await buffer.endFileOperation();
    assert.equal(buffer.getFileState(), "removed");
    assert.equal(buffer.getText(), "before");
  });

  it("replaces the old native reconciliation closure when switching to a custom source", async () => {
    const filePath = path.join(directory, "old-source");
    fs.writeFileSync(filePath, "before");
    buffer = await TextBuffer.load(filePath);
    const oldReconcile = buffer.reconcileWatchedFile;
    const custom = source();
    buffer.setFile(custom);
    await buffer.load();
    assert.notEqual(buffer.reconcileWatchedFile, oldReconcile);
    await changedWhileSuspended(custom, "custom contents");
    assert.equal(buffer.getText(), "custom contents");
    await oldReconcile();
    assert.equal(buffer.getText(), "custom contents");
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
    it(`preserves an opted-in custom source through relocation${emitRename ? " with provider rename events" : ""}`, async (t) => {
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
      const pathChanged = t.mock.fn();
      buffer.onDidChangePath(pathChanged);
      const registry = new FileDocumentRegistry();
      const registration = registerBuffer(registry);
      const move = { oldPath: custom.path, newPath: path.join(directory, "relocated") };
      try {
        await registry.beginFileMove([move]).complete([move]);
        assert.equal(buffer.file, custom);
        assert.equal(buffer.getPath(), move.newPath);
        assert.equal(buffer.getText(), "decoded contents with unsaved edits");
        assert.equal(buffer.getFileState(), "modified");
        assert.deepEqual(globalThis.callArgs(pathChanged), [[move.newPath]]);
        // A provider may deliver a second asynchronous notification after its
        // setPath promise settles; it still represents the same path change.
        if (emitRename) for (const callback of renameListeners) callback();
        assert.equal(pathChanged.mock.callCount(), 1);
        buffer.undo();
        assert.equal(buffer.getText(), "decoded contents");
        assert.equal(renameListeners.size, 1);
      } finally {
        registration.dispose();
        registry.dispose();
      }
    });
  }

  it("excludes custom sources that do not opt in to filesystem relocation", async () => {
    const custom = source();
    buffer = await TextBuffer.load(custom);
    assert.equal(buffer.getFileMovePath(), null);
    const registry = new FileDocumentRegistry();
    const registration = registerBuffer(registry);
    const oldPath = custom.path;
    const move = { oldPath, newPath: path.join(directory, "unrelated") };
    try {
      const operation = registry.beginFileMove([move]);
      assert.equal(buffer.fileWatchOperationDepth, 0);
      await operation.complete([move]);
      assert.equal(buffer.file, custom);
      assert.equal(buffer.getPath(), oldPath);
      assert.equal(buffer.getText(), "before");
    } finally {
      registration.dispose();
      registry.dispose();
    }
  });
});
