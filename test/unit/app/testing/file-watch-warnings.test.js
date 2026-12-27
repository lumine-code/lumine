"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { warnIfLeakingPathSubscriptions } = require("../../../../spec/helpers/warnings");

function track(t, handles) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "lumine");
  const calls = [];
  const fileWatchClient = {
    handles,
    async settlePendingTeardown() {
      calls.push("settle");
    },
    async disposeAll() {
      calls.push("dispose");
      handles.clear();
    },
  };
  Object.defineProperty(globalThis, "lumine", { configurable: true, value: { fileWatchClient } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "lumine", prior);
    else delete globalThis.lumine;
  });
  const errors = t.mock.method(console, "error", () => {});
  return { calls, errors };
}

test("a strict file watcher check reports the test and still disposes its handles", async (t) => {
  const handles = new Map([[1, { path: "unreleased" }]]);
  const { calls } = track(t, handles);
  await assert.rejects(
    warnIfLeakingPathSubscriptions("pane lifecycle", true),
    /file watchers.*pane lifecycle/,
  );
  assert.deepEqual(calls, ["settle", "dispose"]);
  assert.equal(handles.size, 0);
});

test("normal runs warn without a failure and pending disposals do not count", async (t) => {
  const handles = new Map([[1, { path: "watcher" }]]);
  const { calls, errors } = track(t, handles);
  await warnIfLeakingPathSubscriptions("one", false);
  assert.equal(errors.mock.callCount(), 1);
  handles.set(2, { path: "closed", isDisposed: true });
  await warnIfLeakingPathSubscriptions("two", true);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(calls, ["settle", "dispose", "settle", "dispose"]);
});
