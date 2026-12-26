const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const electron = require("electron");
const sinon = require("sinon").createSandbox();
const LumineApplication = require("../../src/lumine-application");
const LumineWindow = require("../../src/lumine-window");
const applicationLauncher = require("../../src/application-launcher");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async () => {
    scenario = new LaunchScenario(sinon);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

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
      scenario.assert("[a 1.md] [_ _] [b _]");

      electron.ipcMain.emit("open", {}, { pathsToOpen: [scenario.convertRootPath("c")] });
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a 1.md] [c _] [b _]");

      electron.ipcMain.emit(
        "open",
        {},
        { pathsToOpen: [scenario.convertRootPath("d")], here: true },
      );
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a 1.md] [c,d _] [b _]");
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
        scenario.assert("[a _] [_ _] [b _] [_ _]");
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
      scenario.assert("[a _] [_ _] [b _] [_ _]");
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
      scenario.assert("[a _] [_ _] [b _] [a,b 1.md]");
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

    it('"open" without any option open the prompt for selecting a path', function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w1);

      electron.ipcMain.emit("open", {});
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-any" opens a file in the sending window', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w2);

      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertEditorPath("a/1.md"));
      await conditionPromise(() => app.openPaths.called);
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a _] [_ _] [b 1.md]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-any" opens a directory by the standard opening rules', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w1);

      // Open unrecognized directory in empty window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("c"));
      await conditionPromise(() => app.openPaths.callCount > 0);
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a _] [c _] [b _]");

      assert.strictEqual(app.promptForPath.callCount, 1);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");

      // Open unrecognized directory in new window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("d"));
      await conditionPromise(() => app.openPaths.callCount > 1);
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a _] [c _] [b _] [d _]");

      assert.strictEqual(app.promptForPath.callCount, 2);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");

      // Open recognized directory in existing window
      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath("a"));
      await conditionPromise(() => app.openPaths.callCount > 2);
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a _] [c _] [b _] [d _]");

      assert.strictEqual(app.promptForPath.callCount, 3);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "all");
    });

    it('"open-chosen-file" opens a file chooser and opens the chosen file in the sending window', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w0);

      electron.ipcMain.emit("open-chosen-file", {}, scenario.convertEditorPath("b/2.md"));
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a 2.md] [_ _] [b _]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "file");
    });

    it('"open-chosen-folder" opens a directory chooser and opens the chosen directory', async function () {
      sinon.stub(app, "lumineWindowForEvent").callsFake(() => w0);

      electron.ipcMain.emit("open-chosen-folder", {}, scenario.convertRootPath("c"));
      await app.openPaths.lastCall.returnValue;
      scenario.assert("[a _] [c _] [b _]");

      assert.equal(app.promptForPath.called, true);
      assert.strictEqual(app.promptForPath.lastCall.args[0], "folder");
    });
  });
});
