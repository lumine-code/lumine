const fs = require("fs");
const path = require("path");
const {
  REPOSITORY_READINESS_NAMES,
  normalizePath,
  isGitMarkerName,
  gitMetadataName,
  isGitMarkerPath,
  pathAliasesAsync,
  repositoryMarkerExists,
  pathDepth,
  relativeToAny,
} = require("./routing-paths");
const REPOSITORY_SCAN_CONCURRENCY = 4;

async function scanProjectRoots(registry, { generation = registry.scanGeneration, depth } = {}) {
  const scanDepth = depth ?? registry.config?.get("git.scanDepth") ?? 1;

  const discovered = [];
  const skippedCandidates = [];
  let complete = true;
  for (const rootPath of registry.rootPaths) {
    if (registry.destroyed || generation !== registry.scanGeneration) return discovered;
    const result = await registry.scanRoot(rootPath, scanDepth, generation);
    discovered.push(...result.repositories);
    skippedCandidates.push(...(result.skippedCandidates || []));
    complete &&= result.complete;
  }
  if (registry.destroyed || generation !== registry.scanGeneration) return discovered;

  // Root ownership follows what this complete scan actually found. This
  // removes vanished repositories without assuming that a custom VCS uses a
  // Git-shaped directory or offers a synchronous presence check.
  if (complete) {
    const discoveredSet = new Set(discovered);
    for (const entry of Array.from(registry.entriesById.values())) {
      if (registry.destroyed || generation !== registry.scanGeneration) return discovered;
      const wasRootOwned = entry.rootOwned || entry.pendingRootReconciliation;
      entry.pendingRootReconciliation = false;
      if (!wasRootOwned || discoveredSet.has(entry.repository)) continue;
      entry.rootOwned = false;
      if (!registry.hasOwners(entry)) registry.removeEntry(entry, { destroy: true });
    }

    // Removing vanished entries can free slots that an earlier candidate
    // could not use. Revisit each skipped directory at most once, without
    // crawling its descendants again or letting another generation in.
    for (const candidate of skippedCandidates) {
      if (registry.destroyed || generation !== registry.scanGeneration) break;
      if (registry.automaticRepositoryLimitReached()) break;
      const result = await registry.scanRoot(candidate.rootPath, candidate.depth, generation, {
        directoryPath: candidate.directoryPath,
        depth: candidate.depth,
      });
      for (const repository of result.repositories) {
        if (!discovered.includes(repository)) discovered.push(repository);
      }
    }
  }
  return discovered;
}

