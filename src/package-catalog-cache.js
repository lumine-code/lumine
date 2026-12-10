const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SCHEMA_VERSION = 2;
const MAX_PACKAGES = 2000;
const DOCUMENT_CACHE_ENTRIES = 50;
const DOCUMENT_SECTIONS = new Set(["readmes", "licenses"]);
const ENTRY_SECTIONS = new Set([...DOCUMENT_SECTIONS, "manifests", "packages"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function emptyCache() {
  return {
    schemaVersion: SCHEMA_VERSION,
    lastFetch: null,
    catalogSources: [],
    manifests: {},
    readmes: {},
    packages: {},
  };
}

function isRecord(value) {
  return (
    value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
  );
}

function assertKey(value) {
  if (typeof value !== "string" || !value || RESERVED_KEYS.has(value)) {
    throw new TypeError("Invalid package catalog cache entry key");
  }
}

function assertRecordMap(value) {
  if (!isRecord(value)) throw new TypeError("Expected a package catalog cache entry map");
  for (const [key, entry] of Object.entries(value)) {
    assertKey(key);
    if (!isRecord(entry)) throw new TypeError("Expected a package catalog cache entry");
  }
}

function assertOperationId(id) {
  if (typeof id !== "string" || !id || id.length > 128) {
    throw new TypeError("Invalid package catalog refresh id");
  }
}

function catalogView(cache) {
  if (!cache) return null;
  const { readmes: _readmes, licenses: _licenses, ...catalog } = cache;
  return catalog;
}

function catalogSources(value) {
  return Array.isArray(value)
    ? value.filter((source) => typeof source === "string" && source.trim())
    : [];
}

function catalogPackages(value) {
  return Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).flatMap(([key, pack]) =>
      isRecord(pack)
        ? [[key, { ...pack, catalogSources: catalogSources(pack.catalogSources) }]]
        : [],
    ),
  );
}

async function readFile(filePath) {
  let serialized;
  try {
    serialized = await fs.promises.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const cache = JSON.parse(serialized);
    if (isRecord(cache) && cache.schemaVersion === SCHEMA_VERSION) {
      cache.catalogSources = catalogSources(cache.catalogSources);
      cache.packages = catalogPackages(cache.packages);
      return cache;
    }
  } catch {
    // A malformed cache can be replaced by the next successful fetch.
  }
  return null;
}

