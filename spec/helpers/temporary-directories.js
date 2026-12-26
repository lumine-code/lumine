"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Keep fixtures under the disposable test profile as a second cleanup boundary
// if the renderer exits before the per-test hooks complete.
module.exports = function temporaryDirectories(home) {
  const pending = new Set();
  function createTempDirectory(prefix = "fixture-") {
    if (typeof prefix !== "string" || prefix === ".." || prefix === "." || /[\\/:\0]/.test(prefix))
      throw new TypeError("Expected a directory name prefix without path separators");
    const directory = fs.mkdtempSync(path.join(home, prefix || "fixture-"));
    pending.add(directory);
    return directory;
  }
  async function cleanup() {
    for (const dir of pending) {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      pending.delete(dir);
    }
  }
  return { createTempDirectory, cleanup };
};
