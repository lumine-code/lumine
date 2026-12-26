const { trackBuffer } = require("./registry/buffer-ownership");
const {
  watcherCovers,
  repositoryRefreshPlanForFileChanges,
  changeContextsFor,
  matchGitDirectories,
} = require("./registry/refresh-plan");
const {
  scanProjectRoots,
  scanRoot,
  discoverRepositoriesForFileChanges,
} = require("./registry/project-scan");
const RepositoryMoveLedger = require("./registry/move-ledger");
const { isRepositoryUnavailableError } = require("./git-error");
const GitHostClient = require("./host/client");
const {
  configuredDiffAlgorithm,
  MAX_SOURCE_LENGTH,
  ALGORITHMS,
  lineDiffBudgetError,
} = require("./diff/diff-options");
const RepositoryOperationManager = require("./operations/operation-manager");
const RepositorySelection = require("./repository-selection");
const RepositoryDiscovery = require("./repository-discovery");
const completeCleanup = require("../base/complete-cleanup");
const path = require("path");
const { CompositeDisposable, Disposable, Emitter } = require("@lumine-code/event-kit");
const RepositoryOperations = require("./operations/repository-operations");
const RepositoryPathObserver = require("./repository-path-observer");
const ProjectDirectory = require("../project/project-directory");
const ProjectPathIndex = require("../project/project-path-index");
const bufferGitStatus = require("./buffer-git-status");
const { inspectRepositoryDescriptorAsync } = require("./git-repository-descriptor");

const DEFAULT_EXCLUDED_DIRECTORIES = new Set([".git", "node_modules"]);
const MAX_REPOSITORY_DISCOVERY_CHANGES = 4096;

const {
  REPOSITORY_READINESS_NAMES,
  REPOSITORY_METADATA_NAMES,
  normalizePath,
  pathAliases,
  projectWorktreeUpdatePath,
  gitMetadataName,
  isGitMarkerPath,
  pathAliasesAsync,
  pathIsUnavailable,
  pathContains,
  pathContainsNormalized,
  relocatedPath,
  pathDepth,
  relativeToAny,
} = require("./registry/routing-paths");

/**
 * @public
 * @status public
 *
 * Every Git repository this window knows about, available as
 * `lumine.repositories`.
 *
 * Project roots are where repositories are discovered and what keeps them
 * alive, but a repository's identity is independent of them: one root can hold
 * several repositories, one repository can span several roots, and a file
 * opened from outside every root still resolves to the repository that
 * contains it.
 *
 * ## Finding a repository
 *
 * {@link #getForPath} answers from what is already known and never touches the
 * filesystem, which is what a renderer wants. {@link #resolveForPath} may discover
 * and register a repository that was not known yet, at the cost of being
 * asynchronous:
 *
 * ```js
 * const repository = lumine.repositories.getForPath(editor.getPath())
 * if (repository) console.log(repository.getShortHead())
 * ```
 *
 * ## Following the one the user is in
 *
 * {@link #observeActiveRepository} tracks the repository behind the active pane
 * item, so a status bar or a panel does not have to work it out itself:
 *
 * ```js
 * lumine.repositories.observeActiveRepository(({ repository, workingDirectory }) => {
 *   // repository is null when the active item belongs to none
 * })
 * ```
 *
 * ## Operations
 *
 * The registry performs no Git work of its own. A package provides an
 * implementation through {@link #addOperationProvider}, and everything under
 * "Operations" and "Running Git" below is routed to whichever provider claims
 * the capability. Ask {@link #canPerformOperation} before offering an action, since
 * a window with no provider installed can answer nothing.
 */
