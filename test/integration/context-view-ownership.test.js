const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ContextViewManager = require("../../src/context-view-manager");
const { showMenuPopup } = require("../../src/menu-view");
const SelectBoxView = require("../../src/select-box-view");

describe("Context view ownership", () => {
  let manager, owner, trigger, other, selectBox;
  beforeEach(() => {
    manager = new ContextViewManager({ document, window });
    owner = document.createElement("section");
    trigger = document.createElement("button");
    other = document.createElement("button");
    owner.append(trigger);
    document.body.append(owner, other);
  });
  afterEach(() => {
    selectBox?.destroy();
    manager.destroy();
    owner.remove();
    other.remove();
  });

  it("retires a popup closed during its own render before observing or focusing it", (t) => {
    const dispose = t.mock.fn();
    const focus = t.mock.fn();
    const handle = manager.show({
      render(_surface, handle) {
        handle.close();
        return dispose;
      },
      focus,
    });
    assert.equal(handle.closed, true);
    assert.equal(manager.activeHandle, null);
    assert.equal(dispose.mock.callCount(), 1);
    assert.ok(!(focus.mock.callCount() > 0));
  });

  it("removes the mounted surface when rendering throws and accepts a later popup", (t) => {
    const failure = new Error("Renderer failed");
    const changes = t.mock.fn();
    manager.onDidChangeActive(changes);
    let failed;
    assert.throws(
      () =>
        manager.show({
          render(_surface, handle) {
            failed = handle;
            assert.equal(handle.element.isConnected, true);
            throw failure;
          },
        }),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.equal(failed.closed, true);
    assert.equal(failed.element.isConnected, false);
    assert.equal(manager.activeHandle, null);
    assert.ok(!(changes.mock.callCount() > 0));
    const next = manager.show({ render() {} });
    assert.equal(manager.activeHandle, next);
  });

  it("publishes only the child popup opened from its parent's render", (t) => {
    const changes = t.mock.fn();
    const dispose = t.mock.fn();
    const focus = t.mock.fn();
    manager.onDidChangeActive(changes);
    let child;
    const parent = manager.show({
      ownerElement: trigger,
      render(surface) {
        const button = document.createElement("button");
        surface.append(button);
        child = manager.show({ ownerElement: button, render() {} });
        return dispose;
      },
      focus,
    });
    assert.equal(parent.closed, true);
    assert.equal(parent.element.isConnected, false);
    assert.equal(dispose.mock.callCount(), 1);
    assert.ok(!(focus.mock.callCount() > 0));
    assert.deepEqual(
      changes.mock.calls.map((call) => call.arguments),
      [[child]],
    );
    assert.equal(manager.activeHandle, child);
    assert.deepEqual(manager.getOwnedSurfaces(owner), [child.element]);
  });

  for (const phase of ["dispose", "onHide"]) {
    it(`keeps the newest popup when the previous ${phase} opens another one`, (t) => {
      let replacement;
      const reopen = () => {
        replacement = manager.show({ render() {} });
      };
      const previous = manager.show({
        render: () => (phase === "dispose" ? reopen : undefined),
        onHide: phase === "onHide" ? reopen : undefined,
      });
      const render = t.mock.fn();
      const superseded = manager.show({ render });

      assert.ok(!(render.mock.callCount() > 0));
      assert.equal(previous.element.isConnected, false);
      assert.equal(superseded.closed, true);
      assert.equal(superseded.element.isConnected, false);
      assert.equal(manager.activeHandle, replacement);
      assert.equal(replacement.element.isConnected, true);
    });
  }

  it("finishes cleanup after a failing disposer and leaves a new popup focused", (t) => {
    trigger.focus();
    const failure = new Error("Disposer failed");
    const closed = t.mock.fn();
    let replacement;
    const previous = manager.show({
      render(surface) {
        surface.tabIndex = -1;
        return () => {
          replacement = manager.show({
            render(next) {
              next.tabIndex = -1;
            },
            focus: (next) => next.focus(),
          });
          throw failure;
        };
      },
      focus: (surface) => surface.focus(),
    });
    previous.onDidClose(closed);
    assert.throws(
      () => manager.hide(),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.equal(previous.element.isConnected, false);
    assert.equal(closed.mock.callCount(), 1);
    assert.equal(manager.activeHandle, replacement);
    assert.equal(document.activeElement, replacement.surface);
  });

  it("keeps the focus chosen by the renderer while the popup closes", () => {
    trigger.focus();
    const handle = manager.show({
      render(surface) {
        surface.tabIndex = -1;
        return () => other.focus();
      },
      focus: (surface) => surface.focus(),
    });
    assert.equal(document.activeElement, handle.surface);
    handle.close();
    assert.equal(document.activeElement, other);
  });

  it("does not restore focus to a trigger adopted by another document", (t) => {
    trigger.focus();
    const handle = manager.show({
      render(surface) {
        surface.tabIndex = -1;
      },
      focus: (surface) => surface.focus(),
    });
    const adopted = document.implementation.createHTMLDocument();
    adopted.body.append(trigger);
    assert.equal(trigger.isConnected, true);
    const restore = t.mock.method(trigger, "focus", () => {});
    handle.close();
    assert.ok(!(restore.mock.callCount() > 0));
  });

  it("coalesces layout events in the owner window and discards a closed popup's frame", (t) => {
    manager.destroy();
    const ownerWindow = Object.assign(new window.EventTarget(), {
      innerWidth: 800,
      innerHeight: 600,
      requestAnimationFrame: t.mock.fn(() => 7),
      cancelAnimationFrame: t.mock.fn(),
    });
    manager = new ContextViewManager({ document, window: ownerWindow });
    const onLayout = t.mock.fn();
    const handle = manager.show({ render() {}, onLayout });
    ownerWindow.dispatchEvent(new Event("resize"));
    ownerWindow.dispatchEvent(new Event("scroll"));
    assert.equal(onLayout.mock.callCount(), 1);
    assert.equal(ownerWindow.requestAnimationFrame.mock.callCount(), 1);
    ownerWindow.requestAnimationFrame.mock.calls.at(0).arguments[0](10);
    assert.equal(onLayout.mock.callCount(), 2);

    ownerWindow.dispatchEvent(new Event("scroll"));
    const late = ownerWindow.requestAnimationFrame.mock.calls.at(-1).arguments[0];
    handle.close();
    assert.deepEqual(
      ownerWindow.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
      [[7]],
    );
    late(20);
    assert.equal(onLayout.mock.callCount(), 2);
  });

  it("publishes explicit ownership before focusing and retires only its own portal", (t) => {
    const changes = t.mock.fn();
    manager.onDidChangeActive(changes);
    const handle = manager.show({
      ownerElement: trigger,
      render: (surface) => {
        surface.tabIndex = -1;
      },
      focus: (surface) => {
        assert.equal(manager.containsOwnedElement(owner, surface), true);
        assert.equal(changes.mock.callCount(), 1);
        surface.focus();
      },
    });
    assert.deepEqual(manager.getOwnedSurfaces(owner), [handle.element]);
    assert.equal(manager.hideOwnedBy(other), false);
    assert.equal(handle.closed, false);
    assert.equal(manager.hideOwnedBy(owner, { restoreFocus: false }), true);
    assert.equal(changes.mock.callCount(), 2);
  });

  it("does not infer ownership from saved focus and keeps explicit ownership through child replacement", () => {
    trigger.focus();
    const unrelated = manager.show({ render() {}, anchor: other });
    assert.deepEqual(manager.getOwnedSurfaces(owner), []);
    manager.hideOwnedBy(owner);
    assert.equal(unrelated.closed, false);
    const parent = manager.show({ ownerElement: trigger, render() {} });
    const childTrigger = document.createElement("button");
    parent.surface.append(childTrigger);
    const child = manager.show({ ownerElement: childTrigger, render() {} });
    assert.equal(parent.closed, true);
    assert.equal(manager.containsOwnedElement(owner, child.surface), true);
  });

  it("forwards an actual menu trigger instead of its previously focused editor", () => {
    trigger.focus();
    const popup = showMenuPopup(manager, {
      target: other,
      focusTarget: trigger,
      anchor: other,
      template: [{ label: "Action", command: "test:action" }],
    });
    assert.deepEqual(manager.getOwnedSurfaces(owner), []);
    assert.equal(manager.containsOwnedElement(other, popup.element), true);
    const eventPopup = showMenuPopup(manager, {
      target: trigger,
      focusTarget: trigger,
      anchor: { target: other, clientX: 1, clientY: 1 },
      template: [{ label: "Action", command: "test:action" }],
    });
    assert.deepEqual(manager.getOwnedSurfaces(owner), []);
    assert.equal(manager.containsOwnedElement(other, eventPopup.element), true);
  });

  it("opens select options with their adopted document's manager and explicit trigger", async (t) => {
    const ensure = t.mock.fn(() => manager);
    selectBox = new SelectBoxView(
      { ensureContextViewManager: ensure },
      {
        items: ["alpha", "beta"],
        document,
      },
    );
    owner.append(selectBox.element);
    await selectBox.open();
    assert.deepEqual(
      ensure.mock.calls.map((call) => call.arguments),
      [[selectBox.element.ownerDocument]],
    );
    assert.equal(selectBox.listElement.ownerDocument, document);
    assert.equal(manager.containsOwnedElement(owner, selectBox.listElement), true);
    selectBox.listElement.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.equal(selectBox.popup, null);
    assert.equal(document.activeElement, selectBox.element);
  });

  it("creates adopted select options in the detached document", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const remote = lumine.menu.ensureContextViewManager(extra.getDocument());
    try {
      selectBox = new SelectBoxView(lumine.menu, { items: ["alpha", "beta"] });
      extra.getDocument().body.append(selectBox.element);
      await selectBox.open();
      assert.equal(selectBox.listElement.ownerDocument, extra.getDocument());
      assert.equal(remote.containsOwnedElement(selectBox.element, selectBox.listElement), true);
      assert.deepEqual(manager.getOwnedSurfaces(selectBox.element), []);
    } finally {
      selectBox.destroy();
      await lumine.workspace.closeEditorWindow(extra);
    }
  });
});
