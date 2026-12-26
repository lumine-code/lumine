"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const timers = require("node:timers");
const useTestClock = require("../../spec/helpers/test-clock");
const nativeTimeout = timers.setTimeout;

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
    t.mock.method(timers, "setTimeout", window.setTimeout.bind(window));
    const callback = t.mock.fn();
    timers.setTimeout(callback, 10);
    clock.tick(9);
    assert.equal(callback.mock.callCount(), 0);
    clock.tick(1);
    assert.equal(callback.mock.callCount(), 1);
  });
});

test("the native scheduler survives browser clock teardown", () => {
  assert.equal(timers.setTimeout, nativeTimeout);
});
