"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { callArgs, assertCalledWith } = require("../../spec/helpers/mock-assertions");

test("keeps the complete ordered argument history, including empty calls", (t) => {
  const fn = t.mock.fn();
  assert.deepEqual(callArgs(fn), []);
  fn(1, ["a"]);
  fn();
  fn(1, ["a"]);
  assert.deepEqual(callArgs(fn), [[1, ["a"]], [], [1, ["a"]]]);
});

test("matches any complete call with deeply equal arguments", (t) => {
  const fn = t.mock.fn();
  fn();
  fn({ id: 2 }, ["value"]);
  fn(undefined);
  assertCalledWith(fn);
  assertCalledWith(fn, { id: 2 }, ["value"]);
  assertCalledWith(fn, undefined);
});

test("distinguishes no call, a missing argument and a different argument type", (t) => {
  const fn = t.mock.fn();
  assert.throws(() => assertCalledWith(fn), assert.AssertionError);
  fn(1, undefined);
  assert.throws(() => assertCalledWith(fn, 1), assert.AssertionError);
  assert.throws(() => assertCalledWith(fn, "1", undefined), {
    code: "ERR_ASSERTION",
    actual: [[1, undefined]],
    expected: ["1", undefined],
  });
});
