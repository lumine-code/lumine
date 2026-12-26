const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const electron = require("electron");
const parseCommandLine = require("../../src/parse-command-line");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async (t) => {
    scenario = new LaunchScenario(t.mock);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

  it("shares the initial settings read across launches without waiting for file observation", async function (t) {
    const app = scenario.addApplication();
    const settings = { "*": { core: { zoomFactor: 1.25 } } };
    fs.writeFileSync(app.configFile.path, JSON.stringify(settings));

    const initialRead = Promise.withResolvers();
    const observation = Promise.withResolvers();
    const loadInitial = app.configFile.loadInitial.bind(app.configFile);
    const load = t.mock.method(app.configFile, "loadInitial", async () => {
      await initialRead.promise;
      await loadInitial();
    });
    const watch = t.mock.method(app.configFile, "watch", () => observation.promise);
    const open = app.openWithOptions.bind(app);
    const windowZoomFactors = [];
    t.mock.method(app, "openWithOptions", (options) => {
      windowZoomFactors.push(app.config.get("core.zoomFactor"));
      return open(options);
    });

    const first = scenario.launch({ app, newWindow: true });
    const second = scenario.launch({ app, newWindow: true });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(load.mock.callCount(), 1);
      assert.equal(watch.mock.callCount(), 0);
      assert.deepEqual(windowZoomFactors, []);

      initialRead.resolve();
      await Promise.all([first, second]);
      assert.equal(watch.mock.callCount(), 1);
      assert.deepEqual(windowZoomFactors, [1.25, 1.25]);
    } finally {
      initialRead.resolve();
      observation.resolve({ dispose() {} });
      await Promise.allSettled([first, second]);
    }
  });

  it("focuses the restored --add target on Windows without activating another window", async function (t) {
    const [oldest] = await scenario.launch(parseCommandLine(["a"]));
    const target = await scenario.open(parseCommandLine(["--new-window", "b"]));
    const app = scenario.getApplication(0);
    const focusApplication = t.mock.method(electron.app, "focus", () => {});
    oldest.focus.mock.resetCalls();
    target.focus.mock.resetCalls();
    target.isMinimized = () => true;
    const order = [];
    target.restore = t.mock.fn(() => {
      order.push("restore");
    });
    target.focus.mock.mockImplementation(() => {
      order.push("focus");
    });

    const options = parseCommandLine(["--add", "c"]);
    options.pathsToOpen = scenario.convertPaths(options.pathsToOpen);
    options.preserveFocus = false;
    const opened = await app.openWithOptions(options);

    assert.strictEqual(opened, target);
    assert.equal(target.restore.mock.callCount(), 1);
    assert.equal(oldest.focus.mock.callCount(), 0);
    assert.equal(focusApplication.mock.callCount() > 0, process.platform === "darwin");
    if (process.platform === "win32") {
      assert.equal(target.focus.mock.callCount(), 1);
      assert.deepEqual(order, ["restore", "focus"]);
    } else {
      assert.equal(target.focus.mock.callCount(), 0);
    }
    scenario.assert("[a _] [b,c _]");
  });

  describe("routing while windows are closing", function () {
    it("opens a file in a fresh window instead of the closing focused project", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.closing = true;
      closing.isFocused = () => true;
      t.mock.method(closing, "openLocations");
      closing.focus.mock.resetCalls();

      const opened = await scenario.open(parseCommandLine(["a/1.md"]));

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.openLocations.mock.callCount(), 0);
      assert.equal(closing.focus.mock.callCount(), 0);
      assert.equal(app.focusedWindow(), undefined);
      scenario.assert("[a _] [_ 1.md]");
    });

    it("ignores an explicitly requested window that is closing", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.closing = true;
      t.mock.method(closing, "openLocations");

      const opened = await app.openPaths({
        window: closing,
        pathsToOpen: [scenario.convertEditorPath("a/1.md")],
      });

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.openLocations.mock.callCount(), 0);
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

    it("retries in a new window if the chosen window starts closing before accepting the file", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      t.mock.method(closing, "openLocations", async () => {
        closing.closing = true;
        return false;
      });
      closing.focus.mock.resetCalls();

      const opened = await scenario.open(parseCommandLine(["a/1.md"]));

      assert.notStrictEqual(opened, closing);
      assert.equal(closing.focus.mock.callCount(), 0);
      assert.equal(closing.replaceEnvironment.mock.callCount(), 0);
      scenario.assert("[a _] [_ 1.md]");
    });

    it("keeps the application alive while a new file resolves after the last window closes", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      const file = scenario.convertEditorPath("a/1.md");
      const location = await app.parsePathToOpen(file);
      const parsing = Promise.withResolvers();
      t.mock.method(app, "parsePathToOpen", () => parsing.promise);
      closing.closing = true;
      electron.app.quit.mock.resetCalls();
      const opening = app.openPaths({ pathsToOpen: [file] });

      closing.close();
      electron.app.emit("window-all-closed");
      assert.equal(electron.app.quit.mock.callCount(), 0);
      parsing.resolve(location);
      const opened = await opening;

      assert.notStrictEqual(opened, closing);
      assert.equal(electron.app.quit.mock.callCount(), 0);
      assert.strictEqual(app.pendingWindowOpenCount, 0);
      assert.deepEqual(app.getAllWindows(), [opened]);
      assert.equal(opened._editorPaths.has(location.pathToOpen), true);
    });

    it("finishes an explicit quit if the pending file request fails without opening a window", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      const failure = new Error("file request failed");
      const parsing = Promise.withResolvers();
      t.mock.method(app, "parsePathToOpen", () => parsing.promise);
      const opening = app.openPaths({ pathsToOpen: [scenario.convertEditorPath("a/1.md")] });
      closing.close();
      electron.app.quit.mock.resetCalls();

      const event = { preventDefault: t.mock.fn() };
      electron.app.emit("before-quit", event);
      await app.lastBeforeQuitPromise;

      assert.equal(event.preventDefault.mock.callCount(), 1);
      assert.equal(electron.app.quit.mock.callCount(), 0);
      parsing.reject(failure);
      try {
        await opening;
        assert.fail("the pending request should reject");
      } catch (error) {
        assert.strictEqual(error, failure);
      }
      assert.strictEqual(app.pendingWindowOpenCount, 0);
      assert.equal(electron.app.quit.mock.callCount(), 1);
    });
  });
});
