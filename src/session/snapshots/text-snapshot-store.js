const crypto = require("node:crypto");
const writeTransaction = require("../storage/write-transaction");
const { PieceTree } = require("../../text/model/text-model");
const { cloneSessionSnapshot, INLINE_TEXT_LIMIT } = require("../../buffer/serialized-text");

const NODE_TABLE = "TextSnapshotNodes1";
const ROOT_TABLE = "TextSnapshotRoots1";
const LEASE_TABLE = "TextSnapshotWriters1";
const META_TABLE = "TextSnapshotMetadata1";
const HASH = /^[0-9a-f]{64}$/;
const REPEATED_STRING_MIN_LENGTH = 256 * 1024;
const REPEATED_STRING_ADMISSION_BYTES = 896 * 1024;
const REPEATED_STRING_CACHE_BYTES = 16 * 1024 * 1024;
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));

function digestNode(text, left, right) {
  return crypto
    .createHash("sha256")
    .update(text == null ? `branch\0${left}\0${right}` : Buffer.concat([Buffer.from([0]), text]))
    .digest("hex");
}

function hasTables(db) {
  return !!db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(NODE_TABLE);
}

function removeReferences(db, table, key) {
  table = table.replace(/^"|"$/g, "");
  if (hasTables(db))
    db.prepare(`DELETE FROM ${ROOT_TABLE} WHERE owner = ? AND key = ?`).run(table, key);
}

// A small periodic checkpoint can publish the new nodes and the record
// in a single transaction. Bound the speculative work if a first save
// needs the streaming writer instead.
const PACKET_BYTE_LIMIT = 256 * 1024;
const PACKET_ROOT_LIMIT = 1024;
const needsLease = Symbol("large text snapshot");

function stageIdentities(known) {
  // A concurrent save must never refer to a branch that is still in
  // transit. Only the original generation's weak map can learn these ids.
  const pending = new Map();
  return {
    has(key) {
      return pending.has(key) || known.has(key);
    },
    get(key) {
      return pending.get(key) ?? known.get(key);
    },
    set(key, hash) {
      pending.set(key, hash);
    },
    commit() {
      for (const [key, hash] of pending) known.set(key, hash);
    },
  };
}

// Immutable, content-addressed rope nodes keep every text allocation below
// 64 KiB. A save reuses the identities of unchanged tree branches, so one edit
// does not copy or hash the rest of a large document on the next autosave.
// The session record and its root set publish in one SQLite transaction.
// New nodes commit either with it or in bounded batches under a lease.
class TextSnapshotStore {
  constructor(db, { databasePath } = {}) {
    this.db = db;
    this.databasePath = databasePath;
    db.exec(`CREATE TABLE IF NOT EXISTS ${NODE_TABLE} (
      hash TEXT PRIMARY KEY, text BLOB, left_hash TEXT, right_hash TEXT
    ); CREATE TABLE IF NOT EXISTS ${ROOT_TABLE} (
      owner TEXT, key TEXT, hash TEXT, PRIMARY KEY (owner, key, hash)
    ); CREATE TABLE IF NOT EXISTS ${LEASE_TABLE} (id TEXT PRIMARY KEY, pid INTEGER);
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (id INTEGER PRIMARY KEY, generation INTEGER);
    INSERT OR IGNORE INTO ${META_TABLE} VALUES (1, 0);`);
    this.known = new WeakMap();
    this.stringSources = new Map();
    this.repeatedStringSources = new Map();
    this.preparation = Promise.resolve();
    this.leases = new Set();
    this.writers = new Set();
    this.closed = false;
    this.generation = this.readGeneration();
    this.insertNode = db.prepare(`INSERT OR IGNORE INTO ${NODE_TABLE} VALUES (?, ?, ?, ?)`);
    this.readNode = db.prepare(
      `SELECT text, left_hash, right_hash FROM ${NODE_TABLE} WHERE hash = ?`,
    );
  }

  readGeneration() {
    return this.db.prepare(`SELECT generation FROM ${META_TABLE} WHERE id = 1`).get().generation;
  }

