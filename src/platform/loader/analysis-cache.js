"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setImmediate, clearImmediate } = require("node:timers");

const MAX_ENTRIES = 4096;
const MAX_BYTES = 512 * 1024;

// Store one bounded table of data, never sources or executable code.
// Two windows can publish in either order. The worst case is a cache
// miss on a later launch, since every entry is keyed by the exact source.
module.exports = class AnalysisCache {
  constructor(directory) {
    this.entries = new Map();
    if (!directory) return;
    this.file = path.join(directory, "parsed-v2.json");
    try {
      const file = fs.statSync(this.file);
      if (!file.isFile() || file.size > MAX_BYTES) return;
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!Array.isArray(data) || data.length > MAX_ENTRIES) return;
      for (const entry of data) {
        if (!Array.isArray(entry) || entry.length !== 3) continue;
        const [digest, moduleSyntax, directiveOffset] = entry;
        if (
          typeof digest === "string" &&
          /^[a-f0-9]{64}$/.test(digest) &&
          typeof moduleSyntax === "boolean" &&
          Number.isSafeInteger(directiveOffset) &&
          directiveOffset >= 0
        )
          this.entries.set(digest, { moduleSyntax, directiveOffset });
      }
    } catch (error) {
      // Create a missing directory at most once, while the profile is
      // still owned. A deferred save must not recreate a removed profile.
      if (error.code === "ENOENT") {
        try {
          fs.mkdirSync(directory, { recursive: true });
        } catch {
          this.file = null;
        }
      }
    }
  }

  get(digest, length) {
    const analysis = this.entries.get(digest);
    if (analysis && analysis.directiveOffset <= length) return analysis;
  }

  add(digest, analysis) {
    this.entries.delete(digest);
    if (this.entries.size === MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
    this.entries.set(digest, analysis);
    if (!this.file) return;
    this.dirty = true;
    if (!this.writing) this.pending ??= setImmediate(() => this.save());
  }

  save() {
    if (this.writing || !this.dirty) return this.writing;
    clearImmediate(this.pending);
    this.pending = null;
    this.dirty = false;
    // Serialize writes by this owner. An import that arrives while a save
    // is in flight needs just one further publication.
    this.writing = this.publish().then(() => {
      this.writing = null;
      if (this.dirty) return this.save();
    });
    return this.writing;
  }

  async publish() {
    const temporary = this.file + "." + randomUUID();
    let written = false;
    try {
      const data = [];
      for (const [digest, { moduleSyntax, directiveOffset }] of this.entries)
        data.push([digest, moduleSyntax, directiveOffset]);
      await fs.promises.writeFile(temporary, JSON.stringify(data), { flag: "wx" });
      written = true;
      await fs.promises.rename(temporary, this.file);
    } catch (error) {
      // A read-only profile or a temporary directory removed during
      // shutdown must not turn a successful import into an error.
      if (written || error.code !== "EEXIST") await fs.promises.unlink(temporary).catch(() => {});
    }
  }
};
