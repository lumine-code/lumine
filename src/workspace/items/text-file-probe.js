"use strict";

const fs = require("node:fs/promises");
const MAX_OPEN_FILES = 16;

// Opening a path may itself involve network I/O. Use a short-lived handle
// to check readability and size together, and release it before showing a
// confirmation dialog or starting the actual buffer load.
module.exports = class TextFileProbe {
  #running = 0;
  #waiting = [];

  async size(filePath, isCurrent) {
    if (this.#running === MAX_OPEN_FILES) {
      await new Promise((resume) => this.#waiting.push(resume));
    } else {
      this.#running++;
    }

    try {
      if (!isCurrent()) return -1;
      let file;
      try {
        file = await fs.open(filePath, "r");
      } catch (error) {
        // A missing file opens as a new document.
        if (error.code === "ENOENT") return -1;
        throw error;
      }
      try {
        return isCurrent() ? (await file.stat()).size : -1;
      } finally {
        await file.close();
      }
    } finally {
      // Transfer the slot directly so a new call cannot jump the queue.
      const resume = this.#waiting.shift();
      if (resume) resume();
      else this.#running--;
    }
  }
};
