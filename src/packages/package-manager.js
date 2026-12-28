const path = require("path");
const { randomUUID } = require("node:crypto");
const {
  setTimeout: scheduleLifecycleTimeout,
  clearTimeout: cancelLifecycleTimeout,
} = require("node:timers");

const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const fs = require("@lumine-code/fs-plus");
const ServiceHub = require("./service-hub");
const ActivationHooks = require("./activation-hooks");
const Package = require("./package");
const { activatePackageInstance, deactivatePackage } = require("./activation");
const PackageInventory = require("./inventory");
const PackageStorage = require("./package-storage");
const {
  appendLifecycleError,
  awaitLifecycleCleanup,
  captureLifecycleError,
  combineLifecycleErrors,
  isLifecycleErrorReported,
  markLifecycleErrorReported,
  throwLifecycleErrors,
} = require("../base/lifecycle-errors");
const ThemePackage = require("./theme-package");
const ModuleLoader = require("../platform/loader/module-loader");
const { cloneSessionSnapshot } = require("../buffer/serialized-text");
const packageJSON = require("../../package.json");

function changedPackageNames(names, previous) {
  const existing = new Set(previous);
  return names?.filter((name) => !existing.has(name)) ?? [];
}

// Resolves true if `promise` settles within `ms`, false if it is still pending
// then. The timer is always cleared: a pending one keeps the process alive, and
// the caller here is trying to let the window go. Node timers keep this deadline
// independent of document timer throttling after the native window is hidden.
function settlesWithin(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise((resolve) => {
      timer = scheduleLifecycleTimeout(() => resolve(false), ms);
    }),
  ]).then((settled) => {
    cancelLifecycleTimeout(timer);
    return settled;
  });
}

/**
 * @public
 * @status extended
 *
 * Package manager for coordinating the lifecycle of Lumine packages.
 *
 * An instance of this class is always available as the `lumine.packages` global.
 *
 * Packages can be loaded, activated, and deactivated, and unloaded:
 *  * Loading a package reads and parses the package's metadata and resources
 *    such as keymaps, menus, stylesheets, etc.
 *  * Activating a package registers the loaded resources and calls `activate()`
 *    on the package's main module.
 *  * Deactivating a package unregisters the package's resources  and calls
 *    `deactivate()` on the package's main module.
 *  * Unloading a package removes it completely from the package manager.
 *
 * Packages can be enabled/disabled via the `core.disabledPackages` config
 * settings and also by calling `enablePackage()/disablePackage()`.
 */
