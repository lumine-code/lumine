"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const timers = require("node:timers");
const { inspect } = require("node:util");
const formatNodeTimer = require("../../../../spec/helpers/format-node-timer");

test("renderer diagnostics preserve native handle identities without reading private fields", (t) => {
  // Real async context coverage runs in test/unit/app/testing/native-timers.test.js.
  const timeout = timers.setTimeout(() => {}, 10000);
  const interval = timers.setInterval(() => {}, 10000);
  const immediate = timers.setImmediate(() => {});
  t.after(() => {
    timers.clearTimeout(timeout);
    timers.clearInterval(interval);
    timers.clearImmediate(immediate);
  });

  for (const handle of [timeout, interval, immediate]) {
    Object.defineProperty(handle, Symbol("opaque context"), {
      enumerable: true,
      get() {
        throw new Error("Native timer internals must not be inspected");
      },
    });
    const identity = formatNodeTimer(handle);
    assert.equal(handle, handle);
    assert.match(inspect(handle), /Timeout|Immediate/);
    assert.equal(formatNodeTimer(handle), identity);
  }
  assert.notEqual(timeout, interval);
  assert.notEqual(formatNodeTimer(timeout), formatNodeTimer(interval));
  assert.match(formatNodeTimer(immediate), /^Node Immediate #\d+$/);
  assert.equal(formatNodeTimer({}), undefined);
  assert.equal(formatNodeTimer(null), undefined);
});
