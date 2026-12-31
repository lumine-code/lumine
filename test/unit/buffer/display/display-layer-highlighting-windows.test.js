const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");

function buildLayer(t, text, softWrapColumn) {
  const buffer = new TextBuffer({ text });
  t.after(() => buffer.destroy());
  return buffer.addDisplayLayer({ tabLength: 4, softWrapColumn, softWrapHangingIndent: 2 });
}

function ranges(layer, first, end, options = {}) {
  return layer
    .highlightingWindows(first, end, options)
    .map(({ start, end }) => [start.toArray(), end.toArray()]);
}

describe("DisplayLayer highlighting windows", () => {
  for (const width of [Infinity, 500]) {
    it("translates only the edges of a complete viewport at width " + width, (t) => {
      const layer = buildLayer(t, "\tx\tword\r\n".repeat(900), width);
      const translate = t.mock.method(layer, "translateScreenPosition");
      const query = t.mock.method(layer, "foldsIntersectingBufferRange");
      assert.deepEqual(ranges(layer, 320, 488), [
        [
          [320, 0],
          [488, 0],
        ],
      ]);
      assert.ok(translate.mock.callCount() <= 2, "translated interior rows");
      assert.ok(query.mock.callCount() <= 1, "queried folds for interior rows");
      layer.buffer.delete([
        [340, 1],
        [380, 2],
      ]);
      assert.deepEqual(ranges(layer, 320, 488), [
        [
          [320, 0],
          [488, 0],
        ],
      ]);
      layer.buffer.undo();
      assert.deepEqual(ranges(layer, 899, 901), [
        [
          [899, 0],
          [900, 0],
        ],
      ]);
      assert.deepEqual(ranges(layer, 900, 901), []);
      assert.deepEqual(ranges(layer, 320, 320), []);
    });
  }

  it("keeps opposite clipping at wrapped edges and excludes folded source", (t) => {
    const layer = buildLayer(t, "a\tbcde α😀 defghi \r\n  \tfoo bar\r\n\r\n漢字\nlast", 8);
    assert.deepEqual(ranges(layer, 1, 3), [
      [
        [0, 1],
        [0, 11],
      ],
    ]);
    layer.foldBufferRange([
      [0, 14],
      [2, 0],
    ]);
    layer.foldBufferRange([
      [3, 1],
      [4, 2],
    ]);
    assert.deepEqual(ranges(layer, 1, layer.getScreenLineCount()), [
      [
        [0, 1],
        [0, 14],
      ],
      [
        [2, 0],
        [3, 1],
      ],
      [
        [4, 2],
        [4, 4],
      ],
    ]);
  });

  it("includes the soft tab stop reached by an earlier wrapped fragment", (t) => {
    const layer = buildLayer(t, "        end", 3);
    layer.reset({ atomicSoftTabs: true, tabLength: 8, softWrapHangingIndent: 0 });
    assert.deepEqual(ranges(layer, 0, 1), [
      [
        [0, 0],
        [0, 8],
      ],
    ]);
    assert.deepEqual(ranges(layer, 1, 2), [
      [
        [0, 0],
        [0, 6],
      ],
    ]);
    assert.deepEqual(ranges(layer, 0, 2), [
      [
        [0, 0],
        [0, 8],
      ],
    ]);
  });

  it("retains a bounded horizontal fragment between complete rows", (t) => {
    const layer = buildLayer(t, "start\n" + "x".repeat(20000) + "\r\nend", Infinity);
    const columnsForRow = t.mock.fn(() => ({ start: 13000, end: 13100 }));
    assert.deepEqual(ranges(layer, 0, 3, { columnsForRow }), [
      [
        [0, 0],
        [1, 0],
      ],
      [
        [1, 13000],
        [1, 13100],
      ],
      [
        [2, 0],
        [2, 3],
      ],
    ]);
    assert.equal(columnsForRow.mock.callCount(), 1);
    assert.deepEqual(columnsForRow.mock.calls[0].arguments, [1, 20000]);
  });
});