module.exports = class RepositoryRegistry {
  #selection;
  #rootIndex;
  #moves;
  #projectWorktreeUpdates = new Map();

  constructor({ project, config, notificationManager, packageManager, confirm }) {
    this.project = null;
    this.config = config;
    this.notificationManager = notificationManager;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.projectSubscriptions = new CompositeDisposable();
    this.workspace = null;
    this.#selection = new RepositorySelection(this, { normalizePath, pathContains });

    this.entriesById = new Map();
    this.entryByRepository = new WeakMap();
    this.routingDirectoryOwners = new Map();
    this.gitDirectoryOwners = new Map();
    this.bufferOwners = new Map();
    this.rootPaths = [];
    this.#rootIndex = new ProjectPathIndex([]);
    this.scanGeneration = 0;
    this.fileChangeGeneration = 0;
    this.fileChangeValidationTail = Promise.resolve();
    this.repositoryDiscoveryRevision = 0;
    this.repositoryDiscoveryChanges = new Map();
    this.repositoryDiscoveryDiscardedThrough = 0;
    this.fileMoves = new Set();
    this.#moves = new RepositoryMoveLedger(this);
    this.version = 0;
    this.operationManager = new RepositoryOperationManager(this, { confirm });
    this.nextRescanId = 1;
    this.destroyed = false;
    this.didNotifyRepositoryLimit = false;

    if (this.config?.onDidChange) {
      this.subscriptions.add(
        this.config.onDidChange("git.scanDepth", () => this.rescan()),
        this.config.onDidChange("git.excludedDirectories", () => this.rescan()),
      );
    }

    this.consumeServices(packageManager);

    // One focus listener for the whole registry, not one per repository: see
    // handleWindowFocus for what focus can actually have made stale.
    if (typeof window !== "undefined") {
      const onWindowFocus = () => this.handleWindowFocus();
      window.addEventListener("focus", onWindowFocus);
      this.subscriptions.add(
        new Disposable(() => window.removeEventListener("focus", onWindowFocus)),
      );
    }

    if (project) this.attachProject(project);
  }

  // Resetting the window runs `PackageManager#reset`, which clears every
  // consumer off the service hub. A subscription made only in the constructor
  // would survive that in name alone and no provider would reach the registry
  // again, so this is re-run from `Environment#reset` the same way Project
  // and Workspace re-run theirs.
  consumeServices(packageManager) {
    this.serviceSubscription?.dispose();
    this.serviceSubscription = packageManager?.serviceHub?.consume(
      "repositories.operations-provider",
      "^1.0.0",
      (provider) => this.addOperationProvider(provider),
    );
  }

  // Each project owns a distinct provider cache, even when a window reuses
  // its registry across a detach and subsequent attachment.
  createDiscovery({ isAvailable }) {
    return new RepositoryDiscovery({ registry: this, isAvailable });
  }

  attachProject(project) {
    if (this.destroyed) throw new Error("Cannot attach a destroyed RepositoryRegistry");
    if (this.project && this.project !== project) {
      throw new Error("RepositoryRegistry is already attached to another Project");
    }
    this.project = project;
    this.resetProjectSubscriptions();
    for (const buffer of this.project.getBuffers()) this.trackBuffer(buffer);
  }

  detachProject(project) {
    if (this.project !== project) return;

    this.scanGeneration++;
    this.fileChangeGeneration++;
    this.#selection.invalidateDiscovery();
    this.projectSubscriptions.dispose();
    this.projectSubscriptions = new CompositeDisposable();

    for (const [buffer, owner] of this.bufferOwners) {
      owner.subscriptions.dispose();
      if (owner.entry) owner.entry.bufferOwners.delete(buffer);
    }
    this.bufferOwners.clear();
    this.rootPaths = [];
    this.#rootIndex = new ProjectPathIndex([]);

    // Release the active repository before pruning so its keep-alive pin
    // cannot hold a repository across a project detach.
    this.#selection.clear();

    for (const entry of Array.from(this.entriesById.values())) {
      entry.rootOwned = false;
      entry.pendingRootReconciliation = false;
      this.prune(entry);
    }
    this.project = null;
  }

  attachWorkspace(workspace) {
    this.#selection.attachWorkspace(workspace);
  }

  detachWorkspace(workspace) {
    this.#selection.detachWorkspace(workspace);
  }

  /**
   * @category Active Repository
   */

  /**
   * @public
   * @status essential
   *
   * The repository the window is currently working in. It follows
   * the active pane item unless a consumer pinned a selection with
   * {@link #setActiveRepository}. An item whose path lies outside every repository
   * clears it; only path-less items keep the current selection.
   *
   * @returns {GitRepository|null}, or `null` when the active item belongs to none.
   */
  getActiveRepository() {
    return this.#selection.repository;
  }

  /**
   * @public
   * @status public
   *
   * The active repository together with the directory it applies to.
   *
   * The working directory is always present while a file-backed item is
   * focused: it is the repository's working directory, or, when the item's path
   * lies outside every repository, the directory a consumer would initialize or
   * clone into — its containing project root, or the item's own directory.
   *
   * * `repository` The active {@link GitRepository}, or `null`.
   * * `workingDirectory` The `String` directory the context applies to, or
   *   `null` when no file-backed item is focused.
   * * `pinned` A `Boolean`, `true` while a manual selection holds.
   * * `untrustedGitRepository` When Git refuses the focused repository, its
   *   discovery result plus the original `startPath` used to discover it.
   *
   * @returns {Object} frozen `Object`.
   */
  getActiveRepositoryContext() {
    return this.#selection.getContext();
  }

  /**
   * @public
   * @status public
   *
   * Whether the active repository is pinned to a manual selection.
   *
   * @returns {Boolean}
   */
  isActiveRepositoryPinned() {
    return this.#selection.pinned;
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback whenever the active repository context changes.
   *
   * It fires for moves between out-of-repository directories too, while the
   * repository itself stays `null`.
   *
   * @param {Function} callback - called with the context {@link #getActiveRepositoryContext}
   * @returns {Disposable} A subscription that can be disposed to unsubscribe.
   */
  onDidChangeActiveRepository(callback) {
    return this.emitter.on("did-change-active-repository", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the callback with the current context immediately, and
   * again on every change.
   *
   * This is what a status bar or a panel wants: it is called once on
   * subscription, so there is no gap to fill in by hand.
   *
   * @param {Function} callback - called with the context {@link #getActiveRepositoryContext}
   * @returns {Disposable} A subscription that can be disposed to unsubscribe.
   */
  observeActiveRepository(callback) {
    callback(this.getActiveRepositoryContext());
    return this.onDidChangeActiveRepository(callback);
  }

  /**
   * @public
   * @status public
   *
   * Select the active repository manually.
   *
   * Throws a `TypeError` if the repository is unregistered or destroyed.
   *
   * @param {GitRepository|null} repository - The {@link GitRepository} to activate, or `null` to clear any pin and recompute the active repository from the workspace.
   * @param {Object} [options] - Activation options.
   * @param {Boolean} [options.pin=false] - Keep the selection until it is
   *   cleared instead of following the next pane-item change.
   */
  setActiveRepository(repository, { pin = false } = {}) {
    this.#selection.setRepository(repository, pin);
  }

  /**
   * @public
   * @status public
   *
   * Resolve the repository for a path and make it the active one.
   *
   * Unlike {@link #setActiveRepository} this discovers a repository that was not
   * registered yet, so it is asynchronous.
   *
   * @param {String} filePath - The `String` path to resolve.
   * @param {Object} [options] - Activation options.
   * @param {Boolean} [options.pin=false] - Keep the selection as in
   *   {@link #setActiveRepository}.
   * @returns {Promise<GitRepository|null>} that resolves to the {@link GitRepository}, or to `null` when the path is not in one.
   */
  async setActiveRepositoryForPath(filePath, { pin = false } = {}) {
    const repository = await this.resolveForPath(filePath);
    if (!repository || this.destroyed) return null;
    this.setActiveRepository(repository, { pin });
    return repository;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.repositoryDiscoveryChanges.clear();
    this.#projectWorktreeUpdates.clear();
    this.scanGeneration++;
    this.fileChangeGeneration++;
    const serviceSubscription = this.serviceSubscription;
    const owners = [...this.bufferOwners.values()];
    const entries = [...this.entriesById.values()];
    this.serviceSubscription = null;
    this.workspace = null;
    const activeRepositoryPin = this.#selection.reset();
    this.bufferOwners.clear();
    this.entriesById.clear();
    this.routingDirectoryOwners.clear();
    this.gitDirectoryOwners.clear();
    this.operationManager.destroy();
    for (const entry of entries) {
      entry.removing = true;
      this.entryByRepository.delete(entry.repository);
    }
    completeCleanup(
      [
        () => this.subscriptions.dispose(),
        () => serviceSubscription?.dispose(),
        () => this.projectSubscriptions.dispose(),
        () => this.#selection.disposeWorkspaceSubscriptions(),
        () => activeRepositoryPin?.dispose(),
        ...owners.map((owner) => () => owner.subscriptions.dispose()),
        ...entries.flatMap((entry) => [
          () => entry.destroySubscription.dispose(),
          () => entry.unavailableSubscription.dispose(),
          () => entry.cachedStateSubscription.dispose(),
          () => this.disposeOperationImplementations(entry),
          () => entry.repository.setOperations?.(null),
          () => {
            if (!entry.repository.isDestroyed?.()) entry.repository.destroy();
          },
        ]),
        () => this.emitter.dispose(),
      ],
      "Unable to destroy the repository registry cleanly",
    );
  }

  resetProjectSubscriptions() {
    if (!this.project || this.destroyed) return;
    this.projectSubscriptions.dispose();
    this.projectSubscriptions = new CompositeDisposable(
      this.project.onDidAddBuffer((buffer) => this.trackBuffer(buffer)),
      this.project.onDidChangeFiles((events) => this.handleProjectFileChanges(events)),
    );
    if (this.project.onDidInvalidateFiles) {
      this.projectSubscriptions.add(
        this.project.onDidInvalidateFiles(() => {
          // Deltas from the observation gap cannot validate an older discovery.
          this.repositoryDiscoveryDiscardedThrough = ++this.repositoryDiscoveryRevision;
          this.repositoryDiscoveryChanges.clear();
          this.project.clearRepositoryPathCache({ invalidateProviders: true });
          if (this.fileWatchRecovery) {
            this.fileWatchRecoveryPending = true;
            return;
          }
          this.fileWatchRecovery = (async () => {
            do {
              this.fileWatchRecoveryPending = false;
              if (this.destroyed || !this.project) break;
              await this.update();
            } while (this.fileWatchRecoveryPending);
          })()
            .catch((error) => console.error(error))
            .finally(() => {
              this.fileWatchRecovery = null;
            });
        }),
      );
    }
  }

  /**
   * @category Accessing Repositories
   */

  /**
   * @public
   * @status extended
   *
   * The registered repositories together with the version they were
   * read at.
   *
   * The version increments on every change, so a consumer holding derived state
   * can tell whether its copy is still current without diffing.
   *
   * * `version` A `Number`.
   * * `repositories` A frozen `Array` of {@link GitRepository}.
   *
   * @returns {Object} frozen `Object`.
   */
  getSnapshot() {
    return Object.freeze({
      version: this.version,
      repositories: Object.freeze(this.getRepositories()),
    });
  }

  /**
   * @public
   * @status public
   *
   * Every registered repository.
   *
   * This is a snapshot. Use {@link #observeRepositories} to keep up with the ones
   * registered later.
   *
   * @returns {Array<GitRepository>} of {@link GitRepository}.
   */
  getRepositories() {
    return Array.from(this.entriesById.values(), (entry) => entry.repository);
  }

  /**
   * @public
   * @status extended
   *
   * Look a repository up by the id the registry gave it.
   *
   * @param {String} id - The `String` id.
   * @returns {GitRepository|null}, or `null` if nothing is registered under it.
   */
  getById(id) {
    return this.entriesById.get(id)?.repository || null;
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Invoke the callback with every registered repository, now and in
   * the future.
   *
   * @param {Function} callback - called with each {@link GitRepository}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeRepositories(callback) {
    for (const repository of this.getRepositories()) callback(repository);
    return this.onDidAddRepository(callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback when a repository is registered.
   *
   * @param {Function} callback - called with the new {@link GitRepository}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddRepository(callback) {
    return this.emitter.on("did-add-repository", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback when a repository is removed.
   *
   * Release anything keyed on the repository here: it is destroyed once nothing
   * holds it any more.
   *
   * @param {Function} callback - called with the removed {@link GitRepository}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveRepository(callback) {
    return this.emitter.on("did-remove-repository", callback);
  }

  /**
   * @public
   * @status public
   *
   * Observe cached state or available-operation changes in registered repositories.
   * The subscription is passive: it does not load snapshots, retain repositories,
   * create operation implementations or perform Git or filesystem reads.
   * Registration and removal remain available through their separate events.
   *
   * @param {Function} callback - called with a frozen `{repository}` object.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeRepositoryState(callback) {
    return this.emitter.on("did-change-repository-state", callback);
  }

  emitRepositoryStateChange(repository) {
    const entry = this.entryByRepository.get(repository);
    if (this.destroyed || !entry || entry.removing || this.entriesById.get(entry.id) !== entry)
      return;
    this.emitter.emit("did-change-repository-state", Object.freeze({ repository }));
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback once per batch of changes to the registered
   * set, with everything that changed together.
   *
   * Cheaper than the individual events when a consumer rebuilds derived state,
   * since adding a project root registers many repositories at once.
   *
   * @param {Function} callback - called with a frozen `Object`.
   * @param {Number} callback.version - The `Number` the registry is now at.
   * @param {Array<GitRepository>} callback.added - An `Array` of newly registered {@link GitRepository}.
   * @param {Array<GitRepository>} callback.removed - An `Array` of {@link GitRepository} no longer registered.
   * @param {Array<GitRepository>} callback.updated - An `Array` of {@link GitRepository} whose routing changed.
   * @param {Array<String>} callback.rootsAdded - An `Array` of `String` project roots added.
   * @param {Array<String>} callback.rootsRemoved - An `Array` of `String` project roots removed.
   * @param {Array<String>} callback.routingChangedPrefixes - An `Array` of `String` directories whose path-to-repository routing is no longer what it was.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback when a rescan of the project roots begins.
   *
   * @param {Function} callback - called with a frozen `Object`.
   * @param {Number} callback.id - A `Number` identifying this rescan.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStartRescan(callback) {
    return this.emitter.on("did-start-rescan", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback when a rescan finishes, whether or not it
   * succeeded.
   *
   * @param {Function} callback - called with a frozen `Object`.
   * @param {Number} callback.id - The `Number` of the rescan that started.
   * @param {Array<GitRepository>} callback.repositories - A frozen `Array` of the {@link GitRepository} it found.
   * @param {Error|null} callback.error - The `Error` that ended the scan, or `null`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidFinishRescan(callback) {
    return this.emitter.on("did-finish-rescan", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback when an operation is queued behind another on
   * the same repository.
   *
   * @param {Function} callback - called with an operation snapshot; see {@link #getPendingOperations}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidQueueOperation(callback) {
    return this.emitter.on("did-queue-operation", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback when an operation starts running.
   *
   * @param {Function} callback - called with an operation snapshot; see {@link #getPendingOperations}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStartOperation(callback) {
    return this.emitter.on("did-start-operation", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the callback when an operation finishes, whether or not it
   * succeeded.
   *
   * @param {Function} callback - called with an operation snapshot; see {@link #getPendingOperations}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidFinishOperation(callback) {
    return this.emitter.on("did-finish-operation", callback);
  }

  /**
   * @category Resolving Paths
   */

  /**
   * @public
   * @status essential
   *
   * The repository a path belongs to, from what is already
   * registered.
   *
   * Synchronous and free of filesystem access, so it is safe on a hot path such
   * as rendering a gutter. When several repositories contain the path, the one
   * with the longest matching working directory wins, which is what a submodule
   * or a nested checkout should do. Use {@link #resolveForPath} when the path may
   * belong to a repository nobody has discovered yet.
   *
   * @param {String} filePath - The `String` path to look up.
   * @returns {GitRepository|null}, or `null`.
   */
  getForPath(filePath) {
    if (!filePath) return null;

    // Routing is purely lexical. Repository discovery resolves symlinks and
    // Windows aliases asynchronously, then registers both the canonical
    // working directory and the spelling through which it was opened. The
    // first owned ancestor is the longest prefix, independent of fleet size.
    let candidate = normalizePath(filePath);
    while (true) {
      const entry = this.routingDirectoryOwners.get(candidate);
      if (this.isLiveRoutingEntry(entry)) return entry.repository;
      const parent = path.dirname(candidate);
      if (parent === candidate) return null;
      candidate = parent;
    }
  }

  /**
   * @public
   * @status public
   *
   * Observe the current repository of a changing file path, including discovery,
   * routing changes, repository destruction and initial snapshot readiness.
   *
   * @param {Function} getPath - Returns the current absolute path or null.
   * @param {Function} callback - Receives the repository and {path, ready, error}.
   * @param {Object} [options] - onDidChangePath subscription and snapshots selection.
   * @returns {Disposable} disposing discovery delivery and repository retention.
   */
  observeForPath(getPath, callback, options) {
    const observer = new RepositoryPathObserver(this, getPath, callback, options);
    this.subscriptions.add(observer);
    return new Disposable(() => {
      this.subscriptions.remove(observer);
      observer.dispose();
    });
  }

  /**
   * @public
   * @status public
   *
   * Combine Git's cached path status with a buffer's persistence state.
   * Returns null outside a repository or before its status (including ignored
   * paths) is ready. Git ignore rules, conflicts and untracked files take
   * precedence over unsaved edits. `canDiff` identifies paths with a usable
   * Git baseline; directory summaries should only aggregate buffers owned by
   * that directory's repository. No filesystem access or Git process occurs.
   *
   * @param {String} filePath - Absolute path of the buffer's backing file.
   * @param {Object} [options] - Buffer and repository context.
   * @param {String} [options.fileState="unmodified"] - Current buffer persistence state.
   * @param {Boolean} [options.pendingSave=false] - Preserve the unsaved status until a post-save Git snapshot arrives.
   * @param {GitRepository|null} [options.repository] - Already resolved repository; otherwise uses the registry's cached owner.
   * @returns {Object|null} Frozen `{status, staged, unstaged, ignored, conflicted, untracked, canDiff, bufferModified}` summary, or null when Git status is unavailable.
   */
  getBufferStatusSummary(filePath, { repository = this.getForPath(filePath), ...options } = {}) {
    return bufferGitStatus(repository, filePath, options);
  }

  /**
   * @public
   * @status public
   *
   * Compare two strings without reading either side from the worktree.
   * Returns zero-context hunks in the same coordinates as getLineDiffsAsync.
   *
   * @param {String} oldText - Baseline text.
   * @param {String} newText - Current text.
   * @param {Object} [options] - Comparison options.
   * @param {GitRepository} [options.repository] - Use this repository's Git configuration.
   * @param {String} [options.algorithm] - Override git.diffAlgorithm for this comparison.
   * @param {Number} [options.timeoutMs=0] - Git comparison timeout in milliseconds, or zero for no deadline.
   * @param {AbortSignal} [options.signal] - Cancel superseded work.
   * @returns {Promise<Array<Object>>} Line hunks with oldStart, oldLines, newStart and newLines.
   */
  async compareText(
    oldText,
    newText,
    { repository, algorithm = configuredDiffAlgorithm(), timeoutMs = 0, signal } = {},
  ) {
    signal?.throwIfAborted();
    if (typeof oldText !== "string" || typeof newText !== "string")
      throw new TypeError("Expected two text strings");
    if (oldText.length > MAX_SOURCE_LENGTH || newText.length > MAX_SOURCE_LENGTH)
      throw lineDiffBudgetError();
    if (algorithm !== "default" && algorithm !== "auto" && !ALGORITHMS.includes(algorithm))
      throw new TypeError(`Unsupported diff algorithm: ${algorithm}`);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
      throw new RangeError("Invalid comparison timeout");
    if (oldText === newText) return [];
    const read = (client, descriptor, requestSignal) =>
      client.compareText(descriptor, oldText, newText, {
        algorithm,
        timeoutMs,
        signal: requestSignal,
      });
    return repository
      ? repository.repositoryHostRequest(read, { signal })
      : read(new GitHostClient(), null, signal);
  }

  /**
   * @public
   * @status public
   *
   * Resolve the context of a repository or file command. Repository commands
   * honor the selected/pinned repository; file commands honor their target editor.
   *
   * @param {Object} [event] - Command dispatch event.
   * @param {Object} [options] - scope, either repository or file.
   * @returns {Object} frozen {repository, editor, path} context.
   */
  getCommandContext(event, { scope = "repository" } = {}) {
    let editor;
    if (scope === "file" && event?.context) {
      // The command context identifies the backing file even when an embedded
      // editor, such as a notebook cell, had focus on dispatch.
      editor = event.context.fileEditor ?? null;
    } else {
      const element = event?.target?.closest?.("lumine-text-editor:not([mini])");
      editor =
        element?.getModel?.() ??
        (event?.context
          ? (event.context.embeddedEditor ?? null)
          : (this.workspace?.getActiveTextEditor?.() ?? null));
    }
    const filePath = editor?.getPath?.() || null;
    const repository =
      scope === "file" ? (filePath ? this.getForPath(filePath) : null) : this.getActiveRepository();
    return Object.freeze({ repository, editor, path: filePath });
  }

  isLiveRoutingEntry(entry) {
    return Boolean(
      entry &&
      !entry.missing &&
      !entry.removing &&
      this.entriesById.get(entry.id) === entry &&
      !entry.repository.isDestroyed?.(),
    );
  }

  /**
   * @public
   * @status public
   *
   * The repository a path belongs to, discovering and registering one
   * if it is not known yet.
   *
   * @param {String} filePath - The `String` path to resolve.
   * @param {Object} [options] - Discovery options.
   * @param {Boolean} [options.refresh=true] - Run discovery again instead of using its exact-path cache.
   * @returns {Promise<GitRepository|null>} that resolves to a {@link GitRepository}, or to `null` when the path is not in one.
   */
  async resolveForPath(filePath, { refresh = true } = {}) {
    if (!filePath) return null;
    const { repository, revision } = await this.discoverForPathWithRevision(filePath, { refresh });
    if (!repository) return null;
    if (this.discoveredRepositoryChanged(repository, filePath, revision)) {
      this.abandonDiscoveredRepository(repository, filePath);
      return null;
    }
    this.commitDiscoveredRepository(repository, filePath);
    const registered = this.register(repository);
    if (this.destroyed) return null;
    const registeredRepository =
      registered && this.entriesById.get(registered.id) === registered
        ? registered.repository
        : null;
    return this.getForPath(filePath) || registeredRepository;
  }

  // Explicit moves carry the logical result even when a cross-volume copy
  // changes every filesystem identity. Capture known repositories before the
  // worker starts; watcher correlation alone cannot recognize that copy.
  beginFileMove(plannedRenames) {
    const pendingFileChanges = this.fileChangeValidationTail;
    const move = { destinations: plannedRenames.map(({ newPath }) => pathAliases(newPath)) };
    this.fileMoves.add(move);
    const entries = plannedRenames.some(
      ({ oldPath, isDirectory }) => isDirectory || isGitMarkerPath(oldPath),
    )
      ? this.entriesById.values()
      : [];
    const known = Array.from(entries, (entry) => ({
      repository: entry.repository,
      workingDirectory: entry.workingDirectory,
      gitDirectory: entry.repository.getPath?.() || entry.workingDirectory,
    }));
    let planned;
    const ready = Promise.all(
      plannedRenames.map(async (rename) => ({
        ...rename,
        aliases: await pathAliasesAsync(rename.oldPath),
        destinationAliases: await pathAliasesAsync(rename.newPath),
      })),
    ).then(async (moves) => {
      planned = moves;
      move.destinations = moves.map(({ destinationAliases }) => destinationAliases);
      await Promise.all(
        known.map(async (record) => {
          [record.workingDirectoryAliases, record.gitDirectoryAliases] = await Promise.all([
            pathAliasesAsync(record.workingDirectory),
            pathAliasesAsync(record.gitDirectory),
          ]);
        }),
      );
      // Earlier lifecycle work may still own native metadata reads below the
      // source. Finish those reads before the caller starts the physical move.
      await pendingFileChanges;
    });
    let completion;
    return {
      ready,
      complete: (confirmedRenames = []) => {
        completion ||= (async () => {
          await ready;
          await this.fileChangeValidationTail;
          move.reconciling = true;
          if (this.destroyed) return;
          const affected = known.filter(
            (record) =>
              relocatedPath(record.workingDirectory, planned, record.workingDirectoryAliases) !==
                record.workingDirectory ||
              relocatedPath(record.gitDirectory, planned, record.gitDirectoryAliases) !==
                record.gitDirectory,
          );
          const confirmed = confirmedRenames.map((rename) => {
            for (const candidate of planned) {
              const relative = relativeToAny(
                pathAliases(candidate.oldPath),
                normalizePath(rename.oldPath),
              );
              if (relative === "" || (candidate.isDirectory && relative != null)) {
                return {
                  ...rename,
                  aliases: candidate.aliases.map((alias) => path.join(alias, relative || "")),
                };
              }
            }
            return { ...rename, aliases: pathAliases(rename.oldPath) };
          });
          await this.removeUnavailableRepositories(
            new Set(affected.map(({ repository }) => repository)),
            this.fileChangeGeneration,
          );
          const candidates = new Set();
          for (const record of affected) {
            candidates.add(record.workingDirectory);
            candidates.add(
              relocatedPath(record.workingDirectory, confirmed, record.workingDirectoryAliases),
            );
            candidates.add(
              relocatedPath(record.workingDirectory, planned, record.workingDirectoryAliases),
            );
            const gitDirectory = relocatedPath(
              record.gitDirectory,
              confirmed,
              record.gitDirectoryAliases,
            );
            if (gitDirectory !== record.gitDirectory) {
              candidates.add(
                isGitMarkerPath(gitDirectory) ? path.dirname(gitDirectory) : gitDirectory,
              );
            }
          }
          for (const candidate of candidates) {
            if (this.destroyed) return;
            if (!this.#rootIndex.overlaps(candidate)) continue;
            await this.resolveForPath(candidate, { refresh: true });
          }
          this.fileMoves.delete(move);
          await this.discoverRepositoriesForFileChanges(
            plannedRenames.map(({ newPath, isDirectory }) => ({
              action: "created",
              path: newPath,
              kind: isDirectory ? "directory" : "file",
            })),
          );
          if (this.config?.get("git.watchDiscovery") === true) {
            const depth = this.config?.get("git.watchDepth") ?? 1;
            const roots = await Promise.all(
              this.rootPaths.map(async (rootPath) => ({
                rootPath,
                aliases: await pathAliasesAsync(rootPath),
              })),
            );
            for (const { newPath, isDirectory } of plannedRenames) {
              if (!isDirectory) continue;
              const aliases = await pathAliasesAsync(newPath);
              for (const root of roots) {
                const relative = aliases
                  .map((alias) => relativeToAny(root.aliases, alias))
                  .find((candidate) => candidate != null);
                if (relative == null || pathDepth(relative) > depth) continue;
                await this.scanRoot(root.rootPath, depth, this.scanGeneration, {
                  directoryPath: newPath,
                  depth: pathDepth(relative),
                });
                break;
              }
            }
          }
        })().finally(() => this.fileMoves.delete(move));
        return completion;
      },
    };
  }

  isFileMoveDestination(filePath, { includeReconciliation = true } = {}) {
    if (!filePath) return false;
    const candidates = pathAliases(filePath);
    return [...this.fileMoves].some(
      (move) =>
        (includeReconciliation || !move.reconciling) &&
        move.destinations.some((destinations) =>
          destinations.some((destination) =>
            candidates.some((candidate) => pathContainsNormalized(destination, candidate)),
          ),
        ),
    );
  }

  async isFileMoveDestinationAsync(filePath) {
    if (this.fileMoves.size === 0 || !filePath) return false;
    return (await pathAliasesAsync(filePath)).some((alias) => this.isFileMoveDestination(alias));
  }

  async discoverForPath(filePath, options = {}) {
    return (await this.discoverForPathWithRevision(filePath, options)).repository;
  }

  async discoverForPathWithRevision(filePath, options = {}) {
    let revision = this.repositoryDiscoveryRevision;
    if (!filePath) return { repository: null, revision };
    if (!this.project) return { repository: this.getForPath(filePath), revision };
    const project = this.project;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.destroyed || this.project !== project) return { repository: null, revision };
      revision = this.repositoryDiscoveryRevision;
      const repository = await project.repositoryForPathFromProviders(
        filePath,
        attempt === 0 ? options : { ...options, refresh: true, joinPending: false },
      );
      if (this.destroyed || this.project !== project || repository?.isDestroyed?.()) {
        this.abandonDiscoveredRepository(repository, filePath, project);
        return { repository: null, revision };
      }
      // A negative result is authoritative for this lookup. A topology hint
      // cannot turn missing storage into a retry or resurrect a removed facade.
      if (!repository || !this.discoveredRepositoryChanged(repository, filePath, revision)) {
        return { repository, revision };
      }
      this.abandonDiscoveredRepository(repository, filePath, project);
      // A delayed creation event can veto a descriptor that already describes
      // the finished checkout. Revalidate once against the current metadata,
      // after abandonment has released the provider's stale pending facade.
      // Continuing changes still veto the retry instead of spinning forever.
      if (attempt === 0) await Promise.resolve();
    }
    return { repository: null, revision };
  }

  commitDiscoveredRepository(repository, filePath) {
    if (repository && this.project) {
      this.project.commitRepositoryForPath?.(repository, filePath);
    }
  }

  abandonDiscoveredRepository(repository, filePath, project = this.project) {
    if (!repository || !project) return;
    queueMicrotask(() => project.abandonRepositoryForPath?.(repository, filePath));
  }

  /**
   * @category Managing Repositories
   */

  /**
   * @public
   * @status public
   *
   * Keep a repository alive for as long as you hold the result.
   *
   * A repository is destroyed once nothing owns it — no project root contains
   * it, no open buffer belongs to it. Retain one you intend to keep using
   * across those changes, and dispose the result when you are done, or it will
   * outlive its usefulness.
   *
   * @param {GitRepository} repository - The {@link GitRepository} to hold.
   * @param {String} [source="pin"] - A `String` label for the hold, for debugging.
   * @returns {Disposable} that releases the hold.
   */
  retain(repository, source = "pin") {
    const entry = this.entryByRepository.get(repository) || this.register(repository);
    if (!entry || this.entriesById.get(entry.id) !== entry) return new Disposable();

    const token = Symbol(source);
    entry.pins.add(token);
    return new Disposable(() => {
      entry.pins.delete(token);
      this.prune(entry);
    });
  }

  /**
   * @public
   * @status extended
   *
   * Run your own work against a repository, holding it alive for the
   * duration.
   *
   * {@link #retain} for the length of one asynchronous call, without the bookkeeping.
   *
   * Throws an `Error` if the repository cannot be registered.
   *
   * @param {GitRepository} repository - The {@link GitRepository} to work with.
   * @param {Function} operation - An async `Function` called with the repository.
   * @returns {Promise<*>} for whatever the operation returned.
   * @category Operations
   */
  async runOperation(repository, operation) {
    const entry = this.entryByRepository.get(repository) || this.register(repository);
    if (!entry || this.entriesById.get(entry.id) !== entry) {
      throw new Error("Cannot run an operation without a live repository");
    }

    const token = Symbol("operation");
    entry.operationOwners.add(token);
    let result, operationError;
    let failed = false;
    try {
      result = await operation(entry.repository);
    } catch (error) {
      operationError = error;
      failed = true;
    }
    let releaseError;
    let releaseFailed = false;
    try {
      entry.operationOwners.delete(token);
      this.prune(entry);
    } catch (error) {
      releaseError = error;
      releaseFailed = true;
    }
    if (releaseFailed) {
      if (failed) {
        throw new AggregateError([operationError, releaseError], "Operation and release failed", {
          cause: operationError,
        });
      }
      throw releaseError;
    }
    if (failed) throw operationError;
    return result;
  }

  /**
   * @category Operations
   */

  /**
   * @public
   * @status public
   *
   * Supply the Git implementation behind the registry's operations.
   *
   * The registry routes work but performs none of it. A provider implements at
   * least one of `createRepositoryOperations`, `initializeRepository`,
   * `cloneRepository` or `executeGit`, and the first provider claiming a
   * capability handles it.
   *
   * Throws a `TypeError` if the provider implements none of those methods, and
   * an `Error` if the registry has been destroyed.
   *
   * @param {Object} provider - The `Object` implementing the operations.
   * @param {Object} [options] - Provider options.
   * @param {Boolean} [options.fallback=false] - Put the provider last so later
   *   registrations take precedence.
   * @returns {Disposable} that removes the provider and everything it implemented.
   */
  addOperationProvider(provider, { fallback = false } = {}) {
    return this.operationManager.addOperationProvider(provider, { fallback });
  }

  /**
   * @public
   * @status public
   *
   * The operations available on a repository.
   *
   * @param {GitRepository} repository - The {@link GitRepository}.
   * @returns {Object|null} The stable operation facade, or `null` when the repository is not registered. Use {@link #canPerformOperation} to check which methods providers can run.
   */
  getOperations(repository) {
    return this.operationManager.getOperations(repository);
  }

  /**
   * @public
   * @status essential
   *
   * Whether an operation can be performed on a repository right now.
   *
   * Ask before offering an action. A window where no package provides Git can
   * answer nothing, and the honest response is to hide the command rather than
   * to fail when it is invoked.
   *
   * @param {GitRepository} repository - The {@link GitRepository}.
   * @param {String} operationName - The `String` name of the operation, such as `"commit"`.
   * @returns {Boolean}
   */
  canPerformOperation(repository, operationName) {
    return this.operationManager.canPerformOperation(repository, operationName);
  }

  /**
   * @public
   * @status public
   *
   * Every operation any provider can perform on a repository.
   *
   * @param {GitRepository} repository - The {@link GitRepository}.
   * @returns {Array<String>} frozen `Array` of `String` operation names.
   */
  getOperationCapabilities(repository) {
    return this.operationManager.getOperationCapabilities(repository);
  }

  /**
   * @public
   * @status public
   *
   * The operations queued or running right now.
   *
   * Operations on one repository run one at a time, so a long fetch leaves the
   * next one queued. This is what a progress indicator reads.
   *
   * * `id` A `Number` identifying the operation.
   * * `name` The `String` operation name.
   * * `status` A `String`, `"queued"` or `"running"`.
   * * `workingDirectory` The `String` directory it runs in, or `null`.
   * * `queuedAt` The `Number` timestamp it was queued at.
   * * `startedAt` The `Number` timestamp it started at, or `null`.
   *
   * @param {GitRepository} [repository] - The {@link GitRepository} to report on. Omit it for every repository, plus the workspace operations that belong to none.
   * @returns {Array<Object>} frozen `Array` of frozen `Objects`.
   */
  getPendingOperations(repository) {
    return this.operationManager.getPendingOperations(repository);
  }

  /**
   * @category Creating Repositories
   */

  /**
   * @public
   * @status public
   *
   * Which of `initialize` and `clone` a provider can perform.
   *
   * These belong to no repository — they are what creates one — so they are
   * asked for separately from {@link #getOperationCapabilities}.
   *
   * @returns {Array<String>} frozen `Array` of `String` operation names.
   */
  getWorkspaceOperationCapabilities() {
    return this.operationManager.getWorkspaceOperationCapabilities();
  }

  /**
   * @public
   * @status public
   *
   * Whether a repository-creating operation can be performed.
   *
   * @param {String} operationName - A `String`, `"initialize"` or `"clone"`.
   * @returns {Boolean}
   */
  canPerformWorkspaceOperation(operationName) {
    return this.operationManager.canPerformWorkspaceOperation(operationName);
  }

  /**
   * @category Running Git
   */

  /**
   * @public
   * @status public
   *
   * Whether any provider can run raw Git commands.
   *
   * @returns {Boolean}
   */
  canExecuteGitCommands() {
    return this.operationManager.canExecuteGitCommands();
  }

  /**
   * @public
   * @status extended
   *
   * Run a Git command through whichever provider offers one.
   *
   * The escape hatch for what the operation set does not cover. Prefer a named
   * operation where one exists — it is the part a provider can implement
   * without shelling out.
   *
   * @param {Array<String>} args - An `Array` of `String` arguments, without the leading `git`.
   * @param {String} workingDirectory - The `String` directory to run in.
   * @param {Object} [options] - passed through to the provider.
   * @returns {Promise<*>} for the provider's result. It rejects with a `TypeError` if `args` is not an array, and with an `Error` whose `code` is `ERR_GIT_EXECUTION_UNAVAILABLE` when no provider runs Git commands.
   */
  async executeGit(args, workingDirectory, options) {
    return this.operationManager.executeGit(args, workingDirectory, options);
  }

  /**
   * Discover system Git's repository for `startPath`.
   * The returned `status` is `absent`, `present`, or `untrusted`. A discovered
   * result includes `repositoryPath`, `gitDirectoryPath`, and the nullable
   * `workingDirectoryPath`. An untrusted result includes a nullable `trustToken`.
   */
  async discoverGitRepository(startPath, options) {
    const { descriptor: _descriptor, ...status } = await new GitHostClient().discoverRepository(
      startPath,
      options,
    );
    return status;
  }

  /**
   * After user confirmation, revalidate the discovery and approve the exact
   * `expectedRepositoryPath` for this Git Host using the discovery's `trustToken`.
   */
  trustGitRepository(startPath, expectedRepositoryPath, options) {
    return new GitHostClient().trustRepository(startPath, expectedRepositoryPath, options);
  }

  /**
   * @category Creating Repositories
   */

  /**
   * @public
   * @status public
   *
   * Create a repository in a directory and register it.
   *
   * @param {String} directoryPath - The `String` directory to initialize.
   * @param {Object} [options] - passed through to the provider.
   * @returns {Promise<GitRepository>} that resolves to the new {@link GitRepository}. It rejects when no provider implements `initialize`, and with an `Error` whose `code` is `ERR_REPOSITORY_DISCOVERY_FAILED` if the command succeeded but nothing was found at the path afterwards.
   */
  initialize(directoryPath, options) {
    return this.operationManager.initialize(directoryPath, options);
  }

  /**
   * @public
   * @status public
   *
   * Clone a remote into a directory and register the result.
   *
   * @param {String} remoteUrl - The `String` URL to clone.
   * @param {String} destinationPath - The `String` directory to clone into.
   * @param {Object} [options] - passed through to the provider.
   * @returns {Promise<GitRepository>} that resolves to the new {@link GitRepository}, and rejects the same way {@link #initialize} does.
   */
  clone(remoteUrl, destinationPath, options) {
    return this.operationManager.clone(remoteUrl, destinationPath, options);
  }

  async registerCreatedRepository(directoryPath, operationName) {
    return this.operationManager.registerCreatedRepository(directoryPath, operationName);
  }

  performWorkspaceOperation(operationName, workingDirectory, args) {
    return this.operationManager.performWorkspaceOperation(operationName, workingDirectory, args);
  }

  assertWorkspaceOperationAvailable() {
    return this.operationManager.assertWorkspaceOperationAvailable();
  }

  async executeWorkspaceOperation(operationName, args, operation) {
    return this.operationManager.executeWorkspaceOperation(operationName, args, operation);
  }

  hasOperationProvider(provider) {
    return this.operationManager.hasOperationProvider(provider);
  }

  findWorkspaceOperationProvider(operationName) {
    return this.operationManager.findWorkspaceOperationProvider(operationName);
  }

  findGitCommandProvider() {
    return this.operationManager.findGitCommandProvider();
  }

  performOperation(repository, operationName, args = []) {
    return this.operationManager.performOperation(repository, operationName, args);
  }

  /**
   * @category Operations
   */

  /**
   * @public
   * @status public
   *
   * Execute a complete workflow in one repository write turn. The callback gets
   * direct operations that share the turn and never enqueue behind themselves.
   *
   * @param {GitRepository} repository - Repository retained for the workflow.
   * @param {String} name - Workflow name used in operation progress events.
   * @param {Function} callback - Receives direct operations.
   * @param {Object} [options] - signal, expectedHead, guards, refresh selection.
   * @returns {Promise<*>} callback result, with partial/unknown outcomes on failure.
   */
  performWorkflow(repository, name, callback, options = {}) {
    return this.operationManager.performWorkflow(repository, name, callback, options);
  }

  /**
   * @public
   * @status public
   *
   * Fetch, pull or push the selected repository's current branch using a fresh
   * remote/upstream snapshot inside the same serialized workflow.
   *
   * @param {GitRepository} repository - Repository to act on.
   * @param {String} name - fetch, pull or push.
   * @param {Object} [options] - Named operation options.
   * @returns {Promise<*>} the named operation result.
   */
  performRemoteOperation(repository, name, options = {}) {
    return this.operationManager.performRemoteOperation(repository, name, options);
  }

  assertOperationEntry(entry, operationName) {
    return this.operationManager.assertOperationEntry(entry, operationName);
  }

  executeRepositoryOperation(entry, operationName, args) {
    return this.operationManager.executeRepositoryOperation(entry, operationName, args);
  }

  async executeRepositoryWorkflow(entry, operationName, [callback, options = {}]) {
    return this.operationManager.executeRepositoryWorkflow(entry, operationName, [
      callback,
      options,
    ]);
  }

  async invokeRepositoryOperation(
    entry,
    operationName,
    args,
    workflowOptions = {},
    refresh = false,
  ) {
    return this.operationManager.invokeRepositoryOperation(
      entry,
      operationName,
      args,
      workflowOptions,
      refresh,
    );
  }

  operationSnapshot(operation) {
    return this.operationManager.operationSnapshot(operation);
  }

  findOperationImplementation(repository, operationName) {
    return this.operationManager.findOperationImplementation(repository, operationName);
  }

  operationImplementationSupports(record, operationName) {
    return this.operationManager.operationImplementationSupports(record, operationName);
  }

  getOperationImplementation(repository, provider) {
    return this.operationManager.getOperationImplementation(repository, provider);
  }

  disposeOperationImplementation(record) {
    return this.operationManager.disposeOperationImplementation(record);
  }

  disposeOperationImplementations(entry) {
    return this.operationManager.disposeOperationImplementations(entry);
  }

  // Ask the operation implementation which snapshots the operation can have
  // invalidated. Implementations declare this through the optional
  // `getOperationRefreshHint(name, args)` member; anything absent, unknown, or
  // throwing refreshes both snapshots — the behavior every operation had
  // before hints existed.
  operationRefreshHint(implementation, operationName, args) {
    return this.operationManager.operationRefreshHint(implementation, operationName, args);
  }

  async refreshRepositoryAfterOperation(repository, hint = "both", { peers = true } = {}) {
    return this.operationManager.refreshRepositoryAfterOperation(repository, hint, { peers });
  }

  reportRefreshFailure(repository, error) {
    return this.operationManager.reportRefreshFailure(repository, error);
  }

  emitOperationProviderChange(collectError) {
    return this.operationManager.emitOperationProviderChange(collectError);
  }

  /**
   * @category Managing Repositories
   */

  /**
   * @public
   * @status public
   *
   * Register the repository containing a path, and keep it.
   *
   * For a repository the user chose that no project root covers. It is held
   * until the returned handle is disposed, and by default remembered across
   * window reloads.
   *
   * * `repository` The {@link GitRepository}.
   * * `dispose` A `Function` that releases it.
   *
   * @param {String} filePath - The `String` path inside the repository to add.
   * @param {Object} [options] - Registration options.
   * @param {Boolean} [options.persist=true] - Remember the repository across
   *   window reloads. Pass `false` to keep it for this session only.
   * @returns {Promise<Object|null>} that resolves to an `Object`, or to `null` when no live
   *   repository remains registered after discovery.
   */
  async add(filePath, { persist = true } = {}) {
    const repository = await this.resolveForPath(filePath);
    if (!repository) return null;

    const entry = this.entryByRepository.get(repository);
    // Discovery observers can remove the entry before this await resumes.
    // Acquire ownership only from the generation that is still registered.
    if (
      this.destroyed ||
      !entry ||
      entry.removing ||
      this.entriesById.get(entry.id) !== entry ||
      repository.isDestroyed?.()
    )
      return null;
    const token = Symbol("manual");
    if (persist) entry.manualOwners.add(token);
    else entry.pins.add(token);

    return {
      repository,
      dispose: () => {
        entry.manualOwners.delete(token);
        entry.pins.delete(token);
        this.prune(entry);
      },
    };
  }

  /**
   * @public
   * @status public
   *
   * Drop every manual hold {@link #add} placed on a repository.
   *
   * The repository stays registered while a project root or an open buffer
   * still owns it.
   *
   * @param {GitRepository} repository - The {@link GitRepository} to forget.
   * @returns {Boolean} : `true` if the repository was registered.
   */
  forget(repository) {
    const entry = this.entryByRepository.get(repository);
    if (!entry) return false;
    entry.manualOwners.clear();
    this.prune(entry);
    return true;
  }

  setProjectRoots(directories, { scan = true, reconcile = scan, reorderOnly = false } = {}) {
    if (this.destroyed) return;

    // Buffer events may be delivered while project roots are changing or the
    // project emitter is being reset. Revalidate these leases before pruning
    // repositories so an open editor can never be left with a destroyed repo.
    this.synchronizeBufferOwners();

    const oldRoots = this.rootPaths;
    const newRoots = directories.map((directory) => directory.getPath());
    const nextIndex = new ProjectPathIndex(newRoots);
    const rootsAdded = newRoots.filter((root) => !this.#rootIndex.has(root));
    const rootsRemoved = oldRoots.filter((root) => !nextIndex.has(root));

    this.rootPaths = newRoots;
    this.#rootIndex = nextIndex;
    // Reordering a live project retains every watch and repository lease.
    // A scan already in flight still owns exactly the same directories.
    if (reorderOnly && !rootsAdded.length && !rootsRemoved.length) return;
    this.scanGeneration++;
    if (rootsAdded.length > 0 || rootsRemoved.length > 0) this.fileChangeGeneration++;

    // Recompute root ownership for existing repositories first. This transfers
    // ownership between overlapping/replaced roots without remove/add churn.
    const updated = [];
    for (const entry of this.entriesById.values()) {
      const hadRootOwner = entry.rootOwned || entry.pendingRootReconciliation;
      entry.rootOwned = !entry.missing && this.#overlapsProject(entry);
      entry.pendingRootReconciliation =
        reconcile && newRoots.length > 0 && hadRootOwner && !entry.rootOwned;
    }

    const added = [];
    for (const directory of directories) {
      // Adopt provider-cached repositories synchronously without touching the
      // filesystem. New roots are discovered by scanProjectRoots below.
      const repository = this.project.repositoryForPathFromProvidersCached?.(directory.getPath());
      const entry = this.register(repository, { emit: false });
      if (entry) {
        const wasMissing = entry.missing;
        entry.missing = false;
        entry.pendingRootReconciliation = false;
        if (wasMissing && !updated.includes(entry.repository)) updated.push(entry.repository);
        entry.rootOwned = true;
        if (entry.newlyRegistered) added.push(entry.repository);
        entry.newlyRegistered = false;
      }
    }

    const removed = [];
    const removedRoutingPrefixes = [];
    for (const entry of Array.from(this.entriesById.values())) {
      if (!this.hasOwners(entry)) {
        const updatedIndex = updated.indexOf(entry.repository);
        if (updatedIndex >= 0) updated.splice(updatedIndex, 1);
        removed.push(entry.repository);
        removedRoutingPrefixes.push(...entry.routingDirectories);
        this.removeEntry(entry, { emit: false, destroy: true });
      }
    }

    if (
      added.length ||
      removed.length ||
      updated.length ||
      rootsAdded.length ||
      rootsRemoved.length
    ) {
      this.emitChange({
        added,
        removed,
        updated,
        rootsAdded,
        rootsRemoved,
        routingChangedPrefixes: [
          ...rootsAdded.flatMap(pathAliases),
          ...rootsRemoved.flatMap(pathAliases),
          ...removedRoutingPrefixes,
          ...added.flatMap(
            (repository) => this.entryByRepository.get(repository)?.routingDirectories ?? [],
          ),
          ...updated.flatMap(
            (repository) => this.entryByRepository.get(repository)?.routingDirectories ?? [],
          ),
        ],
      });
    }

    this.#selection.projectRootsChanged(rootsRemoved, added.length > 0);

    if (scan) {
      const generation = this.scanGeneration;
      queueMicrotask(() => {
        if (!this.destroyed && generation === this.scanGeneration) {
          this.scanProjectRoots({ generation }).catch((error) => {
            if (this.destroyed || generation !== this.scanGeneration) return;
            this.notificationManager?.addWarning("Repository scan failed", {
              detail: error.message,
              dismissable: true,
            });
          });
        }
      });
    }
  }

  async rescan() {
    const id = this.nextRescanId++;
    this.emitter.emit("did-start-rescan", Object.freeze({ id }));

    let repositories = [];
    let error = null;
    try {
      if (!this.project) return repositories;
      this.setProjectRoots(this.project.getDirectories(), { scan: false, reconcile: true });
      repositories = await this.scanProjectRoots({ generation: this.scanGeneration });
      return repositories;
    } catch (caughtError) {
      error = caughtError;
      throw caughtError;
    } finally {
      if (!this.destroyed) {
        this.emitter.emit(
          "did-finish-rescan",
          Object.freeze({ id, repositories: Object.freeze(repositories.slice()), error }),
        );
      }
    }
  }

  /**
   * @public
   * @status public
   *
   * Discover the current repository set again, then refresh every repository's
   * already-active caches and snapshots.
   *
   * Snapshot caches stay lazy: a status or refs snapshot that no consumer has
   * initialized is not loaded merely because of an update. A refresh failure in
   * one repository does not prevent the others from updating.
   *
   * @returns {Promise<Array<GitRepository>>} that resolves to an `Array` of every registered {@link GitRepository}.
   */
  async update() {
    await this.rescan();
    const repositories = this.getRepositories();

    await Promise.allSettled(
      repositories.map(async (repository) => {
        repository.refreshIndex?.();

        const refreshes = [];
        if (repository.refreshStatus) refreshes.push(repository.refreshStatus());
        if (repository.refreshStatusSnapshot && repository.getStatusSnapshot?.().initialized) {
          refreshes.push(repository.refreshStatusSnapshot());
        }
        if (repository.refreshRefsSnapshot && repository.getRefsSnapshot?.().initialized) {
          refreshes.push(repository.refreshRefsSnapshot());
        }
        await Promise.all(refreshes);
      }),
    );

    return repositories;
  }

  scanProjectRoots(options) {
    return scanProjectRoots(this, options);
  }

  scanRoot(rootPath, maxDepth, generation, start) {
    return scanRoot(
      this,
      (root) => this.#rootIndex.has(root),
      rootPath,
      maxDepth,
      generation,
      start,
    );
  }

  getExcludedDirectoryNames() {
    const excluded = new Set(DEFAULT_EXCLUDED_DIRECTORIES);
    const configured = this.config?.get("git.excludedDirectories") || [];
    for (const name of configured) excluded.add(name);
    return excluded;
  }

  automaticRepositoryLimitReached() {
    const maximum = this.config?.get("git.maxCount") ?? 100;
    if (maximum === 0) return false;
    if (this.entriesById.size < maximum) return false;

    if (!this.didNotifyRepositoryLimit) {
      this.didNotifyRepositoryLimit = true;
      this.notificationManager?.addInfo("Repository discovery limit reached", {
        detail: `Lumine stopped automatic discovery after finding ${maximum} repositories. You can raise git.maxCount or add another repository manually.`,
        dismissable: true,
      });
    }
    return true;
  }

  fileChangesOutsideMoves(events) {
    // An explicit move's destination may contain a half-copied .git directory.
    // Keep it out of automatic discovery until the worker confirms the result.
    return events.flatMap((event) => {
      // Creation notices from the copy can arrive during explicit discovery.
      // Destructive or changed topology still invalidates an in-flight lookup.
      const options = { includeReconciliation: event.action === "created" && !event.oldPath };
      const pathIsMoving = this.isFileMoveDestination(event.path, options);
      const oldPathIsMoving = this.isFileMoveDestination(event.oldPath, options);
      if (!pathIsMoving && !oldPathIsMoving) return [event];
      if (event.oldPath && !oldPathIsMoving) {
        return [{ ...event, action: "deleted", path: event.oldPath, oldPath: undefined }];
      }
      if (event.path && !pathIsMoving) {
        return [{ ...event, action: "created", oldPath: undefined }];
      }
      return [];
    });
  }

  recordRepositoryDiscoveryChanges(events) {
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
          (isGitMarkerPath(parent) || this.gitDirectoryOwners.has(normalizePath(parent)))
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
    const revision = ++this.repositoryDiscoveryRevision;
    for (const changedPath of changedPaths) {
      this.repositoryDiscoveryChanges.delete(changedPath);
      this.repositoryDiscoveryChanges.set(changedPath, revision);
    }
    while (this.repositoryDiscoveryChanges.size > MAX_REPOSITORY_DISCOVERY_CHANGES) {
      const oldest = this.repositoryDiscoveryChanges.keys().next().value;
      this.repositoryDiscoveryDiscardedThrough = Math.max(
        this.repositoryDiscoveryDiscardedThrough,
        this.repositoryDiscoveryChanges.get(oldest),
      );
      this.repositoryDiscoveryChanges.delete(oldest);
    }
  }

  discoveredRepositoryChanged(repository, filePath, revision) {
    if (repository?.isDestroyed?.()) return true;
    if (revision === this.repositoryDiscoveryRevision) return false;
    if (revision < this.repositoryDiscoveryDiscardedThrough) return true;
    const paths = [
      filePath,
      ...(repository?.getWorkingDirectoryAliases?.() || [repository?.getWorkingDirectory?.()]),
      ...(repository?.getGitDirectoryAliases?.() || [repository?.getPath?.()]),
    ]
      .filter(Boolean)
      .map(normalizePath);
    for (const [changedPath, changedRevision] of this.repositoryDiscoveryChanges) {
      if (
        changedRevision > revision &&
        paths.some((candidate) => pathContainsNormalized(changedPath, candidate))
      )
        return true;
    }
    return false;
  }

  handleProjectFileChanges(events) {
    events = this.fileChangesOutsideMoves(events);
    // Discovery runs concurrently with this serialized lifecycle queue. Mark
    // changed topology at arrival so an older provider result cannot commit
    // after a later removal, even while another lifecycle batch is awaiting I/O.
    this.recordRepositoryDiscoveryChanges(events);
    const generation = this.fileChangeGeneration;
    const work = this.fileChangeValidationTail.then(async () => {
      if (this.destroyed || generation !== this.fileChangeGeneration) return;
      const aliasedEvents = await this.#moves.eventAliases(events);
      const routingEvents = this.fileChangesOutsideMoves(aliasedEvents);
      await this.#moves.rememberCreatedPaths(routingEvents, generation);
      this.#moves.rememberDeletedPaths(routingEvents, generation);
      this.#moves.invalidateAttempts(routingEvents);
      // Earlier discovery may have transferred an alias to a different
      // repository. Plan against routing as it exists when this batch reaches
      // the front of the serialized lifecycle queue, not when it first arrived.
      const refreshPlan = this.repositoryRefreshPlanForFileChanges(routingEvents);
      await this.removeUnavailableRepositories(refreshPlan.deletedRepositories, generation, {
        metadataRepositories: refreshPlan.metadataRepositories,
      });
      if (this.destroyed || generation !== this.fileChangeGeneration) return;
      await this.#moves.reconcile(generation);
      if (this.destroyed || generation !== this.fileChangeGeneration) return;
      this.scheduleRepositoryRefreshPlan(refreshPlan.pending, refreshPlan.worktreeUpdates);
      await this.discoverRepositoriesForFileChanges(events);
    });
    const settled = work.catch((error) => {
      console.error("Unable to update repositories from filesystem changes", error);
    });
    this.fileChangeValidationTail = settled;
    return settled;
  }

  async removeUnavailableRepositories(
    repositories,
    generation,
    { metadataRepositories = new Set() } = {},
  ) {
    if (repositories.size === 0 || generation !== this.fileChangeGeneration) return;
    const candidates = Array.from(repositories, (repository) =>
      this.entryByRepository.get(repository),
    ).filter(
      (entry) =>
        entry &&
        !entry.missing &&
        !entry.removing &&
        !entry.repository.isDestroyed?.() &&
        this.entriesById.get(entry.id) === entry,
    );

    await Promise.all(
      candidates.map(async (entry) => {
        const repository = entry.repository;
        let unavailable = false;
        if (repository.getType?.() === "git" && repository.getHostDescriptor) {
          try {
            const inspection = await inspectRepositoryDescriptorAsync(
              repository.getHostDescriptor(),
              { checkGitMetadata: metadataRepositories.has(repository) },
            );
            unavailable = !inspection.available;
          } catch (error) {
            // Permissions and malformed repository contents are operational Git
            // failures, not proof that this exact repository identity vanished.
            // Leave the entry registered so its next foreground request can
            // report the actionable error.
            if (isRepositoryUnavailableError(error)) unavailable = true;
          }
        } else {
          const requiredPaths = [
            { path: repository.getWorkingDirectory?.(), directory: true },
            { path: repository.getPath?.(), directory: true },
          ].filter(({ path: requiredPath }) => Boolean(requiredPath));
          unavailable = (
            await Promise.all(
              requiredPaths.map(({ path: requiredPath, directory }) =>
                pathIsUnavailable(requiredPath, { directory }),
              ),
            )
          ).some(Boolean);
        }
        if (
          unavailable &&
          !this.destroyed &&
          generation === this.fileChangeGeneration &&
          this.entriesById.get(entry.id) === entry
        ) {
          this.removeUnavailableEntry(entry);
        }
      }),
    );
  }

  // Refresh what window focus can actually have made stale.
  //
  // The project watcher reports changes whether or not the window is focused,
  // so a repository it fully covers — working directory and all Git metadata
  // inside a project root — learned about a terminal commit or checkout the
  // moment it happened, and regaining focus tells it nothing new. Focus
  // matters for the repositories the watcher cannot see (one followed through
  // an out-of-root buffer, one whose roots sit below its working tree), and
  // for the active repository, which gets a refresh as a safety net against
  // missed watcher events because its staleness is the one on screen.
  // Everything scheduled here stays subscriber-gated and debounced.
  handleWindowFocus() {
    if (this.destroyed || this.entriesById.size === 0) return;

    const roots = this.#rootIndex;
    for (const entry of this.entriesById.values()) {
      if (entry.missing || entry.repository.isDestroyed?.()) continue;
      if (entry.repository !== this.#selection.repository && this.watcherCovers(entry, roots)) {
        continue;
      }
      entry.repository.scheduleStatusSnapshotRefresh?.();
      entry.repository.scheduleRefsSnapshotRefresh?.();
    }
  }

  // Whether the project watcher sees everything that can change this
  // repository's snapshots: its working directory, private Git directory and
  // shared metadata all inside project roots. A worktree can keep private
  // metadata within the roots while its common refs/config remain outside.
  watcherCovers(entry, roots) {
    return watcherCovers(this, entry, roots);
  }

  // Keep the snapshots current with what actually happens on disk.
  //
  // A repository refreshes when one of its own buffers is saved and after its
  // own operations — which covers nothing that reaches the disk any other way.
  // A build run from the terminal, a `git commit` from a panel, a file a
  // package rewrites: every colour derived from Git would stay as it was until
  // something else asked for a refresh. The project already watches every
  // root, so route its events to the repository that owns them; this is what
  // lets handleWindowFocus leave watcher-covered repositories alone. Both
  // schedulers debounce, coalesce, and no-op without a subscriber, so even a
  // noisy batch costs one snapshot request per repository at most.
  repositoryRefreshPlanForFileChanges(events) {
    return repositoryRefreshPlanForFileChanges(this, this.#projectWorktreeUpdates, events);
  }

  /**
   * @public
   * @status experimental
   *
   * Observe ordinary updates under a checkout that is itself a native project
   * root with no other registered repositories. The callback receives
   * relative paths and Core's shared status refresh.
   * An empty path list requests a cache reset after the project roots change.
   * Use the lease's covers(event) before replacing any local update handling.
   * Metadata, other event types, and unarmed or retired coverage still need a
   * fallback.
   *
   * @param {GitRepository} repository - The registered working tree to observe.
   * @param {Function} callback - Receives {paths, statusRefresh}.
   * @returns {Object|null} A lease with ready, covers(event) and dispose().
   */
  observeProjectWorktreeUpdates(repository, callback) {
    const project = this.project;
    const entry = this.entryByRepository.get(repository);
    if (
      !project ||
      this.entriesById.size !== 1 ||
      !this.isLiveRoutingEntry(entry) ||
      repository.getType?.() !== "git"
    )
      return null;
    const root = repository.getWorkingDirectory();
    if (!root) return null;
    const gitDirectory = path.join(root, ".git");
    const repositoryDirectory = repository.getPath?.();
    const commonDirectory = repository.getCommonDirectory?.();
    if (
      !repositoryDirectory ||
      !commonDirectory ||
      normalizePath(repositoryDirectory) !== normalizePath(gitDirectory) ||
      normalizePath(commonDirectory) !== normalizePath(gitDirectory)
    )
      return null;
    const rootKey = normalizePath(root);
    const directory = project
      .getDirectories()
      .find(
        (item) => item instanceof ProjectDirectory && normalizePath(item.getPath()) === rootKey,
      );
    if (!directory || directory.onDidChangeFiles) return null;

    let watcher;
    let disposed = false;
    let covered = false;
    // Another repository's metadata can live inside this worktree outside any
    // .git directory. Leave those layouts to the existing watcher.
    const current = () =>
      !disposed &&
      watcher?.isDisposed === false &&
      this.project === project &&
      this.entriesById.size === 1 &&
      this.isLiveRoutingEntry(entry) &&
      this.routingDirectoryOwners.get(rootKey) === entry &&
      repository.getWorkingDirectory() === root &&
      project.getDirectories().includes(directory);
    const publish = (event) => {
      try {
        callback(event);
      } catch (error) {
        console.error("Unable to deliver project worktree updates", error);
      }
    };
    const ready = project.getWatcherPromise(directory.getPath()).then(
      (handle) => {
        watcher = handle;
        return (covered = current());
      },
      () => false,
    );
    const record = { current, publish };
    let records = this.#projectWorktreeUpdates.get(repository);
    if (!records) this.#projectWorktreeUpdates.set(repository, (records = new Set()));
    records.add(record);
    const roots = project.onDidChangePaths(() => {
      if (!disposed && !this.destroyed && watcher) publish({ paths: [], statusRefresh: null });
    });
    const topology = this.onDidChange(() => {
      const next = current();
      if (covered && !next) publish({ paths: [], statusRefresh: null });
      covered = next;
    });
    return {
      ready,
      covers: (event) =>
        current() && this.fileMoves.size === 0 && projectWorktreeUpdatePath(root, event) != null,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        roots.dispose();
        topology.dispose();
        records.delete(record);
        if (records.size === 0) this.#projectWorktreeUpdates.delete(repository);
      },
    };
  }

  scheduleRepositoryRefreshPlan(pending, worktreeUpdates) {
    for (const [repository, hint] of pending) {
      const entry = this.entryByRepository.get(repository);
      if (
        !entry ||
        entry.missing ||
        entry.removing ||
        this.entriesById.get(entry.id) !== entry ||
        repository.isDestroyed?.()
      ) {
        continue;
      }
      if (hint !== "refs") {
        const updates = worktreeUpdates?.get(repository);
        const subscriptions = updates
          ? [...(this.#projectWorktreeUpdates.get(repository) ?? [])].filter((record) =>
              record.current(),
            )
          : [];
        if (subscriptions.length) {
          const statusRefresh = repository.refreshStatusSnapshot({ debounce: true });
          statusRefresh.catch((error) => repository.reportBackgroundSnapshotError(error));
          const paths = Object.freeze([...updates]);
          const change = Object.freeze({ paths, statusRefresh });
          for (const record of subscriptions) {
            if (record.current()) record.publish(change);
          }
        } else repository.scheduleStatusSnapshotRefresh();
      }
      // Re-reading the refs costs several Git processes, so it is reserved for
      // the entries that can actually have moved a ref or a worktree.
      if (hint !== "status") repository.scheduleRefsSnapshotRefresh();
    }
  }

  // Which repositories one changed path belongs to, and where it sits inside
  // each one's Git directory.
  //
  // A path inside a Git directory routes by that directory rather than by a
  // working tree, because the two disagree for a linked worktree: its Git
  // directory lives under its main repository's, so a working-tree match hands
  // every one of its HEAD moves to the main repository and never tells the
  // worktree's own entry at all. The deepest Git directory containing the path
  // owns the change, exactly as the deepest working directory does for an
  // ordinary file.
  //
  // Every enclosing repository is told as well, classified by where the change
  // sits inside *its* Git directory — which says the right thing on its own: a
  // linked worktree's HEAD is `worktrees/<name>/HEAD` to the main repository,
  // and only its worktree list carries that, while a submodule's is
  // `modules/<name>/HEAD`, which does move the gitlink its status reports.
  changeContextsFor(changedPath, directoryPath, metadataRouting = null) {
    return changeContextsFor(this, changedPath, directoryPath, metadataRouting);
  }

  // The registered entries whose Git directory contains a directory, deepest
  // first, each with that directory's "/"-joined path inside it (`""` for the
  // Git directory itself).
  //
  // Both sides are aliases captured during asynchronous discovery, so matching
  // a watcher batch remains purely lexical even when it holds thousands of
  // directories.
  matchGitDirectories(directoryPath) {
    return matchGitDirectories(this, directoryPath);
  }

  discoverRepositoriesForFileChanges(events) {
    return discoverRepositoriesForFileChanges(this, (root) => this.#rootIndex.has(root), events);
  }

  trackBuffer(buffer) {
    return trackBuffer(this, buffer);
  }

  synchronizeBufferOwners() {
    // A destroyed Project detaches itself; root changes delivered afterwards
    // have no buffers to reconcile.
    if (!this.project) return;
    for (const buffer of this.project.getBuffers()) {
      const owner = this.bufferOwners.get(buffer);
      if (owner) owner.update();
      else this.trackBuffer(buffer);
    }
  }

  register(repository, { emit = true } = {}) {
    if (this.destroyed || !repository || repository.isDestroyed?.()) return null;

    const known = this.entryByRepository.get(repository);
    if (known) {
      const { addedRoutingDirectories, displacedEntries } =
        this.synchronizeRepositoryRouting(known);
      if (emit && addedRoutingDirectories.length > 0) {
        this.emitChange({
          added: [],
          removed: [],
          updated: [repository, ...Array.from(displacedEntries, (entry) => entry.repository)],
          rootsAdded: [],
          rootsRemoved: [],
          routingChangedPrefixes: addedRoutingDirectories,
        });
      }
      for (const displaced of displacedEntries) this.prune(displaced);
      return known;
    }

    const repositoryWorkingDirectory = repository.getWorkingDirectory();
    const gitDirectory = repository.getPath?.() || null;
    const workingDirectory = repositoryWorkingDirectory || gitDirectory;
    if (!workingDirectory) return null;
    const id = this.repositoryId(repository, repositoryWorkingDirectory);
    const existing = this.entriesById.get(id);
    if (existing) return existing;

    const entry = {
      id,
      repository,
      workingDirectory,
      workingDirectories: Array.from(
        new Set(
          (
            repository.getWorkingDirectoryAliases?.() || [
              workingDirectory,
              repository.openedWorkingDirectoryPath,
            ]
          ).filter(Boolean),
        ),
      ),
      routingDirectories: Array.from(
        new Set(
          (
            repository.getWorkingDirectoryAliases?.() || [
              workingDirectory,
              repository.openedWorkingDirectoryPath,
            ]
          )
            .filter(Boolean)
            .flatMap(pathAliases),
        ),
      ),
      // Deliberately not in routingDirectories: that array decides which paths
      // *belong* to the repository, and a Git directory belongs to no working
      // tree. Adding it there would let a `.git`-only path claim root
      // ownership in #overlapsProject.
      gitDirectoryAliases: Array.from(
        new Set(
          (repository.getGitDirectoryAliases?.() || [gitDirectory])
            .filter(Boolean)
            .flatMap(pathAliases),
        ),
      ),
      rootOwned: false,
      pendingRootReconciliation: false,
      bufferOwners: new Set(),
      manualOwners: new Set(),
      pins: new Set(),
      operationOwners: new Set(),
      operationQueue: null,
      operationImplementations: new Map(),
      operations: null,
      missing: false,
      newlyRegistered: true,
      removing: false,
      destroySubscription: null,
      unavailableSubscription: null,
      cachedStateSubscription: null,
    };

    entry.operationQueue = this.operationManager.createQueue(entry);

    entry.rootOwned = this.#overlapsProject(entry);

    entry.destroySubscription = repository.onDidDestroy(() => {
      if (!entry.removing) this.removeEntry(entry, { destroy: false });
    });
    entry.unavailableSubscription =
      repository.onDidBecomeUnavailable?.(({ error } = {}) =>
        this.removeUnavailableEntry(entry, error),
      ) || new Disposable();
    entry.cachedStateSubscription =
      repository.onDidChangeCachedState?.(() => this.emitRepositoryStateChange(repository)) ||
      new Disposable();

    this.entriesById.set(id, entry);
    this.entryByRepository.set(repository, entry);
    const displacedEntries = new Set();
    for (const directory of entry.routingDirectories) {
      const displaced = this.claimRoutingDirectory(entry, directory);
      if (displaced) displacedEntries.add(displaced);
    }
    for (const directory of entry.gitDirectoryAliases) {
      const displaced = this.claimGitDirectory(entry, directory);
      if (displaced) displacedEntries.add(displaced);
    }
    entry.operations = new RepositoryOperations(this, repository);
    repository.setOperations?.(entry.operations);

    if (emit) {
      entry.newlyRegistered = false;
      this.emitChange({
        added: [repository],
        removed: [],
        updated: Array.from(displacedEntries, (displaced) => displaced.repository),
        rootsAdded: [],
        rootsRemoved: [],
        routingChangedPrefixes: [...entry.routingDirectories, ...entry.gitDirectoryAliases],
      });
    }
    for (const displaced of displacedEntries) this.prune(displaced);

    this.#selection.repositoryRegistered();

    return entry;
  }

  repositoryId(repository, workingDirectory) {
    const gitDirectory = repository.getPath?.() || workingDirectory;
    return `${normalizePath(workingDirectory || gitDirectory)}\0${normalizePath(gitDirectory)}`;
  }

  synchronizeRepositoryRouting(entry) {
    const directories = entry.repository.getWorkingDirectoryAliases?.() || [
      entry.workingDirectory,
      entry.repository.openedWorkingDirectoryPath,
    ];
    const addedRoutingDirectories = [];
    const displacedEntries = new Set();
    for (const directory of directories.filter(Boolean)) {
      if (!entry.workingDirectories.includes(directory)) entry.workingDirectories.push(directory);
      for (const alias of pathAliases(directory)) {
        if (!entry.routingDirectories.includes(alias)) {
          entry.routingDirectories.push(alias);
          addedRoutingDirectories.push(alias);
        }
        const displaced = this.claimRoutingDirectory(entry, alias);
        if (displaced) {
          displacedEntries.add(displaced);
          if (!addedRoutingDirectories.includes(alias)) addedRoutingDirectories.push(alias);
        }
      }
    }
    for (const directory of entry.repository.getGitDirectoryAliases?.() || []) {
      for (const alias of pathAliases(directory)) {
        if (!entry.gitDirectoryAliases.includes(alias)) {
          entry.gitDirectoryAliases.push(alias);
          addedRoutingDirectories.push(alias);
        }
        const displaced = this.claimGitDirectory(entry, alias);
        if (displaced) {
          displacedEntries.add(displaced);
          if (!addedRoutingDirectories.includes(alias)) addedRoutingDirectories.push(alias);
        }
      }
    }
    if (addedRoutingDirectories.length > 0) entry.rootOwned ||= this.#overlapsProject(entry);
    return { addedRoutingDirectories, displacedEntries };
  }

  claimRoutingDirectory(entry, directory) {
    const owner = this.routingDirectoryOwners.get(directory);
    if (owner === entry) return null;
    this.routingDirectoryOwners.set(directory, entry);
    if (!owner) return null;

    owner.routingDirectories = owner.routingDirectories.filter(
      (candidate) => candidate !== directory,
    );
    owner.repository.removeWorkingDirectoryAlias?.(directory);
    owner.rootOwned = this.#overlapsProject(owner);
    return owner;
  }

  claimGitDirectory(entry, directory) {
    const owner = this.gitDirectoryOwners.get(directory);
    if (owner === entry) return null;
    this.gitDirectoryOwners.set(directory, entry);
    if (!owner) return null;

    owner.gitDirectoryAliases = owner.gitDirectoryAliases.filter(
      (candidate) => candidate !== directory,
    );
    owner.repository.removeGitDirectoryAlias?.(directory);
    return owner;
  }

  hasRepository(repository) {
    const entry = this.entryByRepository.get(repository);
    return Boolean(entry && this.entriesById.get(entry.id) === entry);
  }

  // Root leases are recomputed together on every change of membership.
  // An entry only needs to know whether any project owns it. This includes
  // projects nested below the working directory as well as repositories in it.
  #overlapsProject(entry) {
    return (
      this.rootPaths.length > 0 &&
      entry.routingDirectories.some((directory) => this.#rootIndex.overlaps(directory))
    );
  }

  hasOwners(entry) {
    return (
      entry.rootOwned ||
      entry.pendingRootReconciliation ||
      entry.bufferOwners.size > 0 ||
      entry.manualOwners.size > 0 ||
      entry.pins.size > 0 ||
      entry.operationOwners.size > 0
    );
  }

  prune(entry) {
    if (!entry || entry.removing || this.hasOwners(entry)) return;
    this.removeEntry(entry, { destroy: true });
  }

  removeUnavailableEntry(entry, error) {
    if (!entry || entry.removing || this.entriesById.get(entry.id) !== entry) return;
    if (error?.code !== "ERR_GIT_REPOSITORY_UNTRUSTED") {
      this.#moves.rememberRemoval(entry);
      this.#moves.scheduleReconciliation();
    }
    entry.missing = true;
    entry.rootOwned = false;
    entry.pendingRootReconciliation = false;
    // A lease keeps a usable repository alive across root changes. Remove an
    // unavailable entry and let normal discovery create a fresh one.
    this.removeEntry(entry, { destroy: true });
  }

  removeEntry(entry, { emit = true, destroy = false } = {}) {
    if (!entry || entry.removing || !this.entriesById.has(entry.id)) return;
    entry.removing = true;
    this.entriesById.delete(entry.id);
    this.entryByRepository.delete(entry.repository);
    for (const directory of entry.routingDirectories) {
      if (this.routingDirectoryOwners.get(directory) === entry) {
        this.routingDirectoryOwners.delete(directory);
      }
    }
    for (const directory of entry.gitDirectoryAliases) {
      if (this.gitDirectoryOwners.get(directory) === entry) {
        this.gitDirectoryOwners.delete(directory);
      }
    }
    const activeCleanup = this.#selection.repositoryRemoved(entry.repository);
    completeCleanup(
      [
        () => entry.destroySubscription.dispose(),
        () => entry.unavailableSubscription.dispose(),
        () => entry.cachedStateSubscription.dispose(),
        () => this.disposeOperationImplementations(entry),
        () => entry.repository.setOperations?.(null),
        ...activeCleanup,
        () => {
          if (destroy && !entry.repository.isDestroyed?.()) entry.repository.destroy();
        },
        (collectError) => {
          if (emit && !this.destroyed) {
            this.emitChange(
              {
                added: [],
                removed: [entry.repository],
                updated: [],
                rootsAdded: [],
                rootsRemoved: [],
                routingChangedPrefixes: [...entry.routingDirectories, ...entry.gitDirectoryAliases],
              },
              collectError,
            );
          }
        },
      ],
      "Unable to remove the repository cleanly",
    );
  }

  emitChange(change, collectError) {
    if (this.destroyed) return;
    const notify = collectError
      ? (callback) => {
          try {
            callback();
          } catch (error) {
            collectError(error);
          }
        }
      : (callback) => callback();
    notify(() => this.project?.invalidateRepositoryPathCache?.(change.routingChangedPrefixes));
    notify(() => this.synchronizeConsumersForRoutingChange(change.routingChangedPrefixes));
    this.version++;
    const event = Object.freeze({ version: this.version, ...change });

    for (const repository of change.added) {
      notify(() => this.emitter.emit("did-add-repository", repository));
    }
    for (const repository of change.removed) {
      notify(() => this.emitter.emit("did-remove-repository", repository));
    }
    for (const repository of new Set(change.updated)) {
      notify(() => this.emitRepositoryStateChange(repository));
    }
    notify(() => this.emitter.emit("did-change", event));
  }

  synchronizeConsumersForRoutingChange(prefixes) {
    const normalizedPrefixes = (prefixes || []).filter(Boolean).map(normalizePath);
    if (normalizedPrefixes.length === 0) return;
    const affected = (filePath) => {
      const normalizedPath = normalizePath(filePath);
      return normalizedPrefixes.some((prefix) => pathContainsNormalized(prefix, normalizedPath));
    };

    for (const [buffer, owner] of this.bufferOwners) {
      const bufferPath = buffer.getPath?.();
      if (bufferPath && affected(bufferPath)) owner.update?.({ discover: false });
    }

    this.#selection.routingChanged(affected);
  }
};

module.exports.pathContains = pathContains;
module.exports.pathDepth = pathDepth;
