"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const Color = require("../../../src/config/color");
const Config = require("../../../src/config/config");
const Point = require("../../../src/text/point");
const Range = require("../../../src/text/range");
const valuesEqual = require("../../../src/base/values-equal");

it("compares typed properties nested in settings and marker data in both directions", () => {
  const config = new Config();
  const color = Color.parse("#00ff00");
  const typed = { palette: [color], position: new Point(2, 4), range: new Range([1, 0], [1, 5]) };
  const raw = {
    position: [2, 4],
    range: [
      [1, 0],
      [1, 5],
    ],
    palette: ["#00ff00"],
  };
  assert.equal(config.valuesEqual(typed, raw), true);
  assert.equal(config.valuesEqual(raw, typed), true);
  assert.equal(config.valuesEqual(color, null), false);
  assert.equal(config.valuesEqual({ palette: [null] }, { palette: [color] }), false);
  assert.equal(config.valuesEqual(typed, { ...raw, palette: ["#ff0000"] }), false);
  assert.equal(config.valuesEqual(typed, { ...raw, position: [2, 5] }), false);
});

it("compares only own data, preserves special values and handles recursive properties", () => {
  const left = { child: { key: NaN } };
  left.other = left.child;
  left.parent = left;
  const right = { child: { key: NaN }, other: { key: NaN } };
  right.parent = right;
  assert.equal(valuesEqual(left, right), true);
  right.other.key = 0;
  assert.equal(valuesEqual(left, right), false);
  assert.equal(valuesEqual(left, { parent: left, other: left.other, child: {} }), false);
  assert.equal(valuesEqual({ key: undefined }, {}), false);
  assert.equal(valuesEqual({ ["__proto__"]: 1 }, { ["__proto__"]: 2 }), false);
  assert.equal(valuesEqual(0, -0), false);
  assert.equal(valuesEqual(/text/i, /text/), false);
  assert.equal(valuesEqual(new Date(1), new Date(2)), false);
  assert.equal(valuesEqual(new Set(["a"]), new Set(["b"])), false);
});

it("creates ordinary independent copies of records with unusual keys", () => {
  const config = new Config();
  const input = { ["__proto__"]: { value: 1 }, constructor: [2] };
  const copy = config.deepClone(input);
  assert.deepEqual(copy, input);
  assert.equal(Object.getPrototypeOf(copy), Object.prototype);
  copy.__proto__.value = 3;
  copy.constructor.push(4);
  assert.equal(input.__proto__.value, 1);
  assert.deepEqual(input.constructor, [2]);
});
