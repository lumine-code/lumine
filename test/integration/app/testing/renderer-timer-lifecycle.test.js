"use strict";
const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const { IdleDisposalQueue } = require("../../../../src/base/idle-disposal-queue");

for (const kind of ["case", "module"]) {
  test("rebuilds the workspace with real timers after " + kind + " timer mocks", (t) => {
    const initial = window.setTimeout;
    const reset = lumine.reset.bind(lumine);
    let atReset;
    t.mock.method(lumine, "reset", () => {
      atReset = window.setTimeout;
      return reset();
    });
    const clock = (kind === "case" ? t.mock : mock).timers;
    clock.enable({ apis: ["setTimeout"] });
    assert.notEqual(window.setTimeout, initial);
    t.after(() => {
      assert.equal(atReset, initial);
    });
  });
}

test("idle work remains scheduled when a test clock is discarded", { timeout: 3000 }, async (t) => {
  const submitted = Promise.withResolvers();
  const queue = new IdleDisposalQueue({ quietMs: 0 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  queue.add("retained", submitted.resolve);
  t.mock.timers.reset();
  assert.equal(await submitted.promise, "retained");
  assert.equal(queue.scheduled, false);
});
