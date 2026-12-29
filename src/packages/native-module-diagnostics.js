"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldToHost } = require("node:timers/promises");

// Cached paths name bindings, never JS package entry points. Derive the
// dependency directory separately for the report and its version number.
function cachedBindings(pack) {
  const cache = pack.metadata._lumineModuleCache;
  if (!cache) return;
  const files = cache.extensions?.[".node"] ?? [];
  if (!Array.isArray(files)) throw new Error("Invalid native module path cache");
  const bindings = new Map();
  for (const file of files) {
    if (
      typeof file !== "string" ||
      !file.endsWith(".node") ||
      path.win32.isAbsolute(file) ||
      file.includes(":") ||
      file.split(/[\\/]/).includes("..")
    )
      throw new Error("Invalid cached native binding path");
    const parts = file.split(/[\\/]/);
    const index = parts.lastIndexOf("node_modules");
    const end = index < 0 ? 0 : index + (parts[index + 1]?.startsWith("@") ? 3 : 2);
    if (end >= parts.length) throw new Error("Missing cached native binding name");
    const dependency = path.join(pack.path, ...parts.slice(0, end));
    if (!bindings.has(dependency)) bindings.set(dependency, []);
    bindings.get(dependency).push(path.join(pack.path, ...parts));
  }
  return bindings;
}

function loadBinding(filename) {
  // Node's ordinary resolution also tries .js and directory entry points.
  // Never run either one on behalf of a missing or redirected binding.
  const target = fs.realpathSync(filename);
  if (path.extname(target) !== ".node" || !fs.statSync(target).isFile())
    throw new Error("Expected a native module file");
  require(target);
}

// An explicit empty binding list suppresses discovery. Distinguish it from
// no list, and invalidate older answers that inspected JS entry points.
function cachedPaths(pack) {
  const cache = pack.metadata._lumineModuleCache;
  return cache ? JSON.stringify(cache.extensions?.[".node"] ?? []) : null;
}

function readMemo(pack, signature) {
  try {
    const memo = JSON.parse(
      global.localStorage.getItem(pack.getIncompatibleNativeModulesStorageKey()),
    );
    if (
      memo?.signature === signature &&
      memo.paths === cachedPaths(pack) &&
      Array.isArray(memo.incompatibleNativeModules) &&
      memo.incompatibleNativeModules.every(
        (entry) =>
          typeof entry?.name === "string" &&
          typeof entry.path === "string" &&
          typeof entry.error === "string" &&
          (entry.version == null || typeof entry.version === "string"),
      )
    )
      return memo.incompatibleNativeModules;
  } catch {
    // An unreadable memo is a miss. The actual scan still determines compatibility.
  }
}

function writeMemo(pack, signature, incompatibleNativeModules) {
  try {
    const paths = cachedPaths(pack);
    global.localStorage.setItem(
      pack.getIncompatibleNativeModulesStorageKey(),
      JSON.stringify({ signature, paths, incompatibleNativeModules }),
    );
  } catch {
    // A disabled or full cache must not invalidate a completed inspection.
  }
}

function missing(error) {
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

async function list(directory, signal) {
  signal?.throwIfAborted();
  try {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    signal?.throwIfAborted();
    return entries;
  } catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
}

// Inspect one directory per ordinary JS dependency. Only modules with a
// build directory or nested dependencies need another directory listing.
async function discover(directory, signal) {
  const modules = [];
  const seen = new Set();
  const bindings = new Map();

  async function enqueue(nodeModules) {
    signal?.throwIfAborted();
    let physical;
    try {
      physical = await fs.promises.realpath(nodeModules);
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    // Workspace links may point back at a parent dependency tree.
    if (seen.has(physical)) return;
    seen.add(physical);
    for (const entry of await list(nodeModules, signal)) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const location = path.join(nodeModules, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of await list(location, signal)) {
          if (scoped.isDirectory() || scoped.isSymbolicLink())
            modules.push(path.join(location, scoped.name));
        }
      } else modules.push(location);
    }
  }

  async function probe(location) {
    const entries = await list(location, signal);
    const has = (name) => entries.some((entry) => entry.name.toLowerCase() === name);
    const nested = has("node_modules");
    if (!has("build")) return { location, nested };
    const release = path.join(location, "build", "Release");
    const files = (await list(release, signal))
      .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".node"))
      .map((entry) => path.join(release, entry.name));
    return { location, nested, files };
  }

  await enqueue(directory);
  for (let i = 0; i < modules.length;) {
    const batch = modules.slice(i, i + 12);
    i += batch.length;
    for (const { location, nested, files } of await Promise.all(batch.map(probe))) {
      if (files?.length) bindings.set(location, files);
      if (nested) await enqueue(path.join(location, "node_modules"));
    }
  }
  return bindings;
}

async function inspect(pack, signal) {
  const directory = path.join(pack.path, "node_modules");
  let signature = null;
  try {
    signature = (await fs.promises.stat(directory)).mtimeMs;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  signal?.throwIfAborted();
  const memo = readMemo(pack, signature);
  if (memo) return { modules: memo };
  const bindings =
    cachedBindings(pack) ?? (signature == null ? new Map() : await discover(directory, signal));
  const modules = [];
  for (const [location, files] of bindings) {
    for (const file of files) {
      // The ABI test itself needs the current Electron context. Keep it
      // separate from traversal, with at most one binding per turn.
      await yieldToHost(undefined, { signal });
      signal?.throwIfAborted();
      try {
        module.exports.loadBinding(file);
      } catch (error) {
        let version;
        try {
          const data = await fs.promises.readFile(path.join(location, "package.json"), "utf8");
          version = JSON.parse(data).version;
        } catch {
          // A missing manifest must not hide a broken native dependency.
        }
        modules.push({
          path: location,
          name: path.basename(location),
          version,
          error: error?.message ?? String(error),
        });
        break;
      }
    }
  }
  return { signature, modules };
}

module.exports = { cachedBindings, loadBinding, readMemo, writeMemo, inspect };
