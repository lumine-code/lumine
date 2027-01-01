"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const PieceTree = require("../../../src/text/model/piece-tree");
const SQL = require("../../../src/session/storage/sql");
const RecordWriter = require("../../../src/session/storage/record-writer");
const { pruneUnreferencedText } = require("../../../src/session/snapshots/text-snapshot-store");

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "atomic-snapshot-"));
  const store = new SQL("Window", 1, { storagePath: directory });
  const index = new SQL("Projects", 1, { storagePath: directory });
  const { db } = store;
  const writer = new RecordWriter(store);
  store.writer = writer;
  t.mock.method(store, "backgroundWriter", () => writer);
  const packets = [];
  const save = writer.save;
  t.mock.method(writer, "save", function (...args) {
    packets.push(args.at(-1));
    return save.apply(this, args);
  });
  const draft = new PieceTree("ą🧩 steady state, editor 42\r\n".repeat(2200));
  const counts = () =>
    ["Nodes", "Writers", "Roots"].map(
      (tag) => db.prepare("SELECT count(*) AS n FROM TextSnapshot" + tag + "1").get().n,
    );
  t.after(() => {
    store.close();
    index.close();
    assert.equal(path.dirname(fs.realpathSync.native(directory)), parent);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  return { store, index, writer, db, draft, packets, counts };
}

test("publishes small dirty drafts and their roots on the record worker without intermediate leases", async (t) => {
  const { store, index, db, draft, packets, counts } = fixture(t);
  const acquire = t.mock.method(store.textSnapshots, "acquireWriteLease");
  const changes = db.prepare("SELECT total_changes() AS n");
  const before = changes.get().n;
  await store.saveWithIndex("win", { draft, extra: [draft] }, index, "project", {
    background: true,
  });
  assert.equal(acquire.mock.callCount(), 0);
  assert.equal(changes.get().n, before);
  assert.equal(packets.length, 1);
  assert(packets[0]?.nodes.length > 0);
  assert.equal(packets[0].roots.length, 1);
  assert.equal(counts()[1], 0);
  assert.equal(counts()[2], 1);
  assert.equal(await index.load("project"), "win");
  assert.equal(pruneUnreferencedText(db).removedTextNodes, 0);
  const stored = await store.load("win");
  assert(stored.draft.equals(draft));
  assert(stored.extra[0].equals(draft));
  const result = await store.save("win", { draft }, { background: true });
  assert.equal(result.changes, 1);
  assert.equal(packets[1].nodes.length, 0);
  assert.equal(acquire.mock.callCount(), 0);
});

test("rebuilds the captured draft after another connection collected a reused branch", async (t) => {
  const { store, index, writer, db, draft, counts } = fixture(t);
  const other = new SQL("Window", 1, { storagePath: path.dirname(store.dbPath) });
  t.after(() => other.close());
  await store.save("win", { draft }, { background: true });
  const next = draft.replace(8190, 8210, "fresh");
  const packet = { nested: [draft, { next }], state: "original" };
  const original = writer.save;
  const acquire = t.mock.method(store.textSnapshots, "acquireWriteLease");
  let collected = false;
  t.mock.method(writer, "save", async function (...args) {
    await other.save("win", { label: "retired" });
    assert(pruneUnreferencedText(other.db).removedTextNodes > 0);
    collected = true;
    packet.nested.length = 0;
    packet.state = "future";
    return original.apply(this, args);
  });
  await store.saveWithIndex("win", packet, index, "project", { background: true });
  assert(collected);
  assert.equal(acquire.mock.callCount(), 1);
  assert.equal(await index.load("project"), "win");
  const restored = await store.load("win");
  assert.equal(restored.state, "original");
  assert(restored.nested[0].equals(draft) && restored.nested[1].next.equals(next));
  assert.equal(counts()[1], 0);
  assert.equal(pruneUnreferencedText(db).removedTextNodes, 0);
  other.close();
});

test("a failed index write rolls back its nodes and does not cache uncommitted identities", async (t) => {
  const { store, index, db, draft, packets, counts } = fixture(t);
  await store.saveWithIndex("old", { draft }, index, "project", { background: true });
  const before = counts();
  db.exec(
    "CREATE TRIGGER blocked BEFORE INSERT ON Projects1 BEGIN SELECT RAISE(ABORT, 'blocked publication'); END",
  );
  const updated = draft.replace(535, 537, "update");
  await assert.rejects(
    store.saveWithIndex("new", { updated }, index, "project", { background: true }),
    /blocked publication/,
  );
  assert.deepEqual(counts(), before);
  assert.equal(await index.load("project"), "old");
  assert.equal(await store.load("new"), null);
  db.exec("DROP TRIGGER blocked");
  await store.saveWithIndex("new", { updated }, index, "project", { background: true });
  assert(packets.at(-1).nodes.length > 0);
  assert((await store.load("new")).updated.equals(updated));
});

test("preparing another save cannot see uncommitted nodes from a suspended packet", async (t) => {
  const { store, writer, draft, counts } = fixture(t);
  const wait = Promise.withResolvers(),
    started = Promise.withResolvers();
  const write = writer.save;
  let calls = 0;
  t.mock.method(writer, "save", function (...args) {
    if (calls++ === 0) {
      started.resolve(true);
      return wait.promise;
    }
    return write.apply(this, args);
  });
  const first = store.save("slow", { draft }, { background: true });
  try {
    assert(await Promise.race([started.promise, first.then(() => false)]));
    await store.save("fast", { draft }, { background: true });
    assert((await store.load("fast")).draft.equals(draft));
    assert.equal(counts()[1], 0);
  } finally {
    if (calls) {
      const handled = assert.rejects(first, /discarded/);
      wait.reject(new Error("discarded"));
      await handled;
    }
  }
});

test("falls back for a large new subtree and reuses it on a later small update", async (t) => {
  const { store, index, db, draft, packets, counts } = fixture(t);
  const big = new PieceTree("big 🧩 document\r\n".repeat(85000));
  const acquire = t.mock.method(store.textSnapshots, "acquireWriteLease");
  await store.saveWithIndex("win", { columns: [draft, big] }, index, "project", {
    background: true,
  });
  assert.equal(acquire.mock.callCount(), 1);
  assert.equal(packets.length, 0);
  assert.equal(counts()[1], 0);
  const fresh = big.replace(128, 130, "small");
  await store.saveWithIndex("win", { columns: [draft, fresh] }, index, "project", {
    background: true,
  });
  assert.equal(acquire.mock.callCount(), 1);
  assert.equal(packets.length, 1);
  assert(packets[0].nodes.length > 0 && packets[0].nodes.length < 40);
  pruneUnreferencedText(db);
  const result = await store.load("win");
  assert(result.columns[0].equals(draft));
  assert(result.columns[1].equals(fresh));
});

test("keeps an explicit snapshot on the owning connection", async (t) => {
  const { store, index, draft, packets } = fixture(t);
  const calls = t.mock.fn();
  await store.saveWithIndex("old", { draft }, index, "project", { beforeCommit: calls });
  assert.equal(packets.length, 0);
  assert.equal(calls.mock.callCount(), 1);
  assert((await store.load("old")).draft.equals(draft));
});

for (const table of ["Nodes", "Roots"]) {
  test("an ignored " + table + " insert cannot publish an incomplete checkpoint", async (t) => {
    const { store, index, db, draft, counts } = fixture(t);
    await store.saveWithIndex("win", { draft, revision: 1 }, index, "project", {
      background: true,
    });
    const oldCounts = counts();
    const next = draft.replace(11, 17, "different");
    db.exec(
      "CREATE TRIGGER blocked BEFORE INSERT ON TextSnapshot" +
        table +
        "1 BEGIN SELECT RAISE(IGNORE); END",
    );
    await assert.rejects(
      store.saveWithIndex("win", { draft: next, revision: 2 }, index, "project", {
        background: true,
      }),
      /SQLite did not/,
    );
    assert.deepEqual(counts(), oldCounts);
    assert.equal(await index.load("project"), "win");
    const previous = await store.load("win");
    assert(previous.draft.equals(draft));
    assert.equal(previous.revision, 1);
    db.exec("DROP TRIGGER blocked");
    await store.saveWithIndex("win", { draft: next, revision: 2 }, index, "project", {
      background: true,
    });
    assert((await store.load("win")).draft.equals(next));
    assert.equal(counts()[1], 0);
  });
}

test("a lost acknowledgement after a real commit never replays the save or promotes unknown identities", async (t) => {
  const { store, writer, draft, packets, counts } = fixture(t);
  const acquire = t.mock.method(store.textSnapshots, "acquireWriteLease");
  const save = writer.save;
  const delivery = t.mock.method(
    writer,
    "save",
    async function (...args) {
      await save.apply(this, args);
      throw new Error("lost acknowledgement");
    },
    { times: 1 },
  );
  await assert.rejects(store.save("win", { draft }, { background: true }), /lost acknowledgement/);
  assert.equal(delivery.mock.callCount(), 1);
  assert.equal(counts()[2], 1);
  assert.equal(acquire.mock.callCount(), 0);
  await store.save("next", { draft }, { background: true });
  assert.equal(packets.length, 2);
  assert(packets[0].nodes.length > 0);
  assert.equal(packets[0].nodes.length, packets[1].nodes.length);
  assert((await store.load("win")).draft.equals(draft));
  assert((await store.load("next")).draft.equals(draft));
});

test("a retired index prevents a lease retry after a confirmed collection", async (t) => {
  const { store, index, writer, draft, db, counts } = fixture(t);
  const acquire = t.mock.method(store.textSnapshots, "acquireWriteLease");
  await store.save("old", { draft }, { background: true });
  const save = writer.save;
  t.mock.method(writer, "save", async function (...args) {
    await store.delete("old");
    assert(pruneUnreferencedText(db).removedTextNodes > 0);
    const result = await save.apply(this, args);
    assert.equal(result, false);
    index.close();
    return result;
  });
  await assert.rejects(
    store.saveWithIndex("win", { draft }, index, "project", { background: true }),
    /unavailable/,
  );
  assert.equal(await store.load("win"), null);
  assert.equal(acquire.mock.callCount(), 0);
  assert.deepEqual(counts(), [0, 0, 0]);
});

test("an older confirmation cannot repopulate a new collection generation", async (t) => {
  const { store, writer, db, draft, packets, counts } = fixture(t);
  const save = writer.save;
  const sent = Promise.withResolvers(),
    acknowledge = Promise.withResolvers();
  t.mock.method(
    writer,
    "save",
    async function (...args) {
      const result = await save.apply(this, args);
      sent.resolve(true);
      await acknowledge.promise;
      return result;
    },
    { times: 1 },
  );
  const first = store.save("retire", { draft }, { background: true });
  try {
    assert(await Promise.race([sent.promise, first.then(() => false)]));
    await store.delete("retire");
    assert(pruneUnreferencedText(db).removedTextNodes > 0);
    await store.save("replacing", { draft: new PieceTree("new generation") });
  } finally {
    acknowledge.resolve();
    await first;
  }
  await store.save("last", { draft }, { background: true });
  assert.equal(packets.length, 2);
  assert(packets[1].nodes.length > 0);
  assert((await store.load("last")).draft.equals(draft));
  assert.equal(counts()[1], 0);
});

test("a large array fallback preserves an earlier replaced entry without reading the caller twice", async (t) => {
  const { store, index, draft, packets, counts } = fixture(t);
  const large = new PieceTree("table\r\n".repeat(68000));
  let reads = 0;
  const record = {
    get mutable() {
      reads++;
      return [[draft], { large }, [1, 2, "small", null], draft];
    },
  };
  await store.saveWithIndex("win", record, index, "project", { background: true });
  assert.equal(reads, 1);
  assert.equal(packets.length, 0);
  const saved = await store.load("win");
  assert(saved.mutable[0][0].equals(draft));
  assert(saved.mutable[1].large.equals(large));
  assert.deepEqual(saved.mutable[2], [1, 2, "small", null]);
  assert(saved.mutable[3].equals(draft));
  assert.equal(counts()[1], 0);
});
