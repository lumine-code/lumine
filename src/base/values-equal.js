"use strict";

const { isDeepStrictEqual } = require("node:util");

// Config and marker properties can nest Lumine values in ordinary data.
// A Color can equal a CSS string and a Point can equal a pair of numbers.
// Delegate those comparisons before comparing the two containers' shapes.
function valuesEqual(left, right, parent) {
  if (Object.is(left, right)) return true;
  if (typeof left?.isEqual === "function") return left.isEqual(right);
  if (typeof right?.isEqual === "function") return right.isEqual(left);
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;

  const array = Array.isArray(left);
  if (array !== Array.isArray(right)) return false;
  if (array) {
    if (left.length !== right.length) return false;
  } else {
    const prototype = Object.getPrototypeOf(left);
    if (prototype !== Object.getPrototypeOf(right)) return false;
    if (prototype !== Object.prototype && prototype !== null) {
      // DOM nodes are identities. Two attached elements with no enumerable
      // properties do not denote the same marker target.
      return left.nodeType == null && isDeepStrictEqual(left, right);
    }
  }

  // Follow ancestors only. Shared siblings are still equal to independent
  // copies, and the common primitive path needs no allocation.
  for (let pair = parent; pair; pair = pair.parent) {
    if (pair.left === left || pair.right === right)
      return pair.left === left && pair.right === right;
  }
  const pair = { left, right, parent };
  if (array) {
    for (let i = 0; i < left.length; i++) {
      if (!valuesEqual(left[i], right[i], pair)) return false;
    }
  } else {
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key) || !valuesEqual(left[key], right[key], pair)) return false;
    }
  }
  return true;
}

module.exports = valuesEqual;
