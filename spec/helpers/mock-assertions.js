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

module.exports = { callArgs, assertCalledWith };
