"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const StateStore = require("../../../src/session/storage/state-store");
const PackageStorage = require("../../../src/packages/package-storage");

async function create(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "record-writes-"));
  const state = new StateStore("Windows", 3);
  const index = new StateStore("Recent", 2);
  const owners = [];
  t.after(async () => {
    for (const manager of owners) await manager.close();
    state.close();
    index.close();
    assert.equal(path.dirname(fs.realpathSync.native(directory)), parent);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  const opts = { configDirPath: directory };
  state.initialize(opts);
  index.initialize(opts);
  await state.connect();
  await index.connect();
  const open = async () => {
    const manager = new PackageStorage();
    owners.push(manager);
    await manager.initialize(opts);
    const db = manager.stateStore.sql.db;
    return { manager, db, scope: manager.forPackage("fixture").globalState };
  };
  return { state, index, open };
}

function countCommits(t, db) {
  const exec = t.mock.method(db, "exec");
  return () => exec.mock.calls.filter(({ arguments: args }) => args[0] === "COMMIT").length;
}

describe("Session commits in an editor window", () => {
  it("writes periodic checkpoints outside the Windows renderer and keeps explicit saves synchronous", async (t) => {
    const { state, index } = await create(t);
    const calls = countCommits(t, state.sql.db);
    const checkpoint = { background: true };
    const payload = { tag: "one", nested: ["a"] };
    const storing = state.save("first", payload, checkpoint);
    payload.nested.push("b");
    const result = await storing;
    assert.equal(result.changes, 1);
    assert.deepEqual(await state.load("first"), { tag: "one", nested: ["a"] });
    await state.saveWithIndex("second", { tag: "two" }, index, "project", checkpoint);
    assert.deepEqual(state.loadSync("second"), { tag: "two" });
    assert.equal(await index.load("project"), "second");
    if (process.platform === "win32") assert.equal(calls(), 0);
    const count = calls();
    await state.save("final", { tag: "three" });
    assert.equal(calls(), count + 1);
    assert.equal(state.sql.db.isTransaction, false);
  });

  it("rolls back both writes if an indexed checkpoint fails after the first row", async (t) => {
    const { state, index } = await create(t);
    await state.saveWithIndex("first", { n: 1 }, index, "project");
    state.sql.db.exec(
      "CREATE TRIGGER reject_update BEFORE INSERT ON Recent2 BEGIN SELECT RAISE(ABORT, 'rejected index'); END",
    );
    await assert.rejects(
      state.saveWithIndex("second", { n: 2 }, index, "project", { background: true }),
      /rejected index/,
    );
    assert.equal(await state.load("second"), null);
    assert.deepEqual(await state.load("first"), { n: 1 });
    assert.equal(index.loadSync("project"), "first");
    state.sql.db.exec("DROP TRIGGER reject_update");
    await state.saveWithIndex("third", { n: 3 }, index, "project", { background: true });
    assert.equal(index.loadSync("project"), "third");
  });

  it("does not publish an invalidated periodic checkpoint", async (t) => {
    const { state, index } = await create(t);
    const cancelled = new Error("newer project");
    await assert.rejects(
      state.saveWithIndex("a", { ok: false }, index, "ref", {
        background: true,
        beforeCommit() {
          throw cancelled;
        },
      }),
      (e) => e === cancelled,
    );
    assert.equal(state.loadSync("a"), null);
    assert.equal(index.loadSync("ref"), null);
  });

  it("removes old text roots only after a plain checkpoint succeeds", async (t) => {
    const { state } = await create(t);
    const db = state.sql.db;
    const count = () =>
      db.prepare("SELECT COUNT(*) AS n FROM TextSnapshotRoots1 WHERE owner='Windows3'").get().n;
    const text = "pair\uD812".repeat(240000);
    await state.save("a", { text }, { background: true });
    assert.ok(count() > 0);
    await assert.rejects(
      state.save(
        "a",
        { v: 2 },
        {
          background: true,
          beforeCommit() {
            throw Error("keep the text");
          },
        },
      ),
      /keep the text/,
    );
    assert.ok((await state.load("a")).text === text);
    await state.save("a", { v: 3 }, { background: true });
    assert.equal(count(), 0);
    assert.deepEqual(state.loadSync("a"), { v: 3 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n, 0);
  });

  it("assigns and deletes fixed package values while keeping a mutation callback on its own connection", async (t) => {
    const { open } = await create(t);
    const { scope, db } = await open();
    const calls = countCommits(t, db);
    const literal = {
      raw: { type: "Buffer", data: [1, 2] },
      other: { type: "LumineTextSnapshot", hash: "data" },
    };
    await scope.update("structure", literal);
    await scope.update("scalar", 0);
    await scope.update("scalar", undefined);
    assert.equal(scope.get("scalar"), undefined);
    if (process.platform === "win32") assert.equal(calls(), 0);
    const before = calls();
    const updater = t.mock.fn((current) => {
      assert.equal(db.isTransaction, true);
      assert.deepEqual(current, literal);
      return "replaced";
    });
    const final = await scope.mutate("structure", updater);
    assert.equal(final, "replaced");
    assert.equal(calls(), before + 1);
    assert.equal(updater.mock.callCount(), 1);
  });

  it("preserves both windows' keys on overlapping replacements", async (t) => {
    const { open } = await create(t);
    const a = await open(),
      b = await open();
    for (let n = 0; n < 10; n++) {
      await Promise.all([a.scope.update("a", n), b.scope.update("b", n + 10)]);
      await Promise.all([
        a.manager.reloadScope({ scopeId: "*" }),
        b.manager.reloadScope({ scopeId: "*" }),
      ]);
      for (const { scope } of [a, b]) {
        assert.equal(scope.get("a"), n);
        assert.equal(scope.get("b"), n + 10);
      }
    }
  });

  it("preserves an external replacement of a key with a pending coalesced write", async (t) => {
    const { open } = await create(t);
    const a = await open(),
      b = await open();
    await a.scope.update("position", [1, 2]);
    await b.scope.update("position", [2, 3]);
    const pending = a.scope.update("position", [4, 5], { coalesce: true });
    await a.manager.flush();
    await pending;
    assert.deepEqual(a.scope.get("position"), [2, 3]);
    const c = await open();
    assert.deepEqual(c.scope.get("position"), [2, 3]);
  });
});

describe("Record worker ownership and ordering", () => {
  function exerciseWriter(t, store) {
    const sql = store.sql;
    if (!sql.backgroundWriter()) {
      const RecordWriter = require("../../../src/session/storage/record-writer");
      // Exercise the same transaction protocol on the process transport.
      t.mock.method(sql, "backgroundWriter", () => (sql.writer ??= new RecordWriter(sql)));
    }
    return sql.backgroundWriter();
  }
  it("rechecks a cancelled session before retrying a contested write", async (t) => {
    const { state, index } = await create(t);
    exerciseWriter(t, state);
    const db = index.sql.db;
    const stale = new Error("new project");
    let checks = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      await assert.rejects(
        state.save(
          "cancelled",
          { old: true },
          {
            background: true,
            beforeCommit() {
              if (++checks > 1) throw stale;
            },
          },
        ),
        (e) => e === stale,
      );
    } finally {
      db.exec("ROLLBACK");
    }
    assert.equal(checks, 2);
    assert.equal(await state.load("cancelled"), null);
    await state.save("fresh", { old: false }, { background: true });
    assert.deepEqual(await state.load("fresh"), { old: false });
  });
  it("does not commit to a retired connection after a delayed startup", async (t) => {
    const { state } = await create(t);
    exerciseWriter(t, state);
    const Writer = require("../../../src/session/snapshots/text-snapshot-writer");
    const startup = Promise.withResolvers();
    const client = { ready: startup.promise, request: t.mock.fn(), abort: t.mock.fn() };
    const open = t.mock.method(Writer, "forRecords", () => client);
    const result = assert.rejects(
      state.save("late", { old: true }, { background: true }),
      /unavailable/,
    );
    await conditionPromise(() => open.mock.callCount() === 1, "record writer started");
    state.close();
    open.mock.restore();
    startup.resolve();
    await result;
    assert.equal(client.request.mock.callCount(), 0);
    assert.equal(client.abort.mock.callCount(), 1);
    await state.connect();
    assert.equal(state.loadSync("late"), null);
  });
  it("compares the stored record again while a fixed replacement is in flight", async (t) => {
    const { open } = await create(t);
    const a = await open(),
      b = await open();
    const writer = exerciseWriter(t, a.manager.stateStore);
    await a.scope.update("other", 1);
    const client = writer.client;
    const send = client.request.bind(client);
    let attempts = 0;
    t.mock.method(client, "request", async (message) => {
      if (message.type === "record" && ++attempts === 1) await b.scope.update("other", 5);
      return send(message);
    });
    const nested = JSON.parse('{"__proto__":{"check":1},"constructor":"data"}');
    const pending = a.scope.update("payload", nested);
    nested.constructor = "changed";
    await pending;
    assert.equal(attempts, 2);
    assert.equal(a.scope.get("other"), 5);
    assert.equal(a.scope.get("payload").constructor, "data");
    assert.ok(Object.hasOwn(a.scope.get("payload"), "__proto__"));
    const c = await open();
    assert.equal(c.scope.get("other"), 5);
    assert.deepEqual(c.scope.get("payload"), a.scope.get("payload"));
  });
  it("lets a remote deletion supersede a position already on the way to the writer", async (t) => {
    const { open } = await create(t);
    const a = await open(),
      b = await open();
    const writer = exerciseWriter(t, a.manager.stateStore);
    await a.scope.update("position", [1, 2]);
    const client = writer.client;
    const send = client.request.bind(client);
    let attempts = 0;
    t.mock.method(client, "request", async (message) => {
      if (message.type === "record" && ++attempts === 1)
        await b.scope.update("position", undefined);
      return send(message);
    });
    const pending = a.scope.update("position", [2, 3], { coalesce: true });
    await a.manager.flush();
    await pending;
    assert.equal(attempts, 1);
    assert.equal(a.scope.get("position"), undefined);
    assert.equal((await open()).scope.get("position"), undefined);
  });
  it("does not retry a committed transaction after a lost reply", async (t) => {
    const { open } = await create(t);
    const a = await open();
    const writer = exerciseWriter(t, a.manager.stateStore);
    await a.scope.update("seed", 1);
    const client = writer.client;
    const send = client.request.bind(client);
    const sent = t.mock.method(client, "request", async (message) => {
      await send(message);
      throw new Error("reply lost");
    });
    await assert.rejects(a.scope.update("other", 12), /reply lost/);
    assert.equal(sent.mock.callCount(), 1);
    sent.mock.restore();
    assert.equal((await open()).scope.get("other"), 12);
    await a.scope.update("next", 13);
    assert.equal(a.scope.get("other"), 12);
    assert.equal(a.scope.get("next"), 13);
  });
  it("reports busy on a fixed replacement without an infinite retry, then drains before close", async (t) => {
    const { open, index } = await create(t);
    const a = await open();
    exerciseWriter(t, a.manager.stateStore);
    const db = index.sql.db;
    a.db.exec("PRAGMA busy_timeout=1");
    db.exec("BEGIN IMMEDIATE");
    try {
      await assert.rejects(a.scope.update("test", 5), (e) => e.errcode === 5);
    } finally {
      db.exec("ROLLBACK");
    }
    const pending = a.scope.update("test", 6);
    await a.manager.close();
    await pending;
    assert.equal((await open()).scope.get("test"), 6);
  });
});
