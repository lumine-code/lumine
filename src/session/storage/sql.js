"use strict";

const path = require("path");
const fs = require("node:fs");
const { parseSessionRecord } = require("../../buffer/serialized-text");
const { TextSnapshotStore, removeReferences } = require("../snapshots/text-snapshot-store");
// Electron 43 ships the synchronous Node SQLite API used by this adapter.
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");

module.exports = class SQLStateStore {
  constructor(databaseName, version, { storagePath, plainJSON = false }) {
    const table = `${databaseName}${version}`;
    this.tableName = `"${table}"`;
    this.plainJSON = plainJSON;

    const dbPath = path.join(storagePath, "session-store.db");
    let db, textSnapshots;
    try {
      // Ensure the storage directory exists before opening the database.
      // Normally it is the config dir and already present, but it can be missing
      // (a first run, or a test whose teardown removed its temp home), in which
      // case `DatabaseSync` would throw and the store would silently stop
      // persisting. Recreating it is a no-op when the directory already exists.
      fs.mkdirSync(storagePath, { recursive: true });
      db = new DatabaseSync(dbPath);
      // Initialize inside the try so a transient failure (e.g. a WAL lock on the
      // shared session store) can't escape the constructor leaving a half-open
      // connection leaked. Close the partially-opened handle before bailing.
      //
      // Several windows restored together open this database concurrently, and
      // the journal-mode switch plus table creation take write locks. The
      // default busy timeout is 0, which turns that startup race into an
      // immediate "database is locked" failure, so wait for the lock instead.
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(`CREATE TABLE IF NOT EXISTS ${this.tableName} (key VARCHAR, value JSON)`);
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "${table}_index" ON ${this.tableName}(key)`);
      textSnapshots = new TextSnapshotStore(db, { databasePath: dbPath });
    } catch (error) {
      try {
        db?.close();
      } catch {
        // Nothing more we can do if closing the failed handle also throws.
      }
      const stack = new Error("Error loading SQLite database for state storage").stack;
      lumine.notifications.addFatalError("Error loading database", { stack, persistent: true });
      console.error("Error loading SQLite database", error);
      this.connected = false;
      return;
    }

    this.dbPath = dbPath;
    this.db = db;
    this.textSnapshots = textSnapshots;
    this.connected = true;
  }

  // The contract for this adapter expects promises, so these methods are async
  // even though Node's built-in SQLite API is synchronous.
  get dbPromise() {
    return Promise.resolve(this.db);
  }

  isConnected() {
    return this.connected;
  }

  async connect() {
    return true;
  }

  // Limit asynchronous writes to operations already ordered by their
  // owners. Fallbacks and explicit close snapshots stay synchronous.
  backgroundWriter() {
    if (
      process.type !== "renderer" ||
      process.platform !== "win32" ||
      typeof globalThis.window?.Worker !== "function"
    )
      return;
    if (!this.writer) {
      const RecordWriter = require("./record-writer");
      this.writer = new RecordWriter(this);
    }
    return this.writer;
  }

  prepareRecord(value, options) {
    if (!this.plainJSON) return this.textSnapshots.prepare(value, options);
    // Keep the JSON representation detached across the await in both save
    // paths. No part of a package value can become a session reference.
    return {
      value: JSON.parse(JSON.stringify(value)),
      roots: [],
      committed() {},
      release() {},
    };
  }

  async save(key, value, options = {}) {
    if (!this.db) throw new Error("State storage is unavailable");
    const prepared = await this.prepareRecord(value, options);
    try {
      if (!this.db) throw new Error("State storage is unavailable");
      const writer =
        options.background && !prepared.lease && !prepared.roots.size && this.backgroundWriter();
      if (writer) {
        const result = await writer.save(key, prepared.value, () => options.beforeCommit?.());
        prepared.committed();
        return result;
      }
      options.beforeCommit?.();
      this.db.exec("BEGIN IMMEDIATE");
      let result;
      try {
        result = exec(
          this.db,
          `REPLACE INTO ${this.tableName} VALUES (?, ?)`,
          key,
          JSON.stringify({ value: prepared.value, storedAt: new Date().toString() }),
        );
        this.textSnapshots.publishReferences(this.tableName, key, prepared);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      prepared.committed();
      return result;
    } finally {
      prepared.release();
    }
  }

  async saveWithIndex(key, value, indexStore, indexKey, options = {}) {
    if (!this.db || !indexStore.db) throw new Error("State storage is unavailable");
    const prepared = await this.prepareRecord(value, options);
    let transaction = false;
    try {
      if (!this.db) throw new Error("State storage is unavailable");
      const writer =
        options.background && !prepared.lease && !prepared.roots.size && this.backgroundWriter();
      if (writer) {
        await writer.save(
          key,
          prepared.value,
          () => {
            options.beforeCommit?.();
            if (!indexStore.db) throw new Error("State storage is unavailable");
          },
          indexStore.tableName,
          indexKey,
        );
        prepared.committed();
        return true;
      }
      options.beforeCommit?.();
      this.db.exec("BEGIN IMMEDIATE");
      transaction = true;
      const storedAt = new Date().toString();
      exec(
        this.db,
        `REPLACE INTO ${this.tableName} VALUES (?, ?)`,
        key,
        JSON.stringify({ value: prepared.value, storedAt }),
      );
      this.textSnapshots.publishReferences(this.tableName, key, prepared);
      exec(
        this.db,
        `REPLACE INTO ${indexStore.tableName} VALUES (?, ?)`,
        indexKey,
        JSON.stringify({ value: key, storedAt }),
      );
      this.db.exec("COMMIT");
      transaction = false;
      prepared.committed();
      return true;
    } catch (error) {
      try {
        if (transaction) this.db.exec("ROLLBACK");
      } catch {
        /* Preserve the write failure. */
      }
      throw error;
    } finally {
      prepared.release();
    }
  }

  // Package preferences, navigation state and empty lookups do not need a
  // write lock. While decoding, notice real snapshot descriptors including
  // those in older JSON with escaped property names. If another window
  // collected nodes before we acquired the lease, read the current value
  // again with the lease held.
  readForRestore(key) {
    const record = {};
    const generation = this.textSnapshots.generation;
    const value = this.readValue(key, record);
    if (!record.hasTextSnapshots) return { value };
    const release = this.textSnapshots.retainRead();
    try {
      return {
        value: generation === this.textSnapshots.readGeneration() ? value : this.readValue(key),
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async load(key) {
    if (!this.db) return null;
    if (this.plainJSON) return this.readValue(key);
    const { value, release } = this.readForRestore(key);
    try {
      return await this.textSnapshots.restore(value);
    } finally {
      release?.();
    }
  }

  loadSync(key) {
    if (!this.db) return null;
    if (this.plainJSON) return this.readValue(key);
    const { value, release } = this.readForRestore(key);
    try {
      return this.textSnapshots.restoreSync(value);
    } finally {
      release?.();
    }
  }

  readValue(key, record) {
    const result = getOne(this.db, `SELECT value FROM ${this.tableName} WHERE key = ?`, key);
    if (!result) return null;
    // Packages own their JSON keys, including objects with the same type
    // field as a binary value or an editor text snapshot.
    const parsed = this.plainJSON
      ? JSON.parse(result.value)
      : parseSessionRecord(result.value, record);
    return parsed?.value;
  }

  async update(key, updater, { yieldOnBusy = false, shouldWrite, fixedReplacement = false } = {}) {
    if (typeof updater !== "function") throw new TypeError("State updater must be a function");
    const db = this.db;
    if (!db) throw new Error("State storage is unavailable");

    const writer = this.plainJSON && fixedReplacement && shouldWrite && this.backgroundWriter();
    if (writer) return writer.replace(key, updater, shouldWrite);

    // Callers with an ordered queue can yield while another window owns the
    // write lock. Once we acquire it, the read, updater and commit must stay
    // in the same turn. Never retry a callback or a failed publication.
    const policy = yieldOnBusy && db.prepare("PRAGMA busy_timeout");
    let timeout = policy && policy.get().timeout;
    if (timeout) {
      const deadline = performance.now() + timeout;
      let delay = 1;
      for (;;) {
        const busy = tryBeginUpdate(db, timeout);
        if (!busy) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw busy;
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
        if (this.db !== db) throw new Error("State storage is unavailable");
        // Another operation can set a different policy while we wait.
        // Respect it without extending the original deadline.
        timeout = policy.get().timeout;
        if (!timeout) {
          db.exec("BEGIN IMMEDIATE");
          break;
        }
        delay = Math.min(delay * 2, 16);
      }
    } else db.exec("BEGIN IMMEDIATE");
    try {
      const updated = updater(this.readValue(key));
      if (updated && typeof updated.then === "function") {
        // A rejected async updater must not escape as an unhandled rejection.
        Promise.resolve(updated).catch(() => {});
        throw new TypeError("State updater must be synchronous");
      }
      if (!shouldWrite || shouldWrite())
        exec(
          db,
          `REPLACE INTO ${this.tableName} VALUES (?, ?)`,
          key,
          JSON.stringify({ value: updated, storedAt: new Date().toString() }),
        );
      db.exec("COMMIT");
      return updated;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure if the connection also became unusable.
      }
      throw error;
    }
  }

  async delete(key) {
    if (!this.db) return null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      exec(this.db, `DELETE FROM ${this.tableName} WHERE key = ?`, key);
      removeReferences(this.db, this.tableName, key);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async clear() {
    if (!this.db) return null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      exec(this.db, `DELETE from ${this.tableName}`);
      exec(
        this.db,
        "DELETE FROM TextSnapshotRoots1 WHERE owner = ?",
        this.tableName.replace(/^"|"$/g, ""),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // Release the underlying connection so its file handle and WAL lock on the
  // shared session store are not held for the life of the process.
  close() {
    if (this.db) {
      this.writer?.close();
      this.textSnapshots.close();
      try {
        this.db.close();
      } catch {
        // Ignore: the connection may already be gone.
      }
      this.db = null;
    }
    this.connected = false;
  }

  async count() {
    if (!this.db) return null;
    const result = getOne(this.db, `SELECT COUNT(key) itemCount FROM ${this.tableName}`);
    return result.itemCount;
  }
};

// An ordinary SQLite busy handler sleeps on the calling thread. Probe once
// without that sleep and restore this connection's policy before returning
// to the event loop, including on failure.
function tryBeginUpdate(db, timeout) {
  const restore = "PRAGMA busy_timeout = " + timeout;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.exec(restore);
    if ((error.errcode & 0xff) === 5) return error; // SQLITE_BUSY
    throw error;
  }
  try {
    db.exec(restore);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function getOne(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

function exec(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}
