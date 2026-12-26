const { describe, before, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { isEqual } = require("@lumine-code/underscore-plus");
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const { Writable, Transform } = require("stream");
const temp = require("../../spec/text-buffer-helpers/temp");
const { Disposable } = require("@lumine-code/event-kit");
const Point = require("../../src/point");
const Range = require("../../src/range");
const TextBuffer = require("../../src/text-buffer");
const { SaveCancelledError } = require("../../src/save-errors");
const TextBufferFile = require("../../src/text-buffer-file");
const TextStore = require("../../src/text-store");
const fsAdmin = require("@lumine-code/fs-admin");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

let winattr = null;

async function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe("TextBuffer IO", () => {
  let buffer, buffer2;

  before(async () => {
    if (process.platform === "win32") winattr = await import("winattr");
  });

  afterEach(async () => {
    if (buffer) buffer.destroy();
    if (buffer2) buffer2.destroy();

    await lumine.fileWatchClient.settlePendingTeardown();
  });

  describe(".load", () => {
    it("resolves with a buffer containing the given file's text", async () => {
      const filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "abc");

      buffer = await TextBuffer.load(filePath);
      assert.equal(buffer.getText(), "abc");
      assert.equal(buffer.getFileState(), "unmodified");
      assert.equal(buffer.undo(), false);
      assert.equal(buffer.getText(), "abc");
    });

    it("resolves with an empty buffer if there is no file at the given path", async () => {
      const filePath = "does-not-exist.txt";
      buffer = await TextBuffer.load(filePath);
      assert.equal(buffer.getText(), "");
      assert.equal(buffer.getFileState(), "unmodified");
      assert.equal(buffer.undo(), false);
      assert.equal(buffer.getText(), "");
    });

    it("rejects if the given path is a directory", async () => {
      const dirPath = temp.mkdirSync("lumine");
      await assert.rejects(TextBuffer.load(dirPath), { code: "EISDIR" });
    });

    it("optionally rejects with an ENOENT if there is no file at the given path", async () => {
      const filePath = "does-not-exist.txt";
      await assert.rejects(TextBuffer.load(filePath, { mustExist: true }), { code: "ENOENT" });
    });

    describe("when a custom File object is given in place of the file path", () => {
      it("loads the buffer using the file's createReadStream method", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "abc\ndef");

        buffer = await TextBuffer.load(new ReverseCaseFile(filePath));
        assert.equal(buffer.getText(), "ABC\nDEF");
        assert.equal(buffer.getFileState(), "unmodified");
      });
    });
  });

  describe(".loadSync", () => {
    it("returns a buffer containing the given file's text", () => {
      const filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "abc");

      buffer = TextBuffer.loadSync(filePath);
      assert.equal(buffer.getText(), "abc");
      assert.equal(buffer.getFileState(), "unmodified");
    });

    it("returns an empty buffer if the file does not exist", () => {
      buffer = TextBuffer.loadSync("/this/does/not/exist");
      assert.equal(buffer.getText(), "");
    });

    it("throws EISDIR if the path is a directory", () => {
      const dirPath = temp.mkdirSync("lumine");
      try {
        TextBuffer.loadSync(dirPath);
        assert.equal("Did not fail with EISDIR", undefined);
      } catch (e) {
        assert.equal(e.code, "EISDIR");
      }
    });

    it("optionally throws ENOENT if there is no file at the given path", () => {
      try {
        TextBuffer.loadSync("/does-not-exist.txt", { mustExist: true });
        assert.equal("Did not fail with mustExist: true", undefined);
      } catch (e) {
        assert.equal(e.code, "ENOENT");
      }
    });
  });

  describe(".reload", () => {
    let filePath;

    beforeEach(async () => {
      filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "abcdefg");
      buffer = await TextBuffer.load(filePath);
    });

    it("it updates the buffer even if it is modified", async () => {
      buffer.delete([
        [0, 0],
        [0, 2],
      ]);
      assert.equal(buffer.getText(), "cdefg");

      const marker = buffer.markRange([
        [0, 3],
        [0, 4],
      ]);

      fs.writeFileSync(filePath, "123abcdefg", "utf8");

      const events = [];
      buffer.onWillReload(() => events.push("will-reload"));
      buffer.onDidReload(() => events.push("did-reload"));

      await buffer.reload();
      assert.ok(isEqual(events, ["will-reload", "did-reload"]));
      assert.equal(buffer.getText(), "123abcdefg");
      assert.ok(isEqual(marker.getRange(), Range(Point(0, 8), Point(0, 9))));

      buffer.undo();
      assert.equal(buffer.getText(), "cdefg");
      assert.ok(isEqual(marker.getRange(), Range(Point(0, 3), Point(0, 4))));
    });

    it("notifies decoration layers and display layers of the change", async () => {
      fs.writeFileSync(filePath, "abcdefGHIJK", "utf8");

      const events = [];

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.onDidChange((event) => events.push(["display-layer", event]));

      buffer.setLanguageMode({
        bufferDidChange({ oldRange, newRange, oldText, newText, origin }) {
          events.push(["decoration-layer", { oldRange, newRange, oldText, newText, origin }]);
        },

        bufferDidFinishTransaction() {},

        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      });

      await buffer.reload();
      assert.ok(
        isEqual(events, [
          [
            "decoration-layer",
            {
              origin: "reload",
              oldRange: Range(Point(0, 6), Point(0, 7)),
              newRange: Range(Point(0, 6), Point(0, 11)),
              oldText: "g",
              newText: "GHIJK",
            },
          ],
          [
            "display-layer",
            [
              {
                oldRange: Range(Point(0, 0), Point(1, 0)),
                newRange: Range(Point(0, 0), Point(1, 0)),
                origin: "reload",
              },
            ],
          ],
        ]),
      );
    });

    it("clears the contents of the buffer when the file doesn\t exist", async () => {
      buffer.delete([
        [0, 0],
        [0, 2],
      ]);

      const events = [];
      buffer.onWillReload(() => events.push("will-reload"));
      buffer.onDidReload(() => events.push("did-reload"));

      buffer.setPath("does-not-exist");
      await buffer.reload();
      assert.ok(isEqual(events, ["will-reload", "did-reload"]));
      assert.equal(buffer.getText(), "");
      assert.equal(buffer.getFileState(), "modified");

      buffer.undo();
      assert.equal(buffer.getText(), "cdefg");
      assert.equal(buffer.getFileState(), "modified");
    });

    it("emits reload events even if nothing has changed", async () => {
      const events = [];
      buffer.onWillReload((_event) => events.push("will-reload"));
      buffer.onDidReload((_event) => events.push("did-reload"));
      await buffer.reload();
      assert.ok(isEqual(events, ["will-reload", "did-reload"]));
    });

    it("gracefully handles edits performed in onDidChange listeners that are called on reload", async () => {
      const finished = Promise.withResolvers();

      fs.writeFileSync(filePath, "abcdXefg", "utf8");

      {
        const subscription = buffer.onDidChange((event) => {
          subscription.dispose();

          // Legacy properties
          assert.ok(isEqual(event.oldRange, Range(Point(0, 4), Point(0, 4))));
          assert.ok(isEqual(event.newRange, Range(Point(0, 4), Point(0, 5))));
          assert.equal(event.oldText, "");
          assert.equal(event.newText, "X");

          assert.equal(event.changes.length, 1);
          assert.equal(event.changes[0].oldText, "");
          assert.equal(event.changes[0].newText, "X");
          buffer.setText("");
        });
      }

      {
        const subscription = buffer.onDidStopChanging(({ changes }) => {
          subscription.dispose();

          assert.equal(changes.length, 1);
          assert.equal(changes[0].oldText, "abcdefg");
          assert.equal(changes[0].newText, "");

          assert.equal(buffer.getText(), "");

          buffer.undo();
          assert.equal(buffer.getText(), "abcdXefg");

          buffer.undo();
          assert.equal(buffer.getText(), "abcdefg");

          finished.resolve();
        });
      }

      buffer.reload();

      await finished.promise;
    });
  });

  describe(".save", () => {
    let filePath;

    beforeEach(() => {
      const tempDir = temp.mkdirSync();
      filePath = path.join(tempDir, "temp.txt");
      fs.writeFileSync(filePath, "");
      buffer = new TextBuffer();
      buffer.setPath(filePath);
    });

    it("saves the contents of the buffer to the path", async () => {
      buffer.setText("Buffer contents");
      await buffer.save();
      assert.deepEqual(fs.readFileSync(filePath, "utf8"), "Buffer contents");
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "");
    });

    it("does not emit a change event", async () => {
      buffer.setText("Buffer contents");
      assert.equal(buffer.getFileState(), "modified");

      const changeEvents = [];
      buffer.onWillChange(() => changeEvents.push(["will-change"]));
      buffer.onDidChange((event) => changeEvents.push(["did-change", event]));

      await buffer.save();
      assert.equal(buffer.getFileState(), "unmodified");

      await wait(250);
      assert.ok(isEqual(changeEvents, []));
    });

    it("does not emit a conflict event due to the save", async () => {
      const events = [];
      buffer.onDidChangeFileState((fileState) => {
        if (fileState === "conflicted") events.push(fileState);
      });

      buffer.setText("Buffer contents");
      // Modify the file after the save has been asynchronously initiated
      buffer.onDidSave(() => buffer.append("!"));
      await buffer.save();

      // Wait long enough for the file watcher to (not) react to our own writes.
      await wait(buffer.fileChangeDelay + 250);
      assert.equal(events.length, 0);
    });

    it("does not emit a reload event due to the save", async () => {
      const events = [];
      buffer.onWillReload((event) => events.push(event));
      buffer.onDidReload((event) => events.push(event));

      buffer.setText("Buffer contents");
      await buffer.save();

      // Wait long enough for the file watcher to (not) react to our own write.
      await wait(buffer.fileChangeDelay + 250);
      assert.equal(events.length, 0);
    });

    it("notifies ::onWillSave and ::onDidSave observers", async () => {
      const events = [];
      buffer.onWillSave((event) =>
        events.push(["will-save", event, fs.readFileSync(filePath, "utf8")]),
      );
      buffer.onDidSave((event) =>
        events.push(["did-save", event, fs.readFileSync(filePath, "utf8")]),
      );

      buffer.setText("Buffer contents");
      await buffer.save();
      const path = buffer.getPath();
      assert.ok(
        isEqual(events, [
          ["will-save", { path }, ""],
          ["did-save", { path }, "Buffer contents"],
        ]),
      );
    });

    it("waits for any promises returned by ::onWillSave observers", async () => {
      buffer.onWillSave(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              buffer.append(" - updated");
              resolve();
            }, 50);
          }),
      );

      buffer.setText("Buffer contents");
      await buffer.save();
      assert.equal(fs.readFileSync(filePath, "utf8"), "Buffer contents - updated");
    });

    describe("with the global event handler exception reporter installed", () => {
      let registration, reportError;

      beforeEach((t) => {
        reportError = t.mock.method(window, "reportError", () => {});
        registration = lumine.installEventHandlerExceptionHandler();
        fs.writeFileSync(filePath, "Original contents");
      });

      afterEach(() => {
        return registration.dispose();
      });

      for (const kind of ["synchronous", "asynchronous"]) {
        it(`rejects ${kind} hook failures before writing or retaining a recovery copy`, async (t) => {
          buffer.destroy();
          buffer = await lumine.project.bufferForPath(filePath);
          buffer.setText("Unsaved contents");
          const retainRecovery = t.mock.method(
            lumine.applicationDelegate,
            "emitWillSavePath",
            async () => 1,
          );
          const releaseRecovery = t.mock.method(
            lumine.applicationDelegate,
            "emitDidSavePath",
            async () => undefined,
          );
          const didSave = t.mock.fn();
          buffer.onDidSave(didSave);
          const failure = new Error("Save hook failed");
          const throwFailure = () => {
            throw failure;
          };
          const failedHook = buffer.onWillSave(
            kind === "synchronous" ? throwFailure : async () => throwFailure(),
          );

          await assert.rejects(buffer.save(), (thrown) => thrown === failure);
          assert.equal(reportError.mock.callCount(), 0);
          assert.equal(fs.readFileSync(filePath, "utf8"), "Original contents");
          assert.equal(buffer.getFileState(), "modified");
          assert.equal(buffer.outstandingSaveCount, 0);
          assert.equal(retainRecovery.mock.callCount(), 0);
          assert.equal(didSave.mock.callCount(), 0);

          failedHook.dispose();
          buffer.onWillSave(() => buffer.append(" - sync"));
          buffer.onWillSave(async () => {
            await Promise.resolve();
            buffer.append(" - async");
          });

          await buffer.save();
          assert.equal(fs.readFileSync(filePath, "utf8"), "Unsaved contents - sync - async");
          assert.deepEqual(
            retainRecovery.mock.calls.map((call) => call.arguments),
            [[buffer.getPath()]],
          );
          assert.deepEqual(
            releaseRecovery.mock.calls.map((call) => call.arguments),
            [[buffer.getPath(), 1]],
          );
          assert.deepEqual(
            didSave.mock.calls.map((call) => call.arguments),
            [[{ path: buffer.getPath() }]],
          );
        });
      }

      it("opens a custom write stream only after the hooks have succeeded", async (t) => {
        const file = new ReverseCaseFile(filePath);
        buffer.setFile(file);
        buffer.setText("Unsaved contents");
        let stream;
        const createWriteStream = t.mock.method(file, "createWriteStream", () => {
          stream = fs.createWriteStream(filePath, { fd: fs.openSync(filePath, "w") });
          return stream;
        });
        const hook = Promise.withResolvers();
        const subscription = buffer.onWillSave(() => hook.promise);

        try {
          const save = buffer.save();
          assert.equal(createWriteStream.mock.callCount(), 0);
          const failure = new Error("Save hook failed");
          hook.reject(failure);
          await assert.rejects(save, (thrown) => thrown === failure);
          assert.equal(createWriteStream.mock.callCount(), 0);
          assert.equal(fs.readFileSync(filePath, "utf8"), "Original contents");

          stream?.destroy();
          subscription.dispose();
          await buffer.save();
          assert.equal(createWriteStream.mock.callCount(), 1);
          assert.equal(fs.readFileSync(filePath, "utf8"), "Unsaved contents");
        } finally {
          stream?.destroy();
        }
      });
    });

    describe("when the buffer is destroyed before the save completes", () => {
      it("releases the buffer contents when a pending hook rejects", async () => {
        fs.writeFileSync(filePath, "Original contents");
        buffer.setText("Unsaved contents");
        const started = Promise.withResolvers();
        const hook = Promise.withResolvers();
        buffer.onWillSave(() => {
          started.resolve();
          return hook.promise;
        });

        const saving = buffer.save();
        await started.promise;
        buffer.destroy();
        assert.equal(buffer.getText(), "Unsaved contents");

        const failure = new Error("Save hook failed");
        hook.reject(failure);
        await assert.rejects(saving, (thrown) => thrown === failure);
        assert.equal(buffer.getText(), "");
        assert.equal(fs.readFileSync(filePath, "utf8"), "Original contents");
      });

      it("saves the current contents of the buffer to the path", async () => {
        buffer.setText("hello\n");
        const saving = buffer.save();
        buffer.destroy();
        await saving;
        assert.equal(buffer.getText(), "");
        assert.equal(fs.readFileSync(filePath, "utf8"), "hello\n");
      });
    });

    describe("when a conflict is created", () => {
      beforeEach(async () => {
        const finished = Promise.withResolvers();

        buffer.setText("a");
        await buffer.save();
        await buffer.getFileWatchStartPromise();
        buffer.setText("ab");
        // The watch-start promise confirms the watch handle exists, but events
        // can still be dropped in its start-up window. Retry the conflicting
        // write (with fresh content each attempt) until the conflict event
        // proves the watch is delivering.
        let probeCount = 0;
        let probeTimer;
        const subscription = buffer.onDidChangeFileState((fileState) => {
          if (fileState === "conflicted") {
            subscription.dispose();
            clearInterval(probeTimer);
            finished.resolve();
          }
        });
        const probe = () => {
          probeCount++;
          fs.writeFileSync(buffer.getPath(), `c${probeCount}`);
        };
        probeTimer = setInterval(probe, 500);
        probe();

        await finished.promise;
      });

      it("no longer reports being in conflict when the buffer is saved again", async () => {
        assert.equal(buffer.getFileState(), "conflicted");
        await buffer.save();
        assert.equal(buffer.getFileState(), "unmodified");
        // Ensure we don't get flipped into conflicted status after the
        // `onDidChange` handler comes through…
        await wait(1000);
        assert.equal(buffer.getFileState(), "unmodified");
        buffer.setText("q");
        // …and the buffer is modified again.
        assert.equal(buffer.getFileState(), "modified");
      });
    });

    describe("when the buffer has no path", () => {
      it("throws an exception", async () => {
        buffer2 = new TextBuffer();
        buffer2.setText("hi");
        await assert.rejects(buffer2.save(), /Can't save a buffer with no file/);
      });
    });

    describe("when the buffer is backed by a custom File object instead of a path", () => {
      beforeEach(() => {
        buffer.destroy();
        buffer = new TextBuffer();
        buffer.setFile(new ReverseCaseFile(filePath));
      });

      it("saves the contents of the buffer to the given file", async () => {
        buffer.setText("abc DEF ghi JKL\n".repeat(10 * 1024));
        await buffer.save();
        assert.equal(fs.readFileSync(filePath, "utf8"), "ABC def GHI jkl\n".repeat(10 * 1024));
        assert.equal(buffer.getFileState(), "unmodified");
      });

      it("does not emit a conflict event due to the save", async () => {
        const events = [];
        buffer.onDidChangeFileState((fileState) => {
          if (fileState === "conflicted") events.push(fileState);
        });

        // `ReverseCaseFile` uses `fs.watch` to set up file-watching. This
        // built-in method is fast, but not instantaneous. Let the buffer's
        // watch arm before the save writes the file, or there is no change
        // notification for this spec to prove is harmless.
        await wait(process.env.CI ? 500 : 200);

        buffer.setText("Buffer contents");
        // Modify the buffer after the save has been asynchronously initiated
        buffer.onDidSave(() => buffer.append("!"));
        await buffer.save();

        // Wait long enough for the file watcher to (not) react to our own write.
        await wait(buffer.fileChangeDelay + 250);
        assert.equal(events.length, 0);
      });
    });

    if (process.platform !== "win32")
      describe("when a permission error occurs (not Windows)", () => {
        beforeEach((t) => {
          const save = TextStore.prototype.save;

          t.mock.method(TextStore.prototype, "save", function (destination, ...options) {
            if (destination === filePath) {
              return Promise.reject(
                Object.assign(new Error("Permission denied"), { code: "EACCES" }),
              );
            }

            return save.call(this, destination, ...options);
          });
        });

        it("requests escalated privileges to save the file", async (t) => {
          t.mock.method(fsAdmin, "createWriteStream", () => fs.createWriteStream(filePath));

          buffer.setText("Buffer contents\n".repeat(100));

          await buffer.save();
          assert.deepEqual(fs.readFileSync(filePath, "utf8"), buffer.getText());
          assert.notEqual(fsAdmin.createWriteStream.mock.callCount(), 0);
          assert.equal(buffer.outstandingSaveCount, 0);
        });

        it("rejects if writing to the file fails", async (t) => {
          const stream = new Writable({
            write(chunk, encoding, callback) {
              process.nextTick(() => callback(new Error("Could not write to stream")));
            },
          });

          t.mock.method(fsAdmin, "createWriteStream", () => stream);

          buffer.setText("Buffer contents\n".repeat(100));
          await assert.rejects(buffer.save(), { code: "EACCES", message: "Permission denied" });
          assert.equal(buffer.getFileState(), "modified");
          assert.equal(buffer.outstandingSaveCount, 0);
        });
      });

    if (process.platform === "win32")
      describe("when a permission error occurs (Windows)", () => {
        it("restores the hidden attribute when the save retry fails", async (t) => {
          winattr.setAttributesSync(filePath, { hidden: true });
          const permissionError = Object.assign(new Error("Permission denied"), { code: "EACCES" });
          let saveAttempts = 0;
          t.mock.method(TextStore.prototype, "save", () => {
            saveAttempts++;
            if (saveAttempts === 1) return Promise.reject(permissionError);

            assert.equal(winattr.getAttributesSync(filePath).hidden, false);
            return Promise.reject(new Error("Save retry failed"));
          });
          const didSave = t.mock.fn();
          buffer.onDidSave(didSave);
          buffer.setText("Unsaved changes");

          await assert.rejects(buffer.save(), (thrown) => thrown === permissionError);

          assert.equal(saveAttempts, 2);
          assert.equal(winattr.getAttributesSync(filePath).hidden, true);
          assert.equal(buffer.getFileState(), "modified");
          assert.equal(buffer.outstandingSaveCount, 0);
          assert.equal(didSave.mock.callCount(), 0);
        });

        it("can bypass hidden files", async () => {
          winattr.setAttributesSync(filePath, { hidden: true });

          buffer.setText("I just wrote to a hidden file in Windows!");
          await buffer.save();

          assert.equal(
            fs.readFileSync(filePath, "utf8"),
            "I just wrote to a hidden file in Windows!",
          );
          assert.equal(winattr.getAttributesSync(filePath).hidden, true);
        });
      });
  });

  describe(".saveAs", () => {
    let filePath;

    beforeEach(async () => {
      filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "a");
      buffer = await TextBuffer.load(filePath);
    });

    it("saves the contents of the buffer to the new path", async (t) => {
      const didChangePathHandler = t.mock.fn();
      buffer.onDidChangePath(didChangePathHandler);

      const newPath = temp.openSync("lumine").path;
      buffer.setText("b");
      await buffer.saveAs(newPath);
      assert.deepEqual(fs.readFileSync(newPath, "utf8"), "b");
      assert.ok(
        didChangePathHandler.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [newPath]),
        ),
      );
    });

    it("can save to a file in a non-existent directory", async () => {
      const directory = temp.mkdirSync("lumine");
      const newFilePath = path.join(directory, "a", "b", "c", "new-file");

      await buffer.saveAs(newFilePath);
      assert.equal(fs.readFileSync(newFilePath, "utf8"), buffer.getText());
      assert.equal(buffer.getPath(), newFilePath);
    });

    it("stops listening for changes to the old path and starts listening for changes to the new path", async (t) => {
      const didChangeHandler = t.mock.fn();
      buffer.onDidChange(didChangeHandler);

      const newPath = temp.openSync("lumine").path;
      await buffer.saveAs(newPath);
      await buffer.getFileWatchStartPromise();
      assert.equal(didChangeHandler.mock.callCount(), 0);

      fs.writeFileSync(filePath, "does not trigger a buffer change");
      await timeoutPromise(100);
      assert.equal(didChangeHandler.mock.callCount(), 0);
      assert.equal(buffer.getText(), "a");

      fs.writeFileSync(newPath, "does trigger a buffer change");
      await conditionPromise(
        () => didChangeHandler.mock.callCount() > 0,
        "the new path's external change",
      );

      assert.notEqual(didChangeHandler.mock.callCount(), 0);
      assert.equal(buffer.getText(), "does trigger a buffer change");
    });
  });

  describe(".getFileState", () => {
    let filePath;
    beforeEach(async () => {
      filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "");
      buffer = await TextBuffer.load(filePath);
      // Arm the file watcher before each spec so on-disk deletions are observed
      // through the live watcher rather than raced against its asynchronous arm.
      await buffer.getFileWatchStartPromise();
    });

    describe("when the buffer is changed", () => {
      it("reports state changes exactly once", async () => {
        const fileStateChanges = [];
        buffer.onDidChangeFileState((fileState) => fileStateChanges.push(fileState));
        assert.equal(buffer.getFileState(), "unmodified");

        buffer.insert([0, 0], "hi");
        assert.equal(buffer.getFileState(), "modified");
        await stopChangingPromise();
        assert.ok(isEqual(fileStateChanges, ["modified"]));

        buffer.insert([0, 2], "ho");
        assert.equal(buffer.getFileState(), "modified");
        await stopChangingPromise();
        assert.ok(isEqual(fileStateChanges, ["modified"]));

        buffer.undo();
        buffer.undo();
        assert.equal(buffer.getFileState(), "unmodified");
        await stopChangingPromise();
        assert.ok(isEqual(fileStateChanges, ["modified", "unmodified"]));
      });

      describe("and the file is deleted", () => {
        it("reports the modified status as true", async () => {
          buffer.setText(`lorem ipsum`);
          await buffer.save();
          buffer.setText(`lorem ipsum dolor`);
          fs.unlinkSync(filePath);
          await wait(500);
          assert.equal(buffer.getFileState(), "removed");
        });
      });
    });

    describe("when the buffer is saved", () => {
      it("reports the state changing to unmodified", async () => {
        buffer.insert([0, 0], "hi");
        assert.equal(buffer.getFileState(), "modified");

        const fileStateChanges = [];
        buffer.onDidChangeFileState((fileState) => fileStateChanges.push(fileState));

        await buffer.save();
        assert.equal(buffer.getFileState(), "unmodified");
        await stopChangingPromise();
        assert.ok(isEqual(fileStateChanges, ["unmodified"]));
      });

      describe("and the file is deleted", () => {
        it("reports the removed state", async () => {
          buffer.setText(`lorem ipsum`);
          await buffer.save();
          await buffer.getFileWatchStartPromise();
          const deleted = deletionPromise(buffer);
          fs.unlinkSync(filePath);
          await deleted;
          assert.equal(buffer.getFileState(), "removed");
        });

        it("keeps the removed state when the user makes further changes", async () => {
          buffer.setText(`lorem ipsum`);
          await buffer.save();
          await buffer.getFileWatchStartPromise();
          const deleted = deletionPromise(buffer);
          fs.unlinkSync(filePath);
          await deleted;
          assert.equal(buffer.getFileState(), "removed");

          buffer.insert([0, 0], "! ");
          assert.equal(buffer.getFileState(), "removed");

          // Removal is sticky even if we restore the text from deletion time.
          buffer.setText(`lorem ipsum`);
          assert.equal(buffer.getFileState(), "removed");
        });

        describe("and re-saved", () => {
          it("returns the buffer to unmodified", async () => {
            buffer.setText(`lorem ipsum`);
            await buffer.save();
            await buffer.getFileWatchStartPromise();
            const deleted = deletionPromise(buffer);
            fs.unlinkSync(filePath);
            await deleted;
            buffer.insert([0, 0], "! ");
            assert.equal(buffer.getFileState(), "removed");

            await buffer.saveAs(filePath);

            assert.equal(buffer.getFileState(), "unmodified");
          });
        });
      });
    });

    describe("when the buffer’s file is deleted", () => {
      it("reports removed regardless of whether it was modified at deletion", async () => {
        if (process.env.LUMINE_FILE_WATCH_TRACE)
          console.error("FILE_WATCH_SPEC_DELETE_RECREATE", filePath);
        assert.equal(buffer.getFileState(), "unmodified");
        const deleted = deletionPromise(buffer);
        fs.unlinkSync(filePath);
        await deleted;
        assert.equal(buffer.getFileState(), "removed");

        await buffer.save();
        assert.equal(buffer.getFileState(), "unmodified");

        buffer.insert([0, 0], "hi");
        assert.equal(buffer.getFileState(), "modified");
        // Let the watcher observe the file existing again before deleting it a
        // second time. Re-creating and re-deleting the same path within a single
        // watcher batch coalesces into no net change, so this transition has no
        // event to await — the operations must be spaced in wall-clock time.
        await wait(500);
        const deletedAgain = deletionPromise(buffer);
        fs.unlinkSync(filePath);
        await deletedAgain;
        assert.equal(buffer.getFileState(), "removed");
      });

      it("clears the removed state when retargeted to a path that never existed", async () => {
        const deleted = deletionPromise(buffer);
        fs.unlinkSync(filePath);
        await deleted;
        assert.equal(buffer.getFileState(), "removed");

        const newPath = path.join(temp.mkdirSync("lumine"), "does-not-exist.txt");
        buffer.setPath(newPath);

        assert.equal(buffer.didHaveFileOnDisk, false);
        assert.equal(buffer.getFileState(), "modified");
      });
    });

    describe("when the buffer is re-saved after deletion", () => {
      it("stops reporting the file as deleted or modified", async () => {
        buffer.insert([0, 0], "hi");
        assert.equal(buffer.getFileState(), "modified");

        const deleted = deletionPromise(buffer);
        fs.unlinkSync(filePath);
        await deleted;
        assert.equal(buffer.getFileState(), "removed");

        await buffer.save();
        assert.equal(buffer.getFileState(), "unmodified");

        buffer.insert([0, 0], "hi");
        // Let the watcher observe the file existing again before deleting it a
        // second time. Re-creating and re-deleting the same path within a single
        // watcher batch coalesces into no net change, so this transition has no
        // event to await — the operations must be spaced in wall-clock time.
        await wait(500);
        const deletedAgain = deletionPromise(buffer);
        fs.unlinkSync(filePath);
        await deletedAgain;
        assert.equal(buffer.getFileState(), "removed");
      });
    });

    describe("when the buffer is reloaded", () => {
      it("reports the state changing to unmodified", async () => {
        const fileStateChanges = [];
        buffer.onDidChangeFileState((fileState) => fileStateChanges.push(fileState));

        buffer.insert([0, 0], "hi");
        assert.equal(buffer.getFileState(), "modified");
        assert.ok(isEqual(fileStateChanges, ["modified"]));

        await buffer.reload();
        assert.equal(buffer.getFileState(), "unmodified");
        assert.ok(isEqual(fileStateChanges, ["modified", "unmodified"]));
      });
    });

    it("returns false for an empty buffer with no path", () => {
      buffer2 = new TextBuffer();
      assert.equal(buffer2.getFileState(), "unmodified");
      buffer2.append("hello");
      assert.equal(buffer2.getFileState(), "modified");
    });

    it("returns unmodified for an empty buffer at a path that never existed", async () => {
      buffer.destroy();
      const filePath = path.join(temp.mkdirSync(), "file-to-delete");
      buffer = await TextBuffer.load(filePath);
      assert.equal(buffer.getFileState(), "unmodified");
    });

    it("returns true for a non-empty buffer with no path", () => {
      buffer2 = new TextBuffer({ text: "something" });
      assert.equal(buffer2.getFileState(), "modified");

      buffer2.append("a");
      assert.equal(buffer2.getFileState(), "modified");

      buffer2.setText("");
      assert.equal(buffer2.getFileState(), "unmodified");
    });
  });

  describe(".serialize and .deserialize", () => {
    describe("when the disk contents have not changed since serialization", () => {
      it("restores the previous unsaved state of the buffer, along with its markers and history", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "abc\ndef\n");

        buffer = await TextBuffer.load(filePath);
        buffer.append("ghi\n");
        const markerLayer = buffer.addMarkerLayer({ persistent: true });
        const marker = markerLayer.markRange(Range(Point(1, 2), Point(2, 1)));

        buffer2 = await TextBuffer.deserialize(buffer.serialize());
        const markerLayer2 = buffer2.getMarkerLayer(markerLayer.id);
        const marker2 = markerLayer2.getMarker(marker.id);
        assert.equal(buffer2.getText(), "abc\ndef\nghi\n");
        assert.ok(isEqual(marker2.getRange(), Range(Point(1, 2), Point(2, 1))));
        assert.equal(buffer2.undo(), true);
        assert.equal(buffer2.getText(), "abc\ndef\n");

        assert.equal(buffer2.markPosition(Point(0, 0)).id, buffer.markPosition(Point(0, 0)).id);
        assert.equal(buffer2.addMarkerLayer().id, buffer.addMarkerLayer().id);
      });
    });

    describe("when the disk contents have changed since serialization", () => {
      it("keeps a recovered conflict after watcher startup and subsequent checkpoints", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "original");
        buffer = await TextBuffer.load(filePath);
        await buffer.getFileWatchStartPromise();
        buffer.setText("unpublished draft");
        let snapshot = buffer.serialize({ textSnapshots: true, history: true });
        const digest = snapshot.digestWhenLastPersisted;
        buffer.destroy();
        fs.writeFileSync(filePath, "external revision");
        for (let i = 0; i < 2; i++) {
          buffer2 = await TextBuffer.deserialize(snapshot);
          await buffer2.getFileWatchStartPromise();
          await buffer2.reconcileWatchedFile();
          assert.equal(buffer2.getFileState(), "conflicted");
          assert.equal(buffer2.getText(), "unpublished draft");
          assert.equal(buffer2.canSaveAutomatically(), false);
          await assert.rejects(buffer2.save({ autoSave: true }), SaveCancelledError);
          assert.equal(fs.readFileSync(filePath, "utf8"), "external revision");
          snapshot = buffer2.serialize({ textSnapshots: true, history: true });
          assert.equal(snapshot.digestWhenLastPersisted, digest);
          if (i === 0) buffer2.destroy();
        }
        await buffer2.reload();
        assert.equal(buffer2.getText(), "external revision");
        assert.equal(buffer2.getFileState(), "unmodified");
        assert.notEqual(buffer2.serialize().digestWhenLastPersisted, digest);
      });

      it("retains a removed file through repeated restores until the user recreates it", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "original");
        buffer = await TextBuffer.load(filePath);
        await buffer.getFileWatchStartPromise();
        buffer.setText("recovered");
        let snapshot = buffer.serialize();
        buffer.destroy();
        fs.removeSync(filePath);
        for (let i = 0; i < 2; i++) {
          buffer2 = await TextBuffer.deserialize(snapshot);
          await buffer2.getFileWatchStartPromise();
          assert.equal(buffer2.getFileState(), "removed");
          assert.equal(buffer2.getText(), "recovered");
          assert.equal(buffer2.canSaveAutomatically(), false);
          await assert.rejects(buffer2.save({ autoSave: true }), SaveCancelledError);
          assert.equal(fs.existsSync(filePath), false);
          snapshot = buffer2.serialize();
          if (i === 0) buffer2.destroy();
        }
        await buffer2.save();
        assert.equal(buffer2.getFileState(), "unmodified");
        assert.equal(fs.readFileSync(filePath, "utf8"), "recovered");
      });

      it("does not mistake an empty recovered edit for a clean file when a missing path reappears", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "original");
        buffer = await TextBuffer.load(filePath);
        await buffer.getFileWatchStartPromise();
        buffer.setText("");
        const state = buffer.serialize({ textSnapshots: true, history: true });
        buffer.destroy();
        fs.removeSync(filePath);
        buffer2 = await TextBuffer.deserialize(state);
        await buffer2.getFileWatchStartPromise();
        assert.equal(buffer2.getFileState(), "removed");
        fs.writeFileSync(filePath, "external revision");
        await buffer2.reconcileWatchedFile();
        assert.equal(buffer2.getText(), "");
        assert.equal(buffer2.getFileState(), "conflicted");
        assert.equal(fs.readFileSync(filePath, "utf8"), "external revision");
      });

      it("restores normal dirty status if the original disk base returns before the next start", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "original");
        buffer = await TextBuffer.load(filePath);
        await buffer.getFileWatchStartPromise();
        buffer.setText("my draft");
        const state = buffer.serialize();
        buffer.destroy();
        fs.writeFileSync(filePath, "external");
        buffer2 = await TextBuffer.deserialize(state);
        await buffer2.getFileWatchStartPromise();
        assert.equal(buffer2.getFileState(), "conflicted");
        const recovery = buffer2.serialize();
        buffer2.destroy();
        fs.writeFileSync(filePath, "original");
        buffer2 = await TextBuffer.deserialize(recovery);
        await buffer2.getFileWatchStartPromise();
        assert.equal(buffer2.getFileState(), "modified");
        assert.equal(buffer2.getText(), "my draft");
      });

      it("keeps a recovered conflict through a move and a replacement on disk until an explicit save", async () => {
        const directory = temp.mkdirSync();
        const before = path.join(directory, "before.txt");
        const after = path.join(directory, "after.txt");
        fs.writeFileSync(before, "original");
        buffer = await TextBuffer.load(before);
        await buffer.getFileWatchStartPromise();
        buffer.setText("draft");
        const state = buffer.serialize();
        buffer.destroy();
        fs.writeFileSync(before, "external");
        buffer2 = await TextBuffer.deserialize(state);
        await buffer2.getFileWatchStartPromise();
        await buffer2.beginFileOperation();
        try {
          fs.renameSync(before, after);
          await buffer2.relocateFile(after);
          assert.equal(buffer2.getFileState(), "conflicted");
          fs.writeFileSync(after, "external!");
          buffer2.applyFileChanges({
            oldText: "external",
            newText: "external!",
            changes: [{ start: 8, end: 8, newText: "!" }],
          });
        } finally {
          await buffer2.endFileOperation();
        }
        assert.equal(buffer2.getText(), "draft");
        assert.equal(buffer2.getFileState(), "conflicted");
        assert.equal(buffer2.serialize().digestWhenLastPersisted, state.digestWhenLastPersisted);
        assert.equal(fs.readFileSync(after, "utf8"), "external!");
        await buffer2.save();
        assert.equal(buffer2.getFileState(), "unmodified");
        assert.equal(fs.readFileSync(after, "utf8"), "draft");
        assert.notEqual(buffer2.serialize().digestWhenLastPersisted, state.digestWhenLastPersisted);
      });

      it("preserves the unsaved text and marks it conflicted", async () => {
        const filePath = temp.openSync("lumine").path;
        fs.writeFileSync(filePath, "abc\ndef\n");

        buffer = await TextBuffer.load(filePath);
        buffer.append("ghi\n");
        fs.writeFileSync(filePath, "DISK CHANGE");
        buffer2 = await TextBuffer.deserialize(buffer.serialize());
        assert.equal(buffer2.getPath(), buffer.getPath());
        assert.equal(buffer2.getText(), "abc\ndef\nghi\n");
        assert.equal(buffer2.getFileState(), "conflicted");
        assert.equal(buffer2.undo(), false);
        assert.equal(buffer2.getText(), "abc\ndef\nghi\n");
      });
    });

    it("restores the exact text and removed state when the backing file is missing", async () => {
      const filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");
      buffer = await TextBuffer.load(filePath);
      await buffer.getFileWatchStartPromise();
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 4],
        ],
        "LOCAL-BETA",
      );
      buffer.insert([0, 0], "prefix: ");
      const expectedText = buffer.getText();

      const removed = deletionPromise(buffer);
      fs.removeSync(filePath);
      await removed;
      const state = buffer.serialize();

      buffer2 = await TextBuffer.deserialize(state);
      assert.equal(buffer2.getText(), expectedText);
      assert.equal(buffer2.getFileState(), "removed");
      assert.equal(buffer2.undo(), false);
    });

    it("restores a never-saved path as modified rather than removed", async () => {
      const filePath = path.join(temp.mkdirSync(), "draft.txt");
      buffer = await TextBuffer.load(filePath);
      buffer.append("draft text");

      buffer2 = await TextBuffer.deserialize(buffer.serialize());

      assert.equal(buffer2.getPath(), filePath);
      assert.equal(buffer2.getText(), "draft text");
      assert.equal(buffer2.getFileState(), "modified");
      assert.equal(buffer2.undo(), true);
      assert.equal(buffer2.getText(), "");
    });

    it("serializes the encoding", async () => {
      const filePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "win1251.txt",
      );
      buffer = await TextBuffer.load(filePath, { encoding: "WINDOWS-1251" });
      buffer2 = await TextBuffer.deserialize(buffer.serialize());
      assert.equal(buffer2.getEncoding(), "WINDOWS-1251");
      assert.equal(buffer2.getText(), "тест 1234 абвгдеёжз");
    });
  });

  describe("encoding support", () => {
    it("allows the encoding to be set on creation", async () => {
      const filePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "win1251.txt",
      );
      buffer = await TextBuffer.load(filePath, { encoding: "WINDOWS-1251" });
      assert.equal(buffer.getEncoding(), "WINDOWS-1251");
      assert.equal(buffer.getText(), "тест 1234 абвгдеёжз");
    });

    describe("when the buffer is modified", () => {
      describe("when the encoding of the buffer is changed", () => {
        beforeEach(async () => {
          const filePath = path.join(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "win1251.txt",
          );
          buffer = await TextBuffer.load(filePath);
        });

        it("does not reload the contents from the disk", async () => {
          buffer.setText("ch ch changes");
          buffer.setEncoding("win1251");
          await wait(250);
          assert.equal(buffer.getText(), "ch ch changes");
        });
      });
    });

    describe("when the buffer is unmodified", () => {
      describe("when the encoding of the buffer is changed", () => {
        beforeEach(async () => {
          const filePath = path.join(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "win1251.txt",
          );
          buffer = await TextBuffer.load(filePath);
          // Finish startup reconciliation before the encoding reload owns the buffer.
          await buffer.getFileWatchStartPromise();
        });

        beforeEach(async () => {
          assert.equal(buffer.getEncoding(), "utf8");
          assert.notEqual(buffer.getText(), "тест 1234 абвгдеёжз");

          const changed = new Promise((resolve) => buffer.onDidChange(resolve));
          buffer.setEncoding("WINDOWS-1251");
          assert.equal(buffer.getEncoding(), "WINDOWS-1251");
          await changed;
        });

        it("reloads the contents from the disk", () => {
          assert.equal(buffer.getText(), "тест 1234 абвгдеёжз");
        });
      });
    });

    it("emits an event when the encoding changes", async () => {
      const filePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "win1251.txt",
      );
      const encodingChanges = [];

      buffer = await TextBuffer.load(filePath);
      buffer.onDidChangeEncoding((encoding) => encodingChanges.push(encoding));
      buffer.setEncoding("WINDOWS-1251");
      assert.ok(isEqual(encodingChanges, ["WINDOWS-1251"]));

      buffer.setEncoding("WINDOWS-1251");
      assert.ok(isEqual(encodingChanges, ["WINDOWS-1251"]));

      buffer2 = new TextBuffer();
      buffer2.onDidChangeEncoding((encoding) => encodingChanges.push(encoding));
      buffer2.setEncoding("WINDOWS-1251");
      assert.ok(isEqual(encodingChanges, ["WINDOWS-1251", "WINDOWS-1251"]));

      buffer2.setEncoding("WINDOWS-1251");
      assert.ok(isEqual(encodingChanges, ["WINDOWS-1251", "WINDOWS-1251"]));
    });

    describe("when a buffer's encoding is changed", () => {
      beforeEach(async () => {
        const filePath = path.join(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "win1251.txt",
        );
        buffer = await TextBuffer.load(filePath);
        // Finish startup reconciliation before the encoding reload owns the buffer.
        await buffer.getFileWatchStartPromise();
        const changed = new Promise((resolve) => buffer.onDidChange(resolve));
        buffer.setEncoding("WINDOWS-1251");
        await changed;
      });

      it("does not push the encoding change onto the undo stack", () => {
        buffer.undo();
        assert.equal(buffer.getText(), "тест 1234 абвгдеёжз");
      });
    });
  });

  describe("when the file changes on disk", () => {
    let filePath;

    beforeEach(async () => {
      filePath = temp.openSync("lumine").path;
      fs.writeFileSync(filePath, "abcde");
      buffer = await TextBuffer.load(filePath);
      // The watcher arms asynchronously; wait for it so external writes below
      // are reliably observed.
      await buffer.getFileWatchStartPromise();
    });

    it("enters conflicted if the buffer is modified", async () => {
      const finished = Promise.withResolvers();

      buffer.append("f");
      assert.equal(buffer.getText(), "abcdef");
      assert.equal(buffer.getFileState(), "modified");

      fs.writeFileSync(buffer.getPath(), "  abc");

      const subscription = buffer.onDidChangeFileState((fileState) => {
        if (fileState === "conflicted") {
          subscription.dispose();
          assert.equal(buffer.getText(), "abcdef");
          assert.equal(buffer.getFileState(), "conflicted");
          finished.resolve();
        }
      });

      await finished.promise;
    });

    for (const changedText of ["abc", "abcdef"]) {
      it(`preserves unsaved edits and reports a conflict when disk shares a ${
        changedText.length < 5 ? "shorter" : "longer"
      } prefix with the base`, async () => {
        buffer.append(" local");
        const reloads = [];
        buffer.onDidReload(() => reloads.push("did-reload"));
        fs.writeFileSync(filePath, changedText);
        await conditionPromise(
          () => buffer.getFileState() === "conflicted",
          "changed disk length reported as a conflict",
        );

        assert.equal(buffer.getText(), "abcde local");
        assert.ok(isEqual(reloads, []));
      });
    }

    it("enters conflicted if the buffer is modified and backed by a custom file", async () => {
      const finished = Promise.withResolvers();

      fs.writeFileSync(buffer.getPath(), "abcde");
      const file = new ReverseCaseFile(filePath);
      buffer.setFile(file);

      // `ReverseCaseFile` uses `fs.watch` to set up file-watching. This
      // built-in method is fast, but not instantaneous.
      await wait(process.env.CI ? 500 : 200);

      buffer.append("f");
      assert.equal(buffer.getText(), "abcdef");
      assert.equal(buffer.getFileState(), "modified");

      const subscription = buffer.onDidChangeFileState((fileState) => {
        if (fileState === "conflicted") {
          subscription.dispose();
          assert.equal(buffer.getText(), "abcdef");
          assert.equal(buffer.getFileState(), "conflicted");
          finished.resolve();
        }
      });

      fs.writeFileSync(buffer.getPath(), "  abc");

      await finished.promise;
    });

    it("updates the buffer and its markers and notifies change observers if the buffer is unmodified", async () => {
      const finished = Promise.withResolvers();

      assert.deepEqual(buffer.getText(), "abcde");

      const newTextSuffix = "!".repeat(1024);
      const newText = " abc" + newTextSuffix;

      const events = [];
      buffer.onWillReload((_event) => events.push(["will-reload"]));
      buffer.onWillChange(() => {
        assert.deepEqual(buffer.getText(), "abcde");
        events.push(["will-change"]);
      });
      buffer.onDidChange((event) => events.push(["did-change", event]));
      buffer.onDidReload((_event) => events.push(["did-reload"]));

      const markerB = buffer.markRange(Range(Point(0, 1), Point(0, 2)));
      const markerD = buffer.markRange(Range(Point(0, 3), Point(0, 4)));

      fs.writeFileSync(buffer.getPath(), newText);

      const subscription = buffer.onDidReload(() => {
        subscription.dispose();

        assert.equal(buffer.getFileState(), "unmodified");
        assert.equal(buffer.getText(), newText);

        assert.ok(isEqual(markerB.getRange(), Range(Point(0, 2), Point(0, 3))));
        assert.ok(isEqual(markerD.getRange(), Range(Point(0, 4), Point(0, newText.length))));
        assert.equal(markerB.isValid(), true);
        assert.equal(markerD.isValid(), false);

        assert.deepEqual(
          toPlainObject(events),
          toPlainObject([
            ["will-reload"],
            ["will-change"],
            [
              "did-change",
              {
                origin: "reload",
                oldRange: Range(Point(0, 0), Point(0, 5)),
                newRange: Range(Point(0, 0), Point(0, newText.length)),
                changes: [
                  {
                    oldRange: Range(Point.ZERO, Point.ZERO),
                    newRange: Range(Point.ZERO, Point(0, 1)),
                    oldText: "",
                    newText: " ",
                  },
                  {
                    oldRange: Range(Point(0, 3), Point(0, 5)),
                    newRange: Range(Point(0, 4), Point(0, newText.length)),
                    oldText: "de",
                    newText: newTextSuffix,
                  },
                ],
              },
            ],
            ["did-reload"],
          ]),
        );

        finished.resolve();
      });

      await finished.promise;
    });

    it("passes the smallest possible change event to onDidChange listeners", async () => {
      const finished = Promise.withResolvers();

      fs.writeFileSync(buffer.getPath(), "abc de ");

      const events = [];
      buffer.onWillChange(() => events.push(["will-change"]));
      buffer.onDidChange((event) => events.push(["did-change", event]));

      const subscription = buffer.onDidReload(() => {
        subscription.dispose();

        assert.equal(buffer.getText(), "abc de ");

        assert.deepEqual(
          toPlainObject(events),
          toPlainObject([
            ["will-change"],
            [
              "did-change",
              {
                origin: "reload",
                oldRange: Range(Point(0, 3), Point(0, 5)),
                newRange: Range(Point(0, 3), Point(0, 7)),
                changes: [
                  {
                    oldRange: Range(Point(0, 3), Point(0, 3)),
                    newRange: Range(Point(0, 3), Point(0, 4)),
                    oldText: "",
                    newText: " ",
                  },
                  {
                    oldRange: Range(Point(0, 5), Point(0, 5)),
                    newRange: Range(Point(0, 6), Point(0, 7)),
                    oldText: "",
                    newText: " ",
                  },
                ],
              },
            ],
          ]),
        );

        finished.resolve();
      });

      await finished.promise;
    });

    it("does nothing when the file is rewritten with the same contents", async () => {
      const events = [];
      buffer.onWillReload((event) => events.push(event));
      buffer.onDidReload((event) => events.push(event));
      buffer.onDidChange((event) => events.push(event));
      buffer.onDidChangeFileState((fileState) => events.push(fileState));

      fs.writeFileSync(buffer.getPath(), "abcde");

      // Wait for the watcher (or the arm-time reconcile) to process the write.
      await wait(buffer.fileChangeDelay + 250);
      assert.equal(buffer.getText(), "abcde");
      assert.equal(events.length, 0);
    });

    it("reports a conflict when the buffer is edited during an automatic reload", async (t) => {
      const controlledFile = new ControlledFile(filePath);
      buffer.setFile(controlledFile);

      const controlledLoad = pauseNextNativeLoad(buffer);
      const loadSpy = t.mock.method(buffer, "load");
      const events = [];
      buffer.onDidChangeFileState((fileState) => {
        if (fileState === "conflicted") events.push("conflicted");
      });
      buffer.onDidReload(() => events.push("did-reload"));

      fs.writeFileSync(filePath, "changed on disk");
      controlledFile.emitDidChange();
      await controlledLoad.started;

      const automaticLoad = loadSpy.mock.calls.at(-1).result;
      buffer.append("f");
      controlledLoad.release();
      await automaticLoad;

      assert.ok(isEqual(events, ["conflicted"]));
      assert.equal(buffer.getText(), "abcdef");
      assert.equal(buffer.getFileState(), "conflicted");

      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "abcde");
      assert.equal(buffer.getFileState(), "conflicted");
      assert.equal(buffer.undo(), false);
    });

    it("does not report a conflict when the disk still matches the base after a cancelled reload", async (t) => {
      const controlledFile = new ControlledFile(filePath);
      buffer.setFile(controlledFile);

      const controlledLoad = pauseNextNativeLoad(buffer);
      const loadSpy = t.mock.method(buffer, "load");
      const events = [];
      buffer.onDidChangeFileState((fileState) => {
        if (fileState === "conflicted") events.push("conflicted");
      });
      buffer.onDidReload(() => events.push("did-reload"));

      fs.writeFileSync(filePath, "abcde");
      controlledFile.emitDidChange();
      await controlledLoad.started;

      const automaticLoad = loadSpy.mock.calls.at(-1).result;
      buffer.append("f");
      controlledLoad.release();
      await automaticLoad;

      assert.ok(isEqual(events, []));
      assert.equal(buffer.getText(), "abcdef");
      assert.equal(buffer.getFileState(), "modified");
    });

    it("does not fire duplicate change events when multiple changes happen on disk", async (t) => {
      // Drive the file notifications explicitly. The native file observation integration
      // is covered separately; this spec needs to control exactly when each
      // debounced load begins so it can exercise overlapping loads without
      // depending on an OS watcher delivering three distinct write bursts.
      const controlledFile = new ControlledFile(filePath);
      buffer.setFile(controlledFile);

      const changeEvents = [];
      buffer.onWillChange(() => changeEvents.push("will-change"));
      buffer.onDidChange((_event) => changeEvents.push("did-change"));

      // We debounce file system change events to avoid redundant loads. But
      // for large files, another file system change event may occur *after* the
      // debounce interval but *before* the previous load has completed. In
      // that scenario, we still want to avoid emitting redundant change events.
      //
      // This test simulates the buffer taking a long time to load and diff by
      // first reading the file's current contents (copying them to a temp file),
      // then waiting for a period of time longer than the debounce interval,
      // and then performing the actual load.
      const originalLoad = buffer.buffer.load;
      const pendingLoads = [];
      let resolveLoadStarted;
      t.mock.method(TextStore.prototype, "load", function (pathToLoad, ...args) {
        const pathToLoadCopy = temp.openSync("lumine").path;
        fs.writeFileSync(pathToLoadCopy, fs.readFileSync(pathToLoad));
        const loadStarted = resolveLoadStarted;
        resolveLoadStarted = null;

        let release;
        const promise = new Promise((resolve) => {
          release = () => resolve(originalLoad.call(this, pathToLoadCopy, ...args));
        });
        pendingLoads.push({ promise, release });
        loadStarted();
        return promise;
      });

      const writeBurstAndWaitForLoad = async (intermediateText, finalText) => {
        const loadStarted = new Promise((resolve) => {
          resolveLoadStarted = resolve;
        });
        fs.writeFileSync(filePath, intermediateText);
        controlledFile.emitDidChange();
        fs.writeFileSync(filePath, finalText);
        controlledFile.emitDidChange();
        await loadStarted;
      };

      await writeBurstAndWaitForLoad("a", "ab");
      await writeBurstAndWaitForLoad("abc", "abcd");
      await writeBurstAndWaitForLoad("abcde", "abcdef");

      const changed = new Promise((resolve) => buffer.onDidChange(resolve));
      // All three TextBuffer loads are already overlapping at this point.
      // Complete their native reads oldest-to-newest so the latest snapshot is
      // deterministically the final one applied to the buffer.
      for (const { promise, release } of pendingLoads) {
        release();
        await promise;
      }
      await changed;

      assert.equal(buffer.getText(), "abcdef");
      assert.ok(isEqual(changeEvents, ["will-change", "did-change"]));
    });
  });

  describe("when the file is deleted", () => {
    let filePath;

    beforeEach(async () => {
      filePath = path.join(temp.mkdirSync(), "file-to-delete");
      fs.writeFileSync(filePath, "delete me");
      buffer = await TextBuffer.load(filePath);
      filePath = buffer.getPath(); // symlinks may have been converted
      await buffer.getFileWatchStartPromise();
    });

    function recreateFile(contents) {
      // Publish one complete version. Writing the watched path directly can
      // expose its initial empty contents before the write, producing two
      // legitimate reloads instead of the single recreation under test.
      const recreatedPath = `${filePath}.recreated`;
      fs.writeFileSync(recreatedPath, contents);
      fs.renameSync(recreatedPath, filePath);
    }

    for (const initiallyModified of [false, true]) {
      it(`retains its path and enters removed when initially ${
        initiallyModified ? "modified" : "unmodified"
      }`, async () => {
        if (initiallyModified) buffer.setText("I WAS MODIFIED");
        const removed = fileStatePromise(buffer, "removed");
        fs.removeSync(filePath);
        await removed;

        assert.equal(buffer.getPath(), filePath);
        assert.equal(buffer.getFileState(), "removed");
        assert.equal(buffer.isDestroyed(), false);
      });
    }

    it("emits one state event for deletion", async () => {
      const states = [];
      buffer.onDidChangeFileState((fileState) => states.push(fileState));
      const removed = fileStatePromise(buffer, "removed");
      fs.removeSync(filePath);
      await removed;
      assert.ok(isEqual(states, ["removed"]));
    });

    for (const recreatedText of ["delete me", "recreated on disk"]) {
      it(`automatically follows a clean file recreated with ${
        recreatedText === "delete me" ? "the same" : "different"
      } contents and observes subsequent changes`, async () => {
        const states = [];
        const reloads = [];
        buffer.onDidChangeFileState((fileState) => states.push(fileState));
        buffer.onWillReload(() => reloads.push("will-reload"));
        buffer.onDidReload(() => reloads.push("did-reload"));

        const removed = fileStatePromise(buffer, "removed");
        fs.removeSync(filePath);
        await removed;
        recreateFile(recreatedText);
        await conditionPromise(
          () => buffer.getFileState() === "unmodified" && buffer.getText() === recreatedText,
          "recreated clean file reconciled",
        );

        assert.ok(isEqual(states, ["removed", "unmodified"]));
        assert.deepEqual(
          reloads,
          recreatedText === "delete me" ? [] : ["will-reload", "did-reload"],
        );

        fs.writeFileSync(filePath, "changed after recreation");
        await conditionPromise(
          () => buffer.getText() === "changed after recreation",
          "recreated file still watched",
        );
        assert.equal(buffer.getFileState(), "unmodified");

        const removedAgain = fileStatePromise(buffer, "removed");
        fs.removeSync(filePath);
        await removedAgain;
        assert.ok(isEqual(states, ["removed", "unmodified", "removed"]));
      });
    }

    for (const recreatedText of ["delete me", "recreated on disk"]) {
      it(`preserves unsaved edits when a removed file reappears ${
        recreatedText === "delete me" ? "matching" : "differing from"
      } the base text`, async () => {
        const removed = fileStatePromise(buffer, "removed");
        fs.removeSync(filePath);
        await removed;
        buffer.setText("unsaved after deletion");
        assert.equal(buffer.getFileState(), "removed");

        const states = [];
        const reloads = [];
        buffer.onDidChangeFileState((fileState) => states.push(fileState));
        buffer.onWillReload(() => reloads.push("will-reload"));
        buffer.onDidReload(() => reloads.push("did-reload"));
        const expectedState = recreatedText === "delete me" ? "modified" : "conflicted";
        recreateFile(recreatedText);
        await conditionPromise(
          () => buffer.getFileState() === expectedState,
          "recreated modified file reconciled",
        );

        assert.equal(buffer.getText(), "unsaved after deletion");
        assert.ok(isEqual(states, [expectedState]));
        assert.ok(isEqual(reloads, []));

        // Returning the disk to the base contents clears a conflict without
        // reloading or replacing the user's unsaved text.
        if (expectedState === "conflicted") {
          fs.writeFileSync(filePath, "delete me");
          await conditionPromise(
            () => buffer.getFileState() === "modified",
            "recreated file conflict resolved",
          );
          assert.ok(isEqual(states, ["conflicted", "modified"]));
          assert.equal(buffer.getText(), "unsaved after deletion");
          assert.ok(isEqual(reloads, []));
        }
      });
    }

    it("resumes watching of the file when it is re-saved", async () => {
      const finished = Promise.withResolvers();

      if (process.env.LUMINE_FILE_WATCH_TRACE) console.error("FILE_WATCH_SPEC_RESAVE", filePath);
      const removed = fileStatePromise(buffer, "removed");
      fs.removeSync(filePath);
      await removed;
      await buffer.save();
      assert.ok(fs.existsSync(buffer.getPath()));
      assert.equal(buffer.getFileState(), "unmodified");

      buffer.onDidChange(() => {
        assert.equal(buffer.getText(), "moo");
        finished.resolve();
      });
      await buffer.getFileWatchStartPromise();
      await wait(process.env.CI ? 200 : 20);
      fs.writeFileSync(filePath, "moo");

      await finished.promise;
    });
  });
});

