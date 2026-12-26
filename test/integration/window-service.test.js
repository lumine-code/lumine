const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const WindowService = require("../../src/window-service");
const AuxiliaryWindowService = require("../../src/auxiliary-window-service");
const { Disposable } = require("@lumine-code/event-kit");
const getWindowLoadSettings = require("../../src/get-window-load-settings");

describe("WindowService", () => {
  const bootstrapSettings = getWindowLoadSettings();
  let delegate;
  let service;

  beforeEach((t) => {
    getWindowLoadSettings.set({ windowId: 42 });
    delegate = {
      invokeWindow: t.mock.fn((action) => {
        if (action === "isFullScreen") return Promise.resolve(false);
        const zoomResults = {
          getZoomFactor: 1.2,
          getZoomState: { factor: 1.2, defaultFactor: 1.1 },
          zoomIn: 1.3,
          zoomOut: 1.2,
          resetZoom: 1.1,
        };
        if (action in zoomResults) return Promise.resolve(zoomResults[action]);
        return Promise.resolve();
      }),
      broadcastToOtherWindows: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
      onDidReceiveWindowEvent: t.mock.fn(),
      onDidEnterFullScreen: t.mock.fn(),
      onDidLeaveFullScreen: t.mock.fn(),
      onDidMaximizeWindow: t.mock.fn(),
      onDidUnmaximizeWindow: t.mock.fn(),
      onDidFocusWindow: t.mock.fn(),
      onDidBlurWindow: t.mock.fn(),
      onDidChangeZoomFactor: t.mock.fn(),
      onDidChangeZoomState: t.mock.fn(),
      setSheetOffset: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
    };
    service = new WindowService(delegate);
  });

  afterEach(() => getWindowLoadSettings.set(bootstrapSettings));

  it("reads its id synchronously from bootstrap state", () => {
    assert.equal(service.getId(), 42);
  });

  it("exposes the unload phase synchronously without requesting native window state", () => {
    const environment = { unloading: false };
    service = new WindowService(delegate, environment);
    assert.equal(service.isUnloading(), false);
    environment.unloading = true;
    assert.equal(service.isUnloading(), true);
    environment.unloading = false;
    assert.equal(service.isUnloading(), false);
    assert.ok(!(delegate.invokeWindow.mock.callCount() > 0));
  });

  it("maps state, action, dialog, menu, download, and DevTools calls to fixed actions", async () => {
    await service.getState();
    assert.equal(await service.getZoomFactor(), 1.2);
    assert.deepEqual(await service.getZoomState(), { factor: 1.2, defaultFactor: 1.1 });
    assert.equal(await service.zoomIn(), 1.3);
    assert.equal(await service.zoomOut(), 1.2);
    assert.equal(await service.resetZoom(), 1.1);
    await service.getSize();
    await service.setSize(800, 600);
    await service.getPosition();
    await service.setPosition(10, 20);
    await service.center();
    await service.focus();
    await service.show();
    await service.hide();
    await service.close();
    await service.reload();
    await service.minimize();
    await service.maximize();
    await service.unmaximize();
    await service.isMaximized();
    await service.isVisible();
    await service.setFullScreen(true);
    await service.toggleFullScreen();
    await service.pickFolder();
    await service.showOpenDialog({ title: "Open" });
    await service.showSaveDialog({ title: "Save" });
    await service.downloadURL("https://example.test/file");
    await service.getPrimaryDisplayWorkAreaSize();
    await service.setSheetOffset(32);
    await service.openDevTools();
    await service.closeDevTools();
    await service.toggleDevTools();
    await service.executeJavaScriptInDevTools("1 + 1");

    assert.deepEqual(
      delegate.invokeWindow.mock.calls.map((call) => call.arguments),
      [
        ["getState"],
        ["getZoomFactor"],
        ["getZoomState"],
        ["zoomIn"],
        ["zoomOut"],
        ["resetZoom"],
        ["getSize"],
        ["setSize", 800, 600],
        ["getPosition"],
        ["setPosition", 10, 20],
        ["center"],
        ["focus"],
        ["show"],
        ["hide"],
        ["close"],
        ["reload"],
        ["minimize"],
        ["maximize"],
        ["unmaximize"],
        ["isMaximized"],
        ["isVisible"],
        ["setFullScreen", true],
        ["isFullScreen"],
        ["setFullScreen", true],
        ["pickFolder"],
        ["showOpenDialog", { title: "Open" }],
        ["showSaveDialog", { title: "Save" }],
        ["downloadURL", "https://example.test/file"],
        ["getPrimaryDisplayWorkAreaSize"],
        ["openDevTools"],
        ["closeDevTools"],
        ["toggleDevTools"],
        ["executeJavaScriptInDevTools", "1 + 1"],
      ],
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.setSheetOffset.mock.calls,
        [32],
      ),
    );
  });

  it("validates and forwards cross-window events", async (t) => {
    const payload = { sourceWindowId: 42, targetWindowId: 7 };
    await service.broadcast("package:item", payload);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.broadcastToOtherWindows.mock.calls,
        ["package:item", payload],
      ),
    );
    await assert.rejects(service.broadcast("", payload), TypeError);

    const callback = t.mock.fn();
    service.onDidReceive("package:item", callback);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidReceiveWindowEvent.mock.calls,
        ["package:item", callback],
      ),
    );
    assert.throws(() => service.onDidReceive("", callback), TypeError);
  });

  it("forwards every window-state subscription", (t) => {
    const callback = t.mock.fn();
    service.onDidEnterFullScreen(callback);
    service.onDidLeaveFullScreen(callback);
    service.onDidMaximize(callback);
    service.onDidUnmaximize(callback);
    service.onDidFocus(callback);
    service.onDidBlur(callback);
    service.onDidChangeZoomFactor(callback);
    service.onDidChangeZoomState(callback);

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidEnterFullScreen.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidLeaveFullScreen.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidMaximizeWindow.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidUnmaximizeWindow.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidFocusWindow.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidBlurWindow.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidChangeZoomFactor.mock.calls,
        [callback],
      ),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        delegate.onDidChangeZoomState.mock.calls,
        [callback],
      ),
    );
  });
});

