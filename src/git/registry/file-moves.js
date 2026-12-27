"use strict";

const path = require("node:path");
const {
  isGitMarkerPath,
  normalizePath,
  pathAliases,
  pathAliasesAsync,
  pathContainsNormalized,
  pathDepth,
  relativeToAny,
  relocatedPath,
} = require("./routing-paths");

// Explicit moves can cross volumes, changing every filesystem identity. The
// watcher ledger cannot infer the connection after such a copy.
module.exports = class RepositoryFileMoves {
  #registry;
  #overlaps;
  #pending = new Set();

  constructor(registry, overlaps) {
    this.#registry = registry;
    this.#overlaps = overlaps;
  }

  get size() {
    return this.#pending.size;
  }

  clear() {
    // Completions retain the old set, even if the same project is reattached.
    this.#pending.clear();
    this.#pending = new Set();
  }

  begin(renames) {
    const registry = this.#registry;
    const pending = this.#pending;
    const earlierChanges = registry.fileChangeValidationTail;
    const move = { destinations: renames.map(({ newPath }) => pathAliases(newPath)) };
    // Finish synchronous provider calls before reserving a destination.
    const entries = renames.some(
      ({ oldPath, isDirectory }) => isDirectory || isGitMarkerPath(oldPath),
    )
      ? registry.entriesById.values()
      : [];
    const known = Array.from(entries, ({ repository, workingDirectory }) => ({
      repository,
      workingDirectory,
      gitDirectory: repository.getPath?.() || workingDirectory,
    }));
    pending.add(move);
    let planned;
    const ready = prepare(renames, known, move, earlierChanges)
      .then((moves) => {
        planned = moves;
      })
      .catch((error) => {
        pending.delete(move);
        throw error;
      });

    let completion;
    const current = () => !registry.destroyed && pending === this.#pending;
    return {
      ready,
      complete: (confirmed = []) => {
        completion ??= (async () => {
          await ready;
          if (!current()) return;
          await registry.fileChangeValidationTail;
          if (!current()) return;
          move.reconciling = true;
          await this.#reconcile(known, planned, confirmed, current);
          // Discovery must be able to see the completed copy. Other active
          // moves continue to suppress their own destinations.
          pending.delete(move);
          if (current()) await this.#discover(planned, current);
        })().finally(() => pending.delete(move));
        return completion;
      },
    };
  }

  async #reconcile(known, planned, confirmed, current) {
    const registry = this.#registry;
    const affected = known.filter(
      (record) =>
        relocatedPath(record.workingDirectory, planned, record.workingDirectoryAliases) !==
          record.workingDirectory ||
        relocatedPath(record.gitDirectory, planned, record.gitDirectoryAliases) !==
          record.gitDirectory,
    );
    const moves = confirmed.map((rename) => resolveSourceAliases(rename, planned));
    await registry.removeUnavailableRepositories(
      new Set(affected.map(({ repository }) => repository)),
      registry.fileChangeGeneration,
    );
    for (const candidate of candidatePaths(affected, planned, moves)) {
      if (!current()) return;
      if (this.#overlaps(candidate)) await registry.resolveForPath(candidate, { refresh: true });
    }
  }

  async #discover(renames, current) {
    const registry = this.#registry;
    await registry.discoverRepositoriesForFileChanges(
      renames.map(({ newPath, isDirectory }) => ({
        action: "created",
        path: newPath,
        kind: isDirectory ? "directory" : "file",
      })),
    );
    if (!current() || registry.config?.get("git.watchDiscovery") !== true) return;
    const depth = registry.config?.get("git.watchDepth") ?? 1;
    const generation = registry.scanGeneration;
    const roots = await Promise.all(
      registry.rootPaths.map(async (rootPath) => ({
        rootPath,
        aliases: await pathAliasesAsync(rootPath),
      })),
    );
    for (const { newPath, isDirectory } of renames) {
      if (!isDirectory) continue;
      const aliases = await pathAliasesAsync(newPath);
      if (!current() || generation !== registry.scanGeneration) return;
      for (const root of roots) {
        const relative = aliases
          .map((alias) => relativeToAny(root.aliases, alias))
          .find((candidate) => candidate != null);
        if (relative == null || pathDepth(relative) > depth) continue;
        await registry.scanRoot(root.rootPath, depth, generation, {
          directoryPath: newPath,
          depth: pathDepth(relative),
        });
        break;
      }
    }
  }

  contains(filePath, { includeReconciliation = true } = {}) {
    if (!filePath || !this.size) return false;
    const candidates = pathAliases(filePath);
    for (const move of this.#pending) {
      if (!includeReconciliation && move.reconciling) continue;
      for (const destinations of move.destinations) {
        if (
          destinations.some((destination) =>
            candidates.some((candidate) => pathContainsNormalized(destination, candidate)),
          )
        )
          return true;
      }
    }
    return false;
  }

  async containsAlias(filePath) {
    if (!this.size || !filePath) return false;
    return (await pathAliasesAsync(filePath)).some((alias) => this.contains(alias));
  }

  outside(events) {
    if (!this.size) return events.slice();
    return events.flatMap((event) => {
      // Ignore late creation notices during reconciliation, while retaining
      // deletions that invalidate a discovery already in flight.
      const options = { includeReconciliation: event.action === "created" && !event.oldPath };
      const current = this.contains(event.path, options);
      const old = this.contains(event.oldPath, options);
      if (!current && !old) return [event];
      if (event.oldPath && !old)
        return [{ ...event, action: "deleted", path: event.oldPath, oldPath: undefined }];
      if (event.path && !current) return [{ ...event, action: "created", oldPath: undefined }];
      return [];
    });
  }
};

