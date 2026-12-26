"use strict";

const { beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

let pane, paneView;

beforeEach(() => {
  globalThis.attachToDOM(lumine.workspace.getElement());
  pane = lumine.workspace.getActivePane();
  paneView = pane.getElement();
});

function itemFor(name) {
  const element = document.createElement("section");
  element.style.display = "grid";
  element.tabIndex = -1;
  element.textContent = name;
  return { element, canCopy: () => false, getPath: () => "/sample/" + name, getTitle: () => name };
}

function assertActive(item) {
  assert.equal(pane.getActiveItem() === item, true, "selected model");
  assert.equal(paneView.visibleItemView === item.element, true, "active view");
  assert.equal(paneView.dataset.activeItemName, item.getTitle(), "active name");
  const visible = Array.from(paneView.itemViews.children).filter(
    (el) => el.style.display !== "none",
  );
  assert.deepEqual(
    visible.map((el) => el.textContent),
    [item.getTitle()],
    "only one visible view",
  );
  const active = Array.from(paneView.itemViews.children).filter((el) =>
    el.hasAttribute("data-active-pane-item"),
  );
  assert.deepEqual(
    active.map((el) => el.textContent),
    [item.getTitle()],
    "only one current view",
  );
}

it("keeps the final view when an attachment switches the pane before finishing", () => {
  const original = itemFor("base"),
    first = itemFor("transient"),
    second = itemFor("final");
  pane.activateItem(original);
  pane.addItem(second);
  first.didAttachToWindow = () => {
    pane.activateItem(second);
  };
  pane.activateItem(first);
  assertActive(second);
  assert.equal(first.element.style.display, "none");
  pane.activateItem(first);
  assertActive(first);
  assert.equal(first.element.style.display, "grid");
});

it("does not restore a tab removed by its own attachment", () => {
  const original = itemFor("base"),
    closing = itemFor("closing");
  pane.activateItem(original);
  closing.didAttachToWindow = () => {
    pane.removeItem(closing, false);
  };
  pane.activateItem(closing);
  assert.equal(closing.element.parentElement, null);
  assert.equal(paneView.itemViewsByItem.has(closing), false);
  assertActive(original);
});

it("keeps the path subscription installed by the newest item", () => {
  const original = itemFor("base"),
    first = itemFor("transient"),
    second = itemFor("final");
  pane.activateItem(original);
  pane.addItem(second);
  let disposed = 0,
    emit;
  first.onDidChangePath = () => {
    pane.activateItem(second);
    return new Disposable(() => disposed++);
  };
  second.onDidChangePath = (callback) => {
    emit = callback;
    return new Disposable(() => {
      emit = null;
    });
  };
  pane.activateItem(first);
  assert.equal(disposed, 1);
  assertActive(second);
  second.getPath = () => "/sample/renamed";
  emit();
  assert.equal(paneView.dataset.activeItemName, "renamed");
  pane.activateItem(original);
  assert.equal(emit, null);
});

it("drops a view made obsolete by a nested activation while reading its path", () => {
  const original = itemFor("base"),
    first = itemFor("transient"),
    second = itemFor("final");
  pane.activateItem(original);
  pane.addItem(second);
  pane.addItem(first);
  first.getPath = () => {
    if (pane.getActiveItem() === first) pane.activateItem(second);
    return "/sample/transient";
  };
  pane.activateItem(first);
  assertActive(second);
});

it("does not let disposing the previous path observer replace the final item", () => {
  const original = itemFor("base"),
    first = itemFor("transient"),
    second = itemFor("final");
  original.onDidChangePath = () =>
    new Disposable(() => {
      if (pane.getActiveItem() === first) pane.activateItem(second);
    });
  pane.activateItem(original);
  pane.addItem(second);
  pane.activateItem(first);
  assertActive(second);
});

it("binds once when an attachment switches away and back to the same item", () => {
  const original = itemFor("base"),
    first = itemFor("transient"),
    second = itemFor("final");
  pane.activateItem(original);
  pane.addItem(second);
  let attaches = 0;
  first.didAttachToWindow = () => {
    attaches++;
    if (attaches === 1) {
      pane.activateItem(second);
      pane.activateItem(first);
    }
  };
  pane.activateItem(first);
  assert.equal(attaches, 1);
  assertActive(first);
});

it("keeps the active view's initial layout across its first two reveals", () => {
  const original = itemFor("base"),
    first = itemFor("new");
  pane.activateItem(original);
  assert.equal(original.element.style.display, "grid");
  pane.activateItem(first);
  pane.activateItem(original);
  assert.equal(original.element.style.display, "grid");
  assertActive(original);
});

it("does not leave a second view visible if clearing the old selection switches tabs", (t) => {
  const original = itemFor("base");
  const first = itemFor("transient");
  const second = itemFor("final");
  pane.activateItem(original);
  pane.addItem(second);
  const remove = original.element.removeAttribute;
  t.mock.method(original.element, "removeAttribute", function (key) {
    remove.call(this, key);
    if (key === "data-active-pane-item" && pane.getActiveItem() === first)
      pane.activateItem(second);
  });
  pane.activateItem(first);
  assertActive(second);
  assert.equal(first.element.style.display, "none");
});

it("keeps a single current view and allows retry after a failed attachment", () => {
  const original = itemFor("base");
  const next = itemFor("retry");
  let attempts = 0;
  next.didAttachToWindow = () => {
    if (++attempts === 1) throw new Error("Cannot attach view");
  };
  pane.activateItem(original);
  assert.throws(() => pane.activateItem(next), /Cannot attach view/);
  assertActive(pane.getActiveItem());
  pane.activateItem(original);
  pane.activateItem(next);
  assertActive(next);
  assert.equal(attempts, 2);
});

it("preserves a hidden view's layout when another pane activates it", () => {
  const original = itemFor("base");
  const moved = itemFor("moved");
  pane.activateItem(moved);
  pane.activateItem(original);
  assert.equal(moved.element.style.display, "none");
  const target = pane.splitRight({ items: [itemFor("destination")] });
  pane.moveItemToPane(moved, target);
  target.activateItem(moved);
  assert.equal(moved.element.style.display, "grid");
  assert.equal(moved.element.parentNode === target.getElement().itemViews, true);
  assertActive(original);
});

it("keeps a retained view out of hit testing and focus while preserving its box", async () => {
  const element = document.createElement("div");
  element.setAttribute("data-retain-pane-layout", "");
  const control = document.createElement("button");
  control.textContent = "Notebook action";
  element.append(control);
  const retained = { element, canCopy: () => false };
  const other = itemFor("foreground");
  lumine.workspace.getElement().style.cssText =
    "position:fixed;left:0;top:0;width:500px;height:340px";
  pane.activateItem(retained);
  assert.ok(element.clientHeight > 0);
  const height = element.clientHeight;
  control.focus();
  assert.equal(document.activeElement, control);
  pane.activateItem(other);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  assert.equal(element.clientHeight, height);
  assert.equal(getComputedStyle(element).contentVisibility, "hidden");
  assert.equal(control.checkVisibility(), false);
  assert.ok(!document.elementsFromPoint(200, 150).some((node) => element.contains(node)));
  control.focus();
  assert.ok(!element.contains(document.activeElement));
  element.tabIndex = -1;
  element.focus();
  assert.ok(!element.contains(document.activeElement));
  assert.equal(element.clientHeight, 0);
  element.removeAttribute("tabindex");
  pane.activateItem(retained);
  assert.equal(element.clientHeight, height);
  assert.equal(control.checkVisibility(), true);
  control.focus();
  assert.equal(document.activeElement, control);
});
