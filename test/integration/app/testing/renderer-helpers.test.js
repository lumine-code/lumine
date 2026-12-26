"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

test("package tests can inspect a mock after waiting for its first call", async (t) => {
  const record = t.mock.fn();
  const item = { name: "example" };
  queueMicrotask(() => record(item));
  const first = await globalThis.conditionPromise(
    () => record.mock.calls[0],
    "recording the item",
    1000,
    1,
  );
  assert.equal(first.arguments[0], item);
  globalThis.assertCalledWith(record, { name: "example" });
  assert.deepEqual(globalThis.callArgs(record), [[item]]);
});
