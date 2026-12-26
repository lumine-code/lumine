const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { dialog } = require("electron");
const FileRecoveryService = require("../../src/file-recovery-service");
const fs = require("@lumine-code/fs-plus");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const temp = require("@lumine-code/fs-temp").track();

describe("FileRecoveryService", function () {
  let recoveryService, recoveryDirectory;

  beforeEach(() => {
    recoveryDirectory = temp.mkdirSync("lumine-spec-file-recovery");
    recoveryService = new FileRecoveryService(recoveryDirectory);
  });

  afterEach(() => {
    try {
      temp.cleanupSync();
    } catch {
      // Ignore
    }
  });

  describe("when no crash happens during a save", () => {
    it("creates a recovery file and deletes it after saving", async () => {
      const mockWindow = {};
      const filePath = temp.path();

      fs.writeFileSync(filePath, "some content");
      const lease = await recoveryService.willSavePath(mockWindow, filePath);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "changed");
      await recoveryService.didSavePath(mockWindow, filePath, lease);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);
      assert.equal(fs.readFileSync(filePath, "utf8"), "changed");

      fs.removeSync(filePath);
    });

    it("creates only one recovery file when many windows attempt to save the same file, deleting it when the last one finishes saving it", async () => {
      const mockWindow = {};
      const anotherMockWindow = {};
      const filePath = temp.path();

      fs.writeFileSync(filePath, "some content");
      const lease = await recoveryService.willSavePath(mockWindow, filePath);
      const anotherLease = await recoveryService.willSavePath(anotherMockWindow, filePath);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "changed");
      await recoveryService.didSavePath(mockWindow, filePath, anotherLease);
      await recoveryService.didSavePath(mockWindow, filePath, lease);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);
      assert.equal(fs.readFileSync(filePath, "utf8"), "changed");

      await recoveryService.didSavePath(anotherMockWindow, filePath, anotherLease);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);
      assert.equal(fs.readFileSync(filePath, "utf8"), "changed");

      fs.removeSync(filePath);
    });
  });

  describe("when a window closes", () => {
    it("keeps the abandoned backup for manual recovery and snapshots a later save separately", async () => {
      const closingWindow = {};
      const nextWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "before the failed save");
      await recoveryService.willSavePath(closingWindow, filePath);
      fs.writeFileSync(filePath, "partial first write");
      const [abandonedCopy] = fs.listTreeSync(recoveryDirectory);
      recoveryService.didCloseWindow(closingWindow);

      fs.writeFileSync(filePath, "later complete content");
      await recoveryService.willSavePath(nextWindow, filePath);
      const beforeCrash = fs.listTreeSync(recoveryDirectory);
      fs.writeFileSync(filePath, "partial second write");
      await recoveryService.didCrashWindow(nextWindow);

      assert.equal(fs.readFileSync(filePath, "utf8"), "later complete content");
      assert.equal(beforeCrash.length, 2);
      assert.deepEqual(fs.listTreeSync(recoveryDirectory), [abandonedCopy]);
      assert.equal(fs.readFileSync(abandonedCopy, "utf8"), "before the failed save");
    });

    it("leaves the shared backup active only for windows that still hold leases", async () => {
      const closingWindow = {};
      const activeWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      const [first, second, third, fourth] = await Promise.all([
        recoveryService.willSavePath(closingWindow, filePath),
        recoveryService.willSavePath(closingWindow, filePath),
        recoveryService.willSavePath(activeWindow, filePath),
        recoveryService.willSavePath(activeWindow, filePath),
      ]);
      recoveryService.didCloseWindow(closingWindow);
      recoveryService.didCloseWindow(closingWindow);
      await recoveryService.didSavePath(closingWindow, filePath, first);
      await recoveryService.didSavePath(closingWindow, filePath, second);

      await recoveryService.didSavePath(activeWindow, filePath, third);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);
      await recoveryService.didSavePath(activeWindow, filePath, fourth);
      assert.deepEqual(fs.listTreeSync(recoveryDirectory), []);
    });

    it("does not start a copy when the window closes before stat returns", async (t) => {
      const window = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      const started = Promise.withResolvers();
      interceptNext(t, "stat", filePath, (stat, callback) =>
        started.resolve(() => stat(filePath, callback)),
      );

      const lease = recoveryService.willSavePath(window, filePath);
      const resume = await started.promise;
      recoveryService.didCloseWindow(window);
      resume();

      assert.equal(await lease, undefined);
      assert.deepEqual(fs.listTreeSync(recoveryDirectory), []);
    });

    it("retires an unshared copy immediately when its window closes during copying", async (t) => {
      const closingWindow = {};
      const nextWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "old content");
      const copyStarted = pauseNextBackup(t, filePath);
      const closingLease = recoveryService.willSavePath(closingWindow, filePath);
      const resumeCopy = await copyStarted;
      recoveryService.didCloseWindow(closingWindow);

      fs.writeFileSync(filePath, "new content");
      const admission = observeNextStat(t, filePath);
      const nextLease = recoveryService.willSavePath(nextWindow, filePath);
      await admission;
      resumeCopy();
      const [abandoned, live] = await Promise.all([closingLease, nextLease]);

      assert.ok(Number.isInteger(live));
      fs.writeFileSync(filePath, "partial write");
      await recoveryService.didCrashWindow(nextWindow);
      assert.equal(fs.readFileSync(filePath, "utf8"), "new content");
      assert.equal(abandoned, undefined);
    });

    it("finishes a pending shared copy for a window that remains open", async (t) => {
      const closingWindow = {};
      const activeWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      const copyStarted = pauseNextBackup(t, filePath);
      const closingLease = recoveryService.willSavePath(closingWindow, filePath);
      const resumeCopy = await copyStarted;
      const admission = observeNextStat(t, filePath);
      const activeLease = recoveryService.willSavePath(activeWindow, filePath);
      await admission;
      recoveryService.didCloseWindow(closingWindow);
      resumeCopy();
      const [abandoned, live] = await Promise.all([closingLease, activeLease]);

      assert.equal(abandoned, undefined);
      assert.ok(Number.isInteger(live));
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);
      await recoveryService.didSavePath(activeWindow, filePath, live);
      assert.deepEqual(fs.listTreeSync(recoveryDirectory), []);
    });

    it("waits for an in-progress restore before taking a new copy after close", async (t) => {
      const closingWindow = {};
      const nextWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      await recoveryService.willSavePath(closingWindow, filePath);
      fs.writeFileSync(filePath, "partial write");

      const restoreStarted = pauseNextRestore(t, filePath);
      const restoring = recoveryService.didCrashWindow(closingWindow);
      const resumeRestore = await restoreStarted;
      recoveryService.didCloseWindow(closingWindow);

      const stat = fs.statSync(filePath);
      interceptNext(t, "stat", filePath, (_stat, callback) => callback(null, stat));
      const backupMkdir = t.mock.method(fs, "mkdir");
      const nextLease = recoveryService.willSavePath(nextWindow, filePath);
      await new Promise((resolve) => setImmediate(resolve));
      const backupStartedDuringRestore = backupMkdir.mock.calls.some(
        (call) => call.arguments[0] === recoveryDirectory,
      );
      resumeRestore();
      const [lease] = await Promise.all([nextLease, restoring]);

      assert.equal(backupStartedDuringRestore, false);
      assert.ok(Number.isInteger(lease));
      fs.writeFileSync(filePath, "another partial write");
      await recoveryService.didCrashWindow(nextWindow);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");
    });
  });

  describe("when a crash happens during a save", () => {
    it("does not restore a pending copy and accepts saves from the reloaded window", async (t) => {
      const window = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "old content");
      const copyStarted = pauseNextBackup(t, filePath);
      const pendingLease = recoveryService.willSavePath(window, filePath);
      const resumeCopy = await copyStarted;
      fs.writeFileSync(filePath, "new content");

      await recoveryService.didCrashWindow(window);
      resumeCopy();
      assert.equal(await pendingLease, undefined);
      assert.equal(fs.readFileSync(filePath, "utf8"), "new content");

      assert.ok(Number.isInteger(await recoveryService.willSavePath(window, filePath)));
      fs.writeFileSync(filePath, "partial write");
      await recoveryService.didCrashWindow(window);
      assert.equal(fs.readFileSync(filePath, "utf8"), "new content");
    });

    it("keeps recovery for an overlapping save in the same window after the first lease is released", async () => {
      const window = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");

      const [firstLease, secondLease] = await Promise.all([
        recoveryService.willSavePath(window, filePath),
        recoveryService.willSavePath(window, filePath),
      ]);
      assert.ok(Number.isInteger(firstLease) && firstLease > 0);
      assert.ok(Number.isInteger(secondLease) && secondLease > 0);
      assert.notEqual(firstLease, secondLease);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      await recoveryService.didSavePath(window, filePath, firstLease);
      await recoveryService.didSavePath(window, filePath, firstLease);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "partial write");
      await recoveryService.didCrashWindow(window);
      assert.equal(fs.readFileSync(filePath, "utf8"), "original");
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);

      fs.removeSync(filePath);
    });

    it("restores the created recovery file and deletes it", async () => {
      const mockWindow = {};
      const filePath = temp.path();

      fs.writeFileSync(filePath, "some content");
      await recoveryService.willSavePath(mockWindow, filePath);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "changed");
      await recoveryService.didCrashWindow(mockWindow);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);
      assert.equal(fs.readFileSync(filePath, "utf8"), "some content");

      fs.removeSync(filePath);
    });

    it("restores the created recovery file when many windows attempt to save the same file and one of them crashes", async () => {
      const mockWindow = {};
      const anotherMockWindow = {};
      const filePath = temp.path();

      fs.writeFileSync(filePath, "A");
      await recoveryService.willSavePath(mockWindow, filePath);
      fs.writeFileSync(filePath, "B");
      await recoveryService.willSavePath(anotherMockWindow, filePath);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "C");

      await recoveryService.didCrashWindow(mockWindow);
      assert.equal(fs.readFileSync(filePath, "utf8"), "A");
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);

      fs.writeFileSync(filePath, "D");
      await recoveryService.willSavePath(mockWindow, filePath);
      fs.writeFileSync(filePath, "E");
      await recoveryService.willSavePath(anotherMockWindow, filePath);
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 1);

      fs.writeFileSync(filePath, "F");

      await recoveryService.didCrashWindow(anotherMockWindow);
      assert.equal(fs.readFileSync(filePath, "utf8"), "D");
      assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);

      fs.removeSync(filePath);
    });

    it("emits a warning when a file can't be recovered", async (t) => {
      const mockWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "content");

      const log = t.mock.method(console, "log", () => {});
      const show = t.mock.method(dialog, "showMessageBox", async () => ({}));

      await recoveryService.willSavePath(mockWindow, filePath);
      interceptNext(t, "createWriteStream", filePath, () => {
        const output = new EventEmitter();
        queueMicrotask(() => output.emit("error", new Error("Nope")));
        return output;
      });

      await recoveryService.didCrashWindow(mockWindow);
      const recoveryFiles = fs.listTreeSync(recoveryDirectory);
      assert.equal(recoveryFiles.length, 1);
      assert.equal(log.mock.callCount(), 1);
      const [detail] = log.mock.calls[0].arguments;
      assert.ok(detail.includes(filePath));
      assert.ok(detail.includes(recoveryFiles[0]));
      assert.equal(show.mock.callCount(), 1);
      assert.equal(show.mock.calls[0].arguments[1].detail, detail);
      fs.removeSync(filePath);
    });
  });

  it("doesn't create a recovery file when the file that's being saved doesn't exist yet", async () => {
    const mockWindow = {};

    const lease = await recoveryService.willSavePath(mockWindow, "a-file-that-doesnt-exist");
    assert.equal(lease, undefined);
    assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);

    await recoveryService.didSavePath(mockWindow, "a-file-that-doesnt-exist", lease);
    assert.equal(fs.listTreeSync(recoveryDirectory).length, 0);
  });
});

