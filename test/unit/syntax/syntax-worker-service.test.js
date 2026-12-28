const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("@lumine-code/event-kit");
const setup = require("../../helpers/syntax-worker-service");
const Service = require("../../../src/syntax/worker/service");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");

async function enterEnvironmentYield() {
  // Advance the readiness chain's catch/then, but not its setImmediate yield.
  await Promise.resolve();
  await Promise.resolve();
}

function trackSettlementRequests(client) {
  const request = client.request.bind(client);
  const settlements = [];
  client.request = (operation, data, options) => {
    if (operation !== "settle") return request(operation, data, options);
    const pending = Promise.withResolvers();
    const { signal } = options;
    const abort = () => pending.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    settlements.push({
      session: data.session,
      revision: data.revision,
      signal,
      resolve: (value, generation = 0) =>
        pending.resolve({ revision: data.revision, generation, value, syntaxReady: true }),
    });
    return pending.promise.finally(() => signal.removeEventListener("abort", abort));
  };
  return settlements;
}

const nextTurn = () => new Promise(setImmediate);

test("concurrent settlement shares only the in-flight response for the same document session", async (t) => {
  const { service, clients } = setup();
  const buffer = new TextBuffer("source");
  const grammar = { scopeName: "source.js" };
  const session = service.acquire(buffer, grammar, () => {});
  const otherSession = service.acquire(buffer, grammar, () => {});
  t.after(() => {
    service.dispose();
    buffer.destroy();
  });
  await Promise.all([session.chain, otherSession.chain]);
  const settlements = trackSettlementRequests(clients[0]);
  const caller = new AbortController();
  const reason = new Error("This caller stopped waiting");
  const cancelled = assert.rejects(
    service.settle(session, caller.signal),
    (error) => error === reason,
  );
  const same = Array.from({ length: 3 }, () => service.settle(session));
  const other = service.settle(otherSession);
  await nextTurn();
  assert.deepEqual(
    settlements.map(({ session }) => session),
    [session.id, otherSession.id],
  );
  caller.abort(reason);
  await cancelled;
  assert.equal(settlements[0].signal.aborted, false);

  const value = {
    range: [
      [0, 0],
      [0, 6],
    ],
    parseError: null,
  };
  settlements[0].resolve(value);
  settlements[1].resolve(null);
  assert.deepEqual(await Promise.all(same), [value, value, value]);
  assert.equal(await other, null);

  const later = service.settle(session);
  await nextTurn();
  assert.equal(settlements.length, 3);
  settlements[2].resolve("new response");
  assert.equal(await later, "new response");
});

test("a settlement request is cancelled when all callers stop waiting", async (t) => {
  const { service, clients } = setup();
  const buffer = new TextBuffer("source");
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  t.after(() => {
    service.dispose();
    buffer.destroy();
  });
  await session.chain;
  const settlements = trackSettlementRequests(clients[0]);
  const callers = [new AbortController(), new AbortController()];
  const cancelled = callers.map(({ signal }) =>
    assert.rejects(service.settle(session, signal), { name: "AbortError" }),
  );
  await nextTurn();
  assert.equal(settlements.length, 1);
  for (const caller of callers) caller.abort();
  await Promise.all(cancelled);
  assert.equal(settlements[0].signal.aborted, true);

  const current = service.settle(session);
  await nextTurn();
  assert.equal(settlements.length, 2);
  settlements[1].resolve("new request");
  assert.equal(await current, "new request");
});

for (const invalidate of [
  "text",
  "configuration",
  "generation",
  "session",
  "environment",
  "worker",
])
  test(`settlement rejoins current work after ${invalidate} invalidation`, async (t) => {
    const { service, clients, changeConfiguration } = setup();
    const buffer = new TextBuffer("source");
    const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
    t.after(() => {
      service.dispose();
      buffer.destroy();
    });
    await session.chain;
    const original = trackSettlementRequests(clients[0]);
    const old = service.settle(session);
    await nextTurn();
    assert.equal(original.length, 1);

    if (invalidate === "text") buffer.append(" changed");
    if (invalidate === "configuration")
      changeConfiguration([{ keyPath: "editor.tabLength", source: "user" }]);
    if (invalidate === "generation")
      service.receive({ event: "invalidate", session: session.id, generation: 1 });
    if (invalidate === "session") service.updateRootRanges(session);
    if (invalidate === "environment") service.invalidateEnvironment();
    if (invalidate === "worker") clients[0].close();
    await service.ensureEnvironment();
    await session.chain;

    const active = invalidate === "worker" ? trackSettlementRequests(clients[1]) : original;
    const currentCount = active === original ? 2 : 1;
    const current = service.settle(session);
    await nextTurn();
    assert.equal(active.length, currentCount);
    assert.equal(active.at(-1).revision, buffer.getTextRevision());

    original[0].resolve("obsolete response");
    await nextTurn();
    assert.equal(active.length, currentCount);
    active.at(-1).resolve("current response", session.generation);
    assert.deepEqual(await Promise.all([old, current]), ["current response", "current response"]);
  });

test("a fatal fault without an owner disables all affected sessions without replaying them", async () => {
  const { service, clients } = setup();
  const buffers = [new TextBuffer("one"), new TextBuffer("two")];
  const events = [];
  const sessions = buffers.map((buffer) =>
    service.acquire(buffer, { scopeName: "source.js" }, (event) => events.push(event)),
  );
  try {
    await Promise.all(sessions.map((session) => session.chain));
    service.receive({
      event: "runtime-failure",
      failure: { code: "wasm-failure", fatal: true, message: "unattributed trap" },
    });
    assert.equal(service.client, null);
    assert.equal(service.sessions.size, 0);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].closed, true);
    assert.equal(events.filter((event) => event.event === "unavailable").length, 2);
    for (const session of sessions)
      await assert.rejects(service.settle(session), { name: "AbortError" });
    for (const buffer of buffers) buffer.append(" edited");
    assert.equal(clients.length, 1);
  } finally {
    for (const buffer of buffers) buffer.destroy();
    service.dispose();
  }
});

