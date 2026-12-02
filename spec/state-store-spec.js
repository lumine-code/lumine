const fs = require("fs");
const path = require("path");
// Electron 43 ships the synchronous Node SQLite API used by the state store.
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const StateStore = require("../src/state-store.js");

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
    beforeEach(() => {
      jasmine.useRealClock();
    });

    it("can save, load, and delete states", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });

      await store.save("key", { foo: "bar" });

      let state = await store.load("key");
      expect(state).toEqual({ foo: "bar" });

      await store.delete("key");

      expect(await store.load("key")).toBeNull();
      expect(await store.count()).toBe(0);
    });

    it("persists text snapshots through the background writer without flattening renderer state", async () => {
      const PieceTree = require("../src/piece-tree");
      const store = createStore(`${databaseName}-text`, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const text = new PieceTree("row 😀\r\n\ud800".repeat(200000));
      spyOn(text.constructor.prototype, "toString").and.throwError("Unexpected text flatten");
      await store.save("text", { text });
      const restored = await store.load("text");
      expect(restored.text.equals(text)).toBe(true);
      await store.delete("text");
    });

    it("resolves with null when a non-existent key is loaded", () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      return store.load("no-such-key").then((value) => {
        expect(value).toBeNull();
      });
    });

    it("can clear the state object store", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });

      await store.save("key", { foo: "bar" });
      expect(await store.count()).toBe(1);

      await store.clear();
      expect(await store.count()).toBe(0);
    });

    it("loads previously saved entries into an in-memory lookup", async () => {
      const locationStore = createStore(`${databaseName}-locations`, version);
      const configDirPath = lumine.getConfigDirPath();
      locationStore.initialize({ configDirPath });
      await locationStore.save("lumine://first-panel", "left");
      await locationStore.save("lumine://second-panel", "bottom");
      locationStore.close();

      expect(new Map(locationStore.loadEntriesSync())).toEqual(
        new Map([
          ["lumine://first-panel", "left"],
          ["lumine://second-panel", "bottom"],
        ]),
      );
    });

    it("returns a database instance via dbPromise", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const instance = await store.dbPromise;
      expect(instance instanceof DatabaseSync).toBe(true);
    });

    it("configures a busy timeout so concurrently restored windows wait for the lock", async () => {
      const store = createStore(databaseName, version);
      store.initialize({ configDirPath: lumine.getConfigDirPath() });
      const db = await store.dbPromise;
      expect(db.prepare("PRAGMA busy_timeout").get().timeout).toBe(5000);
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
      expect(await store.load("existing-key")).toEqual({ migrated: true });
    });
  });

  describe("session snapshot and index commits", () => {
    let snapshots, index;
    beforeEach(() => {
      jasmine.useRealClock();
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
      expect(await snapshots.load("window-project")).toEqual({ documents: ["unsaved"] });
      expect(await index.load("project")).toBe("window-project");
    });
    it("retains the previous snapshot when the index write fails", async () => {
      await snapshots.save("window-project", { documents: ["previous"] });
      await index.connect();
      const db = await index.dbPromise;
      db.exec('DROP TABLE "atomic-session-index1"');
      await expectAsync(
        snapshots.saveWithIndex("window-project", { documents: ["partial"] }, index, "project"),
      ).toBeRejected();
      expect(await snapshots.load("window-project")).toEqual({ documents: ["previous"] });
    });
  });

  describe("atomic updates", () => {
    let first, second;
    let updateDatabaseIndex = 0;

    beforeEach(() => {
      jasmine.useRealClock();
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
        expect(current).toBeNull();
        return { count: 1 };
      });
      expect(changed).toEqual({ count: 1 });
      expect(await second.load("key")).toEqual({ count: 1 });
    });

    it("reads the latest value from independent connections for overlapping updates", async () => {
      await first.save("key", { count: 0 });
      await Promise.all([
        first.update("key", (current) => ({ count: current.count + 1 })),
        second.update("key", (current) => ({ count: current.count + 1 })),
      ]);
      expect(await first.load("key")).toEqual({ count: 2 });
    });

    it("rolls back a failing updater and releases the lock for another connection", async () => {
      await first.save("key", { count: 0 });
      await expectAsync(
        first.update("key", (current) => {
          current.count = 99;
          throw new Error("Updater failed");
        }),
      ).toBeRejectedWithError("Updater failed");
      expect(await second.load("key")).toEqual({ count: 0 });
      expect(await second.update("key", (current) => ({ count: current.count + 1 }))).toEqual({
        count: 1,
      });
    });

    it("rejects asynchronous updaters without changing stored state", async () => {
      await first.save("key", { count: 0 });
      await expectAsync(first.update("key", async () => ({ count: 99 }))).toBeRejectedWithError(
        TypeError,
        "State updater must be synchronous",
      );
      expect(await second.load("key")).toEqual({ count: 0 });
      expect(await second.update("key", () => ({ count: 1 }))).toEqual({ count: 1 });
    });

    it("rolls back values that cannot be serialized", async () => {
      await first.save("key", { count: 0 });
      await expectAsync(
        first.update("key", () => {
          const circular = {};
          circular.self = circular;
          return circular;
        }),
      ).toBeRejected();
      expect(await second.load("key")).toEqual({ count: 0 });
      expect(await second.update("key", () => ({ count: 1 }))).toEqual({ count: 1 });
    });
  });
});
