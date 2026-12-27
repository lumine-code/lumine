const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const { EventEmitter } = require("events");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");
const Bridge = require("../../../src/app/renderer/embedded-pane-keyboard-bridge");
const PaneContainer = require("../../../src/workspace/panes/pane-container");

describe("embedded pane keyboard renderer bridge", () => {
  let bridge, keymaps, transport, frame, root, registration;
  function mountFrame() {
    const workspace = lumine.workspace;
    const element = workspace.getElement();
    element.style.width = "800px";
    element.style.height = "500px";
    attachToDOM(element);
    root = document.createElement("div");
    root.tabIndex = -1;
    frame = document.createElement("iframe");
    frame.className = "native-frame-test";
    root.appendChild(frame);
    workspace
      .getCenter()
      .getActivePane()
      .activateItem({
        element: root,
        canCopy: () => false,
        getTitle: () => "Frame Host",
      });
  }
  beforeEach((t) => {
    t.mock.method(document, "hasFocus", () => true);
    mountFrame();
    keymaps = new KeymapManager();
    keymaps.add("frame-test", {
      "lumine-pane": { "alt-up": "window:focus-pane-up" },
      ".native-frame-test": { left: "widget:previous" },
    });
    transport = new EventEmitter();
    transport.sendSync = t.mock.fn(
      mockResults.returns({
        ok: true,
        focusedFrameId: 123,
        isMainFrame: false,
      }),
    );
    bridge = new Bridge({
      keymaps,
      workspace: lumine.workspace,
      views: lumine.views,
      window,
      document,
      transport,
    });
    keymaps.frameKeyboardBridge = bridge;
    frame.focus();
    bridge.refresh();
  });
  afterEach(() => {
    if (root?.isConnected) root.focus();
    frame?.remove();
    registration?.dispose();
    registration = null;
    bridge.dispose();
    keymaps.frameKeyboardBridge = null;
    keymaps.destroy();
  });
  const descriptor = () => {
    const selected = bridge.current.bindings.find(
      (entry) => entry.command === "window:focus-pane-up",
    );
    return {
      hostId: bridge.current.hostId,
      revision: bridge.current.revision,
      bindingRank: selected.rank,
      command: selected.command,
      input: { type: "keyDown", key: "ArrowUp", alt: true },
    };
  };

  it("publishes real ancestor scope order with unrelated bindings as blockers", () => {
    assert.equal(document.activeElement, frame);
    assert.notEqual(bridge.current, null);
    const snapshot = transport.sendSync.mock.calls.at(-1).arguments[1];
    assert.equal(snapshot.enabled, true);
    assert.equal(snapshot.bindings[0].command, "widget:previous");
    assert.equal(snapshot.bindings[0].depth, 0);
    assert.equal(snapshot.bindings[1].command, "window:focus-pane-up");
    assert.ok(snapshot.bindings[1].depth > 0);
  });

  it("follows the rebuilt workspace and rejects commands from the previous frame", async (t) => {
    const previous = descriptor();
    await lumine.reset();
    mountFrame();
    frame.focus();
    bridge.refresh();
    assert.ok(bridge.current?.frame === frame);
    t.mock.method(keymaps, "dispatchCommandEvent", () => true);
    bridge.dispatch(previous);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
    bridge.dispatch(descriptor());
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 1);
    assert.ok(keymaps.dispatchCommandEvent.mock.calls[0].arguments[1] === frame);
  });

  it("keeps explicitly rooted presentations scoped to their own frames", (t) => {
    const scoped = new Bridge({
      keymaps,
      workspace: lumine.workspace,
      views: lumine.views,
      window,
      document,
      transport,
      root: document.createElement("div"),
    });
    t.after(() => scoped.dispose());
    assert.ok(scoped.activeFrame() === null);
    const host = scoped.registerHost(root);
    assert.ok(scoped.activeFrame() === frame);
    host.dispose();
    assert.ok(scoped.activeFrame() === null);
  });

  it("retains a trusted pending candidate until the first native child input binds it", (t) => {
    transport.sendSync.mock.mockImplementation(
      mockResults.returns({ ok: true, pending: true, isMainFrame: true }),
    );
    bridge.refresh({ force: true });
    const pending = descriptor();
    assert.equal(bridge.current.frame, frame);
    t.mock.method(keymaps, "dispatchCommandEvent");
    transport.emit("lumine:embedded-keyboard-command", {}, pending);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 1);
    assert.equal(keymaps.dispatchCommandEvent.mock.calls.at(-1).arguments[1], frame);
  });

  it("does not retain an unarmed main-frame acknowledgement", () => {
    transport.sendSync.mock.mockImplementation(
      mockResults.returns({ ok: true, pending: false, isMainFrame: true }),
    );
    bridge.refresh({ force: true });
    assert.equal(bridge.current, null);
  });

  it("does not mistake missing native focus for an armed child frame", () => {
    transport.sendSync.mock.mockImplementation(
      mockResults.returns({ ok: true, focusedFrameId: null, isMainFrame: false }),
    );
    bridge.refresh({ force: true });
    assert.equal(bridge.current, null);
  });

  it("resolves the containing workspace pane past an embedded standalone pane", () => {
    const innerContainer = new PaneContainer({
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
      viewRegistry: lumine.views,
    });
    try {
      const inner = innerContainer.getActivePane();
      const element = inner.getElement();
      root.appendChild(element);
      element.itemViews.moveBefore(frame, null);
      frame.focus();
      bridge.refresh();
      assert.equal(bridge.current?.frame, frame);
    } finally {
      innerContainer.destroy();
    }
  });

  it("dispatches authenticated current descriptors through the real keymap registry", (t) => {
    const callback = t.mock.fn();
    const matched = t.mock.fn();
    keymaps.onDidMatchBinding(matched);
    frame.addEventListener("window:focus-pane-up", callback);
    t.mock.method(keymaps, "dispatchCommandEvent");
    bridge.dispatch(descriptor());
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 1);
    assert.equal(keymaps.dispatchCommandEvent.mock.calls.at(-1).arguments[1], frame);
    assert.equal(matched.mock.callCount(), 1);
    assert.equal(matched.mock.calls.at(-1).arguments[0].keyboardEventTarget, frame);
  });

  it("rejects non-pane commands, old revisions and another host's descriptors", (t) => {
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    const command = descriptor();
    bridge.dispatch({ ...command, command: "core:save" });
    bridge.dispatch({ ...command, revision: command.revision + 1 });
    bridge.dispatch({ ...command, hostId: "other-host" });
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
  });

  it("does not interpret child window messages as keyboard commands", (t) => {
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    window.dispatchEvent(
      new MessageEvent("message", { data: descriptor(), source: frame.contentWindow }),
    );
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
  });

  it("rejects commands after native focus left the registered frame", (t) => {
    const command = descriptor();
    const field = document.createElement("input");
    root.appendChild(field);
    field.focus();
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    bridge.dispatch(command);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
    assert.equal(bridge.current, null);
  });

  it("invalidates scope changes and resolver changes before dispatch", (t) => {
    const command = descriptor();
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    keymaps.add("changed", { ".native-frame-test": { "alt-up": "widget:up" } });
    bridge.dispatch(command);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
    const resolver = keymaps.addKeystrokeResolver(() => "x");
    assert.equal(transport.sendSync.mock.calls.at(-1).arguments[1].enabled, false);
    resolver.dispose();
    assert.equal(transport.sendSync.mock.calls.at(-1).arguments[1].enabled, true);
  });

  it("revalidates mutable binding contents before accepting a native descriptor", (t) => {
    const command = descriptor();
    const selected = bridge.current.bindings.find((entry) => entry.rank === command.bindingRank);
    selected.binding.command = "window:focus-pane-down";
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    bridge.dispatch(command);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
    assert.ok(bridge.current.revision > command.revision);
  });

  it("rearms a loaded active frame with a new revision while leaving inactive loads alone", () => {
    const previous = descriptor();
    frame.dispatchEvent(new Event("load"));
    assert.ok(bridge.current.revision > previous.revision);
    const revision = bridge.current.revision;
    const other = document.createElement("iframe");
    root.appendChild(other);
    other.dispatchEvent(new Event("load"));
    assert.equal(bridge.current.revision, revision);
  });

  it("rearms native window focus after main retires an iframe's keyboard context", () => {
    const previous = descriptor();
    transport.emit("did-blur-window");
    assert.equal(bridge.current, null);
    transport.emit("did-focus-window");
    assert.equal(bridge.current.frame, frame);
    assert.ok(bridge.current.revision > previous.revision);
  });

  it("retires explicit host frames before outside-host lifetime retention", (t) => {
    registration = bridge.registerHost(root);
    const command = descriptor();
    registration.dispose();
    t.mock.method(keymaps, "dispatchCommandEvent", () => {});
    bridge.dispatch(command);
    assert.equal(bridge.current, null);
    assert.equal(keymaps.dispatchCommandEvent.mock.callCount(), 0);
    assert.equal(transport.sendSync.mock.calls.at(-1).arguments[1], null);
  });
});
