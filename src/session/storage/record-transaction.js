"use strict";

// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");

// An idle renderer worker holds no database handles. Keep the transaction
// and its rollback entirely on the connection that owns the write lock.
function commitRecord(databasePath, message) {
  const { table, key, record, index, checked, expected } = message;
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
        // This checkpoint has no leased nodes. Retire the previous roots
        // in the same transaction, including when saving with an index.
        db.prepare("DELETE FROM TextSnapshotRoots1 WHERE owner = ? AND key = ?").run(
          table.slice(1, -1),
          key,
        );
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
