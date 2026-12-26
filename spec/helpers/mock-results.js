"use strict";

// Capture the result at setup, even if the caller later reassigns it.
// Each invocation of an async mock still creates its own settled promise.
exports.returns = (value) => () => value;
exports.resolves = (value) => () => Promise.resolve(value);
exports.rejects = (error) => () => Promise.reject(error);
exports.throws = (error) => () => {
  throw typeof error === "string" ? new Error(error) : error;
};
