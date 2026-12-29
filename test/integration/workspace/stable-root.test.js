"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

function activateEditor(container) {
  const pane = container.getActivePane();
  const editor = lumine.workspace.buildTextEditor();
  editor.setText("const line = data[0];\n".repeat(300));
  pane.activateItem(editor, { activatePane: true });
  editor.setSelectedBufferRange(
    [
      [40, 4],
      [42, 7],
    ],
    { reversed: true },
  );
  return { pane, editor };
}

function checkLayout(t, container, pane, editor) {
  const host = container.getElement();
  const paneView = pane.getElement();
  const element = editor.getElement();
  const document = host.ownerDocument;
  const firstParent = paneView.parentElement;
  const original = paneView.getBoundingClientRect();
  const focus = document.activeElement;
  const selected = editor.getSelectedText();
  assert.ok(original.width > 0 && original.height > 0);
  assert.ok(firstParent.model === container);
  assert.ok(container.getRoot() === pane && pane.getParent() === container);
  const moved = t.mock.method(firstParent, "moveBefore");
  const detached = t.mock.fn();
  const observer = element.onDidDetach(detached);
  try {
    let retired;
    for (const [split, dimension] of [
      ["splitRight", "width"],
      ["splitDown", "height"],
      ["splitLeft", "width"],
      ["splitUp", "height"],
      ["splitRight", "width"],
    ]) {
      const other = pane[split]({ activate: false, items: [lumine.workspace.buildTextEditor()] });
      const axis = container.getRoot();
      const axisView = lumine.views.getView(axis);
      assert.ok(axisView === firstParent && axisView.model === axis);
      assert.ok(axis !== retired && axis.getChildren().includes(pane));
      assert.ok(pane.getParent() === axis && paneView.parentElement === axisView);
      assert.ok(paneView.getBoundingClientRect()[dimension] < original[dimension] * 0.6);
      if (retired) {
        assert.ok(!lumine.views.getView(retired).isConnected);
        retired.getElement().remove();
        assert.ok(element.isConnected && axisView.isConnected);
      }
      assert.equal(axisView.querySelectorAll("lumine-pane-resize-handle").length, 1);
      other.destroy();
      retired = axis;
      assert.ok(axis.isDestroyed());
      assert.ok(!axis.getElement().isConnected && !lumine.views.getView(axis).isConnected);
      assert.ok(container.getRoot() === pane && pane.getParent() === container);
      assert.ok(paneView.parentElement === firstParent && firstParent.model === container);
      assert.ok(document.activeElement === focus);
      assert.equal(firstParent.querySelectorAll("lumine-pane-resize-handle").length, 0);
      assert.ok(Math.abs(original[dimension] - paneView.getBoundingClientRect()[dimension]) <= 1);
      assert.ok(element.isConnected && element.ownerDocument === document);
      assert.ok(editor.getLastSelection().isReversed());
      assert.equal(editor.getSelectedText(), selected);
      assert.equal(container.serialize().root.deserializer, "Pane");
    }
    assert.equal(detached.mock.callCount(), 0);
    assert.ok(!moved.mock.calls.some((call) => call.arguments[0] === paneView));
  } finally {
    observer.dispose();
  }
}

for (const detached of [false, true]) {
  test(
    "reuses a split surface in " + (detached ? "an auxiliary" : "the primary") + " window",
    async (t) => {
      const { workspace } = lumine;
      globalThis.attachToDOM(workspace.getElement());
      t.after(() => workspace.discardEditorWindows());
      const owner = detached
        ? await workspace.openEditorWindow({ show: false })
        : workspace.getMainWindow();
      const host = owner.getElement();
      host.style.cssText = "position:fixed;left:0;top:0;width:900px;height:520px;";
      const container = owner.getEditorContainer();
      const { pane, editor } = activateEditor(container);
      checkLayout(t, container, pane, editor);
      const presentation = container.presentPane(pane);
      assert.ok(container.getElement().firstElementChild === presentation.slot);
      presentation.dispose();
      assert.ok(container.getElement().firstElementChild === pane.getElement());
      const second = pane.splitRight({ activate: false });
      assert.ok(container.getPanes().length === 2);
      assert.ok(pane.getElement().parentElement.model === container.getRoot());
      second.destroy();
      assert.ok(container.getRoot() === pane && pane.getElement().isConnected);
      const restored = pane.getElement().parentElement;
      const third = pane.splitDown({ activate: false });
      assert.ok(pane.getElement().parentElement === restored);
      third.destroy();
      assert.ok(container.getRoot() === pane && pane.getElement().parentElement === restored);
    },
  );
}

test("a restored axis becomes reusable after either child is removed", (t) => {
  const PaneContainer = require("../../../src/workspace/panes/pane-container");
  lumine.config.set("core.destroyEmptyPanes", false);
  const params = lumine.workspace.getCenter().params;
  const source = new PaneContainer(params);
  t.after(() => source.destroy());
  const first = source.getActivePane();
  const second = first.splitDown();
  first.setFlexScale(0.75);
  second.setFlexScale(1.25);
  for (const index of [0, 1]) {
    const restored = new PaneContainer(params);
    t.after(() => restored.destroy());
    const host = restored.getElement();
    host.style.cssText = "width:900px;height:340px";
    globalThis.attachToDOM(host);
    restored.deserialize(source.serialize(), lumine.deserializers);
    const panes = restored.getPanes();
    const survivor = panes[1 - index];
    const old = restored.getRoot();
    const surface = old.getElement();
    assert.deepEqual(
      panes.map((pane) => pane.getFlexScale()),
      [0.75, 1.25],
    );
    panes[index].destroy();
    assert.ok(restored.getRoot() === survivor && survivor.getParent() === restored);
    assert.ok(survivor.getElement().parentElement === surface);
    const additional = survivor.splitRight({ activate: false });
    assert.ok(restored.getRoot().getElement() === surface);
    assert.ok(!lumine.views.getView(old).isConnected);
    assert.equal(surface.querySelectorAll("lumine-pane-resize-handle").length, 1);
    additional.destroy();
    assert.ok(restored.getRoot() === survivor);
    assert.equal(restored.serialize().root.deserializer, "Pane");
  }
});

test("a transfer out and back preserves the document across repeated root changes", async (t) => {
  const { workspace } = lumine;
  t.after(() => workspace.discardEditorWindows());
  globalThis.attachToDOM(workspace.getElement());
  const container = workspace.getMainWindow().getEditorContainer();
  const { pane, editor } = activateEditor(container);
  const view = editor.getElement();
  pane.splitDown({ activate: false }).destroy();
  const extra = await workspace.detachPane(pane);
  const target = extra.getEditorContainer();
  assert.ok(target.getRoot() === pane && view.ownerDocument === extra.getDocument());
  const sibling = pane.splitLeft({ activate: false });
  sibling.destroy();
  assert.ok(target.getRoot() === pane && view.isConnected);
  await workspace.attachWindow(extra);
  assert.ok(container.getRoot() === pane && view.ownerDocument === document);
  assert.ok(workspace.paneForItem(editor) === pane && view.isConnected);
  pane.splitRight({ activate: false }).destroy();
  assert.ok(container.getRoot() === pane && editor.getElement() === view);
});
