"use strict";

const SnapshotWriter = require("../snapshots/text-snapshot-writer");
const IDLE_TIMEOUT = 8000;

// The connection itself is never sent to a worker. Reads, callbacks and
// shutdown stay with its owner. Only immutable packets cross the thread
// boundary, after an ordered operation has reached the front of its queue.
module.exports = class RecordWriter {
  constructor(store) {
    this.store = store;
    this.active = 0;
  }

  // False means no write occurred because the caller must reacquire the
  // text snapshot generation. Failed or uncertain commits always reject.
  save(key, value, check, indexTable, indexKey, snapshot) {
    const table = this.store.tableName;
    return this.submit(() => {
      const storedAt = new Date().toString();
      const record = JSON.stringify({ value, storedAt });
      const index = indexTable
        ? { table: indexTable, key: indexKey, record: JSON.stringify({ value: key, storedAt }) }
        : undefined;
      return { message: { type: "record", table, key, record, index, snapshot } };
    }, check);
  }

  // A fixed replacement can be applied again to a more recent package
  // record. The original value has already been detached. No package
  // code runs here, even on a retry.
  replace(key, build, shouldWrite) {
    const { db, tableName: table } = this.store;
    return this.submit(() => {
      const expected = db.prepare("SELECT value FROM " + table + " WHERE key = ?").get(key)?.value;
      const value = build(expected === undefined ? null : JSON.parse(expected)?.value);
      if (!shouldWrite()) return { value };
      const record = JSON.stringify({ value, storedAt: new Date().toString() });
      return { value, message: { type: "record", table, key, record, expected, checked: true } };
    });
  }

  async submit(prepare, check) {
    let request = prepare();
    if (!request.message) return request.value;
    const { db, dbPath } = this.store;
    const client = (this.client ??= SnapshotWriter.forRecords(dbPath));
    clearTimeout(this.idle);
    this.active++;
    try {
      await client.ready;
      this.checkOwner(client);
      const timeout = db.prepare("PRAGMA busy_timeout").get().timeout;
      const deadline = performance.now() + timeout;
      let delay = 1;
      for (;;) {
        check?.();
        this.checkOwner(client);
        const response = await client.request(request.message);
        // Retry only when the worker confirms there was no write. Errors,
        // including a lost reply after commit, must reach the caller.
        if (response?.result?.changes === 1) return request.value ?? response.result;
        if (request.message.snapshot && response?.collected === true) return false;
        if (response?.busy !== true && response?.changed !== true)
          throw new Error("Missing SQLite record acknowledgement");
        const remaining = deadline - performance.now();
        if (remaining <= 0)
          throw Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 5,
          });
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
        this.checkOwner(client);
        if (response.changed) {
          request = prepare();
          if (!request.message) return request.value;
        }
        delay = Math.min(delay * 2, 16);
      }
    } finally {
      this.active--;
      if (this.client === client && !this.active) {
        if (client.failure) this.client = null;
        else {
          this.idle = setTimeout(() => {
            if (this.client === client && !this.active) this.close();
          }, IDLE_TIMEOUT);
          this.idle.unref?.();
        }
      }
    }
  }

  checkOwner(client) {
    if (!this.store.db || this.client !== client) throw new Error("State storage is unavailable");
  }
  close() {
    clearTimeout(this.idle);
    this.client?.abort(new Error("State storage is unavailable"));
    this.client = null;
  }
};
