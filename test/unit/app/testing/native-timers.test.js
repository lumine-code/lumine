"use strict";

const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const { test } = require("node:test");
const timers = require("node:timers");
const { inspect } = require("node:util");
const formatNodeTimer = require("../../../../spec/helpers/format-node-timer");

test("native timer diagnostics leave real async contexts opaque", (t) => {
  const storage = new AsyncLocalStorage();
  const owner = { owner: "syntax" };
  const [timeout, interval, immediate] = storage.run(owner, () => {
    assert.equal(storage.getStore(), owner);
    return [
      timers.setTimeout(() => {}, 10000),
      timers.setInterval(() => {}, 10000),
      timers.setImmediate(() => {}),
    ];
  });
  t.after(() => {
    timers.clearTimeout(timeout);
    timers.clearInterval(interval);
    timers.clearImmediate(immediate);
    storage.disable();
  });
  assert.equal(storage.getStore(), undefined);
  let inspectedInternals = 0;
  for (const handle of [timeout, interval, immediate]) {
    Object.defineProperty(handle, Symbol("opaque context"), {
      enumerable: true,
      get() {
        inspectedInternals++;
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
  assert.equal(inspectedInternals, 0);
});
