const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const electron = require("electron");
const sandbox = require("sinon").createSandbox();

const LumineApplication = require("../../src/lumine-application");
const LumineWindow = require("../../src/lumine-window");
const applicationLauncher = require("../../src/application-launcher");
const parseCommandLine = require("../../src/parse-command-line");
const { emitterEventPromise, conditionPromise } = require("../../spec/helpers/async-spec-helpers");

// These tests use a utility class called LaunchScenario, defined below, to manipulate LumineApplication instances that
// (1) are stubbed to only simulate LumineWindow creation and (2) allow you to use a shorthand notation to assert the
// application state after certain launch actions.
//
// Each scenario instance has access to a small set of directories and files created within a dedicated temporary
// directory. For convenience, you may use short names to refer to any of its contents (their basenames, basically).
// Check `LaunchScenario::init()` to see what directories and files are available.
//
// To create an application and its first window, call `await scenario.launch({})`. "Launch" may open multiple windows,
// so it returns a Promise that resolves to an array of StubWindows. Its options argument may be created by
// `parseCommandLine()` from a simulated argv string, or built by hand to include `{pathsToOpen}` and so on.
//
// To create additional windows, call `await scenario.open({})` with similar arguments. `LaunchScenario::open()` returns
// a Promise that resolves to the opened or re-used StubWindows. The one exception is if `urlsToOpen` are provided in the open
// arguments; then it resolves to an Array of StubWindows, because LumineApplication processes each URL individually.
//
// To ensure that the expected windows have been created, call `await scenario.assert('')` with a string specifying the
// expected window contents. The specification shorthand language is as follows:
//
// * '[_ _]' describes a single window with no project roots and no open editors.
// * '[_ 1.md]' describes a single window with no project roots and a single editor open on the file `./a/1.md` within
//   the LaunchScenario temporary directory.
// * '[a _]' describes a single window with one project root - the directory `./a` within the LaunchScenario temporary
//   directory - and no open editors.
// * '[a,b 1.md,2.md]' describes a single window with two project roots - the directories `./a` and `./b` - and two
//   open editors - `./a/1.md` and `./b/2.md`.
// * '[a _] [b,c 2.md]' describes two windows, one with a project root of `./a` and no open editors, and another with
//   two project roots, `./b` and `./c`, and one open editor on `./b/2.md`. The windows are listed in their expected
//   creation order.

