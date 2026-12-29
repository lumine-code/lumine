const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

test("orders a single viewport query without rereading marker ranges to sort the results", (t) => {
  const buffer = new TextBuffer({ text: "abcdefghij\n".repeat(300) });
  t.after(() => buffer.destroy());
  const layer = buffer.addMarkerLayer({ maintainHistory: true });
  const display = buffer.addDisplayLayer({ tabLength: 4 }).getMarkerLayer(layer.id);
  const marker = (a, b) => layer.markRange([a, b], { invalidate: "never" });
  const short = marker([20, 1], [20, 4]);
  const first = marker([20, 1], [21, 0]);
  const second = marker([20, 1], [21, 0]);
  const point = marker([21, 0], [21, 0]);
  const prefix = marker([15, 1], [20, 1]);
  const after = marker([21, 1], [21, 2]);
  const window = [
    [20, 1],
    [21, 0],
  ];
  const read = () => layer.findMarkers({ intersectsRange: window });
  const compare = t.mock.method(layer.index, "compare");
  const actual = read();
  assert.deepEqual(
    actual.map((m) => m.id),
    [prefix.id, first.id, second.id, short.id, point.id],
  );
  assert.deepEqual(
    display.findMarkers({ intersectsBufferRange: window }).map((m) => m.id),
    actual.map((m) => m.id),
  );
  assert.equal(compare.mock.callCount(), 0);
  actual.length = 0;
  assert.equal(read().length, 5);
  second.setRange([
    [20, 1],
    [25, 0],
  ]);
  assert.deepEqual(
    read().map((m) => m.id),
    [prefix.id, second.id, first.id, short.id, point.id],
  );
  short.destroy();
  after.setRange([
    [20, 1],
    [21, 0],
  ]);
  assert.deepEqual(
    read().map((m) => m.id),
    [prefix.id, second.id, first.id, after.id, point.id],
  );
  const filtered = layer.findMarkers({
    intersectsRange: window,
    startRow: 20,
    invalidate: "never",
  });
  assert.deepEqual(
    filtered.map((m) => m.id),
    [second.id, first.id, after.id],
  );
});

test("requeries a dense viewport after a suffix shift, undo and clear", (t) => {
  const buffer = new TextBuffer({ text: "abcdefghij\n".repeat(300) });
  t.after(() => buffer.destroy());
  const layer = buffer.addMarkerLayer({ maintainHistory: true });
  for (let i = 0; i < 200; i++) {
    const row = (i * 73) % 200;
    layer.markRange(
      [
        [row, 0],
        [row + 1, 1],
      ],
      { invalidate: "never" },
    );
  }
  const check = () => {
    const intersectsRange = [
      [90, 0],
      [150, Infinity],
    ];
    const expected = layer.findMarkers({ intersectsRange, invalidate: "never" }).map((m) => m.id);
    for (let i = 0; i < 2; i++) {
      const actual = layer.findMarkers({ intersectsRange });
      assert.deepEqual(
        actual.map((m) => m.id),
        expected,
      );
      actual.reverse();
    }
    return expected;
  };
  const initial = check();
  assert.equal(initial.length, 62);
  buffer.insert([0, 0], "one\ntwo\n");
  assert.notDeepEqual(check(), initial);
  buffer.undo();
  assert.deepEqual(check(), initial);
  buffer.redo();
  assert.notDeepEqual(check(), initial);
  layer.clear();
  assert.deepEqual(check(), []);
});
