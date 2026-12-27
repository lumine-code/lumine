const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const LineTopIndex = require("../../../../src/editor/view/measurement/line-top-index");

describe("LineTopIndex row geometry version", () => {
  let index;

  beforeEach(() => {
    index = new LineTopIndex({ defaultLineHeight: 10, seed: 1 });
  });

  function expectGeometryChange(operation) {
    const before = index.geometryVersion;
    operation();
    assert.notEqual(index.geometryVersion, before);
  }

  it("invalidates nonzero blocks before and after a row", () => {
    expectGeometryChange(() => index.insertBlock("before", 2, 20));
    assert.equal(index.pixelPositionBeforeBlocksForRow(2), 20);
    assert.equal(index.pixelPositionAfterBlocksForRow(2), 40);

    expectGeometryChange(() => index.insertBlock("after", 2, 15, true));
    assert.equal(index.pixelPositionAfterBlocksForRow(2), 40);
    assert.equal(index.pixelPositionBeforeBlocksForRow(3), 65);

    expectGeometryChange(() => index.resizeBlock("after", 25));
    assert.equal(index.pixelPositionBeforeBlocksForRow(3), 75);
    expectGeometryChange(() => index.removeBlock("before"));
    assert.equal(index.pixelPositionAfterBlocksForRow(2), 20);
    expectGeometryChange(() => index.removeBlock("after"));
    assert.equal(index.pixelPositionBeforeBlocksForRow(3), 30);
  });

  it("invalidates a moved block even when total document height is unchanged", () => {
    index.insertBlock("block", 2, 20);
    const totalHeight = index.pixelPositionAfterBlocksForRow(10);
    assert.equal(index.pixelPositionAfterBlocksForRow(4), 60);

    expectGeometryChange(() => index.moveBlock("block", 6));

    assert.equal(index.pixelPositionAfterBlocksForRow(4), 40);
    assert.equal(index.pixelPositionAfterBlocksForRow(10), totalHeight);
  });

  it("invalidates compensating block resizes with unchanged total height", () => {
    index.insertBlock("early", 2, 20);
    index.insertBlock("late", 8, 30);
    const totalHeight = index.pixelPositionAfterBlocksForRow(12);

    expectGeometryChange(() => {
      index.resizeBlock("early", 30);
      index.resizeBlock("late", 20);
    });

    assert.equal(index.pixelPositionAfterBlocksForRow(5), 80);
    assert.equal(index.pixelPositionAfterBlocksForRow(12), totalHeight);
  });

  it("invalidates replacement blocks at another row with unchanged total height", () => {
    index.insertBlock("early", 2, 20);
    const totalHeight = index.pixelPositionAfterBlocksForRow(12);

    expectGeometryChange(() => {
      index.removeBlock("early");
      index.insertBlock("late", 8, 20);
    });

    assert.equal(index.pixelPositionAfterBlocksForRow(5), 50);
    assert.equal(index.pixelPositionAfterBlocksForRow(12), totalHeight);
  });

  it("invalidates suffix-only splices and equal-extent replacements", () => {
    index.insertBlock("block", 4, 20);
    expectGeometryChange(() => index.splice(0, 0, 2));
    assert.equal(index.pixelPositionAfterBlocksForRow(5), 50);
    assert.equal(index.pixelPositionAfterBlocksForRow(6), 80);

    expectGeometryChange(() => index.splice(4, 3, 3));
    assert.equal(index.pixelPositionAfterBlocksForRow(6), 60);
    assert.equal(index.pixelPositionAfterBlocksForRow(7), 90);
  });

  it("invalidates changed line heights", () => {
    index.insertBlock("block", 2, 20);
    expectGeometryChange(() => index.setDefaultLineHeight(12));
    assert.equal(index.pixelPositionAfterBlocksForRow(2), 44);
  });

  it("maps alternating row and pixel lookups after blocks move across a splice", () => {
    index.insertBlock("middle", 5, 14);
    index.insertBlock("late", 9, 3, true);
    index.insertBlock("early", 1, 7);
    index.insertBlock("after", 5, 8, true);
    index.moveBlock("early", 3);
    index.splice(4, 0, 2);

    for (const [row, before, after] of [
      [12, 152, 152],
      [3, 30, 37],
      [11, 139, 139],
      [0, 0, 0],
      [7, 77, 91],
      [6, 67, 67],
      [8, 109, 109],
    ]) {
      assert.equal(index.pixelPositionBeforeBlocksForRow(row), before);
      assert.equal(index.pixelPositionAfterBlocksForRow(row), after);
      assert.equal(index.rowForPixelPosition(after + 1), row);
    }
  });

  it("keeps geometry versions stable for reads and no-op mutations", () => {
    const empty = index.geometryVersion;
    index.splice(0, 0, 2);
    assert.equal(index.geometryVersion, empty);

    index.insertBlock("block", 2, 20);
    const before = index.geometryVersion;
    index.pixelPositionBeforeBlocksForRow(2);
    index.pixelPositionAfterBlocksForRow(2);
    index.rowForPixelPosition(50);
    index.isEmpty();
    index.splice(0, 0, 0);
    index.setDefaultLineHeight(10);
    index.resizeBlock("block", 20);
    index.insertBlock("zero", 4, 0);
    index.resizeBlock("zero", 0);
    index.removeBlock("zero");

    assert.equal(index.geometryVersion, before);
  });
});
