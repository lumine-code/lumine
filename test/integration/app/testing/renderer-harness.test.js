"use strict";

const assert = require("node:assert/strict");
const { beforeEach, describe, test } = require("node:test");
const timers = require("node:timers");
const timerPromises = require("node:timers/promises");
const useTestClock = require("../../../../spec/helpers/test-clock");
const nativeTimeout = timers.setTimeout;
const nativeDelay = timerPromises.setTimeout;

// The editor supplies its DOM and workspace. Test declarations, matchers
// and spies belong to the imported Node APIs, never the global window.
for (const name of ["jasmine", "expect", "spyOn", "waitsForPromise", "waitsFor", "waits", "runs"]) {
  test(`the renderer does not expose ${name} globally`, () => {
    assert.equal(window[name], undefined);
    assert.equal(global[name], undefined);
  });
}

test("mocks use per-test Node call history", (t) => {
  const fn = t.mock.fn(() => 7);
  for (const name of [
    "and",
    "calls",
    "andReturn",
    "andCallFake",
    "andCallThrough",
    "andThrow",
    "reset",
    "callCount",
    "mostRecentCall",
    "argsForCall",
    "wasCalled",
  ]) {
    assert.equal(fn[name], undefined, name);
  }
  assert.equal(t.addMatchers, undefined);
  assert.equal(fn("a"), 7);
  assert.equal(fn.mock.callCount(), 1);
  assert.deepEqual(fn.mock.calls[0].arguments, ["a"]);
  fn.mock.resetCalls();
  assert.equal(fn.mock.callCount(), 0);
});

test("a mock can change behavior without wrapping a method twice", (t) => {
  const target = { method: () => 1 };
  const fn = t.mock.method(target, "method");
  assert.equal(target.method(), 1);
  fn.mock.mockImplementation(() => 2);
  assert.equal(target.method, fn);
  assert.equal(target.method(), 2);
  assert.equal(fn.mock.callCount(), 2);
  fn.mock.restore();
  assert.equal(target.method(), 1);
});

test("an asynchronous body can use the live editor without a callback", async () => {
  const editor = await lumine.workspace.open();
  editor.setText("renderer ready");
  assert.equal(lumine.workspace.getActiveTextEditor(), editor);
  assert.equal(editor.getText(), "renderer ready");
});

describe("browser clock isolation", () => {
  const clock = useTestClock();
  test("redirecting a native timer affects only this case", (t) => {
    assert.equal(timers.setTimeout, nativeTimeout);
    assert.equal(timerPromises.setTimeout, nativeDelay);
    t.mock.method(timers, "setTimeout", window.setTimeout.bind(window));
    const callback = t.mock.fn();
    timers.setTimeout(callback, 10);
    clock.tick(9);
    assert.equal(callback.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(callback.mock.callCount(), 1);
  });

  test("browser intervals advance with the clock and stop when cancelled", () => {
    let ticks = 0;
    const interval = window.setInterval(() => ticks++, 5);
    clock.tick(15);
    assert.equal(ticks, 3);
    window.clearInterval(interval);
    clock.tick(15);
    assert.equal(ticks, 3);
    assert.equal(Date.now(), 30);
  });
});

describe("retired browser timers", () => {
  let retired;
  beforeEach((t) => {
    // Reproduce a timer retained across tests without relying on test order.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    retired = window.setTimeout(() => {}, 10);
    t.mock.timers.reset();
  });
  const clock = useTestClock();

  test("clearing an old handle leaves the new clock's first timer intact", (t) => {
    const callback = t.mock.fn();
    window.setTimeout(callback, 10);
    window.clearTimeout(retired);
    clock.tick(10);
    assert.equal(callback.mock.callCount(), 1);
    clock.useRealClock();
    assert.equal(timers.setTimeout, nativeTimeout);
    assert.equal(timerPromises.setTimeout, nativeDelay);
  });
});

test("the native scheduler survives browser clock teardown", () => {
  assert.equal(timers.setTimeout, nativeTimeout);
  assert.equal(timerPromises.setTimeout, nativeDelay);
});