describe("LumineApplication", function () {
  let scenario, sinon, originalDevMode;

  beforeEach(async function () {
    originalDevMode = process.env.LUMINE_DEV_MODE;
    delete process.env.LUMINE_DEV_MODE;
    sinon = sandbox;
    scenario = await LaunchScenario.create(sinon);
  });

  afterEach(async function () {
    await scenario.destroy();
    sinon.restore();
    if (originalDevMode === undefined) {
      delete process.env.LUMINE_DEV_MODE;
    } else {
      process.env.LUMINE_DEV_MODE = originalDevMode;
    }
  });

  it("shares the initial settings read across launches without waiting for file observation", async function () {
    const app = scenario.addApplication();
    const settings = { "*": { core: { zoomFactor: 1.25 } } };
    fs.writeFileSync(app.configFile.path, JSON.stringify(settings));

    const initialRead = Promise.withResolvers();
    const observation = Promise.withResolvers();
    const loadInitial = app.configFile.loadInitial.bind(app.configFile);
    const load = sinon.stub(app.configFile, "loadInitial").callsFake(async () => {
      await initialRead.promise;
      await loadInitial();
    });
    const watch = sinon.stub(app.configFile, "watch").returns(observation.promise);
    const open = app.openWithOptions.bind(app);
    const windowZoomFactors = [];
    sinon.stub(app, "openWithOptions").callsFake((options) => {
      windowZoomFactors.push(app.config.get("core.zoomFactor"));
      return open(options);
    });

    const first = scenario.launch({ app, newWindow: true });
    const second = scenario.launch({ app, newWindow: true });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(load.calledOnce, true);
      assert.equal(watch.called, false);
      assert.deepEqual(windowZoomFactors, []);

      initialRead.resolve();
      await Promise.all([first, second]);
      assert.equal(watch.calledOnce, true);
      assert.deepEqual(windowZoomFactors, [1.25, 1.25]);
    } finally {
      initialRead.resolve();
      observation.resolve({ dispose() {} });
      await Promise.allSettled([first, second]);
    }
  });

  it("focuses the restored --add target on Windows without activating another window", async function () {
    const [oldest] = await scenario.launch(parseCommandLine(["a"]));
    const target = await scenario.open(parseCommandLine(["--new-window", "b"]));
    const app = scenario.getApplication(0);
    const focusApplication = sinon.stub(electron.app, "focus");
    oldest.focus.resetHistory();
    target.focus.resetHistory();
    target.isMinimized.returns(true);
    target.restore = sinon.spy();

    const options = parseCommandLine(["--add", "c"]);
    options.pathsToOpen = scenario.convertPaths(options.pathsToOpen);
    options.preserveFocus = false;
    const opened = await app.openWithOptions(options);

    assert.strictEqual(opened, target);
    assert.equal(target.restore.calledOnce, true);
    assert.equal(oldest.focus.called, false);
    assert.strictEqual(focusApplication.called, process.platform === "darwin");
    if (process.platform === "win32") {
      assert.equal(target.focus.calledOnce, true);
      sinon.assert.callOrder(target.restore, target.focus);
    } else {
      assert.equal(target.focus.called, false);
    }
    await scenario.assert("[a _] [b,c _]");
  });

  describe("routing while windows are closing", function () {
    it("opens a file in a fresh window instead of the closing focused project", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.closing = true;
      closing.isFocused.returns(true);
      sinon.spy(closing, "openLocations");
      closing.focus.resetHistory();

      const opened = await scenario.open(parseCommandLine(["a/1.md"]));

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.openLocations.called, false);
      assert.equal(closing.focus.called, false);
      assert.equal(app.focusedWindow(), undefined);
      await scenario.assert("[a _] [_ 1.md]");
    });

    it("ignores an explicitly requested window that is closing", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.closing = true;
      sinon.spy(closing, "openLocations");

      const opened = await app.openPaths({
        window: closing,
        pathsToOpen: [scenario.convertEditorPath("a/1.md")],
      });

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.openLocations.called, false);
    });

    it("reuses the original window after closing was cancelled", async function () {
      const [window] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      window.closing = true;
      assert.equal(app.getLastFocusedWindow(), undefined);
      window.closing = false;

      assert.strictEqual(await scenario.open(parseCommandLine(["a/1.md"])), window);
      await scenario.assert("[a 1.md]");
    });

    it("retries in a new window if the chosen window starts closing before accepting the file", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      sinon.stub(closing, "openLocations").callsFake(async () => {
        closing.closing = true;
        return false;
      });
      closing.focus.resetHistory();

      const opened = await scenario.open(parseCommandLine(["a/1.md"]));

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.focus.called, false);
      assert.equal(closing.replaceEnvironment.called, false);
      await scenario.assert("[a _] [_ 1.md]");
    });

    it("keeps the application alive while a new file resolves after the last window closes", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      const file = scenario.convertEditorPath("a/1.md");
      const location = await app.parsePathToOpen(file);
      let finishParsing;
      sinon.stub(app, "parsePathToOpen").returns(
        new Promise((resolve) => {
          finishParsing = () => resolve(location);
        }),
      );
      closing.closing = true;
      electron.app.quit.resetHistory();
      const opening = app.openPaths({ pathsToOpen: [file] });

      closing.close();
      electron.app.emit("window-all-closed");
      assert.equal(electron.app.quit.called, false);
      finishParsing();
      const opened = await opening;

      assert.notStrictEqual(opened, closing);
      assert.equal(electron.app.quit.called, false);
      assert.strictEqual(app.pendingWindowOpenCount, 0);
      assert.deepEqual(app.getAllWindows(), [opened]);
      assert.equal(opened._editorPaths.has(location.pathToOpen), true);
    });

    it("finishes an explicit quit if the pending file request fails without opening a window", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      const failure = new Error("file request failed");
      let failParsing;
      sinon.stub(app, "parsePathToOpen").returns(
        new Promise((resolve, reject) => {
          failParsing = () => reject(failure);
        }),
      );
      const opening = app.openPaths({ pathsToOpen: [scenario.convertEditorPath("a/1.md")] });
      closing.close();
      electron.app.quit.resetHistory();

      const event = { preventDefault: sinon.spy() };
      electron.app.emit("before-quit", event);
      await app.lastBeforeQuitPromise;

      assert.equal(event.preventDefault.calledOnce, true);
      assert.equal(electron.app.quit.called, false);
      failParsing();
      try {
        await opening;
        assert.fail("the pending request should reject");
      } catch (error) {
        assert.strictEqual(error, failure);
      }
      assert.strictEqual(app.pendingWindowOpenCount, 0);
      assert.equal(electron.app.quit.calledOnce, true);
    });
  });

  describe("command-line interface behavior", function () {
    describe("with no open windows", function () {
      // This is also the case when a user selects the application from the OS shell
      it("opens an empty window", async function () {
        await scenario.launch(parseCommandLine([]));
        await scenario.assert("[_ _]");
      });

      // This is also the case when a user clicks on a file in their file manager
      it("opens a file", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      // This is also the case when a user clicks on a folder in their file manager
      // (or, on macOS, drags the folder to Lumine in their dock)
      it("opens a directory", async function () {
        await scenario.open(parseCommandLine(["a"]));
        await scenario.assert("[a _]");
      });

      it("opens a file with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        await scenario.assert("[a _]");
      });

      it("opens a file with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        await scenario.assert("[a _]");
      });

      describe("with previous window state", function () {
        let app;

        beforeEach(function () {
          app = scenario.addApplication({
            applicationJson: {
              version: "1",
              windows: [
                { projectRoots: [scenario.convertRootPath("b")] },
                { projectRoots: [scenario.convertRootPath("c")] },
              ],
            },
          });
        });

        describe('with core.restorePreviousState set to "no"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "no");
          });

          it("doesn't restore windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            await scenario.assert("[_ _]");
          });

          it("doesn't restore windows when launched with paths to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            await scenario.assert("[_ 1.md]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            await scenario.assert("[_ _]");
          });
        });

        describe('with core.restorePreviousState set to "yes"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "yes");
          });

          it("restores windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            await scenario.assert("[b _] [c _]");
          });

          it("doesn't restore windows when launched with paths to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            await scenario.assert("[_ 1.md]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            await scenario.assert("[_ _]");
          });
        });

        describe('with core.restorePreviousState set to "always"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "always");
          });

          it("restores windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            await scenario.assert("[b _] [c _]");
          });

          it("restores windows when launched with a project path to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a"] });
            await scenario.assert("[b _] [c _] [a _]");
          });

          it("restores windows when launched with a file path to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            await scenario.assert("[b _] [c 1.md]");
          });

          it("collapses new paths into restored windows when appropriate", async function () {
            await scenario.launch({ app, pathsToOpen: ["b/2.md"] });
            await scenario.assert("[b 2.md] [c _]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            await scenario.assert("[_ _]");
          });

          it("doesn't restore windows on open, just launch", async function () {
            await scenario.launch({ app, pathsToOpen: ["a"], newWindow: true });
            await scenario.open(parseCommandLine(["b"]));
            await scenario.assert("[a _] [b _]");
          });
        });
      });

      describe("with unversioned application state", function () {
        it('reads "initialPaths" as project roots', async function () {
          const app = scenario.addApplication({
            applicationJson: [
              { initialPaths: [scenario.convertRootPath("a")] },
              {
                initialPaths: [scenario.convertRootPath("b"), scenario.convertRootPath("c")],
              },
            ],
          });
          app.config.set("core.restorePreviousState", "always");

          await scenario.launch({ app });
          await scenario.assert("[a _] [b,c _]");
        });

        it("filters file paths from project root lists", async function () {
          const app = scenario.addApplication({
            applicationJson: [
              {
                initialPaths: [scenario.convertRootPath("b"), scenario.convertEditorPath("a/1.md")],
              },
            ],
          });
          app.config.set("core.restorePreviousState", "always");

          await scenario.launch({ app });
          await scenario.assert("[b _]");
        });
      });
    });

    describe("with one empty window", function () {
      beforeEach(async function () {
        await scenario.preconditions("[_ _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        await scenario.assert("[_ _] [_ _]");
      });

      // This is also the case when a user clicks on a file in their file manager
      it("opens a file", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      // This is also the case when a user clicks on a folder in their file manager
      it("opens a directory", async function () {
        await scenario.open(parseCommandLine(["a"]));
        await scenario.assert("[a _]");
      });

      it("opens a file with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        await scenario.assert("[a _]");
      });

      it("reuses the empty window for a file with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        await scenario.assert("[_ 1.md]");
      });

      it("reuses the empty window for a directory with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        await scenario.assert("[a _]");
      });

      it("does not reuse an empty window when restoring a persistent window identity", async function () {
        const windowStateId = crypto.randomUUID();

        const restored = await scenario.open({
          foldersToOpen: [scenario.convertRootPath("a")],
          newWindow: true,
          windowStateId,
        });

        await scenario.assert("[_ _] [a _]");
        assert.strictEqual(restored.windowStateId, windowStateId);
      });
    });

    describe("with one window that has a project root", function () {
      beforeEach(async function () {
        await scenario.preconditions("[a _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        await scenario.assert("[a _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        await scenario.assert("[a 1.md]");
      });

      it("keeps the window close listener count constant across repeated opens", async function () {
        const window = scenario.getWindow(0);
        const closeListenerCount = window.browserWindow.listenerCount("closed");

        for (let i = 0; i < 12; i++) {
          assert.strictEqual(await scenario.open(parseCommandLine(["a/1.md"])), window);
        }

        assert.strictEqual(window.browserWindow.listenerCount("closed"), closeListenerCount);
        await scenario.assert("[a 1.md]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        await scenario.assert("[a _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        await scenario.assert("[a 2.md]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        await scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        await scenario.assert("[a 1.md]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        await scenario.assert("[a _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        await scenario.assert("[a 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        await scenario.assert("[a,b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        await scenario.assert("[a _] [_ 1.md]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        await scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        await scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        await scenario.assert("[a _] [b _]");
      });
    });

    describe("with two windows, one with a project root and one empty", function () {
      beforeEach(async function () {
        await scenario.preconditions("[a _] [_ _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        await scenario.assert("[a _] [_ _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        await scenario.assert("[a 1.md] [_ _]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        await scenario.assert("[a _] [_ _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        await scenario.assert("[a _] [_ 2.md]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        await scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        await scenario.assert("[a 1.md] [_ _]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        await scenario.assert("[a _] [_ _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        await scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        await scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        await scenario.assert("[a _] [_ 1.md]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        await scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        await scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        await scenario.assert("[a _] [b _]");
      });
    });

    describe("with two windows, one empty and one with a project root", function () {
      beforeEach(async function () {
        await scenario.preconditions("[_ _] [a _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        await scenario.assert("[_ _] [a _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        await scenario.assert("[_ _] [a 1.md]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        await scenario.assert("[_ _] [a _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        await scenario.assert("[_ 2.md] [a _]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        await scenario.assert("[b _] [a _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        await scenario.assert("[_ _] [a 1.md]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        await scenario.assert("[_ _] [a _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        await scenario.assert("[_ _] [a 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        await scenario.assert("[_ _] [a,b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        await scenario.assert("[_ 1.md] [a _]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        await scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        await scenario.assert("[_ 2.md] [a _]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        await scenario.assert("[b _] [a _]");
      });
    });

    describe("--wait", function () {
      it("kills the specified pid after a newly-opened window is closed", async function () {
        const [w0] = await scenario.launch(
          parseCommandLine(["--new-window", "--wait", "--pid", "101"]),
        );
        const w1 = await scenario.open(
          parseCommandLine(["--new-window", "--wait", "--pid", "202"]),
        );

        assert.equal(scenario.killedPids.length, 0);

        w0.browserWindow.emit("closed");
        assert.deepEqual(scenario.killedPids, [101]);

        w1.browserWindow.emit("closed");
        assert.deepEqual(scenario.killedPids, [101, 202]);
      });

      it("kills the specified pid after all newly-opened files in an existing window are closed", async function () {
        const [w] = await scenario.launch(parseCommandLine(["--new-window", "a"]));
        const app = scenario.getApplication(0);
        await scenario.open(
          parseCommandLine(["--add", "--wait", "--pid", "303", "a/1.md", "b/2.md"]),
        );
        await scenario.assert("[a 1.md,2.md]");

        assert.equal(scenario.killedPids.length, 0);

        app.windowDidClosePathWithWaitSession(w, scenario.convertEditorPath("b/2.md"));
        assert.equal(scenario.killedPids.length, 0);
        app.windowDidClosePathWithWaitSession(w, scenario.convertEditorPath("a/1.md"));
        assert.deepEqual(scenario.killedPids, [303]);
        assert.equal(app.waitSessionsByWindow.has(w), false);
      });

      it("kills the specified pid after a newly-opened directory in an existing window is closed", async function () {
        const [w] = await scenario.launch(parseCommandLine(["--new-window", "a"]));
        await scenario.open(parseCommandLine(["--add", "--wait", "--pid", "404", "b"]));
        await scenario.assert("[a,b _]");

        assert.equal(scenario.killedPids.length, 0);

        scenario
          .getApplication(0)
          .windowDidClosePathWithWaitSession(w, scenario.convertRootPath("b"));
        assert.deepEqual(scenario.killedPids, [404]);
      });

      it("releases concurrent waiters in one window as their files or the window close", async function () {
        const windowPid = 500;
        const singleFilePids = [501, 502, 503, 504, 505, 506];
        const twoFilePids = [507, 508, 509, 510, 511, 512];
        const [window] = await scenario.launch(
          parseCommandLine(["--new-window", "--wait", "--pid", String(windowPid)]),
        );
        const app = scenario.getApplication(0);
        const closeListenerCount = window.browserWindow.listenerCount("closed");

        const openedWindows = await Promise.all([
          ...singleFilePids.map((pid) =>
            scenario.open(parseCommandLine(["--wait", "--pid", String(pid), "a/1.md"])),
          ),
          ...twoFilePids.map((pid) =>
            scenario.open(parseCommandLine(["--wait", "--pid", String(pid), "a/1.md", "b/2.md"])),
          ),
        ]);

        assert.equal(
          openedWindows.every((openedWindow) => openedWindow === window),
          true,
        );
        await scenario.assert("[_ 1.md,2.md]");
        assert.equal(scenario.killedPids.length, 0);
        assert.strictEqual(window.browserWindow.listenerCount("closed"), closeListenerCount);

        app.windowDidClosePathWithWaitSession(window, scenario.convertEditorPath("a/1.md"));
        assert.deepEqual(
          scenario.killedPids.toSorted((a, b) => a - b),
          singleFilePids,
        );

        window.close();
        assert.deepEqual(
          scenario.killedPids.toSorted((a, b) => a - b),
          [windowPid, ...singleFilePids, ...twoFilePids],
        );
      });
    });

    describe("lumine:// URLs", function () {
      describe("with a package-name host", function () {
        it("routes a URI away from a closing window", async function () {
          const [closing] = await scenario.launch(parseCommandLine(["a"]));
          const app = scenario.getApplication(0);
          app.packages = { getAvailablePackageMetadata: () => [] };
          closing.closing = true;
          const uri = "lumine://package-without-url-main/after-close";

          const [opened] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(opened, closing);
          assert.equal(closing.sendURIMessage.called, false);
          opened.emit("window:loaded");
          assert.equal(opened.sendURIMessage.calledWith(uri), true);
        });

        it("retargets a URI if the selected window refuses it while closing", async function () {
          const [closing] = await scenario.launch(parseCommandLine(["a"]));
          const app = scenario.getApplication(0);
          app.packages = { getAvailablePackageMetadata: () => [] };
          closing.sendURIMessage = sinon.stub().callsFake(async () => {
            closing.closing = true;
            return false;
          });
          closing.focus.resetHistory();
          const uri = "lumine://package-without-url-main/after-close";

          const [opened] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(opened, closing);
          assert.equal(closing.focus.called, false);
          opened.emit("window:loaded");
          assert.equal(opened.sendURIMessage.calledWith(uri), true);
        });

        it("loads the package's urlMain in a new window", async function () {
          await scenario.launch({});

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [
              { name: "package-with-url-main", urlMain: "some/url-main" },
            ],
            resolvePackagePath: () => path.resolve("packages/package-with-url-main"),
          };

          const [w1, w2] = await scenario.open(
            parseCommandLine([
              "lumine://package-with-url-main/test1",
              "lumine://package-with-url-main/test2",
            ]),
          );

          assert.strictEqual(
            w1.loadSettings.windowInitializationScript,
            path.resolve("packages/package-with-url-main/some/url-main"),
          );
          assert.strictEqual(w1.loadSettings.urlToOpen, "lumine://package-with-url-main/test1");

          assert.strictEqual(
            w2.loadSettings.windowInitializationScript,
            path.resolve("packages/package-with-url-main/some/url-main"),
          );
          assert.strictEqual(w2.loadSettings.urlToOpen, "lumine://package-with-url-main/test2");
        });

        it("sends a URI message to the most recently focused non-spec window", async function () {
          const [w0] = await scenario.launch({});
          const w1 = await scenario.open(parseCommandLine(["--new-window"]));
          const w2 = await scenario.open(parseCommandLine(["--new-window"]));
          const w3 = await scenario.open(parseCommandLine(["--test", "a/1.md"]));

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [],
          };

          const [uw] = await scenario.open(
            parseCommandLine(["lumine://package-without-url-main/test"]),
          );
          assert.strictEqual(uw, w2);

          assert.equal(
            w2.sendURIMessage.calledWith("lumine://package-without-url-main/test"),
            true,
          );
          assert.strictEqual(w2.focus.callCount, 2);

          for (const other of [w0, w1, w3]) {
            assert.equal(other.sendURIMessage.called, false);
          }
        });

        it("creates a new window and sends a URI message to it once it loads", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["--test", "a/1.md"]));

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [],
          };

          const [uw] = await scenario.open(
            parseCommandLine(["lumine://package-without-url-main/test"]),
          );
          assert.notStrictEqual(uw, w0);
          assert.strictEqual(
            uw.loadSettings.windowInitializationScript,
            path.resolve(__dirname, "../../src/initialize-application-window.js"),
          );

          uw.emit("window:loaded");
          assert.equal(
            uw.sendURIMessage.calledWith("lumine://package-without-url-main/test"),
            true,
          );
        });
      });

      describe('with a "core" host', function () {
        it("sends a URI message to the most recently focused non-spec window that owns the open locations", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["a"]));
          const w1 = await scenario.open(parseCommandLine(["--new-window", "a"]));
          const w2 = await scenario.open(parseCommandLine(["--new-window", "b"]));

          const uri = `lumine://core/open/file?filename=${encodeURIComponent(
            scenario.convertEditorPath("a/1.md"),
          )}`;
          const [uw] = await scenario.open(parseCommandLine([uri]));
          assert.strictEqual(uw, w1);
          assert.equal(w1.sendURIMessage.calledWith(uri), true);

          for (const other of [w0, w2]) {
            assert.equal(other.sendURIMessage.called, false);
          }
        });

        it("creates a new window and sends a URI message to it once it loads", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["--test", "a/1.md"]));

          const uri = `lumine://core/open/file?filename=${encodeURIComponent(
            scenario.convertEditorPath("b/2.md"),
          )}`;
          const [uw] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(uw, w0);

          uw.emit("window:loaded");
          assert.equal(uw.sendURIMessage.calledWith(uri), true);
        });
      });
    });

    it("opens a file to a specific line number", async function () {
      await scenario.open(parseCommandLine(["a/1.md:10"]));
      await scenario.assert("[_ 1.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].initialLine, 9);
      assert.equal(w._locations[0].initialColumn, null);
    });

    it("opens a file to a specific line number and column", async function () {
      await scenario.open(parseCommandLine(["b/2.md:12:5"]));
      await scenario.assert("[_ 2.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].initialLine, 11);
      assert.strictEqual(w._locations[0].initialColumn, 4);
    });

    it("opens a directory with a non-file protocol", async function () {
      await scenario.open(parseCommandLine(["remote://server:3437/some/directory/path"]));

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].pathToOpen, "remote://server:3437/some/directory/path");
      assert.equal(w._locations[0].exists, false);
      assert.equal(w._locations[0].isDirectory, false);
      assert.equal(w._locations[0].isFile, false);
    });

    for (const [description, input] of [
      ["a trailing separator", (root) => root + path.sep],
      ["parent segments", (root) => root + path.sep + ".." + path.sep + "a" + path.sep],
      ...(process.platform === "win32"
        ? [
            ["a lowercase drive letter", (root) => root[0].toLowerCase() + root.slice(1)],
            ["forward slashes", (root) => root.replaceAll("\\", "/")],
          ]
        : []),
    ]) {
      it(`normalizes an absolute directory path with ${description} before creating the window`, async function () {
        const app = scenario.addApplication();
        const projectRoot = scenario.convertRootPath("a");

        const window = await app.openPaths({
          pathsToOpen: [input(projectRoot)],
          executedFrom: scenario.root,
        });

        assert.strictEqual(window.loadSettings.locationsToOpen[0].pathToOpen, projectRoot);
        assert.equal(window.loadSettings.locationsToOpen[0].isDirectory, true);
        assert.deepEqual(window.projectRoots, [projectRoot]);
        await scenario.assert("[a _]");
      });
    }

    it("keeps the selected directory opener when a new window normalizes a trailing separator", async function () {
      const app = scenario.addApplication();
      const root = scenario.convertRootPath("a");
      const directory = root + path.sep;
      const window = await app.openPaths({
        pathsToOpen: [directory],
        opener: "directory-viewer",
        openerPath: directory,
        newWindow: true,
      });

      const [location] = window.loadSettings.locationsToOpen;
      assert.strictEqual(location.pathToOpen, root);
      assert.strictEqual(location.opener, "directory-viewer");
    });

    it("preserves provider URL syntax when opening a directory", async function () {
      const uri = "remote://server:3437/some%20directory/../path/";
      await scenario.open(parseCommandLine([uri]));

      const window = scenario.getWindow(0);
      assert.strictEqual(window.loadSettings.locationsToOpen[0].pathToOpen, uri);
      assert.equal(window.loadSettings.locationsToOpen[0].exists, false);
    });

    it("truncates trailing whitespace and colons", async function () {
      await scenario.open(parseCommandLine(["b/2.md::  "]));
      await scenario.assert("[_ 2.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.equal(w._locations[0].initialLine, null);
      assert.equal(w._locations[0].initialColumn, null);
    });

    it("disregards test windows", async function () {
      await scenario.launch(parseCommandLine(["--test", "b"]));
      await scenario.open(parseCommandLine(["--new-window"]));
      await scenario.open(parseCommandLine(["--test", "c"]));

      await scenario.open(parseCommandLine(["a/1.md"]));

      // Test StubWindows are visible as empty editor windows here.
      await scenario.assert("[_ _] [_ 1.md] [_ _]");
    });
  });

  if (process.platform === "darwin" || process.platform === "win32") {
    it("positions new windows at an offset from the previous window", async function () {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      w0.setSize(400, 400);
      const d0 = w0.getDimensions();

      const w1 = await scenario.open(parseCommandLine(["b"]));
      const d1 = w1.getDimensions();

      assert.ok(d1.x > d0.x);
      assert.ok(d1.y > d0.y);
    });
  }

  if (process.platform === "darwin") {
    describe("with no windows open", function () {
      let app;

      beforeEach(async function () {
        const [w] = await scenario.launch(parseCommandLine([]));

        app = scenario.getApplication(0);
        app.removeWindow(w);
        sinon.stub(app, "promptForPathToOpen");
        global.lumine = { workspace: { getActiveTextEditor() {} } };
      });

      it("opens a new file", function () {
        app.emit("application:open-file");
        assert.equal(
          app.promptForPathToOpen.calledWith("file", {
            devMode: false,
            safeMode: false,
            window: null,
          }),
          true,
        );
      });

      it("opens a new directory", function () {
        app.emit("application:open-folder");
        assert.equal(
          app.promptForPathToOpen.calledWith("folder", {
            devMode: false,
            safeMode: false,
            window: null,
          }),
          true,
        );
      });

      it("opens a new file or directory", function () {
        app.emit("application:open");
        assert.equal(
          app.promptForPathToOpen.calledWith("all", {
            devMode: false,
            safeMode: false,
            window: null,
          }),
          true,
        );
      });

      it("reopens a project in a new window", async function () {
        const paths = scenario.convertPaths(["a", "b"]);
        app.emit("application:reopen-project", { paths });

        await conditionPromise(() => app.getAllWindows().length > 0);

        assert.deepEqual(
          app.getAllWindows().map((w) => Array.from(w._rootPaths)),
          [paths],
        );
      });
    });
  }

  describe("existing application re-use", function () {
    let createApplication;

    const version = electron.app.getVersion();

    beforeEach(function () {
      createApplication = async (options) => {
        options.version = version;

        const app = scenario.addApplication(options);
        await app.listenForArgumentsFromNewProcess(options);
        await app.launch(options);
        return app;
      };
    });

    it("creates a new application when no socket is present", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });
      await app0.deleteSocketSecretFile();

      const app1 = await LumineApplication.open({ createApplication, version });
      assert.notEqual(app1, null);
      assert.notStrictEqual(app0, app1);
    });

    it("creates a new application for spec windows", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });

      const app1 = await LumineApplication.open({
        createApplication,
        version,
        ...parseCommandLine(["--test", "a"]),
      });
      assert.notEqual(app1, null);
      assert.notStrictEqual(app0, app1);
    });

    it("sends a request to an existing application when a socket is present", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });
      assert.equal(app0.getAllWindows().length, 1);

      const app1 = await LumineApplication.open({
        createApplication,
        version,
        ...parseCommandLine(["--new-window"]),
      });
      assert.equal(app1, null);
      assert.equal(electron.app.quit.called, true);

      await conditionPromise(() => app0.getAllWindows().length === 2);
      await scenario.assert("[_ _] [_ _]");
    });
  });

  describe("IPC handling", function () {
    let w0, w1, w2, app;

    beforeEach(async function () {
      await scenario.preconditions("[a _] [_ _] [b _]");
      app = scenario.getApplication(0);
      w0 = scenario.getWindow(0);
      w1 = scenario.getWindow(1);
      w2 = scenario.getWindow(2);
      [w0, w1, w2].forEach((window, index) => {
        const contents = window.browserWindow.webContents;
        contents.id = 7000 + index;
        contents.isDestroyed = () => false;
        window.browserWindow.isDestroyed = () => false;
        window.id = index + 1;
        app.registerLumineWindow(window);
      });
      sinon.spy(app, "openPaths");
      sinon
        .stub(app, "promptForPath")
        .callsFake((_type, callback, defaultPath) => callback([defaultPath]));
    });

    it("reapplies an edited global default to ordinary windows while leaving spec windows alone", () => {
      w2.isSpec = true;
      app.config.set("core.zoomFactor", 1.25, { save: false });
      assert.equal(w0.applyDefaultZoomFactor.calledOnceWithExactly(1.25), true);
      assert.equal(w1.applyDefaultZoomFactor.calledOnceWithExactly(1.25), true);
      assert.equal(w2.applyDefaultZoomFactor.called, false);
      app.config.set("editor.fontSize", 17, { local: true });
      assert.equal(w0.applyDefaultZoomFactor.calledOnce, true);
      assert.equal(w1.applyDefaultZoomFactor.calledOnce, true);
    });

    it("resets only the requesting window to the current global default without rewriting it", async () => {
      app.config.set("core.zoomFactor", 1.25, { save: false });
      w0.browserWindow.webContents.setZoomFactor(0.75);
      w1.browserWindow.webContents.setZoomFactor(3.25);
      const event = { sender: w1.browserWindow.webContents };
      const increasedFactor = await LumineApplication.handleWindowAction(event, "zoomIn");
      assert.ok(Math.abs(increasedFactor - 3.3) < 0.0000000001);
      const restoredFactor = await LumineApplication.handleWindowAction(event, "zoomOut");
      assert.ok(Math.abs(restoredFactor - 3.25) < 0.0000000001);
      assert.strictEqual(await LumineApplication.handleWindowAction(event, "resetZoom"), 1.25);
      assert.strictEqual(await LumineApplication.handleWindowAction(event, "getZoomFactor"), 1.25);
      assert.deepEqual(await LumineApplication.handleWindowAction(event, "getZoomState"), {
        factor: 1.25,
        defaultFactor: 1.25,
      });
      assert.strictEqual(w0.browserWindow.webContents.getZoomFactor(), 0.75);
      assert.strictEqual(app.config.get("core.zoomFactor"), 1.25);
      w1.isSpec = true;
      assert.deepEqual(await LumineApplication.handleWindowAction(event, "getZoomState"), {
        factor: 1.25,
        defaultFactor: 1,
      });
      assert.strictEqual(await LumineApplication.handleWindowAction(event, "resetZoom"), 1);
    });

    it("accepts the current window factor directly as a new global default", async () => {
      const event = { sender: w1.browserWindow.webContents };
      const currentFactor = await LumineApplication.handleWindowAction(event, "zoomIn");
      assert.strictEqual(currentFactor, 1.05);
      assert.strictEqual(app.config.get("core.zoomFactor"), 1);
      app.config.set("core.zoomFactor", currentFactor, { save: false });
      assert.strictEqual(app.config.get("core.zoomFactor"), currentFactor);
      assert.equal(w0.applyDefaultZoomFactor.calledOnceWithExactly(currentFactor), true);
      assert.equal(w1.applyDefaultZoomFactor.calledOnceWithExactly(currentFactor), true);
      assert.strictEqual(await LumineApplication.handleWindowAction(event, "zoomIn"), 1.1);
      assert.strictEqual(
        await LumineApplication.handleWindowAction(event, "resetZoom"),
        currentFactor,
      );
      assert.strictEqual(
        await LumineApplication.handleWindowAction(event, "getZoomFactor"),
        currentFactor,
      );
    });

    it("showWindow focuses only the requested window on Windows", function () {
      w1.preserveFocus = false;
      w1.browserWindow.show = w1.show;
      w1.browserWindow.focus = w1.focus;
      w1.focus.resetHistory();

      const focusApplication = sinon.stub(electron.app, "focus");

      app.showWindow(w1);

      assert.equal(w1.show.calledOnce, true);
      if (process.platform === "win32") {
        assert.equal(w1.focus.calledOnce, true);
        assert.equal(focusApplication.called, false);
      } else if (process.platform === "darwin") {
        assert.equal(w1.focus.called, false);
        assert.equal(focusApplication.calledOnce, true);
      } else {
        assert.equal(w1.focus.called, false);
        assert.equal(focusApplication.called, false);
      }
    });

    it("keeps an offscreen spec window hidden when asked to show it", function () {
      w1.isSpec = true;
      w1.offscreen = true;
      w1.preserveFocus = false;
      w1.browserWindow.show = sinon.spy();
      w1.browserWindow.focus = sinon.spy();
      const focusApplication = sinon.stub(electron.app, "focus");

      app.showWindow(w1);

      assert.equal(w1.browserWindow.show.called, false);
      assert.equal(w1.browserWindow.focus.called, false);
      assert.equal(focusApplication.called, false);
    });

    it("does not reveal or focus a window once closing has started", async function () {
      w1.closing = true;
      w1.browserWindow.show = w1.show;
      w1.browserWindow.webContents.focus = sinon.spy();
      w1.focus.resetHistory();

      app.showWindow(w1);
      await LumineApplication.handleWindowAction({ sender: w1.browserWindow.webContents }, "focus");

      assert.equal(w1.show.called, false);
      assert.equal(w1.focus.called, false);
      assert.equal(w1.browserWindow.webContents.focus.called, false);
    });

    it("commits only the unload belonging to the requesting window", async function () {
      w1.commitUnload = sinon.stub().returns(true);
      w0.commitUnload = sinon.stub().returns(false);

      const committed = await LumineApplication.handleWindowAction(
        { sender: w1.browserWindow.webContents },
        "commitUnload",
        42,
      );

      assert.equal(committed, true);
      assert.equal(w1.commitUnload.calledOnceWithExactly(42), true);
      assert.equal(w0.commitUnload.called, false);
    });

    it("keeps offscreen spec window actions hidden while allowing page focus", async function () {
      w1.isSpec = true;
      w1.offscreen = true;
      w1.preserveFocus = false;
      w1.focus = LumineWindow.prototype.focus.bind(w1);
      w1.browserWindow.show = sinon.spy();
      w1.browserWindow.showInactive = sinon.spy();
      w1.browserWindow.focus = sinon.spy();
      w1.browserWindow.webContents.focus = sinon.spy();
      const focusApplication = sinon.stub(electron.app, "focus");
      const event = { sender: w1.browserWindow.webContents };

      await LumineApplication.handleWindowAction(event, "show");
      await LumineApplication.handleWindowAction(event, "showInactive");
      await LumineApplication.handleWindowAction(event, "focus");

      assert.equal(w1.browserWindow.show.called, false);
      assert.equal(w1.browserWindow.showInactive.called, false);
      assert.equal(w1.browserWindow.focus.called, false);
      assert.equal(focusApplication.called, false);
      assert.equal(w1.browserWindow.webContents.focus.calledOnce, true);
    });

    it("accepts only the exact live WebContents registered for a Lumine window", function () {
      const sender = { id: 9001, isDestroyed: () => false };
      const registeredWindow = {
        browserWindow: {
          webContents: sender,
          isDestroyed: () => false,
        },
      };

      app.registerLumineWindow(registeredWindow);
      assert.strictEqual(app.lumineWindowForSender(sender), registeredWindow);
      assert.throws(
        () => app.lumineWindowForSender({ id: sender.id, isDestroyed: () => false }),
        /not a registered Lumine window/,
      );

      sender.isDestroyed = () => true;
      assert.throws(() => app.lumineWindowForSender(sender), /not a registered Lumine window/);

      sender.isDestroyed = () => false;
      app.unregisterLumineWindow(registeredWindow);
      assert.throws(() => app.lumineWindowForSender(sender), /not a registered Lumine window/);
    });

    it("discards stale one-way renderer signals after their window was unregistered", async function () {
      const staleEvent = { sender: { id: 9002, isDestroyed: () => false } };
      assert.equal(
        await LumineApplication.handleWindowAction(staleEvent, "updateApplicationMenu", []),
        undefined,
      );
      assert.equal(await LumineApplication.handleWindowAction(staleEvent, "loaded"), undefined);
      assert.equal(
        await LumineApplication.handleWindowAction(staleEvent, "setSheetOffset", 0),
        undefined,
      );
      await LumineApplication.handleWindowAction(staleEvent, "getState").then(
        () => assert.fail("a stale sender could perform a window action"),
        (error) => assert.match(error.message, /not a registered Lumine window/),
      );
    });

    it("bootstraps only serializable settings, cached metadata, and one-shot markers", function () {
      w1.getLoadSettingsForRenderer = sinon.stub().returns({
        isSpec: false,
        callbackThatMustNotCrossIPC: () => {},
      });
      w1.consumeStartupMarkers = sinon.stub().returns({ start: 1, ready: 2 });

      const result = LumineApplication.handleWindowBootstrap({
        sender: w1.browserWindow.webContents,
        senderFrame: w1.browserWindow.webContents.mainFrame,
      });

      assert.strictEqual(result.loadSettings.windowId, w1.id);
      assert.strictEqual(result.loadSettings.windowStateId, w1.windowStateId);
      assert.equal(result.loadSettings.isSpec, false);
      assert.equal(Object.hasOwn(result.loadSettings, "callbackThatMustNotCrossIPC"), false);
      assert.strictEqual(typeof result.loadSettings.appLocale, "string");
      assert.strictEqual(typeof result.loadSettings.appPaths, "object");
      assert.deepEqual(result.startupMarkers, { start: 1, ready: 2 });
      assert.equal(w1.consumeStartupMarkers.calledOnce, true);
    });

    it("coordinates project-state adoption through the originating window", async function () {
      const projectPath = scenario.convertRootPath("c");
      const firstEvent = { sender: w1.browserWindow.webContents };
      const secondEvent = { sender: w2.browserWindow.webContents };

      const first = await LumineApplication.handleWindowAction(
        firstEvent,
        "reserveProjectStateAdoption",
        [projectPath],
      );
      assert.equal(first.allowed, true);
      assert.strictEqual(typeof first.reservationId, "string");
      assert.deepEqual(
        await LumineApplication.handleWindowAction(secondEvent, "reserveProjectStateAdoption", [
          projectPath,
        ]),
        { allowed: false, reservationId: null },
      );

      await LumineApplication.handleWindowAction(
        firstEvent,
        "releaseProjectStateAdoption",
        first.reservationId,
      );
      assert.equal(
        (
          await LumineApplication.handleWindowAction(secondEvent, "reserveProjectStateAdoption", [
            projectPath,
          ])
        ).allowed,
        true,
      );
    });

    it("opens a fresh transfer window with its source roots and one-shot payload", async function () {
      const descriptor = {
        kind: "pane-item",
        token: "pane-item-token",
        source: { windowId: w1.id },
        items: [{ type: "pane-item", uri: "", modifiedText: "unsaved draft" }],
      };
      await LumineApplication.handleAppAction(
        { sender: w1.browserWindow.webContents },
        "openPaneItemInNewWindow",
        descriptor,
      );
      const options = app.openPaths.lastCall.args[0];
      assert.deepEqual(options.pathsToOpen, [null]);
      assert.equal(options.newWindow, true);
      assert.equal(options.clearWindowState, true);
      assert.strictEqual(options.paneItemTransfer, descriptor);
      const destination = scenario.getWindow(3);
      assert.strictEqual(destination.loadSettings.paneItemTransfer, descriptor);
      destination.id = 4;
      destination.browserWindow.webContents.id = 7003;
      destination.browserWindow.webContents.isDestroyed = () => false;
      destination.browserWindow.isDestroyed = () => false;
      app.registerLumineWindow(destination);
      destination.getLoadSettingsForRenderer = () => destination.loadSettings;
      destination.consumeStartupMarkers = () => ({});
      const first = LumineApplication.handleWindowBootstrap({
        sender: destination.browserWindow.webContents,
        senderFrame: destination.browserWindow.webContents.mainFrame,
      });
      const second = LumineApplication.handleWindowBootstrap({
        sender: destination.browserWindow.webContents,
        senderFrame: destination.browserWindow.webContents.mainFrame,
      });
      assert.deepEqual(first.loadSettings.paneItemTransfer, descriptor);
      assert.equal(second.loadSettings.paneItemTransfer, undefined);
    });

    it("binds native task reports to the current bootstrapped main-frame generation", async function () {
      const contents = w1.browserWindow.webContents;
      const event = { sender: contents, senderFrame: contents.mainFrame };
      w1.browserWindow.setProgressBar = sinon.spy();
      app.taskProgress.setBadgeCount = sinon.spy();
      w1.getLoadSettingsForRenderer = () => w1.loadSettings;
      w1.consumeStartupMarkers = () => ({});
      const outgoing =
        LumineApplication.handleWindowBootstrap(event).loadSettings.taskProgressGeneration;
      await LumineApplication.handleAppAction(
        event,
        "setTaskProgress",
        "build",
        { count: 1 },
        outgoing,
      );
      contents.emit("did-start-navigation", {}, "file:///index", false, true);
      await assert.rejects(
        LumineApplication.handleAppAction(event, "setTaskProgress", "late", { count: 1 }, outgoing),
        /generation has ended/,
      );
      assert.strictEqual(app.taskProgress.owners.size, 0);

      const incoming =
        LumineApplication.handleWindowBootstrap(event).loadSettings.taskProgressGeneration;
      await LumineApplication.handleAppAction(
        event,
        "setTaskProgress",
        "build",
        { count: 2 },
        incoming,
      );
      await LumineApplication.handleAppAction(event, "removeTaskProgress", "build", outgoing);
      assert.strictEqual(app.taskProgress.setBadgeCount.lastCall.args[0], 2);
      const subframe = { sender: contents, senderFrame: { isDestroyed: () => false } };
      assert.throws(
        () => LumineApplication.handleWindowBootstrap(subframe),
        /current workspace frame/,
      );
      for (const invalid of [subframe, { sender: contents }]) {
        await assert.rejects(
          LumineApplication.handleAppAction(
            invalid,
            "setTaskProgress",
            "late",
            { count: 1 },
            incoming,
          ),
          /current workspace frame/,
        );
      }
      w1.unloading = true;
      await assert.rejects(
        LumineApplication.handleAppAction(event, "setTaskProgress", "late", { count: 1 }, incoming),
        /unloading/,
      );
      await LumineApplication.handleAppAction(event, "removeTaskProgress", "build", incoming);
      assert.strictEqual(app.taskProgress.setBadgeCount.lastCall.args[0], 0);
      w1.unloading = false;
    });

    it("refuses a new-window transfer claiming another source window", async function () {
      app.openPaths.resetHistory();
      await assert.rejects(
        LumineApplication.handleAppAction(
          { sender: w1.browserWindow.webContents },
          "openPaneItemInNewWindow",
          {
            kind: "pane-item",
            token: "forged-token",
            source: { windowId: w2.id },
            items: [{ type: "pane-item", uri: "file.txt" }],
          },
        ),
        /valid pane item transfer from its source/,
      );
      assert.equal(app.openPaths.called, false);
    });

    it("reactivates a macOS spec application before restoring its window and page focus", async function () {
      const focusApplication = sinon.stub(electron.app, "focus");
      w1.isSpec = true;
      w1.focus.resetHistory();
      w1.browserWindow.webContents.focus = sinon.spy();
      const event = { sender: w1.browserWindow.webContents };

      await LumineApplication.handleWindowAction(event, "focus");
      assert.strictEqual(focusApplication.called, process.platform === "darwin");
      if (process.platform === "darwin") {
        assert.equal(focusApplication.calledOnceWithExactly({ steal: true }), true);
        sinon.assert.callOrder(focusApplication, w1.focus, w1.browserWindow.webContents.focus);
      }
      assert.equal(w1.focus.calledOnce, true);
      assert.equal(w1.browserWindow.webContents.focus.calledOnce, true);

      focusApplication.resetHistory();
      w1.isSpec = false;
      await LumineApplication.handleWindowAction(event, "focus");
      assert.equal(focusApplication.called, false);
    });

    it("handles allowlisted window state and lifecycle operations for the originating window", async function () {
      const window = w1.browserWindow;
      const contents = window.webContents;
      window.getPosition = sinon.stub().returns([10, 20]);
      window.getSize = sinon.stub().returns([800, 600]);
      window.setSize = sinon.spy();
      window.setPosition = sinon.spy();
      window.center = sinon.spy();
      w1.windowState = { boundsChanged: sinon.spy() };
      window.hide = sinon.spy();
      window.isMaximized = sinon.stub().returns(true);
      window.isFullScreen = sinon.stub().returns(false);
      window.isVisible = sinon.stub().returns(true);
      window.setSheetOffset = sinon.spy();
      contents.focus = sinon.spy();
      contents.downloadURL = sinon.spy();
      contents.openDevTools = sinon.spy();
      contents.closeDevTools = sinon.spy();
      contents.toggleDevTools = sinon.spy();
      w1.unmaximize = sinon.spy();
      w1.setFullScreen = sinon.spy();
      w1.openDevTools = contents.openDevTools;
      w1.closeDevTools = contents.closeDevTools;
      w1.toggleDevTools = contents.toggleDevTools;

      const event = { sender: contents };
      assert.deepEqual(await LumineApplication.handleWindowAction(event, "getState"), {
        id: w1.id,
        position: { x: 10, y: 20 },
        size: { width: 800, height: 600 },
        maximized: true,
        fullScreen: false,
        visible: true,
      });
      assert.deepEqual(await LumineApplication.handleWindowAction(event, "getSize"), {
        width: 800,
        height: 600,
      });
      assert.deepEqual(await LumineApplication.handleWindowAction(event, "getPosition"), {
        x: 10,
        y: 20,
      });

      await LumineApplication.handleWindowAction(event, "setSize", 900, 700);
      assert.equal(
        w1.windowState.boundsChanged.firstCall.calledAfter(window.setSize.firstCall),
        true,
      );
      await LumineApplication.handleWindowAction(event, "setPosition", 30, 40);
      assert.equal(
        w1.windowState.boundsChanged.secondCall.calledAfter(window.setPosition.firstCall),
        true,
      );
      await LumineApplication.handleWindowAction(event, "center");
      assert.equal(
        w1.windowState.boundsChanged.thirdCall.calledAfter(window.center.firstCall),
        true,
      );
      await LumineApplication.handleWindowAction(event, "focus");
      await LumineApplication.handleWindowAction(event, "hide");
      await LumineApplication.handleWindowAction(event, "minimize");
      await LumineApplication.handleWindowAction(event, "maximize");
      await LumineApplication.handleWindowAction(event, "unmaximize");
      await LumineApplication.handleWindowAction(event, "setFullScreen", true);
      await LumineApplication.handleWindowAction(event, "downloadURL", "https://example.test/a");
      await LumineApplication.handleWindowAction(event, "setSheetOffset", 28);
      await LumineApplication.handleWindowAction(event, "openDevTools");
      await LumineApplication.handleWindowAction(event, "closeDevTools");
      await LumineApplication.handleWindowAction(event, "toggleDevTools");

      assert.equal(window.setSize.calledWithExactly(900, 700), true);
      assert.equal(window.setPosition.calledWithExactly(30, 40), true);
      assert.equal(window.center.calledOnce, true);
      assert.equal(w1.focus.called, true);
      assert.equal(contents.focus.calledOnce, true);
      assert.equal(window.hide.calledOnce, true);
      assert.equal(w1.minimize.calledOnce, true);
      assert.equal(w1.maximize.calledOnce, true);
      assert.equal(w1.setFullScreen.calledWithExactly(true), true);
      assert.equal(contents.downloadURL.calledWithExactly("https://example.test/a"), true);
      assert.strictEqual(window.setSheetOffset.called, process.platform === "darwin");
      if (process.platform === "darwin") {
        assert.equal(window.setSheetOffset.calledWithExactly(28), true);
      }
      assert.equal(contents.openDevTools.calledOnce, true);
      assert.equal(contents.closeDevTools.calledOnce, true);
      assert.equal(contents.toggleDevTools.calledOnce, true);

      await LumineApplication.handleWindowAction(event, "setSize", -1, 10).then(
        () => assert.fail("invalid size was accepted"),
        (error) => assert.match(error.message, /positive integer/),
      );
      for (const args of [[], [-1], [1.5], [0, 1]]) {
        await assert.rejects(
          LumineApplication.handleWindowAction(event, "setSheetOffset", ...args),
          /non-negative integer/,
        );
      }
      await LumineApplication.handleWindowAction(event, "not-allowlisted").then(
        () => assert.fail("unknown window action was accepted"),
        (error) => assert.match(error.message, /Unsupported window action/),
      );
    });

    it("shows an open dialog owned by the originating window", async function () {
      const defaultPath = scenario.convertRootPath("a");
      const options = {
        title: "Open FEM Source",
        defaultPath,
        properties: ["openFile"],
      };
      const result = {
        canceled: false,
        filePaths: [path.join(defaultPath, "model.cdb")],
      };
      const showOpenDialog = sinon.stub(electron.dialog, "showOpenDialog").resolves(result);
      const event = { sender: w1.browserWindow.webContents };

      assert.deepEqual(
        await LumineApplication.handleWindowAction(event, "showOpenDialog", options),
        result,
      );
      assert.equal(showOpenDialog.calledOnceWithExactly(w1.browserWindow, options), true);

      for (const invalidOptions of [undefined, null, [], "open"]) {
        await assert.rejects(
          LumineApplication.handleWindowAction(event, "showOpenDialog", invalidOptions),
          /Open dialog options must be an object/,
        );
      }
      assert.equal(showOpenDialog.calledOnce, true);
    });

    it("allows save prompts before the unload commit and refuses new dialogs afterwards", async function () {
      const showOpenDialog = sinon
        .stub(electron.dialog, "showOpenDialog")
        .resolves({ canceled: true, filePaths: [] });
      const showMessageBox = sinon
        .stub(electron.dialog, "showMessageBox")
        .resolves({ response: 1 });
      w1.showSaveDialog = sinon.stub().resolves({ canceled: true });
      w1.closing = true;
      w1.unloadRequest = { committed: false };
      const event = { sender: w1.browserWindow.webContents };
      const requests = [
        ["pickFolder"],
        ["showOpenDialog", {}],
        ["showSaveDialog", {}],
        ["confirm", { buttons: ["Save", "Cancel"] }],
      ];
      for (const request of requests) await LumineApplication.handleWindowAction(event, ...request);
      assert.strictEqual(showOpenDialog.callCount, 2);
      assert.equal(w1.showSaveDialog.calledOnce, true);
      assert.equal(showMessageBox.calledOnce, true);

      w1.unloadRequest.committed = true;
      for (const request of requests) {
        try {
          await LumineApplication.handleWindowAction(event, ...request);
          assert.fail("a committed unload must refuse another dialog");
        } catch (error) {
          assert.strictEqual(error.code, "ABORT_ERR");
        }
      }
      assert.strictEqual(showOpenDialog.callCount, 2);
      assert.equal(w1.showSaveDialog.calledOnce, true);
      assert.equal(showMessageBox.calledOnce, true);
    });

    it("ignores queued native reveal actions once the window starts closing", async function () {
      w1.closing = true;
      const event = { sender: w1.browserWindow.webContents };
      for (const action of [
        "focus",
        "show",
        "minimize",
        "maximize",
        "unmaximize",
        "setFullScreen",
        "openDevTools",
        "toggleDevTools",
      ]) {
        w1[action] = () => assert.fail(`closing window executed ${action}`);
        assert.equal(await LumineApplication.handleWindowAction(event, action, true), undefined);
      }
    });

    it("strictly validates and routes macOS application-menu updates", async function () {
      const originalApplicationMenu = app.applicationMenu;
      const applicationMenu = { update: sinon.spy() };
      app.applicationMenu = applicationMenu;

      try {
        const event = { sender: w1.browserWindow.webContents };
        const template = [
          {
            label: "File",
            submenu: [
              { label: "Save", command: "core:save", enabled: true, keystrokes: ["cmd-s"] },
            ],
          },
        ];

        assert.equal(
          await LumineApplication.handleWindowAction(event, "updateApplicationMenu", template),
          undefined,
        );
        assert.equal(applicationMenu.update.calledWithExactly(w1.browserWindow, template), true);

        app.applicationMenu = null;
        assert.equal(
          await LumineApplication.handleWindowAction(event, "updateApplicationMenu", template),
          undefined,
        );
        app.applicationMenu = applicationMenu;

        for (const args of [
          [],
          [null],
          [{}],
          [template, null],
          [template, []],
          [template, {}, true],
        ]) {
          await assert.rejects(
            LumineApplication.handleWindowAction(event, "updateApplicationMenu", ...args),
            TypeError,
          );
        }
      } finally {
        app.applicationMenu = originalApplicationMenu;
      }
    });

    it("broadcasts structured data only to other live registered windows", function () {
      const payload = { sourceWindowId: w1.id, targetWindowId: w2.id, item: "tab" };
      LumineApplication.handleWindowBroadcast(
        { sender: w1.browserWindow.webContents },
        "tabs:item-dropped",
        payload,
      );

      assert.equal(
        w0.sendToRenderer.calledWithExactly("window-event", "tabs:item-dropped", payload),
        true,
      );
      assert.equal(w1.sendToRenderer.called, false);
      assert.equal(
        w2.sendToRenderer.calledWithExactly("window-event", "tabs:item-dropped", payload),
        true,
      );
      assert.throws(
        () =>
          LumineApplication.handleWindowBroadcast(
            { sender: w1.browserWindow.webContents },
            "",
            payload,
          ),
        /eventName must be a non-empty string/,
      );
    });

    it("launches applications only for a registered sender and preserves the shell IPC result shape", async function () {
      const event = { sender: w1.browserWindow.webContents };
      const executablePath = path.resolve("applications", "GUI application.exe");
      const args = ["a file & more.gra", "%PATH%"];
      const options = { cwd: path.resolve("project with spaces") };
      const launch = sinon.stub(applicationLauncher, "openApplication").resolves(123);

      assert.deepEqual(
        await LumineApplication.handleAppAction(
          event,
          "openApplication",
          executablePath,
          args,
          options,
        ),
        { outcome: "success", result: 123 },
      );
      assert.equal(launch.calledWithExactly(executablePath, args, options), true);

      const error = Object.assign(new Error("Executable is missing"), { code: "ENOENT" });
      launch.rejects(error);
      assert.deepEqual(
        await LumineApplication.handleAppAction(event, "openApplication", executablePath),
        { outcome: "failure", error: { message: error.message, code: "ENOENT" } },
      );

      launch.resetHistory();
      await assert.rejects(
        LumineApplication.handleAppAction({ sender: {} }, "openApplication", executablePath),
      );
      assert.equal(launch.called, false);
    });

    it("returns shell IPC result envelopes for successful and failed operations", async function () {
      const event = { sender: w1.browserWindow.webContents };
      const filePath = scenario.convertEditorPath("a/1.md");
      const openPath = sinon.stub(electron.shell, "openPath").resolves("");
      const openError = Object.assign(new Error("could not open"), { code: "OPEN_FAILED" });
      const openExternal = sinon.stub(electron.shell, "openExternal").rejects(openError);

      assert.deepEqual(await LumineApplication.handleAppAction(event, "openPath", filePath), {
        outcome: "success",
        result: undefined,
      });
      assert.deepEqual(
        await LumineApplication.handleAppAction(event, "openExternal", "https://example.test"),
        {
          outcome: "failure",
          error: { message: "could not open", code: "OPEN_FAILED" },
        },
      );
      assert.equal(openPath.calledWithExactly(filePath), true);
      assert.equal(openExternal.calledWithExactly("https://example.test/"), true);
    });

    it("allows only canonical HTTP, HTTPS, and mailto external URLs", async function () {
      const event = { sender: w1.browserWindow.webContents };
      const openExternal = sinon.stub(electron.shell, "openExternal").resolves();

      for (const [input, expected] of [
        ["http://example.test", "http://example.test/"],
        ["HTTPS://example.test/path", "https://example.test/path"],
        ["mailto:issues@example.com", "mailto:issues@example.com"],
      ]) {
        assert.deepEqual(await LumineApplication.handleAppAction(event, "openExternal", input), {
          outcome: "success",
          result: undefined,
        });
        assert.equal(openExternal.calledWithExactly(expected), true);
        openExternal.resetHistory();
      }

      for (const [input, code] of [
        ["not a URL", "ERR_INVALID_EXTERNAL_URL"],
        ["", "ERR_INVALID_EXTERNAL_URL"],
        ["error: Please specify a URL", "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL"],
        ["javascript:alert(1)", "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL"],
        ["data:text/plain,hello", "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL"],
        ["file:///tmp/report.txt", "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL"],
        ["lumine://config", "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL"],
      ]) {
        const result = await LumineApplication.handleAppAction(event, "openExternal", input);
        assert.strictEqual(result.outcome, "failure");
        assert.strictEqual(result.error.code, code);
        if (input) assert.strictEqual(result.error.message.includes(input), false);
        assert.equal(openExternal.called, false);
      }
    });

    it("rejects unknown application and safe-storage operations", async function () {
      const event = { sender: w1.browserWindow.webContents };
      await LumineApplication.handleAppAction(event, "not-allowlisted").then(
        () => assert.fail("unknown application action was accepted"),
        (error) => assert.match(error.message, /Unsupported application action/),
      );
      await LumineApplication.handleSafeStorageAction(event, "not-allowlisted").then(
        () => assert.fail("unknown safe-storage action was accepted"),
        (error) => assert.match(error.message, /Unsupported safe-storage action/),
      );
    });

    it("reports an automatic settings write failure without leaving an unhandled rejection", async function () {
      const error = new Error("Cannot save settings");
      const update = sinon.stub(app.configFile, "update").rejects(error);
      const report = sinon.stub(console, "error");
      const settings = { "*": { example: true } };

      await app.config.saveCallback(settings);

      assert.equal(update.calledOnceWithExactly(settings), true);
      assert.equal(report.calledOnceWithExactly("Failed to save user settings", error), true);
    });

    // This is the IPC message used to handle:
    // * application:reopen-project
    // * choosing "open in new window" when adding a folder that has previously saved state
    // * drag and drop
    // * deprecated call links in deprecation-cop
    // * other direct callers of `lumine.application.openWindow()`
    it('"open" opens a fixed path by the standard opening rules', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w1);

      electron.ipcMain.emit(
        "open",
        {},
        {
          pathsToOpen: [scenario.convertEditorPath("a/1.md")],
          windowStateId: crypto.randomUUID(),
          windowGeometryId: w1.windowGeometryId,
        },
      );
      await app.openPaths.lastCall.returnValue;
      assert.equal(Object.hasOwn(app.openPaths.lastCall.args[0], "windowStateId"), false);
      assert.equal(Object.hasOwn(app.openPaths.lastCall.args[0], "windowGeometryId"), false);
      await scenario.assert("[a 1.md] [_ _] [b _]");

      electron.ipcMain.emit("open", {}, { pathsToOpen: [scenario.convertRootPath("c")] });
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a 1.md] [c _] [b _]");

      electron.ipcMain.emit(
        "open",
        {},
        { pathsToOpen: [scenario.convertRootPath("d")], here: true },
      );
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a 1.md] [c,d _] [b _]");
    });

    for (const pathOptions of [{ pathsToOpen: [] }, {}]) {
      const label = Object.hasOwn(pathOptions, "pathsToOpen") ? "empty paths" : "omitted paths";
      it(`"open" gives a new rootless window canonical boot settings with ${label}`, async function () {
        const suppliedWindowStateId = crypto.randomUUID();
        app.devResourcePath = path.resolve(__dirname, "../..");
        electron.ipcMain.emit(
          "open",
          {},
          {
            ...pathOptions,
            newWindow: true,
            devMode: true,
            windowStateId: suppliedWindowStateId,
            windowGeometryId: w1.windowGeometryId,
          },
        );

        const opened = await app.openPaths.lastCall.returnValue;
        assert.equal(app.openPaths.calledOnce, true);
        assert.deepEqual(app.openPaths.lastCall.args[0].pathsToOpen, [null]);
        assert.equal(app.openPaths.lastCall.args[0].newWindow, true);
        assert.strictEqual(opened, scenario.getWindow(3));
        assert.equal(opened.devMode, true);
        assert.strictEqual(opened.loadSettings.resourcePath, app.devResourcePath);
        assert.strictEqual(
          opened.loadSettings.windowInitializationScript,
          require.resolve("../../src/initialize-application-window"),
        );
        assert.notStrictEqual(opened.windowStateId, suppliedWindowStateId);
        assert.notStrictEqual(opened.windowGeometryId, w1.windowGeometryId);
        await scenario.assert("[a _] [_ _] [b _] [_ _]");
      });
    }

    it('"open" derives development mode for a rootless window from the environment', async function () {
      process.env.LUMINE_DEV_MODE = "1";
      electron.ipcMain.emit("open", {}, { pathsToOpen: [], newWindow: true });

      const opened = await app.openPaths.lastCall.returnValue;
      assert.strictEqual(opened, scenario.getWindow(3));
      assert.equal(opened.devMode, true);
      assert.strictEqual(typeof opened.loadSettings.resourcePath, "string");
      assert.strictEqual(typeof opened.loadSettings.windowInitializationScript, "string");
      await scenario.assert("[a _] [_ _] [b _] [_ _]");
    });

    it('"open" honors LUMINE_DEV_MODE for internal window requests', async function () {
      process.env.LUMINE_DEV_MODE = "1";

      electron.ipcMain.emit(
        "open",
        {},
        { pathsToOpen: [scenario.convertRootPath("c")], newWindow: true },
      );
      await app.openPaths.lastCall.returnValue;
      assert.equal(scenario.getWindow(3).devMode, true);

      electron.ipcMain.emit(
        "open",
        {},
        {
          pathsToOpen: [scenario.convertRootPath("d")],
          newWindow: true,
          devMode: false,
        },
      );
      await app.openPaths.lastCall.returnValue;
      assert.equal(scenario.getWindow(4).devMode, true);
    });

    it('"open" carries an explicit viewer to an independent window without claiming an empty one', async function () {
      electron.ipcMain.emit(
        "open",
        {},
        {
          pathsToOpen: [
            scenario.convertRootPath("a"),
            scenario.convertRootPath("b"),
            scenario.convertEditorPath("a/1.md"),
          ],
          opener: "text-editor",
          openerPath: scenario.convertEditorPath("a/1.md"),
          initialLine: 12,
          initialColumn: 3,
          uriFragment: "#nameddest=GROUP",
          newWindow: true,
          reuseEmptyWindow: false,
        },
      );
      const destination = await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [_ _] [b _] [a,b 1.md]");
      const [firstRoot, secondRoot, file] = destination.loadSettings.locationsToOpen;
      assert.equal(Object.hasOwn(firstRoot, "opener"), false);
      assert.equal(Object.hasOwn(secondRoot, "opener"), false);
      assert.strictEqual(file.opener, "text-editor");
      assert.strictEqual(file.initialLine, 12);
      assert.strictEqual(file.initialColumn, 3);
      assert.strictEqual(file.uriFragment, "#nameddest=GROUP");
      assert.strictEqual(firstRoot.initialLine, null);
      assert.strictEqual(secondRoot.initialColumn, null);
      assert.strictEqual(destination, scenario.getWindow(3));
    });

    it('"open" without any option open the prompt for selecting a path', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w1);

      electron.ipcMain.emit("open", {});
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-any" opens a file in the sending window', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w2);

      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertEditorPath("a/1.md"));
      await conditionPromise(() => app.openPaths.called);
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [_ _] [b 1.md]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-any" opens a directory by the standard opening rules', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w1);

      // Open unrecognized directory in empty window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("c"));
      await conditionPromise(() => app.openPaths.callCount > 0);
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [c _] [b _]");

      assert.strictEqual(app.promptForPath.callCount, 1);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");

      // Open unrecognized directory in new window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("d"));
      await conditionPromise(() => app.openPaths.callCount > 1);
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [c _] [b _] [d _]");

      assert.strictEqual(app.promptForPath.callCount, 2);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");

      // Open recognized directory in existing window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("a"));
      await conditionPromise(() => app.openPaths.callCount > 2);
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [c _] [b _] [d _]");

      assert.strictEqual(app.promptForPath.callCount, 3);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-file" opens a file chooser and opens the chosen file in the sending window', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w0);

      electron.ipcMain.emit("open-chosen-file", {}, scenario.convertEditorPath("b/2.md"));
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a 2.md] [_ _] [b _]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "file");
    });

    it('"open-chosen-folder" opens a directory chooser and opens the chosen directory', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w0);

      electron.ipcMain.emit("open-chosen-folder", {}, scenario.convertRootPath("c"));
      await app.openPaths.lastCall.returnValue;
      await scenario.assert("[a _] [c _] [b _]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "folder");
    });
  });

  describe("window state serialization", function () {
    it("occurs immediately when adding a window", async function () {
      const [firstWindow] = await scenario.launch(parseCommandLine(["a"]));

      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      const secondWindow = await scenario.open(parseCommandLine(["c", "b"]));
      await promise;

      assert.equal(
        scenario.getApplication(0).storageFolder.store.calledWith("application.json", {
          version: "1",
          lastWindowGeometryId: secondWindow.windowGeometryId,
          windows: [
            {
              projectRoots: [scenario.convertRootPath("a")],
              windowStateId: firstWindow.windowStateId,
              windowGeometryId: firstWindow.windowGeometryId,
            },
            {
              projectRoots: [scenario.convertRootPath("b"), scenario.convertRootPath("c")],
              windowStateId: secondWindow.windowStateId,
              windowGeometryId: secondWindow.windowGeometryId,
            },
          ],
        }),
        true,
      );
    });

    it("occurs immediately when removing a window", async function () {
      const [remainingWindow] = await scenario.launch(parseCommandLine(["a"]));
      const w = await scenario.open(parseCommandLine(["b"]));

      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      scenario.getApplication(0).removeWindow(w);
      await promise;

      assert.equal(
        scenario.getApplication(0).storageFolder.store.calledWith("application.json", {
          version: "1",
          lastWindowGeometryId: remainingWindow.windowGeometryId,
          windows: [
            {
              projectRoots: [scenario.convertRootPath("a")],
              windowStateId: remainingWindow.windowStateId,
              windowGeometryId: remainingWindow.windowGeometryId,
            },
          ],
        }),
        true,
      );
    });

    it("restores the persistent identities of previous windows", async function () {
      const firstId = crypto.randomUUID();
      const secondId = crypto.randomUUID();
      const app = scenario.addApplication({
        applicationJson: {
          version: "1",
          windows: [
            { projectRoots: [scenario.convertRootPath("a")], windowStateId: firstId },
            { projectRoots: [scenario.convertRootPath("a")], windowStateId: secondId },
          ],
        },
      });
      app.config.set("core.restorePreviousState", "always");

      const windows = await scenario.launch({ app });

      assert.deepEqual(
        windows.map((window) => window.windowStateId),
        [firstId, secondId],
      );
      assert.deepEqual(
        windows.map((window) => window.windowGeometryId),
        [firstId, secondId],
      );
    });

    it("serializes only the replacement while a state identity is transferred", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      sourceWindow.windowStateTransferPending = true;

      const replacementWindow = await scenario.open({
        foldersToOpen: [scenario.convertRootPath("b")],
        newWindow: true,
        windowStateId: sourceWindow.windowStateId,
      });

      const saved = scenario.getApplication(0).storageFolder.store.lastCall.args[1];
      assert.strictEqual(saved.lastWindowGeometryId, replacementWindow.windowGeometryId);
      assert.deepEqual(saved.windows, [
        {
          projectRoots: [scenario.convertRootPath("b")],
          windowStateId: replacementWindow.windowStateId,
          windowGeometryId: replacementWindow.windowGeometryId,
        },
      ]);
    });

    it("occurs when the window is blurred", async function () {
      const [w] = await scenario.launch(parseCommandLine(["a"]));
      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      w.browserWindow.emit("blur");
      await promise;
    });
  });

  describe("window geometry without restoring the previous session", function () {
    let app, savedState, previousStateId, previousGeometryId;

    beforeEach(function () {
      previousStateId = crypto.randomUUID();
      previousGeometryId = crypto.randomUUID();
      savedState = {
        version: "1",
        windows: [
          {
            projectRoots: [scenario.convertRootPath("b")],
            windowStateId: previousStateId,
            windowGeometryId: previousGeometryId,
          },
        ],
      };
      app = scenario.addApplication({ applicationJson: savedState });
      app.config.set("core.restorePreviousState", "no");
    });

    for (const { description, args, restore, layout } of [
      {
        description: "a blank launch with session restoration disabled",
        args: [],
        restore: "no",
        layout: "[_ _]",
      },
      {
        description: "an explicit file with session restoration disabled",
        args: ["a/1.md"],
        restore: "no",
        layout: "[_ 1.md]",
      },
      {
        description: "an explicit project with session restoration disabled",
        args: ["a"],
        restore: "no",
        layout: "[a _]",
      },
      {
        description: "an initial --new-window launch",
        args: ["--new-window"],
        restore: "always",
        layout: "[_ _]",
      },
      {
        description: "explicit paths that suppress normal session restoration",
        args: ["a"],
        restore: "yes",
        layout: "[a _]",
      },
    ]) {
      it(`keeps the last window's geometry and a fresh session for ${description}`, async function () {
        app.config.set("core.restorePreviousState", restore);

        const [opened] = await scenario.launch({ app, ...parseCommandLine(args) });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        await scenario.assert(layout);
      });
    }

    it("uses the most recently focused saved window and supports the old state format", async function () {
      const latestStateId = crypto.randomUUID();
      savedState.windows.push({
        projectRoots: [scenario.convertRootPath("c")],
        windowStateId: latestStateId,
      });

      const [opened] = await scenario.launch({ app });

      assert.strictEqual(opened.windowGeometryId, latestStateId);
      assert.notStrictEqual(opened.windowStateId, latestStateId);
      await scenario.assert("[_ _]");
    });

    for (const restorePreviousState of ["no", "always"]) {
      it(`restores geometry from an empty application state with session restoration ${restorePreviousState}`, async function () {
        savedState.windows = [];
        savedState.lastWindowGeometryId = previousGeometryId;
        app.config.set("core.restorePreviousState", restorePreviousState);

        const [opened] = await scenario.launch({ app });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        assert.notStrictEqual(opened.windowStateId, previousGeometryId);
        await scenario.assert("[_ _]");
      });
    }

    it("preserves the last closed window's geometry across an empty application state and process restart", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const last = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      app.removeWindow(first);
      first.close();
      app.removeWindow(last);
      last.close();
      await app.saveCurrentWindowOptions(true);
      const serialized = app.storageFolder.store.lastCall.args[1];
      assert.deepEqual(serialized, {
        version: "1",
        lastWindowGeometryId: last.windowGeometryId,
        windows: [],
      });
      const nextApplication = scenario.addApplication({ applicationJson: serialized });
      nextApplication.config.set("core.restorePreviousState", "always");

      const [reopened] = await scenario.launch({ app: nextApplication });

      assert.strictEqual(reopened.windowGeometryId, last.windowGeometryId);
      assert.notStrictEqual(reopened.windowStateId, last.windowStateId);
      assert.notStrictEqual(reopened.windowGeometryId, previousGeometryId);
      assert.equal(reopened.hasProjectPaths(), false);
      assert.strictEqual(reopened._editorPaths.size, 0);
      assert.deepEqual(nextApplication.getAllWindows(), [reopened]);
    });

    it("saves the most recently focused live window's geometry instead of the previous launch's identity", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const second = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      second.browserWindow.emit("focus");
      await app.saveCurrentWindowOptions();
      let serialized = app.storageFolder.store.lastCall.args[1];
      assert.strictEqual(serialized.lastWindowGeometryId, second.windowGeometryId);
      assert.notStrictEqual(serialized.lastWindowGeometryId, previousGeometryId);

      first.browserWindow.emit("focus");
      await app.saveCurrentWindowOptions();
      serialized = app.storageFolder.store.lastCall.args[1];

      assert.strictEqual(serialized.lastWindowGeometryId, first.windowGeometryId);
      assert.strictEqual(serialized.windows.at(-1).windowGeometryId, first.windowGeometryId);
    });

    it("keeps the borrowed geometry identity across later fresh launches", async function () {
      const [first] = await scenario.launch({ app });
      await app.saveCurrentWindowOptions();
      const serialized = app.storageFolder.store.lastCall.args[1];
      assert.strictEqual(serialized.lastWindowGeometryId, previousGeometryId);
      assert.deepEqual(serialized.windows, [
        {
          projectRoots: [],
          windowStateId: first.windowStateId,
          windowGeometryId: previousGeometryId,
        },
      ]);
      const nextApplication = scenario.addApplication({ applicationJson: serialized });
      nextApplication.config.set("core.restorePreviousState", "no");

      const [second] = await scenario.launch({ app: nextApplication });

      assert.strictEqual(second.windowGeometryId, previousGeometryId);
      assert.notStrictEqual(second.windowStateId, first.windowStateId);
      assert.equal(second.hasProjectPaths(), false);
    });

    it("restores a saved session's separate geometry identity", async function () {
      app.config.set("core.restorePreviousState", "always");

      const [opened] = await scenario.launch({ app });

      assert.strictEqual(opened.windowStateId, previousStateId);
      assert.strictEqual(opened.windowGeometryId, previousGeometryId);
      await scenario.assert("[b _]");
    });

    it("gives an additional live window its own geometry identity and cascaded bounds", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      first._dimensions = { x: 120, y: 80, width: 900, height: 700 };

      const second = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });

      assert.strictEqual(second.windowGeometryId, second.windowStateId);
      assert.notStrictEqual(second.windowGeometryId, first.windowGeometryId);
      const offset = app.getWindowOffsetForCurrentPlatform();
      assert.deepEqual(second.loadSettings.windowDimensions, {
        x: 120 + offset,
        y: 80 + offset,
        width: 900,
        height: 700,
      });
      await scenario.assert("[a _] [c _]");
    });

    for (const urlMain of [undefined, "some/url-main"]) {
      it(`keeps the last window's geometry for a fresh URI ${urlMain ? "urlMain" : "handler"} window`, async function () {
        app.packages = {
          getAvailablePackageMetadata: () => [{ name: "geometry-package", urlMain }],
          resolvePackagePath: () => path.resolve("packages/geometry-package"),
        };

        const [[opened]] = await scenario.launch({
          app,
          urlsToOpen: ["lumine://geometry-package/open"],
        });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        await scenario.assert("[_ _]");
      });
    }

    it("uses the last closed window's geometry when reopening within the same process", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const last = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      app.removeWindow(first);
      first.close();
      app.removeWindow(last);
      last.close();

      const reopened = await scenario.open({ app });

      assert.strictEqual(reopened.windowGeometryId, last.windowGeometryId);
      assert.notStrictEqual(reopened.windowStateId, last.windowStateId);
      assert.notStrictEqual(reopened.windowGeometryId, previousGeometryId);
    });
  });

  describe("restarting the focused window in developer mode", function () {
    it("keeps the same native window and persistent identity when entering development mode", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(true);
      sinon.spy(sourceWindow, "close");
      sinon.spy(app, "openPaths");
      const browserWindow = sourceWindow.browserWindow;
      const windowStateId = sourceWindow.windowStateId;

      const openedWindow = await app.restartWindowInDeveloperMode();

      assert.equal(sourceWindow.prepareToUnload.calledOnceWithExactly({ reason: "replace" }), true);
      assert.strictEqual(openedWindow, sourceWindow);
      assert.strictEqual(openedWindow.browserWindow, browserWindow);
      assert.strictEqual(openedWindow.windowStateId, windowStateId);
      assert.equal(sourceWindow.close.called, false);
      assert.equal(app.openPaths.called, false);
      assert.equal(openedWindow.devMode, true);
      assert.equal(openedWindow.safeMode, false);
      assert.deepEqual(openedWindow.projectRoots, [scenario.convertRootPath("a")]);
      assert.deepEqual(app.getAllWindows(), [openedWindow]);
    });

    it("keeps the native window without project roots", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine([]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(true);

      const openedWindow = await app.restartWindowInDeveloperMode();

      assert.equal(openedWindow.devMode, true);
      assert.deepEqual(openedWindow.projectRoots || [], []);
      assert.deepEqual(app.getAllWindows(), [openedWindow]);
    });

    it("waits for the replacement renderer without creating another native window", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(true);
      sinon.spy(sourceWindow, "close");

      let resolveLoaded;
      sourceWindow.reload = sinon.stub().returns(
        new Promise((resolve) => {
          resolveLoaded = resolve;
        }),
      );
      sinon.spy(app, "openPaths");

      const restartPromise = app.restartWindowInDeveloperMode();
      await new Promise(process.nextTick);
      assert.equal(sourceWindow.close.called, false);

      resolveLoaded();
      assert.strictEqual(await restartPromise, sourceWindow);
      assert.equal(sourceWindow.close.called, false);
      assert.equal(app.openPaths.called, false);
      assert.equal(sourceWindow.reload.calledOnce, true);
      assert.equal(sourceWindow.reload.firstCall.args[0].skipPrepareToUnload, true);
      assert.equal(sourceWindow.reload.firstCall.args[0].loadSettings.devMode, true);
    });

    it("keeps the source window open when unloading is cancelled", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(false);
      sinon.spy(sourceWindow, "close");
      sinon.spy(app, "openPaths");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(sourceWindow.close.called, false);
      assert.equal(app.openPaths.called, false);
      assert.equal(sourceWindow.unloading, false);
    });

    it("keeps the source usable when preparing to unload fails", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().rejects(new Error("prepare failed"));
      sinon.spy(app, "openPaths");
      sinon.stub(console, "error");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(app.openPaths.called, false);
      assert.equal(sourceWindow.unloading, false);
      assert.equal(
        console.error.calledWithMatch(
          "Failed to prepare the window for development mode",
          sinon.match.instanceOf(Error),
        ),
        true,
      );
    });

    it("reloads an existing development window instead of replacing it", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["--dev", "a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.reload = sinon.stub().resolves("reloaded");
      sinon.spy(app, "openPaths");

      assert.strictEqual(await app.restartWindowInDeveloperMode(), "reloaded");
      assert.equal(sourceWindow.reload.calledOnceWithExactly(), true);
      assert.equal(app.openPaths.called, false);
    });

    it("restores the previous renderer configuration if changing mode fails", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(true);
      const previousSettings = { ...sourceWindow.loadSettings };
      sourceWindow.reload = sinon.stub();
      sourceWindow.reload.onFirstCall().rejects(new Error("opening failed"));
      sourceWindow.reload.onSecondCall().resolves();
      sinon.stub(console, "error");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(sourceWindow.reload.calledTwice, true);
      assert.deepEqual(sourceWindow.reload.secondCall.args[0], {
        skipPrepareToUnload: true,
        loadSettings: previousSettings,
      });
      assert.equal(sourceWindow.unloading, false);
      assert.equal(
        console.error.calledWithMatch(
          "Failed to restart the window in developer mode",
          sinon.match.instanceOf(Error),
        ),
        true,
      );
    });

    it("exposes the operation as an application command", async function () {
      const app = scenario.addApplication();
      sinon.stub(app, "restartWindowInDeveloperMode").resolves();

      app.emit("application:restart-window-in-developer-mode");
      await new Promise(process.nextTick);

      assert.equal(app.restartWindowInDeveloperMode.calledOnce, true);
    });

    it("does not replace a window if a close supersedes its unload preparation", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().callsFake(async () => {
        sourceWindow.closing = true;
        return true;
      });
      sinon.spy(app, "openPaths");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(app.openPaths.called, false);
      assert.equal(sourceWindow.reload.called, false);
      assert.equal(sourceWindow.windowStateTransferPending, false);
    });

    it("lets a close supersede the new renderer without creating an orphan window", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused.returns(true);
      sourceWindow.prepareToUnload = sinon.stub().resolves(true);
      let finishLoading;
      sourceWindow.reload = sinon
        .stub()
        .returns(new Promise((resolve) => (finishLoading = resolve)));
      sinon.spy(app, "openPaths");

      const replacing = app.restartWindowInDeveloperMode();
      await new Promise(process.nextTick);
      sourceWindow.closing = true;
      finishLoading();
      assert.equal(await replacing, undefined);
      assert.equal(sourceWindow.reload.calledOnce, true);
      assert.equal(app.openPaths.called, false);
    });
  });

  describe("reloading all windows", function () {
    let app, getAllWindows;

    beforeEach(function () {
      app = scenario.addApplication();
      getAllWindows = null;
    });

    afterEach(function () {
      if (getAllWindows) getAllWindows.restore();
    });

    it("starts every reload without waiting for another window and waits for them all", async function () {
      let resolveFirst, resolveSecond;
      const first = {
        browserWindow: { isDestroyed: () => false },
        reload: sinon.stub().returns(new Promise((resolve) => (resolveFirst = resolve))),
      };
      const second = {
        browserWindow: { isDestroyed: () => false },
        reload: sinon.stub().returns(new Promise((resolve) => (resolveSecond = resolve))),
      };
      getAllWindows = sinon.stub(app, "getAllWindows").returns([first, second]);

      let completed = false;
      const reloading = app.reloadAllWindows().then(() => {
        completed = true;
      });

      assert.equal(first.reload.calledOnceWithExactly(), true);
      assert.equal(second.reload.calledOnceWithExactly(), true);
      resolveSecond();
      await new Promise(process.nextTick);
      assert.equal(completed, false);

      resolveFirst();
      await reloading;
      assert.equal(completed, true);
    });

    it("skips windows that have already been destroyed", async function () {
      const closedWindow = {
        browserWindow: { isDestroyed: () => true },
        reload: sinon.stub().resolves(),
      };
      const liveWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: sinon.stub().resolves(),
      };
      getAllWindows = sinon.stub(app, "getAllWindows").returns([closedWindow, liveWindow]);

      await app.reloadAllWindows();

      assert.equal(closedWindow.reload.called, false);
      assert.equal(liveWindow.reload.calledOnceWithExactly(), true);
    });

    it("reports failed reloads while letting the remaining windows reload", async function () {
      const failure = new Error("reload failed");
      const failedWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: sinon.stub().rejects(failure),
      };
      const liveWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: sinon.stub().resolves(),
      };
      getAllWindows = sinon.stub(app, "getAllWindows").returns([failedWindow, liveWindow]);
      sinon.stub(console, "error");

      await app.reloadAllWindows();

      assert.equal(liveWindow.reload.calledOnceWithExactly(), true);
      assert.equal(console.error.calledWithExactly("Failed to reload window", failure), true);
    });

    it("does nothing when there are no windows", async function () {
      getAllWindows = sinon.stub(app, "getAllWindows").returns([]);

      await app.reloadAllWindows();
    });

    it("exposes the operation as an application command", async function () {
      sinon.stub(app, "reloadAllWindows").resolves();

      app.emit("application:reload-all-windows");
      await new Promise(process.nextTick);

      assert.equal(app.reloadAllWindows.calledOnceWithExactly(), true);
    });
  });

  describe("when closing the last window", function () {
    if (process.platform === "linux" || process.platform === "win32") {
      it("quits the application", async function () {
        const [w] = await scenario.launch(parseCommandLine(["a"]));
        scenario.getApplication(0).removeWindow(w);
        assert.equal(electron.app.quit.called, true);
      });
    } else if (process.platform === "darwin") {
      it("leaves the application open", async function () {
        const [w] = await scenario.launch(parseCommandLine(["a"]));
        scenario.getApplication(0).removeWindow(w);
        assert.equal(electron.app.quit.called, false);
      });
    }
  });

  describe("quitting", function () {
    it("leaves shared services live until process exit has committed", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.prepareToUnload = sinon.stub().resolves(true);
      const closeMaintenance = sinon.spy(app.sessionStateMaintenance, "close");
      const closeWatchService = sinon.spy(app.fileWatchService, "close");
      electron.app.quit.resetHistory();

      electron.app.emit("before-quit", { preventDefault() {} });
      await app.lastBeforeQuitPromise;

      assert.equal(electron.app.quit.calledOnce, true);
      assert.equal(closeMaintenance.called, false);
      assert.equal(closeWatchService.called, false);

      electron.app.emit("will-quit");
      assert.equal(closeMaintenance.calledOnce, true);
      assert.equal(closeWatchService.calledOnceWithExactly({ force: true }), true);
    });

    it("keeps a newly opened window and its shared services alive while older windows finish quitting", async function () {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      let finishUnloading;
      closing.prepareToUnload = sinon.stub().callsFake(() => {
        closing.closing = true;
        return new Promise((resolve) => (finishUnloading = resolve));
      });
      const closeWatchService = sinon.spy(app.fileWatchService, "close");
      electron.app.quit.resetHistory();
      electron.app.emit("before-quit", { preventDefault() {} });

      const opened = await scenario.open(parseCommandLine(["b/2.md"]));
      finishUnloading(true);
      await app.lastBeforeQuitPromise;

      assert.equal(closing.prepareToUnload.calledOnceWithExactly({ reason: "close" }), true);
      assert.deepEqual(app.getAllWindows(), [opened]);
      assert.equal(electron.app.quit.called, false);
      assert.equal(app.quitting, false);
      assert.equal(closeWatchService.called, false);
    });

    it("waits until all windows have saved their state before quitting", async function () {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      const w1 = await scenario.open(parseCommandLine(["b"]));
      assert.notStrictEqual(w0, w1);

      sinon.spy(w0, "close");
      let resolveUnload0;
      w0.prepareToUnload = () =>
        new Promise((resolve) => {
          resolveUnload0 = resolve;
        });

      sinon.spy(w1, "close");
      let resolveUnload1;
      w1.prepareToUnload = () =>
        new Promise((resolve) => {
          resolveUnload1 = resolve;
        });

      const evt = { preventDefault: sinon.spy() };
      electron.app.emit("before-quit", evt);
      await new Promise(process.nextTick);
      assert.equal(evt.preventDefault.called, true);
      assert.equal(electron.app.quit.called, false);

      resolveUnload1(true);
      await new Promise(process.nextTick);
      assert.equal(electron.app.quit.called, false);

      resolveUnload0(true);
      await scenario.getApplication(0).lastBeforeQuitPromise;
      assert.equal(electron.app.quit.called, true);

      assert.equal(w0.close.called, true);
      assert.equal(w1.close.called, true);
    });

    it("prevents a quit if a user cancels when prompted to save", async function () {
      const [w] = await scenario.launch(parseCommandLine(["a"]));
      let resolveUnload;
      w.prepareToUnload = () =>
        new Promise((resolve) => {
          resolveUnload = resolve;
        });

      const evt = { preventDefault: sinon.spy() };
      electron.app.emit("before-quit", evt);
      await new Promise(process.nextTick);
      assert.equal(evt.preventDefault.called, true);

      resolveUnload(false);
      await scenario.getApplication(0).lastBeforeQuitPromise;

      assert.equal(electron.app.quit.called, false);
    });

    it("closes successfully unloaded windows", async function () {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      const w1 = await scenario.open(parseCommandLine(["b"]));

      sinon.spy(w0, "close");
      let resolveUnload0;
      w0.prepareToUnload = () =>
        new Promise((resolve) => {
          resolveUnload0 = resolve;
        });

      sinon.spy(w1, "close");
      let resolveUnload1;
      w1.prepareToUnload = () =>
        new Promise((resolve) => {
          resolveUnload1 = resolve;
        });

      const evt = { preventDefault() {} };
      electron.app.emit("before-quit", evt);

      resolveUnload0(false);
      resolveUnload1(true);

      await scenario.getApplication(0).lastBeforeQuitPromise;

      assert.equal(electron.app.quit.called, false);
      assert.equal(w0.close.called, false);
      assert.equal(w1.close.called, true);
    });
  });

  describe("clipboard requests", function () {
    // The renderer half of this lives in `src/clipboard-bridge.js`; Electron
    // deprecated its direct access to the clipboard, so every operation
    // arrives here by name instead.
    const handle = (method, ...args) =>
      LumineApplication.prototype.handleClipboardRequest(method, args);

    it("routes text operations through the Promise-based clipboard", async function () {
      const readText = sinon.stub(electron.clipboard, "readText").resolves("text");
      const writeText = sinon.stub(electron.clipboard, "writeText").resolves();

      assert.equal(await handle("readText"), "text");
      assert.deepEqual(readText.lastCall.args, []);

      await handle("writeText", "selection");
      assert.deepEqual(writeText.lastCall.args, ["selection"]);
    });

    it("carries images across the process boundary as PNG bytes", async function () {
      const png = Buffer.from("png image data");
      const read = sinon.stub(electron.clipboard, "read").resolves([
        {
          types: ["image/png"],
          getType: sinon.stub().resolves(new Blob([png], { type: "image/png" })),
        },
      ]);
      const write = sinon.stub(electron.clipboard, "write").resolves();

      assert.deepEqual(await handle("readImage"), png);
      assert.equal(read.calledOnce, true);

      // The renderer's Buffer arrives as a Uint8Array — structured clone knows
      // nothing of Node's subclass. Electron 44 accepts it as a Blob payload.
      await handle("writeImage", new Uint8Array(png));
      const [items] = write.lastCall.args;
      assert.equal(items.length, 1);
      const blob = await items[0].getType("image/png");
      assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png);
    });

    it("answers an unrecognised request with nothing", async function () {
      assert.equal(await handle("readBookmark"), null);
    });
  });

  describe("starting a test run", function () {
    // `exit()` does not unwind the stack the way `process.exit()` is assumed
    // to, so a rejected test run has to return on its own. Before it did, the
    // messages below were printed and then buried under a type error raised by
    // the null they left behind.
    let app;

    beforeEach(function () {
      // The scenario stubs runner resolution out, since its temp project roots
      // have no package.json above them — that is exactly the case under test.
      app = scenario.addApplication({ devResourcePath: path.resolve(__dirname, "../..") });
      app.resolveTestRunnerPath.restore();
      sinon.stub(app, "exit");
      sinon.stub(process.stderr, "write");
    });

    it("reports a test path with no package.json above it", function () {
      const orphanPath = path.join(temp.mkdirSync("lumine-orphan-specs-"), "spec");

      assert.equal(app.resolveTestRunnerPath(orphanPath), null);
      assert.equal(app.exit.calledWith(1), true);
      assert.match(process.stderr.write.lastCall.args[0], /Could not find a package\.json/);
    });

    it("reports a run with no test paths, and opens no window", function () {
      assert.equal(
        app.runTests({
          headless: true,
          resourcePath: app.resourcePath,
          executedFrom: process.cwd(),
          pathsToOpen: [],
        }),
        null,
      );
      assert.equal(app.exit.calledWith(1), true);
      assert.match(process.stderr.write.lastCall.args[0], /Specify at least one test path/);
      assert.equal(app.createWindow.called, false);
    });

    it("renders only local Windows command-line test windows offscreen", function () {
      const originalCI = process.env.CI;
      const options = {
        headless: true,
        resourcePath: app.resourcePath,
        executedFrom: process.cwd(),
        pathsToOpen: [path.resolve(__dirname, "../../spec")],
      };

      try {
        delete process.env.CI;
        app.runTests(options);
        assert.strictEqual(
          app.createWindow.lastCall.args[0].offscreen,
          process.platform === "win32",
        );

        process.env.CI = "true";
        app.runTests(options);
        assert.equal(app.createWindow.lastCall.args[0].offscreen, false);
      } finally {
        if (originalCI == null) {
          delete process.env.CI;
        } else {
          process.env.CI = originalCI;
        }
      }
    });

    it("uses the Node renderer for integration directories and individual test files", function () {
      const root = path.resolve(__dirname, "../..");
      for (const file of ["test/integration", "test/integration/spec-window-rendering.test.js"]) {
        assert.match(app.resolveTestRunnerPath(path.join(root, file)), /renderer-test-runner/);
      }
    });

    it("resolves the default runner for a package that declares none", function () {
      const root = temp.mkdirSync("lumine-default-runner-");
      const specPath = path.join(root, "spec");
      fs.mkdirSync(specPath);
      fs.writeFileSync(path.join(root, "package.json"), "{}");
      const runnerPath = app.resolveTestRunnerPath(specPath);

      assert.notEqual(runnerPath, null);
      assert.match(runnerPath, /renderer-test-runner/);
      assert.equal(app.exit.called, false);
    });

    it("resolves a declared local runner before looking in the editor", function () {
      const root = temp.mkdirSync("lumine-local-runner-");
      const specPath = path.join(root, "spec");
      fs.mkdirSync(specPath);
      fs.writeFileSync(path.join(root, "package.json"), '{"lumineTestRunner":"./runner"}');
      const runnerPath = path.join(root, "runner.js");
      fs.writeFileSync(runnerPath, "module.exports = () => {};");

      assert.strictEqual(
        fs.realpathSync(app.resolveTestRunnerPath(specPath)),
        fs.realpathSync(runnerPath),
      );
      assert.equal(app.exit.called, false);
    });

    it("resolves legacy entry points and private files in a linked runner", function () {
      const provider = temp.mkdirSync("lumine-linked-runner-provider-");
      fs.writeFileSync(
        path.join(provider, "package.json"),
        '{"main":"legacy.js","exports":{".":"./modern.js"}}',
      );
      for (const file of ["legacy.js", "modern.js", "private.js"]) {
        fs.writeFileSync(path.join(provider, file), "module.exports = () => {};");
      }

      for (const [specifier, expected] of [
        ["linked-runner", "legacy.js"],
        ["linked-runner/private", "private.js"],
      ]) {
        const root = temp.mkdirSync("lumine-linked-runner-consumer-");
        const specPath = path.join(root, "spec");
        const modulesPath = path.join(root, "node_modules");
        fs.mkdirSync(specPath);
        fs.mkdirSync(modulesPath);
        fs.symlinkSync(provider, path.join(modulesPath, "linked-runner"), "junction");
        fs.writeFileSync(
          path.join(root, "package.json"),
          JSON.stringify({ lumineTestRunner: specifier }),
        );

        assert.strictEqual(
          fs.realpathSync(app.resolveTestRunnerPath(specPath)),
          fs.realpathSync(path.join(provider, expected)),
        );
      }
      assert.equal(app.exit.called, false);
    });
  });
});