// Pause only the first matching operation. Other files and subsequent calls use real I/O.
function interceptNext(t, method, filePath, handle) {
  const original = fs[method].bind(fs);
  const replacement = t.mock.method(fs, method, (target, ...args) => {
    if (target !== filePath) return original(target, ...args);
    replacement.mock.restore();
    return handle(original, ...args);
  });
}

function pauseNextBackup(t, filePath) {
  const started = Promise.withResolvers();
  interceptNext(t, "createReadStream", filePath, () => {
    const source = Readable.from([fs.readFileSync(filePath)]);
    started.resolve(() => source.emit("open"));
    return source;
  });
  return started.promise;
}

function observeNextStat(t, filePath) {
  const statReturned = Promise.withResolvers();
  interceptNext(t, "stat", filePath, (stat, callback) => {
    stat(filePath, (...args) => {
      callback(...args);
      setImmediate(statReturned.resolve);
    });
  });
  return statReturned.promise;
}

function pauseNextRestore(t, filePath) {
  const started = Promise.withResolvers();
  interceptNext(t, "createWriteStream", filePath, (createWriteStream, options) => {
    const stream = createWriteStream(filePath, options);
    const emit = stream.emit;
    stream.emit = function (event, ...args) {
      if (event !== "open") return emit.call(this, event, ...args);
      stream.emit = emit;
      // The target has been opened and truncated. Delay piping the backup.
      started.resolve(() => emit.call(this, event, ...args));
      return true;
    };
    return stream;
  });
  return started.promise;
}
