const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const Point = require("../../../src/text/point");
const Range = require("../../../src/text/range");

describe("TextBuffer range clipping", () => {
  let buffer;

  beforeEach(() => {
    buffer = new TextBuffer("alpha\r\n\ncoffee\n");
  });

  afterEach(() => {
    return buffer.destroy();
  });

  it("preserves an in-bounds range and its endpoint identities", () => {
    const range = new Range([0, 1], [0, 4]);
    assert.equal(buffer.clipRange(range), range);
    assert.equal(buffer.clipRange(range).start, range.start);
    assert.equal(buffer.clipRange(range).end, range.end);
  });

  it("clips both endpoints independently and retains an unchanged endpoint", () => {
    const range = new Range([0, 1], [0, Infinity]);
    const clipped = buffer.clipRange(range);
    assert.deepEqual(clipped.serialize(), [
      [0, 1],
      [0, 5],
    ]);
    assert.equal(clipped.start, range.start);
    assert.notEqual(clipped.end, range.end);

    const empty = buffer.clipRange(new Range([1, 100], [1, 100]));
    assert.deepEqual(empty.serialize(), [
      [1, 0],
      [1, 0],
    ]);
    assert.notEqual(empty.start, empty.end);
  });

  it("agrees with clipping each point across fractional and unbounded coordinates", () => {
    const coordinates = [-Infinity, -1, -0.1, 0, 0.1, 1, 1.9, 2, 3, 4, 5, 6, Infinity];
    for (const row of coordinates) {
      for (const startColumn of coordinates) {
        for (const endColumn of coordinates) {
          const range = new Range(new Point(row, startColumn), new Point(row, endColumn));
          const start = buffer.clipPosition(range.start);
          const end = buffer.clipPosition(range.end);
          const result = buffer.clipRange(range);
          assert.deepEqual(result.start.toArray(), start.toArray());
          assert.deepEqual(result.end.toArray(), end.toArray());
          assert.equal(result === range, range.start.isEqual(start) && range.end.isEqual(end));
        }
      }
    }
  });

  it("rejects invalid coordinates with the point clipping error", () => {
    for (const point of [new Point(NaN, 1), new Point(0, NaN), new Point(0, {})]) {
      assert.throws(
        () => buffer.clipRange(new Range(point, point)),
        (error) => error instanceof TypeError && error.message === `Invalid Point: ${point}`,
      );
    }
  });

  it("honors an overridden clipPosition method for both endpoints", (t) => {
    const range = new Range([0, 1], [0, 4]);
    const clipPosition = t.mock.method(buffer, "clipPosition", (point) => point.translate([0, 1]));
    assert.deepEqual(buffer.clipRange(range).serialize(), [
      [0, 2],
      [0, 5],
    ]);
    assert.equal(clipPosition.mock.callCount(), 2);
    assert.deepEqual(clipPosition.mock.calls[0].arguments, [range.start]);
    assert.deepEqual(clipPosition.mock.calls[1].arguments, [range.end]);
  });

  it("honors a replacement on the TextBuffer prototype", (t) => {
    const clipPosition = t.mock.method(TextBuffer.prototype, "clipPosition", (point) =>
      point.translate([0, 1]),
    );
    assert.deepEqual(buffer.clipRange(new Range([0, 1], [0, 4])).serialize(), [
      [0, 2],
      [0, 5],
    ]);
    assert.equal(clipPosition.mock.callCount(), 2);
  });

  it("reads current bounds after edits, undo, and redo", () => {
    const range = new Range([0, 0], [0, Infinity]);
    assert.equal(buffer.clipRange(range).end.column, 5);
    buffer.setTextInRange(
      [
        [0, 5],
        [0, 5],
      ],
      "longer",
    );
    assert.equal(buffer.clipRange(range).end.column, 11);
    buffer.undo();
    assert.equal(buffer.clipRange(range).end.column, 5);
    buffer.redo();
    assert.equal(buffer.clipRange(range).end.column, 11);
    buffer.setText("x");
    assert.equal(buffer.clipRange(range).end.column, 1);
  });
});
