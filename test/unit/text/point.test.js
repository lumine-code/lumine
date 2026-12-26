const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Point = require("../../../src/text/point");

describe("Point", function () {
  describe("::negate() sign handling", () => {
    it("should negate the row and column", function () {
      assert.equal(new Point(0, 0).negate().toString(), "(0, 0)");
      assert.equal(new Point(1, 2).negate().toString(), "(-1, -2)");
      assert.equal(new Point(-1, -2).negate().toString(), "(1, 2)");
      assert.equal(new Point(-1, 2).negate().toString(), "(1, -2)");
    });
  });

  describe("::fromObject(object, copy)", function () {
    it("returns a new Point if object is point-compatible array ", function () {
      assert.deepEqual(Point.fromObject([1, 3]), Point(1, 3));
      assert.deepEqual(Point.fromObject([Infinity, Infinity]), Point.INFINITY);
    });

    it("returns the copy of object if it is an instanceof Point", function () {
      const origin = Point(0, 0);
      assert.equal(Point.fromObject(origin, false) === origin, true);
      assert.equal(Point.fromObject(origin, true) === origin, false);
    });
  });

  describe("::copy()", () => {
    it("returns a copy of the object", function () {
      assert.deepEqual(Point(3, 4).copy(), Point(3, 4));
      assert.ok(Point.ZERO.copy().isEqual([0, 0]));
    });
  });

  describe("::negate()", () => {
    it("returns a new point with row and column negated", function () {
      assert.deepEqual(Point(3, 4).negate(), Point(-3, -4));
      assert.ok(Point.ZERO.negate().isEqual([0, 0]));
    });
  });

  describe("::freeze()", () => {
    it("makes the Point object immutable", function () {
      assert.equal(Object.isFrozen(Point(3, 4).freeze()), true);
      assert.equal(Object.isFrozen(Point.ZERO.freeze()), true);
    });
  });

  describe("::compare(other)", () => {
    it("returns -1 for <, 0 for =, 1 for > comparisions", function () {
      assert.equal(Point(2, 3).compare(Point(2, 6)), -1);
      assert.equal(Point(2, 3).compare(Point(3, 4)), -1);
      assert.equal(Point(1, 1).compare(Point(1, 1)), 0);
      assert.equal(Point(2, 3).compare(Point(2, 0)), 1);
      assert.equal(Point(2, 3).compare(Point(1, 3)), 1);

      assert.equal(Point(2, 3).compare([2, 6]), -1);
      assert.equal(Point(2, 3).compare([3, 4]), -1);
      assert.equal(Point(1, 1).compare([1, 1]), 0);
      assert.equal(Point(2, 3).compare([2, 0]), 1);
      assert.equal(Point(2, 3).compare([1, 3]), 1);
    });
  });

  describe("::isLessThan(other)", () => {
    it("returns a boolean indicating whether a point precedes the given Point ", function () {
      assert.equal(Point(2, 3).isLessThan(Point(2, 5)), true);
      assert.equal(Point(2, 3).isLessThan(Point(3, 4)), true);
      assert.equal(Point(2, 3).isLessThan(Point(2, 3)), false);
      assert.equal(Point(2, 3).isLessThan(Point(2, 1)), false);
      assert.equal(Point(2, 3).isLessThan(Point(1, 2)), false);

      assert.equal(Point(2, 3).isLessThan([2, 5]), true);
      assert.equal(Point(2, 3).isLessThan([3, 4]), true);
      assert.equal(Point(2, 3).isLessThan([2, 3]), false);
      assert.equal(Point(2, 3).isLessThan([2, 1]), false);
      assert.equal(Point(2, 3).isLessThan([1, 2]), false);
    });
  });

  describe("::isLessThanOrEqual(other)", () => {
    it("returns a boolean indicating whether a point precedes or equal the given Point ", function () {
      assert.equal(Point(2, 3).isLessThanOrEqual(Point(2, 5)), true);
      assert.equal(Point(2, 3).isLessThanOrEqual(Point(3, 4)), true);
      assert.equal(Point(2, 3).isLessThanOrEqual(Point(2, 3)), true);
      assert.equal(Point(2, 3).isLessThanOrEqual(Point(2, 1)), false);
      assert.equal(Point(2, 3).isLessThanOrEqual(Point(1, 2)), false);

      assert.equal(Point(2, 3).isLessThanOrEqual([2, 5]), true);
      assert.equal(Point(2, 3).isLessThanOrEqual([3, 4]), true);
      assert.equal(Point(2, 3).isLessThanOrEqual([2, 3]), true);
      assert.equal(Point(2, 3).isLessThanOrEqual([2, 1]), false);
      assert.equal(Point(2, 3).isLessThanOrEqual([1, 2]), false);
    });
  });

  describe("::isGreaterThan(other)", () => {
    it("returns a boolean indicating whether a point follows the given Point ", function () {
      assert.equal(Point(2, 3).isGreaterThan(Point(2, 5)), false);
      assert.equal(Point(2, 3).isGreaterThan(Point(3, 4)), false);
      assert.equal(Point(2, 3).isGreaterThan(Point(2, 3)), false);
      assert.equal(Point(2, 3).isGreaterThan(Point(2, 1)), true);
      assert.equal(Point(2, 3).isGreaterThan(Point(1, 2)), true);

      assert.equal(Point(2, 3).isGreaterThan([2, 5]), false);
      assert.equal(Point(2, 3).isGreaterThan([3, 4]), false);
      assert.equal(Point(2, 3).isGreaterThan([2, 3]), false);
      assert.equal(Point(2, 3).isGreaterThan([2, 1]), true);
      assert.equal(Point(2, 3).isGreaterThan([1, 2]), true);
    });
  });

  describe("::isGreaterThanOrEqual(other)", () => {
    it("returns a boolean indicating whether a point follows or equal the given Point ", function () {
      assert.equal(Point(2, 3).isGreaterThanOrEqual(Point(2, 5)), false);
      assert.equal(Point(2, 3).isGreaterThanOrEqual(Point(3, 4)), false);
      assert.equal(Point(2, 3).isGreaterThanOrEqual(Point(2, 3)), true);
      assert.equal(Point(2, 3).isGreaterThanOrEqual(Point(2, 1)), true);
      assert.equal(Point(2, 3).isGreaterThanOrEqual(Point(1, 2)), true);

      assert.equal(Point(2, 3).isGreaterThanOrEqual([2, 5]), false);
      assert.equal(Point(2, 3).isGreaterThanOrEqual([3, 4]), false);
      assert.equal(Point(2, 3).isGreaterThanOrEqual([2, 3]), true);
      assert.equal(Point(2, 3).isGreaterThanOrEqual([2, 1]), true);
      assert.equal(Point(2, 3).isGreaterThanOrEqual([1, 2]), true);
    });
  });

  describe("::isEqual()", () => {
    it("returns if whether two points are equal", function () {
      assert.equal(Point(1, 1).isEqual(Point(1, 1)), true);
      assert.equal(Point(1, 1).isEqual([1, 1]), true);
      assert.equal(Point(1, 2).isEqual(Point(3, 3)), false);
      assert.equal(Point(1, 2).isEqual([3, 3]), false);
    });
  });

  describe("::isPositive()", () => {
    it("returns true if the point represents a forward traversal", function () {
      assert.equal(Point(-1, -1).isPositive(), false);
      assert.equal(Point(-1, 0).isPositive(), false);
      assert.equal(Point(-1, Infinity).isPositive(), false);
      assert.equal(Point(0, 0).isPositive(), false);

      assert.equal(Point(0, 1).isPositive(), true);
      assert.equal(Point(5, 0).isPositive(), true);
      assert.equal(Point(5, -1).isPositive(), true);
    });
  });

  describe("::isZero()", () => {
    it("returns true if the point is zero", function () {
      assert.equal(Point(1, 1).isZero(), false);
      assert.equal(Point(0, 1).isZero(), false);
      assert.equal(Point(1, 0).isZero(), false);
      assert.equal(Point(0, 0).isZero(), true);
    });
  });

  describe("::min(a, b)", () => {
    it("returns the minimum of two points", function () {
      assert.deepEqual(Point.min(Point(3, 4), Point(1, 1)), Point(1, 1));
      assert.deepEqual(Point.min(Point(1, 2), Point(5, 6)), Point(1, 2));
      assert.ok(Point.min([3, 4], [1, 1]).isEqual([1, 1]));
      assert.ok(Point.min([1, 2], [5, 6]).isEqual([1, 2]));
    });
  });

  describe("::max(a, b)", () => {
    it("returns the minimum of two points", function () {
      assert.deepEqual(Point.max(Point(3, 4), Point(1, 1)), Point(3, 4));
      assert.deepEqual(Point.max(Point(1, 2), Point(5, 6)), Point(5, 6));
      assert.ok(Point.max([3, 4], [1, 1]).isEqual([3, 4]));
      assert.ok(Point.max([1, 2], [5, 6]).isEqual([5, 6]));
    });
  });

  describe("::translate(delta)", () => {
    it("returns a new point by adding corresponding coordinates", function () {
      assert.deepEqual(Point(1, 1).translate(Point(2, 3)), Point(3, 4));
      assert.deepEqual(Point.INFINITY.translate(Point(2, 3)), Point.INFINITY);

      assert.ok(Point.ZERO.translate([5, 6]).isEqual([5, 6]));
      assert.ok(Point(1, 1).translate([3, 4]).isEqual([4, 5]));
    });
  });

  describe("::traverse(delta)", () => {
    it("returns a new point by traversing given rows and columns", function () {
      assert.deepEqual(Point(2, 3).traverse(Point(0, 3)), Point(2, 6));
      assert.ok(Point(2, 3).traverse([0, 3]).isEqual([2, 6]));

      assert.ok(Point(1, 3).traverse(Point(4, 2)).isEqual([5, 2]));
      assert.ok(Point(1, 3).traverse([5, 4]).isEqual([6, 4]));
    });
  });

  describe("::traversalFrom(other)", () => {
    it("returns a point that other has to traverse to get to given point", function () {
      assert.deepEqual(Point(2, 5).traversalFrom(Point(2, 3)), Point(0, 2));
      assert.deepEqual(Point(2, 3).traversalFrom(Point(2, 5)), Point(0, -2));
      assert.deepEqual(Point(2, 3).traversalFrom(Point(2, 3)), Point(0, 0));

      assert.deepEqual(Point(3, 4).traversalFrom(Point(2, 3)), Point(1, 4));
      assert.deepEqual(Point(2, 3).traversalFrom(Point(3, 5)), Point(-1, 3));

      assert.ok(Point(2, 5).traversalFrom([2, 3]).isEqual([0, 2]));
      assert.ok(Point(2, 3).traversalFrom([2, 5]).isEqual([0, -2]));
      assert.ok(Point(2, 3).traversalFrom([2, 3]).isEqual([0, 0]));

      assert.ok(Point(3, 4).traversalFrom([2, 3]).isEqual([1, 4]));
      assert.ok(Point(2, 3).traversalFrom([3, 5]).isEqual([-1, 3]));
    });
  });

  describe("::toArray()", () => {
    it("returns an array of row and column", function () {
      assert.deepEqual(Point(1, 3).toArray(), [1, 3]);
      assert.deepEqual(Point.ZERO.toArray(), [0, 0]);
      assert.deepEqual(Point.INFINITY.toArray(), [Infinity, Infinity]);
    });
  });

  describe("::serialize()", () => {
    it("returns an array of row and column", function () {
      assert.deepEqual(Point(1, 3).serialize(), [1, 3]);
      assert.deepEqual(Point.ZERO.serialize(), [0, 0]);
      assert.deepEqual(Point.INFINITY.serialize(), [Infinity, Infinity]);
    });
  });

  describe("::toString()", () => {
    it("returns string representation of Point", function () {
      assert.equal(Point(4, 5).toString(), "(4, 5)");
      assert.equal(Point.ZERO.toString(), "(0, 0)");
      assert.equal(Point.INFINITY.toString(), "(Infinity, Infinity)");
    });
  });
});