test("a retired environment task cannot clear a replacement worker's pending configuration", async () => {
  const { service, clients } = setup();
  try {
    const old = service.ensureEnvironment().catch(() => {});
    await enterEnvironmentYield();
    service.disconnect();
    const current = service.ensureEnvironment();
    await Promise.all([old, current]);
    assert.equal(clients.length, 2);
    assert.deepEqual(clients[1].operations, ["environment"]);
    assert.deepEqual(clients[0].operations, []);
    assert.equal(service.environmentDirty, false);
  } finally {
    service.dispose();
  }
});

test(
  "configuration fences responses, stream packets and fold paint until affected sessions are known",
  { timeout: 5000 },
  async () => {
    const { service, clients, changeConfiguration } = setup();
    const documents = ["source.js", "source.json"].map((scopeName) => {
      const buffer = new TextBuffer({ text: "123" });
      const events = [];
      const session = service.acquire(buffer, { scopeName }, (event) => events.push(event.event));
      return { buffer, events, session };
    });
    const started = Promise.withResolvers();
    const configureStarted = Promise.withResolvers();
    const configure = Promise.withResolvers();
    const oldResponses = Promise.withResolvers();
    try {
      await Promise.all(documents.map(({ session }) => session.chain));
      const packets = [];
      let queries = 0;
      clients[0].request = async (operation, data, { onChunk } = {}) => {
        if (operation === "configure") {
          configureStarted.resolve(data);
          return configure.promise;
        }
        if (++queries === 4) started.resolve();
        await oldResponses.promise;
        if (operation === "view") await onChunk(data.session);
        return { revision: data.revision, generation: 0, value: data.session };
      };
      const accepted = [];
      const completed = Promise.allSettled(
        documents.flatMap(({ session }) => [
          service.request(session, "builtin").then((value) => accepted.push(value)),
          service.request(session, "view", {}, { onChunk: (packet) => packets.push(packet) }),
        ]),
      );
      await started.promise;
      const changes = [
        { keyPath: "language-javascript.indent", scopeSelector: ".source.js", source: "user" },
      ];
      changeConfiguration(changes);
      assert.deepEqual((await configureStarted.promise).changes, changes);
      oldResponses.resolve();
      for (const { buffer, session } of documents)
        service.receive({
          event: "paint-folds",
          session: session.id,
          generation: 0,
          revision: buffer.getTextRevision(),
        });
      await new Promise(setImmediate);
      assert.deepEqual(accepted, []);
      assert.deepEqual(packets, []);
      assert.deepEqual(
        documents.map(({ events }) => events),
        [[], []],
      );

      const [{ session: affected }, { session: retained }] = documents;
      service.receive({
        event: "invalidate",
        session: affected.id,
        generation: 1,
        configuration: true,
      });
      configure.resolve();
      const results = await completed;
      for (const result of results.slice(0, 2)) {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.name, "AbortError");
      }
      assert.deepEqual(
        results.slice(2).map(({ status }) => status),
        ["fulfilled", "fulfilled"],
      );
      assert.deepEqual(accepted, [retained.id]);
      assert.deepEqual(packets, [retained.id]);
      assert.deepEqual(
        documents.map(({ events }) => events),
        [["invalidate"], ["paint-folds"]],
      );
      assert.equal(affected.epoch, 1);
      assert.equal(retained.epoch, 0);
      assert.equal(service.syntaxEpoch, 0);
    } finally {
      configure.resolve();
      oldResponses.resolve();
      service.dispose();
      for (const { buffer } of documents) buffer.destroy();
    }
  },
);

test(
  "configuration queued during an RPC is applied before waiting results",
  { timeout: 5000 },
  async () => {
    const { service, clients, changeConfiguration } = setup();
    const buffer = new TextBuffer({ text: "123" });
    const session = service.acquire(buffer, { scopeName: "source.json" }, () => {});
    const waiting = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const sent = [Promise.withResolvers(), Promise.withResolvers()];
    const batches = [];
    try {
      await session.chain;
      clients[0].request = async (operation, data) => {
        if (operation === "configure") {
          const index = batches.push(data.changes) - 1;
          sent[index].resolve();
          return index === 0 ? first.promise : second.promise;
        }
        waiting.resolve();
        await reply.promise;
        return { revision: data.revision, generation: 0, value: "current" };
      };
      const accepted = [];
      const completed = Promise.allSettled([
        service.request(session, "builtin").then((value) => accepted.push(value)),
      ]);
      await waiting.promise;
      const records = [
        { keyPath: "editor.fontSize", scopeSelector: null, source: "user" },
        { keyPath: "language-javascript.indent", scopeSelector: ".source.js", source: "project" },
        { keyPath: null, scopeSelector: ".source.js", source: "syntax" },
      ];
      changeConfiguration([records[0]]);
      changeConfiguration([records[1]]);
      await sent[0].promise;
      changeConfiguration([records[2]]);
      reply.resolve();
      await new Promise(setImmediate);
      assert.deepEqual(batches, [records.slice(0, 2)]);
      assert.deepEqual(accepted, []);

      first.resolve();
      await sent[1].promise;
      assert.deepEqual(batches, [records.slice(0, 2), records.slice(2)]);
      assert.deepEqual(accepted, []);
      second.resolve();
      assert.equal((await completed)[0].status, "fulfilled");
      assert.deepEqual(accepted, ["current"]);
    } finally {
      reply.resolve();
      first.resolve();
      second.resolve();
      service.dispose();
      buffer.destroy();
    }
  },
);

