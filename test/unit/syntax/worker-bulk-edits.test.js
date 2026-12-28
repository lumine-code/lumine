"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { Worker } = require("node:worker_threads");
const { idleDisposals } = require("../../../src/base/idle-disposal-queue");
const { bulkEditLimit } = require("../../../src/syntax/tree-sitter/parser");
const openDocument = require("../../helpers/syntax-worker-document");

async function setup(t, count, newline = "\n") {
  const line = "x = 0" + newline;
  const text = line.repeat(count);
  const { host, data } = await openDocument({ text });
  t.after(() => host.close());
  const { buffer, mode } = host.sessions.get(data.session);
  const edit = async (changes, stream = false) => {
    const request = {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
    };
    if (!stream) return host.dispatch("edit", { ...request, changes });
    await host.dispatch("edit-begin", { ...request, count: changes.length });
    for (let i = 0; i < changes.length; i += 64)
      await host.dispatch("edit-chunk", { ...data, changes: changes.slice(i, i + 64) });
    return host.dispatch("edit-commit", data);
  };
  const insert = Array.from({ length: count }, (_, row) => {
    const startIndex = row * line.length + 1;
    return { startIndex, oldEndIndex: startIndex, text: "y" };
  }).reverse();
  const remove = Array.from({ length: count }, (_, row) => {
    const startIndex = row * (line.length + 1) + 1;
    return { startIndex, oldEndIndex: startIndex + 1, text: "" };
  }).reverse();
  return { mode, buffer, edit, insert, remove, text, settle: () => host.dispatch("settle", data) };
}

for (const stream of [false, true]) {
  test(`coalesces repeated ${stream ? "streamed" : "direct"} bulk undo and redo in the worker`, async (t) => {
    const count = bulkEditLimit + Number(stream);
    const { mode, buffer, edit, insert, remove, settle, text } = await setup(t, count, "\r\n");
    const published = [];
    buffer.onDidApplyChanges((batch) => published.push([batch.origin, batch.changes.length]));
    const initial = mode.rootLanguageLayer.backgroundTree;
    const parse = t.mock.method(mode, "parse");
    await edit(insert, stream);
    assert.equal(parse.mock.callCount(), 0);
    assert.ok(mode.rootLanguageLayer.backgroundTree === initial);
    assert.ok(mode.lastBulkEditAt == null, "one batch does not pay a quiet period");
    assert.equal(buffer.getText(), text.replaceAll("x", "xy"));
    await edit(remove, stream);
    assert.equal(buffer.getText(), text);
    assert.ok(mode.lastBulkEditAt != null);
    await edit(insert, stream);
    assert.deepEqual(published, Array(3).fill(["syntax-sync", count]));
    const release = mode.acquireInputParsePriority(-1);
    try {
      assert.equal(mode.waitForRootUpdate(), null);
      await settle();
    } finally {
      release();
    }
    const tree = mode.rootLanguageLayer.tree;
    assert.equal(tree.revision, buffer.getTextRevision());
    assert.equal(tree.rootNode.hasError, false);
    assert.equal(tree.input, buffer.getText());
    assert.equal(initial.input, text);
    assert.equal(mode.lastBulkEditAt, null);
    assert.equal(mode.shouldParseSynchronously(), true);
  });
}

test("keeps isolated small worker changes and ordinary editor transactions synchronous", async (t) => {
  const { mode, buffer, edit, insert, settle } = await setup(t, bulkEditLimit);
  const sync = t.mock.method(mode, "parse");
  await edit(insert.slice(1));
  assert.ok(sync.mock.callCount() > 0);
  await settle();
  sync.mock.resetCalls();
  buffer.transact(() => {
    for (let row = bulkEditLimit - 1; row >= 0; row--) buffer.insert([row, 0], "_");
  });
  assert.ok(sync.mock.callCount() > 0);
  await settle();
  assert.equal(mode.rootLanguageLayer.tree.input, buffer.getText());
});

test("counts physical splices even when an adjacent change compacts to one range", async (t) => {
  const { mode, buffer, edit, settle, text } = await setup(t, 3);
  const applied = [];
  buffer.onDidApplyChanges((batch) => applied.push(batch.changes.length));
  const sync = t.mock.method(mode, "parse");
  await edit(
    Array.from({ length: bulkEditLimit }, () => ({ startIndex: 0, oldEndIndex: 0, text: "#" })),
  );
  assert.deepEqual(applied, [bulkEditLimit]);
  assert.equal(sync.mock.callCount(), 0);
  await settle();
  assert.equal(mode.rootLanguageLayer.tree.input, "#".repeat(bulkEditLimit) + text);
});

test("a worker releases collected trees between jobs during continuous input", async (t) => {
  const original = idleDisposals.quietMs;
  const worker = new Worker(
    `
    const { parentPort } = require("node:worker_threads");
    const queue = require(${JSON.stringify(require.resolve("../../../src/base/idle-disposal-queue"))}).idleDisposals;
    const bootstrap = require(${JSON.stringify(require.resolve("../../../src/syntax/worker/bootstrap"))});
    const { host, endpoint } = bootstrap.connect({ postMessage() {} });
    const tasks = [];
    queue.schedule = (fn) => tasks.push(fn);
    queue.now = () => 0;
    let disposed = false;
    queue.didEdit();
    queue.add("unreachable", () => { disposed = true; });
    const deferred = !disposed;
    tasks.shift()();
    parentPort.postMessage({ deferred, disposed, budget: queue.budgetMs });
    endpoint.close();
    host.close();
  `,
    { eval: true },
  );
  t.after(() => worker.terminate());
  const [result] = await once(worker, "message");
  assert.deepEqual(result, { deferred: true, disposed: true, budget: idleDisposals.budgetMs });
  assert.equal(idleDisposals.quietMs, original);
});
