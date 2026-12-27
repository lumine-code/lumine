"use strict";

const path = require("node:path");

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function* ancestors(filePath) {
  let key = pathKey(filePath);
  while (true) {
    yield key;
    const parent = path.dirname(key);
    if (parent === key) return;
    key = parent;
  }
}

/**
 * @public
 * @status extended
 *
 * An ordered snapshot of local project paths for matching many files against
 * the same roots. Comparisons are lexical and never read the filesystem.
 * Windows paths are case insensitive. Returned roots keep their spelling.
 */
class ProjectPathIndex {
  #paths;
  #positions = new Map();
  #parents;
  #first;

  /**
   * @public
   * @status extended
   *
   * Index a snapshot of local project folders.
   *
   * @param {Array<String>} paths - Local directory paths, in project order.
   * @param {Object} [options]
   * @param {Boolean} [options.first] - Prefer project order over longest path.
   */
  constructor(paths, { first = false } = {}) {
    this.#paths = [...paths];
    this.#first = first;
    for (const [index, root] of this.#paths.entries()) {
      const key = pathKey(root);
      if (this.#precedes(index, this.#positions.get(key))) this.#positions.set(key, index);
    }
  }

  #precedes(index, other) {
    if (other == null) return true;
    if (!this.#first) {
      const difference = this.#paths[index].length - this.#paths[other].length;
      if (difference) return difference > 0;
    }
    return index < other;
  }

  /**
   * @public
   * @status extended
   *
   * Test exact root membership using the same lexical comparison as {@link #rootFor}.
   * @param {String} folder - A local directory.
   * @returns {Boolean} Whether this folder itself is registered.
   */
  has(folder) {
    return this.#positions.has(pathKey(folder));
  }

  /**
   * @public
   * @status extended
   *
   * Test whether this index can serve another project snapshot.
   *
   * @param {Array<String>} paths - A new snapshot of registered roots.
   * @returns {Boolean} Whether order and spelling still match.
   */
  matches(paths) {
    return paths.length === this.#paths.length && paths.every((root, i) => root === this.#paths[i]);
  }

  /**
   * @public
   * @status extended
   *
   * Find the owner of a local path without resolving symlinks.
   *
   * @param {String} filePath - A local file or directory, including a root itself.
   * @returns {String|undefined} The longest matching root, using project order
   *   for ties, or the first matching root when constructed with `first: true`.
   */
  rootFor(filePath) {
    let best;
    for (const key of ancestors(filePath)) {
      const index = this.#positions.get(key);
      if (index != null && this.#precedes(index, best)) best = index;
    }
    return this.#paths[best];
  }

  /**
   * @public
   * @status extended
   *
   * Test whether a folder intersects this set of projects.
   *
   * @param {String} folder - A local directory.
   * @returns {Boolean} Whether a project contains this folder or this folder contains a project.
   */
  overlaps(folder) {
    if (this.rootFor(folder) != null) return true;
    if (!this.#parents) {
      this.#parents = new Set();
      for (const root of this.#paths) {
        for (const key of ancestors(root)) this.#parents.add(key);
      }
    }
    return this.#parents.has(pathKey(folder));
  }

  /**
   * @public
   * @status extended
   *
   * Group a selection by its owning roots, yielding between batches.
   *
   * @param {Array<String>} paths - Selected file and directory paths.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancel an unfinished grouping.
   * @returns {Promise<Array<Object>>} Groups of unique target paths in selection order.
   *   Each entry has a `projectPath` and an array of `targetPaths`. Paths outside
   *   every root are omitted. No check for existence or link resolution is made.
   */
  async group(paths, { signal } = {}) {
    signal?.throwIfAborted();
    const groups = new Map();
    const seen = new Set();
    let deadline = performance.now() + 4;
    for (const target of [...paths]) {
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
        deadline = performance.now() + 4;
      }
      if (typeof target !== "string" || !target || seen.has(target)) continue;
      seen.add(target);
      const projectPath = this.rootFor(target);
      if (!projectPath) continue;
      let group = groups.get(projectPath);
      if (!group) groups.set(projectPath, (group = { projectPath, targetPaths: [] }));
      group.targetPaths.push(target);
    }
    return [...groups.values()];
  }
}

module.exports = ProjectPathIndex;