async function prepare(renames, known, move, earlierChanges) {
  const moves = await Promise.all(
    renames.map(async (rename) => ({
      ...rename,
      aliases: await pathAliasesAsync(rename.oldPath),
      destinationAliases: await pathAliasesAsync(rename.newPath),
    })),
  );
  // Pending watcher callbacks can run while repository aliases are read.
  // Suppress both spellings of a linked destination before that wait.
  move.destinations = moves.map(({ destinationAliases }) => destinationAliases);
  await Promise.all(
    known.map(async (record) => {
      [record.workingDirectoryAliases, record.gitDirectoryAliases] = await Promise.all([
        pathAliasesAsync(record.workingDirectory),
        pathAliasesAsync(record.gitDirectory),
      ]);
    }),
  );
  // Earlier lifecycle work can still own native reads below the source.
  await earlierChanges;
  return moves;
}

function resolveSourceAliases(rename, planned) {
  for (const candidate of planned) {
    const relative = relativeToAny(pathAliases(candidate.oldPath), normalizePath(rename.oldPath));
    if (relative === "" || (candidate.isDirectory && relative != null)) {
      return {
        ...rename,
        aliases: candidate.aliases.map((alias) => path.join(alias, relative || "")),
      };
    }
  }
  return { ...rename, aliases: pathAliases(rename.oldPath) };
}

function candidatePaths(affected, planned, confirmed) {
  const candidates = new Set();
  for (const record of affected) {
    const { workingDirectory, workingDirectoryAliases, gitDirectory, gitDirectoryAliases } = record;
    candidates.add(workingDirectory);
    candidates.add(relocatedPath(workingDirectory, confirmed, workingDirectoryAliases));
    candidates.add(relocatedPath(workingDirectory, planned, workingDirectoryAliases));
    const relocated = relocatedPath(gitDirectory, confirmed, gitDirectoryAliases);
    if (relocated !== gitDirectory)
      candidates.add(isGitMarkerPath(relocated) ? path.dirname(relocated) : relocated);
  }
  return candidates;
}
