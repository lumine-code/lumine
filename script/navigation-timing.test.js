"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { navigationTiming } = require("../benchmark/helpers/navigation-timing");

test("navigation counts slow frame intervals separately from synchronous activations", () => {
  const result = navigationTiming([1, 2, 3], [16, 1000 / 30, 33.334, 57], [17, 26, 40]);
  assert.equal(result.activationOver33ms, 0);
  assert.equal(result.over33ms, 2);
  assert.deepEqual(result.activationMs, { p50: 2, p95: 3, max: 3 });
  assert.deepEqual(result.frameIntervalMs, { p50: 33.33, p95: 57, max: 57 });
  assert.deepEqual(result.readyMs, { p50: 26, p95: 40, max: 40 });
  const slowHandler = navigationTiming([42], [16], [47]);
  assert.equal(slowHandler.activationOver33ms, 1);
  assert.equal(slowHandler.over33ms, 0);
});

test("navigation cannot silently omit an activation or its corresponding frame", () => {
  assert.throws(() => navigationTiming([], [], []));
  assert.throws(() => navigationTiming([1], [], [4]));
  assert.throws(() => navigationTiming([1], [16], []));
  assert.throws(() => navigationTiming([1], [NaN], [4]));
  assert.throws(() => navigationTiming([1], [16], [-2]));
});
