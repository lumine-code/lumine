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
    window,
    set(value) {
      now = value;
    },
  };
}

function indicatorWindow() {
  const instance = environment();
  const { window, timers } = instance;
  const updates = [];
  window.document = {
    defaultView: window,
    body: {
      toggleAttribute(name, active) {
        assert.equal(name, "data-lumine-input-active");
        updates.push(active);
      },
    },
  };
  window.document.body.ownerDocument = window.document;
  return {
    ...instance,
    updates,
    wheel(deltaY, deltaX = 0) {
      const event = Object.assign(new Event("wheel", { cancelable: true }), { deltaY, deltaX });
      window.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);
    },
    fireNext() {
      assert.equal(timers.size, 1);
      const [callback, deadline] = timers.entries().next().value;
      timers.delete(callback);
      instance.set(deadline);
      callback();
    },
  };
}

test("extends one status animation pause across wheel reversals without rewriting the body", () => {
  const { bind, wheel, timers, updates, set, fireNext } = indicatorWindow();
  const first = bind();
  const second = bind();
  wheel(0);
  assert.equal(updates.length, 0);
  wheel(100);
  set(5100);
  wheel(-50);
  wheel(0, 100);
  first.dispose();
  assert.deepEqual(updates, [true]);
  fireNext();
  assert.deepEqual(updates, [true]);
  fireNext();
  assert.deepEqual(updates, [true, false]);
  assert.equal(timers.size, 0);
  second.dispose();
});

test("releases only the scrolling window on blur or disposal and ignores a retired timer", () => {
  const left = indicatorWindow();
  const right = indicatorWindow();
  const first = left.bind();
  const second = right.bind();
  left.wheel(0, 80);
  right.wheel(100);
  const retired = left.timers.keys().next().value;
  left.window.dispatchEvent(new Event("blur"));
  assert.deepEqual(left.updates, [true, false]);
  assert.equal(left.timers.size, 0);
  assert.deepEqual(right.updates, [true]);
  left.wheel(-100);
  retired();
  assert.deepEqual(left.updates, [true, false, true]);
  first.dispose();
  second.dispose();
  assert.deepEqual(left.updates, [true, false, true, false]);
  assert.deepEqual(right.updates, [true, false]);
  assert.equal(left.timers.size + right.timers.size, 0);
});

test("does not keep an activity deadline from a retired clock", () => {
  const { bind, wheel, timers, updates, set } = indicatorWindow();
  const owner = bind();
  wheel(1);
  const callback = timers.keys().next().value;
  timers.delete(callback);
  set(0);
  callback();
  assert.deepEqual(updates, [true, false]);
  assert.equal(timers.size, 0);
  owner.dispose();
});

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
