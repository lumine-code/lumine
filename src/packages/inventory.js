const path = require("path");
const { promisify } = require("node:util");
const fs = require("@lumine-code/fs-plus");
const { scanBundledPackageNames } = require("./bundled-packages");

// Keep Node's CommonJS path identity, including junction aliases and casing.
const realpath = promisify(fs.realpath);
const list = promisify(fs.list);
const readAssetData = promisify(require("@lumine-code/season").readFile);

// Node's native lookup avoids a JavaScript walk of every path component.
// Only reuse its spelling for an unchanged path or an exact direct link.
// Nested links, different casing and Windows 8.3 aliases still go through
// the same realpath implementation as CommonJS module resolution.
async function resolveModuleRoot(directory) {
  try {
    const native = await fs.promises.realpath(directory);
    if (native === directory || native === (await fs.promises.readlink(directory))) return native;
  } catch {
    // The parent can be the link, or native resolution may be unavailable.
  }
  return realpath(directory);
}

// A batch has at most one open file per package and asset type. Keep the
// load order from fs.list, including for packages with many stylesheets.
async function readAssets(directory, kind, signal) {
  const styles = kind === "styles";
  const paths = await list(path.join(directory, kind), styles ? ["css"] : ["json", "jsonc"]);
  const assets = [];
  for (const file of paths) {
    signal?.throwIfAborted();
    const contents = styles
      ? await fs.promises.readFile(file, "utf8")
      : (await readAssetData(file, kind === "keymaps" ? { allowDuplicateKeys: false } : {})) || {};
    assets.push([file, contents]);
  }
  return assets;
}

async function preparePackageResources(pack, entries, signal) {
  const { metadata, path: directory } = pack;
  // Keep the selected package path on assets. Their names are used as
  // keymap and stylesheet identities. Only the module loader needs realpath.
  // If a file changed or parsing failed, defer to Package.load's normal
  // per-package diagnostics. A failed prefetch must not cancel the fleet.
  const retryOnLoad = () => undefined;
  const [moduleRoot, keymaps, menus, styles, grammarPaths, settingsPaths] = await Promise.all([
    resolveModuleRoot(directory).catch(retryOnLoad),
    entries.has("keymaps") && !metadata.keymaps
      ? readAssets(directory, "keymaps", signal).catch(retryOnLoad)
      : undefined,
    entries.has("menus") && !metadata.menus
      ? readAssets(directory, "menus", signal).catch(retryOnLoad)
      : undefined,
    entries.has("styles") &&
    !entries.has("index.css") &&
    !metadata.mainStyleSheet &&
    !metadata.styleSheets
      ? readAssets(directory, "styles", signal).catch(retryOnLoad)
      : undefined,
    // Start the actual reads with Package.load and activateMain so that disk
    // work overlaps synchronous bootstrap. Only enumerate paths here.
    entries.has("grammars")
      ? list(path.join(directory, "grammars"), ["json", "jsonc"]).catch(retryOnLoad)
      : undefined,
    entries.has("settings")
      ? list(path.join(directory, "settings"), ["json", "jsonc"]).catch(retryOnLoad)
      : undefined,
  ]);
  return {
    moduleRoot,
    keymaps,
    menus,
    styles,
    ...(grammarPaths && { grammarPaths }),
    ...(settingsPaths && { settingsPaths }),
  };
}

let normalizePackageData = null;

function sameDirectories(previous, current) {
  return (
    previous.length === current.length && previous.every((directory, i) => directory === current[i])
  );
}

// Keep file descriptors bounded. Refill each slot as soon as its current
// package finishes, even if a large package is still reading its assets.
async function readInBatches(items, read, current) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && current()) await read(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(items.length, 32) }, worker));
}

// Most manifests are strict JSON. Reading through the selected directory
// avoids a stat and a realpath walk for every development link. Keep season's
// canonical filenames and source locations for JSONC and parse failures.
function readManifest(packagePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packagePath, "package.json"), "utf8")) || {};
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT" && error.code !== "ENOTDIR")
      throw error;
    const extensions = error instanceof SyntaxError ? ["json", "jsonc"] : ["jsonc"];
    const file = fs.resolve(packagePath, "package", extensions);
    if (file) return require("@lumine-code/season").readFileSync(file) || {};
    return null;
  }
}

