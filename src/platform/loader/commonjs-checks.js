"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { cachedDataVersionTag } = require("node:v8");
const { createHash, randomUUID } = require("node:crypto");
const { compileFunction, Script } = require("node:vm");

const parameters = ["exports", "require", "module", "__filename", "__dirname"];
const MAX_ENTRIES = 4096;
const staticModuleStart = /^\s*(?:export(?=[\s{*])|import(?:\s+[\w$]|\s*['"{*]))/;

// Keep positive wrapper checks together. Loading hundreds of small analysis
// files can cost more than repeating V8's syntax check. This contains no
// program text or executable code, and never replaces Node's actual compile.
module.exports = class CommonJSChecks {
  constructor(directory) {
    this.verified = new Set();
    this.dirty = false;
    if (!directory) return;
    this.filename = path.join(directory, `commonjs-v1-${cachedDataVersionTag()}.json`);
    try {
      const entries = JSON.parse(fs.readFileSync(this.filename, "utf8"));
      if (
        Array.isArray(entries) &&
        entries.length <= MAX_ENTRIES &&
        entries.every((entry) => typeof entry === "string" && /^[0-9a-f]{64}$/.test(entry))
      ) {
        this.verified = new Set(entries);
      }
    } catch {
      // Cold, partial and read-only profiles use the same syntax check.
    }
  }

  accepts(source) {
    // Let the regular parser classify a leading static import or export.
    // Trying a CommonJS wrapper first would synchronously format a mapped
    // syntax error. A dynamic import remains eligible for the wrapper.
    if (staticModuleStart.test(source)) return false;
    const key = createHash("sha256").update(source, "utf16le").digest("hex");
    if (this.verified.has(key)) return true;
    try {
      // Top-level using is valid in a function but requires a module outside
      // it. Let V8 distinguish it from comments, strings and nested declarations
      // without executing the script. Ambiguous cases still get full analysis.
      if (source.includes("using")) new Script(source);
      compileFunction(source, parameters);
    } catch {
      return false;
    }
    if (this.verified.size === MAX_ENTRIES)
      this.verified.delete(this.verified.values().next().value);
    this.verified.add(key);
    this.dirty = true;
    return true;
  }

  save() {
    if (!this.filename || !this.dirty) return;
    const temporary = this.filename + "." + randomUUID();
    try {
      fs.mkdirSync(path.dirname(this.filename), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify([...this.verified]), { flag: "wx" });
      fs.renameSync(temporary, this.filename);
      this.dirty = false;
    } catch {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // The cache is optional even if the directory cannot be created.
      }
    }
  }
};

module.exports.parameters = parameters;
