const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const crypto = require("crypto");
const electron = require("electron");
const LumineApplication = require("../../src/app/main/lumine-application");
const LumineWindow = require("../../src/app/main/lumine-window");
const applicationLauncher = require("../../src/app/main/application-launcher");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async (t) => {
    scenario = new LaunchScenario(t);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

  describe("IPC handling", function () {
    let w0, w1, w2, app;

    beforeEach(async function (t) {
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
      t.mock.method(app, "openPaths");
      t.mock.method(app, "promptForPath", (_type, callback, defaultPath) =>
        callback([defaultPath]),
      );
    });

    it("reapplies an edited global default to ordinary windows while leaving spec windows alone", () => {
      w2.isSpec = true;
      app.config.set("core.zoomFactor", 1.25, { save: false });
      assert.deepEqual(
        w0.applyDefaultZoomFactor.mock.calls.map((call) => call.arguments),
        [[1.25]],
      );
      assert.deepEqual(
        w1.applyDefaultZoomFactor.mock.calls.map((call) => call.arguments),
        [[1.25]],
      );
      assert.equal(w2.applyDefaultZoomFactor.mock.callCount(), 0);
      app.config.set("editor.fontSize", 17, { local: true });
      assert.equal(w0.applyDefaultZoomFactor.mock.callCount(), 1);
      assert.equal(w1.applyDefaultZoomFactor.mock.callCount(), 1);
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
      assert.deepEqual(
        w0.applyDefaultZoomFactor.mock.calls.map((call) => call.arguments),
        [[currentFactor]],
      );
      assert.deepEqual(
        w1.applyDefaultZoomFactor.mock.calls.map((call) => call.arguments),
        [[currentFactor]],
      );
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

    it("showWindow focuses only the requested window on Windows", function (t) {
      w1.preserveFocus = false;
      w1.browserWindow.show = w1.show;
      w1.browserWindow.focus = w1.focus;
      w1.focus.mock.resetCalls();

      const focusApplication = t.mock.method(electron.app, "focus", () => {});

      app.showWindow(w1);

      assert.equal(w1.show.mock.callCount(), 1);
      if (process.platform === "win32") {
        assert.equal(w1.focus.mock.callCount(), 1);
        assert.equal(focusApplication.mock.callCount(), 0);
      } else if (process.platform === "darwin") {
        assert.equal(w1.focus.mock.callCount(), 0);
        assert.equal(focusApplication.mock.callCount(), 1);
      } else {
        assert.equal(w1.focus.mock.callCount(), 0);
        assert.equal(focusApplication.mock.callCount(), 0);
      }
    });

    it("keeps an offscreen spec window hidden when asked to show it", function (t) {
      w1.isSpec = true;
      w1.offscreen = true;
      w1.preserveFocus = false;
      w1.browserWindow.show = t.mock.fn();
      w1.browserWindow.focus = t.mock.fn();
      const focusApplication = t.mock.method(electron.app, "focus", () => {});

      app.showWindow(w1);

      assert.equal(w1.browserWindow.show.mock.callCount(), 0);
      assert.equal(w1.browserWindow.focus.mock.callCount(), 0);
      assert.equal(focusApplication.mock.callCount(), 0);
    });

    it("does not reveal or focus a window once closing has started", async function (t) {
      w1.closing = true;
      w1.browserWindow.show = w1.show;
      w1.browserWindow.webContents.focus = t.mock.fn();
      w1.focus.mock.resetCalls();

      app.showWindow(w1);
      await LumineApplication.handleWindowAction({ sender: w1.browserWindow.webContents }, "focus");

      assert.equal(w1.show.mock.callCount(), 0);
      assert.equal(w1.focus.mock.callCount(), 0);
      assert.equal(w1.browserWindow.webContents.focus.mock.callCount(), 0);
    });

    it("commits only the unload belonging to the requesting window", async function (t) {
      w1.commitUnload = t.mock.fn(() => true);
      w0.commitUnload = t.mock.fn(() => false);

      const committed = await LumineApplication.handleWindowAction(
        { sender: w1.browserWindow.webContents },
        "commitUnload",
        42,
      );

      assert.equal(committed, true);
      assert.deepEqual(
        w1.commitUnload.mock.calls.map((call) => call.arguments),
        [[42]],
      );
      assert.equal(w0.commitUnload.mock.callCount(), 0);
    });

    it("keeps offscreen spec window actions hidden while allowing page focus", async function (t) {
      w1.isSpec = true;
      w1.offscreen = true;
      w1.preserveFocus = false;
      w1.focus = LumineWindow.prototype.focus.bind(w1);
      w1.browserWindow.show = t.mock.fn();
      w1.browserWindow.showInactive = t.mock.fn();
      w1.browserWindow.focus = t.mock.fn();
      w1.browserWindow.webContents.focus = t.mock.fn();
      const focusApplication = t.mock.method(electron.app, "focus", () => {});
      const event = { sender: w1.browserWindow.webContents };

      await LumineApplication.handleWindowAction(event, "show");
      await LumineApplication.handleWindowAction(event, "showInactive");
      await LumineApplication.handleWindowAction(event, "focus");

      assert.equal(w1.browserWindow.show.mock.callCount(), 0);
      assert.equal(w1.browserWindow.showInactive.mock.callCount(), 0);
      assert.equal(w1.browserWindow.focus.mock.callCount(), 0);
      assert.equal(focusApplication.mock.callCount(), 0);
      assert.equal(w1.browserWindow.webContents.focus.mock.callCount(), 1);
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

    it("bootstraps only serializable settings, cached metadata, and one-shot markers", function (t) {
      w1.getLoadSettingsForRenderer = () => ({
        isSpec: false,
        callbackThatMustNotCrossIPC: () => {},
      });
      w1.consumeStartupMarkers = t.mock.fn(() => ({ start: 1, ready: 2 }));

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
      assert.equal(w1.consumeStartupMarkers.mock.callCount(), 1);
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
      const options = app.openPaths.mock.calls.at(-1).arguments[0];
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

    it("binds native task reports to the current bootstrapped main-frame generation", async function (t) {
      const contents = w1.browserWindow.webContents;
      const event = { sender: contents, senderFrame: contents.mainFrame };
      w1.browserWindow.setProgressBar = () => {};
      app.taskProgress.setBadgeCount = t.mock.fn();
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
      assert.strictEqual(app.taskProgress.setBadgeCount.mock.calls.at(-1).arguments[0], 2);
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
      await assert.rejects(
        LumineApplication.handleAppAction(
          event,
          "setTaskProgress",
          "build",
          { count: 0 },
          outgoing,
        ),
        /generation has ended/,
      );
      assert.strictEqual(app.taskProgress.setBadgeCount.mock.calls.at(-1).arguments[0], 2);
      await LumineApplication.handleAppAction(
        event,
        "setTaskProgress",
        "build",
        { count: 0 },
        incoming,
      );
      assert.strictEqual(app.taskProgress.setBadgeCount.mock.calls.at(-1).arguments[0], 0);
      await LumineApplication.handleAppAction(event, "removeTaskProgress", "build", incoming);
      assert.strictEqual(app.taskProgress.setBadgeCount.mock.calls.at(-1).arguments[0], 0);
      w1.unloading = false;
    });

    it("keeps a late task report off the desktop until a real close request is declined", async function (t) {
      const contents = w1.browserWindow.webContents;
      const event = { sender: contents, senderFrame: contents.mainFrame };
      w1.browserWindow.setProgressBar = t.mock.fn();
      app.taskProgress.setBadgeCount = t.mock.fn();
      const token = app.taskProgress.beginGeneration(w1);
      w1.sendToRenderer.mock.mockImplementation(() => true);
      t.after(() => w1.unloadRequest?.dispose());
      const prepare = () => {
        w1.unloading = true;
        return LumineWindow.prototype.prepareToUnload.call(w1, { reason: "close" });
      };
      const send = (count) =>
        LumineApplication.handleAppAction(event, "setTaskProgress", "build", { count }, token);
      const reply = (approved) =>
        electron.ipcMain.emit("did-prepare-to-unload", event, {
          id: w1.unloadRequest.id,
          approved,
        });
      const first = prepare();
      await send(2);
      await send(3);
      assert.equal(w1.browserWindow.setProgressBar.mock.callCount(), 0);
      reply(false);
      assert.equal(await first, false);
      assert.deepEqual(
        app.taskProgress.setBadgeCount.mock.calls.map((call) => call.arguments),
        [[3]],
      );
      const second = prepare();
      await send(8);
      reply(true);
      assert.equal(await second, true);
      assert.equal(app.taskProgress.setBadgeCount.mock.callCount(), 1);
    });

    it("refuses a new-window transfer claiming another source window", async function () {
      app.openPaths.mock.resetCalls();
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
      assert.equal(app.openPaths.mock.callCount(), 0);
    });

    it("reactivates a macOS spec application before restoring its window and page focus", async function (t) {
      const order = [];
      const focusApplication = t.mock.method(electron.app, "focus", () => {
        order.push("application");
      });
      w1.isSpec = true;
      w1.focus.mock.resetCalls();
      w1.focus.mock.mockImplementation(() => {
        order.push("window");
      });
      w1.browserWindow.webContents.focus = t.mock.fn(() => {
        order.push("page");
      });
      const event = { sender: w1.browserWindow.webContents };

      await LumineApplication.handleWindowAction(event, "focus");
      assert.equal(focusApplication.mock.callCount() > 0, process.platform === "darwin");
      if (process.platform === "darwin") {
        assert.deepEqual(
          focusApplication.mock.calls.map((call) => call.arguments),
          [[{ steal: true }]],
        );
        assert.deepEqual(order, ["application", "window", "page"]);
      }
      assert.equal(w1.focus.mock.callCount(), 1);
      assert.equal(w1.browserWindow.webContents.focus.mock.callCount(), 1);

      focusApplication.mock.resetCalls();
      w1.isSpec = false;
      await LumineApplication.handleWindowAction(event, "focus");
      assert.equal(focusApplication.mock.callCount(), 0);
    });

    it("handles allowlisted window state and lifecycle operations for the originating window", async function (t) {
      const window = w1.browserWindow;
      const contents = window.webContents;
      window.getPosition = () => [10, 20];
      window.getSize = () => [800, 600];
      const bounds = [];
      for (const method of ["setSize", "setPosition", "center"])
        window[method] = (...args) => {
          bounds.push([method, ...args]);
        };
      w1.windowState = {
        boundsChanged: () => {
          bounds.push("changed");
        },
      };
      window.hide = t.mock.fn();
      window.isMaximized = () => true;
      window.isFullScreen = () => false;
      window.isVisible = () => true;
      window.setSheetOffset = t.mock.fn();
      contents.focus = t.mock.fn();
      contents.downloadURL = t.mock.fn();
      contents.openDevTools = t.mock.fn();
      contents.closeDevTools = t.mock.fn();
      contents.toggleDevTools = t.mock.fn();
      w1.unmaximize = t.mock.fn();
      w1.setFullScreen = t.mock.fn();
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

      for (const [method, ...args] of [
        ["setSize", 900, 700],
        ["setPosition", 30, 40],
        ["center"],
      ]) {
        await LumineApplication.handleWindowAction(event, method, ...args);
        assert.deepEqual(bounds.splice(0), [[method, ...args], "changed"]);
      }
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

      assert.ok(w1.focus.mock.callCount() > 0);
      assert.equal(contents.focus.mock.callCount(), 1);
      assert.equal(window.hide.mock.callCount(), 1);
      assert.equal(w1.minimize.mock.callCount(), 1);
      assert.equal(w1.maximize.mock.callCount(), 1);
      assert.equal(w1.unmaximize.mock.callCount(), 1);
      assert.ok(
        w1.setFullScreen.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [true])),
      );
      assert.ok(
        contents.downloadURL.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["https://example.test/a"]),
        ),
      );
      assert.equal(window.setSheetOffset.mock.callCount() > 0, process.platform === "darwin");
      if (process.platform === "darwin") {
        assert.ok(
          window.setSheetOffset.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [28])),
        );
      }
      assert.equal(contents.openDevTools.mock.callCount(), 1);
      assert.equal(contents.closeDevTools.mock.callCount(), 1);
      assert.equal(contents.toggleDevTools.mock.callCount(), 1);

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

    it("shows an open dialog owned by the originating window", async function (t) {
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
      const showOpenDialog = t.mock.method(electron.dialog, "showOpenDialog", async () => result);
      const event = { sender: w1.browserWindow.webContents };

      assert.deepEqual(
        await LumineApplication.handleWindowAction(event, "showOpenDialog", options),
        result,
      );
      assert.deepEqual(
        showOpenDialog.mock.calls.map((call) => call.arguments),
        [[w1.browserWindow, options]],
      );

      for (const invalidOptions of [undefined, null, [], "open"]) {
        await assert.rejects(
          LumineApplication.handleWindowAction(event, "showOpenDialog", invalidOptions),
          /Open dialog options must be an object/,
        );
      }
      assert.equal(showOpenDialog.mock.callCount(), 1);
    });

    it("allows save prompts before the unload commit and refuses new dialogs afterwards", async function (t) {
      const showOpenDialog = t.mock.method(electron.dialog, "showOpenDialog", async () => ({
        canceled: true,
        filePaths: [],
      }));
      const showMessageBox = t.mock.method(electron.dialog, "showMessageBox", async () => ({
        response: 1,
      }));
      w1.showSaveDialog = t.mock.fn(async () => ({ canceled: true }));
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
      assert.strictEqual(showOpenDialog.mock.callCount(), 2);
      assert.equal(w1.showSaveDialog.mock.callCount(), 1);
      assert.equal(showMessageBox.mock.callCount(), 1);

      w1.unloadRequest.committed = true;
      for (const request of requests) {
        try {
          await LumineApplication.handleWindowAction(event, ...request);
          assert.fail("a committed unload must refuse another dialog");
        } catch (error) {
          assert.strictEqual(error.code, "ABORT_ERR");
        }
      }
      assert.strictEqual(showOpenDialog.mock.callCount(), 2);
      assert.equal(w1.showSaveDialog.mock.callCount(), 1);
      assert.equal(showMessageBox.mock.callCount(), 1);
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

    it("strictly validates and routes macOS application-menu updates", async function (t) {
      const originalApplicationMenu = app.applicationMenu;
      const applicationMenu = { update: t.mock.fn() };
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
        assert.ok(
          applicationMenu.update.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [w1.browserWindow, template]),
          ),
        );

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

      assert.ok(
        w0.sendToRenderer.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["window-event", "tabs:item-dropped", payload]),
        ),
      );
      assert.equal(w1.sendToRenderer.mock.callCount(), 0);
      assert.ok(
        w2.sendToRenderer.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["window-event", "tabs:item-dropped", payload]),
        ),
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

    it("launches applications only for a registered sender and preserves the shell IPC result shape", async function (t) {
      const event = { sender: w1.browserWindow.webContents };
      const executablePath = path.resolve("applications", "GUI application.exe");
      const args = ["a file & more.gra", "%PATH%"];
      const options = { cwd: path.resolve("project with spaces") };
      const launch = t.mock.method(applicationLauncher, "openApplication", async () => 123);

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
      assert.ok(
        launch.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [executablePath, args, options]),
        ),
      );

      const error = Object.assign(new Error("Executable is missing"), { code: "ENOENT" });
      launch.mock.mockImplementation(async () => {
        throw error;
      });
      assert.deepEqual(
        await LumineApplication.handleAppAction(event, "openApplication", executablePath),
        { outcome: "failure", error: { message: error.message, code: "ENOENT" } },
      );

      launch.mock.resetCalls();
      await assert.rejects(
        LumineApplication.handleAppAction({ sender: {} }, "openApplication", executablePath),
      );
      assert.equal(launch.mock.callCount(), 0);
    });

    it("returns shell IPC result envelopes for successful and failed operations", async function (t) {
      const event = { sender: w1.browserWindow.webContents };
      const filePath = scenario.convertEditorPath("a/1.md");
      const openPath = t.mock.method(electron.shell, "openPath", async () => "");
      const openError = Object.assign(new Error("could not open"), { code: "OPEN_FAILED" });
      const openExternal = t.mock.method(electron.shell, "openExternal", async () => {
        throw openError;
      });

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
      assert.ok(openPath.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [filePath])));
      assert.ok(
        openExternal.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["https://example.test/"]),
        ),
      );
    });

    it("allows only canonical HTTP, HTTPS, and mailto external URLs", async function (t) {
      const event = { sender: w1.browserWindow.webContents };
      const openExternal = t.mock.method(electron.shell, "openExternal", async () => {});

      for (const [input, expected] of [
        ["http://example.test", "http://example.test/"],
        ["HTTPS://example.test/path", "https://example.test/path"],
        ["mailto:issues@example.com", "mailto:issues@example.com"],
      ]) {
        assert.deepEqual(await LumineApplication.handleAppAction(event, "openExternal", input), {
          outcome: "success",
          result: undefined,
        });
        assert.ok(
          openExternal.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [expected])),
        );
        openExternal.mock.resetCalls();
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
        assert.equal(openExternal.mock.callCount(), 0);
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

    it("reports an automatic settings write failure without leaving an unhandled rejection", async function (t) {
      const error = new Error("Cannot save settings");
      const update = t.mock.method(app.configFile, "update", async () => {
        throw error;
      });
      const report = t.mock.method(console, "error", () => {});
      const settings = { "*": { example: true } };

      await app.config.saveCallback(settings);

      assert.deepEqual(
        update.mock.calls.map((call) => call.arguments),
        [[settings]],
      );
      assert.deepEqual(
        report.mock.calls.map((call) => call.arguments),
        [["Failed to save user settings", error]],
      );
    });

    // This is the IPC message used to handle:
    // * application:reopen-project
    // * choosing "open in new window" when adding a folder that has previously saved state
    // * drag and drop
    // * deprecated call links in deprecation-cop
    // * other direct callers of `lumine.application.openWindow()`
    it('"open" opens a fixed path by the standard opening rules', async function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w1);

      electron.ipcMain.emit(
        "open",
        {},
        {
          pathsToOpen: [scenario.convertEditorPath("a/1.md")],
          windowStateId: crypto.randomUUID(),
          windowGeometryId: w1.windowGeometryId,
        },
      );
      await app.openPaths.mock.calls.at(-1).result;
      assert.equal(
        Object.hasOwn(app.openPaths.mock.calls.at(-1).arguments[0], "windowStateId"),
        false,
      );
      assert.equal(
        Object.hasOwn(app.openPaths.mock.calls.at(-1).arguments[0], "windowGeometryId"),
        false,
      );
      scenario.assert("[a 1.md] [_ _] [b _]");

      electron.ipcMain.emit("open", {}, { pathsToOpen: [scenario.convertRootPath("c")] });
      await app.openPaths.mock.calls.at(-1).result;
      scenario.assert("[a 1.md] [c _] [b _]");

      electron.ipcMain.emit(
        "open",
        {},
        { pathsToOpen: [scenario.convertRootPath("d")], here: true },
      );
      await app.openPaths.mock.calls.at(-1).result;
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

        const opened = await app.openPaths.mock.calls.at(-1).result;
        assert.equal(app.openPaths.mock.callCount(), 1);
        assert.deepEqual(app.openPaths.mock.calls.at(-1).arguments[0].pathsToOpen, [null]);
        assert.equal(app.openPaths.mock.calls.at(-1).arguments[0].newWindow, true);
        assert.strictEqual(opened, scenario.getWindow(3));
        assert.equal(opened.devMode, true);
        assert.strictEqual(opened.loadSettings.resourcePath, app.devResourcePath);
        assert.strictEqual(
          opened.loadSettings.windowInitializationScript,
          require.resolve("../../src/app/renderer/initialize-window"),
        );
        assert.notStrictEqual(opened.windowStateId, suppliedWindowStateId);
        assert.notStrictEqual(opened.windowGeometryId, w1.windowGeometryId);
        scenario.assert("[a _] [_ _] [b _] [_ _]");
      });
    }

    it('"open" derives development mode for a rootless window from the environment', async function () {
      process.env.LUMINE_DEV_MODE = "1";
      electron.ipcMain.emit("open", {}, { pathsToOpen: [], newWindow: true });

      const opened = await app.openPaths.mock.calls.at(-1).result;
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
      await app.openPaths.mock.calls.at(-1).result;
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
      await app.openPaths.mock.calls.at(-1).result;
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
      const destination = await app.openPaths.mock.calls.at(-1).result;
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

    it('"open" without any option open the prompt for selecting a path', function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w1);

      electron.ipcMain.emit("open", {});
      assert.strictEqual(app.promptForPath.mock.calls.at(-1).arguments[0], "all");
    });

    it('"open-chosen-any" opens a file in the sending window', async function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w2);

      electron.ipcMain.emit("open-chosen-any", {}, scenario.convertEditorPath("a/1.md"));
      await app.promptForPath.mock.calls.at(-1).result;
      assert.equal(app.openPaths.mock.callCount(), 1);
      scenario.assert("[a _] [_ _] [b 1.md]");

      assert.ok(app.promptForPath.mock.callCount() > 0);
      assert.strictEqual(app.promptForPath.mock.calls.at(-1).arguments[0], "all");
    });

    it('"open-chosen-any" opens a directory by the standard opening rules', async function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w1);

      // An unknown folder claims an empty window, then a new one. An existing root reuses its window.
      for (const [root, layout] of [
        ["c", "[a _] [c _] [b _]"],
        ["d", "[a _] [c _] [b _] [d _]"],
        ["a", "[a _] [c _] [b _] [d _]"],
      ]) {
        const previous = app.promptForPath.mock.callCount();
        electron.ipcMain.emit("open-chosen-any", {}, scenario.convertRootPath(root));
        assert.equal(app.promptForPath.mock.callCount(), previous + 1);
        const prompt = app.promptForPath.mock.calls.at(-1);
        assert.equal(prompt.arguments[0], "all");
        await prompt.result;
        assert.equal(app.openPaths.mock.callCount(), previous + 1);
        scenario.assert(layout);
      }
    });

    it('"open-chosen-file" opens a file chooser and opens the chosen file in the sending window', async function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w0);

      electron.ipcMain.emit("open-chosen-file", {}, scenario.convertEditorPath("b/2.md"));
      await app.promptForPath.mock.calls.at(-1).result;
      scenario.assert("[a 2.md] [_ _] [b _]");

      assert.ok(app.promptForPath.mock.callCount() > 0);
      assert.strictEqual(app.promptForPath.mock.calls.at(-1).arguments[0], "file");
    });

    it('"open-chosen-folder" opens a directory chooser and opens the chosen directory', async function (t) {
      t.mock.method(app, "lumineWindowForEvent", () => w0);

      electron.ipcMain.emit("open-chosen-folder", {}, scenario.convertRootPath("c"));
      await app.promptForPath.mock.calls.at(-1).result;
      scenario.assert("[a _] [c _] [b _]");

      assert.ok(app.promptForPath.mock.callCount() > 0);
      assert.strictEqual(app.promptForPath.mock.calls.at(-1).arguments[0], "folder");
    });
  });
});