async function scanRoot(
  registry,
  isProjectRoot,
  rootPath,
  maxDepth,
  generation,
  start = { directoryPath: rootPath, depth: 0 },
) {
  const discovered = [];
  const skippedCandidates = [];
  let complete = true;
  const excluded = registry.getExcludedDirectoryNames();
  const queue = [start];

  const isCurrent = () =>
    !registry.destroyed && generation === registry.scanGeneration && isProjectRoot(rootPath);

  while (queue.length > 0) {
    if (!isCurrent()) {
      return { repositories: discovered, complete: false };
    }

    // Filesystem discovery can overlap, but ownership and lifecycle events
    // are accepted in breadth-first order. Keep a small batch so a fleet of
    // sibling repositories neither scans serially nor floods the filesystem.
    const batch = queue.splice(0, REPOSITORY_SCAN_CONCURRENCY);
    const project = registry.project;
    const results = await Promise.allSettled(
      batch.map(async (current) => {
        if (await registry.isFileMoveDestinationAsync(current.directoryPath)) return null;
        let children;
        try {
          children = await fs.promises.readdir(current.directoryPath, { withFileTypes: true });
        } catch {
          return null;
        }
        if (!isCurrent()) return null;
        const candidate =
          current.depth === 0 || children.some((child) => isGitMarkerName(child.name));
        const discovery = candidate
          ? await registry.discoverForPathWithRevision(current.directoryPath, {
              refresh: true,
              joinPending: true,
            })
          : { repository: null, revision: registry.repositoryDiscoveryRevision };
        return { children, candidate, ...discovery };
      }),
    );
    const accepted = new Set();
    try {
      for (let index = 0; index < batch.length; index++) {
        if (!isCurrent()) return { repositories: discovered, complete: false };
        const current = batch[index];
        const result = results[index];
        if (result.status === "rejected") throw result.reason;
        if (!result.value) {
          complete = false;
          continue;
        }
        const { children, candidate, repository, revision } = result.value;
        if (candidate && (await registry.isFileMoveDestinationAsync(current.directoryPath))) {
          complete = false;
          continue;
        }
        if (!isCurrent()) return { repositories: discovered, complete: false };
        if (
          candidate &&
          registry.discoveredRepositoryChanged(repository, current.directoryPath, revision)
        ) {
          complete = false;
          continue;
        }
        const knownRepository =
          repository &&
          registry.entriesById.has(
            registry.repositoryId(repository, repository.getWorkingDirectory()),
          );
        // The cap limits new registrations, not revisiting existing entries.
        // Continue traversing after a skipped candidate so a complete rescan
        // can still release repositories that have disappeared at the cap.
        const limitReached =
          candidate &&
          repository &&
          current.depth > 0 &&
          !knownRepository &&
          registry.automaticRepositoryLimitReached();
        if (limitReached) skippedCandidates.push({ rootPath, ...current });
        if (candidate && !limitReached) {
          registry.commitDiscoveredRepository(repository, current.directoryPath);
          accepted.add(index);
          const entry = registry.register(repository);
          if (!isCurrent()) {
            registry.prune(entry);
            return { repositories: discovered, complete: false };
          }
          if (entry) {
            entry.missing = false;
            entry.pendingRootReconciliation = false;
            entry.rootOwned = true;
            if (!discovered.includes(entry.repository)) discovered.push(entry.repository);
          }
        }

        if (current.depth >= maxDepth) continue;
        for (const child of children) {
          if (!child.isDirectory() || child.isSymbolicLink() || excluded.has(child.name)) continue;
          queue.push({
            directoryPath: path.join(current.directoryPath, child.name),
            depth: current.depth + 1,
          });
        }

        // Yield between directories so large scans do not monopolize startup.
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      // Stale roots, provider failures and the count cap must release every
      // speculative discovery, including ones later in the same batch.
      for (let index = 0; index < results.length; index++) {
        const result = results[index];
        if (result.status === "fulfilled" && !accepted.has(index)) {
          registry.abandonDiscoveredRepository(
            result.value?.repository,
            batch[index].directoryPath,
            project,
          );
        }
      }
    }
  }

  return { repositories: discovered, complete, skippedCandidates };
}

async function discoverRepositoriesForFileChanges(registry, isProjectRoot, events) {
  const watchDiscovery = registry.config?.get("git.watchDiscovery") === true;
  if (!watchDiscovery) return;

  const generation = registry.scanGeneration;
  const watchDepth = registry.config?.get("git.watchDepth") ?? 1;
  const seen = new Set();
  const metadataDirectories = new Map();
  const isKnownGitMetadata = (filePath) => {
    const directoryPath = path.dirname(filePath);
    let known = metadataDirectories.get(directoryPath);
    if (known !== true) {
      known = registry.matchGitDirectories(directoryPath).length > 0;
      // A readiness event can register this repository later in the batch.
      // Positive metadata ownership stays useful; a negative must be retried.
      if (known) metadataDirectories.set(directoryPath, true);
    }
    return known;
  };
  let rootAliasesPromise = null;
  for (const event of events) {
    if (
      (await registry.isFileMoveDestinationAsync(event.path)) ||
      (await registry.isFileMoveDestinationAsync(event.oldPath))
    )
      continue;
    const markerCandidates = [event.path, event.oldPath].flatMap((candidatePath) => {
      if (!candidatePath) return [];
      if (isGitMarkerPath(candidatePath)) return [candidatePath];
      const parent = path.dirname(candidatePath);
      const name = gitMetadataName(candidatePath);
      // git init and recursive copies can deliver the marker before its
      // required contents. Retry when HEAD, objects or refs finishes arriving,
      // while ordinary object/ref writes remain snapshot-only notifications.
      return REPOSITORY_READINESS_NAMES.has(name) &&
        isGitMarkerPath(parent) &&
        !registry.gitDirectoryOwners.has(normalizePath(parent))
        ? [parent]
        : [];
    });
    const candidates = markerCandidates.map((candidatePath) => ({
      candidatePath,
      workingDirectory: path.dirname(candidatePath),
      directoryEvent: false,
    }));
    for (const candidatePath of [event.path, event.oldPath].filter(Boolean)) {
      const parent = path.dirname(candidatePath);
      if (
        !REPOSITORY_READINESS_NAMES.has(gitMetadataName(candidatePath)) ||
        isGitMarkerPath(parent) ||
        registry.gitDirectoryOwners.has(normalizePath(parent)) ||
        registry.routingDirectoryOwners.has(normalizePath(parent)) ||
        !["created", "renamed"].includes(event.action) ||
        seen.has(`directory\0${normalizePath(parent)}\0${normalizePath(parent)}`)
      )
        continue;
      // Bare repositories have no .git marker to announce readiness. Their
      // first metadata entries may follow the root-directory notification.
      if (await repositoryMarkerExists(parent)) {
        candidates.push({
          candidatePath: parent,
          workingDirectory: parent,
          discoveryPath: parent,
          directoryEvent: true,
        });
      }
    }
    if (
      event.path &&
      !isGitMarkerPath(event.path) &&
      !isKnownGitMetadata(event.path) &&
      ["created", "renamed"].includes(event.action)
    ) {
      let stats = null;
      try {
        stats = await fs.promises.stat(event.path);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
      if (stats?.isDirectory()) {
        const repositoryMarkerPresent = await repositoryMarkerExists(event.path);
        if (repositoryMarkerPresent) {
          candidates.push({
            candidatePath: event.path,
            workingDirectory: event.path,
            discoveryPath: event.path,
            directoryEvent: true,
          });
        }
      }
    }

    for (const {
      candidatePath,
      workingDirectory,
      discoveryPath = workingDirectory,
      directoryEvent,
    } of candidates) {
      const candidateKey = `${directoryEvent ? "directory" : "marker"}\0${normalizePath(
        candidatePath,
      )}\0${normalizePath(discoveryPath)}`;
      if (seen.has(candidateKey)) continue;
      seen.add(candidateKey);

      const workingDirectoryAliases = await pathAliasesAsync(workingDirectory);
      rootAliasesPromise ||= Promise.all(
        registry.rootPaths.map(async (rootPath) => ({
          rootPath,
          aliases: await pathAliasesAsync(rootPath),
        })),
      );
      const rootAliases = await rootAliasesPromise;
      if (registry.destroyed || generation !== registry.scanGeneration) return;
      // Measure the depth between aliases, never with a bare `path.relative`:
      // a root known by its long name against a watcher path carrying an 8.3
      // alias produces a `../..` chain out of the drive and back, which is
      // deeper than any watchDepth and silently drops the event.
      const rootPath = rootAliases.find(({ aliases }) =>
        aliases.some((rootAlias) =>
          workingDirectoryAliases.some((workingAlias) => {
            const relativePath = relativeToAny([rootAlias], workingAlias);
            return relativePath != null && pathDepth(relativePath) <= watchDepth;
          }),
        ),
      )?.rootPath;
      if (!rootPath) continue;

      let present = false;
      try {
        await fs.promises.stat(candidatePath);
        present = true;
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
      if (registry.destroyed || generation !== registry.scanGeneration) return;

      if (present) {
        if (registry.automaticRepositoryLimitReached()) continue;
        const { repository, revision } = await registry.discoverForPathWithRevision(discoveryPath, {
          refresh: true,
        });
        if (await registry.isFileMoveDestinationAsync(discoveryPath)) {
          registry.abandonDiscoveredRepository(repository, discoveryPath);
          continue;
        }
        if (
          registry.destroyed ||
          generation !== registry.scanGeneration ||
          registry.discoveredRepositoryChanged(repository, discoveryPath, revision)
        ) {
          registry.abandonDiscoveredRepository(repository, discoveryPath);
          return;
        }
        if (directoryEvent && repository) {
          const identityPath =
            repository.getWorkingDirectory?.() == null
              ? repository.getPath?.()
              : repository.getWorkingDirectory();
          const identityAliases = identityPath ? await pathAliasesAsync(identityPath) : [];
          if (!identityAliases.some((alias) => workingDirectoryAliases.includes(alias))) {
            registry.abandonDiscoveredRepository(repository, discoveryPath);
            continue;
          }
        }
        if (
          registry.destroyed ||
          generation !== registry.scanGeneration ||
          registry.discoveredRepositoryChanged(repository, discoveryPath, revision)
        ) {
          registry.abandonDiscoveredRepository(repository, discoveryPath);
          return;
        }
        registry.commitDiscoveredRepository(repository, discoveryPath);
        const entry = registry.register(repository);
        if (
          registry.destroyed ||
          generation !== registry.scanGeneration ||
          !isProjectRoot(rootPath)
        ) {
          registry.prune(entry);
          return;
        }
        if (entry) {
          const wasMissing = entry.missing;
          entry.missing = false;
          entry.rootOwned = true;
          if (wasMissing) {
            registry.emitChange({
              added: [],
              removed: [],
              updated: [entry.repository],
              rootsAdded: [],
              rootsRemoved: [],
              routingChangedPrefixes: [...entry.routingDirectories],
            });
          }
        }
      } else if (!directoryEvent) {
        // Match the way routing does. A watcher reports whichever spelling the
        // OS handed it, and a registered repository knows its own — on Windows
        // an 8.3 alias against a long name, anywhere a symlinked root against
        // its target. Comparing the two lexically found nothing, so a deleted
        // `.git` left its repository registered and no consumer was told.
        const removedAliases = workingDirectoryAliases;
        const entry = Array.from(registry.entriesById.values()).find((candidate) =>
          candidate.routingDirectories.some((directory) => removedAliases.includes(directory)),
        );
        if (entry) {
          entry.missing = true;
          entry.rootOwned = false;
          if (registry.hasOwners(entry)) {
            registry.emitChange({
              added: [],
              removed: [],
              updated: [entry.repository],
              rootsAdded: [],
              rootsRemoved: [],
              routingChangedPrefixes: [...entry.routingDirectories],
            });
          } else {
            registry.prune(entry);
          }
        }
      }
    }
  }
}

module.exports = { scanProjectRoots, scanRoot, discoverRepositoriesForFileChanges };
