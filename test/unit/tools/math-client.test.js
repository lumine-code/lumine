"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MathWorkerClient } = require("../../../src/tools/math/client");

function setup(t, options = {}) {
  const workers = [];
  const client = new MathWorkerClient({
    ...options,
    start() {
      const worker = new EventTarget();
      worker.requests = [];
      worker.postMessage = (data) => worker.requests.push(data);
      worker.terminate = t.mock.fn();
      worker.ready = () => worker.onmessage({ data: { type: "ready" } });
      worker.reply = (data) => worker.onmessage({ data });
      const record = { worker, release: t.mock.fn() };
      workers.push(record);
      return record;
    },
  });
  t.after(() => client.dispose());
  return { client, workers };
}

test("Node worker starts on demand, handles a warm request and cancels without losing another session", async (t) => {
  const client = new MathWorkerClient();
  t.after(() => client.dispose());
  assert.equal(client.record, null);
  const formula = { tex: "\\mathbb{R}", display: false };
  const [runs] = await Promise.all([client.request("batch", [formula]), client.request("warm")]);
  assert.match(runs[0].svg, /data-c="211D"/);
  const worker = client.record;
  const controller = new AbortController();
  const first = client.request("batch", Array(128).fill(formula), {
    signal: controller.signal,
    sessionId: 1,
  });
  const second = client.request("latex", "Example $x$", { sessionId: 2 });
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  const [text, math] = await second;
  assert.equal(text.text, "Example ");
  assert.match(math.svg, /<svg/);
  assert.equal(client.record, worker);
});

test("one lazy startup serves overlapping warm-ups and sends just the next request", async (t) => {
  const { client, workers } = setup(t);
  const signal = AbortSignal.abort();
  await assert.rejects(client.request("warm", null, { signal }), { name: "AbortError" });
  assert.equal(workers.length, 0);
  const warm = client.request("warm");
  const next = client.request("warm");
  const first = client.request("latex", "$a$");
  const second = client.request("latex", "$b$");
  const [{ worker }] = workers;
  assert.equal(worker.requests.length, 1);
  assert.equal(worker.requests[0].type, "init");
  worker.ready();
  await Promise.all([warm, next, client.request("warm")]);
  assert.equal(worker.requests.length, 2);
  const { id } = worker.requests[1];
  worker.reply({ id, runs: [] });
  assert.deepEqual(await first, []);
  assert.equal(worker.requests[2].payload, "$b$");
  worker.reply({ id, runs: [1] });
  worker.reply({ id: worker.requests[2].id, runs: [2] });
  assert.deepEqual(await second, [2]);
  assert.equal(workers.length, 1);
});

test("session disposal retires its active and queued requests and keeps newer work", async (t) => {
  const { client, workers } = setup(t);
  const active = client.request("latex", "$a$", { sessionId: 1 });
  const stale = client.request("latex", "$b$", { sessionId: 1 });
  const live = client.request("latex", "$c$", { sessionId: 2 });
  const [{ worker }] = workers;
  worker.ready();
  client.disposeSession(1);
  await Promise.all([assert.rejects(active, /disposed/), assert.rejects(stale, /disposed/)]);
  assert.deepEqual(
    worker.requests.map((request) => request.type),
    ["init", "latex", "cancel", "dispose"],
  );
  worker.reply({ id: worker.requests[1].id, runs: [] });
  assert.equal(worker.requests.at(-1).payload, "$c$");
  worker.reply({ id: worker.requests.at(-1).id, runs: [] });
  assert.deepEqual(await live, []);
  const controller = new AbortController();
  const pending = client.request("latex", "$d$");
  const queued = client.request("latex", "$e$", { signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  worker.reply({ id: worker.requests.at(-1).id, error: { message: "one failed", code: "TEST" } });
  await assert.rejects(pending, { code: "TEST" });
  assert.equal(worker.requests.at(-1).payload, "$d$");
  assert.equal(worker.terminate.mock.callCount(), 0);
});

test("startup and conversion have independent timeouts and retired workers cannot signal readiness", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, workers } = setup(t, { startupMs: 2000, timeoutMs: 500 });
  const cold = client.request("warm");
  t.mock.timers.tick(2000);
  await assert.rejects(cold, /startup timed out/);
  const stale = workers[0];
  const next = client.request("latex", "$a$");
  stale.worker.ready();
  const current = workers[1];
  t.mock.timers.tick(1999);
  assert.equal(current.worker.requests.length, 1);
  current.worker.ready();
  t.mock.timers.tick(499);
  assert.equal(current.worker.terminate.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await assert.rejects(next, /conversion timed out/);
  for (const { worker, release } of workers) {
    assert.equal(worker.terminate.mock.callCount(), 1);
    assert.equal(release.mock.callCount(), 1);
  }
  const recovered = client.request("warm");
  workers[2].worker.ready();
  await recovered;
});

test("failed workers release pending jobs, malformed replies never reach consumers, closure is final", async (t) => {
  const { client, workers } = setup(t);
  for (const fail of [
    (worker) => worker.dispatchEvent(new Event("messageerror")),
    (worker) => worker.onerror({ message: "broken" }),
    (worker) => worker.reply({ id: worker.requests.at(-1).id, runs: {} }),
  ]) {
    const first = client.request("latex", "$a$");
    const second = client.request("warm");
    const { worker, release } = workers.at(-1);
    worker.ready();
    fail(worker);
    await Promise.all([assert.rejects(first), assert.rejects(second)]);
    assert.equal(release.mock.callCount(), 1);
  }
  const pending = client.request("warm");
  client.dispose();
  client.dispose();
  await assert.rejects(pending, /disposed/);
  await assert.rejects(client.request("warm"), /disposed/);
  assert.equal(workers.at(-1).release.mock.callCount(), 1);
});
