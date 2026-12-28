const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const createWorkerService = require("../../helpers/syntax-worker-service");

const nextTurn = () => new Promise(setImmediate);

// Hold the edit acknowledgement separately from the input reply. This lets
// the tests control ordering without depending on worker or timer latency.
async function setup(t, { streamed = false } = {}) {
  const { service, clients } = createWorkerService();
  const buffer = new TextBuffer("first\n  a");
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  t.after(() => {
    gate.resolve();
    service.dispose();
    buffer.destroy();
  });
  await session.chain;
  const sent = [];
  const client = clients[0];
  client.request = async (operation, data) => {
    sent.push(operation);
    if (operation === (streamed ? "edit-commit" : "edit")) {
      entered.resolve();
      await gate.promise;
    }
    return {
      revision: data.revision,
      generation: 0,
      value:
        operation === "input-indent" || operation === "prepared-indent"
          ? { count: 1, levels: [[1, 0]] }
          : operation,
    };
  };
  buffer.append(streamed ? "q".repeat(65537) : "b");
  await entered.promise;
  const input = (signal) => {
    const end = buffer.getEndPosition();
    return service.prepareInputIndentation(session, {
      changes: [
        {
          startIndex: buffer.getLength(),
          oldEndIndex: buffer.getLength(),
          oldRange: new TextBuffer.Range(end, end),
          newText: "c",
        },
      ],
      ranges: [[1, 1]],
      tabLength: 2,
      options: { isPastedText: false },
      signal,
    });
  };
  return { service, buffer, session, sent, gate, input };
}

function move({ service, session }, onChunk, options = {}, ranges = [[1, 1]]) {
  return service.prepareIndentation(
    session,
    [
      {
        startIndex: 0,
        oldEndIndex: 6,
        oldRange: new TextBuffer.Range([0, 0], [1, 0]),
        newText: "",
      },
      {
        startIndex: 4,
        oldEndIndex: 4,
        oldRange: new TextBuffer.Range([0, 4], [0, 4]),
        newText: "\nfirst",
      },
    ],
    ranges,
    2,
    { isPastedText: false, ...options },
    onChunk,
  );
}

test("sends a bounded move ahead of paint without publishing before its edit", async (t) => {
  const context = await setup(t);
  const { service, session, sent, gate } = context;
  const paint = service.request(session, "view");
  const chunks = [];
  const result = move(context, (levels) => chunks.push(levels));
  await nextTurn();
  const early = sent.slice();
  assert.deepEqual(chunks, []);
  gate.resolve();
  await Promise.all([result, paint]);
  assert.deepEqual(early, ["edit", "prepared-indent"]);
  assert.deepEqual(sent, ["edit", "prepared-indent", "view"]);
  assert.deepEqual(chunks, [[[1, 0]]]);
});

for (const reason of ["abort", "close", "another edit", "failed edit"]) {
  test(`discards early move levels after ${reason} before acknowledgement`, async (t) => {
    const context = await setup(t);
    const { service, session, sent, gate, buffer } = context;
    const controller = new AbortController();
    const chunks = [];
    const task = move(context, (levels) => chunks.push(levels), { signal: controller.signal });
    const obsolete = assert.rejects(task, { name: "AbortError" });
    await nextTurn();
    const early = sent.slice();
    if (reason === "abort") controller.abort();
    if (reason === "close") service.release(session);
    if (reason === "another edit") buffer.append("new");
    if (reason === "failed edit") gate.reject(new Error("Edit rejected"));
    gate.resolve();
    await obsolete;
    assert.deepEqual(early, ["edit", "prepared-indent"]);
    assert.deepEqual(chunks, []);
  });
}

for (const reason of ["paste", "streamed ranges", "streamed edit"]) {
  test(`keeps the normal edit barrier for a ${reason} request`, async (t) => {
    const context = await setup(t, { streamed: reason === "streamed edit" });
    const ranges = reason === "streamed ranges" ? [[0, 128]] : [[1, 1]];
    const task = move(context, () => {}, { isPastedText: reason === "paste" }, ranges);
    await nextTurn();
    assert.equal(context.sent.includes("prepared-indent"), false);
    context.gate.resolve();
    await task;
    assert.equal(context.sent.at(-1), "prepared-indent");
  });
}

test("input follows a posted edit before paint but waits for confirmation to publish", async (t) => {
  const { service, session, sent, gate, input } = await setup(t);
  const view = service.request(session, "view");
  const analysis = service.request(session, "analyze");
  let published = false;
  const typing = input().then((result) => {
    published = true;
    return result;
  });
  await nextTurn();
  const early = { operations: sent.slice(), published };
  gate.resolve();
  assert.deepEqual(await Promise.all([typing, view, analysis]), [
    { kind: "ready", levels: [[1, 0]] },
    "view",
    "analyze",
  ]);
  assert.deepEqual(early, { operations: ["edit", "input-indent"], published: false });
  assert.deepEqual(sent, ["edit", "input-indent", "view", "analyze"]);
});

test("input with a stream callback stays behind the edit acknowledgement", async (t) => {
  const { service, session, sent, gate } = await setup(t);
  const pending = service.request(
    session,
    "input-indent",
    {
      inline: true,
      target: 22,
    },
    { onChunk: () => assert.fail("unexpected chunk") },
  );
  await nextTurn();
  const operations = sent.slice();
  gate.resolve();
  await pending;
  assert.deepEqual(operations, ["edit"]);
  assert.deepEqual(sent, ["edit", "input-indent"]);
});

for (const reason of [
  "abort",
  "close",
  "another edit",
  "path change",
  "generation",
  "failed edit",
]) {
  test(`an early input result cannot survive ${reason} before acknowledgement`, async (t) => {
    const { service, session, buffer, input, gate, sent } = await setup(t);
    const controller = new AbortController();
    const obsolete = assert.rejects(input(controller.signal), { name: "AbortError" });
    await nextTurn();
    const early = sent.slice();
    if (reason === "abort") controller.abort();
    if (reason === "close") service.release(session);
    if (reason === "another edit") buffer.append("new");
    if (reason === "path change") buffer.emitter.emit("did-change-path", "another.js");
    if (reason === "generation") session.generation++;
    if (reason === "failed edit") gate.reject(new Error("Edit rejected"));
    if (reason === "abort" || reason === "close") await obsolete;
    gate.resolve();
    await obsolete;
    assert.deepEqual(early, ["edit", "input-indent"]);
  });
}

for (const reason of ["streamed edit", "queued edit", "path", "root ranges"]) {
  test(`input cannot overtake a ${reason}`, async (t) => {
    const { service, buffer, session, sent, gate, input } = await setup(t, {
      streamed: reason === "streamed edit",
    });
    if (reason === "queued edit") buffer.append("new");
    if (reason === "path") buffer.emitter.emit("did-change-path", "example.js");
    if (reason === "root ranges") service.updateRootRanges(session);
    const typing = input();
    await nextTurn();
    gate.resolve();
    assert.equal(sent.includes("input-indent"), false);
    assert.equal((await typing).kind, "ready");
    assert.equal(sent.at(-1), "input-indent");
    if (reason === "queued edit") assert.deepEqual(sent, ["edit", "edit", "input-indent"]);
  });
}
