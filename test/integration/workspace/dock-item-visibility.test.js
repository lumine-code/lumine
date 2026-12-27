"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

function item(id) {
  const panel = copyableElement("div", ["left", "right", "bottom"]);
  panel.getURI = () => "dock-sample://" + id;
  panel.getDefaultLocation = () => "left";
  return panel;
}

test("dock visibility follows selection in each split, independent of editor focus", (t) => {
  const workspace = lumine.workspace;
  globalThis.attachToDOM(workspace.getElement());
  const dock = workspace.getLeftDock(),
    panel = item(1),
    other = item(2);
  const events = [];
  const subscription = workspace.observeDockItemVisibility(panel, (visible) =>
    events.push(visible),
  );
  t.after(() => subscription.dispose());
  assert.deepEqual(events, [false]);
  workspace.showDockItem(panel);
  const pane = workspace.paneForItem(panel);
  workspace.showDockItem(other, { split: "down", focus: true });
  assert.ok(workspace.paneForItem(other) !== pane);
  workspace.getCenter().activate();
  assert.deepEqual(events, [false, true]);
  pane.activateItem(item(3));
  assert.deepEqual(events, [false, true, false]);
  dock.hide();
  pane.activateItem(panel);
  assert.deepEqual(events, [false, true, false]);
  dock.show();
  assert.deepEqual(events, [false, true, false, true]);
  subscription.dispose();
  dock.hide();
  assert.deepEqual(events, [false, true, false, true]);
});

test("observers see the current selection and follow a transfer and a temporary restore mask", (t) => {
  const workspace = lumine.workspace;
  globalThis.attachToDOM(workspace.getElement());
  const left = workspace.getLeftDock(),
    right = workspace.getRightDock();
  const panel = item(4),
    events = [];
  workspace.showDockItem(panel);
  const subscription = workspace.observeDockItemVisibility(panel, (flag) => events.push(flag));
  t.after(() => subscription.dispose());
  assert.deepEqual(events, [true]);
  const pane = workspace.paneForItem(panel);
  pane.moveItemToPane(panel, right.getActivePane(), 0);
  right.hide();
  assert.equal(events.at(-1), false);
  left.show();
  assert.equal(events.at(-1), false);
  right.show();
  assert.equal(events.at(-1), true);
  const state = right.serialize();
  right.beginInitialRestore(state);
  assert.equal(events.at(-1), false);
  right.endInitialRestore();
  assert.equal(events.at(-1), true);
  workspace.paneForItem(panel).removeItem(panel);
  assert.equal(events.at(-1), false);
});

test("hidden documents suspend visible items and failed registration leaves no listener", (t) => {
  const workspace = lumine.workspace;
  const panel = item(5);
  workspace.showDockItem(panel);
  const host = workspace.getMainWindow()?.getDocument() ?? document;
  const stub = t.mock.fn(() => {
    throw Error("rejected observer");
  });
  assert.throws(() => workspace.observeDockItemVisibility(panel, stub), /rejected observer/);
  const events = [];
  const subscription = workspace.observeDockItemVisibility(panel, (visible) =>
    events.push(visible),
  );
  t.after(() => subscription.dispose());
  let state = "hidden";
  const descriptor = Object.getOwnPropertyDescriptor(host, "visibilityState");
  Object.defineProperty(host, "visibilityState", { configurable: true, get: () => state });
  try {
    host.dispatchEvent(new Event("visibilitychange"));
    host.dispatchEvent(new Event("visibilitychange"));
    state = "visible";
    host.dispatchEvent(new Event("visibilitychange"));
    assert.deepEqual(events, [true, false, true]);
    assert.equal(stub.mock.callCount(), 1);
  } finally {
    if (descriptor) Object.defineProperty(host, "visibilityState", descriptor);
    else delete host.visibilityState;
  }
});