module.exports = class PackageInventory {
  packageDirPaths = [];
  availablePackageIndex = null;
  #packageManifestCache = new Map();
  #packageRootEntriesCache = new Map();
  #packageIndexRevision = 0;
  #bundledPackageNames = null;
  #resourcePathWithTrailingSlash;
  #devPackagesPath;

  constructor(packagesCache) {
    this.packagesCache = packagesCache;
  }

  reset(packagesCache) {
    this.refreshPackageIndex();
    this.packagesCache = packagesCache;
    this.#bundledPackageNames = null;
  }

  initialize(params) {
    this.devMode = params.devMode;
    this.resourcePath = params.resourcePath;
    if (params.configDirPath != null && !params.safeMode) {
      this.userPackagesPath = path.join(params.configDirPath, "packages");
      this.#devPackagesPath = path.join(params.configDirPath, "packages-dev");
      // Ordered by descending priority: a package name claimed by an earlier
      // directory shadows every later copy of that name. Dev packages outrank
      // manual installs, which outrank the packages bundled with the editor —
      // those are delivered through node_modules and enumerated by the
      // engines.lumine scan, never through a directory of their own.
      if (this.devMode) this.packageDirPaths.push(this.#devPackagesPath);
      this.packageDirPaths.push(this.userPackagesPath);
    }
  }

  // Resolve a package name — or a path to a package directory — to the
  // descriptor of the copy that owns that name.
  //
  // Returns a package descriptor or null.
  resolveAvailablePackage(nameOrPath) {
    // A project may contain its own snippets/ or settings/ directory. A
    // bare package name must keep the inventory's normal precedence. An
    // explicit relative or absolute path still selects that directory.
    const explicitPath = path.basename(nameOrPath) !== nameOrPath;
    if (explicitPath && fs.isDirectorySync(nameOrPath)) {
      return this.describePackagePath(nameOrPath);
    }

    const availablePackage = this.getAvailablePackage(nameOrPath);
    if (availablePackage != null) {
      return availablePackage;
    }

    // A package inside node_modules that no manifest pins, recognised by its
    // Lumine engine declaration alone.
    const packagePath = path.join(this.resourcePath, "node_modules", nameOrPath);
    if (this.#hasLumineEngine(packagePath)) {
      return this.describePackagePath(packagePath);
    }

    // Preserve unqualified local packages when no registered copy exists.
    if (!explicitPath && fs.isDirectorySync(nameOrPath))
      return this.describePackagePath(nameOrPath);
    return null;
  }

  // Build the descriptor for a single package directory: what it is called,
  // where it lives, and which tier it belongs to.
  describePackagePath(packagePath, options = {}) {
    packagePath = path.resolve(packagePath);
    const dirname = path.basename(packagePath);
    const isBundled =
      options.isBundled != null ? options.isBundled : this.isBundledPackagePath(packagePath);
    const manifest = this.#readPackageManifest(packagePath, isBundled);
    const name = manifest.name || dirname;
    // Everything downstream reads the identity off the metadata as well.
    manifest.metadata.name = name;
    const inventory = this;
    return {
      name,
      dirname,
      path: packagePath,
      tier: options.tier != null ? options.tier : this.getPackageDirTier(path.dirname(packagePath)),
      isBundled,
      metadata: manifest.metadata,
      // Selecting a winner only needs its manifest. Delay the directory read
      // until the package's resources are needed.
      get packageRootEntries() {
        return inventory.readPackageRootEntries(packagePath, isBundled);
      },
      nameSource: manifest.name ? "manifest" : "dirname",
      error: manifest.error,
    };
  }

  getAvailablePackage(name) {
    return this.getAvailablePackageIndex().get(name);
  }

  getAvailablePackageIndex() {
    const current = this.availablePackageIndex;
    if (current && sameDirectories(current.directories, this.packageDirPaths)) return current.index;

    const index = this.#buildAvailablePackageIndex(this.scanAvailablePackages());
    return this.sharePackageIndex(index);
  }

  // Synchronous lookups during bootstrap (including virtual theme names)
  // must see the same winners without enumerating every link a second time.
  sharePackageIndex(index) {
    const batch = { index, directories: this.packageDirPaths.slice() };
    this.availablePackageIndex = batch;
    // Avoid a watcher or a stale cache for external links. The settings UI can
    // render its full page without repeating filesystem queries for each card.
    queueMicrotask(() => {
      if (this.availablePackageIndex === batch) this.availablePackageIndex = null;
    });
    return index;
  }

  #buildAvailablePackageIndex(copies) {
    copies.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    for (const pack of copies) {
      if (pack.shadowedBy) Object.freeze(pack.shadowedBy);
      Object.freeze(pack);
    }
    const winners = copies.filter((pack) => pack.isWinner);
    const byName = new Map(winners.map((pack) => [pack.name, pack]));
    return Object.freeze({
      copies: Object.freeze(copies),
      winners: Object.freeze(winners),
      get: (name) => byName.get(name),
    });
  }

  async loadAvailablePackageIndex({ startup = false, disabled, signal, initialResources } = {}) {
    const current = this.availablePackageIndex;
    if (current && sameDirectories(current.directories, this.packageDirPaths)) return current.index;

    for (;;) {
      const revision = this.#packageIndexRevision;
      const directories = this.packageDirPaths.slice();
      const currentScan = () => {
        signal?.throwIfAborted();
        return (
          revision === this.#packageIndexRevision &&
          sameDirectories(directories, this.packageDirPaths)
        );
      };
      const directoryCandidates = await Promise.all(
        directories.map(async (directory) => {
          let entries;
          try {
            entries = await fs.promises.readdir(directory, { withFileTypes: true });
          } catch (error) {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
            throw error;
          }
          const names = await Promise.all(
            entries.map(async (entry) => {
              if (entry.name.startsWith(".")) return null;
              if (entry.isDirectory()) return entry.name;
              if (!entry.isSymbolicLink()) return null;
              const target = await fs.promises
                .stat(path.join(directory, entry.name))
                .catch(() => null);
              return target?.isDirectory() ? entry.name : null;
            }),
          );
          return this.#getPackageDirectoryCandidates(directory, names.filter(Boolean));
        }),
      );
      const external = directoryCandidates.flat();
      if (startup) {
        await readInBatches(
          external,
          async ([directory]) => {
            if (this.#packageManifestCache.has(directory)) return;
            let metadata;
            try {
              metadata = JSON.parse(
                await fs.promises.readFile(path.join(directory, "package.json"), "utf8"),
              );
            } catch {
              // JSONC, missing files and diagnostics use the normal reader below.
              return;
            }
            if (currentScan()) this.#readPackageManifest(directory, false, metadata || {});
          },
          currentScan,
        );
        if (!currentScan()) continue;
      }
      const candidates = external.concat(this.#getBundledPackageCandidates());
      const copies = [];
      let sliceStart = performance.now();
      for (const [packagePath, options] of candidates) {
        copies.push(this.describePackagePath(packagePath, options));
        if (performance.now() - sliceStart >= 4) {
          await new Promise((resolve) => setImmediate(resolve));
          if (revision !== this.#packageIndexRevision) break;
          sliceStart = performance.now();
        }
      }
      if (!currentScan()) continue;
      const index = this.#buildAvailablePackageIndex(this.#selectAvailablePackageCopies(copies));
      if (startup) {
        await readInBatches(
          index.winners,
          async (pack) => {
            if (
              pack.tier === "bundled" ||
              disabled?.has(pack.name) ||
              pack.error ||
              this.#packageRootEntriesCache.has(pack.path)
            )
              return;
            let entries;
            try {
              entries = await fs.promises.readdir(pack.path);
            } catch {
              // Preserve the synchronous fallback when the read failed.
              return;
            }
            if (!currentScan()) return;
            const names = new Set(entries);
            this.#packageRootEntriesCache.set(pack.path, names);
            if (initialResources && !pack.metadata.theme) {
              const resources = await preparePackageResources(pack, names, signal);
              if (currentScan()) initialResources.set(pack, resources);
            }
          },
          currentScan,
        );
      }
      if (currentScan()) return index;
    }
  }

  refreshPackageIndex(packagePath) {
    this.availablePackageIndex = null;
    this.#packageIndexRevision++;
    if (packagePath) {
      const resolved = path.resolve(packagePath);
      this.#packageManifestCache.delete(resolved);
      this.#packageRootEntriesCache.delete(resolved);
    } else {
      this.#packageManifestCache.clear();
      this.#packageRootEntriesCache.clear();
    }
  }

  // Index the names in an external package's root once. Resource loading can
  // then avoid probing conventional directories that are known not to exist.
  // A failed read remains "unknown" so callers retain their normal fallback.
  readPackageRootEntries(packagePath, isBundled) {
    if (isBundled && this.packagesCache[path.basename(packagePath)] != null) return null;
    if (this.#packageRootEntriesCache.has(packagePath)) {
      return this.#packageRootEntriesCache.get(packagePath);
    }

    let entries = null;
    try {
      entries = new Set(fs.readdirSync(packagePath));
    } catch {
      // Leave the index unknown; resource loaders will probe as before.
    }
    this.#packageRootEntriesCache.set(packagePath, entries);
    return entries;
  }

  // Scan every package directory and decide which copy owns each package name.
  //
  // A package's identity is the `name` in its manifest; the directory name only
  // breaks ties. Directories are visited in `packageDirPaths` order — dev, then
  // installed, then bundled — and within a directory in dirname order, so the
  // first copy carrying a name is the one that loads. Every later copy is
  // returned as a shadowed descriptor: it never loads, but it is real, it is on
  // disk, and the UI lists it.
  scanAvailablePackages() {
    const candidates = [];
    for (const packageDirPath of this.packageDirPaths) {
      if (!fs.isDirectorySync(packageDirPath)) continue;

      // A symlink needs stat to know whether it points at a directory.
      const dirnames = fs
        .readdirSync(packageDirPath, { withFileTypes: true })
        .filter(
          (dirent) =>
            !dirent.name.startsWith(".") &&
            (dirent.isDirectory() ||
              (dirent.isSymbolicLink() &&
                fs.isDirectorySync(path.join(packageDirPath, dirent.name)))),
        )
        .map((dirent) => dirent.name);
      candidates.push(...this.#getPackageDirectoryCandidates(packageDirPath, dirnames));
    }
    candidates.push(...this.#getBundledPackageCandidates());
    return this.#selectAvailablePackageCopies(
      candidates.map(([packagePath, options]) => this.describePackagePath(packagePath, options)),
    );
  }

  #getPackageDirectoryCandidates(directory, names) {
    const tier = this.getPackageDirTier(directory);
    return names
      .sort((a, b) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0))
      .map((name) => [path.join(directory, name), { isBundled: false, tier }]);
  }

  #getBundledPackageCandidates() {
    return Array.from(this.getBundledPackageNames(), (packageName) => {
      const packagePath = path.join(this.resourcePath, "node_modules", packageName);
      return [packagePath, { isBundled: this.isBundledPackagePath(packagePath), tier: "bundled" }];
    });
  }

  #selectAvailablePackageCopies(copies) {
    const packages = [];
    const winnersByName = new Map();
    const bundledNames = new Set();

    for (const pack of copies) {
      // A bundled package vendored into packages/ is delivered through
      // node_modules/ as well, by the `file:` pin that installs it. Those are
      // two deliveries of one bundled package, not two copies to choose
      // between, so only the first is listed.
      if (pack.tier === "bundled") {
        if (bundledNames.has(pack.name)) continue;
        bundledNames.add(pack.name);
      }

      const winner = winnersByName.get(pack.name);
      if (winner == null) {
        pack.isWinner = true;
        winnersByName.set(pack.name, pack);
      } else {
        pack.isWinner = false;
        pack.shadowedBy = {
          name: winner.name,
          dirname: winner.dirname,
          path: winner.path,
          tier: winner.tier,
        };
      }

      packages.push(pack);
    }

    return packages;
  }

  // Which tier a package directory belongs to. Spec fixture directories and
  // anything else pushed onto `packageDirPaths` report "other".
  getPackageDirTier(packageDirPath) {
    if (packageDirPath === this.#devPackagesPath) return "dev";
    if (packageDirPath === this.userPackagesPath) return "installed";
    return "other";
  }

  // Read a package manifest for the scan: the parsed metadata, the name it
  // declares (if any), and the error that stopped it from parsing (if any).
  // Results are memoized per path until `refreshPackageIndex()`.
  #readPackageManifest(packagePath, isBundled, sourceMetadata) {
    let manifest = this.#packageManifestCache.get(packagePath);
    if (manifest != null) return manifest;

    manifest = { metadata: {}, name: null, error: null };
    const cacheName = path.basename(packagePath);
    if (isBundled && this.packagesCache[cacheName] != null) {
      manifest.metadata = this.packagesCache[cacheName].metadata || {};
    } else {
      try {
        const metadata = sourceMetadata ?? readManifest(packagePath);
        if (metadata) {
          manifest.metadata = metadata;
          this.#normalizePackageMetadata(manifest.metadata);
        }
      } catch (error) {
        manifest.error = error;
      }
    }

    const name = manifest.metadata.name;
    if (typeof name === "string" && name.length > 0) manifest.name = name;

    const { repository } = manifest.metadata;
    if (repository && repository.type === "git" && typeof repository.url === "string") {
      repository.url = repository.url.replace(/(^git\+)|(\.git$)/g, "");
    }

    this.#packageManifestCache.set(packagePath, manifest);
    return manifest;
  }

  // The names of the packages that ship with the editor. In a packaged build
  // the baked lumineMetadata.packages is the authority (generated by the same
  // scan at build time); from source, the dependency manifests are scanned
  // directly.
  getBundledPackageNames() {
    if (this.#bundledPackageNames == null) {
      const baked = Object.keys(this.packagesCache);
      this.#bundledPackageNames = new Set(
        baked.length > 0
          ? baked
          : scanBundledPackageNames(this.resourcePath, (packagePath, metadata) =>
              this.#readPackageManifest(packagePath, false, metadata),
            ),
      );
    }
    return this.#bundledPackageNames;
  }

  #hasLumineEngine(packagePath) {
    const metadata = this.loadPackageMetadata(packagePath, true);
    return metadata != null && metadata.engines != null && metadata.engines.lumine != null;
  }

  isBundledPackagePath(packagePath) {
    if (this.devMode && !this.resourcePath.startsWith(`${process.resourcesPath}${path.sep}`)) {
      return false;
    }

    if (this.#resourcePathWithTrailingSlash == null) {
      this.#resourcePathWithTrailingSlash = `${this.resourcePath}${path.sep}`;
    }

    return packagePath != null && packagePath.startsWith(this.#resourcePathWithTrailingSlash);
  }

  loadPackageMetadata(packagePathOrAvailablePackage, ignoreErrors = false) {
    let isBundled, packageName, packagePath;
    if (typeof packagePathOrAvailablePackage === "object") {
      const availablePackage = packagePathOrAvailablePackage;
      packageName = availablePackage.name;
      packagePath = availablePackage.path;
      isBundled = availablePackage.isBundled;
    } else {
      packagePath = packagePathOrAvailablePackage;
      packageName = path.basename(packagePath);
      isBundled = this.isBundledPackagePath(packagePath);
    }

    const manifest = this.#readPackageManifest(packagePath, isBundled);
    if (manifest.error != null && !ignoreErrors) {
      throw manifest.error;
    }

    const metadata = manifest.metadata;
    if (typeof metadata.name !== "string" || metadata.name.length <= 0) {
      // A manifest that declares no name falls back to the directory it lives
      // in. That fallback is the only thing the directory name still decides.
      metadata.name = packageName;
    }

    if (
      metadata.repository &&
      metadata.repository.type === "git" &&
      typeof metadata.repository.url === "string"
    ) {
      metadata.repository.url = metadata.repository.url.replace(/(^git\+)|(\.git$)/g, "");
    }

    return metadata;
  }

  #normalizePackageMetadata(metadata) {
    if (metadata != null) {
      normalizePackageData = normalizePackageData || require("normalize-package-data");
      normalizePackageData(metadata);
    }
  }
};
