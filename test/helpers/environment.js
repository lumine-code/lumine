const { isDeepStrictEqual } = require("node:util");
function calledWith(fn, ...args) {
  return fn.mock.calls.some((call) => isDeepStrictEqual(call.arguments, args));
}

// Capture the return value now, so repeated calls see the same object.
const returns = (value) => () => value;
const resolvesWith = (value) => () => Promise.resolve(value);
const rejectsWith = (reason) => () => Promise.reject(reason);
const matchesError = (expected) => (error) => isDeepStrictEqual(error, expected);

module.exports = { calledWith, returns, rejectsWith, resolvesWith, matchesError };