  retainRead() {
    this.assertOpen();
    const lease = crypto.randomUUID();
    this.db.prepare(`INSERT INTO ${LEASE_TABLE} VALUES (?, ?)`).run(lease, process.pid);
    this.leases.add(lease);
    return () => this.releaseLease(lease);
  }

  assertOpen() {
    if (this.closed) throw new Error("Text snapshot store is closed");
  }

  releaseLease(lease, background = false) {
    if (!this.leases.has(lease)) return;
    const remove = () => {
      this.db.prepare(`DELETE FROM ${LEASE_TABLE} WHERE id = ?`).run(lease);
    };
    if (background) {
      // The session can change while a competing writer still owns the
      // lock. Give input a chance to run during cleanup as well.
      return writeTransaction(
        this.db,
        remove,
        () => this.assertOpen(),
        () => this.leases.delete(lease),
      );
    }
    remove();
    this.leases.delete(lease);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const writer of this.writers) writer.abort();
    // No operation can publish once its owning SQL connection closes. Retire
    // its leases before closing that connection; late finally blocks are inert.
    for (const lease of this.leases) this.releaseLease(lease);
    this.known = new WeakMap();
    this.stringSources.clear();
    this.repeatedStringSources.clear();
  }

  prepare(state, { promoteRepeatedStrings = false, background = false } = {}, allowPacket = false) {
    this.assertOpen();
    return this.#enqueueSnapshot(
      cloneSessionSnapshot(state),
      promoteRepeatedStrings,
      background,
      allowPacket,
    );
  }

  #enqueueSnapshot(snapshot, promoteRepeatedStrings, background, allowPacket = false) {
    this.assertOpen();
    // A second save must not observe identities queued by a first save whose
    // current batch has not committed yet.
    const operation = this.preparation.then(() =>
      this.prepareSnapshot(snapshot, promoteRepeatedStrings, background, allowPacket),
    );
    this.preparation = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  acquireWriteLease(background) {
    this.assertOpen();
    const lease = crypto.randomUUID();
    // Insertion and generation sampling cannot race collection. Record
    // ownership synchronously with commit, before a close can intervene.
    return writeTransaction(
      this.db,
      () => {
        this.db.prepare(`INSERT INTO ${LEASE_TABLE} VALUES (?, ?)`).run(lease, process.pid);
        const generation = this.readGeneration();
        if (generation !== this.generation) {
          this.known = new WeakMap();
          this.generation = generation;
        }
        return lease;
      },
      background && (() => this.assertOpen()),
      () => this.leases.add(lease),
    );
  }

  async prepareSnapshot(state, promoteRepeatedStrings, background, allowPacket = false) {
    this.assertOpen();
    const generation = this.generation;
    const staged = allowPacket ? stageIdentities(this.known) : null;
    let lease;
    const release = () => this.releaseLease(lease, background);
    const roots = new Set();
    let writer;
    let pending = [],
      bytes = 0;
    const flush = async () => {
      this.assertOpen();
      if (!pending.length) return;
      if (this.databasePath && bytes >= 1024 * 1024 && !writer) {
        const Writer = require("./text-snapshot-writer");
        writer = new Writer(this.databasePath);
        this.writers.add(writer);
      }
      if (writer) {
        await writer.write(pending);
      } else {
        const writing = writeTransaction(
          this.db,
          () => {
            for (const row of pending) this.insertNode.run(...row);
          },
          background && (() => this.assertOpen()),
        );
        if (writing) await writing;
      }
      pending = [];
      bytes = 0;
      await yieldTurn();
    };
    const writeText = async (tree) => {
      // Plain state and empty trees have no nodes for the collector.
      // Streamed writes need a lease before consulting cached identities.
      // Small packets check the generation under the final write lock.
      if (tree.length && !lease && !staged) {
        const result = this.acquireWriteLease(background);
        lease = typeof result === "string" ? result : await result;
        this.assertOpen();
      }
      const known = staged ?? this.known;
      const iterator = tree.snapshotNodes(known);
      let next;
      while (!(next = iterator.next()).done) {
        const node = next.value;
        const text = node.text === undefined ? null : Buffer.from(node.text, "utf16le");
        const left = text == null ? known.get(node.left) : null;
        const right = text == null ? known.get(node.right) : null;
        const hash = digestNode(text, left, right);
        pending.push([hash, text, left, right]);
        known.set(node.identity, hash);
        bytes += (text?.length || 0) + 256;
        if (staged && bytes >= PACKET_BYTE_LIMIT) throw needsLease;
        if (bytes >= 1024 * 1024) await flush();
      }
      const hash = next.value ? known.get(next.value) : null;
      if (hash) roots.add(hash);
      if (staged && roots.size > PACKET_ROOT_LIMIT) throw needsLease;
      return {
        type: "LumineTextSnapshot",
        version: 1,
        hash,
        length: tree.length,
        lines: tree.lineCount,
      };
    };
    const strings = new Map();
    const retainedStrings = new Map();
    const repeatedStrings = promoteRepeatedStrings ? new Map() : null;
    let trackedBytes = 0;
    let admittedBytes = 0;
    const repeatedStringSource = (value) => {
      if (repeatedStrings.has(value)) return repeatedStrings.get(value);
      const bytes = 2 * value.length;
      if (trackedBytes + bytes > REPEATED_STRING_CACHE_BYTES) return null;
      trackedBytes += bytes;
      // Only a preceding committed checkpoint qualifies a medium string for
      // conversion. Admit a bounded amount of new UTF-16 data on this save.
      const previous = this.repeatedStringSources.get(value);
      let tree = previous ?? null;
      if (previous === null && admittedBytes + bytes <= REPEATED_STRING_ADMISSION_BYTES) {
        admittedBytes += bytes;
        tree = new PieceTree(value);
      }
      repeatedStrings.set(value, tree);
      return tree;
    };
    // prepare() already detached this state from the caller. Only objects
    // and strings eligible for promotion can need asynchronous storage.
    // Avoid a promise and a microtask for each cell of a large table.
    const minimumLength = repeatedStrings ? REPEATED_STRING_MIN_LENGTH : INLINE_TEXT_LIMIT;
    const needsVisit = (value) =>
      (value !== null && typeof value === "object") ||
      (typeof value === "string" && value.length >= minimumLength);
    const visit = async (value) => {
      if (value instanceof PieceTree) return writeText(value);
      if (
        typeof value === "string" &&
        (value.length >= INLINE_TEXT_LIMIT ||
          (repeatedStrings &&
            value.length >= REPEATED_STRING_MIN_LENGTH &&
            value.length * 2 <= REPEATED_STRING_ADMISSION_BYTES))
      ) {
        if (strings.has(value)) return strings.get(value);
        let tree;
        if (value.length >= INLINE_TEXT_LIMIT) {
          tree = this.stringSources.get(value) ?? new PieceTree(value);
          retainedStrings.set(value, tree);
        } else {
          tree = repeatedStringSource(value);
        }
        if (!tree) return value;
        const snapshot = { ...(await writeText(tree)), representation: "string" };
        strings.set(value, snapshot);
        return snapshot;
      }
      if (Array.isArray(value)) {
        // Preserve the detached original for a retry. Numeric cells and
        // other arrays with no replacements can still pass through unchanged.
        let output = value;
        for (let i = 0; i < value.length; i++) {
          if (!needsVisit(value[i])) continue;
          const child = await visit(value[i]);
          if (child === value[i]) continue;
          if (staged && output === value) output = value.slice();
          output[i] = child;
        }
        return output;
      }
      if (value && typeof value === "object" && !Buffer.isBuffer(value)) {
        const result = Object.create(null);
        for (const [key, entry] of Object.entries(value))
          result[key] = needsVisit(entry) ? await visit(entry) : entry;
        return result;
      }
      return value;
    };
    try {
      const value = await visit(state);
      if (!staged) await flush();
      await writer?.close();
      this.assertOpen();
      // Retain only this prepared generation, never every string seen over the
      // window's lifetime. Unchanged output strings reuse their rope identity.
      this.stringSources = retainedStrings;
      const packet =
        staged && roots.size ? { generation, nodes: pending, roots: [...roots] } : undefined;
      return {
        packet,
        retryWithLease:
          packet && (() => this.#enqueueSnapshot(state, promoteRepeatedStrings, background)),
        value,
        roots,
        lease,
        release,
        committed: () => {
          staged?.commit();
          this.leases.delete(lease);
          if (repeatedStrings) this.repeatedStringSources = repeatedStrings;
        },
      };
    } catch (error) {
      // No speculative nodes have been written or shared. The enclosing
      // preparation is still serialized, so switch to streaming in place.
      if (error === needsLease)
        return this.prepareSnapshot(state, promoteRepeatedStrings, background);
      // A failed batch must never leave cached identities claiming durability.
      this.known = new WeakMap();
      writer?.abort();
      const cleanup = release();
      if (cleanup) await cleanup;
      throw error;
    } finally {
      if (writer) this.writers.delete(writer);
    }
  }

  publishReferences(owner, key, { roots, lease }) {
    owner = owner.replace(/^"|"$/g, "");
    removeReferences(this.db, owner, key);
    const insert = this.db.prepare(`INSERT INTO ${ROOT_TABLE} VALUES (?, ?, ?)`);
    for (const hash of roots) insert.run(owner, key, hash);
    // The roots replace the lease in the same transaction. Keep the
    // local entry until COMMIT succeeds so a rollback can still release it.
    if (lease) this.db.prepare(`DELETE FROM ${LEASE_TABLE} WHERE id = ?`).run(lease);
  }

  createReader() {
    const cache = new Map();
    const visiting = new Set();
    const read = (hash) => {
      if (!HASH.test(hash)) throw new Error("Invalid text snapshot reference");
      if (cache.has(hash)) return cache.get(hash);
      if (visiting.has(hash)) throw new Error("Cyclic text snapshot");
      const row = this.readNode.get(hash);
      if (!row) throw new Error(`Missing text snapshot node ${hash}`);
      const text = row.text == null ? null : Buffer.from(row.text);
      if (text && (text.length === 0 || text.length > 65536 || text.length % 2))
        throw new Error("Invalid text snapshot byte length");
      if (
        (text && (row.left_hash != null || row.right_hash != null)) ||
        (!text && (!HASH.test(row.left_hash) || !HASH.test(row.right_hash))) ||
        visiting.size > 128
      )
        throw new Error("Invalid text snapshot node structure");
      if (digestNode(text, row.left_hash, row.right_hash) !== hash)
        throw new Error("Text snapshot checksum mismatch");
      visiting.add(hash);
      return { row, text };
    };
    const finish = (hash, text, left, right) => {
      const tree = PieceTree.fromSnapshotNode(text?.toString("utf16le"), left, right);
      cache.set(hash, tree);
      visiting.delete(hash);
      tree.rememberSnapshotIdentity(this.known, hash);
      return tree;
    };
    let work = 0;
    const load = async (hash) => {
      const node = read(hash);
      if (node instanceof PieceTree) return node;
      work += (node.text?.length || 0) + 256;
      if (work >= 256 * 1024) {
        work = 0;
        await yieldTurn();
      }
      const left = node.text ? null : await load(node.row.left_hash);
      const right = node.text ? null : await load(node.row.right_hash);
      return finish(hash, node.text, left, right);
    };
    const loadSync = (hash) => {
      const node = read(hash);
      if (node instanceof PieceTree) return node;
      return finish(
        hash,
        node.text,
        node.text ? null : loadSync(node.row.left_hash),
        node.text ? null : loadSync(node.row.right_hash),
      );
    };
    return { load, loadSync };
  }

  validateReference(value, tree) {
    if (value.version !== 1 || tree.length !== value.length || tree.lineCount !== value.lines)
      throw new Error("Invalid text snapshot metadata");
    return tree;
  }

  validateDescriptor(value) {
    if (
      value.version !== 1 ||
      (value.representation !== undefined && value.representation !== "string") ||
      !Number.isSafeInteger(value.length) ||
      value.length < 0 ||
      !Number.isSafeInteger(value.lines) ||
      value.lines < 1 ||
      value.lines > value.length + 1 ||
      (value.length === 0 ? value.hash !== null : !HASH.test(value.hash))
    )
      throw new Error("Invalid text snapshot metadata");
  }

  async restore(state) {
    const { load } = this.createReader();
    const strings = new Map();
    const retainedStrings = new Map();
    const visit = async (value) => {
      if (value?.type === "LumineTextSnapshot") {
        this.validateDescriptor(value);
        const text = this.validateReference(
          value,
          value.hash == null ? new PieceTree() : await load(value.hash),
        );
        if (value.representation !== "string") return text;
        if (!strings.has(value.hash)) strings.set(value.hash, text.toString());
        const string = strings.get(value.hash);
        if (text.length >= INLINE_TEXT_LIMIT) retainedStrings.set(string, text);
        return string;
      }
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
          if (value[i] && typeof value[i] === "object") value[i] = await visit(value[i]);
      } else if (value && typeof value === "object" && !Buffer.isBuffer(value)) {
        for (const key of Object.keys(value))
          if (value[key] && typeof value[key] === "object") value[key] = await visit(value[key]);
      }
      return value;
    };
    const result = await visit(state);
    if (!this.closed) this.stringSources = retainedStrings;
    return result;
  }

  restoreSync(state) {
    const { loadSync } = this.createReader();
    const strings = new Map();
    const retainedStrings = new Map();
    const visit = (value) => {
      if (value?.type === "LumineTextSnapshot") {
        this.validateDescriptor(value);
        const text = this.validateReference(
          value,
          value.hash == null ? new PieceTree() : loadSync(value.hash),
        );
        if (value.representation !== "string") return text;
        if (!strings.has(value.hash)) strings.set(value.hash, text.toString());
        const string = strings.get(value.hash);
        if (text.length >= INLINE_TEXT_LIMIT) retainedStrings.set(string, text);
        return string;
      }
      if (Array.isArray(value)) return value.map(visit);
      if (value && typeof value === "object" && !Buffer.isBuffer(value))
        for (const key of Object.keys(value)) value[key] = visit(value[key]);
      return value;
    };
    const result = visit(state);
    if (!this.closed) this.stringSources = retainedStrings;
    return result;
  }
}

