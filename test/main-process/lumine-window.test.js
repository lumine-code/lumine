const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { EventEmitter } = require("events");
const sinon = require("sinon").createSandbox();
const { ipcMain } = require("electron");
const LumineWindow = require("../../src/lumine-window");
const windowZoom = require("../../src/window-zoom");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const {
  StubApplication,
  StubRecoveryService,
  StubBrowserWindow,
} = require("../helpers/window-stubs");

describe("LumineWindow", function () {
  let app, service;

  beforeEach(function () {
    app = new StubApplication(sinon);
    service = new StubRecoveryService(sinon);
  });

  afterEach(async function () {
    try {
      app.taskProgress.dispose();
      await app.fileWatchService.close();
    } finally {
      sinon.restore();
    }
  });
  it("starts new and reopened windows at the configured fractional global zoom", async function () {
    app.config["core.zoomFactor"] = 1.25;
    const settings = {
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    };
    const first = new LumineWindow(app, service, settings);
    assert.strictEqual(first.browserWindow.options.webPreferences.zoomMode, "isolated");
    assert.strictEqual(first.browserWindow.options.webPreferences.zoomFactor, 1.25);
    first.browserWindow.webContents.setZoomFactor(3.25);
    first.browserWindow.emit("closed");
    await first.closedPromise;
    const reopened = new LumineWindow(app, service, {
      ...settings,
      windowStateId: first.windowStateId,
    });
    try {
      assert.strictEqual(reopened.windowStateId, first.windowStateId);
      assert.strictEqual(reopened.browserWindow.webContents.getZoomFactor(), 1.25);
    } finally {
      reopened.browserWindow.emit("closed");
      await reopened.closedPromise;
    }
  });

  it("keeps spec windows at the schema default instead of the user's zoom", async function () {
    app.config["core.zoomFactor"] = 1.25;
    const window = new LumineWindow(app, service, {
      isSpec: true,
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    });
    try {
      assert.strictEqual(window.browserWindow.options.webPreferences.zoomFactor, 1);
      window.applyDefaultZoomFactor(2);
      assert.strictEqual(window.browserWindow.webContents.getZoomFactor(), 1);
    } finally {
      window.browserWindow.emit("closed");
      await window.closedPromise;
    }
  });

  it("forwards applied zoom changes and removes its native subscription when closed", async function () {
    const window = new LumineWindow(app, service, {
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    });
    const contents = window.browserWindow.webContents;
    try {
      windowZoom.zoomIn(contents);
      window.applyDefaultZoomFactor(1.25);
      window.applyDefaultZoomFactor(1.25);
      windowZoom.resetZoom(contents, 1);
      assert.deepEqual(
        window.browserWindow.sent.filter(([channel]) => channel === "did-change-zoom-factor"),
        [
          ["did-change-zoom-factor", 1.05],
          ["did-change-zoom-factor", 1.25],
          ["did-change-zoom-factor", 1],
        ],
      );
      assert.strictEqual(contents.listenerCount("lumine-did-change-zoom-factor"), 1);
    } finally {
      window.browserWindow.emit("closed");
      await window.closedPromise;
    }
    assert.strictEqual(contents.listenerCount("lumine-did-change-zoom-factor"), 0);
    const messageCount = window.browserWindow.sent.length;
    contents.emit("lumine-did-change-zoom-factor", 2);
    assert.strictEqual(window.browserWindow.sent.length, messageCount);
  });

  it("publishes global zoom changes as applied pairs including a default-only change", async function () {
    const window = new LumineWindow(app, service, {
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    });
    try {
      app.config["core.zoomFactor"] = 1.2;
      window.applyDefaultZoomFactor(1.2);
      windowZoom.zoomIn(window.browserWindow.webContents);
      app.config["core.zoomFactor"] = 1.25;
      window.applyDefaultZoomFactor(1.25);
      window.applyDefaultZoomFactor(1.25);
      assert.deepEqual(
        window.browserWindow.sent.filter(([channel]) => channel === "did-change-zoom-state"),
        [
          ["did-change-zoom-state", { factor: 1.2, defaultFactor: 1.2 }],
          ["did-change-zoom-state", { factor: 1.25, defaultFactor: 1.2 }],
          ["did-change-zoom-state", { factor: 1.25, defaultFactor: 1.25 }],
        ],
      );
      assert.strictEqual(
        window.browserWindow.sent.filter(([channel]) => channel === "did-change-zoom-factor")
          .length,
        2,
      );
    } finally {
      window.browserWindow.emit("closed");
      await window.closedPromise;
    }
  });

  it("applies a changed global default to the main and every live auxiliary presentation", async function () {
    const window = new LumineWindow(app, service, {
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    });
    let childFactor = 0.9;
    window.auxiliaryWindowBroker.windows.set(-1, {
      window: {
        isDestroyed: () => false,
        webContents: Object.assign(new EventEmitter(), {
          setZoomFactor: (value) => {
            childFactor = value;
          },
          getZoomFactor: () => childFactor,
        }),
      },
    });
    window.auxiliaryWindowBroker.windows.set(-2, {
      window: {
        isDestroyed: () => true,
        get webContents() {
          return assert.fail("A destroyed presentation must not receive the new zoom");
        },
      },
    });
    try {
      window.browserWindow.webContents.setZoomFactor(3);
      window.applyDefaultZoomFactor(0.75);
      assert.strictEqual(window.browserWindow.webContents.getZoomFactor(), 0.75);
      assert.strictEqual(childFactor, 0.75);
    } finally {
      window.auxiliaryWindowBroker.windows.clear();
      window.browserWindow.emit("closed");
      await window.closedPromise;
    }
  });

  it("retires native frame keyboard listeners when its window closes", async function () {
    const window = new LumineWindow(app, service, {
      browserWindowConstructor: StubBrowserWindow,
      resourcePath: path.resolve(__dirname, "../.."),
    });
    assert.strictEqual(window.browserWindow.webContents.listenerCount("before-input-event"), 1);
    window.browserWindow.emit("closed");
    await window.closedPromise;
    assert.strictEqual(window.browserWindow.webContents.listenerCount("before-input-event"), 0);
  });

  if (process.platform === "win32") {
    it("forwards native caption presses without consuming the window message", async function () {
      class NativeBrowserWindow extends StubBrowserWindow {
        constructor(options) {
          super(options);
          this.hooks = new Map();
        }
        isWindowMessageHooked(message) {
          return this.hooks.has(message);
        }
        hookWindowMessage(message, callback) {
          this.hooks.set(message, callback);
        }
        unhookWindowMessage(message) {
          this.hooks.delete(message);
        }
      }
      const window = new LumineWindow(app, service, {
        browserWindowConstructor: NativeBrowserWindow,
        resourcePath: path.resolve(__dirname, "../.."),
      });
      const caption = Buffer.alloc(8);
      caption.writeUInt32LE(2);
      const callback = window.browserWindow.hooks.get(0x00a1);
      assert.equal(callback(caption, Buffer.alloc(8)), undefined);
      assert.deepEqual(window.browserWindow.sent.at(-1), [
        "did-mouse-down-in-window",
        { windowId: window.id },
      ]);
      const mouseDown = Buffer.alloc(8);
      mouseDown.writeUInt32LE(0x0201);
      const point = Buffer.alloc(8);
      point.writeInt16LE(640, 0);
      point.writeInt16LE(24, 2);
      // Chromium can forward the child's caption input without invoking the
      // top-level WM_NCLBUTTONDOWN hook at all.
      assert.equal(window.browserWindow.hooks.get(0x0210)(mouseDown, point), undefined);
      assert.deepEqual(window.browserWindow.sent.at(-1), [
        "did-mouse-down-in-window",
        { windowId: window.id, position: { x: 640, y: 24 } },
      ]);
      window.browserWindow.emit("closed");
      await window.closedPromise;
      const count = window.browserWindow.sent.length;
      callback(caption, Buffer.alloc(8));
      assert.strictEqual(window.browserWindow.sent.length, count);
      assert.strictEqual(window.browserWindow.hooks.size, 0);
    });
  }

  describe("committed unload handshake", function () {
    let window;
    const reply = (
      result,
      id = window.unloadRequest.id,
      sender = window.browserWindow.webContents,
    ) => ipcMain.emit("did-prepare-to-unload", { sender }, { id, approved: result });

    beforeEach(() => {
      window = new LumineWindow(app, service, { browserWindowConstructor: StubBrowserWindow });
      window.browserWindow.hide = sinon.spy();
      window.browserWindow.close = sinon.spy();
    });
    afterEach(() => window.browserWindow.emit("closed"));

    it("shares one request and lets close supersede a pending reload", async () => {
      const preparing = window.prepareToUnload({ reason: "reload" });
      const id = window.unloadRequest.id;
      assert.equal(window.isClosing(), false);
      assert.strictEqual(window.prepareToUnload({ reason: "close" }), preparing);
      assert.strictEqual(window.prepareToUnload({ reason: "close" }), preparing);
      assert.equal(window.isClosing(), true);
      assert.deepEqual(window.browserWindow.sent, [
        ["prepare-to-unload", { id, reason: "reload" }],
      ]);
      assert.equal(window.browserWindow.hide.called, false);
      reply(false);
      assert.equal(await preparing, false);
      assert.equal(window.isClosing(), false);
      const retry = window.prepareToUnload({ reason: "close" });
      assert.notEqual(window.unloadRequest.id, id);
      reply(true);
      assert.equal(await retry, true);
    });

    it("ignores stale or foreign replies and hides all presentations only after commit", async () => {
      const preparing = window.prepareToUnload({ reason: "close" });
      const id = window.unloadRequest.id;
      const hideChildren = sinon.spy(window.auxiliaryWindowBroker, "hide");
      reply(true, "stale");
      reply(true, id, {});
      assert.equal(window.unloadApproved, false);
      assert.throws(() => window.commitUnload("stale"), /no longer active/);
      window.commitUnload(id);
      assert.equal(window.closeCommitted, true);
      assert.equal(window.browserWindow.hide.calledOnce, true);
      assert.equal(hideChildren.calledOnce, true);
      reply(false);
      assert.equal(await preparing, true);
    });

    for (const reason of ["reload", "replace"]) {
      it(`keeps the native window present for ${reason}`, async () => {
        const preparing = window.prepareToUnload({ reason });
        window.commitUnload(window.unloadRequest.id);
        assert.equal(window.browserWindow.hide.called, false);
        assert.equal(window.isClosing(), false);
        reply(true);
        assert.equal(await preparing, true);
      });
    }

    it("vetoes repeated native close events until preparation approves them", async () => {
      const first = { preventDefault: sinon.spy() };
      const second = { preventDefault: sinon.spy() };
      window.browserWindow.emit("close", first);
      window.commitUnload(window.unloadRequest.id);
      window.browserWindow.emit("close", second);
      assert.equal(first.preventDefault.calledOnce, true);
      assert.equal(second.preventDefault.calledOnce, true);
      assert.equal(window.browserWindow.sent.length, 1);
      assert.equal(window.unloadApproved, false);
      assert.equal(window.browserWindow.close.called, false);
      reply(true);
      await window.lastPrepareToUnloadPromise;
      await Promise.resolve();
      assert.equal(window.browserWindow.close.calledOnce, true);
    });

    it("releases the handshake when the native window closes before its reply", async () => {
      const listeners = ipcMain.listenerCount("did-prepare-to-unload");
      const preparing = window.prepareToUnload({ reason: "close" });
      window.browserWindow.emit("closed");
      assert.equal(await preparing, true);
      assert.equal(ipcMain.listenerCount("did-prepare-to-unload"), listeners);
    });

    it("settles an obsolete preparation when a fresh renderer generation loads", async () => {
      const listeners = ipcMain.listenerCount("did-prepare-to-unload");
      const preparing = window.prepareToUnload({ reason: "close" });
      window.browserWindow.emit("window:loaded");
      assert.equal(await preparing, false);
      assert.equal(window.isClosing(), false);
      assert.equal(window.unloadApproved, false);
      assert.equal(ipcMain.listenerCount("did-prepare-to-unload"), listeners);
    });

    it("does not revive a committed close when a fresh renderer reports loaded", async () => {
      const preparing = window.prepareToUnload({ reason: "close" });
      const loaded = sinon.spy();
      window.on("window:loaded", loaded);
      window.commitUnload(window.unloadRequest.id);
      window.browserWindow.emit("window:loaded");
      assert.equal(window.browserWindow.close.called, false);
      assert.equal(window.unloadApproved, false);
      reply(true);
      assert.equal(await preparing, true);
      await window.getLoadedPromise();
      assert.equal(window.isClosing(), true);
      assert.equal(window.unloadApproved, true);
      assert.equal(window.browserWindow.close.calledOnce, true);
      assert.equal(loaded.called, false);
      for (const action of ["focus", "maximize", "restore"]) {
        window.browserWindow[action] = sinon.spy();
        window[action]();
        assert.equal(window.browserWindow[action].called, false);
      }
    });

    it("delivers queued files and URIs only to the ready replacement renderer after reload", async () => {
      window.resolveLoadedPromise();
      const reload = sinon.spy(window.browserWindow, "reload");
      const reloading = window.reload();
      const repeatedReload = window.reload();
      const locations = [{ pathToOpen: "new-project", isDirectory: true }];
      const opening = window.openLocations(locations);
      const sendingURI = window.sendURIMessage("lumine://settings");
      assert.deepEqual(window.projectRoots, []);
      reply(true);
      await conditionPromise(() => reload.called, "reload navigation");
      assert.deepEqual(window.projectRoots, []);
      assert.equal(
        window.browserWindow.sent.some(
          ([channel]) => channel === "message" || channel === "uri-message",
        ),
        false,
      );
      window.browserWindow.emit("window:loaded");
      assert.equal(await opening, true);
      assert.equal(await sendingURI, true);
      await Promise.all([reloading, repeatedReload]);
      assert.equal(reload.calledOnce, true);
      assert.deepEqual(window.projectRoots, ["new-project"]);
      assert.deepEqual(
        window.browserWindow.sent.filter(
          ([channel, command, detail]) =>
            channel === "message" && command === "open-locations" && detail === locations,
        ),
        [["message", "open-locations", locations]],
      );
      assert.deepEqual(
        window.browserWindow.sent.filter(([channel]) => channel === "uri-message"),
        [["uri-message", "lumine://settings"]],
      );
    });

    it("refuses queued files and URIs when close supersedes their pending reload", async () => {
      window.resolveLoadedPromise();
      const reloading = window.reload();
      const opening = window.openLocations([{ pathToOpen: "new-project", isDirectory: true }]);
      const sendingURI = window.sendURIMessage("lumine://settings");
      window.prepareToUnload({ reason: "close" });
      reply(true);
      assert.equal(await opening, false);
      assert.equal(await sendingURI, false);
      await reloading;
      assert.deepEqual(window.projectRoots, []);
      assert.equal(window.browserWindow.behavior.reloaded, false);
    });

    it("refuses queued files and URIs after accepting replacement by another window", async () => {
      window.resolveLoadedPromise();
      const preparation = window.prepareToUnload({ reason: "replace" });
      const opening = window.openLocations([{ pathToOpen: "new-project", isDirectory: true }]);
      const sendingURI = window.sendURIMessage("lumine://settings");
      reply(true);
      assert.equal(await preparation, true);
      assert.equal(await opening, false);
      assert.equal(await sendingURI, false);
      assert.deepEqual(window.projectRoots, []);
      assert.equal(
        window.browserWindow.sent.some(
          ([channel]) => channel === "message" || channel === "uri-message",
        ),
        false,
      );
    });

    it("delivers queued requests to the existing generation when reload is refused", async () => {
      window.resolveLoadedPromise();
      const preparation = window.prepareToUnload({ reason: "reload" });
      const opening = window.openLocations([{ pathToOpen: "file.js" }]);
      const sendingURI = window.sendURIMessage("lumine://settings");
      reply(false);
      assert.equal(await preparation, false);
      assert.equal(await opening, true);
      assert.equal(await sendingURI, true);
      assert.equal(window.browserWindow.behavior.reloaded, false);
    });

    it("settles queued opens and reload when its new renderer closes before becoming ready", async () => {
      window.resolveLoadedPromise();
      const reloading = window.reload();
      const opening = window.openLocations([{ pathToOpen: "file.js" }]);
      const sendingURI = window.sendURIMessage("lumine://settings");
      reply(true);
      await conditionPromise(() => window.browserWindow.behavior.reloaded, "reload navigation");
      window.browserWindow.destroyed = true;
      window.browserWindow.emit("closed");
      assert.equal(window.isClosing(), true);
      assert.equal(await opening, false);
      assert.equal(await sendingURI, false);
      await reloading;
    });

    it("falls back to beforeunload and then destroys a renderer that remains wedged after commit", async () => {
      const clock = sinon.useFakeTimers();
      const preparing = window.prepareToUnload({ reason: "close" });
      sinon.stub(console, "warn");
      sinon.stub(window.browserWindow, "destroy").callsFake(() => {
        window.browserWindow.destroyed = true;
        window.browserWindow.emit("closed");
      });
      window.commitUnload(window.unloadRequest.id);
      clock.tick(7999);
      assert.equal(window.unloadApproved, false);
      assert.equal(window.browserWindow.close.called, false);
      clock.tick(1);
      assert.equal(window.unloadApproved, true);
      assert.equal(window.browserWindow.close.calledOnce, true);
      assert.equal(window.browserWindow.destroy.called, false);
      clock.tick(2000);
      assert.equal(window.browserWindow.destroy.calledOnce, true);
      assert.equal(await preparing, true);
    });

    it("acknowledges a durable commit and retains its watchdog when hiding presentations fails", async () => {
      const preparing = window.prepareToUnload({ reason: "close" });
      window.browserWindow.hide = sinon.stub().throws(new Error("Native hide failed"));
      sinon.stub(window.auxiliaryWindowBroker, "hide").throws(new Error("Auxiliary hide failed"));
      const report = sinon.stub(console, "error");
      assert.doesNotThrow(() => window.commitUnload(window.unloadRequest.id));
      assert.equal(window.unloadRequest.committed, true);
      assert.notEqual(window.unloadRequest.closeTimer, undefined);
      assert.equal(window.unloadApproved, false);
      assert.equal(report.callCount, 2);
      reply(true);
      assert.equal(await preparing, true);
    });

    it("does not reload when a close supersedes its pending preparation", async () => {
      window.resolveLoadedPromise();
      const reloading = window.reload();
      window.prepareToUnload({ reason: "close" });
      reply(true);
      await reloading;
      assert.equal(window.browserWindow.behavior.reloaded, false);
      assert.equal(
        window.browserWindow.sent.some(([channel]) => channel === "will-reload-window"),
        false,
      );
    });

    it("keeps queued paths attached to a failed navigation's configuration retry", async () => {
      const previousSettings = { ...window.loadSettings };
      const load = sinon.stub(window.browserWindow, "loadURL");
      load.onFirstCall().rejects(new Error("navigation failed"));
      load.onSecondCall().resolves();
      await assert.rejects(
        window.reload({
          skipPrepareToUnload: true,
          loadSettings: { ...previousSettings, devMode: true, resourcePath: "/development" },
        }),
        /navigation failed/,
      );
      const failedGeneration = window.loadedPromise;
      const opening = window.openLocations([{ pathToOpen: "retry.js" }]);
      const retry = window.reload({ skipPrepareToUnload: true, loadSettings: previousSettings });
      assert.strictEqual(window.loadedPromise, failedGeneration);
      window.browserWindow.emit("window:loaded");
      await retry;
      assert.equal(await opening, true);
      assert.strictEqual(window.devMode, previousSettings.devMode);
      assert.equal(load.calledTwice, true);
    });

    it("refuses locations before and after waiting for its renderer when closing", async () => {
      const opening = window.openLocations([{ pathToOpen: "first.js" }]);
      window.prepareToUnload({ reason: "close" });
      assert.equal(await window.openLocations([{ pathToOpen: "second.js" }]), false);
      window.resolveLoadedPromise();
      assert.equal(await opening, false);
      assert.equal(
        window.browserWindow.sent.some(([channel]) => channel === "message"),
        false,
      );
    });
  });
});