module.exports = class PackageManager {
  #initialDiscovery;
  #initialRoutes;

  constructor(params) {
    ({
      config: this.config,
      styleManager: this.styleManager,
      notificationManager: this.notificationManager,
      keymapManager: this.keymapManager,
      commandRegistry: this.commandRegistry,
      grammarRegistry: this.grammarRegistry,
      deserializerManager: this.deserializerManager,
      viewRegistry: this.viewRegistry,
      uriHandlerRegistry: this.uriHandlerRegistry,
    } = params);

    this.emitter = new Emitter();
    this.inventory = new PackageInventory(packageJSON.lumineMetadata?.packages ?? {});
    this.initialPackagesLoaded = false;
    this.initialPackageDiscoveryTime = null;
    this.initialPackagesInitializing = false;
    this.initialPackagesInitialized = false;
    this.initialPackagesActivated = false;
    this.initialPackagesActivationTime = null;
    this.initialShellReady = null;
    this.loadedPackages = {};
    this.activePackages = {};
    this.packageLifecycles = new Map();
    this.documentStates = {};
    this.storage = params.storage || new PackageStorage();
    this.themePackRegistrationsByPackageName = new Map();
    this.virtualThemeNamesByPackageName = new Map();
    this.virtualThemeOwnerByName = new Map();
    this.serviceHub = new ServiceHub();
    // Public, sticky window hooks used by package-owned lazy features. This
    // registry is independent of package activation and is populated only by
    // core code; package manifests do not participate in hook delivery.
    this.hooks = new ActivationHooks();

    this.packageActivators = [];
    this.registerPackageActivator(this, ["lumine"]);
  }

  initialize(params) {
    this.resourceProtocol = params.resourceProtocol;
    this.inventory.initialize(params);
  }

  get packageDirPaths() {
    return this.inventory.packageDirPaths;
  }

  get userPackagesPath() {
    return this.inventory.userPackagesPath;
  }

  get resourcePath() {
    return this.inventory.resourcePath;
  }

  get packagesCache() {
    return this.inventory.packagesCache;
  }

  setContextMenuManager(contextMenuManager) {
    this.contextMenuManager = contextMenuManager;
  }

  setMenuManager(menuManager) {
    this.menuManager = menuManager;
  }

  setThemeManager(themeManager) {
    this.themeManager = themeManager;
  }

  async reset() {
    this.cancelInitialDiscovery();
    const failures = [];
    captureLifecycleError(failures, () => this.serviceHub.clear());
    await awaitLifecycleCleanup(failures, () => this.unloadPackages({ serialize: false }));
    captureLifecycleError(failures, () => this.unobserveDisabledPackages());
    captureLifecycleError(failures, () => this.unobservePackagesWithKeymapsDisabled());
    this.inventory.reset(packageJSON.lumineMetadata?.packages ?? {});
    this.loadedPackages = {};
    this.activePackages = {};
    this.packageLifecycles.clear();
    this.initialPackagesLoaded = false;
    this.initialPackageDiscoveryTime = null;
    this.initialPackagesInitializing = false;
    this.initialPackagesInitialized = false;
    this.initialPackagesActivated = false;
    this.initialPackagesActivationTime = null;
    this.initialShellReady = null;
    this.documentStates = {};
    this.themePackRegistrationsByPackageName.clear();
    this.virtualThemeNamesByPackageName.clear();
    this.virtualThemeOwnerByName.clear();
    captureLifecycleError(failures, () => this.hooks.clear());
    this.activatePromise = null;
    captureLifecycleError(failures, () => this.emitter.dispose());
    this.emitter = new Emitter();
    throwLifecycleErrors(failures, "Package manager failed to reset cleanly");
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when all packages have been loaded.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidLoadInitialPackages(callback) {
    return this.emitter.on("did-load-initial-packages", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when all packages have been activated.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidActivateInitialPackages(callback) {
    return this.emitter.on("did-activate-initial-packages", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback after all initial package facades have been
   * initialized, before workspace restore begins.
   * @param {Function} callback - Called after every initial package facade is initialized.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidInitializeInitialPackages(callback) {
    return this.emitter.on("did-initialize-initial-packages", callback);
  }

  getActivatePromise() {
    if (this.activatePromise) {
      return this.activatePromise;
    } else {
      return Promise.resolve();
    }
  }

  /** @private Themes and settings needed to restore and present the window. */
  getInitialShellReadiness() {
    return this.initialShellReady;
  }

  /** @private A pending initial resource load that document publication must await. */
  getPendingInitialActivation() {
    return this.activatePromise;
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a package is activated.
   *
   * @param {Function} callback - A `Function` to be invoked when a package is activated.
   * @param {Package} callback.package - The {@link Package} that was activated.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidActivatePackage(callback) {
    return this.emitter.on("did-activate-package", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a package is deactivated.
   *
   * @param {Function} callback - A `Function` to be invoked when a package is deactivated.
   * @param {Package} callback.package - The {@link Package} that was deactivated.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDeactivatePackage(callback) {
    return this.emitter.on("did-deactivate-package", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a package is loaded.
   *
   * @param {Function} callback - A `Function` to be invoked when a package is loaded.
   * @param {Package} callback.package - The {@link Package} that was loaded.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidLoadPackage(callback) {
    return this.emitter.on("did-load-package", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a package is unloaded.
   *
   * @param {Function} callback - A `Function` to be invoked when a package is unloaded.
   * @param {Package} callback.package - The {@link Package} that was unloaded.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidUnloadPackage(callback) {
    return this.emitter.on("did-unload-package", callback);
  }

  /**
   * @category Package System Data
   */

  /**
   * @public
   * @status public
   *
   * Get the paths being used to look for packages.
   *
   * @returns {Array<String>} of `String` directory paths.
   */
  getPackageDirPaths() {
    return this.packageDirPaths.slice();
  }

  /**
   * @category General Package Data
   */

  /**
   * @public
   * @status extended
   *
   * Access the running editor's package installation and catalogue helpers.
   * Catalogue clients can use the same validation and repository identities
   * as package installs. The semantic version helpers return the normalized
   * version or range for a valid string and null for an invalid string.
   *
   * @returns {Object} A read-only object with `source` for repository and ref
   *   operations, `semver.valid`, `semver.validRange`, `validatePackageMetadata`, the `InstallationService`
   *   constructor, `git.createGitExec` and the window's `catalogCacheVersion`.
   */
  getInstallationTools() {
    return require("./install/tools");
  }

  /**
   * @public
   * @status public
   *
   * Resolve the given package name to a path on disk.
   * A registered name takes precedence over a same-named directory in the
   * working directory. Use an explicit path such as `./snippets` to select
   * that directory.
   *
   * @param {String} name - Package name or path.
   * @returns {String|null} folder path or `null` if it could not be resolved.
   */
  resolvePackagePath(name) {
    const availablePackage = this.resolveAvailablePackage(name);
    return availablePackage != null ? availablePackage.path : null;
  }

  resolveAvailablePackage(nameOrPath) {
    return this.inventory.resolveAvailablePackage(nameOrPath);
  }

  /**
   * @public
   * @status public
   *
   * Is the package with the given name bundled with Lumine?
   *
   * @param {String} name - The `String` package name.
   * @returns {Boolean}
   */
  isBundledPackage(name) {
    return this.inventory.getBundledPackageNames().has(name);
  }

  /**
   * @category Enabling and Disabling Packages
   */

  /**
   * @public
   * @status public
   *
   * Enable the package with the given name.
   *
   * @param {String} name - The `String` package name.
   * @returns {Promise<Package|null>} Resolves when the enabled package is initialized or active.
   */
  async enablePackage(name) {
    const pack = this.loadPackage(name);
    if (pack == null) return null;
    pack.enable();
    if (pack.isTheme()) {
      await this.themeManager?.whenThemesSettled();
    } else {
      await this.startPackage(name);
    }
    return pack;
  }

  /**
   * @public
   * @status public
   *
   * Disable the package with the given name.
   *
   * @param {String} name - The `String` package name.
   * @returns {Promise<Package|null>} Resolves after the package is fully deactivated.
   */
  async disablePackage(name) {
    const pack = this.loadPackage(name);
    if (pack == null) return null;
    if (!this.isPackageDisabled(name)) pack.disable();
    if (pack.isTheme()) {
      await this.themeManager?.whenThemesSettled();
    } else {
      await this.deactivatePackage(name);
    }
    return pack;
  }

  /**
   * @public
   * @status public
   *
   * Is the package with the given name disabled?
   *
   * @param {String} name - The `String` package name.
   * @returns {Boolean}
   */
  isPackageDisabled(name) {
    return this.config.get("core.disabledPackages")?.includes(name) ?? false;
  }

  /**
   * @category Accessing Active Packages
   */

  /**
   * @public
   * @status public
   *
   * Get an `Array` of all the active {@link Package Packages}.
   * @returns {Array<Package>}
   */
  getActivePackages() {
    return Object.values(this.activePackages);
  }

  // Move already-active package names to the end of the active ordering in the
  // supplied order. ThemeManager uses this to keep stylesheet precedence
  // explicit without mutating PackageManager's lifecycle index directly.
  reorderActivePackages(packageNames) {
    for (const name of packageNames) delete this.activePackages[name];
    for (const name of packageNames) {
      const record = this.packageLifecycles.get(name);
      if (record?.state === "active") {
        // Resolve the current generation only after any asynchronous theme
        // transition. A ThemePackage object captured before reconciliation must
        // never be reinserted into the manager-owned active index.
        this.activePackages[name] = record.pack;
      }
    }
  }

  /**
   * @public
   * @status public
   *
   * Get the active {@link Package} with the given name.
   *
   * @param {String} name - The `String` package name.
   * @returns {Package|undefined} or undefined.
   */
  getActivePackage(name) {
    const record = this.packageLifecycles.get(name);
    return record?.state === "active" ? record.pack : undefined;
  }

  /**
   * @public
   * @status public
   *
   * Is the {@link Package} with the given name active?
   *
   * @param {String} name - The `String` package name.
   * @returns {Boolean}
   */
  isPackageActive(name) {
    return this.getActivePackage(name) != null;
  }

  /**
   * @public
   * @status public
   *
   * Return the package's explicit lifecycle state.
   *
   * @param {String} name - Package name.
   * @returns {String|undefined} One of `loaded`, `activating`, `active`, or
   * `deactivating`. An unloaded or unknown package has no current lifecycle record.
   * @category Package Lifecycle
   */
  getPackageLifecycleState(name) {
    return this.packageLifecycles.get(name)?.state;
  }

  getPackageLifecycleRecord(name) {
    return this.packageLifecycles.get(name);
  }

  registerPackageLifecycle(pack) {
    const record = {
      pack,
      state: "loaded",
      generation: 0,
      abortController: null,
      activationPromise: null,
      rejectCancellation: null,
      deactivationPromise: null,
      unloadRequested: false,
      unloadPromise: null,
    };
    pack.lifecycleState = "loaded";
    this.packageLifecycles.set(pack.name, record);
    return record;
  }

  setPackageLifecycleState(record, state) {
    record.state = state;
    record.pack.lifecycleState = state;
  }

  /**
   * @public
   * @status public
   *
   * Check whether initial package activation has completed.
   *
   * @returns {Boolean} indicating whether package activation has occurred.
   * @category Package Lifecycle
   */
  hasActivatedInitialPackages() {
    return this.initialPackagesActivated;
  }

  /**
   * @category Accessing Loaded Packages
   */

  /**
   * @public
   * @status public
   *
   * Get an `Array` of all the loaded {@link Package Packages}
   * @returns {Array<Package>}
   */
  getLoadedPackages() {
    return Object.values(this.loadedPackages);
  }

  // Get packages for a certain package type
  //
  // * `types` an `Array` of package type `Strings`.
  getLoadedPackagesForTypes(types) {
    return this.getLoadedPackages().filter((p) => types.includes(p.getType()));
  }

  /**
   * @public
   * @status public
   *
   * Get the loaded {@link Package} with the given name.
   *
   * @param {String} name - The `String` package name.
   * @returns {Package|undefined} or undefined.
   */
  getLoadedPackage(name) {
    return this.loadedPackages[name];
  }

  /**
   * @public
   * @status public
   *
   * Is the package with the given name loaded?
   *
   * @param {String} name - The `String` package name.
   * @returns {Boolean}
   */
  isPackageLoaded(name) {
    return this.getLoadedPackage(name) != null;
  }

  /**
   * @public
   * @status public
   *
   * Check whether initial package loading has completed.
   *
   * @returns {Boolean} indicating whether package loading has occurred.
   * @category Package Lifecycle
   */
  hasLoadedInitialPackages() {
    return this.initialPackagesLoaded;
  }

  /**
   * @public
   * @status extended
   *
   * Check whether the initial package bootstrap has completed.
   *
   * @returns {Boolean} indicating whether the initial package bootstrap has
   * completed.
   * @category Package Lifecycle
   */
  hasInitializedInitialPackages() {
    return this.initialPackagesInitialized;
  }

  /**
   * @category Accessing Available Packages
   */

  /**
   * @public
   * @status public
   *
   * Get the directory paths of all available packages.
   *
   * @returns {Array<String>} of `Strings` of all the available package paths.
   */
  getAvailablePackagePaths() {
    return this.getAvailablePackages().map((a) => a.path);
  }

  /**
   * @public
   * @status public
   *
   * Get the names of all available packages.
   *
   * @returns {Array<String>} of `Strings` of all the available package names.
   */
  getAvailablePackageNames() {
    return this.getAvailablePackages().map((a) => a.name);
  }

  /**
   * @public
   * @status public
   *
   * Get manifest metadata for all available packages.
   *
   * @returns {Array<Object>} of manifest metadata objects for all available packages.
   */
  getAvailablePackageMetadata() {
    const packages = [];
    for (const pack of this.getAvailablePackages()) {
      const loadedPackage = this.getLoadedPackage(pack.name);
      const metadata =
        loadedPackage != null ? loadedPackage.metadata : this.loadPackageMetadata(pack, true);
      packages.push(metadata);
    }
    return packages;
  }

  /**
   * @public
   * @status public
   *
   * Get available package descriptors sorted by name.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.includeShadowed=false] - When `true`, also returns the copies whose name is owned by another directory. Those never load; they exist so the UI can list every directory on disk.
   * @returns {Array<Object>} Available package descriptors that own their names, sorted by name.
   */
  getAvailablePackages(options) {
    const index = this.getAvailablePackageIndex();
    return (options?.includeShadowed ? index.copies : index.winners).slice();
  }

  /**
   * @public
   * @status public
   *
   * Get the available package that owns the given name.
   *
   * @param {String} name - The package name to look up.
   * @returns {Object|undefined} package descriptor or undefined.
   */
  getAvailablePackage(name) {
    return this.inventory.getAvailablePackage(name);
  }

  /**
   * @public
   * @status experimental
   *
   * Take an inventory snapshot for a batch of related package lookups. Both
   * lists are read-only and sorted by name. `get(name)` returns the winner.
   * Repeated lookups in the same synchronous batch share one directory scan.
   * Package directories added or removed externally are visible on the next batch.
   * Refresh the index explicitly after changing a manifest outside the package manager.
   *
   * @returns {Object} The current package inventory snapshot.
   */
  getAvailablePackageIndex() {
    return this.inventory.getAvailablePackageIndex();
  }

  /**
   * @public
   * @status experimental
   *
   * Discover packages without synchronously enumerating installed directories.
   * An installation changed during discovery invalidates that attempt.
   *
   * @returns {Promise<Object>} A package inventory with the same shape as getAvailablePackageIndex().
   */
  loadAvailablePackageIndex() {
    return this.inventory.loadAvailablePackageIndex();
  }

  /**
   * @public
   * @status public
   *
   * Invalidate the current inventory and forget resources for a changed copy.
   *
   * @param {String} [packagePath] - The changed package directory. Omit when
   *   the changed paths are unknown and every manifest must be read again.
   */
  refreshPackageIndex(packagePath) {
    this.inventory.refreshPackageIndex(packagePath);
  }

  /**
   * @category Private
   */

  getDocumentState(name) {
    return this.documentStates[name];
  }

  setDocumentState(name, state) {
    this.documentStates[name] = state;
  }

  /**
   * Hydrate package-owned document recovery data before workspace documents.
   * Preferences live in scoped storage and never enter a session snapshot.
   * @private
   */
  restoreDocumentStates(documentStates = {}) {
    this.documentStates = cloneSessionSnapshot(documentStates);
    for (const pack of this.getLoadedPackages()) {
      if (this.getLoadedPackage(pack.name) !== pack || !pack.mainInitialized) continue;
      pack.restoreSessionState(this.documentStates[pack.name] ?? {});
    }
  }

  unobserveDisabledPackages() {
    if (this.disabledPackagesSubscription != null) {
      this.disabledPackagesSubscription.dispose();
    }
    this.disabledPackagesSubscription = null;
  }

  observeDisabledPackages() {
    if (this.disabledPackagesSubscription != null) {
      return;
    }

    this.disabledPackagesSubscription = this.config.onDidChange(
      "core.disabledPackages",
      ({ newValue, oldValue }) => {
        const packagesToEnable = changedPackageNames(oldValue, newValue);
        const packagesToDisable = changedPackageNames(newValue, oldValue);
        packagesToDisable.forEach((name) => {
          this.deactivatePackage(name).catch((error) => {
            console.error(`Failed to deactivate disabled package '${name}'`, error);
          });
        });
        packagesToEnable.forEach((name) => {
          this.startPackage(name).catch((error) => {
            console.error(`Failed to start enabled package '${name}'`, error);
          });
        });
        return null;
      },
    );
  }

  unobservePackagesWithKeymapsDisabled() {
    if (this.packagesWithKeymapsDisabledSubscription != null) {
      this.packagesWithKeymapsDisabledSubscription.dispose();
    }
    this.packagesWithKeymapsDisabledSubscription = null;
  }

  observePackagesWithKeymapsDisabled() {
    if (this.packagesWithKeymapsDisabledSubscription != null) {
      return;
    }

    const performOnLoadedActivePackages = (packageNames, disabledPackageNames, action) => {
      for (const packageName of packageNames) {
        if (!disabledPackageNames.has(packageName)) {
          const pack = this.getLoadedPackage(packageName);
          if (pack != null) {
            action(pack);
          }
        }
      }
    };

    this.packagesWithKeymapsDisabledSubscription = this.config.onDidChange(
      "core.packagesWithKeymapsDisabled",
      ({ newValue, oldValue }) => {
        const keymapsToEnable = changedPackageNames(oldValue, newValue);
        const keymapsToDisable = changedPackageNames(newValue, oldValue);

        const disabledPackageNames = new Set(this.config.get("core.disabledPackages"));
        performOnLoadedActivePackages(keymapsToDisable, disabledPackageNames, (p) =>
          p.deactivateKeymaps(),
        );
        performOnLoadedActivePackages(keymapsToEnable, disabledPackageNames, (p) =>
          p.activateKeymaps(),
        );
        return null;
      },
    );
  }

  // Only startup can await discovery. Keep the bootstrap and all explicit
  // loadPackages() calls synchronous, including registration of providers.
  async loadInitialPackages() {
    this.cancelInitialDiscovery();
    const discovery = (this.#initialDiscovery = new AbortController());
    const start = performance.now();
    try {
      const initialResources = new Map();
      const index = await this.inventory.loadAvailablePackageIndex({
        startup: true,
        initialResources,
        disabled: new Set(this.config.get("core.disabledPackages")),
        signal: discovery.signal,
      });
      discovery.signal.throwIfAborted();
      this.initialPackageDiscoveryTime = Math.round(performance.now() - start);
      this.inventory.sharePackageIndex(index);
      this.loadPackages({ initialize: true, index, initialResources });
    } finally {
      if (this.#initialDiscovery === discovery) this.#initialDiscovery = null;
    }
  }

  cancelInitialDiscovery() {
    this.#initialDiscovery?.abort();
  }

  loadPackages({ initialize = false, index, initialResources } = {}) {
    // Ensure lumine exports is already in the require cache so the load time
    // of the first package isn't skewed by being the first to require lumine
    require("../../exports/lumine");

    const disabledPackageNames = new Set(this.config.get("core.disabledPackages"));
    const availablePackages = index?.winners ?? this.getAvailablePackages();
    const reservations =
      initialResources && !this.#initialRoutes
        ? this.#reserveInitialResources(availablePackages, disabledPackageNames)
        : null;
    if (reservations) this.#initialRoutes = reservations;
    try {
      const register = () =>
        this.config.transact(() => {
          for (const pack of availablePackages) {
            this.loadAvailablePackage(pack, disabledPackageNames, initialResources?.get(pack));
          }
        });
      if (initialResources) ModuleLoader.withInitialRegistrations(register);
      else register();
    } finally {
      // Loading can fail or a callback can load another winner first. A
      // late removal is scoped to the unclaimed reservation's own token.
      if (reservations) {
        this.#initialRoutes = null;
        for (const entry of reservations.values())
          this.resourceProtocol({ action: "remove", ...entry });
      }
    }
    this.initialPackagesLoaded = true;
    // Bootstrap before announcing the load when the real window requests the
    // new lifecycle. Unit callers can still load metadata/resources alone and
    // explicitly initialize later.
    if (initialize) this.initializePackages();
    this.emitter.emit("did-load-initial-packages");
  }

  /**
   * @public
   * @status extended
   *
   * Initialize every enabled package before workspace state is restored.
   *
   * Initialization is deliberately synchronous and is the package-facing
   * bootstrap phase: packages may register deserializers, openers, commands,
   * lightweight UI hosts, and service facades here. Expensive work belongs in
   * an explicit package-owned ensure method and must not be started from this
   * phase. Keeping this separate from activation lets workspace restoration
   * use those registrations without making `activate()` responsible for
   * deserialization ordering.
   *
   * @category Package Lifecycle
   */
  initializePackages() {
    if (!this.initialPackagesLoaded || this.initialPackagesInitialized) return;
    if (this.initialPackagesInitializing) return;

    this.initialPackagesInitializing = true;
    try {
      const failed = (pack, error) => {
        pack.loadError = this.recordPackageStartupError(pack, pack.failLoad(error));
      };
      const packages = this.getLoadedPackagesForTypes(["lumine"]).filter(
        (pack) => !this.isPackageDisabled(pack.name) && !pack.loadError,
      );
      // Require every entrypoint before invoking any package initializer so a
      // bootstrap never depends on directory/activation order. Initializers
      // themselves remain the only phase allowed to publish package state.
      for (const pack of packages) {
        try {
          pack.measure("mainModuleLoadTime", () => pack.requireMainModule());
        } catch (error) {
          failed(pack, error);
        }
      }
      this.config.transact(() => {
        for (const pack of packages) {
          if (pack.loadError) continue;
          try {
            pack.initializeForExternalUse("initial package bootstrap");
          } catch (error) {
            failed(pack, error);
          }
        }
      });
      this.initialPackagesInitialized = true;
      this.emitter.emit("did-initialize-initial-packages");
    } finally {
      this.initialPackagesInitializing = false;
    }
  }

  loadPackage(nameOrPath) {
    if (path.basename(nameOrPath)[0].match(/^\./)) {
      // primarily to skip .git folder
      return null;
    }

    const pack = this.getLoadedPackage(nameOrPath);
    if (pack) {
      return pack;
    }

    const availablePackage = this.resolveAvailablePackage(nameOrPath);
    if (availablePackage) {
      return this.loadAvailablePackage(availablePackage);
    }

    console.warn(`Could not resolve '${nameOrPath}' to a package path`);
    return null;
  }

  // Make the loaded copy of `name` match the copy that currently owns the name
  // on disk. Loading a package is the point where its keymaps, menus, config
  // schema, and deserializers become visible, so only ever one copy of a name
  // is loaded — this is what swaps that copy when an install or an uninstall
  // changes who wins.
  //
  // * `name` - The `String` package name.
  // * `options` (optional) `Object`
  //   * `lifecycleState` State to restore when the old copy was already
  //     unloaded by an atomic file swap.
  //   * `packagePath` The physical directory changed by that swap.
  //
  // Returns a `Promise` that resolves with the loaded {@link Package}, or null when
  // no copy of the name is left on disk.
  async reconcilePackage(name, options = {}) {
    this.refreshPackageIndex(options.packagePath);

    const availablePackage = this.getAvailablePackage(name);
    const loadedPackage = this.getLoadedPackage(name);
    if (
      loadedPackage != null &&
      availablePackage != null &&
      loadedPackage.path === availablePackage.path
    ) {
      return loadedPackage;
    }

    const previousState = Object.hasOwn(options, "lifecycleState")
      ? options.lifecycleState
      : loadedPackage != null
        ? this.getPackageLifecycleState(name)
        : "loaded";
    if (loadedPackage != null) {
      await this.unloadPackage(name);
    }

    if (availablePackage == null) return null;

    const pack = this.loadAvailablePackage(availablePackage);
    if (pack == null) return null;

    return this.restorePackageLifecycle(pack, previousState);
  }

  async restorePackageLifecycle(pack, lifecycleState) {
    if (pack == null || this.isPackageDisabled(pack.name)) return pack;
    if (lifecycleState === "active" || lifecycleState === "activating") {
      if (pack.isTheme() && this.themeManager) {
        await this.themeManager.reconcilePackage(pack.name, lifecycleState);
      } else {
        await this.activatePackageInstance(pack, null, { type: "reconcile" });
      }
    }
    const virtualThemeNames = this.virtualThemeNamesByPackageName.get(pack.name);
    if (virtualThemeNames?.size > 0 && this.themeManager) {
      const configuredThemes = this.config.get(this.themeManager.getActiveThemesKeyPath());
      if (
        Array.isArray(configuredThemes) &&
        configuredThemes.some((name) => virtualThemeNames.has(name))
      ) {
        await this.themeManager.queueThemeSwitch();
      }
    }
    return pack;
  }

  loadAvailablePackage(availablePackage, disabledPackageNames, initialResources) {
    if (disabledPackageNames != null && disabledPackageNames.has(availablePackage.name)) {
      return null;
    }

    const loadedPackage = this.getLoadedPackage(availablePackage.name);
    if (loadedPackage != null) {
      return loadedPackage;
    }

    let metadata;
    try {
      metadata = this.loadPackageMetadata(availablePackage) || {};
    } catch (error) {
      this.handleMetadataError(error, availablePackage.path);
      return null;
    }

    // A multi-theme package (a `themes` array in package.json) additionally
    // registers one ThemePackage per declared theme. The container package
    // itself still loads normally below, so its `main`/`configSchema` apply.
    if (Array.isArray(metadata.themes) && metadata.themes.length > 0) {
      this.registerThemesFromPackage(availablePackage, metadata);
    }

    const options = {
      path: availablePackage.path,
      name: availablePackage.name,
      metadata,
      packageRootEntries: availablePackage.packageRootEntries,
      bundledPackage: availablePackage.isBundled,
      packageManager: this,
      config: this.config,
      styleManager: this.styleManager,
      commandRegistry: this.commandRegistry,
      keymapManager: this.keymapManager,
      notificationManager: this.notificationManager,
      grammarRegistry: this.grammarRegistry,
      themeManager: this.themeManager,
      menuManager: this.menuManager,
      contextMenuManager: this.contextMenuManager,
      deserializerManager: this.deserializerManager,
      viewRegistry: this.viewRegistry,
    };

    const pack = metadata.theme ? new ThemePackage(options) : new Package(options);
    this.publishPackageResource(pack);
    try {
      pack.load(initialResources);
    } catch (error) {
      this.unpublishPackageResource(pack);
      throw error;
    }
    this.loadedPackages[pack.name] = pack;
    this.registerPackageLifecycle(pack);
    this.registerThemePacksFromPackage(pack);
    this.emitter.emit("did-load-package", pack);
    return pack;
  }

  // Only the startup inventory has a complete list of winners. A single
  // synchronous IPC publishes those roots before the first load callback.
  // Dynamic loads and virtual themes still acquire their own individual routes.
  #reserveInitialResources(availablePackages, disabled) {
    if (!this.resourceProtocol) return;
    const reservations = new Map();
    for (const pack of availablePackages) {
      if (pack.error || disabled.has(pack.name) || this.getLoadedPackage(pack.name)) continue;
      reservations.set(pack.name, { name: pack.name, root: pack.path, owner: randomUUID() });
    }
    if (reservations.size)
      this.resourceProtocol({ action: "add-batch", entries: [...reservations.values()] });
    return reservations;
  }

  // Publish the selected loaded generation before package bootstrap can start
  // any resource requests. The synchronous lifecycle boundary is intentional:
  // loadPackage remains synchronous, while resource requests never use sync IPC.
  publishPackageResource(pack) {
    if (!this.resourceProtocol) return;
    // A reentrant load can claim a winner early. Never reuse the same
    // token for another generation or for a different root with that name.
    const reserved = this.#initialRoutes?.get(pack.name);
    if (reserved && reserved.root === pack.path) {
      this.#initialRoutes.delete(pack.name);
      pack.resourceProtocolOwner = reserved.owner;
      return;
    }
    pack.resourceProtocolOwner = randomUUID();
    this.resourceProtocol({
      action: "add",
      name: pack.name,
      root: pack.path,
      owner: pack.resourceProtocolOwner,
    });
    if (reserved) this.#initialRoutes.delete(pack.name);
  }

  unpublishPackageResource(pack) {
    if (!this.resourceProtocol || !pack.resourceProtocolOwner) return;
    this.resourceProtocol({
      action: "remove",
      name: pack.name,
      root: pack.path,
      owner: pack.resourceProtocolOwner,
    });
    pack.resourceProtocolOwner = null;
  }

  // Register declarative light/dark theme packs from a package manifest.
  // Registrations are tied to the containing package's lifecycle; virtual
  // themes created from its `themes` array do not inherit these definitions.
  registerThemePacksFromPackage(pack) {
    if (
      !this.themeManager ||
      this.themePackRegistrationsByPackageName.has(pack.name) ||
      !Array.isArray(pack.metadata.themePacks)
    ) {
      return;
    }

    const registrations = new CompositeDisposable();
    let registrationCount = 0;
    for (const themePack of pack.metadata.themePacks) {
      try {
        registrations.add(this.themeManager.registerThemePack(themePack));
        registrationCount++;
      } catch (error) {
        console.warn(
          `Ignoring an invalid theme pack in the '${pack.name}' package: ${error.message}`,
        );
      }
    }

    if (registrationCount > 0) {
      this.themePackRegistrationsByPackageName.set(pack.name, registrations);
    } else {
      registrations.dispose();
    }
  }

  unregisterThemePacksForPackage(packageName) {
    const registrations = this.themePackRegistrationsByPackageName.get(packageName);
    if (!registrations) return;
    this.themePackRegistrationsByPackageName.delete(packageName);
    registrations.dispose();
  }

  // Register one virtual ThemePackage per entry of a `themes` array. Each
  // entry has a `name`, a `theme` type ("ui" or "syntax"), and optionally a
  // `styles` directory relative to the package root (defaults to
  // `styles/<theme name>`). `extends` accepts a package-qualified glob string
  // or an ordered list of them (`package-name::styles/**/*.css`); matching
  // styles load first, followed by this theme's override styles. The
  // containing package is loaded separately as a normal package (see
  // loadAvailablePackage).
  registerThemesFromPackage(availablePackage, metadata) {
    const virtualThemeNames = new Set();
    for (const entry of metadata.themes) {
      if (!entry || typeof entry.name !== "string" || !entry.theme) {
        console.warn(
          `Ignoring an invalid entry in the 'themes' of the '${availablePackage.name}' package.`,
        );
        continue;
      }

      // A real package owning the name always beats a virtual theme, wherever
      // that package lives.
      if (
        this.getLoadedPackage(entry.name) != null ||
        this.getAvailablePackage(entry.name) != null
      ) {
        continue;
      }

      const themeMetadata = { ...metadata, name: entry.name, theme: entry.theme };
      delete themeMetadata.themes;
      delete themeMetadata.themePacks;
      delete themeMetadata.main;
      delete themeMetadata.configSchema;

      // `styles` may be a single directory or an ordered list (shared
      // directories first, the theme's own directory last).
      const stylesDirs = Array.isArray(entry.styles)
        ? entry.styles
        : [entry.styles ?? path.join("styles", entry.name)];
      const styleExtensions = this.resolveThemeStyleExtensions(entry.extends, availablePackage);

      const pack = new ThemePackage({
        path: availablePackage.path,
        name: entry.name,
        metadata: themeMetadata,
        themeStyleExtensions: styleExtensions,
        themeStylesDirectories: stylesDirs.map((dir) => path.join(availablePackage.path, dir)),
        bundledPackage: availablePackage.isBundled,
        packageManager: this,
        config: this.config,
        styleManager: this.styleManager,
        commandRegistry: this.commandRegistry,
        keymapManager: this.keymapManager,
        notificationManager: this.notificationManager,
        grammarRegistry: this.grammarRegistry,
        themeManager: this.themeManager,
        menuManager: this.menuManager,
        contextMenuManager: this.contextMenuManager,
        deserializerManager: this.deserializerManager,
        viewRegistry: this.viewRegistry,
      });
      this.publishPackageResource(pack);
      pack.load();
      this.loadedPackages[pack.name] = pack;
      this.registerPackageLifecycle(pack);
      virtualThemeNames.add(pack.name);
      this.virtualThemeOwnerByName.set(pack.name, availablePackage.name);
      this.emitter.emit("did-load-package", pack);
    }
    if (virtualThemeNames.size > 0) {
      this.virtualThemeNamesByPackageName.set(availablePackage.name, virtualThemeNames);
    }
  }

  resolveThemeStyleExtensions(extensions, availablePackage) {
    if (extensions == null) return [];

    const references = Array.isArray(extensions) ? extensions : [extensions];
    const stylesheetGlobs = [];

    for (const reference of references) {
      if (typeof reference !== "string") {
        console.warn(`Ignoring an invalid theme extension in '${availablePackage.name}'.`);
        continue;
      }

      const separatorIndex = reference.indexOf("::");
      const packageName = reference.slice(0, separatorIndex);
      const pattern = reference.slice(separatorIndex + 2).replaceAll("\\", "/");
      if (
        separatorIndex <= 0 ||
        pattern.length === 0 ||
        path.posix.isAbsolute(pattern) ||
        /^[A-Za-z]:/.test(pattern) ||
        pattern.split("/").includes("..")
      ) {
        console.warn(
          `Ignoring invalid theme extension '${reference}' in '${availablePackage.name}'.`,
        );
        continue;
      }

      const packagePath =
        packageName === availablePackage.name
          ? availablePackage.path
          : this.resolvePackagePath(packageName);
      if (!packagePath) {
        console.warn(
          `Ignoring theme extension from missing package '${packageName}' in '${availablePackage.name}'.`,
        );
        continue;
      }

      stylesheetGlobs.push({
        packagePath,
        pattern,
        watchDirectory: this.getThemeExtensionWatchDirectory(packagePath, pattern),
      });
    }

    return stylesheetGlobs;
  }

  getThemeExtensionWatchDirectory(packagePath, pattern) {
    const segments = pattern.split("/");
    const firstGlobSegment = segments.findIndex((segment) => /[*?[\]{}()]/.test(segment));
    const staticSegments =
      firstGlobSegment === -1 ? segments.slice(0, -1) : segments.slice(0, firstGlobSegment);
    return path.join(packagePath, ...staticSegments);
  }

  async unloadPackages({ serialize = true } = {}) {
    const results = await Promise.allSettled(
      Object.keys(this.loadedPackages).map((name) => this.unloadPackage(name, { serialize })),
    );
    const failures = [];
    for (const result of results) {
      if (result.status === "rejected") appendLifecycleError(failures, result.reason);
    }
    throwLifecycleErrors(failures, "Packages failed to unload cleanly");
    return results.map((result) => result.value);
  }

  /**
   * @public
   * @status public
   *
   * Atomically deactivate and unload a package in any lifecycle state. The
   * current generation is stopped before the loaded instance is removed.
   *
   * @param {String} name - Package name.
   * @param {Object} [options] - Teardown options.
   * @param {Boolean} [options.serialize=true] - Serialize an active package before teardown. Defaults to true.
   * @param {Boolean} [options.preserveModuleCache=false] - Preserve module identities for restart-required package updates and rollback.
   * @returns {Promise<Package>} Resolves with the unloaded package after teardown.
   * @category Package Lifecycle
   */
  unloadPackage(name, { serialize = true, preserveModuleCache = false } = {}) {
    const pack = this.getLoadedPackage(name);
    if (!pack) return Promise.reject(new Error(`No loaded package for name '${name}'`));
    // Packages that register browser custom elements cannot safely swap their
    // constructors in a live document. Keep their module identities across an
    // unload; Settings View already requests this explicitly for updates, and
    // the manifest flag must protect every other unload path as well.
    preserveModuleCache ||= pack.metadata?.requiresRestartOnUpdate === true;
    const record = this.packageLifecycles.get(pack.name);
    if (!record || record.pack !== pack) {
      return Promise.reject(new Error(`No lifecycle record for loaded package '${name}'`));
    }
    if (record.unloadPromise) return record.unloadPromise;

    // Withdrawing a provider can synchronously ask to unload its owner again.
    // All callers must observe the same result, including teardown failures.
    const completion = Promise.withResolvers();
    completion.promise.catch(() => {});
    record.unloadPromise = completion.promise;
    record.unloadRequested = true;
    record.generation++;
    this.unloadPackageGeneration(record, { serialize, preserveModuleCache }).then(
      completion.resolve,
      completion.reject,
    );
    return completion.promise;
  }

  async unloadPackageGeneration(record, options) {
    const { pack } = record;
    const failures = [];
    captureLifecycleError(failures, () => this.unpublishPackageResource(pack));
    // Cancel load-scope callbacks immediately. Resource discovery and service
    // teardown can finish independently, even when either one fails.
    const loading = awaitLifecycleCleanup(failures, () => pack.prepareToUnload());
    await awaitLifecycleCleanup(failures, () =>
      this.deactivatePackage(pack.name, { serialize: options.serialize }),
    );
    await loading;
    await awaitLifecycleCleanup(failures, () => this.finishUnloadPackageTree(record, options));
    throwLifecycleErrors(failures, `Package '${pack.name}' failed to unload cleanly`);
    return pack;
  }

  async finishUnloadPackageTree(record, { serialize, preserveModuleCache }) {
    const ownedThemeNames = [...(this.virtualThemeNamesByPackageName.get(record.pack.name) || [])];
    const errors = [];
    const results = await Promise.allSettled(
      ownedThemeNames.map((name) => {
        if (!this.isPackageLoaded(name)) return null;
        return this.unloadPackage(name, { serialize, preserveModuleCache });
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") appendLifecycleError(errors, result.reason);
    }

    let pack;
    try {
      pack = this.finishUnloadPackage(record, { preserveModuleCache });
    } catch (error) {
      appendLifecycleError(errors, error);
    }
    throwLifecycleErrors(errors, `Package '${record.pack.name}' failed to unload cleanly`);
    return pack;
  }

  finishUnloadPackage(record, { preserveModuleCache = false } = {}) {
    const { pack } = record;
    if (this.packageLifecycles.get(pack.name) !== record) return pack;
    const failures = [];
    captureLifecycleError(failures, () => {
      if (pack.isTheme()) this.themeManager?.removeActiveThemeClasses([pack]);
    });
    captureLifecycleError(failures, () => this.unregisterThemePacksForPackage(pack.name));
    captureLifecycleError(failures, () => pack.unload({ preserveModuleCache }));
    captureLifecycleError(failures, () => {
      const ownerName = this.virtualThemeOwnerByName.get(pack.name);
      if (ownerName) {
        this.virtualThemeOwnerByName.delete(pack.name);
        const names = this.virtualThemeNamesByPackageName.get(ownerName);
        names?.delete(pack.name);
        if (names?.size === 0) this.virtualThemeNamesByPackageName.delete(ownerName);
      }
      this.virtualThemeNamesByPackageName.delete(pack.name);
      if (this.activePackages[pack.name] === pack) delete this.activePackages[pack.name];
      if (this.loadedPackages[pack.name] === pack) delete this.loadedPackages[pack.name];
      if (this.packageLifecycles.get(pack.name) === record)
        this.packageLifecycles.delete(pack.name);
      record.generation++;
      this.setPackageLifecycleState(record, "unloaded");
    });
    captureLifecycleError(failures, () => this.emitter.emit("did-unload-package", pack));
    throwLifecycleErrors(failures, `Package '${pack.name}' failed to unload cleanly`);
    return pack;
  }

  // Activate all the packages that should be activated.
  activate() {
    if (this.activatePromise) return this.activatePromise;
    const activationStartTime = window.performance.now();
    this.initialPackagesActivationTime = null;
    const shellReadiness = [];
    const packagesReadiness = [];
    for (let [activator, types] of this.packageActivators) {
      const packages = this.getLoadedPackagesForTypes(types);
      if (activator === this) {
        packagesReadiness.push(...[].concat(this.activatePackages(packages, shellReadiness)));
      } else {
        shellReadiness.push(...[].concat(activator.activatePackages(packages)));
      }
    }
    this.initialShellReady = Promise.all(shellReadiness);
    const activation = Promise.all([this.initialShellReady, ...packagesReadiness])
      .then(() => {
        if (this.activatePromise !== activation) return;
        this.initialPackagesActivationTime = Math.round(
          window.performance.now() - activationStartTime,
        );
        this.initialPackagesActivated = true;
        this.emitter.emit("did-activate-initial-packages");
        ModuleLoader.saveStartupChecks();
      })
      .finally(() => {
        if (this.activatePromise === activation) this.activatePromise = null;
      });
    this.activatePromise = activation;
    return activation;
  }

  registerURIHandlerForPackage(packageName, handler) {
    return this.uriHandlerRegistry.registerHostHandler(packageName, handler);
  }

  /**
   * @public
   * @status public
   *
   * Check whether a compatible service has already been published. Service
   * lookup never activates a provider; providers are ordinary active packages.
   *
   * @param {String} keyPath - Exact service name.
   * @param {String} versionRange - Semantic version range required by the caller.
   * @returns {Promise<Boolean>} Whether a compatible non-null service is published.
   * @category Services
   */
  async requestService(keyPath, versionRange) {
    return this.serviceHub.hasProvider(keyPath, versionRange);
  }

  // another type of package manager can handle other package types.
  // See ThemeManager
  registerPackageActivator(activator, types) {
    this.packageActivators.push([activator, types]);
  }

  activatePackages(packages, shellReadiness) {
    const enabled = packages.filter(
      (pack) => !pack.loadError && !this.isPackageDisabled(pack.name),
    );
    const pending = [];
    // Keep changes to default settings batched. Grammar discovery has a
    // separate completion boundary and need not keep the config batch open.
    const settings = this.config.transactAsync(() => {
      for (const pack of enabled) {
        let readiness;
        try {
          readiness = this.startPackage(pack.name);
        } catch (error) {
          readiness = Promise.reject(error);
        }
        pending.push(
          Promise.resolve(readiness).catch((error) => {
            const failure = this.recordPackageStartupError(pack, error);
            if (!pack.mainActivated) pack.activationError = failure;
            throw failure;
          }),
        );
      }
      return Promise.allSettled(enabled.map((pack) => pack.settingsPromise));
    });
    shellReadiness?.push(settings);
    this.observeDisabledPackages();
    this.observePackagesWithKeymapsDisabled();
    return [settings, Promise.allSettled(pending)];
  }

  /**
   * @public
   * @status public
   *
   * Start a package according to its manifest. The synchronous facade is
   * published during the call; the returned promise also settles after core
   * grammar/settings resources finish loading. Expensive feature work remains
   * package-owned and lazy.
   *
   * @param {String} name - Package name or path.
   * @returns {Promise<Package>} The started package. This never waits for a future trigger.
   * @category Package Lifecycle
   */
  startPackage(name) {
    if (this.isPackageDisabled(name)) {
      return Promise.reject(new Error(`Cannot start disabled package '${name}'`));
    }

    let pack;
    try {
      pack = this.loadPackage(name);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!pack) {
      return Promise.reject(new Error(`Failed to load package '${name}'`));
    }
    if (pack.loadError) return Promise.reject(pack.loadError);
    this.registerThemePacksFromPackage(pack);

    return this.activatePackageInstance(pack, null, { type: "start" });
  }

  /**
   * @public
   * @status public
   *
   * Fully activate a package and wait for its main module and services to be ready.
   * Concurrent requests share one activation. Deactivation while activating
   * rejects with an error whose code is `PACKAGE_ACTIVATION_CANCELLED`.
   *
   * @param {String} name - Package name or path.
   * @returns {Promise<Package>} The active package.
   * @category Package Lifecycle
   */
  activatePackage(name) {
    if (this.isPackageDisabled(name)) {
      return Promise.reject(new Error(`Cannot activate disabled package '${name}'`));
    }
    let pack;
    try {
      pack = this.loadPackage(name);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!pack) return Promise.reject(new Error(`Failed to load package '${name}'`));
    this.registerThemePacksFromPackage(pack);
    return this.activatePackageInstance(pack, null, { type: "explicit" });
  }

  activatePackageInstance(pack, generation = null, cause = { type: "internal" }) {
    return activatePackageInstance(this, pack, generation, cause);
  }

  recordPackageStartupError(pack, error) {
    const failures = [error];
    captureLifecycleError(failures, () => this.reportPackageActivationError(pack, error));
    const failure = combineLifecycleErrors(
      failures,
      `Package '${pack.name}' startup reporting failed`,
    );
    markLifecycleErrorReported(failure);
    if (failure !== error) console.error(failure);
    return failure;
  }

  reportPackageActivationError(pack, error) {
    if (error?.code === "PACKAGE_ACTIVATION_CANCELLED" || isLifecycleErrorReported(error)) {
      return;
    }
    try {
      const kind = pack.getType() === "theme" ? "theme" : "package";
      pack.handleError(`Failed to activate the ${pack.name} ${kind}`, error);
    } catch (reportError) {
      // Spec mode intentionally throws from handleError; activation still
      // rejects with the original failure after lifecycle rollback.
      if (!Object.is(reportError, error)) throw reportError;
    }
    markLifecycleErrorReported(error);
  }

  serializeSessionState() {
    for (const pack of this.getLoadedPackages()) {
      if (pack.mainInitialized) this.serializePackageSessionState(pack);
    }
    return cloneSessionSnapshot(this.documentStates);
  }

  serializePackageSessionState(pack) {
    if (typeof pack.serializeSessionState === "function") {
      const state = pack.serializeSessionState();
      if (state !== undefined) this.setDocumentState(pack.name, cloneSessionSnapshot(state));
    }
  }

  // Deactivate all packages.
  //
  // * `options` (optional) `Object`
  //   * `timeout` (optional) `Number` of milliseconds to wait for any one
  //     package. Omit to wait indefinitely.
  //
  // Deactivation runs on the unload path, where the main process is waiting on
  // the reply before it may reload or close the window. A package that never
  // settles would hold that open for good, and a package that rejects would
  // refuse the unload on everyone else's behalf, so on that path each one is
  // bounded and contained. Whatever a straggler is still doing is left to the
  // window going away.
  async deactivatePackages({ timeout } = {}) {
    const abandoned = [];
    const deactivate = () =>
      this.config.transactAsync(() =>
        Promise.all(
          this.getLoadedPackages().map(async (pack) => {
            const deactivation = this.deactivatePackage(pack.name, { serialize: false }).catch(
              (error) => {
                console.error(`Error deactivating package '${pack.name}'`, error);
              },
            );
            if (timeout == null) return deactivation;
            if (!(await settlesWithin(deactivation, timeout))) abandoned.push(pack.name);
          }),
        ),
      );
    // Removing each package's menus and keymaps changes one shared template.
    // Publish it once after config observers have settled, including failures.
    await (this.menuManager ? this.menuManager.transactAsync(deactivate) : deactivate());
    if (abandoned.length > 0) {
      console.warn(`Stopped waiting for ${abandoned.join(", ")} to deactivate after ${timeout}ms`);
    }
    this.unobserveDisabledPackages();
    this.unobservePackagesWithKeymapsDisabled();
  }

  /**
   * @public
   * @status public
   *
   * Deactivate a loaded package and await its teardown before it reaches the
   * loaded state again.
   *
   * @param {String} name - Package name.
   * @param {Object} [options] - Teardown options.
   * @param {Boolean} [options.serialize=true] - Serialize an active package before teardown. Defaults to true.
   * @returns {Promise<void>} Resolves when the package reaches `loaded`.
   * @category Package Lifecycle
   */
  deactivatePackage(name, options = {}) {
    return deactivatePackage(this, name, options);
  }

  handleMetadataError(error, packagePath) {
    const metadataPath = path.join(packagePath, "package.json");
    const detail = `${error.message} in ${metadataPath}`;
    const stack = `${error.stack}\n  at ${metadataPath}:1:1`;
    const message = `Failed to load the ${path.basename(packagePath)} package`;
    this.notificationManager.addError(message, {
      stack,
      detail,
      packageName: path.basename(packagePath),
      dismissable: true,
    });
  }

  uninstallDirectory(directory) {
    const symlinkPromise = new Promise((resolve) =>
      fs.isSymbolicLink(directory, (isSymLink) => resolve(isSymLink)),
    );
    const dirPromise = new Promise((resolve) =>
      fs.isDirectory(directory, (isDir) => resolve(isDir)),
    );

    return Promise.all([symlinkPromise, dirPromise]).then((values) => {
      const [isSymLink, isDir] = values;
      if (!isSymLink && isDir) {
        return fs.remove(directory, function () {});
      }
    });
  }

  reloadActivePackageStyleSheets() {
    for (const pack of this.getActivePackages()) {
      if (pack.getType() !== "theme" && typeof pack.reloadStylesheets === "function") {
        pack.reloadStylesheets();
      }
    }
  }

  isBundledPackagePath(packagePath) {
    return this.inventory.isBundledPackagePath(packagePath);
  }

  loadPackageMetadata(packagePathOrAvailablePackage, ignoreErrors = false) {
    return this.inventory.loadPackageMetadata(packagePathOrAvailablePackage, ignoreErrors);
  }
};
