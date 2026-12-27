"use strict";

const fs = require("node:fs/promises");
const waitWithSignal = require("../../base/wait-with-signal");

const CONCURRENCY = 16;

/**
 * @public
 * @status extended
 *
 * Classify local paths in input order with a bounded number of asynchronous
 * metadata requests. Follows symlinks. No file contents or full stat records
 * are retained.
 *
 * @memberof require('lumine')
 * @param {Array<String>} paths - Local filesystem paths. An empty path is skipped unless strict.
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Stop waiting and issuing new requests on cancellation.
 * @param {Boolean} [options.strict] - Reject on the first filesystem error.
 * @returns {Promise<Array>} An entry per input, either `"file"`, `"directory"`,
 *   `"other"` or `null` for a missing or unreadable path.
 */
async function classifyPaths(paths, { signal, strict = false } = {}) {
  signal?.throwIfAborted();
  const results = [...paths];
  let next = 0;
  let stopped = false;
  async function classify() {
    while (next < results.length && !stopped && !signal?.aborted) {
      const index = next++;
      if (!strict && !results[index]) {
        results[index] = null;
        continue;
      }
      try {
        const stats = await fs.stat(results[index]);
        results[index] = stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other";
      } catch (error) {
        if (strict) {
          stopped = true;
          throw error;
        }
        results[index] = null;
      }
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, results.length) }, classify);
  await waitWithSignal(Promise.all(workers), signal);
  return results;
}

module.exports = classifyPaths;
