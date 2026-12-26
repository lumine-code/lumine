const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Range } = require("../../../../src/buffer/text-buffer");
const TreeSitterRangeList = require("../../../../src/syntax/tree-sitter/range-list");

describe("TreeSitterRangeList", () => {
  it("keeps disjoint ranges in document order regardless of insertion order", () => {
    const list = new TreeSitterRangeList();

    list.add(new Range([4, 0], [5, 0]));
    list.add(new Range([0, 0], [1, 0]));
    list.add(new Range([2, 0], [3, 0]));

    assert.deepEqual(
      [...list],
      [new Range([0, 0], [1, 0]), new Range([2, 0], [3, 0]), new Range([4, 0], [5, 0])],
    );
  });

  it("coalesces intersecting and adjacent ranges in one batch", () => {
    const list = new TreeSitterRangeList();
    list.add(new Range([1, 0], [2, 0]));

    list.addAll([
      new Range([4, 0], [5, 0]),
      new Range([0, 0], [1, 0]),
      new Range([3, 0], [4, 0]),
      new Range([1, 5], [3, 5]),
    ]);

    assert.deepEqual([...list], [new Range([0, 0], [5, 0])]);
  });

  it("clears without replacing the backing collection", () => {
    const list = new TreeSitterRangeList();
    const ranges = list.ranges;
    list.add(new Range([0, 0], [1, 0]));

    list.clear();

    assert.equal(list.ranges, ranges);
    assert.deepEqual([...list], []);
  });

  it("removes completed tiles while retaining both unpainted sides and adjacent ranges", () => {
    const list = new TreeSitterRangeList();
    list.add(new Range([0, 0], [384, 0]));
    list.remove(new Range([128, 0], [256, 0]));
    assert.deepEqual([...list], [new Range([0, 0], [128, 0]), new Range([256, 0], [384, 0])]);
    list.remove(new Range([128, 0], [256, 0]));
    assert.deepEqual([...list], [new Range([0, 0], [128, 0]), new Range([256, 0], [384, 0])]);
    list.remove(new Range([64, 0], [320, 0]));
    assert.deepEqual([...list], [new Range([0, 0], [64, 0]), new Range([320, 0], [384, 0])]);
    list.remove(new Range([0, 0], [384, 0]));
    assert.deepEqual([...list], []);
  });
});
