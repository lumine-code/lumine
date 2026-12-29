const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const createWorkerService = require("../../helpers/syntax-worker-service");

const nextTurn = () => new Promise(setImmediate);
const packet = (scopes) => ({ labels: new Uint32Array([0]), values: [scopes] });

async function setup(t) {
  const { service, clients } = createWorkerService();
  const buffer = new TextBuffer("abc\ndef");
  const events = [];
  const session = service.acquire(buffer, { scopeName: "source.js" }, ({ event }) =>
    events.push(event),
  );
  t.after(() => {
    service.dispose();
    buffer.destroy();
  });
  await session.chain;
  const client = clients[0];
  const request = client.request.bind(client);
  const queries = [];
  client.request = (operation, data, options) => {
    if (operation !== "points") return request(operation, data, options);
    // A worker can have posted a reply before its cancellation arrived.
    // Allow tests to deliver that reply even after the last waiter leaves.
    const pending = Promise.withResolvers();
    const { generation } = session;
    queries.push({
      data,
      signal: options.signal,
      reply: (scopes) =>
        pending.resolve({
          revision: data.revision,
          generation,
          syntaxReady: true,
          value: { scopes },
        }),
    });
    return pending.promise;
  };
  const scope = (onChunk, { signal, at = [0, 1] } = {}) =>
    service.request(
      session,
      "points",
      { kind: "scopes", positions: new Float64Array(at) },
      { signal, onChunk },
    );
  return { service, buffer, session, client, queries, scope, events };
}

test("simultaneous caret scopes share one reply with isolated packets and acknowledgements", async (t) => {
  const { scope, queries, session, buffer } = await setup(t);
  const gate = Promise.withResolvers();
  const scopes = ["source.js", "variable.other.js"];
  let slowDone = false;
  const slow = scope(async (chunk) => {
    assert.deepEqual(chunk, packet(scopes));
    chunk.labels[0] = 9;
    chunk.values[0][0] = "changed";
    chunk.values.push(["extra"]);
    await gate.promise;
  }).then((result) => {
    slowDone = true;
    return result;
  });
  const received = [];
  const fast = scope((chunk) => received.push(chunk));
  await nextTurn();
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].data, {
    kind: "scopes",
    positions: new Float64Array([0, 1]),
    session: session.id,
    revision: buffer.getTextRevision(),
    inline: true,
  });
  queries[0].reply(scopes);
  await nextTurn();
  assert.equal(slowDone, false);
  assert.deepEqual(received, [packet(["source.js", "variable.other.js"])]);
  assert.deepEqual(await fast, { count: 1 });
  gate.resolve();
  assert.deepEqual(await slow, { count: 1 });

  const later = scope((chunk) => received.push(chunk));
  await nextTurn();
  assert.equal(queries.length, 2);
  queries[1].reply(["source.js"]);
  await later;
  assert.deepEqual(received.at(-1), packet(["source.js"]));
});

test("cancelling one caret scope leaves the other caller and its worker request alive", async (t) => {
  const { scope, queries } = await setup(t);
  const controller = new AbortController();
  const callback = t.mock.fn();
  const cancelled = assert.rejects(scope(callback, { signal: controller.signal }), {
    name: "AbortError",
  });
  const received = [];
  const retained = scope((chunk) => received.push(chunk));
  await nextTurn();
  controller.abort();
  await cancelled;
  assert.equal(queries.length, 1);
  assert.equal(queries[0].signal.aborted, false);
  queries[0].reply(["source.js"]);
  await retained;
  assert.deepEqual(received, [packet(["source.js"])]);
  assert.equal(callback.mock.callCount(), 0);
});

test("a late response cannot publish or evict the replacement after both callers cancel", async (t) => {
  const { scope, queries } = await setup(t);
  const callers = [new AbortController(), new AbortController()];
  const received = [];
  const save = (chunk) => received.push(chunk);
  const cancelled = callers.map(({ signal }) =>
    assert.rejects(scope(save, { signal }), { name: "AbortError" }),
  );
  await nextTurn();
  for (const caller of callers) caller.abort();
  await Promise.all(cancelled);
  assert.equal(queries[0].signal.aborted, true);
  const replacement = scope(save);
  await nextTurn();
  queries[0].reply(["obsolete"]);
  await nextTurn();
  const joined = scope(save);
  await nextTurn();
  assert.equal(queries.length, 2);
  queries[1].reply(["current"]);
  await Promise.all([replacement, joined]);
  assert.deepEqual(received, [packet(["current"]), packet(["current"])]);
});