class StubWindow extends EventEmitter {
  constructor(sinon, loadSettings, options) {
    super();

    this.loadSettings = loadSettings;
    this.windowStateId = loadSettings.windowStateId || crypto.randomUUID();
    this.windowGeometryId = loadSettings.windowGeometryId || this.windowStateId;
    this.loadSettings.windowStateId = this.windowStateId;
    this.loadSettings.windowGeometryId = this.windowGeometryId;
    this.windowStateTransferPending = false;
    this.closing = false;
    this.closed = false;

    this._dimensions = Object.assign({}, loadSettings.windowDimensions) || {
      x: 100,
      y: 100,
    };
    this._position = { x: 0, y: 0 };
    this._locations = [];
    this._rootPaths = new Set();
    this.projectRoots = [];
    this._editorPaths = new Set();

    let resolveClosePromise;
    this.closedPromise = new Promise((resolve) => {
      resolveClosePromise = resolve;
    });

    this.minimize = sinon.spy();
    this.maximize = sinon.spy();
    this.center = sinon.spy();
    this.focus = sinon.spy();
    this.show = sinon.spy();
    this.hide = sinon.spy();
    this.prepareToUnload = sinon.spy();
    this.reload = sinon.stub().callsFake(async ({ loadSettings } = {}) => {
      if (!loadSettings) return;
      Object.assign(this.loadSettings, loadSettings);
      this.devMode = this.loadSettings.devMode;
      this.safeMode = this.loadSettings.safeMode;
    });
    this.close = () => {
      this.closed = true;
      // A real BrowserWindow emits "closed" when it closes. Emit it here too so
      // LumineApplication#addWindow's teardown runs and disposes per-window
      // subscriptions (e.g. the system accent-color listener) rather than
      // leaking them onto the module-level emitter across tests.
      this.browserWindow.emit("closed");
      resolveClosePromise();
    };

    this.replaceEnvironment = sinon.spy();
    this.disableVisualZoom = sinon.spy();
    this.applyDefaultZoomFactor = sinon.spy();

    this.isFocused = sinon
      .stub()
      .returns(options.isFocused !== undefined ? options.isFocused : false);
    this.isMinimized = sinon
      .stub()
      .returns(options.isMinimized !== undefined ? options.isMinimized : false);
    this.isMaximized = sinon
      .stub()
      .returns(options.isMaximized !== undefined ? options.isMaximized : false);

    this.sendURIMessage = sinon.stub().returns(true);
    this.didChangeUserSettings = sinon.spy();
    this.didFailToReadUserSettings = sinon.spy();

    this.isSpec = loadSettings.isSpec !== undefined ? loadSettings.isSpec : false;
    this.devMode = loadSettings.devMode !== undefined ? loadSettings.devMode : false;
    this.safeMode = loadSettings.safeMode !== undefined ? loadSettings.safeMode : false;

    this.browserWindow = new EventEmitter();
    this.browserWindow.isDestroyed = () => this.closed;
    this.browserWindow.webContents = new EventEmitter();
    this.browserWindow.webContents.zoomFactor = 1;
    this.browserWindow.webContents.getZoomFactor = () => this.browserWindow.webContents.zoomFactor;
    this.browserWindow.webContents.setZoomFactor = (factor) => {
      this.browserWindow.webContents.zoomFactor = factor;
    };
    this.browserWindow.webContents.mainFrame = { isDestroyed: () => false };
    this.browserWindow.webContents.send = sinon.spy();
    // Broadcast handlers such as the accent-color listener identify a window
    // by its `webContents` and then relay through `sendToRenderer`, so a stub
    // window needs both or those handlers throw when they fire against it.
    this.sendToRenderer = sinon.spy();

    const locationsToOpen = this.loadSettings.locationsToOpen || [];
    if (!(locationsToOpen.length === 1 && locationsToOpen[0].pathToOpen == null) && !this.isSpec) {
      this.openLocations(locationsToOpen);
    }
  }