// Run in the existing maintenance child. Never expire a live writer by age:
// suspended machines, slow disks, and debugger pauses must remain safe. PID
// reuse conservatively delays collection; a later sweep recovers those nodes.
function pruneUnreferencedText(db) {
  if (!hasTables(db)) return { removedTextNodes: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    let active = false;
    for (const lease of db.prepare(`SELECT id, pid FROM ${LEASE_TABLE}`).all()) {
      try {
        process.kill(lease.pid, 0);
        active = true;
      } catch (error) {
        if (error.code === "ESRCH")
          db.prepare(`DELETE FROM ${LEASE_TABLE} WHERE id = ?`).run(lease.id);
        else active = true;
      }
    }
    let removedTextNodes = 0;
    if (!active) {
      // UNION deduplicates shared subtrees and terminates even on corrupt cycles.
      const result = db
        .prepare(
          `WITH RECURSIVE reachable(hash) AS (
        SELECT hash FROM ${ROOT_TABLE}
        UNION SELECT n.left_hash FROM ${NODE_TABLE} n JOIN reachable r ON n.hash = r.hash WHERE n.left_hash IS NOT NULL
        UNION SELECT n.right_hash FROM ${NODE_TABLE} n JOIN reachable r ON n.hash = r.hash WHERE n.right_hash IS NOT NULL
      ) DELETE FROM ${NODE_TABLE} WHERE hash NOT IN (SELECT hash FROM reachable)`,
        )
        .run();
      removedTextNodes = result.changes;
      if (removedTextNodes)
        db.exec(`UPDATE ${META_TABLE} SET generation = generation + 1 WHERE id = 1`);
    }
    db.exec("COMMIT");
    return { removedTextNodes };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

module.exports = { TextSnapshotStore, removeReferences, pruneUnreferencedText };
