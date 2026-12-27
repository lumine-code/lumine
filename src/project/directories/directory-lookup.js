"use strict";

const path = require("node:path");
const fs = require("@lumine-code/fs-plus");
const ProjectDirectory = require("./project-directory");

// A directory can match by its registered name or by the real path it has
// already resolved. Narrow the candidates without resolving anything here.
// The directory still decides containment, prefix order and the returned
// relative spelling. Providers with their own URI rules always participate.
module.exports = class DirectoryLookup {
  constructor(directories) {
    this.directories = directories;
    this.unresolved = new Set();
    this.providers = [];
    this.byPrefix = new Map();
    this.fold = fs.isCaseInsensitive();
    for (const [index, directory] of directories.entries()) {
      if (
        Object.getPrototypeOf(directory) === ProjectDirectory.prototype &&
        directory.relativize === ProjectDirectory.prototype.relativize &&
        directory.contains === ProjectDirectory.prototype.contains
      )
        this.unresolved.add(index);
      else this.providers.push(index);
    }
  }

  add(prefix, index) {
    if (prefix.endsWith(path.sep)) prefix = prefix.slice(0, -1);
    if (this.fold) prefix = prefix.toLowerCase();
    let matches = this.byPrefix.get(prefix);
    if (!matches) this.byPrefix.set(prefix, (matches = []));
    matches.push(index);
  }

  candidates(fullPath) {
    // Failed realpath reads are intentionally retried by ProjectDirectory.
    // Only index an alias once that same instance has retained the answer.
    for (const index of this.unresolved) {
      const directory = this.directories[index];
      if (!directory.realPath) continue;
      this.unresolved.delete(index);
      this.add(directory.path, index);
      if (directory.realPath !== directory.path) this.add(directory.realPath, index);
    }
    if (!this.byPrefix.size) return this.directories;

    const matches = new Set(this.providers);
    for (const index of this.unresolved) matches.add(index);
    if (process.platform === "win32") fullPath = fullPath.replaceAll("/", "\\");
    if (this.fold) fullPath = fullPath.toLowerCase();
    // Keep repeated separators and dot components. Normalizing the input
    // would discard aliases accepted by the directory's raw prefix checks.
    for (let end = fullPath.length; end >= 0; end = fullPath.lastIndexOf(path.sep, end - 1)) {
      const roots = this.byPrefix.get(fullPath.slice(0, end));
      if (roots) for (const index of roots) matches.add(index);
      if (end === 0) break;
    }
    return [...matches].sort((a, b) => a - b).map((index) => this.directories[index]);
  }
};
