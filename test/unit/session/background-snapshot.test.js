"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const SQL = require("../../../src/session/storage/sql");
const PieceTree = require("../../../src/text/model/piece-tree");

async function create(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "busy-snapshot-"));
  const store = new SQL("Window", 1, { storagePath: directory });
  const index = new SQL("Projects", 1, { storagePath: directory });
  const peer = new DatabaseSync(store.dbPath);
  const db = store.db;
  const snapshots = store.textSnapshots;
  t.after(() => {
    if (peer.isTransaction) peer.exec("ROLLBACK");
    peer.close();
    store.close();
    index.close();
    assert.equal(path.dirname(fs.realpathSync.native(directory)), parent);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  const first = new PieceTree("unchanged content\r\n".repeat(7800));
  const second = first.replace(123, 127, "🧩 new");
  await store.saveWithIndex("first", { draft: first }, index, "project");
  db.exec("PRAGMA busy_timeout = 250");
  function counts() {
    return peer.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n;
  }
  function stage(phase) {
    const waiting = Promise.withResolvers();
    const block = () => {
      peer.exec("BEGIN IMMEDIATE");
      waiting.resolve(true);
    };
    if (phase === "lease") block();
    if (phase === "batch") {
      const acquire = snapshots.acquireWriteLease;
      t.mock.method(snapshots, "acquireWriteLease", function (...args) {
        const lease = acquire.apply(this, args);
        block();
        return lease;
      });
    }
    if (phase === "publication") {
      const prepare = store.prepareRecord;
      t.mock.method(store, "prepareRecord", async function (...args) {
        const state = await prepare.apply(this, args);
        block();
        return state;
      });
    }
    return async (write) => {
      const result = write.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      assert.equal(await Promise.race([waiting.promise, result.then(() => false)]), true);
      await nextTurn();
      assert.equal(db.isTransaction, false);
      assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 250);
      return { result };
    };
  }
  return { store, index, peer, db, counts, stage, first, second };
}

for (const phase of ["lease", "batch", "publication"]) {
  for (const indexed of [true, false]) {
    test(
      "yields before a busy " +
        phase +
        " and restores a dirty draft " +
        (indexed ? "with" : "without") +
        " its index",
      async (t) => {
        const { store, index, peer, db, counts, stage, second } = await create(t);
        const waiting = stage(phase);
        const save = indexed
          ? store.saveWithIndex("second", { draft: second }, index, "project", { background: true })
          : store.save("second", { draft: second }, { background: true });
        const { result } = await waiting(save);
        db.exec("PRAGMA busy_timeout = 400");
        peer.exec("COMMIT");
        const outcome = await result;
        assert.ifError(outcome.error);
        if (indexed) assert.equal(outcome.value, true);
        else assert.equal(outcome.value.changes, 1);
        assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 400);
        assert.equal(db.isTransaction, false);
        assert.equal(counts(), 0);
        assert.equal(await index.load("project"), indexed ? "second" : "first");
        assert((await store.load("second")).draft.equals(second));
      },
    );
  }
}

test("cancels a superseded checkpoint after yielding without publishing or leaking a lease", async (t) => {
  const { store, index, peer, counts, stage, first, second } = await create(t);
  const waiting = stage("publication");
  let current = true;
  const { result } = await waiting(
    store.saveWithIndex("second", { draft: second }, index, "project", {
      background: true,
      beforeCommit() {
        if (!current) throw new Error("superseded");
      },
    }),
  );
  current = false;
  await nextTurn();
  peer.exec("ROLLBACK");
  assert.match((await result).error?.message ?? "", /superseded/);
  assert.equal(await index.load("project"), "first");
  assert((await store.load("first")).draft.equals(first));
  assert.equal(await store.load("second"), null);
  assert.equal(counts(), 0);
});

test("retires a writer waiting for its first lease if the session closes", async (t) => {
  const { store, peer, stage, second, counts } = await create(t);
  const waiting = stage("lease");
  const { result } = await waiting(store.save("second", { draft: second }, { background: true }));
  store.close();
  peer.exec("COMMIT");
  assert.match((await result).error?.message ?? "", /closed|unavailable/);
  assert.equal(counts(), 0);
  assert.equal(peer.prepare("SELECT count(*) AS n FROM Window1").get().n, 1);
});

test("a zero timeout reports contention immediately and a later checkpoint can retry", async (t) => {
  const { store, index, peer, db, counts, second } = await create(t);
  db.exec("PRAGMA busy_timeout = 0");
  peer.exec("BEGIN IMMEDIATE");
  await assert.rejects(store.save("second", { draft: second }, { background: true }), {
    errcode: 5,
  });
  assert.equal(db.isTransaction, false);
  assert.equal(counts(), 0);
  peer.exec("COMMIT");
  await store.saveWithIndex("second", { draft: second }, index, "project", { background: true });
  assert.equal(await index.load("project"), "second");
  assert((await store.load("second")).draft.equals(second));
});

test("never publishes an indexed checkpoint with a missing or retired index", async (t) => {
  const { store, index, stage, second, peer, counts } = await create(t);
  await assert.rejects(
    store.saveWithIndex("missing", { draft: second }, null, "project"),
    /unavailable/,
  );
  assert.equal(await store.load("missing"), null);
  const waiting = stage("publication");
  const { result } = await waiting(
    store.saveWithIndex("second", { draft: second }, index, "project", { background: true }),
  );
  index.close();
  peer.exec("COMMIT");
  assert.match((await result).error?.message ?? "", /unavailable/);
  assert.equal(await store.load("second"), null);
  assert.equal(counts(), 0);
});

test("rolls back both records and releases the lease when a delayed index operation fails", async (t) => {
  const { store, index, stage, second, first, db, peer, counts } = await create(t);
  db.exec(
    "CREATE TRIGGER blocked BEFORE INSERT ON Projects1 BEGIN SELECT RAISE(ABORT, 'delayed index failure'); END",
  );
  const waiting = stage("publication");
  const { result } = await waiting(
    store.saveWithIndex("second", { draft: second }, index, "project", { background: true }),
  );
  peer.exec("COMMIT");
  assert.match((await result).error?.message ?? "", /delayed index failure/);
  assert.equal(db.isTransaction, false);
  assert.equal(await store.load("second"), null);
  assert.equal(await index.load("project"), "first");
  assert((await store.load("first")).draft.equals(first));
  assert.equal(counts(), 0);
});
