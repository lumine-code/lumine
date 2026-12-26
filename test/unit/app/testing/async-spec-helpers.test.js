"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  conditionPromise,
  emitterEventPromise,
} = require("../../../../spec/helpers/async-spec-helpers");

test("returns the observed value without evaluating the condition twice", async () => {
  const expected = {};
  const values = [null, expected, false];
  assert.equal(await conditionPromise(async () => values.shift(), "next value", 1000, 1), expected);
  assert.deepEqual(values, [false]);
});

test("reports the condition and propagates probe failures", async () => {
  await assert.rejects(
    conditionPromise(() => false, "next value", 0, 1),
    /waiting on next value/,
  );
  const error = new Error("failed probe");
  await assert.rejects(
    conditionPromise(() => Promise.reject(error)),
    (cause) => cause === error,
  );
});

test("collects live diagnostics only when the wait expires", async (t) => {
  const describeState = t.mock.fn(() => "last message from the server");
  await conditionPromise(() => true, describeState);
  assert.equal(describeState.mock.callCount(), 0);
  await assert.rejects(
    conditionPromise(() => false, describeState, 0, 1),
    /last message/,
  );
  assert.equal(describeState.mock.callCount(), 1);
});

test("event waits remove their listener on success and timeout", async () => {
  const emitter = new EventEmitter();
  const value = emitterEventPromise(emitter, "value");
  emitter.emit("value", 42);
  assert.equal(await value, 42);
  assert.equal(emitter.listenerCount("value"), 0);
  const other = () => {};
  emitter.on("value", other);
  await assert.rejects(emitterEventPromise(emitter, "value", 1), /'value' event/);
  assert.deepEqual(emitter.listeners("value"), [other]);
});
