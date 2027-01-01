"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextSnapshotWriter = require("../../../src/session/snapshots/text-snapshot-writer");

test("bounds a process startup and ignores late child messages after timeout", async (t) => {
  const { EventEmitter } = require("node:events");
  const child = new EventEmitter();
  child.pid = 1;
  child.send = t.mock.fn();
  child.kill = t.mock.fn();
  t.mock.method(require("node:child_process"), "fork", () => child);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writer = new TextSnapshotWriter(":memory:", null);
  const failed = assert.rejects(writer.ready, /failed to start/);
  t.mock.timers.tick(10000);
  await failed;
  assert.equal(child.kill.mock.callCount(), 1);
  child.emit("message", { id: child.send.mock.calls[0].arguments[0].id });
  child.emit("disconnect");
  child.emit("exit", 0);
  await assert.rejects(writer.write([]), /failed to start/);
  assert.equal(child.kill.mock.callCount(), 1);
});

function mockWorker(t) {
  const calls = [];
  const worker = {
    terminate: t.mock.fn(),
    postMessage: (data) => calls.push(data),
  };
  const thread = { worker, release: t.mock.fn() };
  const writer = new TextSnapshotWriter(":memory:", thread);
  const answer = (request, extra = {}) =>
    worker.onmessage?.({ data: { id: request.id, ...extra } });
  return { writer, worker, calls, thread, answer };
}

test("acknowledges each snapshot batch and closes its isolated thread once", async (t) => {
  const { writer, worker, calls, thread, answer } = mockWorker(t);
  const writing = writer.write([["root", Buffer.from("x"), null, null]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, "open");
  answer(calls[0]);
  await writer.ready;
  await Promise.resolve();
  assert.equal(calls[1].type, "write");
  answer(calls[1]);
  await writing;
  const closing = writer.close();
  assert.ok(writer.close() === closing);
  await Promise.resolve();
  assert.equal(calls[2].type, "close");
  assert.equal(worker.terminate.mock.callCount(), 0);
  answer(calls[2]);
  await closing;
  assert.equal(worker.terminate.mock.callCount(), 1);
  assert.equal(thread.release.mock.callCount(), 1);
  await assert.rejects(writer.write([]), /is closed/);
});

test("times out worker startup separately and ignores late replies after cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = mockWorker(t);
  const old = first.worker.onmessage;
  const failed = assert.rejects(first.writer.ready, /failed to start/);
  t.mock.timers.tick(10000);
  await failed;
  assert.equal(first.worker.terminate.mock.callCount(), 1);
  assert.equal(first.thread.release.mock.callCount(), 1);
  old({ data: { id: first.calls[0].id } });
  const second = mockWorker(t);
  second.answer(second.calls[0]);
  await second.writer.ready;
  const work = second.writer.write([]);
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(second.worker.terminate.mock.callCount(), 0);
  const reply = second.worker.onmessage;
  const error = new Error("cancel pending snapshot");
  const cancelled = assert.rejects(work, (e) => e === error);
  second.writer.abort(error);
  reply({ data: { id: second.calls[1].id } });
  await cancelled;
  await assert.rejects(second.writer.close(), (e) => e === error);
  assert.equal(second.worker.terminate.mock.callCount(), 1);
  assert.equal(second.thread.release.mock.callCount(), 1);
});

test("releases a stalled write, a failed open and a failed send even after a late message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["write", "open", "post", "message", "load"]) {
    const x = mockWorker(t);
    const onMessage = x.worker.onmessage;
    let promise;
    if (action === "write" || action === "post") {
      x.answer(x.calls[0]);
      await x.writer.ready;
      if (action === "post")
        x.worker.postMessage = () => {
          throw new Error("send failed");
        };
      promise = x.writer.write([["key", null, null, null]]);
      await Promise.resolve();
    } else promise = x.writer.ready;
    const captured = promise.catch((error) => error);
    if (action === "write") t.mock.timers.tick(60_000);
    else if (action === "message") x.worker.onmessageerror({});
    else if (action === "load") x.worker.onerror({ message: "worker unavailable" });
    else if (action === "open") x.answer(x.calls[0], { error: "bad database" });
    const error = await captured;
    assert.ok(error instanceof Error, action);
    if (action === "write") assert.match(error.message, /time limit/);
    assert.equal(x.worker.terminate.mock.callCount(), 1);
    assert.equal(x.thread.release.mock.callCount(), 1);
    onMessage({ data: { id: x.calls[0].id } });
    x.writer.abort();
    await assert.rejects(x.writer.close(), (e) => e === error);
    await assert.rejects(x.writer.write([]), (e) => e === error);
    assert.equal(x.thread.release.mock.callCount(), 1);
  }
});
