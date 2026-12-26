const path = require("path");
const {
  REPOSITORY_READINESS_NAMES,
  normalizePath,
  pathAliases,
  isGitMarkerName,
  projectWorktreeUpdatePath,
  gitMetadataName,
  isWorktreeIndexName,
  hasPathOrAncestor,
  relativeToAny,
} = require("./routing-paths");
// Which snapshots one changed path can have invalidated: `"status"`, `"refs"`,
// `"both"`, or `"none"`.
//
// Anything in the working tree is a status change. Inside the Git directory
// most write traffic is noise — the loose objects a fetch unpacks, the lock
// file every write pairs with — and only HEAD and the refs move a ref.
function refreshHintForChange(gitRelativeDirectory, name) {
  if (gitRelativeDirectory == null) return "status";
  if (name.endsWith(".lock")) return "none";

  const [section] = gitRelativeDirectory.split("/");
  if (section === "objects") return "none";
  if (section === "reftable") {
    return gitRelativeDirectory === "reftable" && name === "tables.list" ? "both" : "none";
  }
  if (section === "refs" || section === "logs") return "both";
  if (
    section === "" &&
    (name === "HEAD" ||
      name === "packed-refs" ||
      name === "refs" ||
      name === "logs" ||
      name === "reftable")
  )
    return "both";
  if (section === "" && (name === "config" || name === "config.worktree")) return "both";
  // A linked worktree appearing or disappearing changes this repository's
  // worktree list and nothing else about it. Its own Git directory routes to
  // its own entry once it is registered; this covers the worktrees nobody has
  // opened, and the moment one is created or pruned.
  if (section === "worktrees") return "refs";
  return "status";
}

// Combine the hints two changes leave on one repository. Nothing outranks
// "both", and any two different hints together are "both".
function mergeRefreshHints(current, next) {
  if (current == null || current === next) return next;
  return "both";
}

function watcherCovers(registry, entry, roots) {
  const covered = (aliases) => aliases.some((alias) => roots.rootFor(alias) != null);
  return covered(entry.routingDirectories) && metadataDomainAliases(registry, entry).every(covered);
}

function metadataDomainAliases(registry, entry) {
  const privateAliases = entry.gitDirectoryAliases.filter(
    (directory) => registry.gitDirectoryOwners.get(directory) === entry,
  );
  const domains = [privateAliases];
  if (privateAliases.length === 0) return domains;
  const commonDirectory = entry.repository.getCommonDirectory?.();
  if (!commonDirectory) return domains;
  const commonAliases = pathAliases(commonDirectory);
  if (commonAliases.some((alias) => privateAliases.includes(alias))) return domains;
  // Shared metadata is a refresh domain, never a private-directory owner.
  // A registered main repository can supply its already-discovered aliases.
  const commonOwner = registry.gitDirectoryOwners.get(commonAliases[0]);
  if (commonOwner && !commonOwner.missing && !commonOwner.repository.isDestroyed?.()) {
    commonAliases.push(
      ...commonOwner.gitDirectoryAliases.filter(
        (alias) => registry.gitDirectoryOwners.get(alias) === commonOwner,
      ),
    );
  }
  // Project streams can use a main repository's discovered spelling for a
  // worktree's nested private directory. This translation is freshness-only.
  for (const privateAlias of [...privateAliases]) {
    const relative = relativeToAny(pathAliases(commonDirectory), privateAlias);
    if (relative == null) continue;
    for (const commonAlias of commonAliases) {
      privateAliases.push(relative ? path.join(commonAlias, ...relative.split("/")) : commonAlias);
    }
  }
  domains[0] = Array.from(new Set(privateAliases));
  domains.push(Array.from(new Set(commonAliases)));
  return domains;
}

