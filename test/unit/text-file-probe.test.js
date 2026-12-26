"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { it } = require("node:test");
const TextFileProbe = require("../../src/workspace/items/text-file-probe");
const temporaryDirectory = require("../helpers/temp-directory");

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