describe("AuxiliaryWindowService", () => {
  let delegate, service, emit;

  beforeEach((t) => {
    delegate = {
      onAuxiliaryWindowEvent: (callback) => {
        emit = callback;
        return new Disposable();
      },
      invokeAuxiliaryWindow: t.mock.fn(),
    };
    service = new AuxiliaryWindowService(delegate, { id: -17, state: {} });
  });

  afterEach(() => service.destroy());

  it("observes only its own applied zoom changes and supports disposal", (t) => {
    const callback = t.mock.fn();
    const subscription = service.onDidChangeZoomFactor(callback);
    emit({ id: -18, type: "did-change-zoom-factor", zoomFactor: 1.5 });
    emit({ id: -17, type: "did-change-zoom-factor", zoomFactor: 1.25 });
    assert.deepEqual(
      callback.mock.calls.map((call) => call.arguments),
      [[1.25]],
    );
    subscription.dispose();
    emit({ id: -17, type: "did-change-zoom-factor", zoomFactor: 2 });
    assert.equal(callback.mock.callCount(), 1);
  });

  it("ignores queued zoom changes after its presentation closes", (t) => {
    const callback = t.mock.fn();
    service.onDidChangeZoomFactor(callback);
    service.onDidChangeZoomState(callback);
    emit({ id: -17, type: "closed" });
    emit({ id: -17, type: "did-change-zoom-factor", zoomFactor: 1.25 });
    emit({ id: -17, type: "did-change-zoom-state", zoomState: { factor: 1.25, defaultFactor: 1 } });
    assert.ok(!(callback.mock.callCount() > 0));
  });

  it("observes applied zoom state only for its own presentation and supports disposal", (t) => {
    const callback = t.mock.fn();
    const subscription = service.onDidChangeZoomState(callback);
    emit({ id: -18, type: "did-change-zoom-state", zoomState: { factor: 1.5, defaultFactor: 1 } });
    emit({ id: -17, type: "did-change-zoom-state", zoomState: { factor: 1.25, defaultFactor: 1 } });
    assert.deepEqual(
      callback.mock.calls.map((call) => call.arguments),
      [[{ factor: 1.25, defaultFactor: 1 }]],
    );
    subscription.dispose();
    emit({
      id: -17,
      type: "did-change-zoom-state",
      zoomState: { factor: 1.25, defaultFactor: 1.25 },
    });
    assert.equal(callback.mock.callCount(), 1);
  });

  it("returns zoom results from its own native presentation", async () => {
    delegate.invokeAuxiliaryWindow.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([
        Promise.resolve(1.2),
        Promise.resolve({ factor: 1.2, defaultFactor: 1.1 }),
        Promise.resolve(1.3),
        Promise.resolve(1.2),
        Promise.resolve(1.1),
      ]),
    );
    assert.equal(await service.getZoomFactor(), 1.2);
    assert.deepEqual(await service.getZoomState(), { factor: 1.2, defaultFactor: 1.1 });
    assert.equal(await service.zoomIn(), 1.3);
    assert.equal(await service.zoomOut(), 1.2);
    assert.equal(await service.resetZoom(), 1.1);
    assert.deepEqual(
      delegate.invokeAuxiliaryWindow.mock.calls.map((call) => call.arguments),
      [
        ["invoke", -17, "getZoomFactor"],
        ["invoke", -17, "getZoomState"],
        ["invoke", -17, "zoomIn"],
        ["invoke", -17, "zoomOut"],
        ["invoke", -17, "resetZoom"],
      ],
    );
  });

  it("ignores zoom mutations and rejects zoom reads after its own presentation closes", async () => {
    delegate.invokeAuxiliaryWindow.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })(0.5),
    );
    emit({ id: -18, type: "closed" });
    assert.equal(await service.zoomIn(), 0.5);
    assert.deepEqual(
      delegate.invokeAuxiliaryWindow.mock.calls.map((call) => call.arguments),
      [["invoke", -17, "zoomIn"]],
    );

    delegate.invokeAuxiliaryWindow.mock.resetCalls();
    emit({ id: -17, type: "closed" });
    await assert.doesNotReject(service.zoomIn());
    await assert.doesNotReject(service.zoomOut());
    await assert.doesNotReject(service.resetZoom());
    await assert.rejects(service.getZoomFactor(), { code: "CLOSED_WINDOW" });
    await assert.rejects(service.getZoomState(), { code: "CLOSED_WINDOW" });
    assert.ok(!(delegate.invokeAuxiliaryWindow.mock.callCount() > 0));
  });

  it("forwards selection and cancellation through its own native identity", async () => {
    const options = { title: "Open Notebook", properties: ["openFile"] };
    const selected = { canceled: false, filePaths: ["chosen.ipynb"] };
    const canceled = { canceled: true, filePaths: [] };
    delegate.invokeAuxiliaryWindow.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([Promise.resolve(selected), Promise.resolve(canceled)]),
    );
    assert.equal(await service.showOpenDialog(options), selected);
    assert.equal(await service.showOpenDialog(), canceled);
    assert.deepEqual(
      delegate.invokeAuxiliaryWindow.mock.calls.map((call) => call.arguments),
      [
        ["invoke", -17, "showOpenDialog", options],
        ["invoke", -17, "showOpenDialog", {}],
      ],
    );
  });

  it("rejects an open dialog after its presentation closes without sending native work", async () => {
    emit({ id: -18, type: "closed" });
    delegate.invokeAuxiliaryWindow.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })({ canceled: true, filePaths: [] }),
    );
    await service.showOpenDialog();
    delegate.invokeAuxiliaryWindow.mock.resetCalls();
    emit({ id: -17, type: "closed" });
    await assert.rejects(service.showOpenDialog(), { code: "CLOSED_WINDOW" });
    assert.ok(!(delegate.invokeAuxiliaryWindow.mock.callCount() > 0));
  });
});
