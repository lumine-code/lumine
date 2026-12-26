const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { dialog } = require("electron");
const FileRecoveryService = require("../../src/file-recovery-service");
const fs = require("@lumine-code/fs-plus");
const fsreal = require("fs");
const EventEmitter = require("events").EventEmitter;
const { Readable } = require("node:stream");
const sinon = require("sinon");
const { escapeRegExp } = require("@lumine-code/underscore-plus");
const temp = require("@lumine-code/fs-temp").track();

describe("FileRecoveryService", function () {
  let recoveryService, recoveryDirectory, spies;

  beforeEach(() => {
    recoveryDirectory = temp.mkdirSync("lumine-spec-file-recovery");
    recoveryService = new FileRecoveryService(recoveryDirectory);
    spies = sinon.createSandbox();
  });

  afterEach(() => {
    spies.restore();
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

    it("does not start a copy when the window closes before stat returns", async () => {
      const window = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      const started = Promise.withResolvers();
      const stat = fs.stat;
      spies
        .stub(fs, "stat")
        .callThrough()
        .withArgs(filePath)
        .callsFake((target, callback) => started.resolve(() => stat(target, callback)));

      const lease = recoveryService.willSavePath(window, filePath);
      const resume = await started.promise;
      recoveryService.didCloseWindow(window);
      resume();

      assert.equal(await lease, undefined);
      assert.deepEqual(fs.listTreeSync(recoveryDirectory), []);
    });

    it("retires an unshared copy immediately when its window closes during copying", async () => {
      const closingWindow = {};
      const nextWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "old content");
      const copyStarted = pauseNextBackup(spies, filePath);
      const closingLease = recoveryService.willSavePath(closingWindow, filePath);
      const resumeCopy = await copyStarted;
      recoveryService.didCloseWindow(closingWindow);

      fs.writeFileSync(filePath, "new content");
      const admission = observeNextStat(spies, filePath);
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

    it("finishes a pending shared copy for a window that remains open", async () => {
      const closingWindow = {};
      const activeWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      const copyStarted = pauseNextBackup(spies, filePath);
      const closingLease = recoveryService.willSavePath(closingWindow, filePath);
      const resumeCopy = await copyStarted;
      const admission = observeNextStat(spies, filePath);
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

    it("waits for an in-progress restore before taking a new copy after close", async () => {
      const closingWindow = {};
      const nextWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "original");
      await recoveryService.willSavePath(closingWindow, filePath);
      fs.writeFileSync(filePath, "partial write");

      const restoreStarted = pauseNextRestore(spies, filePath);
      const restoring = recoveryService.didCrashWindow(closingWindow);
      const resumeRestore = await restoreStarted;
      recoveryService.didCloseWindow(closingWindow);

      const stat = fs.statSync(filePath);
      spies.stub(fs, "stat").callThrough().withArgs(filePath).yields(null, stat);
      const backupMkdir = spies.spy(fs, "mkdir").withArgs(recoveryDirectory);
      const nextLease = recoveryService.willSavePath(nextWindow, filePath);
      await new Promise((resolve) => setImmediate(resolve));
      const backupStartedDuringRestore = backupMkdir.called;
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
    it("does not restore a pending copy and accepts saves from the reloaded window", async () => {
      const window = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "old content");
      const copyStarted = pauseNextBackup(spies, filePath);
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

    it("emits a warning when a file can't be recovered", async () => {
      const mockWindow = {};
      const filePath = temp.path();
      fs.writeFileSync(filePath, "content");

      let logs = [];
      spies.stub(console, "log").callsFake((message) => logs.push(message));
      spies.stub(dialog, "showMessageBox");

      // Copy files to be recovered before mocking fs.createWriteStream
      await recoveryService.willSavePath(mockWindow, filePath);

      // Stub out fs.createWriteStream so that we can return a fake error when
      // attempting to copy the recovered file to its original location
      var fakeEmitter = new EventEmitter();
      var onStub = spies.stub(fakeEmitter, "on");
      onStub.withArgs("error").yields(new Error("Nope")).returns(fakeEmitter);
      onStub.withArgs("open").returns(fakeEmitter);
      spies.stub(fsreal, "createWriteStream").withArgs(filePath).returns(fakeEmitter);

      await recoveryService.didCrashWindow(mockWindow);
      let recoveryFiles = fs.listTreeSync(recoveryDirectory);
      assert.equal(recoveryFiles.length, 1);
      assert.equal(logs.length, 1);
      assert.match(logs[0], new RegExp(escapeRegExp(filePath)));
      assert.match(logs[0], new RegExp(escapeRegExp(recoveryFiles[0])));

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

function pauseNextBackup(spies, filePath) {
  const started = Promise.withResolvers();
  spies
    .stub(fsreal, "createReadStream")
    .callThrough()
    .withArgs(filePath)
    .onFirstCall()
    .callsFake(() => {
      const source = Readable.from([fs.readFileSync(filePath)]);
      started.resolve(() => source.emit("open"));
      return source;
    });
  return started.promise;
}

function observeNextStat(spies, filePath) {
  const statReturned = Promise.withResolvers();
  const stat = fs.stat;
  spies
    .stub(fs, "stat")
    .callThrough()
    .withArgs(filePath)
    .onFirstCall()
    .callsFake((target, callback) =>
      stat(target, (...args) => {
        callback(...args);
        setImmediate(statReturned.resolve);
      }),
    );
  return statReturned.promise;
}

function pauseNextRestore(spies, filePath) {
  const started = Promise.withResolvers();
  const createWriteStream = fsreal.createWriteStream;
  spies
    .stub(fsreal, "createWriteStream")
    .callThrough()
    .withArgs(filePath)
    .onFirstCall()
    .callsFake((target, options) => {
      const stream = createWriteStream(target, options);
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