module.exports = class PackageCatalogCache {
  #cache;
  #queue = Promise.resolve();
  #owners = new Map();
  #ownerEpochs = new WeakMap();
  #started = 0;
  #published = 0;
  #catalogRevision = 0;

  constructor({ cachePath, legacyCachePath, now = Date.now }) {
    this.cachePath = cachePath;
    this.legacyCachePath = legacyCachePath;
    this.now = now;
  }

  dispatch(owner, request, isLive = () => true) {
    if (!isRecord(request)) throw new TypeError("Expected a package catalog cache request");
    const epoch = this.#ownerEpochs.get(owner);
    const canUse = () => this.#ownerEpochs.get(owner) === epoch && isLive();
    const { type, id } = request;
    switch (type) {
      case "read":
        return this.#run(() => (canUse() ? this.#read(request) : null));
      case "begin":
        return canUse() && this.#begin(owner, id, request.sources, canUse);
      case "cancel": {
        const lease = this.#lease(owner, id);
        if (!lease) return false;
        lease.cancelled = true;
        return true;
      }
      case "abandon":
        return this.#release(owner, this.#lease(owner, id));
      case "commit":
        return this.#commit(owner, request);
      case "asset":
        return this.#updateAsset(request, canUse);
      case "manifest":
        return this.#updateManifest(request, canUse);
      case "package":
        return this.#updatePackage(request, canUse);
      case "installed-updates":
        return this.#mergeInstalledUpdates(request.patches, canUse);
      default:
        throw new Error(`Unsupported package catalog cache request: ${type}`);
    }
  }

  endOwner(owner) {
    this.#ownerEpochs.set(owner, (this.#ownerEpochs.get(owner) ?? 0) + 1);
    this.#owners.delete(owner);
  }

  #run(work) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #load() {
    if (this.#cache !== undefined) return this.#cache;
    let cache = await readFile(this.cachePath);
    if (cache === undefined && this.legacyCachePath) {
      // The legacy file is optional. Its read or import can fail while the
      // current cache path is writable, so try it only on first access.
      cache = await readFile(this.legacyCachePath).catch(() => null);
      if (cache) await this.#persist(cache).catch(() => {});
    }
    return (this.#cache = cache ?? null);
  }

  async #read({ catalogOnly, section, key, withRevision }) {
    const cache = await this.#load();
    if (section !== undefined) {
      if (!ENTRY_SECTIONS.has(section))
        throw new TypeError("Invalid package catalog cache section");
      assertKey(key);
      const entries = cache?.[section];
      const entry = entries && Object.hasOwn(entries, key) ? entries[key] : null;
      if (withRevision && section === "packages") return { entry, revision: this.#catalogRevision };
      return entry;
    }
    return catalogOnly ? catalogView(cache) : cache;
  }

  async #persist(cache, canPublish = () => true) {
    await fs.promises.mkdir(path.dirname(this.cachePath), { recursive: true });
    if (!canPublish()) return false;
    const temporary = `${this.cachePath}.${randomUUID()}.next`;
    let published = false;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(cache), { flag: "wx" });
      if (!canPublish()) return false;
      // Check the lease and publish in the same main-process turn. Starting an
      // asynchronous rename would leave a window for cancellation to win here.
      fs.renameSync(temporary, this.cachePath);
      published = true;
      this.#cache = cache;
      return true;
    } finally {
      if (!published) await fs.promises.unlink(temporary).catch(() => {});
    }
  }

  #begin(owner, id, sources, isLive) {
    assertOperationId(id);
    if (
      !Array.isArray(sources) ||
      sources.some((source) => typeof source !== "string" || !source)
    ) {
      throw new TypeError("Expected ordered package catalog sources");
    }
    let leases = this.#owners.get(owner);
    if (!leases) this.#owners.set(owner, (leases = new Map()));
    if (leases.has(id)) return false;
    leases.set(id, {
      id,
      sources: [...sources],
      ordinal: ++this.#started,
      cancelled: false,
      isLive,
    });
    return true;
  }

  #lease(owner, id) {
    assertOperationId(id);
    return this.#owners.get(owner)?.get(id);
  }

  #release(owner, lease) {
    if (!lease || this.#lease(owner, lease.id) !== lease) return false;
    const leases = this.#owners.get(owner);
    leases.delete(lease.id);
    if (leases.size === 0) this.#owners.delete(owner);
    return true;
  }

  #commit(owner, { id, cancelled, packages, catalogErrors = [], manifests = {}, lastFetch }) {
    const lease = this.#lease(owner, id);
    return this.#run(async () => {
      const isOwned = () => lease && this.#lease(owner, id) === lease && lease.isLive();
      const isSuperseded = () => Boolean(lease && lease.ordinal < this.#published);
      const reject = () => ({
        published: false,
        cache: catalogView(this.#cache),
        superseded: isSuperseded(),
      });
      let keepLease = false;
      try {
        if (!isOwned() || isSuperseded()) return reject();
        const current = await this.#load();
        if (!isOwned() || isSuperseded()) return reject();
        if (typeof cancelled !== "boolean")
          throw new TypeError("Expected catalog cancellation status");
        if (lease.cancelled && !cancelled) {
          keepLease = true;
          return reject();
        }
        if (cancelled && !lease.cancelled)
          throw new Error("The catalog refresh has not been cancelled");
        assertRecordMap(packages);
        assertRecordMap(manifests);
        if (Object.keys(packages).length > MAX_PACKAGES)
          throw new RangeError("Package catalog is too large");
        if (
          !Array.isArray(catalogErrors) ||
          catalogErrors.some(
            (error) =>
              !isRecord(error) ||
              typeof error.source !== "string" ||
              typeof error.message !== "string",
          )
        )
          throw new TypeError("Invalid package catalog errors");
        if (lastFetch !== undefined && !Number.isFinite(lastFetch))
          throw new TypeError("Invalid package catalog timestamp");

        const sources = new Set(lease.sources);
        let nextPackages = catalogPackages(packages);
        if (cancelled) {
          const retained = Object.entries(current?.packages ?? {}).filter(([, pack]) =>
            pack.catalogSources?.some((source) => sources.has(source)),
          );
          nextPackages = Object.fromEntries(
            Object.entries({ ...Object.fromEntries(retained), ...nextPackages }).slice(
              0,
              MAX_PACKAGES,
            ),
          );
        }
        const next = {
          ...(current ?? emptyCache()),
          catalogSources: cancelled
            ? lease.sources.filter((source) => current?.catalogSources.includes(source))
            : lease.sources,
          catalogErrors,
          packages: nextPackages,
          manifests: { ...manifests, ...current?.manifests },
          lastFetch: cancelled ? (current?.lastFetch ?? null) : (lastFetch ?? this.now()),
        };
        if (cancelled) next.cancelled = true;
        else delete next.cancelled;
        if (!(await this.#persist(next, () => isOwned() && lease.cancelled === cancelled))) {
          keepLease = isOwned() && lease.cancelled && !cancelled;
          return reject();
        }
        this.#catalogRevision++;
        if (!cancelled) this.#published = lease.ordinal;
        return { published: true, cache: catalogView(next), superseded: false };
      } finally {
        if (!keepLease) this.#release(owner, lease);
      }
    });
  }

  #mutate(canUse, update) {
    return this.#run(async () => {
      if (!canUse()) return null;
      const current = (await this.#load()) ?? emptyCache();
      if (!canUse()) return null;
      const change = update(current);
      if (!change) return null;
      if (change.inMemory) {
        this.#cache = change.cache;
      } else if (!(await this.#persist(change.cache, canUse))) {
        return null;
      }
      if (change.packagesChanged) this.#catalogRevision++;
      return change.value;
    });
  }

  #updateAsset({ section, key, entry, touch }, canUse) {
    if (!DOCUMENT_SECTIONS.has(section))
      throw new TypeError("Invalid package catalog document section");
    assertKey(key);
    if (!touch && (!isRecord(entry) || typeof entry.body !== "string")) {
      throw new TypeError("Invalid package catalog document entry");
    }
    return this.#mutate(canUse, (current) => {
      const entries = { ...current[section] };
      const value = touch ? Object.hasOwn(entries, key) && entries[key] : entry;
      if (!value) return null;
      const updated = { ...value, accessedAt: this.now() };
      entries[key] = updated;
      const keys = Object.keys(entries).sort(
        (a, b) => entries[b]?.accessedAt - entries[a]?.accessedAt,
      );
      for (const expired of keys.slice(DOCUMENT_CACHE_ENTRIES)) delete entries[expired];
      return { cache: { ...current, [section]: entries }, value: updated, inMemory: touch };
    });
  }

  #updateManifest({ key, value }, canUse) {
    assertKey(key);
    if (!isRecord(value)) throw new TypeError("Invalid package catalog manifest");
    return this.#mutate(canUse, (current) => ({
      cache: { ...current, manifests: { ...current.manifests, [key]: value } },
    }));
  }

  async #updatePackage({ pack, manifest, expected, branchesOnly }, canUse) {
    if (!isRecord(pack)) throw new TypeError("Invalid cached package");
    const { originKey, resolvedSha } = pack;
    assertKey(originKey);
    if (manifest && (!isRecord(manifest) || !/^[0-9a-f]{40}$/i.test(resolvedSha ?? ""))) {
      throw new TypeError("Invalid cached package manifest or commit");
    }
    if (
      !isRecord(expected) ||
      typeof expected.originKey !== "string" ||
      (expected.resolvedSha !== null && typeof expected.resolvedSha !== "string") ||
      typeof expected.installSource !== "string" ||
      !Number.isSafeInteger(expected.revision) ||
      expected.revision < 0
    ) {
      throw new TypeError("Expected the originating cached package and revision");
    }
    return Boolean(
      await this.#mutate(canUse, (current) => {
        const existing = current.packages?.[originKey];
        if (
          !existing ||
          expected.originKey !== originKey ||
          expected.revision !== this.#catalogRevision ||
          expected.resolvedSha !== (existing.resolvedSha ?? null) ||
          expected.installSource !== existing.installSource
        ) {
          return null;
        }
        const nextRecord = branchesOnly
          ? { ...existing, refs: { ...existing.refs, branches: pack.refs?.branches } }
          : { ...pack, catalogSources: existing.catalogSources };
        if (!branchesOnly) {
          if (Object.hasOwn(existing, "catalogSelectors")) {
            nextRecord.catalogSelectors = existing.catalogSelectors;
          } else {
            delete nextRecord.catalogSelectors;
          }
        }
        const next = { ...current, packages: { ...current.packages, [originKey]: nextRecord } };
        if (manifest)
          next.manifests = { ...current.manifests, [`${originKey}@${resolvedSha}`]: manifest };
        return { cache: next, value: true, packagesChanged: true };
      }),
    );
  }

  #mergeInstalledUpdates(patches, canUse) {
    if (!Array.isArray(patches) || patches.some((patch) => !isRecord(patch))) {
      throw new TypeError("Invalid package catalog update patches");
    }
    return this.#mutate(canUse, (current) => {
      if (!current?.packages) return;
      const packages = { ...current.packages };
      let changed = false;
      for (const pack of patches) {
        const originKey = pack.originKey || pack.apmInstallSource?.origin;
        if (!originKey || !Object.hasOwn(packages, originKey)) continue;
        packages[originKey] = {
          ...packages[originKey],
          latestSha: pack.latestSha,
          latestVersion: pack.latestVersion,
          resolvedRef: pack.resolvedRef,
          suspiciousTagMove: pack.suspiciousTagMove,
          originWarning: pack.originWarning,
          renamedPackage: pack.renamedPackage,
        };
        changed = true;
      }
      if (changed) return { cache: { ...current, packages }, packagesChanged: true };
    });
  }
};