  openPath(pathToOpen, initialLine, initialColumn) {
    return this.openLocations([{ pathToOpen, initialLine, initialColumn }]);
  }

  openLocations(locations) {
    if (this.isClosing()) return false;
    this._locations.push(...locations);
    for (const location of locations) {
      if (location.pathToOpen) {
        if (location.isDirectory) {
          this._rootPaths.add(location.pathToOpen);
        } else if (location.isFile) {
          this._editorPaths.add(location.pathToOpen);
        }
      }
    }

    this.projectRoots = Array.from(this._rootPaths);
    this.projectRoots.sort();

    this.emit("window:locations-opened");
    return true;
  }

  setProjectRoots(projectRoots) {
    this._rootPaths = new Set(projectRoots);
    this.projectRoots = Array.from(this._rootPaths).sort();
    return Promise.resolve();
  }

  setSize(x, y) {
    this._dimensions = { x, y };
  }

  setPosition(x, y) {
    this._position = { x, y };
  }

  isSpecWindow() {
    return this.isSpec;
  }

  isClosing() {
    return this.closing || this.closed;
  }

  hasProjectPaths() {
    return this._rootPaths.size > 0;
  }

  containsLocations(locations) {
    return locations.every((location) => this.containsLocation(location));
  }

  containsLocation(location) {
    if (!location.pathToOpen) return false;

    return Array.from(this._rootPaths).some((projectPath) => {
      if (location.pathToOpen === projectPath) return true;
      if (location.pathToOpen.startsWith(path.join(projectPath, path.sep))) {
        if (!location.exists) return true;
        if (!location.isDirectory) return true;
      }
      return false;
    });
  }