test("a crash during startup sends the full environment before reopening the document", async () => {
  const { service, clients } = setup();
  const buffer = new TextBuffer({ text: "const value = 1;" });
  const events = [];
  const session = service.acquire(buffer, { scopeName: "source.js" }, (event) =>
    events.push(event),
  );
  try {
    await enterEnvironmentYield();
    clients[0].close();
    await session.chain;
    assert.deepEqual(clients[1].operations, ["environment", "open", "append", "initialize"]);
    assert.equal(
      events.some((event) => event.event === "failure"),
      false,
    );
    assert.ok(events.some((event) => event.event === "recovered"));
    assert.equal(service.sessions.get(session.id), session);
  } finally {
    service.release(session);
    buffer.destroy();
    service.dispose();
  }
});

test("syntax warmup skips inline mode, small files, suspended sizes and unloading windows", () => {
  const Registry = require("../../../src/syntax/grammar-registry");
  let limit = 40;
  const registry = new Registry({ config: { get: () => limit } });
  const requests = [];
  registry.syntaxWorkerService = { warmUp: (path) => requests.push(path), dispose() {} };
  try {
    registry.prepareFileSyntax("inline.dat", 100000);
    registry.syntaxExecution = "worker";
    registry.prepareFileSyntax("small.dat", 4096);
    registry.prepareFileSyntax("paused.dat", 20 * 1024 * 1024);
    registry.prepareFileSyntax("active.dat", 100000);
    limit = 0;
    registry.prepareFileSyntax("enabled.dat", 56 * 1024 * 1024);
    registry.beginWindowUnload();
    registry.prepareFileSyntax("closed.dat", 100000);
    assert.deepEqual(requests, ["active.dat", "enabled.dat"]);
  } finally {
    registry.clear();
  }
});

test("a foreground file can warm the worker without opening a syntax document", async (t) => {
  const { service, clients } = setup();
  t.after(() => service.dispose());
  service.warmUp("first.js");
  service.warmUp("second.js");
  const client = clients[0];
  const send = client.request.bind(client);
  const hints = [];
  client.request = (operation, data, options) => {
    if (operation === "environment") hints.push(data.warmPath);
    return send(operation, data, options);
  };
  await enterEnvironmentYield();
  await nextTurn();
  assert.deepEqual(hints, ["first.js"]);
  assert.deepEqual(client.operations, ["environment"]);
  assert.equal(service.sessions.size, 0);
  const buffer = new TextBuffer("const a = 1;");
  t.after(() => buffer.destroy());
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  await session.chain;
  assert.equal(clients.length, 1);
  assert.deepEqual(client.operations, ["environment", "open", "append", "initialize"]);
});

test("the first paint can queue behind a posted warmup but appends and analysis wait for readiness", async (t) => {
  const { service, clients } = setup();
  const buffer = new TextBuffer("const a = 1;\n".repeat(9000));
  const gate = Promise.withResolvers();
  const posted = Promise.withResolvers();
  t.after(() => {
    gate.resolve();
    service.dispose();
    buffer.destroy();
  });
  service.warmUp("large.js");
  const client = clients[0];
  client.request = async (operation, data) => {
    client.operations.push(operation);
    if (operation === "environment") {
      posted.resolve();
      await gate.promise;
    }
    if (operation === "view") await gate.promise;
    return { revision: data.revision, generation: 0, value: operation };
  };
  await posted.promise;
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  const paint = service.request(session, "view", {
    allowPreview: true,
    stream: true,
    ranges: [[0, 15]],
  });
  const analysis = service.request(session, "analyze");
  await nextTurn();
  assert.deepEqual(client.operations, ["environment", "open", "view"]);
  gate.resolve();
  assert.deepEqual(await Promise.all([paint, analysis]), ["view", "analyze"]);
  assert.deepEqual(client.operations.slice(3), ["append", "initialize", "analyze"]);
});

for (const reason of ["grammar change", "configuration change", "root ranges"]) {
  test(`opening waits for the full environment after a warmup with ${reason}`, async (t) => {
    const { service, clients } = setup();
    const buffer = new TextBuffer("line\n".repeat(15000));
    const gate = Promise.withResolvers();
    const posted = Promise.withResolvers();
    t.after(() => {
      gate.resolve();
      service.dispose();
      buffer.destroy();
    });
    service.warmUp("large.js");
    const client = clients[0];
    client.request = async (operation) => {
      client.operations.push(operation);
      if (operation === "environment") {
        posted.resolve();
        await gate.promise;
      }
    };
    await posted.promise;
    if (reason === "grammar change") service.invalidateEnvironment();
    if (reason === "configuration change")
      service.invalidateConfiguration([{ keyPath: "editor.tabLength" }]);
    if (reason === "root ranges")
      service.grammars.rootLanguageRangesByBuffer.set(buffer, { descriptor: { module: "test" } });
    const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
    await nextTurn();
    assert.deepEqual(client.operations, ["environment"]);
    gate.resolve();
    await session.chain;
    assert.equal(client.operations.at(-1), "initialize");
    assert.equal(client.operations.filter((op) => op === "open").length, 1);
  });
}

