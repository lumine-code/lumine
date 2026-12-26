"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { it } = require("node:test");
const TextFileProbe = require("../../../src/workspace/items/text-file-probe");
const temporaryDirectory = require("../../helpers/temp-directory");

const current = () => true;

it("measures disk bytes and treats a missing path as an unsaved file", async (t) => {
  const file = path.join(temporaryDirectory(t, "open-probe-"), "sample.txt");
  const probe = new TextFileProbe();
  assert.equal(await probe.size(file, current), -1);
  const text = "żółć 👋";
  await fs.writeFile(file, text);
  assert.equal(await probe.size(file, current), Buffer.byteLength(text));
  await fs.unlink(file);
});

it("limits concurrent handles, skips retired requests and releases slots after errors", async (t) => {
  const probe = new TextFileProbe();
  const gate = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  const opened = [];
  const closed = [];
  t.mock.method(fs, "open", async (id, flags) => {
    assert.equal(flags, "r");
    opened.push(id);
    peak = Math.max(peak, ++active);
    await gate.promise;
    if (id === 3) {
      active--;
      throw Object.assign(new Error("Busy"), { code: "EBUSY" });
    }
    return {
      async stat() {
        if (id === 5) throw new Error("Cannot stat");
        return { size: id };
      },
      async close() {
        closed.push(id);
        active--;
      },
    };
  });

  const jobs = Array.from({ length: 128 }, (_, id) => probe.size(id, () => id !== 64));
  assert.equal(opened.length, 16);
  gate.resolve();
  const results = await Promise.allSettled(jobs);
  assert.equal(peak, 16);
  assert.equal(active, 0);
  assert.deepEqual(
    opened,
    Array.from({ length: 128 }, (_, i) => i).filter((i) => i !== 64),
  );
  assert.deepEqual(
    closed.sort((a, b) => a - b),
    opened.filter((i) => i !== 3),
  );
  assert.equal(results[3].reason.code, "EBUSY");
  assert.equal(results[5].reason.message, "Cannot stat");
  assert.deepEqual(results[64], { status: "fulfilled", value: -1 });
  assert.deepEqual(results.at(-1), { status: "fulfilled", value: 127 });
  assert.equal(await probe.size(128, current), 128);
});

it("closes a handle that arrives after cancellation without starting the metadata read", async (t) => {
  const probe = new TextFileProbe();
  const incoming = Promise.withResolvers();
  const stat = t.mock.fn();
  const close = t.mock.fn();
  t.mock.method(fs, "open", () => incoming.promise);
  let live = true;
  const pending = probe.size("late", () => live);
  live = false;
  incoming.resolve({ stat, close });
  assert.equal(await pending, -1);
  assert.equal(stat.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
});

it("shares the limit with path classification and removes cancelled waiters in order", async (t) => {
  const probe = new TextFileProbe();
  const gate = Promise.withResolvers();
  let active = 0,
    peak = 0;
  const calls = [];
  t.mock.method(fs, "stat", async (id) => {
    calls.push(id);
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return { isDirectory: () => id % 2 === 0 };
  });
  const first = Array.from({ length: 16 }, (_, i) => probe.kind(i));
  const open = t.mock.method(fs, "open", async (id) => {
    calls.push(id);
    return { stat: async () => ({ size: 12 }), close: async () => {} };
  });
  const controller = new AbortController();
  const size = probe.size(16, current, controller.signal);
  const queued = Array.from({ length: 80 }, (_, i) => probe.kind(17 + i));
  controller.abort();
  assert.equal(await size, -1);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(calls.length, 16);
  gate.resolve();
  const expected = Array.from({ length: 97 }, (_, i) => i).filter((i) => i !== 16);
  assert.deepEqual(
    await Promise.all([...first, ...queued]),
    expected.map((i) => (i % 2 === 0 ? "directory" : "file")),
  );
  assert.deepEqual(calls, expected);
  assert.equal(peak, 16);
  assert.equal(await probe.size(97, current), 12);
});

it("passes a reserved slot through an abort during the handoff", async (t) => {
  const probe = new TextFileProbe();
  const queue = [];
  t.mock.method(fs, "stat", () => {
    const gate = Promise.withResolvers();
    queue.push(gate);
    return gate.promise;
  });
  const stat = { isDirectory: () => false };
  const first = Array.from({ length: 16 }, (_, i) => probe.kind(i));
  const controller = new AbortController();
  const cancelled = probe.kind("next", controller.signal);
  const after = probe.kind("last");
  queue[0].resolve(stat);
  await first[0];
  controller.abort();
  assert.equal(await cancelled, undefined);
  assert.equal(queue.length, 17);
  for (const entry of queue) entry.resolve(stat);
  await Promise.all(first);
  assert.equal(await after, "file");
  const calls = Array.from({ length: 16 }, (_, i) => probe.kind(i));
  assert.equal(queue.length, 33);
  for (const entry of queue) entry.resolve(stat);
  await Promise.all(calls);
});
