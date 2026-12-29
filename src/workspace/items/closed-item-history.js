"use strict";

// Keep the last close of each URI. A Map preserves snapshot order, and the
// links let us take the newest item or forget an arbitrary URI without a scan.
module.exports = class ClosedItemHistory {
  #entries = new Map();
  #latest;
  #restored;

  // Keep the synchronous layout swap cheap. Build the index only if this
  // project's history is read or changed before the next reset.
  #materialize() {
    const saved = this.#restored;
    if (!saved) return;
    this.#restored = undefined;
    for (const uri of saved) this.record(uri);
  }

  record(uri) {
    if (typeof uri !== "string" || !uri) return;
    this.forget(uri);
    const entry = { uri, older: this.#latest, newer: undefined };
    if (this.#latest) this.#latest.newer = entry;
    this.#latest = entry;
    this.#entries.set(uri, entry);
  }

  forget(uri) {
    if (!uri) return;
    this.#materialize();
    const entry = this.#entries.get(uri);
    if (!entry) return;
    this.#entries.delete(uri);
    if (entry.newer) entry.newer.older = entry.older;
    else this.#latest = entry.older;
    if (entry.older) entry.older.newer = entry.newer;
  }

  has(uri) {
    this.#materialize();
    return this.#entries.has(uri);
  }

  take() {
    this.#materialize();
    const uri = this.#latest?.uri;
    if (uri) this.forget(uri);
    return uri;
  }

  serialize() {
    this.#materialize();
    return [...this.#entries.keys()];
  }

  restore(uris) {
    this.clear();
    if (Array.isArray(uris) && uris.length) this.#restored = uris.slice();
  }

  clear() {
    this.#restored = undefined;
    this.#latest = undefined;
    this.#entries.clear();
  }
};
