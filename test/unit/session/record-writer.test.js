"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const SnapshotWriter = require("../../../src/session/snapshots/text-snapshot-writer");
const RecordWriter = require("../../../src/session/storage/record-writer");

function fixture(t) {
  const root = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(root, "store-record-"));
  const dbPath = path.join(directory, "state.db");
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    assert.equal(path.dirname(fs.realpathSync.native(directory)), root);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE Records(key TEXT PRIMARY KEY, value TEXT)");
  db.exec("CREATE TABLE Projects(key TEXT PRIMARY KEY, value TEXT)");
  db.exec("CREATE TABLE TextSnapshotRoots1(owner TEXT, key TEXT, hash TEXT)");
  return { dbPath, db, tableName: '"Records"' };
}

test("the worker closes its connection before sending each record reply", (t) => {
  const { dbPath, db, tableName } = fixture(t);
  const closed = t.mock.method(DatabaseSync.prototype, "close");
  const replies = [];
  const port = {
    postMessage(data) {
      replies.push({
        ...data,
        closed: closed.mock.callCount(),
        stillOpen: closed.mock.calls.some((call) => call.this.isOpen),
      });
    },
  };
  require("../../../src/session/snapshots/text-snapshot-writer-bootstrap").connect(port);
  const send = (data) => port.onmessage({ data });
  send({ id: 1, type: "records", databasePath: dbPath });
  const packet = { type: "record", table: tableName, key: "key", checked: true, record: "one" };
  send({ id: 2, ...packet });
  send({ id: 3, ...packet });
  db.exec("BEGIN IMMEDIATE");
  try {
    send({ id: 4, ...packet });
  } finally {
    db.exec("ROLLBACK");
  }
  send({ id: 5, ...packet, table: '"Missing"' });
  assert.deepEqual(
    replies.map((r) => r.closed),
    [0, 1, 2, 3, 4],
  );
  assert.ok(replies.every((r) => !r.stillOpen));
  assert.equal(replies[1].result.result.changes, 1);
  assert.equal(replies[2].result.changed, true);
  assert.equal(replies[3].result.busy, true);
  assert.match(replies[4].error, /no such table/);
  assert.equal(db.isOpen, true);
});

test("the process writer acknowledges a busy attempt, a conflict and exactly one durable replacement", async (t) => {
  const { db, dbPath, tableName } = fixture(t);
  const client = SnapshotWriter.forRecords(dbPath);
  const message = { type: "record", table: tableName, key: "test", checked: true, record: "one" };
  try {
    await client.ready;
    db.exec("BEGIN IMMEDIATE");
    try {
      assert.deepEqual(await client.request(message), { busy: true });
    } finally {
      db.exec("ROLLBACK");
    }
    const first = await client.request(message);
    assert.equal(first.result.changes, 1);
    assert.deepEqual(await client.request({ ...message, record: "two" }), { changed: true });
    assert.equal(db.prepare("SELECT value FROM Records").get().value, "one");
    const second = await client.request({ ...message, expected: "one", record: "two" });
    assert.equal(second.result.changes, 1);
    assert.equal(db.prepare("SELECT value FROM Records").get().value, "two");
    await assert.rejects(
      client.request({ ...message, table: '"Invalid.table"' }),
      /Invalid record table/,
    );
  } finally {
    await client.close();
  }
  assert.ok(client.exited);
});

test("rolls back the new state and restores prior roots when SQLite ignores the index insert", async (t) => {
  const { db, dbPath, tableName } = fixture(t);
  db.exec("INSERT INTO Records VALUES ('key','old')");
  db.exec("INSERT INTO TextSnapshotRoots1 VALUES ('Records','key','hash')");
  db.exec("CREATE TRIGGER skip BEFORE INSERT ON Projects BEGIN SELECT RAISE(IGNORE); END");
  const client = SnapshotWriter.forRecords(dbPath);
  try {
    await client.ready;
    await assert.rejects(
      client.request({
        type: "record",
        table: tableName,
        key: "key",
        record: "new",
        index: { table: '"Projects"', key: "index", record: "key" },
      }),
      /project index/,
    );
    assert.equal(db.prepare("SELECT value FROM Records").get().value, "old");
    assert.equal(db.prepare("SELECT hash FROM TextSnapshotRoots1").get().hash, "hash");
    assert.equal(db.prepare("SELECT * FROM Projects").get(), undefined);
  } finally {
    await client.close();
  }
});

test("retains the original SQLite diagnostics across the record transport", async (t) => {
  const { dbPath, tableName } = fixture(t);
  const client = SnapshotWriter.forRecords(dbPath);
  try {
    await client.ready;
    await assert.rejects(
      client.request({
        type: "record",
        table: tableName,
        key: "test",
        record: "value",
        index: { table: '"Missing"', key: "k", record: "idx" },
      }),
      (error) =>
        error.code === "ERR_SQLITE_ERROR" &&
        error.errcode === 1 &&
        /no such table/.test(error.message),
    );
  } finally {
    await client.close();
  }
});

test("does not start a worker for an equal replacement or accept a missing acknowledgement", async (t) => {
  const store = fixture(t);
  const writer = new RecordWriter(store);
  t.after(() => writer.close());
  const client = {
    ready: Promise.resolve(),
    request: t.mock.fn(async () => ({})),
    abort: t.mock.fn(),
  };
  const open = t.mock.method(SnapshotWriter, "forRecords", () => client);
  const same = await writer.replace(
    "k",
    () => ({ revision: 0 }),
    () => false,
  );
  assert.equal(same.revision, 0);
  assert.equal(open.mock.callCount(), 0);
  await assert.rejects(
    writer.replace(
      "k",
      () => ({ revision: 1 }),
      () => true,
    ),
    /acknowledgement/,
  );
  assert.equal(client.request.mock.callCount(), 1);
});

test("retires an idle record worker and starts the next transaction on a fresh instance", async (t) => {
  const store = fixture(t);
  const writer = new RecordWriter(store);
  t.after(() => writer.close());
  const client = () => ({
    ready: Promise.resolve(),
    request: t.mock.fn(async () => ({ result: { changes: 1 } })),
    abort: t.mock.fn(),
  });
  const first = client(),
    second = client();
  const open = t.mock.method(SnapshotWriter, "forRecords", () => second);
  open.mock.mockImplementationOnce(() => first);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const send = () =>
    writer.replace(
      "k",
      () => ({ revision: 1 }),
      () => true,
    );
  await send();
  t.mock.timers.tick(5000);
  await send();
  t.mock.timers.tick(5000);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(first.abort.mock.callCount(), 0);
  t.mock.timers.tick(3000);
  assert.equal(first.abort.mock.callCount(), 1);
  await send();
  assert.equal(second.request.mock.callCount(), 1);
  writer.close();
  writer.close();
  assert.equal(second.abort.mock.callCount(), 1);
});
