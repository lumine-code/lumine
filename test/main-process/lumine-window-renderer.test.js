const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { BrowserWindow, dialog, webContents } = require("electron");
const LumineWindow = require("../../src/app/main/lumine-window");
const { createWindowFixture, StubBrowserWindow } = require("../helpers/window-stubs");

describe("LumineWindow", () => {
  let app, service;

  beforeEach((t) => {
    ({ app, service } = createWindowFixture(t));
  });

  function createWindow(options = {}) {
    return new LumineWindow(app, service, {
      browserWindowConstructor: StubBrowserWindow,
      ...options,
    });
  }

  describe("sendToRenderer", () => {
    it("relays window state events to the renderer", () => {
      const w = createWindow();

      w.browserWindow.emit("focus");
      w.browserWindow.emit("blur");

      assert.deepEqual(w.browserWindow.sent, [["did-focus-window"], ["did-blur-window"]]);
    });

    it("drops messages once the window or its renderer is gone", () => {
      const w = createWindow();
      w.browserWindow.destroy();

      w.browserWindow.emit("focus");
      w.browserWindow.emit("blur");
      w.sendMessage("some-message");

      assert.equal(w.browserWindow.sent.length, 0);
    });

    // The window and its webContents both outlive the renderer's main frame, so
    // these two are the only signal that there is nothing left to send to.
    it("drops messages once the main frame is disposed", () => {
      const w = createWindow();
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
    it("still delivers messages when the main frame is merely detached", () => {
      const w = createWindow();
      w.browserWindow.webContents.mainFrame.detached = true;

      w.sendMessage("some-message");

      assert.deepEqual(w.browserWindow.sent, [["message", "some-message", undefined]]);
    });
  });

  describe("render-process-gone", () => {
    let showMessageBox;

    beforeEach((t) => {
      showMessageBox = t.mock.method(dialog, "showMessageBox", async () => ({ response: 2 }));
    });

    function goneWith(w, reason, exitCode = 0) {
      w.browserWindow.webContents.emit("render-process-gone", {}, { reason, exitCode });
      // The handler is async; let its first awaits settle.
      return new Promise((resolve) => setImmediate(resolve));
    }

    // Electron reports an ordinary renderer exit here too. Treating those as
    // crashes is what makes "The editor has crashed" appear on a normal quit
    // or restart.
    it("stays quiet when the renderer merely exited or was killed", async () => {
      const w = createWindow();

      await goneWith(w, "clean-exit");
      await goneWith(w, "killed");

      assert.equal(showMessageBox.mock.callCount(), 0);
      assert.equal(service.didCrashWindow.mock.callCount(), 0);
    });

    it("does not fail a headless run for an ordinary renderer departure", async () => {
      const w = createWindow({ headless: true });

      await goneWith(w, "clean-exit");
      await goneWith(w, "killed");

      assert.equal(app.exit.mock.callCount(), 0);
      assert.equal(showMessageBox.mock.callCount(), 0);
      assert.equal(service.didCrashWindow.mock.callCount(), 0);
    });

    it("fails a headless run when its renderer crashes", async () => {
      const w = createWindow({ headless: true });

      await goneWith(w, "crashed", 133);

      assert.deepEqual(
        app.exit.mock.calls.map((call) => call.arguments),
        [[100]],
      );
      assert.equal(showMessageBox.mock.callCount(), 0);
      assert.equal(service.didCrashWindow.mock.callCount(), 0);
    });

    it("reports a real crash", async () => {
      const w = createWindow();

      await goneWith(w, "crashed", 133);

      assert.ok(
        service.didCrashWindow.mock.calls.some((call) => call.arguments[0] === w.browserWindow),
      );
      assert.equal(showMessageBox.mock.callCount(), 1);
      const { message, detail } = showMessageBox.mock.calls[0].arguments[1];
      assert.equal(message, "The editor has crashed");
      // The reason and exit code are the whole diagnosis for a crash that
      // leaves no dump, so they belong in front of the user.
      assert.ok(detail.includes("crashed"));
      assert.ok(detail.includes("133"));
    });

    it("does not interrupt a window that is already unloading", async () => {
      const w = createWindow({ headless: true });
      w.unloading = true;

      await goneWith(w, "crashed", 1);

      assert.equal(app.exit.mock.callCount(), 0);
      assert.equal(showMessageBox.mock.callCount(), 0);
    });

    it("does not interrupt a quit in progress", async () => {
      app.quitting = true;
      const w = createWindow({ headless: true });

      await goneWith(w, "crashed", 1);

      assert.equal(app.exit.mock.callCount(), 0);
      assert.equal(showMessageBox.mock.callCount(), 0);
    });
  });

  describe("reload", () => {
    // A reload unloads exactly like a close does, deactivation included, so a
    // package tears down while the environment it is tearing down from is still
    // whole. `Environment` bounds the wait so one that never finishes
    // cannot hold the reload.
    it("prepares to unload the same way a close does", async (t) => {
      const w = createWindow();
      const prepare = t.mock.method(w, "prepareToUnload", async () => true);
      const reload = w.browserWindow.reload.bind(w.browserWindow);
      let messagesAtReload;
      t.mock.method(w.browserWindow, "reload", () => {
        messagesAtReload = w.browserWindow.sent.slice();
        reload();
      });

      const reloading = w.reload();
      await Promise.resolve();

      assert.deepEqual(
        prepare.mock.calls.map((call) => call.arguments),
        [[{ reason: "reload" }]],
      );
      assert.equal(w.browserWindow.behavior.reloaded, true);
      assert.deepEqual(messagesAtReload, [["will-reload-window"]]);
      assert.deepEqual(w.browserWindow.sent, messagesAtReload);
      w.browserWindow.emit("window:loaded");
      await reloading;
    });

    it("does not mark a reload while the renderer is still deciding whether to unload", async () => {
      const w = createWindow();
      const decision = Promise.withResolvers();
      w.prepareToUnload = () => decision.promise;

      const reloading = w.reload();
      await Promise.resolve();

      assert.deepEqual(w.browserWindow.sent, []);
      assert.equal(w.browserWindow.behavior.reloaded, false);

      decision.resolve(true);
      await Promise.resolve();
      assert.deepEqual(w.browserWindow.sent, [["will-reload-window"]]);
      assert.equal(w.browserWindow.behavior.reloaded, true);
      w.browserWindow.emit("window:loaded");
      await reloading;
    });

    it("can reload directly when a replacement window failed after unloading", async (t) => {
      const w = createWindow();
      const prepare = t.mock.method(w, "prepareToUnload", async () => true);

      const reloading = w.reload({ skipPrepareToUnload: true });
      await Promise.resolve();

      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(w.browserWindow.behavior.reloaded, true);
      assert.deepEqual(w.browserWindow.sent, [["will-reload-window"]]);
      w.browserWindow.emit("window:loaded");
      await reloading;
    });

    it("leaves paths openable when the renderer refuses to unload", async (t) => {
      const w = createWindow();
      w.resolveLoadedPromise();
      t.mock.method(w, "prepareToUnload", async () => false);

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

  describe("isWebViewFocused", () => {
    it("returns false when no web contents are focused", (t) => {
      t.mock.method(webContents, "getFocusedWebContents", () => null);

      const w = createWindow();

      assert.equal(w.isWebViewFocused(), false);
    });

    it("returns true when this window's web contents are focused", (t) => {
      const w = createWindow();
      t.mock.method(webContents, "getFocusedWebContents", () => w.browserWindow.webContents);

      assert.equal(w.isWebViewFocused(), true);
    });

    it("returns true when a webview owned by this window is focused", (t) => {
      const w = createWindow();
      const focusedWebContents = {
        hostWebContents: w.browserWindow.webContents,
      };
      t.mock.method(webContents, "getFocusedWebContents", () => focusedWebContents);

      assert.equal(w.isWebViewFocused(), true);
    });

    it("returns false when another window owns the focused web contents", (t) => {
      const w = createWindow();
      const otherWindow = new StubBrowserWindow({});
      const focusedWebContents = otherWindow.webContents;
      t.mock.method(webContents, "getFocusedWebContents", () => focusedWebContents);
      t.mock.method(BrowserWindow, "fromWebContents", () => otherWindow);

      assert.equal(w.isWebViewFocused(), false);
    });
  });
});