test("startup fills bounded packets while preserving split surrogate pairs and CRLF", async (t) => {
  const { service } = setup();
  const packetSize = 64 * 1024;
  const text = "x".repeat(packetSize - 1) + "🦉" + "y".repeat(packetSize - 2) + "\r\nend";
  const buffer = new TextBuffer({ text });
  const client = service.connect();
  const request = client.request.bind(client);
  const packets = [];
  client.request = (operation, data, options) => {
    if (operation === "open" && data.initialText) packets.push(data.initialText);
    if (operation === "append") packets.push(data.text);
    return request(operation, data, options);
  };
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  t.after(() => {
    service.dispose();
    buffer.destroy();
  });

  await session.chain;
  assert.deepEqual(
    packets.map((packet) => packet.length),
    [packetSize, packetSize, 4],
  );
  assert.equal(packets[0].at(-1), "🦉"[0]);
  assert.equal(packets[1][0], "🦉"[1]);
  assert.equal(packets[1].at(-1), "\r");
  assert.equal(packets[2][0], "\n");
  assert.equal(packets.join(""), text);
  assert.equal(client.operations.at(-1), "initialize");
});

test("a cold viewport can read the first packet while semantic requests wait for the full mirror", async (t) => {
  const { service } = setup();
  const buffer = new TextBuffer({ text: "const x = 1;\n".repeat(15000) });
  const client = service.connect();
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const events = [];
  let packets = 0;
  client.request = async (operation, data) => {
    events.push(operation);
    if (operation === "append" && ++packets === 2) {
      entered.resolve();
      await gate.promise;
    }
    return {
      revision: data.revision,
      generation: 0,
      value: operation,
      syntaxReady: operation !== "view",
    };
  };
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  t.after(() => {
    gate.resolve();
    service.dispose();
    buffer.destroy();
  });
  const view = service.request(session, "view", {
    allowPreview: true,
    stream: true,
    ranges: [[0, 12]],
  });
  const analysis = service.request(session, "analyze");
  await entered.promise;
  await nextTurn();
  assert.ok(events.includes("view"));
  assert.equal(await view, "view");
  assert.ok(!events.includes("initialize") && !events.includes("analyze"));
  gate.resolve();
  assert.equal(await analysis, "analyze");
  assert.ok(events.indexOf("initialize") < events.indexOf("analyze"));
});

for (const reason of ["edit", "root ranges", "path", "prefetch", "close"]) {
  test(`opening paint cannot bypass the document barrier after ${reason}`, async (t) => {
    const { service } = setup();
    const buffer = new TextBuffer({ text: "line\n".repeat(20000) });
    const client = service.connect();
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    t.after(() => {
      gate.resolve();
      service.dispose();
      buffer.destroy();
    });
    const operations = [];
    client.request = async (operation, data) => {
      operations.push(operation);
      if (operation === "append") {
        entered.resolve();
        await gate.promise;
      }
      return { revision: data.revision, generation: 0, value: operation, syntaxReady: true };
    };
    if (reason === "root ranges")
      service.grammars.rootLanguageRangesByBuffer.set(buffer, {
        descriptor: { module: "example" },
      });
    const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
    await entered.promise;
    if (reason === "edit") buffer.append("change");
    if (reason === "path") buffer.emitter.emit("did-change-path", "new.js");
    const view = service.request(session, "view", {
      allowPreview: true,
      stream: true,
      optional: reason === "prefetch",
      ranges: [[0, 12]],
    });
    if (reason === "close") {
      service.release(session);
      await assert.rejects(view, { name: "AbortError" });
    }
    await nextTurn();
    assert.ok(!operations.includes("view"));
    gate.resolve();
    if (reason !== "close") {
      assert.equal(await view, "view");
      assert.ok(operations.indexOf("initialize") < operations.indexOf("view"));
    }
  });
}

test("closing a starting document retires its snapshot before packing the next slice", async (t) => {
  const { service } = setup();
  const buffer = new TextBuffer({ text: "x".repeat(150000) });
  const client = service.connect();
  const request = client.request.bind(client);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  client.request = (operation, data, options) => {
    const reply = request(operation, data, options);
    if (operation !== "append") return reply;
    entered.resolve();
    return gate.promise.then(() => reply);
  };
  const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
  t.after(() => {
    gate.resolve();
    service.dispose();
    buffer.destroy();
  });

  await entered.promise;
  const retired = assert.rejects(session.chain, { name: "AbortError" });
  service.release(session);
  gate.resolve();
  await retired;
  assert.deepEqual(client.operations, ["environment", "open", "append"]);
  assert.deepEqual(client.controls.at(-1), {
    type: "control",
    operation: "release",
    session: session.id,
  });
});

test("disposing during an environment yield does not send to the retired worker", async () => {
  const { service, clients } = setup();
  const pending = service.ensureEnvironment();
  await enterEnvironmentYield();
  service.dispose();
  await pending;
  assert.deepEqual(clients[0].operations, []);
  assert.equal(service.sessions.size, 0);
  assert.equal(service.client, null);
});

test("the worker client observes only its registry and releases the subscriptions on disposal", async (t) => {
  const events = new Emitter();
  const addError = t.mock.fn();
  const buffer = new TextBuffer({ text: "const value = 1;" });
  const { service, clients } = setup({
    notificationManager: { addError },
    isDevMode: () => true,
    isSpecMode: () => true,
    onDidChangeActiveBuffer: (callback) => events.on("focus", callback),
    onDidUnloadPackage: (callback) => events.on("unload", callback),
  });
  try {
    service.connect();
    const [client] = clients;
    const requests = t.mock.method(client, "request");
    const session = service.acquire(buffer, { scopeName: "source.js" }, () => {});
    await session.chain;
    const [operation, environment] = requests.mock.calls[0].arguments;
    assert.equal(operation, "environment");
    assert.equal(environment.devMode, true);
    assert.equal(environment.specMode, true);
    events.emit("focus", buffer);
    events.emit("unload", "example");
    assert.deepEqual(client.controls.slice(-2), [
      { type: "control", operation: "focus", session: session.id },
      { type: "control", operation: "unload-module", path: "example" },
    ]);
    service.receive({ event: "notification", level: "error", message: "Invalid query" });
    assert.equal(addError.mock.calls[0].arguments[0], "Invalid query");
  } finally {
    service.dispose();
    buffer.destroy();
  }
  assert.equal(events.listenerCountForEventName("focus"), 0);
  assert.equal(events.listenerCountForEventName("unload"), 0);
});

