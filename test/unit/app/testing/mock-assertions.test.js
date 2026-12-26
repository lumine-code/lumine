"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  callArgs,
  assertCalledWith,
  mockResult,
} = require("../../../../spec/helpers/mock-assertions");

test("mock results capture the input once and preserve promise identity", async (t) => {
  const value = {};
  const promise = Promise.resolve(value);
  const stub = t.mock.fn(mockResult.value(promise));
  assert.equal(stub(), promise);
  assert.equal(stub(), promise);
  assert.equal(mockResult.resolve(promise)(), promise);
  const wrapped = mockResult.async(promise)();
  assert.notEqual(wrapped, promise);
  assert.equal(await wrapped, value);
  const resolve = mockResult.resolve(value);
  assert.notEqual(resolve(), resolve());
  assert.equal(await resolve(), value);
});

test("mock failures retain their synchronous or asynchronous behavior", async () => {
  const failure = new Error("failed");
  assert.throws(mockResult.throw(failure), (error) => error === failure);
  assert.throws(mockResult.throw("invalid"), /invalid/);
  await assert.rejects(mockResult.reject(failure)(), (error) => error === failure);
  const next = mockResult.sequence([false, 0, "last"]);
  assert.deepEqual([next(), next(), next(), next()], [false, 0, "last", undefined]);
});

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
