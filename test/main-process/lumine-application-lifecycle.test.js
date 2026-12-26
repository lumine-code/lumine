const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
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

  describe("restarting the focused window in developer mode", function () {
    it("keeps the same native window and persistent identity when entering development mode", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => true);
      t.mock.method(sourceWindow, "close");
      t.mock.method(app, "openPaths");
      const browserWindow = sourceWindow.browserWindow;
      const windowStateId = sourceWindow.windowStateId;

      const openedWindow = await app.restartWindowInDeveloperMode();

      assert.deepEqual(
        sourceWindow.prepareToUnload.mock.calls.map((call) => call.arguments),
        [[{ reason: "replace" }]],
      );
      assert.strictEqual(openedWindow, sourceWindow);
      assert.strictEqual(openedWindow.browserWindow, browserWindow);
      assert.strictEqual(openedWindow.windowStateId, windowStateId);
      assert.equal(sourceWindow.close.mock.callCount(), 0);
      assert.equal(app.openPaths.mock.callCount(), 0);
      assert.equal(openedWindow.devMode, true);
      assert.equal(openedWindow.safeMode, false);
      assert.deepEqual(openedWindow.projectRoots, [scenario.convertRootPath("a")]);
      assert.deepEqual(app.getAllWindows(), [openedWindow]);
    });

    it("keeps the native window without project roots", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine([]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => true);

      const openedWindow = await app.restartWindowInDeveloperMode();

      assert.equal(openedWindow.devMode, true);
      assert.deepEqual(openedWindow.projectRoots || [], []);
      assert.deepEqual(app.getAllWindows(), [openedWindow]);
    });

    it("waits for the replacement renderer without creating another native window", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => true);
      t.mock.method(sourceWindow, "close");

      const loaded = Promise.withResolvers();
      sourceWindow.reload = t.mock.fn(() => loaded.promise);
      t.mock.method(app, "openPaths");

      const restartPromise = app.restartWindowInDeveloperMode();
      await new Promise(process.nextTick);
      assert.equal(sourceWindow.close.mock.callCount(), 0);

      loaded.resolve();
      assert.strictEqual(await restartPromise, sourceWindow);
      assert.equal(sourceWindow.close.mock.callCount(), 0);
      assert.equal(app.openPaths.mock.callCount(), 0);
      assert.equal(sourceWindow.reload.mock.callCount(), 1);
      assert.equal(sourceWindow.reload.mock.calls[0].arguments[0].skipPrepareToUnload, true);
      assert.equal(sourceWindow.reload.mock.calls[0].arguments[0].loadSettings.devMode, true);
    });

    it("keeps the source window open when unloading is cancelled", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => false);
      t.mock.method(sourceWindow, "close");
      t.mock.method(app, "openPaths");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(sourceWindow.close.mock.callCount(), 0);
      assert.equal(app.openPaths.mock.callCount(), 0);
      assert.equal(sourceWindow.unloading, false);
    });

    it("keeps the source usable when preparing to unload fails", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => {
        throw new Error("prepare failed");
      });
      t.mock.method(app, "openPaths");
      t.mock.method(console, "error", () => {});

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(app.openPaths.mock.callCount(), 0);
      assert.equal(sourceWindow.unloading, false);
      assert.ok(
        console.error.mock.calls.some(
          ({ arguments: [message, error] }) =>
            message.includes("Failed to prepare the window for development mode") &&
            error instanceof Error,
        ),
      );
    });

    it("reloads an existing development window instead of replacing it", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["--dev", "a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.reload = t.mock.fn(async () => "reloaded");
      t.mock.method(app, "openPaths");

      assert.strictEqual(await app.restartWindowInDeveloperMode(), "reloaded");
      assert.deepEqual(
        sourceWindow.reload.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.equal(app.openPaths.mock.callCount(), 0);
    });

    it("restores the previous renderer configuration if changing mode fails", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => true);
      const previousSettings = { ...sourceWindow.loadSettings };
      sourceWindow.reload = t.mock.fn(async () => {});
      sourceWindow.reload.mock.mockImplementationOnce(async () => {
        throw new Error("opening failed");
      });
      t.mock.method(console, "error", () => {});

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(sourceWindow.reload.mock.callCount(), 2);
      assert.deepEqual(sourceWindow.reload.mock.calls[1].arguments[0], {
        skipPrepareToUnload: true,
        loadSettings: previousSettings,
      });
      assert.equal(sourceWindow.unloading, false);
      assert.ok(
        console.error.mock.calls.some(
          ({ arguments: [message, error] }) =>
            message.includes("Failed to restart the window in developer mode") &&
            error instanceof Error,
        ),
      );
    });

    it("exposes the operation as an application command", async function (t) {
      const app = scenario.addApplication();
      t.mock.method(app, "restartWindowInDeveloperMode", async () => {});

      app.emit("application:restart-window-in-developer-mode");
      await new Promise(process.nextTick);

      assert.equal(app.restartWindowInDeveloperMode.mock.callCount(), 1);
    });

    it("does not replace a window if a close supersedes its unload preparation", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => {
        sourceWindow.closing = true;
        return true;
      });
      t.mock.method(app, "openPaths");

      assert.equal(await app.restartWindowInDeveloperMode(), undefined);
      assert.equal(app.openPaths.mock.callCount(), 0);
      assert.equal(sourceWindow.reload.mock.callCount(), 0);
      assert.equal(sourceWindow.windowStateTransferPending, false);
    });

    it("lets a close supersede the new renderer without creating an orphan window", async function (t) {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      sourceWindow.isFocused = () => true;
      sourceWindow.prepareToUnload = t.mock.fn(async () => true);
      const loading = Promise.withResolvers();
      sourceWindow.reload = t.mock.fn(() => loading.promise);
      t.mock.method(app, "openPaths");

      const replacing = app.restartWindowInDeveloperMode();
      await new Promise(process.nextTick);
      sourceWindow.closing = true;
      loading.resolve();
      assert.equal(await replacing, undefined);
      assert.equal(sourceWindow.reload.mock.callCount(), 1);
      assert.equal(app.openPaths.mock.callCount(), 0);
    });
  });

  describe("reloading all windows", function () {
    let app, getAllWindows;

    beforeEach(function () {
      app = scenario.addApplication();
      getAllWindows = null;
    });

    afterEach(function () {
      getAllWindows?.mock.restore();
    });

    it("starts every reload without waiting for another window and waits for them all", async function (t) {
      const firstReload = Promise.withResolvers();
      const secondReload = Promise.withResolvers();
      const first = {
        browserWindow: { isDestroyed: () => false },
        reload: t.mock.fn(() => firstReload.promise),
      };
      const second = {
        browserWindow: { isDestroyed: () => false },
        reload: t.mock.fn(() => secondReload.promise),
      };
      getAllWindows = t.mock.method(app, "getAllWindows", () => [first, second]);

      let completed = false;
      const reloading = app.reloadAllWindows().then(() => {
        completed = true;
      });

      assert.deepEqual(
        first.reload.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.deepEqual(
        second.reload.mock.calls.map((call) => call.arguments),
        [[]],
      );
      secondReload.resolve();
      await new Promise(process.nextTick);
      assert.equal(completed, false);

      firstReload.resolve();
      await reloading;
      assert.equal(completed, true);
    });

    it("skips windows that have already been destroyed", async function (t) {
      const closedWindow = {
        browserWindow: { isDestroyed: () => true },
        reload: t.mock.fn(async () => {}),
      };
      const liveWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: t.mock.fn(async () => {}),
      };
      getAllWindows = t.mock.method(app, "getAllWindows", () => [closedWindow, liveWindow]);

      await app.reloadAllWindows();

      assert.equal(closedWindow.reload.mock.callCount(), 0);
      assert.deepEqual(
        liveWindow.reload.mock.calls.map((call) => call.arguments),
        [[]],
      );
    });

    it("reports failed reloads while letting the remaining windows reload", async function (t) {
      const failure = new Error("reload failed");
      const failedWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: t.mock.fn(async () => {
          throw failure;
        }),
      };
      const liveWindow = {
        browserWindow: { isDestroyed: () => false },
        reload: t.mock.fn(async () => {}),
      };
      getAllWindows = t.mock.method(app, "getAllWindows", () => [failedWindow, liveWindow]);
      t.mock.method(console, "error", () => {});

      await app.reloadAllWindows();

      assert.deepEqual(
        liveWindow.reload.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.ok(
        console.error.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["Failed to reload window", failure]),
        ),
      );
    });

    it("does nothing when there are no windows", async function (t) {
      getAllWindows = t.mock.method(app, "getAllWindows", () => []);

      await app.reloadAllWindows();
    });

    it("exposes the operation as an application command", async function (t) {
      t.mock.method(app, "reloadAllWindows", async () => {});

      app.emit("application:reload-all-windows");
      await new Promise(process.nextTick);

      assert.deepEqual(
        app.reloadAllWindows.mock.calls.map((call) => call.arguments),
        [[]],
      );
    });
  });

  describe("when closing the last window", function () {
    if (process.platform === "linux" || process.platform === "win32") {
      it("quits the application", async function () {
        const [w] = await scenario.launch(parseCommandLine(["a"]));
        scenario.getApplication(0).removeWindow(w);
        assert.ok(electron.app.quit.mock.callCount() > 0);
      });
    } else if (process.platform === "darwin") {
      it("leaves the application open", async function () {
        const [w] = await scenario.launch(parseCommandLine(["a"]));
        scenario.getApplication(0).removeWindow(w);
        assert.equal(electron.app.quit.mock.callCount(), 0);
      });
    }
  });

  describe("quitting", function () {
    it("leaves shared services live until process exit has committed", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      closing.prepareToUnload = t.mock.fn(async () => true);
      const closeMaintenance = t.mock.method(app.sessionStateMaintenance, "close");
      const closeWatchService = t.mock.method(app.fileWatchService, "close");
      electron.app.quit.mock.resetCalls();

      electron.app.emit("before-quit", { preventDefault() {} });
      await app.lastBeforeQuitPromise;

      assert.equal(electron.app.quit.mock.callCount(), 1);
      assert.equal(closeMaintenance.mock.callCount(), 0);
      assert.equal(closeWatchService.mock.callCount(), 0);

      electron.app.emit("will-quit");
      assert.equal(closeMaintenance.mock.callCount(), 1);
      assert.deepEqual(
        closeWatchService.mock.calls.map((call) => call.arguments),
        [[{ force: true }]],
      );
    });

    it("keeps a newly opened window and its shared services alive while older windows finish quitting", async function (t) {
      const [closing] = await scenario.launch(parseCommandLine(["a"]));
      const app = scenario.getApplication(0);
      const unloading = Promise.withResolvers();
      closing.prepareToUnload = t.mock.fn(() => {
        closing.closing = true;
        return unloading.promise;
      });
      const closeWatchService = t.mock.method(app.fileWatchService, "close");
      electron.app.quit.mock.resetCalls();
      electron.app.emit("before-quit", { preventDefault() {} });

      const opened = await scenario.open(parseCommandLine(["b/2.md"]));
      unloading.resolve(true);
      await app.lastBeforeQuitPromise;

      assert.deepEqual(
        closing.prepareToUnload.mock.calls.map((call) => call.arguments),
        [[{ reason: "close" }]],
      );
      assert.deepEqual(app.getAllWindows(), [opened]);
      assert.equal(electron.app.quit.mock.callCount(), 0);
      assert.equal(app.quitting, false);
      assert.equal(closeWatchService.mock.callCount(), 0);
    });

    it("waits until all windows have saved their state before quitting", async function (t) {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      const w1 = await scenario.open(parseCommandLine(["b"]));
      assert.notStrictEqual(w0, w1);

      t.mock.method(w0, "close");
      const unload0 = Promise.withResolvers();
      w0.prepareToUnload = () => unload0.promise;

      t.mock.method(w1, "close");
      const unload1 = Promise.withResolvers();
      w1.prepareToUnload = () => unload1.promise;

      const evt = { preventDefault: t.mock.fn() };
      electron.app.emit("before-quit", evt);
      await new Promise(process.nextTick);
      assert.ok(evt.preventDefault.mock.callCount() > 0);
      assert.equal(electron.app.quit.mock.callCount(), 0);

      unload1.resolve(true);
      await new Promise(process.nextTick);
      assert.equal(electron.app.quit.mock.callCount(), 0);

      unload0.resolve(true);
      await scenario.getApplication(0).lastBeforeQuitPromise;
      assert.ok(electron.app.quit.mock.callCount() > 0);

      assert.ok(w0.close.mock.callCount() > 0);
      assert.ok(w1.close.mock.callCount() > 0);
    });

    it("prevents a quit if a user cancels when prompted to save", async function (t) {
      const [w] = await scenario.launch(parseCommandLine(["a"]));
      const unload = Promise.withResolvers();
      w.prepareToUnload = () => unload.promise;

      const evt = { preventDefault: t.mock.fn() };
      electron.app.emit("before-quit", evt);
      await new Promise(process.nextTick);
      assert.ok(evt.preventDefault.mock.callCount() > 0);

      unload.resolve(false);
      await scenario.getApplication(0).lastBeforeQuitPromise;

      assert.equal(electron.app.quit.mock.callCount(), 0);
    });

    it("closes successfully unloaded windows", async function (t) {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      const w1 = await scenario.open(parseCommandLine(["b"]));

      t.mock.method(w0, "close");
      const unload0 = Promise.withResolvers();
      w0.prepareToUnload = () => unload0.promise;

      t.mock.method(w1, "close");
      const unload1 = Promise.withResolvers();
      w1.prepareToUnload = () => unload1.promise;

      const evt = { preventDefault() {} };
      electron.app.emit("before-quit", evt);

      unload0.resolve(false);
      unload1.resolve(true);

      await scenario.getApplication(0).lastBeforeQuitPromise;

      assert.equal(electron.app.quit.mock.callCount(), 0);
      assert.equal(w0.close.mock.callCount(), 0);
      assert.ok(w1.close.mock.callCount() > 0);
    });
  });
});