test("different caret positions and text revisions never share a response", async (t) => {
  const { scope, queries, buffer, session } = await setup(t);
  const received = [];
  const save = (chunk) => received.push(chunk);
  const other = scope(save, { at: [1, 1] });
  const old = assert.rejects(scope(save), { name: "AbortError" });
  await nextTurn();
  assert.deepEqual(
    queries.map(({ data }) => [...data.positions]),
    [
      [1, 1],
      [0, 1],
    ],
  );
  queries[0].reply(["other"]);
  await other;
  buffer.append("x");
  await session.chain;
  const current = scope(save);
  await nextTurn();
  assert.equal(queries.length, 3);
  assert.notEqual(queries[2].data.revision, queries[1].data.revision);
  queries[2].reply(["current"]);
  await current;
  queries[1].reply(["obsolete"]);
  await old;
  assert.deepEqual(received, [packet(["other"]), packet(["current"])]);
});

for (const reason of ["abort", "edit", "worker replacement"]) {
  test(`cannot confirm a paused scope consumer after ${reason}`, async (t) => {
    const { scope, queries, buffer, client, events } = await setup(t);
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const controller = new AbortController();
    const pending = scope(
      async () => {
        entered.resolve();
        await gate.promise;
      },
      { signal: controller.signal },
    );
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await nextTurn();
    queries[0].reply(["source.js"]);
    await entered.promise;
    if (reason === "abort") {
      controller.abort();
      // Aborting a waiter must not depend on the consumer finishing.
      await rejected;
    } else if (reason === "edit") buffer.append("x");
    else client.close();
    gate.resolve();
    await rejected;
    assert.equal(events.includes("settled"), false);
  });
}

test("releasing a document retires its pending scope callbacks", async (t) => {
  const { scope, queries, service, session } = await setup(t);
  const callback = t.mock.fn();
  const pending = assert.rejects(scope(callback), { name: "AbortError" });
  await nextTurn();
  service.release(session);
  assert.equal(queries[0].signal.aborted, true);
  queries[0].reply(["obsolete"]);
  await pending;
  assert.equal(callback.mock.callCount(), 0);
});

for (const failed of [false, true]) {
  test(`a caret query follows a posted edit and waits for its ${failed ? "failure" : "acknowledgement"}`, async (t) => {
    const { scope, queries, client, buffer } = await setup(t);
    const gate = Promise.withResolvers();
    const request = client.request;
    client.request = (operation, ...args) =>
      operation === "edit" ? gate.promise : request(operation, ...args);
    buffer.append("x");
    const received = [];
    const pending = scope((chunk) => received.push(chunk));
    await nextTurn();
    assert.equal(queries.length, 1);
    queries[0].reply(["current"]);
    await nextTurn();
    assert.deepEqual(received, []);
    if (failed) {
      gate.reject(new Error("Edit rejected"));
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(received, []);
    } else {
      gate.resolve();
      assert.deepEqual(await pending, { count: 1 });
      assert.deepEqual(received, [packet(["current"])]);
    }
  });
}

for (const [kind, coordinates] of [
  ["comments", [0, 1]],
  ["scopes", [0, 1, 1, 1]],
]) {
  test(`a ${kind} stream with ${coordinates.length / 2} positions keeps the normal edit barrier`, async (t) => {
    const { service, session, client, buffer } = await setup(t);
    const gate = Promise.withResolvers();
    const sent = [];
    const count = coordinates.length / 2;
    const positions = new Float64Array(coordinates);
    const chunk = {
      labels: new Uint32Array(count),
      values: [kind === "comments" ? null : ["source.js"]],
    };
    client.request = async (operation, data, options) => {
      sent.push(operation);
      if (operation === "edit") return gate.promise;
      assert.equal(data.inline, undefined);
      await options.onChunk(chunk);
      return { generation: 0, revision: data.revision, value: { count } };
    };
    buffer.append("x");
    const received = [];
    const pending = service.request(
      session,
      "points",
      { kind, positions },
      {
        onChunk: (packet) => received.push(packet),
      },
    );
    await nextTurn();
    assert.deepEqual(sent, ["edit"]);
    gate.resolve();
    assert.deepEqual(await pending, { count });
    assert.deepEqual(sent, ["edit", "points"]);
    assert.deepEqual(received, [chunk]);
  });
}