for (const change of ["initialization", "replacement", "recovery"])
  test(`the active buffer keeps parser priority after grammar session ${change}`, async () => {
    const buffer = new TextBuffer({ text: "const value = 1;" });
    const { service, clients } = setup({ getActiveBuffer: () => buffer });
    try {
      const grammar = { scopeName: "source.js" };
      const original = service.acquire(buffer, grammar, () => {});
      await original.chain;
      let current = original;
      if (change === "replacement") {
        current = service.acquire(buffer, grammar, () => {});
        service.release(original);
      } else if (change === "recovery") clients[0].close();
      await current.chain;
      assert.equal(
        clients.at(-1).controls.findLast((message) => message.operation === "focus")?.session,
        current.id,
      );
    } finally {
      service.dispose();
      buffer.destroy();
    }
  });

function withoutLazyText(batch) {
  return {
    ...batch,
    changes: batch.changes.map((change) => {
      assert.ok(change.newTextSource instanceof PieceTree);
      return Object.create(change, {
        oldText: { get: () => assert.fail("Worker transport read lazy oldText") },
        newText: { get: () => assert.fail("Worker transport read lazy newText") },
        inserted: {
          get: () => assert.fail("Canonical newTextSource must precede legacy inserted"),
        },
      });
    }),
  };
}

async function mirrorSourceEdits(initial, edit, observeMirror) {
  const Host = require("../../../src/syntax/worker/host");
  const host = new Host();
  const buffer = new TextBuffer({ text: initial });
  const batches = [];
  const subscription = buffer.onDidApplyChanges((batch) => batches.push(batch));
  const requests = [];
  const session = { id: 1, controller: new AbortController() };
  const client = {
    request(operation, data, options) {
      assert.equal(options.signal, session.controller.signal);
      requests.push({ operation, data });
      if (operation === "edit-text-chunk") assert.ok(data.text.length <= 65536);
      if (operation === "edit" || operation === "edit-chunk") {
        assert.ok(data.changes.length <= 128);
        assert.ok(data.changes.reduce((sum, change) => sum + change.text.length, 0) <= 65536);
      }
      return host.dispatch(operation, data, options);
    },
    send: (message) => host.control(message),
  };
  try {
    await host.dispatch("open", {
      session: 1,
      revision: buffer.getTextRevision(),
      scopeName: "source.js",
    });
    await host.dispatch("append", { session: 1, text: initial });
    observeMirror?.(host.sessions.get(1).buffer);
    edit(buffer);
    for (const batch of batches)
      await Service.prototype.sendEdits.call(
        Object.create(Service.prototype),
        client,
        session,
        withoutLazyText(batch),
      );
    assert.equal(host.sessions.get(1).buffer.getText(), buffer.getText());
    assert.equal(host.sessions.get(1).revision, buffer.getTextRevision());
    return requests;
  } finally {
    subscription.dispose();
    buffer.destroy();
    host.close();
  }
}

test("small real source-backed applied edits send bounded text without touching lazy strings", async () => {
  const requests = await mirrorSourceEdits("before", (buffer) =>
    buffer.transact(() => {
      buffer.setText(new PieceTree("after 🦉\r\n"));
      buffer.append(new PieceTree("tail"));
    }),
  );
  assert.deepEqual(
    requests.map(({ operation }) => operation),
    ["edit"],
  );
  assert.equal(requests[0].data.changes.length, 2);
});

function mirrorIndependentEdits(count, textForRow) {
  return mirrorSourceEdits("row;\n".repeat(count), (buffer) =>
    buffer.setTextInIndependentRanges(
      Array.from({ length: count }, (_, row) => ({
        range: [
          [row, 0],
          [row, 0],
        ],
        text: new PieceTree(textForRow(row)),
      })),
    ),
  );
}

test("128 source-backed edits at the UTF-16 packet limit use one compact edit", async () => {
  const text = "🦉".repeat(256);
  const requests = await mirrorIndependentEdits(128, () => text);
  assert.deepEqual(
    requests.map(({ operation }) => operation),
    ["edit"],
  );
  assert.equal(requests[0].data.changes.length, 128);
  assert.equal(
    requests[0].data.changes.reduce((units, change) => units + change.text.length, 0),
    65536,
  );
});

test("128 edits with one UTF-16 unit over budget still stream", async () => {
  const text = "🦉".repeat(256);
  const requests = await mirrorIndependentEdits(128, (row) => (row === 127 ? text + "x" : text));
  assert.deepEqual(
    requests.map(({ operation }) => operation),
    ["edit-begin", "edit-chunk", "edit-chunk", "edit-commit"],
  );
});

for (const [count, packetSizes] of [
  [129, [128, 1]],
  [260, [128, 128, 4]],
]) {
  test(`multipart batches of ${count} source-backed independent edits replay exactly`, async () => {
    const requests = await mirrorIndependentEdits(count, () => "🦉_");
    assert.equal(requests[0].operation, "edit-begin");
    assert.deepEqual(
      requests
        .filter(({ operation }) => operation === "edit-chunk")
        .map(({ data }) => data.changes.length),
      packetSizes,
    );
    assert.equal(requests.at(-1).operation, "edit-commit");
  });
}

