"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBuffer } = require("../../../helpers/text-buffer");

function checkWidth(layer, lines, tabLength) {
  const widths = lines.map((line) => {
    let width = 0;
    for (let i = 0; i < line.length; i++) {
      width += line[i] === "\t" ? tabLength - (width % tabLength) : 1;
    }
    return width;
  });
  const max = Math.max(...widths);
  const expected = [widths.indexOf(max), max];
  assert.deepEqual(layer.getRightmostScreenPosition().toArray(), expected);
  assert.deepEqual(layer.getApproximateRightmostScreenPosition().toArray(), expected);
  assert.deepEqual(layer.screenLineLengths.slice(), widths);
  assert.deepEqual(
    layer.tabCounts.slice(),
    lines.map((line) => line.split("\t").length - 1),
  );
}

test("exact width handles a split CRLF, tabs, bare CRs and a trailing empty line across batches", (t) => {
  const lines = [
    "x".repeat(32767),
    ...Array.from({ length: 8300 }, (_, i) => ["", "\t1\t", "abc\rdef", "a🧪b\tc"][i % 4]),
    "",
  ];
  const buffer = createBuffer(t, lines.join("\r\n"));
  const layer = buffer.addDisplayLayer({ tabLength: 3 });
  assert.equal(layer.getScreenLineCount(), lines.length);
  assert.equal(layer.screenLineLengths.storedCount, 0);
  assert.deepEqual(layer.getApproximateRightmostScreenPosition().toArray(), [0, 0]);
  const lookup = t.mock.method(layer.screenLineLengths, "get");
  assert.deepEqual(layer.getRightmostScreenPosition().toArray(), [0, 32767]);
  assert.ok(lookup.mock.callCount() < 16, "a cold width query batched the unresolved rows");
  lookup.mock.resetCalls();
  layer.getRightmostScreenPosition();
  assert.equal(lookup.mock.callCount(), 0, "a repeated query reused the maximum");
  lookup.mock.restore();
  checkWidth(layer, lines, 3);
  assert.equal(layer.getScreenLineWindow(0, 32000, 32004).lineText, "xxxx");

  buffer.insert([0, 0], "\t");
  const edited = t.mock.method(layer.screenLineLengths, "get");
  assert.deepEqual(layer.getRightmostScreenPosition().toArray(), [0, 32770]);
  assert.ok(
    edited.mock.calls.every((call) => call.arguments[0] === 0),
    "unchanged rows stay cached",
  );
  edited.mock.restore();
  buffer.undo();
  checkWidth(layer, lines, 3);
});

test("sparse reads, copied views, folds and edits keep exact unwrapped row widths", (t) => {
  const lines = Array.from({ length: 160 }, (_, i) => (i % 2 ? "ab\tc" : "012\t34"));
  lines[50] = "one\tlonger";
  lines[130] = "one\tlonger";
  lines.push("end\r");
  const buffer = createBuffer(t, lines.join("\n"));
  const layer = buffer.addDisplayLayer({ tabLength: 4 });
  layer.foldBufferRange([
    [23, 0],
    [24, 0],
  ]);
  layer.foldBufferRange([
    [24, 0],
    [25, 0],
  ]);
  layer.foldBufferRange([
    [60, 1],
    [63, 0],
  ]);
  const visible = lines.slice();
  visible.splice(60, 4, "0⋯" + lines[63]);
  visible.splice(23, 3, "⋯⋯" + lines[25]);
  layer.lineLengthForScreenRow(5);
  layer.lineLengthForScreenRow(98);
  const copy = layer.copy();
  checkWidth(layer, visible, 4);
  checkWidth(copy, visible, 4);
  buffer.insert([100, 0], "larger than both\t\n");
  const changed = visible.slice();
  changed.splice(95, 0, "larger than both\t");
  checkWidth(copy, changed, 4);
  checkWidth(layer, changed, 4);
  buffer.undo();
  checkWidth(layer, visible, 4);
  layer.destroyAllFolds();
  checkWidth(layer, lines, 4);
  checkWidth(copy, visible, 4);
});
