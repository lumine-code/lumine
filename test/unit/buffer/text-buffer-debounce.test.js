"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createBuffer } = require("../../helpers/text-buffer");
const TextBuffer = require("../../../src/buffer/text-buffer");

test("the real stopped-changing event still reaches a late subscriber", async (t) => {
  const buffer = createBuffer(t, "a");
  buffer.append("b");
  buffer.append("c");
  const event = await new Promise((resolve) => buffer.onDidStopChanging(resolve));
  assert.equal(event.origin, "edit");
  assert.deepEqual(
    event.changes.map((change) => change.newText),
    ["bc"],
  );
  assert.equal(event.transactions.length, 2);
});

test("an edit extends the pending deadline and destruction cancels its replacement", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const emit = t.mock.method(TextBuffer.prototype, "emitDidStopChangingEvent");
  const buffer = createBuffer(t, "");
  const delay = buffer.getStoppedChangingDelay();
  buffer.append("a");
  t.mock.timers.tick(delay - 1);
  buffer.append("b");
  t.mock.timers.tick(1);
  assert.equal(emit.mock.callCount(), 0);
  t.mock.timers.tick(delay - 1);
  assert.equal(emit.mock.callCount(), 1);
  assert.equal(emit.mock.calls[0].this, buffer);

  buffer.append("c");
  t.mock.timers.tick(delay - 1);
  buffer.append("d");
  t.mock.timers.tick(1);
  buffer.destroy();
  t.mock.timers.tick(delay);
  assert.equal(emit.mock.callCount(), 1);
});

test("a change listener that destroys the buffer cannot rearm the idle timer", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const emit = t.mock.method(TextBuffer.prototype, "emitDidStopChangingEvent");
  const buffer = createBuffer(t, "");
  buffer.onDidChangeText(() => buffer.destroy());
  buffer.append("a");
  assert.equal(buffer.isDestroyed(), true);
  t.mock.timers.tick(buffer.getStoppedChangingDelay());
  assert.equal(emit.mock.callCount(), 0);
});

test("disposing a file subscription releases its pending reconciliation timer", (t) => {
  const timerCount = () =>
    process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  const buffer = createBuffer(t, "");
  let notify;
  buffer.setFile({
    getPath: () => "sample.txt",
    existsSync: () => false,
    onDidChange(callback) {
      notify = callback;
      return { dispose() {} };
    },
  });
  const baseline = timerCount();
  notify();
  assert.equal(timerCount(), baseline + 1);
  buffer.setFile(null);
  assert.equal(timerCount(), baseline);
  // A notification already queued by the old provider must stay inert.
  notify();
  assert.equal(timerCount(), baseline);
});
