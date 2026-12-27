"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Writable } = require("node:stream");
const temporaryDirectory = require("../../helpers/temp-directory");
const PendingDigest = require("../../../src/buffer/file/pending-digest");
const TextStore = require("../../../src/buffer/text-store");
const { PieceTree } = require("../../../src/text/model/text-model");

const initial = { readAhead: true, digestOnLoad: true, patch: false };
function digest(text) {
  return crypto.createHash("sha256").update(Buffer.from(text, "utf16le")).digest("hex");
}

test("session waiters follow completion, synchronous reads and cancellation without forcing work", async (t) => {
  t.mock.timers.enable({ apis: ["setImmediate"] });
  for (const action of ["complete", "finish", "stop"]) {
    const pending = new PendingDigest();
    pending.update("base");
    pending.start();
    const first = pending.whenPending();
    assert.ok(first instanceof Promise);
    assert.equal(pending.whenPending(), first);
    if (action === "complete") t.mock.timers.tick(1);
    else pending[action]();
    await first;
    assert.equal(pending.whenPending(), null);
    assert.equal(pending.finish(), digest("base"));
  }
});

test("a synchronous digest read resumes the background hash exactly once", (t) => {
  const part = "a".repeat(65535);
  const expected = digest(part + "😀\r\nend");
  const pending = new PendingDigest();
  const updates = t.mock.method(crypto.Hash.prototype, "update");
  const chunks = [part + "\ud83d", "\ude00\r", "\nend"];
  for (const chunk of chunks) pending.update(chunk);
  pending.start();
  assert.equal(updates.mock.callCount(), 0);
  assert.equal(pending.advance(0), false);
  assert.equal(updates.mock.callCount(), 1);
  assert.equal(pending.finish(), expected);
  assert.equal(pending.finish(), expected);
  assert.deepEqual(
    updates.mock.calls.map((call) => call.arguments[0]),
    chunks,
  );
});

test("large native reads hash decoded parts including decoder tails without a second tree walk", async (t) => {
  const file = path.join(temporaryDirectory(t), "sample.lst");
  const utf8 = Buffer.concat([
    Buffer.from("\ufeff" + "x".repeat(65532) + "😀\r\n"),
    Buffer.from([0xf0, 0x9f]),
  ]);
  const chunks = t.mock.method(PieceTree.prototype, "chunks");
  for (const [encoding, bytes] of [
    ["utf8", utf8],
    ["utf16le", Buffer.from("a\ud800b\r\n\udfff", "utf16le")],
    ["windows1252", Buffer.from([0x41, 0x80, 0x0d, 0x0a])],
  ]) {
    fs.writeFileSync(file, bytes);
    const store = new TextStore();
    await store.load(file, { ...initial, encoding });
    const handle = store.captureBaseDigest();
    assert.ok(handle instanceof PendingDigest);
    const decoded = require("iconv-lite").decode(bytes, encoding, { stripBOM: false });
    store.setText("unsaved");
    assert.equal(store.baseTextDigest(), digest(decoded), encoding);
    assert.equal(handle.finish(), store.baseTextDigest());
  }
  assert.equal(chunks.mock.callCount(), 0);
});

test("rejected and cancelled reads never schedule a digest", async (t) => {
  const file = path.join(temporaryDirectory(t), "sample.lst");
  fs.writeFileSync(file, "first");
  const store = new TextStore();
  const start = t.mock.method(PendingDigest.prototype, "start");
  await store.load(file, initial, () => false);
  await assert.rejects(store.load(file, { ...initial, signal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  await store.load(file, initial, () => {
    store.setText("intervening edit");
  });
  assert.equal(start.mock.callCount(), 0);
  assert.equal(store.getText(), "intervening edit");
  assert.equal(store.baseTextDigest(), digest(""));
});

test("unchanged reload shares the pending hash and a committed save retires it", async (t) => {
  const file = path.join(temporaryDirectory(t), "sample.lst");
  fs.writeFileSync(file, "base");
  const store = new TextStore();
  await store.load(file, initial);
  const original = store.captureBaseDigest();
  const stop = t.mock.method(original, "stop");
  await store.load(file, { force: true });
  assert.equal(store.captureBaseDigest(), original);
  store.setText("edited");
  const commit = await store.save(
    new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
    "utf8",
    { deferCommit: true },
  );
  assert.equal(stop.mock.callCount(), 0);
  commit();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(original.finish(), digest("base"));
  assert.equal(store.baseTextDigest(), digest("edited"));
});

test("concurrent files share one slice per turn and release the timer after the last result", (t) => {
  t.mock.timers.enable({ apis: ["setImmediate"] });
  let now = 0;
  t.mock.method(performance, "now", () => (now += 3));
  const updates = t.mock.method(crypto.Hash.prototype, "update");
  const a = new PendingDigest(),
    b = new PendingDigest();
  a.update("a1");
  a.update("a2");
  b.update("b1");
  a.start();
  b.start();
  assert.equal(updates.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.deepEqual(
    updates.mock.calls.map((call) => call.arguments[0]),
    ["a1", "b1", "a2"],
  );
  const advance = t.mock.method(PendingDigest.prototype, "advance");
  assert.equal(a.finish(), digest("a1a2"));
  assert.equal(b.finish(), digest("b1"));
  t.mock.timers.tick(10);
  assert.equal(advance.mock.callCount(), 0);
});

test("a failed background update is reported only to its own digest consumer", (t) => {
  t.mock.timers.enable({ apis: ["setImmediate"] });
  const expected = digest("other");
  const error = new Error("hash update failed");
  const update = t.mock.method(crypto.Hash.prototype, "update");
  update.mock.mockImplementationOnce(() => {
    throw error;
  });
  const a = new PendingDigest(),
    b = new PendingDigest();
  a.update("unavailable");
  a.start();
  b.update("other");
  b.start();
  t.mock.timers.tick(1);
  t.mock.timers.tick(1);
  assert.throws(() => a.finish(), error);
  assert.equal(b.finish(), expected);
});

test("replacing a digest retires pending work even when a reload shares the same root", async (t) => {
  t.mock.timers.enable({ apis: ["setImmediate"] });
  const file = path.join(temporaryDirectory(t), "sample.lst");
  fs.writeFileSync(file, "same");
  const store = new TextStore();
  await store.load(file, initial);
  const old = store.captureBaseDigest();
  const advance = t.mock.method(old, "advance");
  await store.load(file, initial);
  t.mock.timers.tick(10);
  assert.equal(advance.mock.callCount(), 0);
  assert.equal(store.baseTextDigest(), digest("same"));
  assert.equal(old.finish(), digest("same"));
});
