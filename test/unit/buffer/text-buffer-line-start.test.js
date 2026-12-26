const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const Point = require("../../../src/text/point");

describe("TextBuffer line-start clipping", () => {
  let buffer;

  afterEach(() => {
    return buffer?.destroy();
  });

  it("clips ordinary line starts without reading line lengths", (t) => {
    buffer = new TextBuffer({ text: "\ntext\n\tindented\n😀\n" });
    const lengths = t.mock.method(buffer, "lineLengthForRow");
    for (const options of [
      undefined,
      {},
      { clipDirection: "backward" },
      { clipDirection: "closest" },
    ]) {
      for (let row = 0; row < buffer.getLineCount(); row++) {
        const position = Point(row, 0);
        assert.equal(buffer.clipPosition(position, options), position);
      }
    }
    assert.equal(lengths.mock.callCount(), 0);
  });

  it("preserves forward clipping across empty lines and at the end of the buffer", () => {
    buffer = new TextBuffer({ text: "\ntext\n\n" });
    const options = { clipDirection: "forward" };
    assert.deepEqual(buffer.clipPosition([0, 0], options), Point(1, 0));
    assert.deepEqual(buffer.clipPosition([1, 0], options), Point(1, 0));
    assert.deepEqual(buffer.clipPosition([2, 0], options), Point(3, 0));
    assert.deepEqual(buffer.clipPosition([3, 0], options), Point(3, 0));
  });

  it("still clips rows, negative columns and columns beyond the line end", () => {
    buffer = new TextBuffer({ text: "text\ntail" });
    assert.deepEqual(buffer.clipPosition([-1, 0]), Point(0, 0));
    assert.deepEqual(buffer.clipPosition([Infinity, 0]), Point(1, 4));
    assert.deepEqual(buffer.clipPosition([1, -1]), Point(1, 0));
    assert.deepEqual(buffer.clipPosition([1, Infinity]), Point(1, 4));
    assert.deepEqual(buffer.clipPosition(Object.freeze([1, 0])), Point(1, 0));
  });
});
