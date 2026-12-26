const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const electron = require("electron");
const sinon = require("sinon").createSandbox();
const parseCommandLine = require("../../src/parse-command-line");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async () => {
    scenario = new LaunchScenario(sinon);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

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
    scenario.assert("[a _] [b,c _]");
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
      scenario.assert("[a _] [_ 1.md]");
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
      scenario.assert("[a 1.md]");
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
      scenario.assert("[a _] [_ 1.md]");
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
});
