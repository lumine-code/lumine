const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

function document(t, text) {
  const buffer = new TextBuffer(text);
  t.after(() => buffer.destroy());
  return buffer;
}

function prepare(buffers) {
  return Promise.all(buffers.map((buffer) => buffer.prepareReplaceAllMatches(/x/g, "long")));
}

test("Replace Next leaves unobserved markers lazy and does not enumerate either marker map", async (t) => {
  const buffer = document(t, "x\n" + "tail\n".repeat(256));
  const display = buffer.addDisplayLayer({}).addMarkerLayer();
  const layer = display.bufferMarkerLayer;
  const markers = Array.from({ length: 256 }, (_, row) => display.markBufferPosition([row + 1, 1]));
  const plan = await buffer.prepareReplaceAllMatches(/x/g, "long", {
    onlyMatch: { start: 0, end: 1 },
  });
  const bufferScan = t.mock.method(layer.markersById, "values");
  const displayScan = t.mock.method(display.markersById, "values");
  assert.equal(plan.commit(), 1);
  assert.equal(bufferScan.mock.callCount(), 0);
  assert.equal(displayScan.mock.callCount(), 0);
  assert.ok(markers.every((marker) => marker.bufferMarker._emitter === null));
  assert.equal(buffer.undo(), true);
  assert.equal(buffer.lineForRow(0), "x");
});

for (const onlyCurrent of [false, true]) {
  test(`early range reads preserve deferred display changes, onlyCurrent=${onlyCurrent}`, async (t) => {
    const buffer = document(t, "x tail");
    const layer = buffer.addDisplayLayer({}).addMarkerLayer();
    const marker = layer.markBufferRange([
      [0, 2],
      [0, 6],
    ]);
    const seen = [];
    marker.onDidChange((event) => seen.push(event));
    buffer.onDidChangeText(() => {
      assert.equal(marker.getHeadBufferPosition().column, 9);
      assert.equal(marker.getHeadScreenPosition().column, 9);
    });
    await buffer.replaceAllMatches(/x/g, "long", {
      onlyMatch: onlyCurrent ? { start: 0, end: 1 } : undefined,
    });
    assert.equal(seen.length, 1);
    const [event] = seen;
    assert.equal(event.oldHeadBufferPosition.column, 6);
    assert.equal(event.newHeadBufferPosition.column, 9);
    assert.equal(event.oldHeadScreenPosition.column, 6);
    assert.equal(event.newHeadScreenPosition.column, 9);
  });
}

test("reading a reset display keeps its queued screen-only marker change", async (t) => {
  const buffer = document(t, "abcdefghi");
  const other = document(t, "x");
  const display = buffer.addDisplayLayer({});
  const marker = display.addMarkerLayer().markBufferPosition([0, 6]);
  const seen = [];
  marker.onDidChange((event) => seen.push(event));
  display.onDidReset(() => assert.equal(marker.getHeadScreenPosition().row, 2));
  const plans = await prepare([buffer, other]);
  TextBuffer.commitPreparedReplacements(plans, {
    didCommit: () => display.reset({ softWrapColumn: 3 }),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].oldHeadScreenPosition.row, 0);
  assert.equal(seen[0].newHeadScreenPosition.row, 2);
});

test("destruction waits for all roots and cleanup continues after an observer failure", async (t) => {
  const left = document(t, "x tail");
  const right = document(t, "x");
  const layer = left.addDisplayLayer({}).addMarkerLayer({ destroyInvalidatedMarkers: true });
  const marker = layer.markBufferRange(
    [
      [0, 0],
      [0, 1],
    ],
    { invalidate: "touch" },
  );
  const failure = new Error("display observer failed");
  const seen = [];
  const record = (name) => seen.push([name, left.getText(), right.getText()]);
  marker.onDidDestroy(() => {
    record("display marker");
    throw failure;
  });
  marker.bufferMarker.onDidDestroy(() => record("buffer marker"));
  right.onDidChangeText(() => record("right"));
  const plans = await prepare([left, right]);
  assert.throws(
    () => TextBuffer.commitPreparedReplacements(plans, { didCommit: () => record("finalizer") }),
    (error) =>
      error.code === "ERR_REPLACE_OBSERVER_FAILED" &&
      error.committed &&
      error.cause.errors.includes(failure),
  );
  assert.deepEqual(
    seen,
    ["finalizer", "display marker", "buffer marker", "right"].map((name) => [
      name,
      "long tail",
      "long",
    ]),
  );
  assert.equal(marker.emitter.disposed, true);
  assert.equal(marker.bufferMarker.emitter.getTotalListenerCount(), 0);
});

test("history refusal releases every scope and leaves marker observers active", async (t) => {
  const buffers = [document(t, "x tail"), document(t, "x tail")];
  const markers = buffers.map((buffer) => buffer.markPosition([0, 3]));
  const seen = [];
  for (const marker of markers) marker.onDidChange(() => seen.push(marker.id));
  const plans = await prepare(buffers);
  const refuse = t.mock.method(buffers[1].historyProvider, "pushPatch", () => {
    throw new Error("history refused");
  });
  assert.throws(() => TextBuffer.commitPreparedReplacements(plans), /history refused/);
  refuse.mock.restore();
  assert.deepEqual(seen, []);
  for (const marker of markers) marker.setHeadPosition([0, 4]);
  assert.equal(seen.length, 2);
  assert.equal(TextBuffer.commitPreparedReplacements(await prepare(buffers)), 2);
  assert.equal(seen.length, 4);
});