  getDimensions() {
    return Object.assign({}, this._dimensions);
  }
}

class LaunchScenario {
  static async create(sandbox) {
    const scenario = new this(sandbox);
    await scenario.init();
    return scenario;
  }

  constructor(sandbox) {
    this.sinon = sandbox;

    this.applications = new Set();
    this.windows = new Set();
    this.root = null;
    this.lumineHome = null;
    this.projectRootPool = new Map();
    this.filePathPool = new Map();

    this.killedPids = [];
    this.originalLumineHome = null;
  }

  async init() {
    if (this.root !== null) {
      return this.root;
    }

    this.root = await new Promise((resolve, reject) => {
      temp.mkdir("launch-", (err, rootPath) => {
        if (err) {
          reject(err);
        } else {
          resolve(rootPath);
        }
      });
    });

    this.lumineHome = path.join(this.root, ".lumine");
    await new Promise((resolve, reject) => {
      fs.makeTree(this.lumineHome, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    this.originalLumineHome = process.env.LUMINE_HOME;
    process.env.LUMINE_HOME = this.lumineHome;

    await Promise.all(
      ["a", "b", "c", "d"].map(
        (dirPath) =>
          new Promise((resolve, reject) => {
            const fullDirPath = path.join(this.root, dirPath);
            fs.makeTree(fullDirPath, (err) => {
              if (err) {
                reject(err);
              } else {
                this.projectRootPool.set(dirPath, fullDirPath);
                resolve();
              }
            });
          }),
      ),
    );

    await Promise.all(
      ["a/1.md", "b/2.md"].map(
        (filePath) =>
          new Promise((resolve, reject) => {
            const fullFilePath = path.join(this.root, filePath);
            fs.writeFile(fullFilePath, `file: ${filePath}\n`, { encoding: "utf8" }, (err) => {
              if (err) {
                reject(err);
              } else {
                this.filePathPool.set(filePath, fullFilePath);
                this.filePathPool.set(path.basename(filePath), fullFilePath);
                resolve();
              }
            });
          }),
      ),
    );

    this.sinon.stub(electron.app, "quit");
  }

  async preconditions(source) {
    const app = this.addApplication();

    for (const windowSpec of this.parseWindowSpecs(source)) {
      // Construct the requested starting layout directly. Using openPaths()
      // here made the fixture depend on the routing behavior its specs verify,
      // and cannot represent an empty window followed by an occupied one now
      // that new-window requests deliberately claim compatible empty windows.
      const locationsToOpen = [
        ...windowSpec.roots.map((pathToOpen) => ({
          pathToOpen,
          initialLine: null,
          initialColumn: null,
          exists: true,
          isDirectory: true,
          isFile: false,
        })),
        ...windowSpec.editors.map((pathToOpen) => ({
          pathToOpen,
          initialLine: null,
          initialColumn: null,
          exists: true,
          isDirectory: false,
          isFile: true,
        })),
      ];
      const window = app.createWindow({ locationsToOpen });
      app.addWindow(window);
    }
  }

  launch(options) {
    const app = options.app || this.addApplication();
    delete options.app;

    if (options.pathsToOpen) {
      options.pathsToOpen = this.convertPaths(options.pathsToOpen);
    }

    return app.launch(options);
  }

  open(options) {
    if (this.applications.size === 0) {
      return this.launch(options);
    }

    let app = options.app;
    if (!app) {
      const apps = Array.from(this.applications);
      app = apps[apps.length - 1];
    } else {
      delete options.app;
    }

    if (options.pathsToOpen) {
      options.pathsToOpen = this.convertPaths(options.pathsToOpen);
    }
    options.preserveFocus = true;

    return app.openWithOptions(options);
  }

  async assert(source) {
    const windowSpecs = this.parseWindowSpecs(source);
    let specIndex = 0;

    const windowPromises = [];
    for (const window of this.windows) {
      windowPromises.push(
        (async (theWindow, theSpec) => {
          const { _rootPaths: rootPaths, _editorPaths: editorPaths } = theWindow;

          const comparison = {
            ok: true,
            extraWindow: false,
            missingWindow: false,
            extraRoots: [],
            missingRoots: [],
            extraEditors: [],
            missingEditors: [],
            roots: rootPaths,
            editors: editorPaths,
          };

          if (!theSpec) {
            comparison.ok = false;
            comparison.extraWindow = true;
            comparison.extraRoots = rootPaths;
            comparison.extraEditors = editorPaths;
          } else {
            const [missingRoots, extraRoots] = this.compareSets(theSpec.roots, rootPaths);
            const [missingEditors, extraEditors] = this.compareSets(theSpec.editors, editorPaths);

            comparison.ok =
              missingRoots.length === 0 &&
              extraRoots.length === 0 &&
              missingEditors.length === 0 &&
              extraEditors.length === 0;
            comparison.extraRoots = extraRoots;
            comparison.missingRoots = missingRoots;
            comparison.extraEditors = extraEditors;
            comparison.missingEditors = missingEditors;
          }

          return comparison;
        })(window, windowSpecs[specIndex++]),
      );
    }

    const comparisons = await Promise.all(windowPromises);
    for (; specIndex < windowSpecs.length; specIndex++) {
      const spec = windowSpecs[specIndex];
      comparisons.push({
        ok: false,
        extraWindow: false,
        missingWindow: true,
        extraRoots: [],
        missingRoots: spec.roots,
        extraEditors: [],
        missingEditors: spec.editors,
        roots: null,
        editors: null,
      });
    }

    const shorthandParts = [];
    const descriptionParts = [];
    for (const comparison of comparisons) {
      if (comparison.roots !== null && comparison.editors !== null) {
        const shortRoots = Array.from(comparison.roots, (r) => path.basename(r)).join(",");
        const shortPaths = Array.from(comparison.editors, (e) => path.basename(e)).join(",");
        shorthandParts.push(`[${shortRoots} ${shortPaths}]`);
      }

      if (comparison.ok) {
        continue;
      }

      let parts = [];
      if (comparison.extraWindow) {
        parts.push("extra window\n");
      } else if (comparison.missingWindow) {
        parts.push("missing window\n");
      } else {
        parts.push("incorrect window\n");
      }

      const shorten = (fullPaths) =>
        fullPaths.map((fullPath) => path.basename(fullPath)).join(", ");

      if (comparison.extraRoots.length > 0) {
        parts.push(`* extra roots ${shorten(comparison.extraRoots)}\n`);
      }
      if (comparison.missingRoots.length > 0) {
        parts.push(`* missing roots ${shorten(comparison.missingRoots)}\n`);
      }
      if (comparison.extraEditors.length > 0) {
        parts.push(`* extra editors ${shorten(comparison.extraEditors)}\n`);
      }
      if (comparison.missingEditors.length > 0) {
        parts.push(`* missing editors ${shorten(comparison.missingEditors)}\n`);
      }

      descriptionParts.push(parts.join(""));
    }

    if (descriptionParts.length !== 0) {
      descriptionParts.unshift(shorthandParts.join(" ") + "\n");
      descriptionParts.unshift("Launched windows did not match spec\n");
    }

    assert.equal(descriptionParts.length === 0, true, descriptionParts.join(""));
  }

  async destroy() {
    await Promise.all(Array.from(this.applications, (app) => app.destroy()));

    if (this.originalLumineHome) {
      process.env.LUMINE_HOME = this.originalLumineHome;
    }
  }

  addApplication(options = {}) {
    const app = new LumineApplication({
      resourcePath: path.resolve(__dirname, "../.."),
      lumineHomeDirPath: this.lumineHome,
      preserveFocus: true,
      killProcess: (pid) => {
        this.killedPids.push(pid);
      },
      ...options,
    });
    this.sinon.stub(app, "createWindow").callsFake((loadSettings) => {
      const newWindow = new StubWindow(this.sinon, loadSettings, options);
      newWindow.lumineApplication = app;
      this.windows.add(newWindow);
      return newWindow;
    });
    // A `--test` window normally resolves a real on-disk test runner and calls
    // `process.exit(1)` when it can't find a `package.json` root. The scenario's
    // temp project roots have none, so short-circuit resolution; these tests
    // only care about how spec windows sit alongside regular windows.
    this.sinon.stub(app, "resolveTestRunnerPath").callsFake((testPath) => testPath);
    this.sinon
      .stub(app.storageFolder, "load")
      .callsFake(() => Promise.resolve(options.applicationJson || { version: "1", windows: [] }));
    this.sinon.stub(app.storageFolder, "store").callsFake(() => Promise.resolve());
    this.applications.add(app);
    return app;
  }

  getApplication(index) {
    const app = Array.from(this.applications)[index];
    if (!app) {
      throw new Error(`Application ${index} does not exist`);
    }
    return app;
  }

  getWindow(index) {
    const window = Array.from(this.windows)[index];
    if (!window) {
      throw new Error(`Window ${index} does not exist`);
    }
    return window;
  }

  compareSets(expected, actual) {
    const expectedItems = new Set(expected);
    const extra = [];
    const missing = [];

    for (const actualItem of actual) {
      if (!expectedItems.delete(actualItem)) {
        // actualItem was present, but not expected
        extra.push(actualItem);
      }
    }
    for (const remainingItem of expectedItems) {
      // remainingItem was expected, but not present
      missing.push(remainingItem);
    }
    return [missing, extra];
  }

  convertRootPath(shortRootPath) {
    if (shortRootPath.startsWith("lumine://") || shortRootPath.startsWith("remote://")) {
      return shortRootPath;
    }

    const fullRootPath = this.projectRootPool.get(shortRootPath);
    if (!fullRootPath) {
      throw new Error(`Unexpected short project root path: ${shortRootPath}`);
    }
    return fullRootPath;
  }

  convertEditorPath(shortEditorPath) {
    const [truncatedPath, ...suffix] = shortEditorPath.split(/(?=:)/);
    const fullEditorPath = this.filePathPool.get(truncatedPath);
    if (!fullEditorPath) {
      throw new Error(`Unexpected short editor path: ${shortEditorPath}`);
    }
    return fullEditorPath + suffix.join("");
  }

  convertPaths(paths) {
    return paths.map((shortPath) => {
      if (shortPath.startsWith("lumine://") || shortPath.startsWith("remote://")) {
        return shortPath;
      }

      const fullRoot = this.projectRootPool.get(shortPath);
      if (fullRoot) {
        return fullRoot;
      }

      const [truncatedPath, ...suffix] = shortPath.split(/(?=:)/);
      const fullEditor = this.filePathPool.get(truncatedPath);
      if (fullEditor) {
        return fullEditor + suffix.join("");
      }

      throw new Error(`Unexpected short path: ${shortPath}`);
    });
  }

  parseWindowSpecs(source) {
    const specs = [];

    const rx = /\s*\[(?:_|(\S+)) (?:_|(\S+))\]/g;
    let match = rx.exec(source);

    while (match) {
      const roots = match[1]
        ? match[1].split(",").map((shortPath) => this.convertRootPath(shortPath))
        : [];
      const editors = match[2]
        ? match[2].split(",").map((shortPath) => this.convertEditorPath(shortPath))
        : [];
      specs.push({ roots, editors });

      match = rx.exec(source);
    }

    return specs;
  }
}
