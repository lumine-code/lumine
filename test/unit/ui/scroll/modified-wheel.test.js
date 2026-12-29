"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bindModifiedWheel = require("../../../../src/ui/scroll/modified-wheel");

// Each surface can disappear before Chromium releases the previous wheel
// target. The test owns the time origin and the timers of a single window.
function environment() {
  let now = 5000;
  const timers = new Map();
  const window = Object.assign(new EventTarget(), {
    AbortController,
    performance: { now: () => now },
    setTimeout(callback, ms) {
      timers.set(callback, now + ms);
      return callback;
    },
    clearTimeout(callback) {
      timers.delete(callback);
    },
  });
  const bind = () => {
    const element = Object.assign(new EventTarget(), {
      ownerDocument: { defaultView: window },
      contains: (target) => target === element,
    });
    return bindModifiedWheel(element, () => {});
  };
  return {
    bind,
    timers,
    set(value) {
      now = value;
    },
  };
}

test("keeps a replacement from joining a destroyed wheel target until a quiet gap", () => {
  const { bind, timers, set } = environment();
  const first = bind();
  assert.ok(first.claim());
  first.dispose({ retire: true });
  assert.equal(timers.size, 0);
  set(5100);
  const next = bind();
  assert.equal(next.blocking, true);
  assert.equal(next.claim(), false);
  next.dispose();
  assert.equal(timers.size, 0);
  set(5600);
  const last = bind();
  assert.equal(last.blocking, false);
  assert.equal(last.claim(), true);
  last.dispose();
  assert.equal(timers.size, 0);
});

test("discards the previous target if a new clock starts before the saved deadline", () => {
  const { bind, set, timers } = environment();
  const previous = bind();
  assert.ok(previous.claim());
  previous.dispose({ retire: true });
  set(0);
  const next = bind();
  assert.equal(next.blocking, false);
  assert.equal(next.claim(), true);
  next.dispose();
  assert.equal(timers.size, 0);
});
