const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { createBuffer } = require("../../helpers/text-buffer");

async function restore(t, state) {
  const buffer = await TextBuffer.deserialize(JSON.parse(JSON.stringify(state)));
  t.after(() => buffer.destroy());
  return buffer;
}

test("unchanged marker blocks are stored once across checkpoints, undo and redo", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
  const ephemeral = buffer.addMarkerLayer({ maintainHistory: true });
  ephemeral.markPosition([0, 0], { private: "excluded" });
  for (let i = 0; i < 300; i++) layer.markPosition([0, 1], { invalidate: "never" });
  buffer.clearUndoStack();
  const checkpoint = buffer.createCheckpoint();
  for (let i = 0; i < 100; i++) buffer.append("x");
  buffer.undo();
  const state = buffer.serialize();
  const { markerTables, undoStack, redoStack } = state.history;
  assert.equal(markerTables.maps.length, 2);
  assert.equal(markerTables.blocks.flat().length, 600);
  assert.deepEqual(undoStack[0].snapshot, redoStack[0].markerSnapshotAfter);
  assert.deepEqual(Object.keys(undoStack[0].snapshot), [layer.id]);
  assert.ok(!JSON.stringify(state).includes("excluded"));
  const restored = await restore(t, state);
  assert.deepEqual(
    restored.serialize().history.markerTables,
    JSON.parse(JSON.stringify(markerTables)),
  );
  assert.ok(restored.redo());
  assert.equal(restored.getText(), "abc" + "x".repeat(100));
  assert.ok(restored.revertToCheckpoint(checkpoint));
  assert.equal(restored.getText(), "abc");
  assert.equal(restored.getMarkerLayer(layer.id).getMarkerCount(), 300);
});

test("moving one marker and editing properties copy only the affected blocks", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
  const marker = layer.markRange(
    [
      [0, 0],
      [0, 1],
    ],
    { invalidate: "never", label: "before" },
  );
  for (let i = 0; i < 300; i++) layer.markPosition([0, 1], { invalidate: "never" });
  buffer.clearUndoStack();
  buffer.transact(() => {
    marker.setRange([
      [0, 1],
      [0, 2],
    ]);
    buffer.append("x");
  });
  buffer.transact(() => {
    marker.setProperties({ label: "after" });
    buffer.append("y");
  });
  buffer.undo();
  const state = buffer.serialize();
  const { maps, blocks } = state.history.markerTables;
  assert.equal(maps.length, 4);
  assert.equal(blocks.length, maps[0].length + maps[1].length + 2);
  const restored = await restore(t, state);
  const current = restored.getMarkerLayer(layer.id).getMarker(marker.id);
  assert.ok(restored.undo());
  assert.deepEqual(current.getRange().serialize(), [
    [0, 0],
    [0, 1],
  ]);
  assert.ok(restored.redo());
  assert.deepEqual(current.getRange().serialize(), [
    [0, 1],
    [0, 2],
  ]);
  assert.equal(current.getProperties().label, "before");
  assert.ok(restored.redo());
  assert.equal(current.getProperties().label, "after");
  assert.equal(restored.getText(), "abcxy");
});

test("version 7 histories survive restore and a second save in the shared format", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
  const marker = layer.markPosition([0, 1], { invalidate: "never" });
  buffer.clearUndoStack();
  const before = layer.serialize().markersById;
  buffer.insert([0, 0], "xy");
  const state = buffer.serialize();
  const { history } = state;
  history.version = 7;
  delete history.markerTables;
  history.undoStack[0].markerSnapshotBefore = { [layer.id]: before };
  history.undoStack[0].markerSnapshotAfter = { [layer.id]: layer.serialize().markersById };
  const legacy = await restore(t, state);
  const restored = await restore(t, legacy.serialize());
  const current = restored.getMarkerLayer(layer.id).getMarker(marker.id);
  assert.ok(restored.undo());
  assert.equal(current.getHeadPosition().column, 1);
  assert.ok(restored.redo());
  assert.equal(current.getHeadPosition().column, 3);
});

test("upgrading a version 7 history coalesces unchanged markers", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
  layer.markPosition([0, 1], { invalidate: "never" });
  buffer.clearUndoStack();
  for (let i = 0; i < 10; i++) buffer.append("x");
  const state = buffer.serialize();
  state.history.version = 7;
  delete state.history.markerTables;
  const markers = { [layer.id]: layer.serialize().markersById };
  for (const transaction of state.history.undoStack) {
    transaction.markerSnapshotBefore = markers;
    transaction.markerSnapshotAfter = markers;
  }
  const restored = await restore(t, state);
  const upgraded = restored.serialize();
  assert.equal(upgraded.history.markerTables.blocks.length, 2);
  assert.equal(upgraded.history.markerTables.maps.length, 2);
});

test("decoded history owns its coordinates and rejects unrelated property blocks", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
  const marker = layer.markPosition([0, 1], { invalidate: "never" });
  buffer.clearUndoStack();
  buffer.insert([0, 0], "xy");
  const state = JSON.parse(JSON.stringify(buffer.serialize()));
  const copy = await TextBuffer.deserialize(state);
  t.after(() => copy.destroy());
  const { markerTables, undoStack } = state.history;
  const before = undoStack[0].markerSnapshotBefore[layer.id];
  const firstRange = markerTables.blocks[markerTables.maps[before[0]][0]][0][1];
  firstRange.sc = firstRange.ec = 2;
  copy.undo();
  assert.equal(copy.getMarkerLayer(layer.id).getMarker(marker.id).getHeadPosition().column, 1);
  before[0] = before[1];
  assert.throws(
    () => buffer.historyProvider.deserialize(state.history),
    /Mismatched marker history/,
  );
});

test("history can omit layers and rejects missing block references", async (t) => {
  const buffer = createBuffer(t, { text: "abc" });
  buffer.addMarkerLayer({ maintainHistory: true, persistent: true }).markPosition([0, 1]);
  buffer.append("x");
  const plain = buffer.serialize({ markerLayers: false });
  assert.equal(plain.history.markerTables, undefined);
  const restored = await restore(t, plain);
  assert.ok(restored.undo());
  assert.equal(restored.getText(), "abc");
  const state = buffer.serialize();
  state.history.markerTables.blocks.length = 0;
  assert.throws(
    () => buffer.historyProvider.deserialize(state.history),
    /Missing marker history block/,
  );
});
