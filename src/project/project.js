const path = require("path");

const fs = require("@lumine-code/fs-plus");
const { Emitter, Disposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../buffer/text-buffer");
const ProjectBufferIndex = require("./buffer-index");
const { BufferLoad, BufferOpening } = require("./buffer-load");
const waitWithSignal = require("../base/wait-with-signal");
const ProjectWrites = require("./writes");
const { watchDirectory } = require("../platform/file-watch/file-watch");

const DefaultDirectoryProvider = require("./default-directory-provider");
const DirectoryLookup = require("./directory-lookup");
const Model = require("../base/model");
const { compile: compileIgnoredNames, merge: mergeIgnoredNames } = require("./ignored-names");

/**
 * @public
 * @status extended
 *
 * Represents a project that's opened in Lumine.
 *
 * An instance of this class is always available as the `lumine.project` global.
 */
module.exports = class Project extends Model {
  /**
   * @category Construction and Destruction
   */

  constructor({
    notificationManager,
    packageManager,
    config,
    applicationDelegate,
    grammarRegistry,
    repositoryRegistry,
    restoreState,
    fileWatchClient,
  }) {
    super();
    this.notificationManager = notificationManager;
    this.fileWatchClient = fileWatchClient;
    this.applicationDelegate = applicationDelegate;
    this.grammarRegistry = grammarRegistry;
    this.packageManager = packageManager;
    this.config = config;
    // Built on first request; see {@link #fileIndexOrBuild}.
    this.fileIndex = null;
    // Supplied by the environment, which is the only thing that can reach the
    // window state store and the workspace. See {@link #setState}.
    this.restoreState = restoreState;

    this.emitter = new Emitter();
    this.bufferIndex = new ProjectBufferIndex();
    this.writes = new ProjectWrites();
    this.rootDirectories = [];
    this.directoryProviders = [];
    this.defaultDirectoryProvider = new DefaultDirectoryProvider();
    if (!repositoryRegistry) throw new Error("Project requires a RepositoryRegistry");
    this.repositoryRegistry = repositoryRegistry;
    this.repositoryDiscovery = repositoryRegistry.createDiscovery({
      isAvailable: () => !this.isDestroyed(),
    });
    this.loadPromisesByPath = Object.create(null);
    this.watchersByPath = new Map();
    this.retiredBufferIDs = new Set();
    this.retiredBufferPaths = new Set();
    this.restoredBufferAliases = new Map();
    this.repositoryRegistry.attachProject(this);
    this.consumeServices(packageManager);
  }

  cancelBufferLoads() {
    const loads = this.loadPromisesByPath;
    this.loadPromisesByPath = Object.create(null);
    for (const load of Object.values(loads)) load.cancel();
  }

  destroyed() {
    this.cancelBufferLoads();
    for (const buffer of this.buffers) {
      buffer.destroy();
    }
    this.buffers = [];
    this.restoredBufferAliases.clear();
    this.repositoryRegistry.detachProject(this);
    this.clearRepositoryPathCache({ invalidateProviders: true });
    this.destroyFileIndex();
    this.disposeFileWatchers();
    this.rootDirectories = [];
  }

  disposeFileWatchers() {
    this.directoryLookup = null;
    const previous = this.watchersByPath;
    this.watchersByPath = new Map();
    for (const { handle } of previous.values()) handle?.dispose();
  }

  reset(packageManager) {
    this.cancelBufferLoads();
    // Reset is the test environment's reusable lifecycle boundary. A project
    // destroyed by a preceding spec must become destroyable again; otherwise
    // every later destroy is a no-op and any watchers created after the reset
    // outlive their owner.
    this.alive = true;

    // Dropped rather than re-attached: a window that used the index once and was
    // then reset is back to paying nothing for it, and there is no long-lived
    // subscription to go stale against the emitter replaced below — the next
    // request rebuilds against the new one.
    this.destroyFileIndex();

    this.emitter.dispose();
    this.emitter = new Emitter();

    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
    this.clearRepositoryPathCache({ invalidateProviders: true });
    // Destroying detached this project from the repository registry, so
    // re-attach before any root or buffer bookkeeping runs (attaching also
    // resets the registry's project subscriptions against the fresh emitter).
    if (!this.repositoryRegistry.destroyed) this.repositoryRegistry.attachProject(this);
    this.setPaths([]);
    this.retiredBufferIDs = new Set();
    this.retiredBufferPaths = new Set();
    this.restoredBufferAliases = new Map();
    this.consumeServices(packageManager);
  }

  destroyUnretainedBuffers() {
    for (let buffer of this.getBuffers()) {
      if (!buffer.isRetained()) buffer.destroy();
    }
  }

  // Layers the contents of a project's file's config
  // on top of the current global config.
  replace(projectSpecification) {
    if (projectSpecification == null) {
      lumine.config.clearProjectSettings();
      this.setPaths([]);
    } else {
      if (projectSpecification.originPath == null) {
        return;
      }

      // If no path is specified, set to directory of originPath.
      if (!Array.isArray(projectSpecification.paths)) {
        projectSpecification.paths = [path.dirname(projectSpecification.originPath)];
      }
      lumine.config.resetProjectSettings(
        projectSpecification.config,
        projectSpecification.originPath,
      );
      this.setPaths(projectSpecification.paths);
    }
    this.emitter.emit("did-replace", projectSpecification);
  }

  onDidReplace(callback) {
    return this.emitter.on("did-replace", callback);
  }

  /**
   * @category Serialization
   */

  async deserialize(state, _deserializers, options = {}, assertCurrent = () => {}) {
    const { preserveRetainedBuffers = false } = options;
    const loads = this.loadPromisesByPath;
    let cancelled = false;
    const checkCurrent = () => {
      try {
        assertCurrent();
        if (!this.isAlive() || this.loadPromisesByPath !== loads) {
          throw Object.assign(new Error("Project restoration was cancelled"), {
            code: "ABORT_ERR",
          });
        }
      } catch (error) {
        cancelled = true;
        throw error;
      }
    };
    checkCurrent();

    // Buffer reads can finish after reset replaces this bookkeeping. Keep each
    // restoration's metadata local until its buffers can be adopted together.
    const retiredBufferIDs = new Set();
    const retiredBufferPaths = new Set();
    const restoredBufferAliases = new Map();
    const retainedBuffers = new Set(
      preserveRetainedBuffers ? this.buffers.filter((buffer) => buffer.isRetained()) : [],
    );
    const ownedBuffers = new Set();
    const cleanupFailures = [];
    const disposeOwnedBuffer = (buffer) => {
      ownedBuffers.delete(buffer);
      try {
        buffer.destroy();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    let abandoned = false;
    let adopted = false;

    const handleBufferState = (bufferState) => {
      // Docks remain in this window when only the center follows the project.
      // Their live buffers take precedence over copies from the saved session.
      const retained = this.bufferIndex.retainedFor(bufferState, retainedBuffers);
      if (retained) {
        restoredBufferAliases.set(bufferState.id, { buffer: retained, state: bufferState });
        return Promise.resolve(retained);
      }
      // Use a little guilty knowledge of the way TextBuffers are serialized.
      // This allows TextBuffers that have never been saved (but have filePaths) to be deserialized, but prevents
      // clean TextBuffers backed by files that have been deleted from being
      // restored. Dirty buffers are retained as `removed` so their text can be
      // recovered.
      bufferState.mustExist =
        bufferState.fileState === "unmodified" && bufferState.digestWhenLastPersisted !== false;

      return TextBuffer.deserialize({
        ...bufferState,
        fileWatchClient: this.fileWatchClient,
      }).then(
        (buffer) => {
          // Unsupported serialized versions intentionally produce no buffer.
          if (!buffer) {
            if (!abandoned && !cancelled) checkCurrent();
            return buffer;
          }
          // Another read may have cancelled the aggregate before this one
          // finishes. Such a buffer never belonged to the current project.
          if (abandoned || cancelled) {
            disposeOwnedBuffer(buffer);
            return null;
          }
          ownedBuffers.add(buffer);
          checkCurrent();
          return buffer;
        },
        () => {
          if (abandoned || cancelled) return null;
          checkCurrent();
          retiredBufferIDs.add(bufferState.id);
          retiredBufferPaths.add(bufferState.filePath);
          return null;
        },
      );
    };

    const bufferPromises = [];
    try {
      for (let bufferState of state.buffers) {
        checkCurrent();
        bufferPromises.push(handleBufferState(bufferState));
      }
      const buffers = await Promise.all(bufferPromises);
      // Disk reads can run during startup resource discovery. Choose the
      // language once, after every installed grammar and setting can compete.
      const startup = ownedBuffers.size > 0 && this.packageManager.getPendingInitialActivation();
      if (startup) await startup;
      checkCurrent();
      this.retiredBufferIDs = retiredBufferIDs;
      this.retiredBufferPaths = retiredBufferPaths;
      this.restoredBufferAliases = restoredBufferAliases;
      this.buffers = [...retainedBuffers, ...buffers];
      adopted = true;
      for (const buffer of this.buffers) {
        if (retainedBuffers.has(buffer)) continue;
        checkCurrent();
        this.initializeBuffer(buffer, true, checkCurrent);
      }
      checkCurrent();
      this.setPaths(state.paths || [], { mustExist: true, exact: true });
      checkCurrent();
    } catch (error) {
      if (cancelled || !adopted) {
        abandoned = true;
        for (const buffer of ownedBuffers) disposeOwnedBuffer(buffer);
        // Every started read still owns its eventual result. Observe late
        // completions and their cleanup before this aggregate releases ownership.
        await Promise.allSettled(bufferPromises);
        for (const buffer of ownedBuffers) disposeOwnedBuffer(buffer);
        if (cleanupFailures.length > 0) {
          throw new AggregateError(
            [error, ...cleanupFailures],
            "Unable to cancel project restoration and dispose its buffers",
            { cause: error },
          );
        }
      }
      throw error;
    } finally {
      ownedBuffers.clear();
    }
  }

  serialize({ retainTextSnapshots = false } = {}) {
    return {
      deserializer: "Project",
      paths: this.getPaths(),
      buffers: this.buffers
        .filter((buffer) => buffer.isRetained())
        .map((buffer) =>
          buffer.serialize({
            // Session documents refer to persistent layers by ID, including
            // in autosaves used after an unexpected shutdown.
            markerLayers: true,
            history: true,
            textSnapshots: retainTextSnapshots,
          }),
        )
        .filter(Boolean),
    };
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status extended
   *
   * Invoke the callback before a confirmed project session replacement tears
   * down its outgoing center or rebinds package workspace storage.
   * Cancel project-bound asynchronous work here while outgoing paths and
   * storage still agree. The callback runs synchronously and cannot veto the
   * transition. A later failure may restore the outgoing project.
   * Direct root edits through {@link #setPaths} emit only {@link #onDidChangePaths}.
   *
   * @param {Function} callback - Called before replacing the project session.
   * @param {Array<String>} callback.projectPaths - Readonly incoming project paths.
   * @returns {Disposable} The event subscription.
   */
  onWillChangeState(callback) {
    return this.emitter.on("will-change-state", callback);
  }

  /** @private */
  emitWillChangeState(projectPaths) {
    this.emitter.emit("will-change-state", Object.freeze(projectPaths.slice()));
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the project paths change.
   *
   * @param {Function} callback - to be called after the project paths change.
   * @param {Array<String>} callback.projectPaths - An `Array` of `String` project paths.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangePaths(callback) {
    return this.emitter.on("did-change-paths", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a text buffer is added to the
   * project.
   *
   * @param {Function} callback - to be called when a text buffer is added.
   * @param {TextBuffer} callback.buffer - A {@link TextBuffer} item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddBuffer(callback) {
    return this.emitter.on("did-add-buffer", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with all current and future text
   * buffers in the project.
   *
   * @param {Function} callback - to be called with current and future text buffers.
   * @param {TextBuffer} callback.buffer - A {@link TextBuffer} item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeBuffers(callback) {
    for (let buffer of this.getBuffers()) {
      callback(buffer);
    }
    return this.onDidAddBuffer(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke a callback when a filesystem change occurs within any open
   * project path.
   *
   * ```js
   * const disposable = lumine.project.onDidChangeFiles(events => {
   *   for (const event of events) {
   *     // "created", "updated", or "deleted"
   *     console.log(`Event action: ${event.action}`)
   *
   *     // absolute path to the filesystem entry that was touched
   *     console.log(`Event path: ${event.path}`)
   *   }
   * })
   *
   * disposable.dispose()
   * ```
   *
   * Project roots are watched recursively, and the recursive backend reports a
   * move as a `"deleted"` followed by a `"created"` — it never emits
   * `"renamed"` and never sets `oldPath`. Handle the move as the two events it
   * arrives as; a `"renamed"` branch written against this method is dead code.
   * File and directory subscriptions retain their originally requested paths.
   *
   * Paths are absolute and spelled the way the root was registered, matching
   * {@link #getPaths} and {@link #relativizePath}, so an event path can be
   * compared against a stored one directly.
   *
   * To watch paths outside of open projects, use the `watchDirectory` function instead; see {@link FileWatchHandle}.
   *
   * When writing tests against functionality that uses this method, be sure to wait for the
   * `Promise` returned by {@link #getWatcherPromise} before manipulating the filesystem to ensure that
   * the watcher is receiving events.
   *
   * @param {Function} callback - to be called with batches of filesystem events reported by the operating system.
   * @param {Array<Object>} callback.events - An `Array` of objects that describe a batch of filesystem events.
   * @param {String} callback.events.action - describing the filesystem action that occurred. One of `"created"`, `"updated"`, or `"deleted"`.
   * @param {String} callback.events.path - containing the absolute path to the filesystem entry that was acted upon.
   * @returns {Disposable} to manage this event subscription.
   */
  onDidChangeFiles(callback) {
    return this.emitter.on("did-change-files", callback);
  }

  /**
   * @public
   * @status public
   *
   * Observe restored filesystem observation after a gap. Consumers must reread
   * the affected roots; changes made during the gap are not replayed.
   *
   * @param {Function} callback - Receives rootPaths, reason and generation.
   * @returns {Disposable} The event subscription.
   */
  onDidInvalidateFiles(callback) {
    return this.emitter.on("did-invalidate-files", callback);
  }

  /**
   * @category Accessing Git Repositories
   */

  /**
   * @public
   * @status public
   *
   * Get the repository for a given directory asynchronously.
   *
   * @param {Directory} directory - for which to get a {@link GitRepository}.
   * @returns {Promise<GitRepository|null>} The containing repository, or `null` when none is found.
   */
  repositoryForDirectory(directory) {
    return this.repositoryRegistry.resolveForPath(directory?.getPath?.());
  }

  /**
   * @public
   * @status public
   *
   * Get the repository that contains a given file or directory path
   * asynchronously.
   *
   * This is a convenience over {@link #repositoryForDirectory} for callers that have
   * a path `String` rather than a `Directory`. Providers receive the path
   * directly and perform discovery asynchronously.
   *
   * @param {String} filePath - path of a file or directory.
   * @param {Object} [options] - Resolution options.
   * @param {Boolean} [options.refresh=true] - Re-run providers instead of using an exact-path discovery cache entry.
   * @returns {Promise<GitRepository|null>} The containing repository, or `null` when none is found.
   */
  repositoryForPath(filePath, options = {}) {
    if (!filePath) return Promise.resolve(null);
    return this.repositoryRegistry.resolveForPath(filePath, options);
  }

  repositoryForPathFromProviders(filePath, options) {
    return this.repositoryDiscovery.repositoryForPathFromProviders(filePath, options);
  }

  repositoryForPathFromProvidersCached(filePath) {
    return this.repositoryDiscovery.repositoryForPathFromProvidersCached(filePath);
  }

  commitRepositoryForPath(repository, filePath) {
    this.repositoryDiscovery.commitRepositoryForPath(repository, filePath);
  }

  abandonRepositoryForPath(repository, filePath) {
    this.repositoryDiscovery.abandonRepositoryForPath(repository, filePath);
  }

  clearRepositoryPathCache(options) {
    this.repositoryDiscovery.clearRepositoryPathCache(options);
  }

  invalidateRepositoryPathCache(prefixes) {
    this.repositoryDiscovery.invalidateRepositoryPathCache(prefixes);
  }

  /**
   * @category Managing Paths
   */

  /**
   * @public
   * @status public
   *
   * Get an `Array` of `Strings` containing the paths of the project's
   * directories.
   * @returns {Array<String>|undefined} Root directory paths, or `undefined` if corrupt window state prevents reading them.
   */
  getPaths() {
    try {
      return this.rootDirectories.map((rootDirectory) => rootDirectory.getPath());
    } catch {
      lumine.notifications.addError(
        "Please clear Lumine's window state with: lumine --clear-window-state",
      );
    }
  }

  /**
   * @public
   * @status public
   *
   * Set the paths of the project's directories.
   *
   * @param {Array} projectPaths - of `String` paths.
   * @param {Object} [options] - An optional `Object` that may contain the following keys:
   * @param {Boolean} [options.mustExist] - If `true`, throw an Error if any `projectPaths` do not exist. Any remaining `projectPaths` that do exist will still be added to the project. Default: `false`.
   * @param {Boolean} [options.exact] - If `true`, only add a `projectPath` if it names an existing directory. If `false` and any `projectPath` is a file or does not exist, its parent directory will be added instead. Default: `false`.
   * @param {Boolean} [options.reorderOnly=false] - Reorder the current folders without disk checks or replacing their watchers. Pass every current path exactly once with its original spelling. Invalid permutations throw before changing the project.
   */
  setPaths(projectPaths, options = {}) {
    if (options.reorderOnly) {
      const paths = Array.from(projectPaths);
      if (
        paths.length !== this.rootDirectories.length ||
        new Set(paths).size !== paths.length ||
        paths.some((root) => !this.watchersByPath.has(root))
      ) {
        throw new TypeError("Reordering project folders requires each current path exactly once");
      }
      const directories = paths.map((root) => this.watchersByPath.get(root).directory);
      if (directories.every((directory, i) => directory === this.rootDirectories[i])) return;
      this.rootDirectories = directories;
      this.directoryLookup = null;
      this.repositoryRegistry.setProjectRoots(directories, { reorderOnly: true });
      this.emitter.emit("did-change-paths", paths);
      return;
    }

    this.rootDirectories = [];

    this.disposeFileWatchers();

    const missingProjectPaths = [];
    for (let projectPath of projectPaths) {
      try {
        this.addPath(projectPath, {
          emitEvent: false,
          reconcileRepositories: false,
          mustExist: true,
          exact: options.exact === true,
        });
      } catch (e) {
        if (e.missingProjectPaths != null) {
          missingProjectPaths.push(...e.missingProjectPaths);
        } else {
          throw e;
        }
      }
    }

    this.repositoryRegistry.setProjectRoots(this.rootDirectories);
    this.emitter.emit("did-change-paths", this.getPaths());

    if (options.mustExist === true && missingProjectPaths.length > 0) {
      const err = new Error("One or more project directories do not exist");
      err.missingProjectPaths = missingProjectPaths;
      throw err;
    }
  }

  /**
   * @public
   * @status public
   *
   * Open a different project in this window.
   *
   * Where {@link #setPaths} changes the folders and leaves everything else alone —
   * so the editors open on the old project stay open on the new one — this
   * changes the whole state: the current folders and the editors open on them
   * are saved together, and whatever was last saved for `projectPaths` is
   * restored in their place. No new window is opened, so packages, themes and
   * grammars stay loaded.
   *
   * Only the workspace center is restored. Docks belong to the window rather
   * than to the project it has open, so a tree view, a terminal or a panel
   * keeps running across the change — as does anything a package put there.
   *
   * Three things are worth knowing before reaching for this:
   *
   * * Development and safe mode belong to the window, so they cannot change
   *   here. Use `lumine.application.openWindow` with `newWindow` for those.
   * * Each window keeps its own state for a set of folders. If this window has
   *   never opened them, it can adopt the most recently saved state only while
   *   no other window has that project open.
   * * Package state stays with the window. A package that follows the project
   *   observes {@link #onDidChangePaths} and rebuilds itself.
   *
   * Changes run sequentially, so a second call saves the project left by the
   * first. Every requested path must name an available directory; a missing
   * folder or a file rejects the change before the current editors are closed.
   * Editors retained by docks keep their live buffers and edit history.
   * Resetting or closing the window cancels pending changes with `ABORT_ERR`.
   *
   * @param {Array} projectPaths - of `String` paths to the directories the window should have open.
   * @returns {Promise<Boolean>} that resolves to `true` once the new state is in place, or to `false` if the window was left as it was — because the paths were already open, none was given, or the user cancelled at the save prompt.
   * @category Managing Project State
   */
  async setState(projectPaths) {
    // A project built outside an environment has no window state to set.
    if (!this.restoreState) return false;
    return this.restoreState(projectPaths);
  }

  /**
   * @public
   * @status public
   *
   * Add a path to the project's list of root paths.
   *
   * @param {String} projectPath - The path to the directory to add.
   * @param {Object} [options] - An optional `Object` that may contain the following keys:
   * @param {Boolean} [options.mustExist] - If `true`, throw an Error if the `projectPath` does not exist. If `false`, a `projectPath` that does not exist is ignored. Default: `false`.
   * @param {Boolean} [options.exact] - If `true`, only add `projectPath` if it names an existing directory. If `false`, if `projectPath` is a file or does not exist, its parent directory will be added instead.
   */
  addPath(projectPath, options = {}) {
    const directory = this.getDirectoryForProjectPath(projectPath);
    let ok = true;
    if (options.exact === true) {
      ok = directory.getPath() === projectPath;
    }
    ok = ok && directory.existsSync();

    if (!ok) {
      if (options.mustExist === true) {
        const err = new Error(`Project directory ${directory} does not exist`);
        err.missingProjectPaths = [projectPath];
        throw err;
      } else {
        return;
      }
    }

    const root = directory.getPath();
    if (this.watchersByPath.has(root)) return;
    // A provider can reuse its directory object after a root is removed.
    // The registration, not the directory or path, owns these callbacks.
    const registration = { directory, handle: null };
    this.watchersByPath.set(root, registration);
    this.rootDirectories.push(directory);
    this.directoryLookup = null;
    const current = () => this.watchersByPath.get(root) === registration;
    const changed = (events) => {
      if (current()) this.emitter.emit("did-change-files", events);
    };

    let handle;
    try {
      if (directory.onDidChangeFiles) {
        const subscription = Promise.resolve(directory.onDidChangeFiles(changed));
        let disposed = false;
        handle = {
          ready: subscription.then(() => {}),
          dispose() {
            if (disposed) return;
            disposed = true;
            subscription.then(
              (value) => value.dispose(),
              () => {},
            );
          },
        };
      } else {
        handle = this.fileWatchClient
          ? this.fileWatchClient.watchDirectory(root, { recursive: true })
          : watchDirectory(root, { recursive: true });
        handle.onDidChange(changed);
        handle.onDidInvalidate(({ reason, generation }) => {
          if (current()) {
            this.emitter.emit("did-invalidate-files", { rootPaths: [root], reason, generation });
          }
        });
        handle.onDidError((error) => {
          if (current() && error.code !== "ABORT_ERR") {
            this.notificationManager.addWarning("Unable to observe project files", {
              detail: root + ": " + error.message,
              dismissable: true,
            });
          }
        });
      }
    } catch (error) {
      if (current()) {
        this.watchersByPath.delete(root);
        this.rootDirectories.splice(this.rootDirectories.indexOf(directory), 1);
        this.directoryLookup = null;
      }
      handle?.dispose();
      throw error;
    }
    handle.ready.then(
      () => {
        // An index may already have scanned while this source was arming.
        if (current()) this.fileIndex?.refresh({ rootPaths: [root] });
      },
      () => {},
    );
    // A synchronous provider callback can remove or replace this registration.
    if (!current()) {
      handle.dispose();
      return;
    }
    registration.handle = handle;

    if (options.reconcileRepositories !== false) {
      this.repositoryRegistry.setProjectRoots(this.rootDirectories);
    }

    if (options.emitEvent !== false) {
      this.emitter.emit("did-change-paths", this.getPaths());
    }
  }

  /**
   * @public
   * @status public
   *
   * Add multiple paths to the project's list of root paths,
   * emitting a single `did-change-paths` event after all paths are added.
   *
   * @param {Array<String>} projectPaths - An `Array` of `String` paths to add.
   * @param {Object} [options] - An optional `Object` passed to {@link #addPath} for each path.
   */
  addPaths(projectPaths, options = {}) {
    const pathsBefore = this.rootDirectories.length;
    for (const projectPath of projectPaths) {
      this.addPath(projectPath, {
        ...options,
        emitEvent: false,
        reconcileRepositories: false,
      });
    }
    if (this.rootDirectories.length !== pathsBefore) {
      this.repositoryRegistry.setProjectRoots(this.rootDirectories);
      this.emitter.emit("did-change-paths", this.getPaths());
    }
  }

  getProvidedDirectoryForProjectPath(projectPath) {
    for (let provider of this.directoryProviders) {
      if (typeof provider.directoryForURISync === "function") {
        const directory = provider.directoryForURISync(projectPath);
        if (directory) {
          return directory;
        }
      }
    }
    return null;
  }

  getDirectoryForProjectPath(projectPath) {
    let directory = this.getProvidedDirectoryForProjectPath(projectPath);
    if (directory == null) {
      directory = this.defaultDirectoryProvider.directoryForURISync(projectPath);
    }
    return directory;
  }

  /**
   * @public
   * @status extended
   *
   * Access a `Promise` that resolves when the filesystem watcher associated with a project
   * root directory is ready to begin receiving events.
   *
   * This is especially useful in test cases, where it's important to know that the watcher is
   * ready before manipulating the filesystem to produce events.
   *
   * @param {String} projectPath - One of the project's root directories.
   * @returns {Promise<Object>} The root's initialized watcher handle. The default backend supplies a {@link FileWatchHandle}; directory providers may supply their own handle. The Promise will reject with an error instead if `projectPath` is not currently a root directory.
   * @category Filesystem Watching
   */
  getWatcherPromise(projectPath) {
    const watcher = this.watchersByPath.get(projectPath)?.handle;
    return watcher
      ? watcher.ready.then(() => watcher)
      : Promise.reject(new Error(projectPath + " is not a project root"));
  }

  /**
   * @public
   * @status public
   *
   * Remove a path from the project's list of root paths.
   *
   * @param {String} projectPath - The path to remove.
   * @returns {Boolean} Whether a project root was removed.
   */
  removePath(projectPath) {
    // The projectPath may be a URI, in which case it should not be normalized.
    if (!this.watchersByPath.has(projectPath)) {
      projectPath = this.defaultDirectoryProvider.normalizePath(projectPath);
    }
    const registration = this.watchersByPath.get(projectPath);
    if (!registration) return false;

    this.watchersByPath.delete(projectPath);
    this.rootDirectories.splice(this.rootDirectories.indexOf(registration.directory), 1);
    this.directoryLookup = null;
    registration.handle?.dispose();
    this.repositoryRegistry.setProjectRoots(this.rootDirectories);
    this.emitter.emit("did-change-paths", this.getPaths());
    return true;
  }

  /**
   * @public
   * @status public
   *
   * Get the root directories associated with this project.
   * @returns {Array<Directory>} The current project root directory objects.
   */
  getDirectories() {
    return this.rootDirectories;
  }

  resolvePath(uri) {
    if (!uri) {
      return;
    }

    if (uri.match(/[A-Za-z0-9+-.]+:\/\//)) {
      // leave path alone if it has a scheme
      return uri;
    } else {
      let projectPath;
      if (fs.isAbsolute(uri)) {
        return this.defaultDirectoryProvider.normalizePath(fs.resolveHome(uri));
        // TODO: what should we do here when there are multiple directories?
      } else if ((projectPath = this.getPaths()[0])) {
        return this.defaultDirectoryProvider.normalizePath(
          fs.resolveHome(path.join(projectPath, uri)),
        );
      } else {
        return undefined;
      }
    }
  }

  relativize(fullPath) {
    return this.relativizePath(fullPath)[1];
  }

  /**
   * @public
   * @status public
   *
   * Get the path to the project directory that contains the given path,
   * and the relative path from that project directory to the given path.
   *
   * * `projectPath` The `String` path to the project directory that contains the
   *   given path, or `null` if none is found.
   * * `relativePath` `String` The relative path from the project directory to
   *   the given path.
   *
   * @param {String} fullPath - An absolute path.
   * @returns {Array} with two elements:
   */
  relativizePath(fullPath) {
    let result = [null, fullPath];
    if (fullPath != null) {
      for (const rootDirectory of this.directoryCandidates(fullPath)) {
        const relativePath = rootDirectory.relativize(fullPath);
        if (relativePath != null && relativePath.length < result[1].length) {
          result = [rootDirectory.getPath(), relativePath];
        }
      }
    }
    return result;
  }

  /**
   * @public
   * @status public
   *
   * Determines whether the given path (real or symbolic) is inside the
   * project's directory.
   *
   * This method does not actually check if the path exists, it just checks their
   * locations relative to each other.
   *
   * ## Examples
   *
   * Basic operation
   *
   * ```js
   * // Project's root directory is /foo/bar
   * project.contains('/foo/bar/baz')        // => true
   * project.contains('/usr/lib/baz')        // => false
   * ```
   *
   * Existence of the path is not required
   *
   * ```js
   * // Project's root directory is /foo/bar
   * fs.existsSync('/foo/bar/baz')           // => false
   * project.contains('/foo/bar/baz')        // => true
   * ```
   *
   * @param {String} pathToCheck - path
   * @returns {Boolean} whether the path is inside the project's root directory.
   */
  contains(pathToCheck) {
    const first = this.rootDirectories[0];
    if (!first) return false;
    if (first.contains(pathToCheck)) return true;
    for (const directory of this.directoryCandidates(pathToCheck)) {
      if (directory !== first && directory.contains(pathToCheck)) return true;
    }
    return false;
  }

  directoryCandidates(filePath) {
    if (this.rootDirectories.length < 16 || typeof filePath !== "string" || !filePath)
      return this.rootDirectories;
    this.directoryLookup ??= new DirectoryLookup(this.rootDirectories);
    return this.directoryLookup.candidates(filePath);
  }

  /**
   * @category File Indexing
   */

  /**
   * @public
   * @status public
   *
   * Compile the editor's ignored-name semantics into an immutable matcher.
   *
   * Patterns without a slash match a name at any depth. Patterns containing a
   * slash are rooted at a project directory, and matching a directory excludes
   * everything beneath it. Paths passed to `matches` must be relative to the
   * applicable project root; either path separator is accepted.
   *
   * The result is a snapshot. Compile it again after the underlying config
   * changes.
   *
   * @param {Array<String>} [additionalIgnoredNames=[]] - an `Array` of additional `String` globs.
   * @param {Object} [options]
   * @param {Boolean} [options.useCoreIgnoredNames] - whether to include `core.ignoredNames`; defaults to `true`.
   * @returns {Object} an immutable `{patterns, matches(relativePath)}` matcher.
   */
  compileIgnoredNames(additionalIgnoredNames = [], options = {}) {
    const config = this.config ?? global.lumine?.config;
    const coreIgnoredNames =
      options.useCoreIgnoredNames === false ? [] : (config?.get("core.ignoredNames") ?? []);
    return compileIgnoredNames(mergeIgnoredNames(coreIgnoredNames, additionalIgnoredNames));
  }

  /**
   * @public
   * @status public
   *
   * Lists the files under the project's directories.
   *
   * The crawl runs in a separate process (the bundled ripgrep binary), honors
   * `.gitignore` unless told otherwise, and streams results as it finds them
   * rather than resolving with one large array. Prefer it over walking the
   * filesystem yourself: `core.ignoredNames` and `core.excludeVcsIgnoredPaths`
   * are respected here in one place.
   *
   * ```js
   * const crawl = lumine.project.crawl({
   *   didFindPaths: (paths) => results.push(...paths),
   * });
   * await crawl;
   * ```
   *
   * @param {Object} [options]
   * @param {Function} [options.didFindPaths] - called with an `Array` of absolute paths as they are found. Called several times over the life of one crawl.
   * @param {Function} [options.didSkipLink] - Called with the absolute path of a symbolic link that could not be followed.
   * @param {Array<String>} [options.directoryPaths] - an `Array` of `String` paths to crawl. Defaults to the project's root directories.
   * @param {String} [options.inclusion] - glob scoping the crawl. `**` means "everything".
   * @param {Array<String>} [options.ignoredNames] - an `Array` of additional `String` globs to exclude.
   * @param {Boolean} [options.useCoreIgnoredNames] - whether to include `core.ignoredNames`; defaults to `true`.
   * @param {Boolean} [options.followSymlinks] - whether to descend into symlinked directories. Defaults to `core.followSymlinks`.
   * @param {Boolean} [options.excludeVcsIgnoredPaths] - whether to honor VCS ignore files. Defaults to `core.excludeVcsIgnoredPaths`. Only takes effect inside a repository — a directory with no `.git` above it lists everything.
   * @param {Boolean} [options.sort] - whether to return paths in a stable order. Costs ripgrep its parallel walk, so only ask when the order is observable.
   * @returns {Promise} with a `cancel()` method that resolves the crawl early.
   */
  crawl(options = {}) {
    if (!this.fileCrawler) {
      const RipgrepFileCrawler = require("./search/ripgrep-file-crawler");
      this.fileCrawler = new RipgrepFileCrawler();
    }

    const directoryPaths = options.directoryPaths ?? this.getPaths() ?? [];
    const ignoredNames = this.compileIgnoredNames(options.ignoredNames, {
      useCoreIgnoredNames: options.useCoreIgnoredNames,
    });
    const config = this.config ?? global.lumine?.config;

    return this.fileCrawler.crawl(directoryPaths, {
      didFindPaths: options.didFindPaths,
      didSkipLink: options.didSkipLink,
      linkScan: options.linkScan,
      inclusion: options.inclusion,
      ignoredNames: ignoredNames.patterns,
      followSymlinks: options.followSymlinks ?? config?.get("core.followSymlinks"),
      excludeVcsIgnoredPaths:
        options.excludeVcsIgnoredPaths ?? config?.get("core.excludeVcsIgnoredPaths") ?? true,
      sort: options.sort,
    });
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with the project's file paths, now and whenever
   * they change.
   *
   * Where {@link #crawl} answers "what is there right now" once, the file index
   * keeps the answer, streams it as it arrives, and maintains it against the
   * filesystem watcher. Prefer these methods over crawling on a timer or
   * rebuilding on {@link #onDidChangeFiles} by hand: a package that does either
   * is reimplementing this one, and the ignore semantics are easy to get subtly
   * wrong.
   *
   * The first call is synchronous and reports everything currently indexed as
   * `added`, so a consumer has exactly one code path: apply `removed`, then
   * apply `added`.
   *
   * ```js
   * const disposable = lumine.project.observeFilePaths(({ added, removed, indexing }) => {
   *   for (const filePath of removed) this.items.delete(filePath);
   *   for (const filePath of added) this.items.set(filePath, this.build(filePath));
   *   this.setLoading(indexing);
   * });
   * ```
   *
   * Changes are coalesced, so one call can carry a whole batch, and during the
   * first crawl the callback fires repeatedly with partial results — check
   * `indexing` rather than assuming the first call is complete. A deleted
   * directory reports every file that was under it, so no consumer needs its own
   * prefix sweep.
   *
   * The whole-index array is deliberately not passed: rebuilding derived state
   * from it on every call is quadratic over a progressive crawl. Call
   * {@link #getFilePaths} if you want it — that is memoized, so asking on every
   * callback costs nothing extra.
   *
   * @param {Function} callback - to be called with each batch of changes.
   * @param {Array<String>} callback.added - An `Array` of `String` absolute paths new to the index.
   * @param {Array<String>} callback.removed - An `Array` of `String` absolute paths no longer in it.
   * @param {Boolean} callback.indexing - A `Boolean`, `true` while a crawl is still running.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   * @category Event Subscription
   */
  observeFilePaths(callback) {
    return this.fileIndexOrBuild().observe(callback);
  }

  /**
   * @public
   * @status public
   *
   * Every file under the project's root directories.
   *
   * Files only, and project roots only — for a glob subset, a directory listing,
   * or anywhere outside the project, use {@link #crawl}. The index applies core
   * policy only (`core.ignoredNames`, `core.excludeVcsIgnoredPaths`,
   * `core.followSymlinks`), so it is a superset of what any one consumer wants
   * and a package's own exclusions stay a cheap filter over it.
   *
   * Paths are absolute and spelled from the registered root, matching
   * {@link #getPaths} and {@link #relativizePath}. They are not sorted: sorting
   * costs the crawl its parallel walk, and only one consumer has ever observed
   * the order, so it sorts for itself.
   *
   * The array is memoized and shared, rebuilt only when the index changes.
   * **Do not mutate it** — like {@link #getDirectories}, this hands back the
   * index's own array rather than copying six figures' worth of strings per call.
   *
   * The first call to any file-path method builds the index and starts the
   * crawl, so this returns an empty array until that settles; see
   * {@link #isIndexing}. Ask when the feature that needs it is first used rather
   * than during package activation, or the crawl happens in every window whether
   * anything wanted it or not.
   *
   * @returns {Array<String>} of `String` absolute paths.
   */
  getFilePaths() {
    return this.fileIndexOrBuild().getPaths();
  }

  /**
   * @public
   * @status public
   *
   * Every indexed file under one project root.
   *
   * A file reachable through two nested roots is listed under both, because each
   * root is crawled independently. Memoized and shared on the same terms as
   * {@link #getFilePaths}.
   *
   * @param {String|Directory} root - a project root path, or its `Directory`.
   * @returns {Array<String>} of `String` absolute paths, empty for a path that is not a project root.
   */
  getFilePathsForRoot(root) {
    return this.fileIndexOrBuild().getPathsForRoot(root);
  }

  /**
   * @public
   * @status public
   *
   * Whether a path is in the file index.
   *
   * Constant time, where scanning {@link #getFilePaths} is not. The path must be
   * spelled the way the index spells it: absolute, from the registered root.
   *
   * This is a different question from {@link #contains}, which asks only whether
   * a path lies under a root and answers for a file that is ignored, or that
   * does not exist at all.
   *
   * @param {String} filePath - an absolute path.
   * @returns {Boolean}
   */
  hasFilePath(filePath) {
    return this.fileIndexOrBuild().has(filePath);
  }

  /**
   * @public
   * @status public
   *
   * How many files are indexed.
   *
   * Cheaper than `getFilePaths().length`, which materializes the array.
   *
   * @returns {Number}
   */
  getFilePathCount() {
    return this.fileIndexOrBuild().getPathCount();
  }

  /**
   * @public
   * @status public
   *
   * Whether the file index is crawling.
   *
   * True for the first crawl and for every later refresh alike, so a spinner
   * driven by this shows during background reindexing too.
   *
   * @returns {Boolean}
   */
  isIndexing() {
    return this.fileIndexOrBuild().isIndexing();
  }

  /**
   * @public
   * @status public
   *
   * Crawl the project again and update the file index.
   *
   * Rarely needed: the index follows {@link #onDidChangeFiles} and re-crawls a
   * root by itself when the evidence says it must. Reach for this to back a
   * user-facing "reindex" command, or after changing something on disk that the
   * watcher cannot see. The index is shared, so this re-crawls for every
   * consumer, not just the caller.
   *
   * Existing contents stay readable and are replaced when the crawl completes,
   * so a refresh does not empty a list the user is looking at.
   *
   * @param {Object} [options]
   * @param {Array<String>} [options.rootPaths] - An `Array` of `String` roots to re-crawl. Defaults to all of them.
   * @returns {Promise<void>} that resolves when the crawl settles.
   */
  refreshFilePaths(options = {}) {
    return this.fileIndexOrBuild().refresh(options);
  }

  /**
   * @category Private
   */

  // The file index, built and started on first request. A window where no
  // package asks for a file path constructs nothing, subscribes to nothing and
  // crawls nothing — so every consumer must ask when its feature is first used
  // rather than during activation, or the laziness is defeated for everyone.
  fileIndexOrBuild() {
    if (!this.fileIndex) {
      // Deferred like the crawler above, to keep it out of the startup snapshot.
      const FileIndex = require("./file-index");
      this.fileIndex = new FileIndex({ config: this.config });
      this.fileIndex.attachProject(this);
    }
    return this.fileIndex;
  }

  destroyFileIndex() {
    if (!this.fileIndex) return;
    this.fileIndex.destroy();
    this.fileIndex = null;
  }

  consumeServices({ serviceHub }) {
    serviceHub.consume("project.directory-provider", "^1.0.0", (provider) => {
      this.directoryProviders.unshift(provider);
      return new Disposable(() => {
        return this.directoryProviders.splice(this.directoryProviders.indexOf(provider), 1);
      });
    });

    return serviceHub.consume("project.repository-provider", "^1.0.0", (provider) => {
      const registration = this.repositoryDiscovery.addProvider(provider);
      this.repositoryRegistry.rescan();
      return registration;
    });
  }

  // Retrieves all the {@link TextBuffer TextBuffers} in the project; that is, the
  // buffers for all open files.
  //
  // Returns an `Array` of {@link TextBuffer TextBuffers}.
  getBuffers() {
    return this.buffers;
  }

  get buffers() {
    return [...this.bufferIndex.entries.keys()];
  }

  set buffers(buffers) {
    this.bufferIndex.replace(buffers);
  }

  // Get the state of the open buffer for the given path.
  getPathFileState(filePath) {
    const bufferForPath = this.findBufferForPath(this.resolvePath(filePath));
    return bufferForPath?.getFileState();
  }

  findBufferForPath(filePath) {
    return this.bufferIndex.forPath(filePath);
  }

  // A project edit can affect multiple independent buffers at one path,
  // including documents retained without an editor in the workspace.
  findBuffersForPaths(filePaths) {
    return this.bufferIndex.forPaths(filePaths);
  }

  findBufferForId(id) {
    return this.bufferIndex.forId(id);
  }

  // Only to be used in specs
  bufferForPathSync(filePath) {
    const absoluteFilePath = this.resolvePath(filePath);
    if (this.retiredBufferPaths.has(absoluteFilePath)) {
      return null;
    }

    let existingBuffer;
    if (filePath) {
      existingBuffer = this.findBufferForPath(absoluteFilePath);
    }
    return existingBuffer != null ? existingBuffer : this.buildBufferSync(absoluteFilePath);
  }

  // Only to be used when deserializing
  bufferForIdSync(id) {
    const retained = this.restoredBufferAliases?.get(id)?.buffer;
    if (retained && !retained.isDestroyed()) return retained;
    if (this.retiredBufferIDs.has(id)) {
      return null;
    }

    let existingBuffer;
    if (id) {
      existingBuffer = this.findBufferForId(id);
    }
    return existingBuffer != null ? existingBuffer : this.buildBufferSync();
  }

  // Given a file path, this retrieves or creates a new {@link TextBuffer}.
  //
  // If the `filePath` already has a `buffer`, that value is used instead. Otherwise,
  // `text` is used as the contents of the new buffer.
  //
  // * `filePath` A `String` representing a path. If `null`, an "Untitled" buffer is created.
  //
  // Returns a `Promise` that resolves to the {@link TextBuffer}.
  bufferForPath(absoluteFilePath, opening) {
    let existingBuffer;
    if (absoluteFilePath != null) {
      existingBuffer = this.findBufferForPath(absoluteFilePath);
    }
    if (existingBuffer) {
      return BufferLoad.claimExisting(existingBuffer, opening);
    } else {
      return this.buildBuffer(absoluteFilePath, opening);
    }
  }

  // Editor preparation can yield after the read, before any view retains
  // the buffer. Keep that interval separate from the editor reference count.
  openBufferForEditor(filePath, signal, initialFileSize) {
    const opening = new BufferOpening(signal);
    opening.initialFileSize = initialFileSize;
    opening.result = this.bufferForPath(filePath, opening);
    return opening;
  }

  // Still needed when synchronously deserializing an editor or in specs.
  buildBufferSync(absoluteFilePath) {
    let buffer;
    if (absoluteFilePath != null) {
      buffer = TextBuffer.loadSync(absoluteFilePath, { fileWatchClient: this.fileWatchClient });
    } else {
      buffer = new TextBuffer({ fileWatchClient: this.fileWatchClient });
    }
    this.addBuffer(buffer);
    return buffer;
  }

  // Given a file path, this sets its {@link TextBuffer}.
  //
  // * `absoluteFilePath` A `String` representing a path.
  // * `text` The `String` text to use as a buffer.
  //
  // Returns a `Promise` that resolves to the {@link TextBuffer}.
  async buildBuffer(absoluteFilePath, opening) {
    const loads = this.loadPromisesByPath;
    let load;
    const isCurrent = () =>
      this.isAlive() && this.loadPromisesByPath === loads && !load?.signal.aborted;
    const cancellationError = (cause) =>
      Object.assign(new Error("Project buffer load was cancelled", { cause }), {
        code: "ABORT_ERR",
      });
    if (!isCurrent()) throw cancellationError();

    const publishBuffer = (buffer) => {
      let disposed = false;
      const assertCurrent = (cause) => {
        if (isCurrent()) return;
        const error = cancellationError(cause);
        if (!disposed && !buffer.isDestroyed()) {
          disposed = true;
          let cleanupFailure;
          try {
            buffer.destroy();
          } catch (cleanupError) {
            cleanupFailure = cleanupError;
          }
          if (cleanupFailure) {
            throw new AggregateError(
              [error, cleanupFailure],
              "Unable to dispose a cancelled buffer",
              {
                cause: error,
              },
            );
          }
        }
        throw error;
      };
      try {
        assertCurrent();
        return this.addBuffer(buffer, {}, assertCurrent);
      } catch (error) {
        if (error?.code !== "ABORT_ERR" && error?.errors?.[0]?.code !== "ABORT_ERR") {
          assertCurrent(error);
        }
        throw error;
      }
    };

    const existing = absoluteFilePath == null ? null : loads[absoluteFilePath];
    if (existing) return existing.join(opening);

    // Share the slot before starting I/O, including reentrant opens from
    // file providers. Untitled buffers have no shared path.
    load = new BufferLoad(() => {
      if (loads[absoluteFilePath] === load) delete loads[absoluteFilePath];
    });
    if (absoluteFilePath != null) loads[absoluteFilePath] = load;
    const result = load.join(opening);
    const start = async () => {
      let buffer;
      try {
        if (absoluteFilePath != null) {
          buffer = await TextBuffer.load(absoluteFilePath, {
            fileWatchClient: this.fileWatchClient,
            signal: load.signal,
            initialFileSize: opening?.initialFileSize,
          });
        }
        const startup = this.packageManager.getPendingInitialActivation();
        if (startup) await waitWithSignal(startup, load.signal, () => undefined);
      } catch (error) {
        buffer?.destroy();
        throw isCurrent() ? error : cancellationError(error);
      }
      if (!buffer) {
        if (!isCurrent()) throw cancellationError();
        buffer = new TextBuffer({ fileWatchClient: this.fileWatchClient });
      }
      load.preparing(buffer);
      return publishBuffer(buffer);
    };
    start().then(
      (buffer) => load.resolve(buffer),
      (error) => load.reject(error),
    );
    return result;
  }

  addBuffer(buffer, _options = {}, assertCurrent = () => {}) {
    assertCurrent();
    if (!this.bufferIndex.add(buffer)) return buffer;
    if (this.initializeBuffer(buffer, false, assertCurrent)) {
      this.emitter.emit("did-add-buffer", buffer);
      assertCurrent();
    }
    return buffer;
  }

  initializeBuffer(buffer, restored, assertCurrent) {
    const subscriptions = this.bufferIndex.entries.get(buffer)?.subscriptions;
    if (!subscriptions) return false;
    let grammarSubscription;
    try {
      grammarSubscription = restored
        ? this.grammarRegistry.maintainRestoredLanguageMode(buffer)
        : this.grammarRegistry.maintainLanguageMode(buffer);
      assertCurrent();
      if (subscriptions.disposed) {
        grammarSubscription?.dispose();
        return false;
      }
      if (grammarSubscription) subscriptions.add(grammarSubscription);
      grammarSubscription = null;
      this.subscribeToBuffer(buffer, subscriptions);
      assertCurrent();
      return !subscriptions.disposed;
    } catch (error) {
      let cleanupFailure;
      try {
        if (!subscriptions.disposed) this.bufferIndex.remove(buffer);
        grammarSubscription?.dispose();
      } catch (cleanupError) {
        cleanupFailure = cleanupError;
      }
      if (cleanupFailure) {
        throw new AggregateError([error, cleanupFailure], "Unable to cancel buffer registration", {
          cause: error,
        });
      }
      throw error;
    }
  }

  // Removes a {@link TextBuffer} association from the project.
  //
  // Returns the removed {@link TextBuffer}.
  removeBuffer(buffer) {
    if (this.bufferIndex.remove(buffer)) return buffer.destroy();
  }

  removeBufferAtIndex(index, _options = {}) {
    // Only explicit ordinal removal needs to walk insertion order.
    const entries = this.bufferIndex.entries;
    let offset = Math.trunc(index) || 0;
    if (offset < 0) offset = Math.max(0, entries.size + offset);
    if (offset < entries.size) return this.removeBuffer(entries.keys().drop(offset).next().value);
  }

  eachBuffer(...args) {
    let subscriber;
    if (args.length > 1) {
      subscriber = args.shift();
    }
    const callback = args.shift();

    for (let buffer of this.getBuffers()) {
      callback(buffer);
    }
    if (subscriber) {
      return subscriber.subscribe(this, "buffer-created", (buffer) => callback(buffer));
    } else {
      return this.on("buffer-created", (buffer) => callback(buffer));
    }
  }

  subscribeToBuffer(buffer, subscriptions) {
    const delegate = this.applicationDelegate;
    buffer.projectWrites = this.writes;
    subscriptions.add(
      new Disposable(() => {
        if (buffer.projectWrites === this.writes) buffer.projectWrites = null;
      }),
    );
    buffer.prepareSaveRecovery = async (path) => {
      const lease = await delegate.emitWillSavePath(path);
      if (lease == null) return;
      return async () => {
        try {
          await delegate.emitDidSavePath(path, lease);
        } catch (error) {
          console.error(error);
        }
      };
    };
    subscriptions.add(
      buffer.onDidChangePath(() => {
        if (subscriptions.disposed || this.rootDirectories.length) return;
        const filePath = buffer.getPath();
        if (filePath) this.setPaths([path.dirname(filePath)]);
      }),
      buffer.onWillThrowWatchError(({ error, handle }) => {
        if (subscriptions.disposed) return;
        handle();
        this.notificationManager.addWarning("Unable to read file after a filesystem event", {
          detail: `Path: ${buffer.getPath()}\nEvent: ${error.eventType}\n${error.message}`,
          description: "Make sure you have permission to access the file.",
          dismissable: true,
        });
      }),
    );
  }
};
