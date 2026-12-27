const { CompositeDisposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

function trackBuffer(registry, buffer) {
  if (!buffer || registry.destroyed || registry.bufferOwners.has(buffer)) return;

  const owner = {
    entry: null,
    generation: 0,
    resolvingGeneration: null,
    refreshGeneration: null,
    subscriptions: new CompositeDisposable(),
  };
  registry.bufferOwners.set(buffer, owner);

  const applyRepository = (repository) => {
    const nextEntry = registry.entryByRepository.get(repository) || null;
    const previousEntry = owner.entry;

    if (nextEntry === previousEntry) return;

    // Acquire the new lease before releasing the old one. Moving a buffer
    // between paths in the same repository must not cause destroy/add churn.
    if (nextEntry) nextEntry.bufferOwners.add(buffer);
    owner.entry = nextEntry;
    if (previousEntry) {
      previousEntry.bufferOwners.delete(buffer);
      // Let the remaining buffer path listeners finish before releasing the
      // previous repository lease.
      queueMicrotask(() => registry.prune(previousEntry));
    }
  };
  const scheduleOwnerStatusRefresh = (generation = owner.generation) => {
    if (
      registry.destroyed ||
      registry.bufferOwners.get(buffer) !== owner ||
      generation !== owner.generation
    ) {
      return;
    }

    // A save can land while a new path is still being resolved. Defer it to
    // that resolution so only the authoritative owner is refreshed, never a
    // containing repository found by the fast lexical cache.
    if (owner.resolvingGeneration === generation) {
      owner.refreshGeneration = generation;
      return;
    }

    const repository = owner.entry?.repository;
    if (!repository || repository.isDestroyed?.()) return;
    repository.scheduleStatusSnapshotRefresh?.();
  };
  const update = ({ refreshStatus = false, discover = true } = {}) => {
    const generation = ++owner.generation;
    const bufferPath = buffer.getPath?.();
    owner.resolvingGeneration = bufferPath && discover ? generation : null;
    owner.refreshGeneration = refreshStatus && bufferPath ? generation : null;
    applyRepository(bufferPath ? registry.getForPath(bufferPath) : null);
    if (!bufferPath || !discover) {
      if (owner.refreshGeneration === generation) {
        owner.refreshGeneration = null;
        scheduleOwnerStatusRefresh(generation);
      }
      return;
    }
    const isCurrent = () =>
      !registry.destroyed &&
      registry.bufferOwners.get(buffer) === owner &&
      generation === owner.generation &&
      buffer.getPath?.() === bufferPath;
    registry.discoverForPath(bufferPath).then(
      (discovered) => {
        if (!isCurrent()) {
          registry.abandonDiscoveredRepository(discovered, bufferPath);
          return;
        }
        owner.resolvingGeneration = null;
        const refreshAfterResolution = owner.refreshGeneration === generation;
        registry.commitDiscoveredRepository(discovered, bufferPath);
        const registered = registry.register(discovered);
        if (generation !== owner.generation) {
          if (refreshAfterResolution) scheduleOwnerStatusRefresh(owner.generation);
          return;
        }
        const registeredRepository =
          registered && registry.entriesById.get(registered.id) === registered
            ? registered.repository
            : null;
        const repository = registry.getForPath(bufferPath) || registeredRepository;
        applyRepository(repository);
        if (owner.refreshGeneration === generation) {
          owner.refreshGeneration = null;
          scheduleOwnerStatusRefresh(generation);
        }
      },
      (error) => {
        if (!isCurrent()) return;
        owner.resolvingGeneration = null;
        owner.refreshGeneration = null;
        console.error(`Unable to resolve Git repository for ${bufferPath}`, error);
      },
    );
  };
  owner.update = update;

  const release = () => {
    if (registry.bufferOwners.get(buffer) !== owner) return;
    registry.bufferOwners.delete(buffer);
    owner.generation++;
    const entry = owner.entry;
    if (entry) {
      entry.bufferOwners.delete(buffer);
      // Other buffer-destroy listeners must finish before the last release.
      queueMicrotask(() => registry.prune(entry));
    }
    owner.subscriptions.dispose();
  };
  const subscribe = (method, callback) => {
    if (owner.subscriptions.disposed) return;
    const lease = buffer[method]?.(callback);
    if (!lease) return;
    if (owner.subscriptions.disposed) lease.dispose();
    else owner.subscriptions.add(lease);
  };
  try {
    subscribe("onDidSave", () => scheduleOwnerStatusRefresh());
    subscribe("onDidReload", () => scheduleOwnerStatusRefresh());
    subscribe("onDidChangePath", () => update({ refreshStatus: true }));
    subscribe("onDidDestroy", release);
    if (!owner.subscriptions.disposed) update();
  } catch (error) {
    completeCleanup([release], "Unable to register the repository buffer", [error]);
  }
}

module.exports = { trackBuffer };
