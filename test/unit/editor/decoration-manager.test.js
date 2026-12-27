const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBuffer } = require("../../helpers/text-buffer");
const DecorationManager = require("../../../src/editor/decorations/decoration-manager");

function fixture(t) {
  const buffer = createBuffer(t, { text: "hello" });
  const displayLayer = buffer.addDisplayLayer();
  const layer = displayLayer.addMarkerLayer({ maintainHistory: false });
  const marker = layer.markBufferRange([
    [0, 0],
    [0, 2],
  ]);
  const editor = {
    displayLayer,
    getBuffer: () => buffer,
    isDestroyed: () => false,
    didAddDecoration() {},
    scheduleComponentUpdate: t.mock.fn(),
  };
  return { manager: new DecorationManager(editor), editor, marker, layer };
}

test("publishes each new decoration once with consistent lookup results", (t) => {
  const { manager, editor, marker } = fixture(t);
  const snapshots = [];
  const ids = (items) => items.map((item) => item.id);
  const subscription = manager.onDidUpdateDecorations(() => {
    snapshots.push([ids(manager.getDecorations()), ids(manager.getOverlayDecorations())]);
  });
  const overlay = manager.decorateMarker(marker, { type: "overlay" });
  assert.deepEqual(snapshots, [[[overlay.id], [overlay.id]]]);
  assert.equal(editor.scheduleComponentUpdate.mock.callCount(), 1);
  overlay.setProperties({ type: "text", class: "after" });
  assert.deepEqual(snapshots[1], [[overlay.id], []]);
  assert.equal(snapshots.length, 2);
  assert.equal(overlay.getProperties().id, overlay.id);
  subscription.dispose();
});

for (const target of ["marker", "layer"]) {
  test(`releases an overlay when its ${target} is destroyed by the first update`, (t) => {
    const { manager, marker, layer } = fixture(t);
    const events = [];
    manager.onDidAddDecoration(() => events.push("add"));
    manager.onDidRemoveDecoration(() => events.push("remove"));
    const subscription = manager.onDidUpdateDecorations(() => {
      subscription.dispose();
      (target === "marker" ? marker : layer).destroy();
    });
    const overlay = manager.decorateMarker(marker, { type: "overlay" });
    assert.deepEqual(events, ["add", "remove"]);
    assert.ok(overlay.isDestroyed());
    assert.deepEqual(manager.getOverlayDecorations(), []);
    assert.deepEqual(manager.getDecorations(), []);
    assert.equal(manager.decorationCountsByLayer.size, 0);
  });
}

test("leaves no decoration behind when an observer rejects publication", (t) => {
  const { manager, marker } = fixture(t);
  const released = t.mock.fn();
  const failure = new Error("observer");
  manager.onDidAddDecoration((decoration) => decoration.onDidDestroy(released));
  const subscription = manager.onDidUpdateDecorations(() => {
    subscription.dispose();
    throw failure;
  });
  assert.throws(() => manager.decorateMarker(marker, { type: "overlay" }), failure);
  assert.equal(released.mock.callCount(), 1);
  assert.deepEqual(manager.getDecorations(), []);
  assert.deepEqual(manager.getOverlayDecorations(), []);
  assert.equal(marker.isDestroyed(), false);
});

test("cleans up marker subscriptions after a failing removal listener", (t) => {
  const { manager, marker } = fixture(t);
  const decoration = manager.decorateMarker(marker, { type: "line-number" });
  const released = t.mock.fn();
  decoration.onDidDestroy(released);
  manager.onDidRemoveDecoration(() => {
    throw new Error("remove failed");
  });
  assert.throws(() => decoration.destroy(), /remove failed/);
  assert.equal(released.mock.callCount(), 1);
  assert.equal(decoration.isDestroyed(), true);
  assert.deepEqual(manager.getDecorations(), []);
  assert.doesNotThrow(() => marker.destroy());
});

test("removes the dead layer from the registry if publishing its decoration fails", (t) => {
  const { manager, layer } = fixture(t);
  const subscription = manager.onDidUpdateDecorations(() => {
    subscription.dispose();
    throw new Error("layer update");
  });
  assert.throws(() => manager.decorateMarkerLayer(layer, { type: "text" }), /layer update/);
  assert.equal(manager.decorationCountsByLayer.size, 0);
  assert.equal(manager.layerDecorationsByMarkerLayer.size, 0);
  assert.equal(layer.isDestroyed(), false);
});

test("observes property changes only after registration and never reopens a destroyed stream", (t) => {
  const { manager, marker } = fixture(t);
  const decoration = manager.decorateMarker(marker, { type: "line" });
  decoration.setProperties({ type: "overlay" });
  const changes = [];
  decoration.onDidChangeProperties(({ oldProperties, newProperties }) => {
    changes.push([oldProperties.type, newProperties.type]);
  });
  decoration.setProperties({ type: "text" });
  assert.deepEqual(changes, [["overlay", "text"]]);
  const released = t.mock.fn();
  manager.onDidRemoveDecoration((item) => item.onDidDestroy(released));
  decoration.destroy();
  assert.equal(released.mock.callCount(), 1);
  assert.throws(() => decoration.onDidDestroy(released), /destroyed|disposed/);
  assert.throws(() => decoration.onDidChangeProperties(released), /destroyed|disposed/);
});

test("supports a destroy subscription added during removal of an unobserved decoration", (t) => {
  const { manager, marker } = fixture(t);
  const decoration = manager.decorateMarker(marker, { type: "text" });
  const released = t.mock.fn();
  manager.onDidRemoveDecoration((item) => item.onDidDestroy(released));
  marker.destroy();
  assert.equal(released.mock.callCount(), 1);
  assert.throws(() => decoration.onDidDestroy(released), /destroyed|disposed/);
});
