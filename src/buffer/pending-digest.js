const crypto = require("node:crypto");
const timers = require("node:timers");

// Share the budget between files opened together. A single decoded part
// is bounded by the streaming decoder and cannot be interrupted mid-update.
const jobs = new Set();
const SLICE_MS = 2;
let timer;
function schedule() {
  if (!timer && jobs.size) timer = timers.setImmediate(run);
}
function run() {
  timer = null;
  const job = jobs.values().next().value;
  jobs.delete(job);
  if (!job.advance(performance.now() + SLICE_MS)) jobs.add(job);
  schedule();
}

// The saved base belongs to a specific successful load. Retain references
// to the same immutable strings used to construct it, never the live buffer.
class PendingDigest {
  #parts = [];
  #index = 0;
  #hash = crypto.createHash("sha256");
  #value;
  #error;
  #waiting;

  // Only session capture has to wait. Replacing the saved base or closing
  // the buffer releases the waiter so it can check the current documents.
  whenPending() {
    if (!jobs.has(this)) return null;
    return (this.#waiting ??= Promise.withResolvers()).promise;
  }

  update(text) {
    this.#parts.push(text);
  }

  start() {
    jobs.add(this);
    schedule();
  }

  stop() {
    jobs.delete(this);
    this.#waiting?.resolve();
    if (!jobs.size && timer) {
      timers.clearImmediate(timer);
      timer = null;
    }
  }

  advance(deadline) {
    try {
      while (this.#index < this.#parts.length) {
        this.#hash.update(this.#parts[this.#index], "utf16le");
        this.#parts[this.#index++] = null;
        if (this.#index < this.#parts.length && performance.now() >= deadline) return false;
      }
      this.#value = this.#hash.digest("hex");
    } catch (error) {
      // Surface a failure to the digest consumer without interrupting
      // unrelated files or publishing a partial checksum.
      this.#error = error;
    }
    this.#hash = null;
    this.#parts = null;
    this.#waiting?.resolve();
    return true;
  }

  finish() {
    if (this.#hash) {
      this.stop();
      this.advance(Infinity);
    }
    if (this.#error) throw this.#error;
    return this.#value;
  }
}
module.exports = PendingDigest;
