"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const { HistoryManager } = require("../../../src/workspace/history-manager");
const PackageStorage = require("../../../src/packages/package-storage");
const StateStore = require("../../../src/session/storage/state-store");

async function create(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(base, "package-state-"));
  const events = [];
  const storage = new PackageStorage({ onDidCommit: (change) => events.push(change) });
  await storage.initialize({ configDirPath: directory });
  const state = storage.forPackage("fixture").globalState;
  const db = storage.stateStore.sql.db;
  const other = new DatabaseSync(path.join(directory, "storage", "session-store.db"));
  t.after(async () => {
    other.close();
    await storage.close();
    assert.equal(path.dirname(fs.realpathSync.native(directory)), base);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const updates = () => db.prepare("SELECT total_changes() AS n").get().n;
  const timeout = () => db.prepare("PRAGMA busy_timeout").get().timeout;
  db.exec("PRAGMA busy_timeout = 250");
  await state.update("value", 1);
  function stage(value) {
    other.exec("BEGIN IMMEDIATE");
    const row = other.prepare('SELECT value FROM "package-storage1" WHERE key=?').get("global");
    const record = JSON.parse(row.value);
    record.value.revision++;
    record.value.packages.fixture.value = value;
    other
      .prepare('UPDATE "package-storage1" SET value = ? WHERE key = ?')
      .run(JSON.stringify(record), "global");
  }
  return { storage, state, events, db, other, updates, timeout, stage, directory };
}

for (const value of [
  { type: "Buffer", data: [1, 2, 255] },
  { type: "LumineTextSnapshot", hash: "literal", length: 1 },
  { type: "Buffer", description: "ordinary JSON" },
]) {
  test("round-trips literal package objects shaped like " + JSON.stringify(value), async (t) => {
    const { storage, state } = await create(t);
    const workspace = storage.forPackage("fixture").workspaceState;
    const payload = { literal: [value] };
    await state.update("literal", payload);
    await workspace.update("literal", payload);
    await state.mutate("counter", () => 1);
    assert.deepEqual(state.get("literal"), payload);
    await storage.switchProject(["other"]);
    await storage.switchProject([]);
    assert.deepEqual(workspace.get("literal"), payload);
    await storage.reset();
    assert.deepEqual(storage.forPackage("fixture").globalState.get("literal"), payload);
    await storage.initialize({ configDirPath: storage.stateStore.configDirPath });
    assert.deepEqual(storage.forPackage("fixture").globalState.get("literal"), payload);
  });
}

test("keeps direct and indexed JSON saves literal and detached across the first await", async (t) => {
  const index = new StateStore("json-index", 1);
  t.after(() => index.close());
  const { storage, directory } = await create(t);
  index.initialize({ configDirPath: directory });
  const store = storage.stateStore;
  const value = { type: "Buffer", data: [1, 2], note: "x".repeat(1024 * 1024) };
  const first = store.save("one", value);
  const second = store.saveWithIndex("two", value, index, "recent");
  value.data.push(3);
  await Promise.all([first, second]);
  const expected = { ...value, data: [1, 2] };
  assert.equal(await index.load("recent"), "two");
  for (const key of ["one", "two"]) {
    const current = await store.load(key);
    assert.deepEqual(current.data, expected.data);
    assert.ok(current.note === expected.note);
    const restored = store.loadSync(key);
    assert.ok(restored.note === expected.note);
    assert.deepEqual(restored.data, expected.data);
  }
});

test("yields for a concurrent package writer and applies each queued mutation exactly once", async (t) => {
  const { state, db, other, stage, timeout } = await create(t);
  stage(7);
  const seen = [];
  const increment = (x) => {
    seen.push(x);
    return x + 1;
  };
  const first = state.mutate("value", increment);
  const second = state.mutate("value", increment);
  const work = Promise.all([first, second]);
  const settle = work.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await nextTurn();
  assert.equal(timeout(), 250);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(seen, []);
  other.exec("COMMIT");
  const result = await settle;
  assert.ifError(result.error);
  assert.deepEqual(seen, [7, 8]);
  assert.equal(state.get("value"), 9);
  assert.equal(timeout(), 250);
  assert.equal(db.isTransaction, false);
});

test("does not rewrite an unchanged package or a coalesced record superseded by another window", async (t) => {
  const { storage, state, updates, events, other, stage } = await create(t);
  const initial = updates(),
    notified = events.length;
  await state.update("value", 1);
  await state.update("missing", undefined);
  await state.mutate("value", (x) => x);
  assert.equal(updates(), initial);
  stage(18);
  other.exec("COMMIT");
  const change = state.update("value", 2, { coalesce: true });
  await storage.flush();
  await change;
  assert.equal(state.get("value"), 18);
  assert.equal(updates(), initial);
  assert.equal(events.length, notified);
  await state.update("value", 21);
  assert.equal(updates(), initial + 1);
  assert.equal(events.length, notified + 1);
});

test("propagates a busy error after the connection deadline and lets the next operation through", async (t) => {
  const { state, db, other, stage, timeout } = await create(t);
  db.exec("PRAGMA busy_timeout=12");
  stage(31);
  const update = t.mock.fn(() => 9);
  await assert.rejects(state.mutate("value", update), (e) => e.errcode === 5);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(timeout(), 12);
  other.exec("COMMIT");
  await state.mutate("value", (value) => value + 1);
  assert.equal(state.get("value"), 32);
  assert.equal(timeout(), 12);
});

test("does not send waiting work to a reopened connection", async (t) => {
  const { storage, state, stage, other } = await create(t);
  stage(3);
  const update = t.mock.fn(() => 13);
  const stopped = assert.rejects(state.mutate("value", update), /State storage is unavailable/);
  await nextTurn();
  storage.stateStore.close();
  other.exec("COMMIT");
  await stopped;
  assert.equal(update.mock.callCount(), 0);
  await storage.stateStore.connect();
  await state.mutate("value", (x) => x + 1);
  assert.equal(state.get("value"), 4);
});

test("does not retry the package updater if its own failure resembles SQLite contention", async (t) => {
  const { state, db, timeout } = await create(t);
  const failure = Object.assign(new Error("plugin error"), { errcode: 5 });
  const update = t.mock.fn(() => {
    throw failure;
  });
  await assert.rejects(state.mutate("value", update), (error) => error === failure);
  assert.equal(update.mock.callCount(), 1);
  assert.equal(db.isTransaction, false);
  assert.equal(timeout(), 250);
  assert.equal(state.get("value"), 1);
});

test("preserves a connection timeout changed while a package writer is waiting", async (t) => {
  const { state, db, timeout, other, stage } = await create(t);
  stage(13);
  const updated = state.mutate("value", (x) => x + 1);
  const result = updated.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await nextTurn();
  assert.equal(timeout(), 250);
  db.exec("PRAGMA busy_timeout = 99");
  other.exec("COMMIT");
  const done = await result;
  assert.ifError(done.error);
  assert.equal(state.get("value"), 14);
  assert.equal(timeout(), 99);
});
test("drains the package queue before closing while another window holds the writer lock", async (t) => {
  const { storage, state, stage, other, db } = await create(t);
  stage(8);
  const calls = [];
  const mutation = state.mutate("value", (x) => {
    calls.push(x);
    return x + 1;
  });
  const closed = storage.close();
  const outcome = Promise.all([mutation, closed]).then(
    () => null,
    (err) => err,
  );
  await nextTurn();
  assert.deepEqual(calls, []);
  assert.equal(db.isTransaction, false);
  other.exec("COMMIT");
  assert.ifError(await outcome);
  assert.deepEqual(calls, [8]);
  const record = other.prepare('SELECT value FROM "package-storage1" WHERE key=?').get("global");
  assert.equal(JSON.parse(record.value).value.packages.fixture.value, 9);
  assert.equal(storage.closed, true);
});

test("replays later project changes on the updated history after another writer commits", async (t) => {
  const { storage, other, timeout } = await create(t);
  const stateStore = storage.stateStore;
  const manager = new HistoryManager({
    stateStore,
    project: {
      onDidChangePaths() {
        return { dispose() {} };
      },
    },
    commands: {
      add() {
        return { dispose() {} };
      },
    },
  });
  t.after(() => manager.destroy());
  await manager.addProject(["one"]);
  other.exec("BEGIN IMMEDIATE");
  const value = JSON.stringify({
    value: { projects: [{ paths: ["other"], lastOpened: new Date() }] },
  });
  other
    .prepare('UPDATE "package-storage1" SET value = ? WHERE key = ?')
    .run(value, "history-manager");
  const names = () => manager.getProjects().map((p) => p.paths[0]);
  const events = [];
  const sub = manager.onDidChangeProjects(() => events.push(names()));
  t.after(() => sub.dispose());
  const settled = Promise.all([manager.addProject(["two"]), manager.addProject(["three"])]).then(
    () => null,
    (error) => error,
  );
  assert.deepEqual(names(), ["three", "two", "one"]);
  await nextTurn();
  assert.equal(timeout(), 250);
  assert.deepEqual(events, []);
  other.exec("COMMIT");
  assert.ifError(await settled);
  assert.deepEqual(names(), ["three", "two", "other"]);
  assert.deepEqual(events, [names(), names()]);
  await manager.loadState();
  assert.deepEqual(names(), ["three", "two", "other"]);
});
