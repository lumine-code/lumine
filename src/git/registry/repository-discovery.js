const path = require("path");
const { Disposable } = require("@lumine-code/event-kit");
const ProviderRegistrations = require("../../base/provider-registrations");
const GitRepositoryProvider = require("../providers/repository-provider");

const MAX_REPOSITORY_PATH_CACHE = 4096;

function repositoryPathKey(filePath) {
  const resolvedPath = path.resolve(filePath);
  return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

// Owns discovery candidates and their cache until the registry accepts or
// abandons them. Project supplies roots and buffers; it holds no discovery state.
module.exports = class RepositoryDiscovery {
  #providers;

  constructor({ registry, isAvailable = () => true, providers } = {}) {
    this.repositoryRegistry = registry;
    this.isAvailable = isAvailable;
    this.repositoryPromisesByPath = new Map();
    this.repositoryLookupState = new WeakMap();
    this.repositoryClaims = new WeakMap();
    this.repositoriesByCachedPath = new Map();
    this.repositoryPromiseKeysByRepository = new Map();
    this.repositoryCacheObservedRepositories = new WeakSet();
    this.repositoryProviderGeneration = 0;
    this.pendingRepositoryDiscoveryCount = 0;
    this.repositoryOrphanSweepScheduled = false;
    this.#providers = new ProviderRegistrations(
      providers || [
        new GitRepositoryProvider({
          isRegistered: (repository) => registry.hasRepository(repository),
        }),
      ],
    );
  }

  get repositoryProviders() {
    return this.#providers.snapshot();
  }

  addProvider(provider, delivery) {
    if (typeof provider?.repositoryForPath !== "function") {
      throw new TypeError("Repository providers must implement repositoryForPath(path)");
    }
    const unregister = this.#providers.add(provider, delivery, (lastRegistration) => {
      this.clearRepositoryPathCache({ invalidateProviders: true });
      if (lastRegistration) provider.sweepUnregisteredRepositories?.();
    });
    this.clearRepositoryPathCache({ invalidateProviders: true });
    return new Disposable(unregister);
  }

  repositoryForPathFromProviders(filePath, { refresh = false, joinPending = false } = {}) {
    if (!this.isAvailable()) return Promise.resolve(null);
    const pathKey = repositoryPathKey(filePath);
    const lookupState = (this.repositoryLookupState ||= new WeakMap());
    if (refresh) {
      const pending = this.repositoryPromisesByPath.get(pathKey);
      const state = lookupState.get(pending);
      // Background scans may share a current in-flight lookup. Explicit
      // refreshes keep their force semantics, including symlink retargeting
      // before the watcher has announced the changed repository metadata.
      if (
        joinPending &&
        state?.pending &&
        state.providerGeneration === this.repositoryProviderGeneration &&
        state.discoveryRevision === this.repositoryRegistry?.repositoryDiscoveryRevision
      ) {
        if (state.repository) this.retainRepositoryClaim(state.repository, filePath);
        else state.consumers++;
        return pending;
      }
      this.repositoryPromisesByPath.delete(pathKey);
      this.repositoriesByCachedPath.delete(pathKey);
    }
    let promise = this.repositoryPromisesByPath.get(pathKey);
    if (!promise) {
      if (this.repositoryPromisesByPath.size >= MAX_REPOSITORY_PATH_CACHE) {
        this.clearRepositoryPathCache();
      }
      const providerGeneration = this.repositoryProviderGeneration;
      const state = {
        pending: true,
        consumers: 1,
        repository: null,
        providerGeneration,
        discoveryRevision: this.repositoryRegistry?.repositoryDiscoveryRevision,
      };
      const providers = this.repositoryProviders;
      const promises = providers.map(async (provider) => {
        // A previous provider can synchronously retire this whole lookup.
        if (providerGeneration !== this.repositoryProviderGeneration) return null;
        return provider.repositoryForPath(filePath);
      });
      let discoveryAccepted = false;
      let selectedProvider = -1;
      this.pendingRepositoryDiscoveryCount++;
      Promise.allSettled(promises).then((results) => {
        queueMicrotask(() => {
          try {
            for (let index = 0; index < results.length; index++) {
              if (
                (!discoveryAccepted || index !== selectedProvider) &&
                results[index].status === "fulfilled" &&
                results[index].value
              ) {
                providers[index].abandonRepositoryForPath?.(results[index].value, filePath);
              }
            }
          } finally {
            this.pendingRepositoryDiscoveryCount--;
            this.scheduleRepositoryOrphanSweep();
          }
        });
      });
      promise = Promise.all(promises)
        .then((repositories) => {
          if (providerGeneration !== this.repositoryProviderGeneration) {
            if (this.repositoryPromisesByPath.get(pathKey) === promise) {
              this.repositoryPromisesByPath.delete(pathKey);
              this.repositoriesByCachedPath.delete(pathKey);
            }
            return null;
          }
          discoveryAccepted = true;
          selectedProvider = repositories.findIndex((repo) => repo != null);
          const repo = repositories[selectedProvider] || null;
          state.repository = repo;
          if (repo) {
            this.retainRepositoryClaim(
              repo,
              filePath,
              state.consumers,
              providers[selectedProvider],
            );
          }

          // If no repository is found, remove the entry for the directory in
          // @repositoryPromisesByPath in case some other RepositoryProvider is
          // registered in the future that could supply a Repository for the
          // directory.
          if (repo == null && this.repositoryPromisesByPath.get(pathKey) === promise) {
            this.repositoryPromisesByPath.delete(pathKey);
            this.repositoriesByCachedPath.delete(pathKey);
          }

          if (repo && this.repositoryPromisesByPath.get(pathKey) === promise) {
            this.repositoriesByCachedPath.set(pathKey, repo);
          }
          if (repo?.onDidDestroy && this.repositoryPromisesByPath.get(pathKey) === promise) {
            let keys = this.repositoryPromiseKeysByRepository.get(repo);
            if (!keys) {
              keys = new Map();
              this.repositoryPromiseKeysByRepository.set(repo, keys);
            }
            if (!this.repositoryCacheObservedRepositories.has(repo)) {
              this.repositoryCacheObservedRepositories.add(repo);
              repo.onDidDestroy(() => {
                for (const [key, cachedPromise] of this.repositoryPromiseKeysByRepository.get(
                  repo,
                ) || []) {
                  if (this.repositoryPromisesByPath.get(key) === cachedPromise) {
                    this.repositoryPromisesByPath.delete(key);
                    this.repositoriesByCachedPath.delete(key);
                  }
                }
                this.repositoryPromiseKeysByRepository.delete(repo);
              });
            }
            keys.set(pathKey, promise);
          }

          return repo;
        })
        .catch((error) => {
          if (this.repositoryPromisesByPath.get(pathKey) === promise) {
            this.repositoryPromisesByPath.delete(pathKey);
            this.repositoriesByCachedPath.delete(pathKey);
          }
          throw error;
        })
        .finally(() => {
          state.pending = false;
        });
      lookupState.set(promise, state);
      // A provider can retire and start a replacement lookup synchronously.
      // Its stale request must never overwrite that newer cache entry.
      if (providerGeneration === this.repositoryProviderGeneration)
        this.repositoryPromisesByPath.set(pathKey, promise);
    } else {
      const state = lookupState.get(promise);
      if (state?.repository) this.retainRepositoryClaim(state.repository, filePath);
      else if (state?.pending) state.consumers++;
    }
    return promise;
  }

  repositoryForPathFromProvidersCached(filePath) {
    return this.#providers.first((provider) => provider.getRepositoryForPath?.(filePath));
  }

  commitRepositoryForPath(repository, filePath) {
    this.releaseRepositoryClaim(repository, filePath, { commit: true });
  }

  abandonRepositoryForPath(repository, filePath) {
    const abandoned = this.releaseRepositoryClaim(repository, filePath);
    if (!abandoned) return;
    const pathKey = repositoryPathKey(filePath);
    if (this.repositoriesByCachedPath.get(pathKey) === repository) {
      this.repositoryPromisesByPath.delete(pathKey);
      this.repositoriesByCachedPath.delete(pathKey);
      this.repositoryPromiseKeysByRepository.get(repository)?.delete(pathKey);
    }
  }

  retainRepositoryClaim(repository, filePath, consumers = 1, provider = null) {
    let paths = this.repositoryClaims.get(repository);
    if (!paths) {
      paths = new Map();
      this.repositoryClaims.set(repository, paths);
    }
    const pathKey = repositoryPathKey(filePath);
    let claim = paths.get(pathKey);
    if (!claim) {
      claim = { consumers: 0, providers: [] };
      paths.set(pathKey, claim);
    }
    claim.consumers += consumers;
    if (provider) claim.providers.push(provider);
  }

  releaseRepositoryClaim(repository, filePath, { commit = false } = {}) {
    const paths = this.repositoryClaims.get(repository);
    const pathKey = repositoryPathKey(filePath);
    const claim = paths?.get(pathKey);
    if (!claim) return false;
    if (--claim.consumers === 0) {
      paths.delete(pathKey);
      if (paths.size === 0) this.repositoryClaims.delete(repository);
    }

    // One provider lookup can serve several scans, buffers and focus changes.
    // A stale consumer releases only its own interest; the shared candidate
    // stays alive until another consumer accepts it or the last one leaves.
    if (!commit && claim.consumers > 0) return false;
    let abandoned = false;
    const providers = claim.providers.splice(0);
    for (const provider of providers) {
      if (commit) provider.commitRepositoryForPath?.(repository, filePath);
      else {
        abandoned = provider.abandonRepositoryForPath?.(repository, filePath) === true || abandoned;
      }
    }
    return abandoned;
  }

  clearRepositoryPathCache({ invalidateProviders = false } = {}) {
    if (invalidateProviders) this.repositoryProviderGeneration++;
    this.repositoryPromisesByPath.clear();
    this.repositoriesByCachedPath.clear();
    for (const keys of this.repositoryPromiseKeysByRepository.values()) keys.clear();
    this.repositoryPromiseKeysByRepository.clear();
  }

  invalidateRepositoryPathCache(prefixes) {
    const normalizedPrefixes = (prefixes || []).filter(Boolean).map((prefix) => {
      const resolved = path.resolve(prefix);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    });
    if (normalizedPrefixes.length === 0) return;

    const invalidated = [];
    for (const cachePath of this.repositoryPromisesByPath.keys()) {
      const normalizedPath = process.platform === "win32" ? cachePath.toLowerCase() : cachePath;
      if (
        normalizedPrefixes.some(
          (prefix) =>
            normalizedPath === prefix ||
            normalizedPath.startsWith(prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`),
        )
      ) {
        const cachedRepository = this.repositoriesByCachedPath.get(cachePath);
        if (
          cachedRepository &&
          this.repositoryRegistry.getForPath(cachePath) === cachedRepository
        ) {
          continue;
        }
        this.repositoryPromisesByPath.delete(cachePath);
        this.repositoriesByCachedPath.delete(cachePath);
        invalidated.push(cachePath);
      }
    }
    if (invalidated.length === 0) return;
    for (const keys of this.repositoryPromiseKeysByRepository.values()) {
      for (const cachePath of invalidated) keys.delete(cachePath);
    }
  }

  scheduleRepositoryOrphanSweep() {
    if (this.repositoryOrphanSweepScheduled || this.pendingRepositoryDiscoveryCount > 0) return;
    this.repositoryOrphanSweepScheduled = true;
    setImmediate(() => {
      this.repositoryOrphanSweepScheduled = false;
      if (this.pendingRepositoryDiscoveryCount > 0) return;
      for (const provider of this.repositoryProviders) {
        provider.sweepUnregisteredRepositories?.();
      }
    });
  }
};