class ReverseCaseFile {
  constructor(path) {
    this.path = path;
  }

  existsSync() {
    return fs.existsSync(this.path);
  }

  getPath() {
    return this.path;
  }

  createReadStream() {
    return fs.createReadStream(this.path).pipe(
      new Transform({
        transform(chunk, encoding, callback) {
          callback(null, reverseCase(chunk));
        },
      }),
    );
  }

  createWriteStream() {
    const stream = fs.createWriteStream(this.path);
    return new Writable({
      write(chunk, encoding, callback) {
        stream.write(reverseCase(chunk), encoding, callback);
      },
    });
  }

  onDidChange(callback) {
    const watcher = fs.watch(this.path, callback);
    return new Disposable(() => watcher.close());
  }
}

class ControlledFile extends TextBufferFile {
  onDidChange(callback) {
    this.didChangeCallback = callback;
    return new Disposable(() => {
      if (this.didChangeCallback === callback) this.didChangeCallback = null;
    });
  }

  emitDidChange() {
    this.didChangeCallback();
  }
}

function pauseNextNativeLoad(buffer) {
  const originalLoad = buffer.buffer.load;
  let releaseLoad;
  let resolveLoadStarted;
  const started = new Promise((resolve) => {
    resolveLoadStarted = resolve;
  });

  testMocks.method(TextStore.prototype, "load", function (pathToLoad, ...args) {
    const pathToLoadCopy = temp.openSync("lumine").path;
    fs.writeFileSync(pathToLoadCopy, fs.readFileSync(pathToLoad));

    const promise = new Promise((resolve) => {
      releaseLoad = () => resolve(originalLoad.call(this, pathToLoadCopy, ...args));
    });
    resolveLoadStarted();
    return promise;
  });

  return {
    started,
    release() {
      releaseLoad();
    },
  };
}

function reverseCase(buffer, _encoding) {
  const result = Buffer.alloc(buffer.length);
  for (let i = 0, n = buffer.length; i < n; i++) {
    const character = String.fromCharCode(buffer[i]);
    result[i] = (
      character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase()
    ).charCodeAt(0);
  }
  return result;
}

function stopChangingPromise() {
  return timeoutPromise(TextBuffer.prototype.stoppedChangingDelay * 2);
}

function timeoutPromise(duration) {
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function deletionPromise(buffer) {
  return fileStatePromise(buffer, "removed");
}

function fileStatePromise(buffer, expectedState) {
  return new Promise((resolve) => {
    const subscription = buffer.onDidChangeFileState((fileState) => {
      if (fileState === expectedState) {
        subscription.dispose();
        resolve();
      }
    });
  });
}

function toPlainObject(value) {
  return JSON.parse(JSON.stringify(value));
}
