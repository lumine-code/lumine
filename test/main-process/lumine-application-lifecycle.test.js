const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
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
});
