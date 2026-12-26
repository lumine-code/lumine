const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Range = require("../../../src/text/range");

describe("Range", function () {
  describe("range-compatible arrays", function () {
    it("unions ranges supplied as arrays", function () {
      assert.deepEqual(
        new Range([1, 2], [3, 4]).union([
          [2, 0],
          [4, 1],
        ]),
        new Range([1, 2], [4, 1]),
      );
    });

    it("compares the rows covered by an array range", function () {
      const range = new Range([1, 2], [3, 4]);
      assert.equal(
        range.coversSameRows([
          [1, 0],
          [3, 9],
        ]),
        true,
      );
      assert.equal(
        range.coversSameRows([
          [1, 0],
          [2, 9],
        ]),
        false,
      );
    });

    it("tests array intersections with inclusive and exclusive endpoints", function () {
      const range = new Range([1, 2], [3, 4]);
      assert.equal(
        range.intersectsWith([
          [3, 4],
          [4, 1],
        ]),
        true,
      );
      assert.equal(
        range.intersectsWith(
          [
            [3, 4],
            [4, 1],
          ],
          true,
        ),
        false,
      );
      assert.equal(
        range.intersectsWith(
          [
            [2, 0],
            [4, 1],
          ],
          true,
        ),
        true,
      );
      assert.equal(
        range.intersectsWith([
          [4, 0],
          [4, 1],
        ]),
        false,
      );
    });
  });

  describe("::intersectsWith(other, [exclusive])", function () {
    const intersectsWith = function (range1, range2, exclusive) {
      range1 = Range.fromObject(range1);
      range2 = Range.fromObject(range2);
      return range1.intersectsWith(range2, exclusive);
    };

    describe("when the exclusive argument is false (the default)", () => {
      it("returns true if the ranges intersect, exclusive of their endpoints", function () {
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 0],
              [1, 1],
            ],
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 1],
              [1, 2],
            ],
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 1],
              [1, 3],
            ],
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 4],
              [4, 5],
            ],
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 3],
              [4, 5],
            ],
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 5],
              [2, 2],
            ],
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 5],
              [4, 4],
            ],
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 2],
              [1, 2],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 4],
              [3, 4],
            ],
            true,
          ),
          false,
        );
      });
    });

    describe("when the exclusive argument is true", () => {
      it("returns true if the ranges intersect, exclusive of their endpoints", function () {
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 0],
              [1, 1],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 1],
              [1, 2],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 1],
              [1, 3],
            ],
            true,
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 4],
              [4, 5],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 3],
              [4, 5],
            ],
            true,
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 5],
              [2, 2],
            ],
            true,
          ),
          true,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 5],
              [4, 4],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [1, 2],
              [1, 2],
            ],
            true,
          ),
          false,
        );
        assert.equal(
          intersectsWith(
            [
              [1, 2],
              [3, 4],
            ],
            [
              [3, 4],
              [3, 4],
            ],
            true,
          ),
          false,
        );
      });
    });
  });

  describe("::negate()", () => {
    it("should negate the start and end points", function () {
      assert.equal(new Range([0, 0], [0, 0]).negate().toString(), "[(0, 0) - (0, 0)]");
      assert.equal(new Range([1, 2], [3, 4]).negate().toString(), "[(-3, -4) - (-1, -2)]");
      assert.equal(new Range([-1, -2], [-3, -4]).negate().toString(), "[(1, 2) - (3, 4)]");
      assert.equal(new Range([-1, 2], [3, -4]).negate().toString(), "[(-3, 4) - (1, -2)]");
    });
  });
});
