const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const sinon = require("sinon").createSandbox();
const { BrowserWindow, dialog, webContents } = require("electron");
const LumineWindow = require("../../src/lumine-window");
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
  describe("sendToRenderer", function () {
    it("relays window state events to the renderer", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      w.browserWindow.emit("focus");
      w.browserWindow.emit("blur");

      assert.deepEqual(w.browserWindow.sent, [["did-focus-window"], ["did-blur-window"]]);
    });

    it("drops messages once the window or its renderer is gone", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.browserWindow.destroy();

      w.browserWindow.emit("focus");
      w.browserWindow.emit("blur");
      w.sendMessage("some-message");

      assert.equal(w.browserWindow.sent.length, 0);
    });

    // The window and its webContents both outlive the renderer's main frame, so
    // these two are the only signal that there is nothing left to send to.
    it("drops messages once the main frame is disposed", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.browserWindow.webContents.mainFrame.destroyed = true;

      w.browserWindow.emit("blur");
      w.sendMessage("some-message");

      assert.equal(w.browserWindow.sent.length, 0);
    });

    // A crashed-then-reloaded renderer (Windows hibernation resume does this)
    // can leave the live page's main-frame wrapper flagged `detached` for the
    // rest of the session. That flag must never gate sending: trusting it
    // silently voids every main→renderer message for an otherwise healthy
    // window — the whole File menu, drag-and-drop, and the Open dialog.
    it("still delivers messages when the main frame is merely detached", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.browserWindow.webContents.mainFrame.detached = true;

      w.sendMessage("some-message");

      assert.deepEqual(w.browserWindow.sent, [["message", "some-message", undefined]]);
    });
  });

  describe("render-process-gone", function () {
    let showMessageBox;

    beforeEach(function () {
      showMessageBox = sinon.stub(dialog, "showMessageBox").resolves({ response: 2 });
    });

    function goneWith(w, reason, exitCode = 0) {
      w.browserWindow.webContents.emit("render-process-gone", {}, { reason, exitCode });
      // The handler is async; let its first awaits settle.
      return new Promise((resolve) => setImmediate(resolve));
    }

    // Electron reports an ordinary renderer exit here too. Treating those as
    // crashes is what makes "The editor has crashed" appear on a normal quit
    // or restart.
    it("stays quiet when the renderer merely exited or was killed", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      await goneWith(w, "clean-exit");
      await goneWith(w, "killed");

      assert.equal(showMessageBox.called, false);
      assert.equal(service.didCrashWindow.called, false);
    });

    it("does not fail a headless run for an ordinary renderer departure", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        headless: true,
      });

      await goneWith(w, "clean-exit");
      await goneWith(w, "killed");

      assert.equal(app.exit.called, false);
      assert.equal(showMessageBox.called, false);
      assert.equal(service.didCrashWindow.called, false);
    });

    it("fails a headless run when its renderer crashes", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        headless: true,
      });

      await goneWith(w, "crashed", 133);

      assert.equal(app.exit.calledOnceWithExactly(100), true);
      assert.equal(showMessageBox.called, false);
      assert.equal(service.didCrashWindow.called, false);
    });

    it("reports a real crash", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      await goneWith(w, "crashed", 133);

      assert.equal(service.didCrashWindow.calledWith(w.browserWindow), true);
      assert.equal(showMessageBox.calledOnce, true);
      const { message, detail } = showMessageBox.firstCall.args[1];
      assert.strictEqual(message, "The editor has crashed");
      // The reason and exit code are the whole diagnosis for a crash that
      // leaves no dump, so they belong in front of the user.
      assert.ok(detail.includes("crashed"));
      assert.ok(detail.includes("133"));
    });

    it("does not interrupt a window that is already unloading", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        headless: true,
      });
      w.unloading = true;

      await goneWith(w, "crashed", 1);

      assert.equal(app.exit.called, false);
      assert.equal(showMessageBox.called, false);
    });

    it("does not interrupt a quit in progress", async function () {
      app.quitting = true;
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        headless: true,
      });

      await goneWith(w, "crashed", 1);

      assert.equal(app.exit.called, false);
      assert.equal(showMessageBox.called, false);
    });
  });

  describe("reload", function () {
    // A reload unloads exactly like a close does, deactivation included, so a
    // package tears down while the environment it is tearing down from is still
    // whole. `Environment` bounds the wait so one that never finishes
    // cannot hold the reload.
    it("prepares to unload the same way a close does", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.prepareToUnload = sinon.stub().resolves(true);
      const reload = sinon.spy(w.browserWindow, "reload");
      const send = sinon.spy(w.browserWindow.webContents, "send");

      w.reload();
      await Promise.resolve();

      assert.equal(w.prepareToUnload.calledOnceWithExactly({ reason: "reload" }), true);
      assert.equal(w.browserWindow.behavior.reloaded, true);
      assert.equal(send.calledOnceWithExactly("will-reload-window"), true);
      assert.equal(send.calledBefore(reload), true);
    });

    it("does not mark a reload while the renderer is still deciding whether to unload", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      let resolveUnload;
      w.prepareToUnload = () => new Promise((resolve) => (resolveUnload = resolve));

      w.reload();
      await Promise.resolve();

      assert.deepEqual(w.browserWindow.sent, []);
      assert.equal(w.browserWindow.behavior.reloaded, false);

      resolveUnload(true);
      await Promise.resolve();
      assert.deepEqual(w.browserWindow.sent, [["will-reload-window"]]);
      assert.equal(w.browserWindow.behavior.reloaded, true);
    });

    it("can reload directly when a replacement window failed after unloading", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.prepareToUnload = sinon.stub().resolves(true);

      w.reload({ skipPrepareToUnload: true });
      await Promise.resolve();

      assert.equal(w.prepareToUnload.called, false);
      assert.equal(w.browserWindow.behavior.reloaded, true);
      assert.deepEqual(w.browserWindow.sent, [["will-reload-window"]]);
    });

    it("leaves paths openable when the renderer refuses to unload", async function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.resolveLoadedPromise();
      w.prepareToUnload = sinon.stub().resolves(false);

      await w.reload();
      assert.equal(w.browserWindow.behavior.reloaded, false);
      assert.equal(
        w.browserWindow.sent.some(([channel]) => channel === "will-reload-window"),
        false,
      );

      // A refused reload must not swap in a fresh loaded promise: nothing but a
      // `window:loaded` event can settle one, so leaving it pending wedges every
      // path that opens a location in this window.
      const outcome = await Promise.race([
        w.openPath(path.join("/", "some", "file")).then(() => "opened"),
        new Promise((resolve) => setImmediate(() => resolve("hung"))),
      ]);

      assert.equal(outcome, "opened");
      assert.equal(w.browserWindow.sent.at(-1)[1], "open-locations");
    });
  });

  describe("isWebViewFocused", function () {
    it("returns false when no web contents are focused", function () {
      sinon.stub(webContents, "getFocusedWebContents").returns(null);

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      assert.equal(w.isWebViewFocused(), false);
    });

    it("returns true when this window's web contents are focused", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      sinon.stub(webContents, "getFocusedWebContents").returns(w.browserWindow.webContents);

      assert.equal(w.isWebViewFocused(), true);
    });

    it("returns true when a webview owned by this window is focused", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      const focusedWebContents = {
        hostWebContents: w.browserWindow.webContents,
      };
      sinon.stub(webContents, "getFocusedWebContents").returns(focusedWebContents);

      assert.equal(w.isWebViewFocused(), true);
    });

    it("returns false when another window owns the focused web contents", function () {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      const otherWindow = new StubBrowserWindow({});
      const focusedWebContents = otherWindow.webContents;
      sinon.stub(webContents, "getFocusedWebContents").returns(focusedWebContents);
      sinon.stub(BrowserWindow, "fromWebContents").returns(otherWindow);

      assert.equal(w.isWebViewFocused(), false);
    });
  });
});
