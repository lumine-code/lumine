"use strict";

const fs = require("node:fs/promises");
const waitWithSignal = require("../../base/wait-with-signal");
const MAX_OPEN_FILES = 16;

// Bound path classification and short-lived handles together. A cancelled
// request can leave the queue even when a network share is unresponsive.
module.exports = class TextFileProbe {
  #running = 0;
  #waiting = new Set();
  #queue;

  async #run(signal, check) {
    if (signal?.aborted) return;
    if (this.#running === MAX_OPEN_FILES) {
      const { promise, resolve } = Promise.withResolvers();
      this.#waiting.add(resolve);
      const reserved = await waitWithSignal(promise, signal, () => {
        // If a slot was just transferred to us, release it in finally.
        return !this.#waiting.delete(resolve);
      });
      if (!reserved) return;
    } else {
      this.#running++;
    }

    try {
      if (!signal?.aborted) return await check();
    } finally {
      if (this.#waiting.size) {
        this.#queue ??= this.#waiting.values();
        const resume = this.#queue.next().value;
        this.#waiting.delete(resume);
        resume(true);
      } else {
        this.#running--;
      }
      if (!this.#waiting.size) this.#queue = null;
    }
  }

  kind(filePath, signal) {
    return this.#run(signal, async () => {
      try {
        return (await fs.stat(filePath)).isDirectory() ? "directory" : "file";
      } catch {
        // Missing files still need their normal opener. The actual read
        // distinguishes new documents from permission and other errors.
        return null;
      }
    });
  }

  // Check size and readability on the same handle. Release it before a
  // confirmation dialog opens or a shared buffer read begins.
  async size(filePath, isCurrent, signal) {
    const size = await this.#run(signal, async () => {
      if (!isCurrent()) return;
      let file;
      try {
        file = await fs.open(filePath, "r");
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      try {
        if (isCurrent()) return (await file.stat()).size;
      } finally {
        await file.close();
      }
    });
    return size ?? -1;
  }
};
