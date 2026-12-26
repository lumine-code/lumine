const waitWithSignal = require("../../base/wait-with-signal");

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 256;

function blobSize(blob) {
  const content = blob?.content;
  if (Buffer.isBuffer(content)) return content.length;
  if (typeof content === "string") return Buffer.byteLength(content);
  return 0;
}

function abortError() {
  const error = new Error("The Git blob request was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

// Byte-bounded LRU for immutable blobs. Values larger than the entire budget
// are returned to the caller but never retained. Concurrent misses share one
// loader Promise; failures are never cached.
module.exports = class GitBlobCache {
  constructor({ maxBytes = DEFAULT_MAX_BYTES, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.bytes = 0;
    this.entries = new Map();
    this.inflight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    const size = blobSize(value);
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.bytes -= previous.size;
    }
    if (size > this.maxBytes || this.maxEntries === 0) return value;

    this.entries.set(key, { value, size });
    this.bytes += size;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      this.bytes -= oldest.size;
    }
    return value;
  }

  getOrLoad(key, load, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortError());
    const cached = this.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    let flight = this.inflight.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, waiters: 0, promise: null };
      flight.promise = Promise.resolve()
        .then(() => load({ signal: controller.signal }))
        .then((value) => (controller.signal.aborted ? value : this.set(key, value)))
        .finally(() => {
          if (this.inflight.get(key) === flight) this.inflight.delete(key);
        });
      this.inflight.set(key, flight);
    }

    flight.waiters++;
    if (!signal) return flight.promise;
    return waitWithSignal(flight.promise, signal, () => {
      flight.waiters--;
      if (flight.waiters === 0 && this.inflight.get(key) === flight) {
        // A loader's abort handler can immediately request the same key.
        this.inflight.delete(key);
        flight.controller.abort();
      }
      throw abortError();
    });
  }

  clear() {
    const pending = this.inflight;
    this.inflight = new Map();
    this.entries.clear();
    this.bytes = 0;
    for (const flight of pending.values()) flight.controller.abort();
  }
};