function appliedEdits(batch) {
  return batch.changes.map((edit) => [
    edit.startIndex,
    edit.oldEndIndex,
    edit.newEndIndex,
    edit.oldRange.serialize(),
    edit.newRange.serialize(),
    edit.oldTextSource.toString(),
    edit.newTextSource.toString(),
  ]);
}

for (const count of [127, 128, 129, 2400]) {
  test(`replays ${count} descending diff replacements with their original offsets`, async (t) => {
    const lines = (version) =>
      Array.from({ length: count }, (_, i) => {
        const ending = i % 2 ? "\r\n" : "\n";
        const token = version ? "X".repeat(count === 2400 ? 1 + (i % 11) : 1) : "0";
        return `// 🦉 ${i} ${".".repeat(count === 2400 ? 170 : 1)}${ending}const result_${i} = ${token};${ending}`;
      }).join("");
    const expected = lines(1);
    let primary, mirrored, prepare, revision;
    const requests = await mirrorSourceEdits(
      lines(0),
      (buffer) => {
        buffer.onDidApplyChanges((batch) => {
          primary = batch;
        });
        buffer.setTextViaDiff(expected);
        assert.equal(buffer.getText(), expected);
      },
      (mirror) => {
        revision = mirror.getTextRevision();
        prepare = t.mock.method(mirror.buffer, "prepareEdits");
        mirror.onDidApplyChanges((batch) => {
          mirrored = batch;
        });
      },
    );
    assert.equal(primary.changes.length, count);
    assert.equal(prepare.mock.callCount(), count >= 128 ? 1 : 0);
    assert.equal(mirrored.beforeRevision, revision);
    assert.equal(mirrored.afterRevision, revision + count);
    assert.equal(mirrored.origin, "syntax-sync");
    assert.deepEqual(appliedEdits(mirrored), appliedEdits(primary));
    if (count <= 128)
      assert.deepEqual(
        requests.map((r) => r.operation),
        ["edit"],
      );
    else {
      assert.equal(requests[0].operation, "edit-begin");
      assert.equal(requests.at(-1).operation, "edit-commit");
      assert.ok(requests.filter((r) => r.operation === "edit-chunk").length > 1);
    }
  });
}

test("a late overlap leaves descending edits on the sequential path", async (t) => {
  let prepare, primary, mirrored;
  await mirrorSourceEdits(
    "old\r\n".repeat(128),
    (buffer) => {
      buffer.onDidApplyChanges((batch) => {
        primary = batch;
      });
      buffer.transact(() => {
        for (let row = 127; row >= 1; row--)
          buffer.setTextInRange(
            [
              [row, 0],
              [row, 3],
            ],
            "next",
          );
        buffer.setTextInRange(
          [
            [1, 1],
            [1, 3],
          ],
          "🦉",
        );
      });
    },
    (mirror) => {
      prepare = t.mock.method(mirror.buffer, "prepareEdits");
      mirror.onDidApplyChanges((batch) => {
        mirrored = batch;
      });
    },
  );
  assert.equal(prepare.mock.callCount(), 0);
  assert.deepEqual(appliedEdits(mirrored), appliedEdits(primary));
});

test("a descending row shift or direction reversal keeps the original edit sequence", async (t) => {
  for (const kind of ["line-shift", "reverse-direction", "insertion", "deletion"]) {
    let prepare, primary, mirrored;
    await mirrorSourceEdits(
      "old\r\n".repeat(132),
      (buffer) => {
        buffer.onDidApplyChanges((batch) => {
          primary = batch;
        });
        buffer.transact(() => {
          for (let row = 127; row >= 1; row--)
            buffer.setTextInRange(
              [
                [row, 0],
                [row, 3],
              ],
              "XX",
            );
          if (kind === "line-shift")
            buffer.setTextInRange(
              [
                [0, 0],
                [0, 3],
              ],
              "line\nshift",
            );
          if (kind === "reverse-direction")
            buffer.setTextInRange(
              [
                [131, 0],
                [131, 3],
              ],
              "YYY",
            );
          if (kind === "insertion") buffer.insert([0, 1], "🎯");
          if (kind === "deletion")
            buffer.delete([
              [0, 0],
              [0, 2],
            ]);
        });
      },
      (mirror) => {
        prepare = t.mock.method(mirror.buffer, "prepareEdits");
        mirror.onDidApplyChanges((batch) => {
          mirrored = batch;
        });
      },
    );
    assert.equal(prepare.mock.callCount(), 0, kind);
    assert.deepEqual(appliedEdits(mirrored), appliedEdits(primary), kind);
  }
});

test("a cancelled batch at the compact change limit sends no worker request", async () => {
  const session = { id: 1, controller: new AbortController() };
  const client = { request: () => assert.fail("cancelled edit reached the worker") };
  session.controller.abort();
  await assert.rejects(
    Service.prototype.sendEdits.call(Object.create(Service.prototype), client, session, {
      changes: Array.from({ length: 128 }, () => ({})),
    }),
    { name: "AbortError" },
  );
});

test("combined source-backed text exceeding one packet splits otherwise small changes", async () => {
  const requests = await mirrorSourceEdits("before", (buffer) =>
    buffer.transact(() => {
      buffer.setText(new PieceTree("a".repeat(40000)));
      buffer.append(new PieceTree("b".repeat(40000)));
    }),
  );
  assert.deepEqual(
    requests.map(({ operation }) => operation),
    ["edit-begin", "edit-chunk", "edit-chunk", "edit-commit"],
  );
  assert.deepEqual(
    requests
      .filter(({ operation }) => operation === "edit-chunk")
      .map(({ data }) => data.changes[0].text.length),
    [40000, 40000],
  );
});

