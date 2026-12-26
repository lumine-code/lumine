"use strict";

const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");

function callArgs(fn) {
  return fn.mock.calls.map((call) => call.arguments);
}

function assertCalledWith(fn, ...expected) {
  const calls = callArgs(fn);
  if (!calls.some((args) => isDeepStrictEqual(args, expected))) {
    throw new assert.AssertionError({
      actual: calls,
      expected,
      operator: "includes call with arguments",
      stackStartFn: assertCalledWith,
    });
  }
}

// Capture the value once, at setup time. In particular, returning an existing
// promise and resolving a captured value on each call are different contracts.
const mockResult = Object.freeze({
  value: (value) => () => value,
  resolve: (value) => () => Promise.resolve(value),
  async: (value) => async () => value,
  reject: (error) => () => Promise.reject(error),
  throw: (error) => () => {
    throw typeof error === "string" ? new Error(error) : error;
  },
  sequence: (values) => () => values.shift(),
});

module.exports = { callArgs, assertCalledWith, mockResult };
