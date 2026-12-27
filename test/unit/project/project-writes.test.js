const { test } = require("node:test");
const assert = require("node:assert/strict");
const ProjectWrites = require("../../../src/project/buffers/writes");

test("a write started by another write keeps the session open until both settle", async () => {
  const writes = new ProjectWrites();
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  const completed = writes.track(
    first.promise.then(() => {
      writes.track(next.promise);
      return "saved";
    }),
  );
  let idle = false;
  const waiting = writes.whenIdle().then(() => {
    idle = true;
  });
  first.resolve();
  assert.equal(await completed, "saved");
  assert.equal(writes.pending, true);
  assert.equal(idle, false);
  next.resolve();
  await waiting;
  assert.equal(writes.pending, false);
});

test("a write failure refuses this close without poisoning a future retry", async () => {
  const writes = new ProjectWrites();
  const gate = Promise.withResolvers();
  const failure = new Error("storage unavailable");
  const saving = writes.track(gate.promise);
  const closing = writes.whenIdle();
  gate.reject(failure);
  await Promise.all([assert.rejects(saving, failure), assert.rejects(closing, failure)]);
  assert.equal(writes.pending, false);
  await writes.whenIdle();
});