test("large source-backed insertions preserve Unicode and line endings through acknowledged text packets", async () => {
  const text = ("x".repeat(65535) + "🦉\r\n").repeat(3);
  const requests = await mirrorSourceEdits("before", (buffer) =>
    buffer.setText(new PieceTree(text)),
  );
  const packets = requests.filter(({ operation }) => operation === "edit-text-chunk");
  assert.ok(packets.length >= 3);
  assert.equal(packets.map(({ data }) => data.text).join(""), text);
  assert.equal(requests[0].operation, "edit-begin");
  assert.equal(requests[1].operation, "edit-text-begin");
  assert.equal(requests[1].data.length, text.length);
  assert.equal(requests.at(-2).operation, "edit-text-end");
  assert.equal(requests.at(-1).operation, "edit-commit");
});

test("an insertion beyond MAX_STRING_LENGTH stops after its first packet without materialization", async () => {
  const { constants } = require("node:buffer");
  let huge = new PieceTree("x".repeat(4096));
  while (huge.length <= constants.MAX_STRING_LENGTH)
    huge = huge.replace(huge.length, huge.length, huge);
  const buffer = new TextBuffer({ text: "before" });
  const batches = [];
  const subscription = buffer.onDidApplyChanges((batch) => batches.push(batch));
  const session = { id: 1, controller: new AbortController() };
  const requests = [];
  const controls = [];
  const client = {
    async request(operation, data) {
      requests.push({ operation, data });
      if (operation === "edit-text-chunk") session.controller.abort();
    },
    send: (message) => controls.push(message),
  };
  try {
    buffer.setText(huge);
    assert.equal(batches.length, 1);
    await assert.rejects(
      Service.prototype.sendEdits.call(
        Object.create(Service.prototype),
        client,
        session,
        withoutLazyText(batches[0]),
      ),
      { name: "AbortError" },
    );
    assert.deepEqual(
      requests.map(({ operation }) => operation),
      ["edit-begin", "edit-text-begin", "edit-text-chunk"],
    );
    assert.equal(requests[1].data.length, huge.length);
    assert.equal(requests[2].data.text.length, 4096);
    assert.deepEqual(controls, [{ type: "control", operation: "release", session: 1 }]);
  } finally {
    subscription.dispose();
    buffer.destroy();
  }
});

test("source text transfer waits for each packet acknowledgement before sending the next", async () => {
  const buffer = new TextBuffer({ text: "before" });
  const batches = [];
  const subscription = buffer.onDidApplyChanges((batch) => batches.push(batch));
  const session = { id: 1, controller: new AbortController() };
  let announce, acknowledge;
  const firstPacket = new Promise((resolve) => {
    announce = resolve;
  });
  const ack = new Promise((resolve) => {
    acknowledge = resolve;
  });
  let packets = 0;
  const client = {
    async request(operation) {
      if (operation !== "edit-text-chunk") return;
      packets++;
      if (packets === 1) {
        announce();
        await ack;
      }
    },
    send() {},
  };
  try {
    buffer.setText(new PieceTree("x".repeat(150000)));
    const sending = Service.prototype.sendEdits.call(
      Object.create(Service.prototype),
      client,
      session,
      withoutLazyText(batches[0]),
    );
    await firstPacket;
    await new Promise(setImmediate);
    assert.equal(packets, 1);
    acknowledge();
    await sending;
    assert.ok(packets > 1);
  } finally {
    acknowledge();
    subscription.dispose();
    buffer.destroy();
  }
});

test("prepared paste transports only bounded new text against the existing worker mirror", async () => {
  let source = new PieceTree("x\n".repeat(32768));
  while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH)
    source = source.replace(source.length, source.length, source);
  const buffer = new TextBuffer({ text: source });
  const session = { id: 1, buffer, epoch: 1, controller: new AbortController() };
  const operations = [],
    controls = [];
  const { service } = setup();
  const client = service.connect();
  Object.assign(client, {
    async request(operation, data, options) {
      operations.push({ operation, data });
      if (operation === "prepared-indent") {
        await options.onChunk([
          [0, 1],
          [1, 1],
        ]);
        return { value: { count: 2 } };
      }
    },
    send: (message) => controls.push(message),
  });
  Object.assign(service, {
    nextSession: 1,
    syntaxEpoch: 1,
    request: async (_session, operation, data) => {
      operations.push({ operation, data });
      return { id: data.target };
    },
  });
  const text = new PieceTree("new\n".repeat(40000));
  try {
    const packets = [];
    for await (const packet of service.scanPreparedIndentation(
      session,
      [
        {
          oldRange: new TextBuffer.Range([0, 0], [0, 0]),
          startIndex: 0,
          oldEndIndex: 0,
          newTextSource: text,
        },
      ],
      [[0, 1]],
      2,
      {},
    ))
      packets.push(packet);
    assert.deepEqual(packets, [
      [
        [0, 1],
        [1, 1],
      ],
    ]);
    assert.equal(
      operations.some((x) => x.operation === "open" || x.operation === "append"),
      false,
    );
    const uploaded = operations
      .filter((x) => x.operation === "edit-text-chunk")
      .map((x) => x.data.text);
    assert.ok(uploaded.every((chunk) => chunk.length <= 65536));
    assert.equal(
      uploaded.reduce((sum, chunk) => sum + chunk.length, 0),
      text.length,
    );
    assert.equal(buffer.getTextSnapshot(), source);
    assert.equal(controls.at(-1).operation, "release");
    assert.equal(controls.at(-1).session, 2);
  } finally {
    service.dispose();
    buffer.destroy();
  }
});

