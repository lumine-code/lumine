const fs = require("fs");
const path = require("path");
const {
  normalizePath,
  pathAliases,
  gitMetadataName,
  isGitMarkerPath,
  pathAliasesAsync,
  filesystemIdentitiesEqual,
  filesystemIdentity,
  repositoryMarkerExists,
  pathContains,
  pathContainsNormalized,
  pathDepth,
  relativeToAny,
} = require("./routing-paths");
const REPOSITORY_MOVE_CORRELATION_MS = 30_000;
const MAX_REPOSITORY_MOVE_TOMBSTONES = 128;
const MAX_REPOSITORY_MOVE_CREATED_PATHS = 4096;
const MAX_REPOSITORY_MOVE_DELETED_PATHS = 4096;

// Correlate creation and removal notifications across watcher batches.
// A generation change invalidates both sides of a candidate move.
module.exports = class RepositoryMoveLedger {
  constructor(registry) {
    this.registry = registry;
    this.tombstones = [];
    this.createdPaths = new Map();
    this.deletedPaths = new Map();
    this.directoryMappings = new Map();
    this.sequence = 0;
    this.scheduled = false;
  }

  prune(generation, now = Date.now()) {
    const keep = (record) =>
      record.generation === generation && now - record.recordedAt <= REPOSITORY_MOVE_CORRELATION_MS;
    this.tombstones = this.tombstones.filter(keep);
    for (const [key, record] of this.createdPaths) {
      if (!keep(record)) this.createdPaths.delete(key);
    }
    for (const [key, record] of this.deletedPaths) {
      if (!keep(record)) this.deletedPaths.delete(key);
    }
    for (const [key, record] of this.directoryMappings) {
      if (!keep(record)) this.directoryMappings.delete(key);
    }
  }

  async rememberCreatedPaths(events, generation) {
    const recordedAt = Date.now();
    this.prune(generation, recordedAt);
    const candidates = [];
    for (const event of events) {
      if (!event?.path || !["created", "renamed"].includes(event.action)) continue;
      let candidatePath = event.path;
      if (isGitMarkerPath(candidatePath)) candidatePath = path.dirname(candidatePath);
      if (event.kind && event.kind !== "directory" && !isGitMarkerPath(event.path)) {
        continue;
      }
      candidates.push(candidatePath);
    }
    candidates.sort((left, right) => pathDepth(left) - pathDepth(right));
    const newCandidates = new Map();
    for (const candidatePath of candidates) {
      const key = normalizePath(candidatePath);
      if (this.createdPaths.has(key)) {
        this.createdPaths.delete(key);
        this.createdPaths.set(key, {
          key,
          path: candidatePath,
          generation,
          recordedAt,
          revision: ++this.sequence,
        });
        continue;
      }
      newCandidates.set(key, { key, path: candidatePath });
    }
    const selectedCandidates = [...newCandidates.values()].slice(
      0,
      MAX_REPOSITORY_MOVE_CREATED_PATHS,
    );
    while (this.createdPaths.size + selectedCandidates.length > MAX_REPOSITORY_MOVE_CREATED_PATHS) {
      this.createdPaths.delete(this.createdPaths.keys().next().value);
    }
    for (const { key, path: candidatePath } of selectedCandidates) {
      this.createdPaths.set(key, {
        key,
        path: candidatePath,
        generation,
        recordedAt,
        revision: ++this.sequence,
      });
    }
  }

  rememberDeletedPaths(events, generation) {
    const recordedAt = Date.now();
    this.prune(generation, recordedAt);
    const deletedPaths = [];
    const knownRepositoryPaths = [
      ...Array.from(this.registry.entriesById.values()).flatMap((entry) => [
        ...entry.routingDirectories,
        ...entry.gitDirectoryAliases,
      ]),
      ...this.tombstones.flatMap((tombstone) => [
        ...tombstone.workingDirectoryAliases.map(normalizePath),
        ...tombstone.gitDirectoryAliases.map(normalizePath),
      ]),
    ];
    const recordsRepositoryMove = (eventPath, kind) => {
      if (!eventPath) return false;
      if (isGitMarkerPath(eventPath)) return true;
      if (kind === "file") return false;
      const normalized = normalizePath(eventPath);
      return (
        kind === "directory" ||
        knownRepositoryPaths.some((repositoryPath) =>
          pathContainsNormalized(normalized, repositoryPath),
        )
      );
    };
    for (const event of events) {
      if (event?.action === "deleted" && recordsRepositoryMove(event.path, event.kind)) {
        deletedPaths.push(event.path);
      }
      if (recordsRepositoryMove(event?.oldPath, event?.kind)) deletedPaths.push(event.oldPath);
    }
    deletedPaths.sort((left, right) => pathDepth(left) - pathDepth(right));
    const newDeletedPaths = new Map();
    for (const deletedPath of deletedPaths) {
      const key = normalizePath(deletedPath);
      if (this.deletedPaths.has(key)) {
        this.deletedPaths.delete(key);
        this.directoryMappings.delete(key);
      }
      newDeletedPaths.set(key, {
        key,
        path: deletedPath,
        revision: ++this.sequence,
      });
    }
    const selectedDeletedPaths = [...newDeletedPaths.values()].slice(
      0,
      MAX_REPOSITORY_MOVE_DELETED_PATHS,
    );
    while (
      this.deletedPaths.size + selectedDeletedPaths.length >
      MAX_REPOSITORY_MOVE_DELETED_PATHS
    ) {
      const key = this.deletedPaths.keys().next().value;
      this.deletedPaths.delete(key);
      this.directoryMappings.delete(key);
    }
    for (const { key, path: deletedPath, revision } of selectedDeletedPaths) {
      this.deletedPaths.set(key, {
        key,
        path: deletedPath,
        generation,
        recordedAt,
        revision,
      });
    }
  }

  invalidateAttempts(events) {
    const relationshipNames = new Set([".git", "commondir", "config", "config.worktree", "gitdir"]);
    for (const tombstone of this.tombstones) {
      const gitDirectories = [tombstone.gitDirectory, ...tombstone.gitDirectoryAliases].filter(
        Boolean,
      );
      const relevant = events.some((event) =>
        [event?.path, event?.oldPath].filter(Boolean).some((eventPath) => {
          if (!isGitMarkerPath(eventPath) && !relationshipNames.has(gitMetadataName(eventPath))) {
            return false;
          }
          if (gitDirectories.some((gitDirectory) => pathContains(gitDirectory, eventPath))) {
            return true;
          }
          const parent = path.dirname(eventPath);
          return [...this.createdPaths.values()].some(
            (created) =>
              normalizePath(parent) === created.key ||
              (isGitMarkerPath(parent) && normalizePath(path.dirname(parent)) === created.key),
          );
        }),
      );
      if (relevant) tombstone.reconciledThroughSequence = null;
    }
  }

  async eventAliases(events) {
    const expanded = [...events];
    for (const event of events) {
      const lifecyclePath =
        event.action === "deleted" && (event.kind === "directory" || isGitMarkerPath(event.path));
      if (!lifecyclePath && !event.oldPath) continue;
      if (event.path) {
        for (const alias of await pathAliasesAsync(event.path)) {
          if (normalizePath(event.path) !== alias) expanded.push({ ...event, path: alias });
        }
      }
      if (event.oldPath) {
        for (const alias of await pathAliasesAsync(event.oldPath)) {
          if (normalizePath(event.oldPath) !== alias) expanded.push({ ...event, oldPath: alias });
        }
      }
    }
    return expanded;
  }

  tombstoneFor(entry, generation) {
    const repository = entry.repository;
    const workingDirectoryAliases = repository.getWorkingDirectoryAliases?.() || [];
    return {
      gitDirectory: repository.getPath?.() || null,
      gitDirectoryAliases: repository.getGitDirectoryAliases?.() || [],
      gitDirectoryIdentity: repository.getGitDirectoryIdentity?.() || null,
      workingDirectory: repository.getWorkingDirectory?.() || null,
      workingDirectoryIdentity: repository.getWorkingDirectoryIdentity?.() || null,
      workingDirectoryAliases,
      reconciledThroughSequence: null,
      generation,
      recordedAt: Date.now(),
    };
  }

  relocationsFor(tombstone) {
    const relocations = new Map();
    for (const deleted of this.deletedPaths.values()) {
      for (const workingDirectory of tombstone.workingDirectoryAliases) {
        const relativePath = relativeToAny([deleted.key], normalizePath(workingDirectory));
        if (relativePath != null) {
          relocations.set(`${deleted.key}\0${relativePath}`, {
            deletedPath: deleted.key,
            relativePath,
          });
        }
      }
    }
    return Array.from(relocations.values());
  }

  rememberRemoval(entry) {
    const tombstone = this.tombstoneFor(entry, this.registry.fileChangeGeneration);
    const samePath = (candidate) =>
      candidate.generation === tombstone.generation &&
      candidate.workingDirectory === tombstone.workingDirectory &&
      candidate.gitDirectory === tombstone.gitDirectory;
    this.tombstones = this.tombstones.filter((candidate) => !samePath(candidate));
    this.tombstones.push(tombstone);
    if (this.tombstones.length > MAX_REPOSITORY_MOVE_TOMBSTONES) {
      this.tombstones.splice(0, this.tombstones.length - MAX_REPOSITORY_MOVE_TOMBSTONES);
    }
    return tombstone;
  }

  matchesTombstone(repository, tombstone) {
    const currentPath = repository.getPath?.();
    if (!currentPath) return false;
    const currentIdentity = repository.getGitDirectoryIdentity?.() || null;
    const samePath = [tombstone.gitDirectory, ...tombstone.gitDirectoryAliases]
      .filter(Boolean)
      .some((candidate) => normalizePath(candidate) === normalizePath(currentPath));
    if (samePath) {
      return (
        !tombstone.gitDirectoryIdentity ||
        !currentIdentity ||
        filesystemIdentitiesEqual(currentIdentity, tombstone.gitDirectoryIdentity)
      );
    }
    return filesystemIdentitiesEqual(currentIdentity, tombstone.gitDirectoryIdentity);
  }

  async reconcile(generation) {
    this.prune(generation);
    if (this.tombstones.length === 0 || this.createdPaths.size === 0) {
      return;
    }
    const reconciliationSequence = this.sequence;
    const pendingTombstones = this.tombstones.filter(
      (tombstone) => tombstone.reconciledThroughSequence !== reconciliationSequence,
    );
    if (pendingTombstones.length === 0) return;

    const availableCreated = new Map();
    for (const created of this.createdPaths.values()) {
      if (await this.registry.isFileMoveDestinationAsync(created.path)) continue;
      if (this.registry.destroyed || generation !== this.registry.fileChangeGeneration) return;
      try {
        const stats = await fs.promises.stat(created.path, { bigint: true });
        if (!stats.isDirectory()) {
          this.createdPaths.delete(created.key);
          continue;
        }
        availableCreated.set(created.key, { ...created, identity: filesystemIdentity(stats) });
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        this.createdPaths.delete(created.key);
      }
    }

    let candidateChecks = 0;
    for (const tombstone of pendingTombstones) {
      if (this.registry.destroyed || generation !== this.registry.fileChangeGeneration) return;
      const createdRecords = [...availableCreated.values()].sort(
        (left, right) =>
          Math.abs(left.recordedAt - tombstone.recordedAt) -
          Math.abs(right.recordedAt - tombstone.recordedAt),
      );
      const candidates = new Map();
      const relocations = this.relocationsFor(tombstone);
      const addCandidate = (created, relocation = null) => {
        const candidatePath = relocation
          ? path.join(created.path, relocation.relativePath)
          : created.path;
        const key = normalizePath(candidatePath);
        let candidate = candidates.get(key);
        if (!candidate) {
          candidate = { key, path: candidatePath, created, relocations: [] };
          candidates.set(key, candidate);
        }
        if (relocation) candidate.relocations.push(relocation);
      };

      if (relocations.length === 0) {
        for (const created of createdRecords) addCandidate(created);
      } else {
        for (const relocation of relocations) {
          const mapping = this.directoryMappings.get(relocation.deletedPath);
          const mappedCreated = mapping ? availableCreated.get(mapping.createdKey) : null;
          if (mapping && !mappedCreated) {
            this.directoryMappings.delete(relocation.deletedPath);
          }
          for (const created of mappedCreated ? [mappedCreated] : createdRecords) {
            addCandidate(created, relocation);
          }
        }
      }

      const expectedDirectoryIdentity =
        tombstone.workingDirectory === null
          ? tombstone.gitDirectoryIdentity
          : tombstone.workingDirectoryIdentity;
      let matched = false;
      for (const candidate of candidates.values()) {
        if (this.registry.destroyed || generation !== this.registry.fileChangeGeneration) return;
        if (++candidateChecks % 64 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          if (this.registry.destroyed || generation !== this.registry.fileChangeGeneration) return;
        }
        const rootPath = this.registry.rootPaths.find(
          (root) => pathContains(root, candidate.path) || pathContains(candidate.path, root),
        );
        if (!rootPath) continue;

        let candidateIdentity =
          candidate.key === candidate.created.key ? candidate.created.identity : null;
        if (candidate.key !== candidate.created.key) {
          try {
            const stats = await fs.promises.stat(candidate.path, { bigint: true });
            if (!stats.isDirectory()) continue;
            candidateIdentity = filesystemIdentity(stats);
          } catch (error) {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
            throw error;
          }
        }
        if (
          expectedDirectoryIdentity &&
          candidateIdentity &&
          !filesystemIdentitiesEqual(expectedDirectoryIdentity, candidateIdentity)
        ) {
          continue;
        }

        const candidateAliases = await pathAliasesAsync(candidate.path);
        const markerPresent = await repositoryMarkerExists(candidate.path);
        const discoveryPath = markerPresent ? candidate.path : tombstone.gitDirectory;
        if (!discoveryPath) continue;
        if (!markerPresent) {
          try {
            if (!(await fs.promises.stat(discoveryPath)).isDirectory()) continue;
          } catch (error) {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
            throw error;
          }
        }

        const { repository, revision } = await this.registry.discoverForPathWithRevision(
          discoveryPath,
          {
            refresh: true,
          },
        );
        if (
          this.registry.destroyed ||
          generation !== this.registry.fileChangeGeneration ||
          this.registry.discoveredRepositoryChanged(repository, discoveryPath, revision)
        ) {
          this.registry.abandonDiscoveredRepository(repository, discoveryPath);
          return;
        }
        if (!repository || !this.matchesTombstone(repository, tombstone)) {
          this.registry.abandonDiscoveredRepository(repository, discoveryPath);
          continue;
        }
        const identityPath = repository.getWorkingDirectory?.() ?? repository.getPath?.();
        const identityAliases = identityPath ? pathAliases(identityPath) : [];
        if (!identityAliases.some((alias) => candidateAliases.includes(alias))) {
          this.registry.abandonDiscoveredRepository(repository, discoveryPath);
          continue;
        }

        this.registry.commitDiscoveredRepository(repository, discoveryPath);
        repository.addWorkingDirectoryAlias?.(candidate.path);
        const entry = this.registry.register(repository);
        if (!entry) continue;
        entry.rootOwned = true;
        const recordedAt = Date.now();
        for (const relocation of candidate.relocations) {
          this.directoryMappings.set(relocation.deletedPath, {
            createdKey: candidate.created.key,
            generation,
            recordedAt,
          });
        }
        this.tombstones = this.tombstones.filter((current) => current !== tombstone);
        matched = true;
        break;
      }

      if (!matched) tombstone.reconciledThroughSequence = reconciliationSequence;
    }
    if (this.tombstones.length === 0) {
      this.createdPaths.clear();
      this.deletedPaths.clear();
      this.directoryMappings.clear();
    }
  }

  scheduleReconciliation() {
    if (this.registry.destroyed || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      const generation = this.registry.fileChangeGeneration;
      const work = this.registry.fileChangeValidationTail.then(async () => {
        this.scheduled = false;
        if (this.registry.destroyed || generation !== this.registry.fileChangeGeneration) return;
        await this.reconcile(generation);
      });
      const settled = work.catch((error) => {
        this.scheduled = false;
        console.error("Unable to reconcile a moved repository", error);
      });
      this.registry.fileChangeValidationTail = settled;
    });
  }
};
