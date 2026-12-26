const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Panel = require("../../src/panel");

describe("Modal panel departure policy", () => {
  let panels, hosts, outside, contextViews;
  beforeEach((t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    panels = [];
    hosts = [];
    outside = document.createElement("input");
    lumine.workspace.getElement().append(outside);
    contextViews = lumine.menu.ensureContextViewManager(document);
    t.mock.method(document, "hasFocus", () => true);
  });
  afterEach(async () => {
    contextViews.hide({ restoreFocus: false });
    panels.forEach((panel) => panel.destroy());
    await Promise.all(hosts.map((host) => host.destroy()));
    outside.remove();
    await lumine.workspace.discardEditorWindows();
  });
  const frames = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const press = (element) =>
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
  function raw({ deferShow = false, ...options } = {}) {
    const item = document.createElement("div");
    const input = document.createElement("input");
    const button = document.createElement("button");
    button.textContent = "Action";
    item.append(input, button);
    const panel = lumine.workspace.addModalPanel({
      item,
      visible: false,
      dismissOnBlur: true,
      ...options,
    });
    panels.push(panel);
    if (!deferShow) panel.show();
    return { panel, input, button, item };
  }
  function portal(ownerElement) {
    return contextViews.show({
      ownerElement,
      render(surface) {
        const button = document.createElement("button");
        button.textContent = "Choice";
        surface.append(button);
      },
      focus(surface) {
        surface.firstChild.focus();
      },
    });
  }

  it("defaults to a nondismissing panel and validates an opt-in predicate", () => {
    const item = document.createElement("div");
    assert.equal(new Panel({ item }, lumine.views).autoFocus, false);
    assert.equal(new Panel({ item, dismissOnBlur: true }, lumine.views).autoFocus, true);
    assert.equal(
      new Panel({ item, dismissOnBlur: () => false, autoFocus: false }, lumine.views).autoFocus,
      false,
    );
    assert.throws(() => new Panel({ item, dismissOnBlur: "yes" }, lumine.views), TypeError);
  });

  it("keeps internal controls and an owned portal, then dismisses only a real outside press", async () => {
    const { panel, button } = raw();
    button.focus();
    const child = portal(button);
    assert.equal(child.element.contains(document.activeElement), true);
    press(child.surface.firstChild);
    await frames();
    assert.equal(panel.isVisible(), true);
    assert.equal(child.closed, false);
    press(outside);
    await frames();
    assert.equal(panel.isVisible(), false);
    assert.equal(child.closed, true);
  });

  it("evaluates busy state after the event and preserves native window controls", async () => {
    let busy = true;
    const { panel } = raw({ dismissOnBlur: () => !busy });
    press(outside);
    await frames();
    assert.equal(panel.isVisible(), true);
    const control = document.createElement("button");
    control.dataset.windowControl = "minimize";
    lumine.workspace.getElement().append(control);
    busy = false;
    press(control);
    await frames();
    assert.equal(panel.isVisible(), true);
    control.remove();
    press(outside);
    await frames();
    assert.equal(panel.isVisible(), false);
  });

  it("preserves OS blur but dismisses same-document focus departure with autofocus disabled", async () => {
    const { panel, input } = raw({ autoFocus: false });
    input.focus();
    document.hasFocus.mock.mockImplementation(() => false);
    outside.focus();
    await frames();
    assert.equal(panel.isVisible(), true);
    document.hasFocus.mock.mockImplementation(() => true);
    input.focus();
    outside.focus();
    await frames();
    assert.equal(panel.isVisible(), false);
  });

  it("checks a click and its focus departure just once while dismissal is blocked", async (t) => {
    const dismissOnBlur = t.mock.fn(() => false);
    const { panel, input } = raw({ autoFocus: false, dismissOnBlur });
    input.focus();
    press(outside);
    outside.focus();
    await frames();

    assert.equal(dismissOnBlur.mock.callCount(), 1);
    assert.equal(panel.isVisible(), true);
  });

  it("retires pending dismissal when the window blurs and immediately regains focus", async () => {
    const { panel, input } = raw({ autoFocus: false });
    input.focus();
    outside.focus();
    document.hasFocus.mock.mockImplementation(() => false);
    window.dispatchEvent(new Event("blur"));
    document.hasFocus.mock.mockImplementation(() => true);
    await frames();
    assert.equal(panel.isVisible(), true);

    input.focus();
    outside.focus();
    await frames();
    assert.equal(panel.isVisible(), false);
  });

  it("does not let stale click-away callbacks hide a resumed modal-flow parent", async () => {
    const first = raw();
    press(outside);
    const second = raw({ deferShow: true });
    second.panel.show({ crumb: "Child" });
    await frames();
    lumine.workspace.getModalFlow().pop();
    await frames();
    assert.equal(first.panel.isVisible(), true);
    assert.equal(second.panel.isVisible(), false);
  });

  it("includes owned portals in a shared input host and retains an oversized editable query", async () => {
    const button = document.createElement("button");
    const host = lumine.workspace.addInputDialog({ contentElement: button, maxQueryLength: 4 });
    hosts.push(host);
    await host.show({ query: "oversized" });
    const model = host.getModel();
    const child = portal(button);
    assert.equal(child.element.contains(document.activeElement), true);
    press(child.surface.firstChild);
    await frames();
    assert.equal(host.isVisible(), true);
    assert.equal(model.getQueryStatus().available, false);
    assert.equal(model.getQueryEditor().getBuffer().getLength(), 9);
    host.hide();
    assert.equal(child.closed, true);
  });

  it("lets a SelectBox handle Escape and returns portal Tab through the actual form trigger", async (t) => {
    const { panel, item, button } = raw();
    const select = lumine.menu.createSelectBox({ items: ["one", "two"] });
    item.prepend(select.element);
    const tab = t.mock.fn();
    item.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      tab(event.target);
      event.preventDefault();
      button.focus();
    });
    try {
      await select.open();
      select.listElement.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      assert.equal(panel.isVisible(), true);
      assert.equal(document.activeElement, select.element);
      await select.open();
      select.listElement.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
      await frames();
      assert.deepEqual(
        tab.mock.calls.map((call) => call.arguments),
        [[select.element]],
      );
      assert.equal(select.popup, null);
      assert.equal(document.activeElement, button);
      assert.equal(panel.isVisible(), true);
    } finally {
      select.destroy();
    }
  });

  it("observes existing and new window-local modal panels until disposal", () => {
    const existing = raw().panel;
    const observed = [];
    const subscription = lumine.workspace
      .getMainWindow()
      .observeModalPanels((panel) => observed.push(panel));
    assert.ok(observed.includes(existing));
    const next = raw().panel;
    assert.equal(observed.filter((panel) => panel === next).length, 1);
    subscription.dispose();
    assert.ok(!observed.includes(raw().panel));
  });

  it("closes only a detached window's owned portal when that window is destroyed", async () => {
    const main = raw();
    const mainChild = portal(main.button);
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const remote = raw({ window: extra });
    const document = extra.getDocument();
    const manager = lumine.menu.ensureContextViewManager(document);
    const remoteChild = manager.show({ ownerElement: remote.button, render() {} });
    assert.equal(remote.panel.getElement().ownerDocument, document);
    assert.deepEqual(manager.getOwnedSurfaces(remote.panel.getElement()), [remoteChild.element]);
    await lumine.workspace.closeEditorWindow(extra);
    assert.equal(remoteChild.closed, true);
    assert.equal(mainChild.closed, false);
    assert.equal(main.panel.isVisible(), true);
  });
});
