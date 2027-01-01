"use strict";

// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");

// This runs after acquiring the write lock. Returning false means
// collection retired a generation before any writes in this transaction.
function insertSnapshotNodes(db, snapshot) {
  const row = db.prepare("SELECT generation FROM TextSnapshotMetadata1 WHERE id = 1").get();
  if (!row || row.generation !== snapshot.generation) return false;
  if (snapshot.nodes.length) {
    const insert = db.prepare("INSERT OR IGNORE INTO TextSnapshotNodes1 VALUES (?, ?, ?, ?)");
    let exists;
    for (const node of snapshot.nodes) {
      if (insert.run(...node).changes) continue;
      exists ??= db.prepare("SELECT 1 FROM TextSnapshotNodes1 WHERE hash = ?");
      if (!exists.get(node[0])) throw new Error("SQLite did not persist a text snapshot node");
    }
  }
  return true;
}
// An idle renderer worker holds no database handles. Keep the transaction
// and its rollback entirely on the connection that owns the write lock.
function commitRecord(databasePath, message) {
  const { table, key, record, index, checked, expected, snapshot } = message;
  if (checked && snapshot) throw new Error("Invalid snapshot in a package record");
  for (const name of index ? [table, index.table] : [table]) {
    if (typeof name !== "string" || !/^"[\w-]+"$/.test(name))
      throw new Error("Invalid record table");
  }
  const db = new DatabaseSync(databasePath);
  try {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      // Only a failed acquisition can be retried. Never replay a commit.
      if ((error.errcode & 0xff) === 5) return { busy: true };
      throw error;
    }
    try {
      if (snapshot && !insertSnapshotNodes(db, snapshot)) {
        db.exec("ROLLBACK");
        return { collected: true };
      }
      if (checked) {
        const row = db.prepare("SELECT value FROM " + table + " WHERE key = ?").get(key);
        if (row?.value !== expected) {
          db.exec("ROLLBACK");
          return { changed: true };
        }
      }
      const result = db.prepare("REPLACE INTO " + table + " VALUES (?, ?)").run(key, record);
      if (result.changes !== 1) throw new Error("SQLite did not replace the record");
      if (!checked) {
        // The record and its complete set of text roots must change together.
        const owner = table.slice(1, -1);
        db.prepare("DELETE FROM TextSnapshotRoots1 WHERE owner = ? AND key = ?").run(owner, key);
        if (snapshot) {
          const insert = db.prepare("INSERT INTO TextSnapshotRoots1 VALUES (?, ?, ?)");
          for (const root of snapshot.roots) {
            if (insert.run(owner, key, root).changes !== 1)
              throw new Error("SQLite did not publish a text snapshot root");
          }
        }
        if (index) {
          const entry = db
            .prepare("REPLACE INTO " + index.table + " VALUES (?, ?)")
            .run(index.key, index.record);
          if (entry.changes !== 1) throw new Error("SQLite did not replace the project index");
        }
      }
      db.exec("COMMIT");
      return { result };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Keep the write error. */
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

module.exports = commitRecord;
