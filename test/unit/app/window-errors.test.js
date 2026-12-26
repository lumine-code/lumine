"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const installWindowErrorHandlers = require("../../../src/app/renderer/window-errors");

test("renderer error subscriptions restore the previous handlers on disposal", () => {
  const previous = { onerror() {}, onunhandledrejection() {} };
  const window = { ...previous };
  const events = [];
  const subscription = installWindowErrorHandlers(window, (event) => events.push(event));
  const error = new Error("failed");
  window.onerror("failed", "editor.js", 1, 1, error);
  window.onunhandledrejection({ reason: error });
  assert.equal(events.length, 2);
  assert.equal(events[0].originalError, error);
  assert.equal(events[1].originalError, error);
  subscription.dispose();
  assert.deepEqual(window, previous);
});

test("disposing a renderer keeps any replacement handler installed by another owner", () => {
  const window = { onerror: null, onunhandledrejection: null };
  const subscription = installWindowErrorHandlers(window, assert.fail);
  const replacement = () => {};
  window.onerror = replacement;
  subscription.dispose();
  subscription.dispose();
  assert.equal(window.onerror, replacement);
  assert.equal(window.onunhandledrejection, null);
});