function repositoryRefreshPlanForFileChanges(registry, projectWorktreeUpdates, events) {
  const pending = new Map();
  const deletedRepositories = new Set();
  const metadataRepositories = new Set();
  const deletedPaths = new Set();
  const worktreeUpdates = projectWorktreeUpdates.size ? new Map() : null;
  if (registry.destroyed || registry.entriesById.size === 0) {
    return { pending, deletedRepositories, metadataRepositories };
  }

  // Batches run to thousands of events during an install or a checkout, and
  // the paths in one arrive in runs from the same directory. Everything the
  // classification needs is a property of the directory, so each one is
  // resolved — aliases and all — exactly once per batch.
  const contextsByDirectory = new Map();
  let metadataRouting = null;
  const contextsFor = (changedPath) => {
    const directoryPath = path.dirname(changedPath);
    if (!contextsByDirectory.has(directoryPath)) {
      metadataRouting ||= metadataRoutingIndex(registry);
      contextsByDirectory.set(
        directoryPath,
        registry.changeContextsFor(changedPath, directoryPath, metadataRouting),
      );
    }
    return contextsByDirectory.get(directoryPath);
  };

  for (const event of events) {
    for (const [changedPath, deleted] of [
      [event.path, event.action === "deleted"],
      [event.oldPath, Boolean(event.oldPath)],
    ]) {
      if (!changedPath) continue;

      const name = path.basename(changedPath);
      const worktreeIndex = isWorktreeIndexName(gitMetadataName(changedPath));
      if (deleted) {
        const normalizedChangedPath = normalizePath(changedPath);
        deletedPaths.add(normalizedChangedPath);
        for (const exactOwner of [
          registry.routingDirectoryOwners.get(normalizedChangedPath),
          registry.gitDirectoryOwners.get(normalizedChangedPath),
        ]) {
          if (exactOwner) deletedRepositories.add(exactOwner.repository);
        }
      }
      for (const context of contextsFor(changedPath)) {
        // The index and its split-index backing files belong to the Git
        // directory of one checkout. Seeing its common directory does not
        // mean seeing that index. An enclosing superproject still needs to
        // learn about a submodule index under modules/<path>.
        if (
          worktreeIndex &&
          ((context.gitRelativeDirectory === "" && context.commonOnly) ||
            /^worktrees\/[^/]+$/.test(context.gitRelativeDirectory ?? ""))
        ) {
          continue;
        }
        if (deleted) deletedRepositories.add(context.repository);
        if (
          deleted &&
          context.gitRelativeDirectory === "" &&
          REPOSITORY_READINESS_NAMES.has(gitMetadataName(changedPath))
        ) {
          metadataRepositories.add(context.repository);
        }
        // A `.git` marker can be rewritten in place to point at a different
        // repository. Validate its exact descriptor on every marker event,
        // not only deletion; a background snapshot may have no subscribers
        // and therefore cannot be relied upon to notice the identity change.
        if (isGitMarkerName(name)) deletedRepositories.add(context.repository);
        if (worktreeUpdates && context.gitRelativeDirectory === null) {
          const subscriptions = projectWorktreeUpdates.get(context.repository);
          if (subscriptions) {
            const relative = projectWorktreeUpdatePath(
              context.repository.getWorkingDirectory(),
              event,
            );
            if (relative != null) {
              let paths = worktreeUpdates.get(context.repository);
              if (!paths) worktreeUpdates.set(context.repository, (paths = new Set()));
              paths.add(relative);
            }
          }
        }
        if (pending.get(context.repository) === "both") continue;

        const hint = refreshHintForChange(context.gitRelativeDirectory, name);
        if (hint === "none") continue;
        pending.set(context.repository, mergeRefreshHints(pending.get(context.repository), hint));
      }
    }
  }

  // Recursive watchers may collapse a whole removed subtree into one event
  // for its parent. Walk each registered alias toward the filesystem root and
  // test membership in the deleted-path set, making this O(repositories ×
  // path depth) rather than O(repositories × event count).
  if (deletedPaths.size > 0) {
    for (const owners of [registry.routingDirectoryOwners, registry.gitDirectoryOwners]) {
      for (const [ownedPath, entry] of owners) {
        if (hasPathOrAncestor(deletedPaths, ownedPath)) {
          deletedRepositories.add(entry.repository);
        }
      }
    }
  }

  return { pending, deletedRepositories, metadataRepositories, worktreeUpdates };
}

function changeContextsFor(registry, changedPath, directoryPath, metadataRouting = null) {
  const gitMatches = collectGitDirectoryMatches(registry, normalizePath(directoryPath), {
    includeCommon: true,
    metadataRouting,
  });
  if (gitMatches.length > 0) {
    return gitMatches.map(({ entry, relativePath, commonOnly }) => ({
      repository: entry.repository,
      gitRelativeDirectory: relativePath,
      ...(commonOnly ? { commonOnly } : {}),
    }));
  }

  const repository = registry.getForPath(changedPath);
  return repository ? [{ repository, gitRelativeDirectory: null }] : [];
}

function matchGitDirectories(registry, directoryPath) {
  const normalizedDirectory = normalizePath(directoryPath);
  return collectGitDirectoryMatches(registry, normalizedDirectory);
}

function metadataRoutingIndex(registry) {
  const index = new Map();
  // Shared domains may gain a main repository alias between batches. Build
  // one fresh index per batch rather than caching provider relationships or
  // repeating a fleet scan for every distinct changed directory.
  for (const entry of registry.entriesById.values()) {
    if (!registry.isLiveRoutingEntry(entry)) continue;
    for (const [domain, aliases] of metadataDomainAliases(registry, entry).entries()) {
      for (const alias of aliases) {
        let entries = index.get(alias);
        if (!entries) {
          entries = new Map();
          index.set(alias, entries);
        }
        // Private spelling wins if an alias belongs to both domains.
        if (!entries.has(entry)) entries.set(entry, domain !== 0);
      }
    }
  }
  return index;
}

function collectGitDirectoryMatches(
  registry,
  normalizedDirectory,
  { includeCommon = false, metadataRouting = null } = {},
) {
  const index = includeCommon ? metadataRouting || metadataRoutingIndex(registry) : null;
  const matches = [];
  const seen = new Set();
  let candidate = normalizedDirectory;
  while (true) {
    const entries = index
      ? index.get(candidate) || []
      : [[registry.gitDirectoryOwners.get(candidate), false]];
    for (const [entry, commonOnly] of entries) {
      if (seen.has(entry) || !registry.isLiveRoutingEntry(entry)) continue;
      seen.add(entry);
      const relativePath =
        candidate === normalizedDirectory
          ? ""
          : normalizedDirectory.slice(candidate.length + (candidate.endsWith(path.sep) ? 0 : 1));
      matches.push({ entry, relativePath: relativePath.split(path.sep).join("/"), commonOnly });
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return matches;
}

module.exports = {
  watcherCovers,
  repositoryRefreshPlanForFileChanges,
  changeContextsFor,
  matchGitDirectories,
};
