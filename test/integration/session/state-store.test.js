const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
// Electron 43 ships the synchronous Node SQLite API used by the state store.
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const StateStore = require("../../../src/session/storage/state-store.js");

describe("StateStore", () => {
  let openedStores;
  const createStore = (...args) => {
    const store = new StateStore(...args);
    openedStores.push(store);
    return store;
  };
  beforeEach(() => {
    openedStores = [];
  });
  afterEach(() => {
    for (const store of openedStores) store.close();
  });
  let databaseName = `test-database-${Date.now()}`;
  let version = 1;

  describe("with the SQLite3 backend", () => {
    it("can save, load, and delete states", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });

      await store.save("key", { foo: "bar" });

      let state = await store.load("key");
      assert.deepEqual(state, { foo: "bar" });

      await store.delete("key");

      assert.equal(await store.load("key"), null);
      assert.equal(await store.count(), 0);
    });

    it("persists text snapshots through the background writer without flattening renderer state", async (t) => {
      const PieceTree = require("../../../src/text/model/piece-tree");
      const store = createStore(`${databaseName}-text`, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const text = new PieceTree("row 😀\r\n\ud800".repeat(200000));
      t.mock.method(text.constructor.prototype, "toString", () => {
        throw new Error("Unexpected text flatten");
      });
      await store.save("text", { text });
      const restored = await store.load("text");
      assert.equal(restored.text.equals(text), true);
      await store.delete("text");
    });

    it("round trips exact snapshot bytes and rolls back a failed worker batch without blocking on process startup", async (t) => {
      const Writer = require("../../../src/session/snapshots/text-snapshot-writer");
      const location = path.join(lumine.getConfigDirPath(), "snapshot-transport.db");
      const db = new DatabaseSync(location);
      t.after(() => db.close());
      db.exec("CREATE TABLE TextSnapshotNodes1(key TEXT PRIMARY KEY, text BLOB, lh TEXT, rh TEXT)");
      db.exec(
        "CREATE TRIGGER reject_snapshot BEFORE INSERT ON TextSnapshotNodes1 WHEN NEW.key = 'broken' BEGIN SELECT RAISE(FAIL, 'test rejection'); END",
      );
      const first = new Writer(location);
      t.after(() => first.abort());
      await first.ready;
      if (process.platform === "win32")
        assert.ok(
          first.thread?.worker,
          "renderer started a synchronous process instead of a worker",
        );
      const data = Buffer.from("plain \u0000\r\n\ud800\u03bb", "utf16le");
      await first.write([["one", data, null, null]]);
      await first.write([
        ["two", Buffer.from("another"), null, null],
        ["link", null, "one", "two"],
      ]);
      await first.close();
      const saved = db.prepare("SELECT text FROM TextSnapshotNodes1 WHERE key = 'one'").get();
      assert.deepEqual(Buffer.from(saved.text), data);
      assert.equal(db.prepare("SELECT count(*) AS n FROM TextSnapshotNodes1").get().n, 3);
      const next = new Writer(location);
      try {
        await next.ready;
        await assert.rejects(
          next.write([
            ["new", data, null, null],
            ["broken", data, null, null],
          ]),
          /test rejection/,
        );
      } finally {
        next.abort();
      }
      assert.equal(db.prepare("SELECT count(*) AS n FROM TextSnapshotNodes1").get().n, 3);
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
    });

    it("resolves with null when a non-existent key is loaded", () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      return store.load("no-such-key").then((value) => {
        assert.equal(value, null);
      });
    });

    it("can clear the state object store", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });

      await store.save("key", { foo: "bar" });
      assert.equal(await store.count(), 1);

      await store.clear();
      assert.equal(await store.count(), 0);
    });

    it("returns a database instance via dbPromise", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const instance = await store.dbPromise;
      assert.equal(instance instanceof DatabaseSync, true);
    });

    it("configures a busy timeout so concurrently restored windows wait for the lock", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const db = await store.dbPromise;
      assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 5000);
    });

    it("reads state from an existing SQLite database", async () => {
      const existingDatabaseName = `${databaseName}-existing`;
      const table = `${existingDatabaseName}${version}`;
      const storagePath = path.join(lumine.getConfigDirPath(), "storage");
      fs.mkdirSync(storagePath, { recursive: true });
      const databasePath = path.join(storagePath, "session-store.db");
      const database = new DatabaseSync(databasePath);
      database.exec(`CREATE TABLE IF NOT EXISTS "${table}" (key VARCHAR, value JSON)`);
      database
        .prepare(`REPLACE INTO "${table}" VALUES (?, ?)`)
        .run("existing-key", JSON.stringify({ value: { migrated: true } }));
      database.close();

      const store = createStore(existingDatabaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      assert.deepEqual(await store.load("existing-key"), { migrated: true });
    });
  });

  describe("session snapshot and index commits", () => {
    let snapshots, index;
    beforeEach(() => {
      snapshots = createStore("atomic-session-snapshots", 1);
      index = createStore("atomic-session-index", 1);
      for (const store of [snapshots, index])
        store.initialize({ configDirPath: lumine.getConfigDirPath() });
    });
    afterEach(() => {
      snapshots.close();
      index.close();
    });
    it("commits the snapshot and its latest-project pointer together", async () => {
      await snapshots.saveWithIndex("window-project", { documents: ["unsaved"] }, index, "project");
      assert.deepEqual(await snapshots.load("window-project"), { documents: ["unsaved"] });
      assert.equal(await index.load("project"), "window-project");
    });
    it("retains the previous snapshot when the index write fails", async () => {
      await snapshots.save("window-project", { documents: ["previous"] });
      await index.connect();
      const db = await index.dbPromise;
      db.exec('DROP TABLE "atomic-session-index1"');
      await assert.rejects(
        snapshots.saveWithIndex("window-project", { documents: ["partial"] }, index, "project"),
      );
      assert.deepEqual(await snapshots.load("window-project"), { documents: ["previous"] });
    });
  });

  describe("atomic updates", () => {
    let first, second;
    let updateDatabaseIndex = 0;

    beforeEach(() => {
      const name = `${databaseName}-atomic-${updateDatabaseIndex++}`;
      first = createStore(name, version);
      second = createStore(name, version);
      for (const store of [first, second]) {
        store.initialize({ configDirPath: lumine.getConfigDirPath() });
      }
    });

    afterEach(() => {
      first.close();
      second.close();
    });

    it("updates a missing value and returns the stored value", async () => {
      const changed = await first.update("key", (current) => {
        assert.equal(current, null);
        return { count: 1 };
      });
      assert.deepEqual(changed, { count: 1 });
      assert.deepEqual(await second.load("key"), { count: 1 });
    });

    it("reads the latest value from independent connections for overlapping updates", async () => {
      await first.save("key", { count: 0 });
      await Promise.all([
        first.update("key", (current) => ({ count: current.count + 1 })),
        second.update("key", (current) => ({ count: current.count + 1 })),
      ]);
      assert.deepEqual(await first.load("key"), { count: 2 });
    });

    it("rolls back a failing updater and releases the lock for another connection", async () => {
      await first.save("key", { count: 0 });
      await assert.rejects(
        first.update("key", (current) => {
          current.count = 99;
          throw new Error("Updater failed");
        }),
        { message: "Updater failed" },
      );
      assert.deepEqual(await second.load("key"), { count: 0 });
      assert.deepEqual(await second.update("key", (current) => ({ count: current.count + 1 })), {
        count: 1,
      });
    });

    it("rejects asynchronous updaters without changing stored state", async () => {
      await first.save("key", { count: 0 });
      await assert.rejects(
        first.update("key", async () => ({ count: 99 })),
        (error) =>
          error instanceof TypeError && error.message === "State updater must be synchronous",
      );
      assert.deepEqual(await second.load("key"), { count: 0 });
      assert.deepEqual(await second.update("key", () => ({ count: 1 })), { count: 1 });
    });

    it("rolls back values that cannot be serialized", async () => {
      await first.save("key", { count: 0 });
      await assert.rejects(
        first.update("key", () => {
          const circular = {};
          circular.self = circular;
          return circular;
        }),
      );
      assert.deepEqual(await second.load("key"), { count: 0 });
      assert.deepEqual(await second.update("key", () => ({ count: 1 })), { count: 1 });
    });
  });
});