test("mirrors descending replacements with one source per splice and keeps dirty state and word results", async (t) => {
  const { editDocument } = require("../../../src/syntax/worker/host/edits");
  const count = 128;
  const line = (i, word) => word + i + " 🐟" + (i % 2 ? "\r\n" : "\n");
  function revision(from, to) {
    let source = "";
    const changes = [];
    for (let i = 0; i < count; i++) {
      const startIndex = source.length;
      source += line(i, from);
      changes.push({ startIndex, oldEndIndex: source.length, text: line(i, to) });
      source += "unchanged " + i + "\r\n";
    }
    return { source, changes: changes.reverse() };
  }
  const before = revision("alpha", "longerword"),
    after = revision("longerword", "alpha");
  const buffer = new TextBuffer({ text: before.source });
  t.after(() => buffer.destroy());
  const anchor = buffer.markRange(
    [
      [129, 1],
      [129, 4],
    ],
    { invalidate: "touch" },
  );
  const session = { buffer, revision: 0, jobs: new Set() };
  const events = [],
    batches = [];
  buffer.onDidChange((event) => events.push(event));
  buffer.onDidApplyChanges((batch) => batches.push(batch));
  const writes = t.mock.method(PieceTree.prototype, "replaceAll");
  const words = async (query) =>
    (await buffer.buffer.findWordCandidates(query, { maxCount: count }))
      .map((match) => match.word)
      .sort();
  const original = await words("alpha");
  assert.equal(original.length, count);
  for (const [from, to, word, removed] of [
    [before, after, "longerword", "alpha"],
    [after, before, "alpha", "longerword"],
  ]) {
    writes.mock.resetCalls();
    editDocument({ closeSession() {} }, session, {
      changes: from.changes,
      beforeRevision: session.revision,
      revision: session.revision + count,
    });
    assert.ok(buffer.getText() === to.source);
    assert.equal(buffer.buffer.isModified(), to === after);
    assert.ok(anchor.isValid());
    assert.deepEqual(anchor.getRange().serialize(), [
      [129, 1],
      [129, 4],
    ]);
    const batch = batches.at(-1),
      event = events.at(-1);
    assert.equal(event.origin, "syntax-sync");
    assert.equal(event.changes.length, count);
    assert.equal(batch.changes.length, count);
    assert.equal(writes.mock.callCount(), 1);
    const [edits] = writes.mock.calls[0].arguments;
    for (let i = 0; i < count; i++) {
      const applied = batch.changes[count - 1 - i],
        published = event.changes[i];
      assert.ok(applied.newTextSource === edits[i].text);
      assert.equal(published.oldText, applied.oldTextSource.toString());
      assert.equal(published.newText, applied.newTextSource.toString());
      assert.deepEqual(published.oldRange, applied.oldRange);
      assert.deepEqual(published.newRange, applied.newRange);
      assert.equal(published.oldRange.start.row, 2 * i);
    }
    assert.deepEqual(await words(removed), []);
    assert.deepEqual(
      await words(word),
      original.map((value) => value.replace("alpha", word)).sort(),
    );
  }
  assert.equal(events.length, 2);
  assert.equal(batches.length, 2);
  assert.equal(events[0].changes[0].oldText, line(0, "alpha"));
  assert.equal(events[0].changes[0].newText, line(0, "longerword"));
});

for (const stage of ["planning", "preparation"]) {
  test(`rejects a stale mirror when the snapshot changes after ${stage}`, (t) => {
    const { editDocument } = require("../../../src/syntax/worker/host/edits");
    const buffer = new TextBuffer({ text: "a\n".repeat(128) });
    t.after(() => buffer.destroy());
    const changes = Array.from({ length: 128 }, (_, i) => ({
      startIndex: i * 2,
      oldEndIndex: i * 2 + 1,
      text: "b",
    })).reverse();
    const original = buffer.buffer.prepareEdits.bind(buffer.buffer);
    const prepare = t.mock.method(buffer.buffer, "prepareEdits", (...args) => {
      const edit = original(...args);
      if (stage === "preparation") buffer.buffer.reset("other");
      return edit;
    });
    const host = { closeSession: t.mock.fn() };
    if (stage === "planning") buffer.onWillChange(() => buffer.buffer.reset("other"));
    assert.throws(
      () =>
        editDocument(
          host,
          { buffer, id: 1, jobs: new Set(), revision: 0 },
          { changes, revision: 128, beforeRevision: 0 },
        ),
      { code: "ERR_STALE_EDIT" },
    );
    assert.equal(prepare.mock.callCount(), stage === "planning" ? 0 : 1);
    assert.equal(host.closeSession.mock.callCount(), 1);
    assert.equal(buffer.getTextSnapshot().toString(), "other");
  });
}

test("rechecks observers and CRLF seams before applying a mirror batch", (t) => {
  const { editDocument } = require("../../../src/syntax/worker/host/edits");
  for (const seam of [true, false]) {
    const buffer = new TextBuffer({ text: "a\n".repeat(128) });
    t.after(() => buffer.destroy());
    const changes = Array.from({ length: 128 }, (_, row) => ({
      startIndex: row * 2,
      oldEndIndex: row * 2 + 1,
      text: seam ? "\r" : "b",
    })).reverse();
    const seen = [];
    if (!seam)
      buffer.onWillChange(() => {
        const layer = buffer.addMarkerLayer({
          trackRanges(ranges) {
            seen.push([buffer.lineForRow(0), buffer.lineForRow(127)]);
            return ranges;
          },
        });
        layer.markRange(buffer.getRange());
      });
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");
    editDocument(
      { closeSession() {} },
      { buffer, revision: 0, jobs: new Set() },
      { changes, revision: 128, beforeRevision: 0 },
    );
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(buffer.getText(), (seam ? "\r\n" : "b\n").repeat(128));
    if (!seam) {
      assert.ok(seen.some(([start, end]) => start === "a" && end === "b"));
      assert.deepEqual(seen.at(-1), ["b", "b"]);
    }
  }
});
