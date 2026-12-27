"use strict";

const assert = require("node:assert/strict");

function summary(samples) {
  assert.ok(samples.length > 0 && samples.every((value) => Number.isFinite(value) && value >= 0));
  const values = samples.toSorted((a, b) => a - b);
  const percentile = (fraction) =>
    Math.round(values[Math.ceil(values.length * fraction) - 1] * 100) / 100;
  return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

// Count actual samples, before rounding. A short handler can still be followed
// by an expensive layout, style recalculation or a delayed animation callback.
function navigationTiming(activation, intervals, ready) {
  assert.equal(activation.length, ready.length);
  assert.ok(intervals.length >= activation.length);
  const slow = (ms) => ms > 1000 / 30;
  return {
    activationMs: summary(activation),
    frameIntervalMs: summary(intervals),
    readyMs: summary(ready),
    activationOver33ms: activation.filter(slow).length,
    over33ms: intervals.filter(slow).length,
  };
}

module.exports = { navigationTiming };
