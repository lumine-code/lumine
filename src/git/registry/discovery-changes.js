"use strict";

const path = require("node:path");
const {
  REPOSITORY_METADATA_NAMES,
  REPOSITORY_READINESS_NAMES,
  gitMetadataName,
  isGitMarkerPath,
  normalizePath,
  pathContainsNormalized,
} = require("./routing-paths");

const MAX_REPOSITORY_DISCOVERY_CHANGES = 4096;

// Record topology changes when watcher events arrive. A delayed provider
// result also has to be rejected when the relevant history was evicted.
module.exports = class DiscoveryChanges {
  #changes = new Map();
  #revision = 0;
  #discardedThrough = 0;

  get revision() {
    return this.#revision;
  }

  invalidate() {
    this.#discardedThrough = ++this.#revision;
    this.#changes.clear();
  }

  record(events, gitDirectoryOwners) {
    const changedPaths = new Set();
    for (const event of events) {
      for (const eventPath of [event.path, event.oldPath].filter(Boolean)) {
        const parent = path.dirname(eventPath);
        const name = gitMetadataName(eventPath);
        const metadata = REPOSITORY_METADATA_NAMES.has(name);
        if (isGitMarkerPath(eventPath)) changedPaths.add(normalizePath(parent));
        else if (
          metadata &&
          (!REPOSITORY_READINESS_NAMES.has(name) ||
            event.oldPath ||
            ["created", "deleted", "renamed"].includes(event.action)) &&
          (isGitMarkerPath(parent) || gitDirectoryOwners.has(normalizePath(parent)))
        ) {
          changedPaths.add(normalizePath(parent));
        } else if (
          event.oldPath ||
          (["created", "deleted", "renamed"].includes(event.action) && event.kind !== "file")
        ) {
          changedPaths.add(normalizePath(eventPath));
        }
      }
    }
    if (changedPaths.size === 0) return;
    const revision = ++this.#revision;
    for (const changedPath of changedPaths) {
      this.#changes.delete(changedPath);
      this.#changes.set(changedPath, revision);
    }
    while (this.#changes.size > MAX_REPOSITORY_DISCOVERY_CHANGES) {
      const oldest = this.#changes.keys().next().value;
      this.#discardedThrough = Math.max(this.#discardedThrough, this.#changes.get(oldest));
      this.#changes.delete(oldest);
    }
  }

  changed(repository, filePath, revision) {
    if (repository?.isDestroyed?.()) return true;
    if (revision === this.#revision) return false;
    if (revision < this.#discardedThrough) return true;
    const paths = [
      filePath,
      ...(repository?.getWorkingDirectoryAliases?.() || [repository?.getWorkingDirectory?.()]),
      ...(repository?.getGitDirectoryAliases?.() || [repository?.getPath?.()]),
    ]
      .filter(Boolean)
      .map(normalizePath);
    for (const [changedPath, changedRevision] of this.#changes) {
      if (
        changedRevision > revision &&
        paths.some((candidate) => pathContainsNormalized(changedPath, candidate))
      )
        return true;
    }
    return false;
  }
};
