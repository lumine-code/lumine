const path = require("path");

const fs = require("@lumine-code/fs-plus");
const { Emitter, CompositeDisposable } = require("@lumine-code/event-kit");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");
const { AlwaysIgnoredNames, compile } = require("../directories/ignored-names");
const FileIndexDirectoryTree = require("./file-index-directory-tree");
const FileIndexLinks = require("./file-index-links");

// ripgrep hands over 100 paths at a time, so a 100k-file crawl would fire a
// thousand callbacks. Deltas are coalesced into one emission per window. The
// window is armed by the first change and is NOT extended by later ones, so a
// continuous stream cannot starve delivery — the same contract as
// `GitRepository::scheduleStatusSnapshotRefresh`.
const EmitDebounceMs = 100;

// How long a root that needs re-crawling waits before it gets one. Long enough
// that an install or a checkout costs a handful of crawls rather than one per
// batch; short enough that the index is never stale for more than a couple of
// seconds after the writes stop.
const ReconcileDebounceMs = 2000;

// A batch that creates more paths than this under one root is a bulk operation —
// an install, a checkout, a clone, an extract. Deciding each one's fate in
// process is both expensive and wrong, so the whole burst is dropped and the
// root is re-crawled instead, which is cheaper AND exact. See `admitCreated`.
const CreatedBurstLimit = 100;
const CreatedAdmissionConcurrency = 8;
const WorkSliceMs = 5;
const WorkClockCheckInterval = 64;

// A safety valve for very large projects or overly broad roots: retaining an
// unbounded index would take the window down.
const PathLimitPerRoot = 500000;

// Never indexed, whatever `core.ignoredNames` says. The crawler applies the
// same list, so a created path cannot enter the index only to vanish on refresh.
const alwaysIgnoredMatcher = compile(AlwaysIgnoredNames);

// A root that is not a local absolute directory cannot be crawled: ripgrep would
// be spawned with a URI as its working directory. Custom directory providers
// supply these.
const UriScheme = /^[A-Za-z][A-Za-z0-9+\-.]*:\/\//;

const caseInsensitive = fs.isCaseInsensitive();
const fold = caseInsensitive ? (aPath) => aPath.toLowerCase() : (aPath) => aPath;

const toPosix = path.sep === "/" ? (aPath) => aPath : (aPath) => aPath.split(path.sep).join("/");

/**
 * @private
 *
 * A live index of every file under a project's root directories.
 *
 * One crawl, shared. Reached only through the file-path methods on
 * {@link Project} — this class is an implementation detail and has no stable
 * shape of its own.
 *
 * The index applies core policy only — `core.ignoredNames`,
 * `core.excludeVcsIgnoredPaths`, `core.followSymlinks` — so it is a superset of
 * what any one consumer wants, and package-specific exclusions stay cheap
 * read-time filters over it.
 */
module.exports = class FileIndex {
  constructor({ config } = {}) {
    this.config = config;
    this.project = null;
    this.destroyed = false;

    this.emitter = new Emitter();
    this.projectSubscriptions = new CompositeDisposable();

    // Registered root path -> entry. The registered spelling is the index's
    // spelling, matching `Project::getPaths` and `Project::relativizePath`.
    this.entries = new Map();

    // Absolute path -> how many roots hold it. Nested roots are crawled
    // independently, so one file can belong to two of them; counting is what
    // keeps a removal from one root from reporting a file the other still has.
    // The map doubles as the global path set, so `getPaths` needs no union.
    this.refCounts = new Map();
    this.cachedPaths = null;

    this.pendingAdded = new Set();
    this.pendingRemoved = new Set();
    this.emitTimer = null;
    this.fileEventQueue = [];
    this.fileEventsRunning = false;
    this.eventWork = null;
    this.rootRemovalWork = new Set();

    this.ignoredNamesMatcher = null;
    this.ignoreSource = null;
  }

  /**
   * @category Lifecycle
   */

  attachProject(project) {
    if (this.destroyed) throw new Error("Cannot attach a destroyed FileIndex");
    this.project = project;

    this.projectSubscriptions.dispose();
    this.projectSubscriptions = new CompositeDisposable();
    this.projectSubscriptions.add(
      project.onDidChangePaths(() => this.reconcileRoots()),
      project.onDidChangeFiles((events) => this.handleFileEvents(events)),
    );
    if (project.onDidInvalidateFiles) {
      this.projectSubscriptions.add(
        project.onDidInvalidateFiles(({ rootPaths }) => this.refresh({ rootPaths })),
      );
    }

    const config = this.getConfig();
    if (config) {
      // These three are the whole of the index's policy, so a change to any of
      // them invalidates every root.
      for (const key of [
        "core.ignoredNames",
        "core.followSymlinks",
        "core.excludeVcsIgnoredPaths",
      ]) {
        this.projectSubscriptions.add(config.onDidChange(key, () => this.refreshForPolicyChange()));
      }
    }

    this.reconcileRoots();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const failures = [];
    captureLifecycleError(failures, () => this.projectSubscriptions.dispose());
    this.clearEmitTimer();
    for (const entry of this.entries.values())
      captureLifecycleError(failures, () => this.teardownEntry(entry));
    this.entries.clear();
    this.refCounts.clear();
    this.cachedPaths = null;
    this.pendingAdded.clear();
    this.pendingRemoved.clear();
    captureLifecycleError(failures, () => this.emitter.dispose());
    this.project = null;
    this.fileEventQueue.length = 0;
    throwLifecycleErrors(failures, "Unable to release the file index");
  }

  getConfig() {
    return this.config ?? global.lumine?.config ?? null;
  }

  /**
   * @category Reading
   */

  observe(callback) {
    // The whole index as one `added` batch, so a consumer has exactly one code
    // path: apply `removed`, then apply `added`. Copied rather than shared,
    // because the deltas are documented as the index's own arrays to keep.
    callback({ added: this.getPaths().slice(), removed: [], indexing: this.isIndexing() });
    return this.emitter.on("did-change", callback);
  }

  getPaths() {
    this.cachedPaths ??= Array.from(this.refCounts.keys());
    return this.cachedPaths;
  }

  getPathsForRoot(root) {
    const rootPath = typeof root === "string" ? root : root?.getPath?.();
    const entry = rootPath == null ? null : this.entries.get(rootPath);
    if (!entry) return [];
    entry.cachedPaths ??= Array.from(entry.paths);
    return entry.cachedPaths;
  }

  has(filePath) {
    return this.refCounts.has(filePath);
  }

  getPathCount() {
    return this.refCounts.size;
  }

  getRootPaths() {
    return Array.from(this.entries.keys());
  }

  isIndexing() {
    for (const entry of this.entries.values()) {
      if (entry.crawl) return true;
    }
    return false;
  }

  /**
   * @category Roots
   */

  reconcileRoots() {
    if (this.destroyed || !this.project) return;

    // Deliberately not reading the `did-change-paths` argument: `setPaths` emits
    // the array it was given while every other site emits `getPaths()`, and a
    // file path handed to `setPaths` becomes its parent directory, so the
    // argument can name a root that does not exist.
    const directories = this.project.getDirectories();
    const seen = new Set();

    for (const directory of directories) {
      const rootPath = directory.getPath();
      if (!this.isCrawlableRoot(rootPath)) continue;
      seen.add(rootPath);

      let entry = this.entries.get(rootPath);
      if (!entry) {
        entry = this.createEntry(directory);
        this.entries.set(rootPath, entry);
        this.startCrawl(entry);
      } else if (entry.directory !== directory) {
        // `setPaths` rebuilds its `ProjectDirectory` instances, and the realpath
        // memo lives on the instance. Rebind so it stays useful.
        entry.directory = directory;
      }
    }

    let cancelledCrawl = false;
    for (const [rootPath, entry] of Array.from(this.entries)) {
      if (seen.has(rootPath)) continue;
      cancelledCrawl ||= entry.crawl != null;
      this.dropEntry(entry);
      this.entries.delete(rootPath);
    }

    this.scheduleEmit(cancelledCrawl && !this.isIndexing());
  }

  // A root that is not a local absolute directory cannot be crawled. Both tests
  // earn their place: a directory provider hands back its URI untouched, while
  // one that has been through `path.normalize` arrives mangled into something
  // relative (`ssh://host/x` becomes `.\ssh:\host\x` on Windows).
  isCrawlableRoot(rootPath) {
    if (typeof rootPath !== "string" || rootPath.length === 0) return false;
    if (UriScheme.test(rootPath)) return false;
    return path.isAbsolute(rootPath);
  }

  createEntry(directory) {
    const rootPath = directory.getPath();
    const entry = {
      directory,
      rootPath,
      paths: new Set(),
      pathTree: new FileIndexDirectoryTree(rootPath),
      cachedPaths: null,
      seeded: false,
      truncated: false,
      truncationWarningShown: false,
      crawl: null,
      generation: 0,
      staging: null,
      stagingTree: null,
      suppressed: null,
      revived: null,
      changeSequence: 0,
      pendingAdmissions: new Map(),
      pendingTree: new FileIndexDirectoryTree(rootPath),
      admissionWork: new Set(),
      finishWork: null,
      links: null,
      linkChanges: new Set(),
      linkRefresh: null,
      linkCrawl: null,
      dirty: false,
      reconcileTimer: null,
    };
    this.resolveEntryPaths(entry);
    return entry;
  }

  // The realpath is re-read at every crawl: a root can be re-pointed at another
  // target while the window is open, and that is the right granularity to notice.
  // `getRealPathSync` returns the unresolved path when it cannot resolve, which
  // makes the reconciliation below the identity — no branch needed.
  resolveEntryPaths(entry) {
    const realPath = entry.directory.getRealPathSync?.() ?? entry.rootPath;
    entry.foldedRoot = fold(entry.rootPath);
    entry.foldedRootPrefix = fold(entry.rootPath + path.sep);
    entry.foldedReal = fold(realPath);
    entry.foldedRealPrefix = fold(realPath + path.sep);
  }

  dropEntry(entry) {
    this.teardownEntry(entry);
    const work = this.runWork(this.removeRootPaths(entry));
    if (work) {
      this.rootRemovalWork.add(work);
      work.finally(() => this.rootRemovalWork.delete(work));
    }
  }

  *removeRootPaths(entry) {
    for (const filePath of entry.paths) {
      if (this.destroyed) return;
      this.removeFromRoot(entry, filePath);
      yield;
    }
    this.scheduleEmit();
  }

  teardownEntry(entry) {
    entry.generation += 1;
    const failures = [];
    captureLifecycleError(failures, () => entry.links?.dispose());
    entry.links = null;
    captureLifecycleError(failures, () => entry.linkCrawl?.cancel());
    entry.linkCrawl = null;
    entry.linkChanges.clear();
    captureLifecycleError(failures, () => entry.crawl?.cancel());
    entry.crawl = null;
    entry.staging = null;
    entry.stagingTree = null;
    entry.suppressed = null;
    entry.revived = null;
    entry.pendingAdmissions.clear();
    entry.pendingTree = new FileIndexDirectoryTree(entry.rootPath);
    if (entry.reconcileTimer != null) {
      clearTimeout(entry.reconcileTimer);
      entry.reconcileTimer = null;
    }
    throwLifecycleErrors(failures, "Unable to release the indexed project root");
  }

  /**
   * @category Crawling
   */

  startCrawl(entry) {
    if (this.destroyed || !this.project) return;

    const generation = ++entry.generation;
    if (entry.crawl) entry.crawl.cancel();
    entry.linkCrawl?.cancel();
    entry.linkChanges.clear();

    this.resolveEntryPaths(entry);
    // The first enumeration streams directly into the live set. If another
    // crawl supersedes it midway, keep the partial results visible but track
    // the new generation separately so it can retire obsolete paths.
    const streaming = !entry.seeded;
    entry.staging = streaming && entry.paths.size === 0 ? entry.paths : new Set();
    entry.stagingTree = null;
    entry.suppressed = null;
    entry.revived = null;
    entry.pendingAdmissions.clear();
    entry.pendingTree = new FileIndexDirectoryTree(entry.rootPath);
    entry.dirty = false;
    entry.truncated = false;

    if (!this.getConfig()?.get("core.followSymlinks")) {
      entry.links?.dispose();
      entry.links = null;
    } else if (!entry.links && this.project.fileWatchClient) {
      entry.links = new FileIndexLinks(
        this.project.fileWatchClient,
        (link) => this.queueLinkChange(entry, link),
        (error) => this.warnLinkFailure(entry, error),
      );
    }
    const linkScan = entry.links ? { links: new Map() } : undefined;
    // Unknown until this listing succeeds. Queue literal paths behind the
    // listing instead of admitting watcher replays into the staging set.
    entry.needsPolicyCheck = null;

    // The crawler schedules child processes across calls. Keep one request
    // per root for independent cancellation and membership under nested roots.
    const crawl = this.project.crawl({
      directoryPaths: [entry.rootPath],
      linkScan,
      didFindPaths: (paths) => {
        // A callback queued by a previous provider must not mutate this crawl.
        if (entry.generation !== generation || !entry.staging || entry.truncated) return;
        for (const filePath of paths) {
          if (entry.suppressed && this.isSuppressed(entry, filePath)) continue;
          if (entry.staging.size >= PathLimitPerRoot) {
            this.truncate(entry);
            return;
          }
          if (entry.staging !== entry.paths) entry.staging.add(filePath);
          if (streaming) {
            this.addToRoot(entry, filePath);
          } else if (!entry.paths.has(filePath)) {
            // Deletions can reach existing files through the live tree. Only
            // paths waiting to become visible need a second directory index.
            entry.stagingTree ??= new FileIndexDirectoryTree(entry.rootPath);
            entry.stagingTree.add(filePath);
          }
        }
        if (streaming) this.scheduleEmit();
      },
    });

    entry.crawl = crawl;
    return crawl.then(
      () => {
        if (entry.generation !== generation) return;
        entry.finishWork = this.runWork(this.finishCrawl(entry, generation, linkScan));
        return entry.finishWork;
      },
      (error) => {
        if (entry.generation !== generation) return;
        // A partial refresh cannot prove that any unseen path disappeared.
        // Drop its staging area and retire the loading state for this root.
        entry.crawl = null;
        entry.staging = null;
        entry.stagingTree = null;
        this.clearSuppressionIfIdle(entry);
        this.flushLinkChanges(entry);
        this.flushEmit();
        this.project?.notificationManager?.addWarning("Unable to finish indexing project folder", {
          detail: `${entry.rootPath}\n${error?.message ?? error}`,
          dismissable: true,
        });
      },
    );
  }

  *finishCrawl(entry, generation, linkScan) {
    const staging = entry.staging ?? new Set();

    if (staging !== entry.paths) {
      for (const filePath of entry.paths) {
        if (this.destroyed || entry.generation !== generation) return;
        if (!staging.has(filePath)) this.removeFromRoot(entry, filePath);
        yield;
      }
    }
    if (entry.stagingTree) {
      // Iterate the set in discovery order, regardless of directory layout.
      for (const filePath of staging) {
        if (this.destroyed || entry.generation !== generation) return;
        this.addToRoot(entry, filePath);
        yield;
      }
    }

    if (this.destroyed || entry.generation !== generation) return;
    entry.crawl = null;
    entry.staging = null;
    entry.stagingTree = null;
    entry.seeded = true;
    this.clearSuppressionIfIdle(entry);
    // An ignore-file event during this listing can supersede its rules.
    entry.needsPolicyCheck ??= Boolean(linkScan?.needsPolicyCheck);
    if (linkScan) this.bindLinks(entry, linkScan.links);
    this.flushLinkChanges(entry);

    // Flush rather than schedule, so `indexing` going false always arrives with
    // an emission and a consumer's spinner clears in exactly one place.
    this.flushEmit();
  }

  truncate(entry) {
    if (entry.truncated) return;
    entry.truncated = true;
    if (entry.crawl) entry.crawl.cancel();
    // The limit applies to every crawl, but its warning belongs to the open
    // root. Automatic reconciliation and manual refresh must not repeat it.
    if (entry.truncationWarningShown) return;
    entry.truncationWarningShown = true;
    const notifications = this.project?.notificationManager;
    notifications?.addWarning("Project is too large to index", {
      detail: `Path: ${entry.rootPath}`,
      description:
        `The project root holds more than ${PathLimitPerRoot} files, so the file ` +
        "index stopped there. The file finder and path suggestions will not list them all. " +
        (this.getConfig()?.get("core.excludeVcsIgnoredPaths") === false
          ? "VCS-ignored paths are currently included, so dependency or build-output directories may be the cause."
          : "Exclude dependency or build-output directories using core.ignoredNames, or open a narrower project root."),
      dismissable: true,
    });
  }

  refresh(options = {}) {
    if (this.destroyed || !this.project) return Promise.resolve();
    const entries = options.rootPaths
      ? options.rootPaths.map((rootPath) => this.entries.get(rootPath)).filter(Boolean)
      : Array.from(this.entries.values());
    return Promise.all(entries.map((entry) => this.startCrawl(entry))).then(() => undefined);
  }

  refreshForPolicyChange() {
    this.ignoredNamesMatcher = null;
    this.ignoreSource = null;
    this.refresh();
  }

  markDirty(entry) {
    entry.dirty = true;
    if (entry.reconcileTimer != null) return;
    entry.reconcileTimer = setTimeout(() => {
      entry.reconcileTimer = null;
      if (this.destroyed || this.entries.get(entry.rootPath) !== entry) return;
      if (!entry.dirty) return;
      this.startCrawl(entry);
    }, ReconcileDebounceMs);
  }

  warnLinkFailure(entry, error) {
    if (this.entries.get(entry.rootPath) !== entry || !entry.links) return;
    this.project?.notificationManager?.addWarning("Unable to observe project link", {
      detail: `${entry.rootPath}\n${error.message}`,
      dismissable: true,
    });
  }

  bindLinks(entry, links, scopes) {
    for (const [link, kind] of links) {
      // Broken links can be reported before a target can be classified.
      if (kind === "missing" && this.isIgnoredRelativePath(path.relative(entry.rootPath, link)))
        links.delete(link);
    }
    entry.links.reconcile(links, scopes);
  }

  queueLinkChange(entry, link) {
    if (!entry.links) return;
    entry.linkChanges.add(link);
    this.flushLinkChanges(entry);
  }

  // The change and invalidation events of a single rebind often arrive
  // together. Coalesce them, and serialize overlapping alias subtrees. An
  // in-flight full listing publishes first so it cannot overwrite the delta.
  flushLinkChanges(entry) {
    if (entry.crawl || entry.linkRefresh || !entry.linkChanges.size) return;
    entry.linkRefresh = new Promise((resolve) => setImmediate(resolve))
      .then(async () => {
        while (entry.linkChanges.size && !entry.crawl && entry.links) {
          const batch = Array.from(entry.linkChanges);
          entry.linkChanges.clear();
          const generation = entry.generation;
          try {
            await this.refreshLinks(entry, batch, generation);
          } catch (error) {
            if (entry.generation === generation) this.warnLinkFailure(entry, error);
          } finally {
            entry.linkCrawl = null;
            this.clearSuppressionIfIdle(entry);
          }
        }
      })
      .finally(() => {
        entry.linkRefresh = null;
        this.flushLinkChanges(entry);
      });
  }

  async refreshLinks(entry, batch, generation) {
    const sequence = entry.changeSequence;
    const found = new Set();
    const links = new Map();
    const scopes = batch.map((link) => path.relative(entry.rootPath, link));
    entry.linkCrawl = this.project.crawl({
      directoryPaths: [entry.rootPath],
      linkScan: { scopes, links },
      didFindPaths: (paths) => {
        for (const file of paths) {
          if (found.size >= PathLimitPerRoot) {
            this.truncate(entry);
            entry.linkCrawl.cancel();
            break;
          }
          found.add(file);
        }
      },
    });
    await entry.linkCrawl;
    if (entry.generation !== generation) return;
    await this.runWork(this.applyLinkPaths(entry, generation, batch, found, sequence));
    if (entry.generation !== generation) return;
    if (entry.suppressed) {
      for (const link of links.keys()) {
        if (this.deletionSequence(entry, link) > sequence) links.delete(link);
      }
    }
    this.bindLinks(entry, links, batch);
    this.scheduleEmit();
  }

  *applyLinkPaths(entry, generation, batch, found, sequence) {
    for (const link of batch) {
      for (const file of entry.pathTree.pathsUnder(link)) {
        if (entry.generation !== generation) return;
        if (!found.has(file)) this.removeFromRoot(entry, file);
        yield;
      }
    }
    for (const file of found) {
      if (entry.generation !== generation) return;
      if (entry.suppressed && this.deletionSequence(entry, file) > sequence) continue;
      if (entry.paths.size >= PathLimitPerRoot && !entry.paths.has(file)) {
        this.truncate(entry);
        return;
      }
      this.addToRoot(entry, file);
      yield;
    }
  }

  /**
   * @category Filesystem events
   */

  handleFileEvents(events) {
    if (this.destroyed || this.entries.size === 0) return;
    this.fileEventQueue.push({
      events,
      generations: new Map(Array.from(this.entries.values(), (entry) => [entry, entry.generation])),
    });
    if (this.fileEventsRunning) return;
    this.fileEventsRunning = true;
    this.eventWork = this.runWork(this.processFileEventQueue());
  }

  *processFileEventQueue() {
    try {
      while (!this.destroyed && this.fileEventQueue.length > 0) {
        const { events, generations } = this.fileEventQueue.shift();
        yield* this.processFileEvents(events, generations);
      }
    } finally {
      this.fileEventsRunning = false;
    }
  }

  *processFileEvents(events, generations) {
    let clearedRepositoryCache = false;
    for (const event of events) {
      if (this.destroyed) return;
      // A sibling in this same watcher batch must not reuse the enclosing
      // repository cached before a nested repository appeared (or vanished).
      // Clearing is memory-only; each affected root is also reconciled by its
      // authoritative crawl.
      for (const eventPath of [event.path, event.oldPath]) {
        if (!eventPath || path.basename(eventPath) !== ".git") continue;
        if (!clearedRepositoryCache) {
          this.project?.clearRepositoryPathCache?.();
          clearedRepositoryCache = true;
        }
        this.markRootsContainingPathDirty(eventPath, generations);
      }
      yield;
    }

    // Attribution and the ignore decision are both properties of the event's
    // directory, and a batch runs to thousands of events during an install or a
    // checkout — so classify each directory once and reuse it. This is what
    // keeps a burst under an ignored tree cheap: every path in it resolves
    // through one rejected directory.
    const directoryCache = new Map();
    const created = new Map();
    let rootsByPath;

    for (const event of events) {
      if (this.destroyed) return;
      const eventPath = event.path;
      if (!eventPath) continue;

      if (this.isIgnoreRuleFile(eventPath)) {
        this.markRootsContainingPathDirty(eventPath, generations);
      }

      // Custom providers can send a rename as one event. Apply its deletion first.
      const renamed = event.action === "renamed";
      if (renamed && event.oldPath && this.isIgnoreRuleFile(event.oldPath))
        this.markRootsContainingPathDirty(event.oldPath, generations);
      const removed = event.action === "deleted" ? eventPath : renamed && event.oldPath;
      if (removed) {
        rootsByPath ??= this.indexRootAliases(generations);
        yield* this.handleDeleted(removed, directoryCache, generations, rootsByPath);
      }
      if (renamed || event.action === "created")
        this.collectCreated(eventPath, directoryCache, created, generations);
      yield;
    }

    this.admitCreated(created, generations);
    this.scheduleEmit();
  }

  markRootsContainingPathDirty(eventPath, generations) {
    const folded = fold(eventPath);
    for (const entry of generations.keys()) {
      if (
        this.isCurrentEventEntry(entry, generations) &&
        this.toIndexPath(entry, eventPath, folded) != null
      ) {
        entry.needsPolicyCheck = true;
        this.markDirty(entry);
      }
    }
  }

  // Returns the matching roots for a path's *directory*, each with the index
  // spelling of that directory, or null when the path is under no root or under
  // an ignored one.
  attribute(eventPath, directoryCache) {
    const directoryPath = path.dirname(eventPath);
    let matches = directoryCache.get(directoryPath);
    if (matches === undefined) {
      matches = this.attributeDirectory(directoryPath);
      directoryCache.set(directoryPath, matches);
    }
    return matches;
  }

  attributeDirectory(directoryPath) {
    const matches = [];
    const folded = fold(directoryPath);
    for (const entry of this.entries.values()) {
      const indexDirectory = this.toIndexPath(entry, directoryPath, folded);
      if (indexDirectory == null) continue;

      const relativeDirectory =
        indexDirectory === entry.rootPath
          ? ""
          : indexDirectory.slice(entry.rootPath.length + path.sep.length);
      if (relativeDirectory && this.isIgnoredRelativePath(relativeDirectory)) continue;

      matches.push({
        entry,
        prefix: indexDirectory + path.sep,
        relativeDirectory: toPosix(relativeDirectory),
      });
    }
    return matches.length > 0 ? matches : null;
  }

  // Watcher events are spelled the way the root was registered, so the first
  // test wins for every ordinary root. The realpath is still tried, because a
  // custom directory provider's `onDidChangeFiles` reports whatever it likes.
  // Slice by the folded prefix rather than rejoining: folding preserves length,
  // so the tail keeps the case the filesystem gave it.
  toIndexPath(entry, absolutePath, folded = fold(absolutePath)) {
    if (folded === entry.foldedRoot || folded === entry.foldedReal) return entry.rootPath;
    if (folded.startsWith(entry.foldedRootPrefix)) {
      return entry.rootPath + path.sep + absolutePath.slice(entry.foldedRootPrefix.length);
    }
    if (
      entry.foldedRealPrefix !== entry.foldedRootPrefix &&
      folded.startsWith(entry.foldedRealPrefix)
    ) {
      return entry.rootPath + path.sep + absolutePath.slice(entry.foldedRealPrefix.length);
    }
    return null;
  }

  collectCreated(eventPath, directoryCache, created, generations) {
    const matches = this.attribute(eventPath, directoryCache);
    if (!matches) return;
    const basename = path.basename(eventPath);
    for (const match of matches) {
      if (!this.isCurrentEventEntry(match.entry, generations)) continue;
      let batch = created.get(match.entry);
      const indexPath = match.prefix + basename;
      if (batch?.length > CreatedBurstLimit) {
        // This root is already headed for a crawl. Supersede an earlier
        // admission for this path without retaining the rest of the burst.
        if (match.entry.pendingAdmissions.delete(indexPath))
          match.entry.pendingTree.delete(indexPath);
        continue;
      }
      if (this.isIgnoredLeaf(basename, match.relativeDirectory)) continue;
      if (!batch) {
        batch = [];
        created.set(match.entry, batch);
      }
      const token = { sequence: ++match.entry.changeSequence };
      match.entry.pendingAdmissions.set(indexPath, token);
      match.entry.pendingTree.add(indexPath);
      batch.push({ indexPath, token });
    }
  }

  // Small batches are checked against the repository asynchronously before
  // admission. Large bursts are cheaper and more exact as one ripgrep crawl.
  admitCreated(created, generations) {
    for (const [entry, batch] of created) {
      if (!this.isCurrentEventEntry(entry, generations)) continue;
      if (batch.length > CreatedBurstLimit) {
        for (const candidate of batch) this.clearPendingAdmission(entry, candidate);
        this.markDirty(entry);
        continue;
      }

      const generation = entry.generation;
      const candidates = batch;

      const work = this.prepareAndAdmitCreatedPaths(entry, candidates, generation)
        .catch(() => {
          // A crawl remains the authority when repository discovery or the
          // ignore check fails; never admit unchecked paths blindly.
          if (entry.generation === generation) this.markDirty(entry);
        })
        .finally(() => {
          for (const candidate of candidates) this.clearPendingAdmission(entry, candidate);
          entry.admissionWork.delete(work);
          this.clearSuppressionIfIdle(entry);
        });
      entry.admissionWork.add(work);
    }
  }

  async prepareAndAdmitCreatedPaths(entry, candidates, generation) {
    const ignoreFilesByDirectory = new Map();
    let needsRecrawl = false;
    const prepared = await this.mapWithConcurrency(
      candidates,
      CreatedAdmissionConcurrency,
      async (candidate) => {
        const { indexPath, token } = candidate;
        let stats;
        try {
          stats = await fs.promises.lstat(indexPath);
        } catch {
          return null;
        }
        if (
          this.destroyed ||
          entry.generation !== generation ||
          entry.pendingAdmissions.get(indexPath) !== token
        ) {
          return null;
        }
        if (
          entry.links &&
          (stats.isSymbolicLink() || (stats.isFile() && entry.needsPolicyCheck !== false))
        ) {
          this.queueLinkChange(entry, indexPath);
          return null;
        }
        if (!stats.isFile()) return null;

        // ripgrep always honors `.ignore` and `.rgignore`, independently of the
        // VCS setting. Repository APIs cannot answer for those files, so retain
        // exactness by letting the authoritative crawl decide.
        if (await this.hasNonVcsIgnoreFileAsync(entry, indexPath, ignoreFilesByDirectory)) {
          needsRecrawl = true;
          return null;
        }
        return candidate;
      },
    );
    if (needsRecrawl && entry.generation === generation) this.markDirty(entry);

    const admittedCandidates = prepared.filter(Boolean);
    if (admittedCandidates.length === 0) return;
    const ignoredPaths = await this.findVcsIgnoredPaths(
      admittedCandidates.map(({ indexPath }) => indexPath),
    );
    await this.mapWithConcurrency(
      admittedCandidates,
      CreatedAdmissionConcurrency,
      async (candidate) => {
        if (ignoredPaths.has(candidate.indexPath)) return;
        await this.admitCreatedPath(entry, candidate, generation);
      },
    );
  }

  async hasNonVcsIgnoreFileAsync(entry, filePath, cache) {
    const checkDirectory = (directoryPath) => {
      let result = cache.get(directoryPath);
      if (result) return result;
      result = Promise.all([
        fs.promises.access(path.join(directoryPath, ".ignore")).then(
          () => true,
          () => false,
        ),
        fs.promises.access(path.join(directoryPath, ".rgignore")).then(
          () => true,
          () => false,
        ),
      ]).then(([hasIgnore, hasRgIgnore]) => {
        if (hasIgnore || hasRgIgnore) return true;
        if (fold(directoryPath) === entry.foldedRoot) return false;
        const parentPath = path.dirname(directoryPath);
        return parentPath === directoryPath ? false : checkDirectory(parentPath);
      });
      cache.set(directoryPath, result);
      return result;
    };
    return checkDirectory(path.dirname(filePath));
  }

  async mapWithConcurrency(values, limit, callback) {
    const results = new Array(values.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex++;
        results[index] = await callback(values[index], index);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async findVcsIgnoredPaths(filePaths) {
    const ignoredPaths = new Set();
    if (this.getConfig()?.get("core.excludeVcsIgnoredPaths") === false) return ignoredPaths;

    const pathsByRepository = new Map();
    // Repository ownership is a directory property. Watcher bursts commonly
    // contain dozens of siblings; resolving every filename independently
    // repeats the same ancestor walk and floods libuv's filesystem pool.
    const repositoryPromisesByDirectory = new Map();
    const resolved = await this.mapWithConcurrency(
      filePaths,
      CreatedAdmissionConcurrency,
      async (filePath) => {
        const directoryPath = path.dirname(filePath);
        let repositoryPromise = repositoryPromisesByDirectory.get(directoryPath);
        if (!repositoryPromise) {
          repositoryPromise = this.project.repositoryForPath(directoryPath, { refresh: false });
          repositoryPromisesByDirectory.set(directoryPath, repositoryPromise);
        }
        return [filePath, await repositoryPromise];
      },
    );
    for (const [filePath, repository] of resolved) {
      if (
        typeof repository?.checkIgnoredPaths !== "function" &&
        typeof repository?.isPathIgnored !== "function"
      )
        continue;
      let paths = pathsByRepository.get(repository);
      if (!paths) {
        paths = [];
        pathsByRepository.set(repository, paths);
      }
      paths.push(filePath);
    }

    await this.mapWithConcurrency(
      Array.from(pathsByRepository),
      CreatedAdmissionConcurrency,
      async ([repository, paths]) => {
        if (typeof repository.checkIgnoredPaths === "function") {
          for (const filePath of await repository.checkIgnoredPaths(paths))
            ignoredPaths.add(filePath);
          return;
        }
        // Repository providers can implement the cached legacy predicate only.
        await repository.refreshStatusSnapshot?.({ includeIgnored: true });
        for (const filePath of paths) {
          if (await repository.isPathIgnored(filePath)) ignoredPaths.add(filePath);
        }
      },
    );
    return ignoredPaths;
  }

  async admitCreatedPath(entry, { indexPath, token }, generation) {
    if (this.destroyed || entry.generation !== generation) return;
    if (
      entry.pendingAdmissions.get(indexPath) !== token ||
      this.deletionSequence(entry, indexPath) > token.sequence
    ) {
      return;
    }

    // The file can disappear while repository discovery or status is loading.
    // Re-check its kind at the point of mutation.
    let stats;
    try {
      stats = await fs.promises.lstat(indexPath);
    } catch {
      return;
    }
    if (
      !stats.isFile() ||
      this.destroyed ||
      entry.generation !== generation ||
      entry.pendingAdmissions.get(indexPath) !== token ||
      this.deletionSequence(entry, indexPath) > token.sequence
    ) {
      return;
    }

    // An ignore-file event may have invalidated the policy during the
    // repository lookup or the second stat, before the next crawl starts.
    if (entry.links && entry.needsPolicyCheck !== false)
      return this.queueLinkChange(entry, indexPath);
    this.addToRoot(entry, indexPath);
    if (entry.staging) {
      if (entry.staging !== entry.paths) entry.staging.add(indexPath);
      if (entry.suppressed) {
        entry.revived ??= new Map();
        entry.revived.set(indexPath, token.sequence);
      }
    }
    this.scheduleEmit();
  }

  // A deleted directory can be a root itself. Its parent won't be attributed
  // to that root, so index both spellings once per batch, including aliases
  // where several registered roots point to one real directory.
  indexRootAliases(generations) {
    const roots = new Map();
    const add = (name, entry) => {
      let owners = roots.get(name);
      if (!owners) roots.set(name, (owners = []));
      owners.push({ entry, indexPath: entry.rootPath });
    };
    for (const entry of generations.keys()) {
      add(entry.foldedRoot, entry);
      if (entry.foldedReal !== entry.foldedRoot) add(entry.foldedReal, entry);
    }
    return roots;
  }

  *handleDeleted(eventPath, directoryCache, generations, rootsByPath) {
    const matches = this.attribute(eventPath, directoryCache) ?? [];
    const direct = rootsByPath.get(fold(eventPath));
    const basename = path.basename(eventPath);

    for (const match of direct ? matches.concat(direct) : matches) {
      if (!this.isCurrentEventEntry(match.entry, generations)) continue;
      const indexPath = match.indexPath ?? match.prefix + basename;
      if (
        !match.indexPath &&
        !match.entry.paths.has(indexPath) &&
        !match.entry.staging?.has(indexPath) &&
        this.isIgnoredLeaf(basename, match.relativeDirectory)
      ) {
        continue;
      }
      const entry = match.entry;
      const generation = entry.generation;
      if (entry.crawl || entry.linkCrawl || entry.pendingAdmissions.size > 0) {
        entry.suppressed ??= new Map();
        entry.suppressed.set(indexPath, ++entry.changeSequence);
      }
      // A directory delete also covers staged results and pending admissions;
      // neither is necessarily present in the live set yet.
      yield* this.removeSubtree(entry, indexPath, generation);
      this.clearSuppressionIfIdle(entry);
    }
  }

  *removeSubtree(entry, indexPath, generation) {
    const pending = entry.pendingAdmissions.size ? entry.pendingTree : null;
    for (const tree of [entry.pathTree, entry.stagingTree, pending]) {
      if (!tree) continue;
      for (const filePath of tree.pathsUnder(indexPath)) {
        if (this.destroyed || entry.generation !== generation) return;
        if (entry.pendingAdmissions.delete(filePath)) entry.pendingTree.delete(filePath);
        this.removeFromRoot(entry, filePath);
        if (entry.staging !== entry.paths) entry.staging?.delete(filePath);
        entry.stagingTree?.delete(filePath);
        yield;
      }
    }
  }

  isCurrentEventEntry(entry, generations) {
    return (
      !this.destroyed &&
      this.entries.get(entry.rootPath) === entry &&
      generations.get(entry) === entry.generation
    );
  }

  clearPendingAdmission(entry, { indexPath, token }) {
    if (entry.pendingAdmissions.get(indexPath) !== token) return;
    entry.pendingAdmissions.delete(indexPath);
    entry.pendingTree.delete(indexPath);
  }

  deletionSequence(entry, filePath) {
    let sequence = 0;
    if (!entry.suppressed) return sequence;
    for (let ancestor = filePath; ;) {
      sequence = Math.max(sequence, entry.suppressed.get(ancestor) ?? 0);
      if (ancestor === entry.rootPath) break;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    return sequence;
  }

  isSuppressed(entry, filePath) {
    return this.deletionSequence(entry, filePath) > (entry.revived?.get(filePath) ?? 0);
  }

  clearSuppressionIfIdle(entry) {
    if (entry.crawl || entry.linkCrawl || entry.pendingAdmissions.size > 0) return;
    entry.suppressed = null;
    entry.revived = null;
  }

  // Run the common small update before returning. Large operations continue on
  // later turns so paint and input can run between slices, rather than between
  // microtasks in one uninterrupted renderer turn.
  runWork(iterator) {
    const runSlice = () => {
      const deadline = performance.now() + WorkSliceMs;
      let steps = 0;
      while (!iterator.next().done) {
        if (++steps % WorkClockCheckInterval === 0 && performance.now() >= deadline) return false;
      }
      return true;
    };
    if (runSlice()) return null;
    return new Promise((resolve, reject) => {
      const resume = () => {
        try {
          if (runSlice()) resolve();
          else setImmediate(resume);
        } catch (error) {
          reject(error);
        }
      };
      setImmediate(resume);
    });
  }

  async whenIdle() {
    while (true) {
      const work = [
        this.eventWork,
        ...this.rootRemovalWork,
        ...Array.from(this.entries.values()).flatMap((entry) => [
          entry.finishWork,
          entry.links?.idle?.promise,
          entry.linkRefresh,
          ...entry.admissionWork,
        ]),
      ].filter(Boolean);
      await Promise.all(work);
      if (
        !this.fileEventsRunning &&
        Array.from(this.entries.values()).every(
          (entry) => entry.admissionWork.size === 0 && !entry.links?.idle && !entry.linkRefresh,
        )
      ) {
        return;
      }
    }
  }

  isIgnoreRuleFile(filePath) {
    const basename = path.basename(filePath);
    if (basename === ".gitignore" || basename === ".ignore" || basename === ".rgignore") {
      return true;
    }
    return filePath.endsWith(path.join(".git", "info", "exclude"));
  }

  /**
   * @category The ignore predicate
   */

  // `core.ignoredNames` are gitignore-style: a pattern with no `/` matches a
  // basename at any depth, and a pattern that matches a directory excludes
  // everything under it. Both fall out of testing each pattern against the parts
  // of a path rather than against the whole of it — components for a slashless
  // pattern, ancestor prefixes for an anchored one. Widening each pattern into
  // an `X` plus `**/X/**` pair approximates the same thing with two matchers, a
  // conditional `basename` flag, and a hole for anchored patterns.
  isIgnoredRelativePath(relativePath) {
    if (!relativePath) return false;
    return (
      alwaysIgnoredMatcher.matches(relativePath) ||
      this.getIgnoredNamesMatcher().matches(relativePath)
    );
  }

  // The leaf half of the same predicate, for a path whose directory has already
  // been cleared: every ancestor component has been tested, so only the basename
  // and an anchored pattern naming the file itself are left.
  isIgnoredLeaf(basename, relativeDirectory) {
    const relativePath = relativeDirectory ? `${relativeDirectory}/${basename}` : basename;
    return this.isIgnoredRelativePath(relativePath);
  }

  getIgnoredNamesMatcher() {
    const names = this.getConfig()?.get("core.ignoredNames") ?? [];
    const source = names.join("\n");
    if (this.ignoredNamesMatcher && this.ignoreSource === source) {
      return this.ignoredNamesMatcher;
    }

    this.ignoreSource = source;
    this.ignoredNamesMatcher = compile(names);
    return this.ignoredNamesMatcher;
  }

  /**
   * @category Mutation and emission
   */

  addToRoot(entry, filePath) {
    if (entry.paths.has(filePath)) return;
    entry.paths.add(filePath);
    entry.pathTree.add(filePath);
    entry.cachedPaths = null;

    const count = this.refCounts.get(filePath);
    if (count === undefined) {
      this.refCounts.set(filePath, 1);
      this.cachedPaths = null;
      if (this.pendingRemoved.delete(filePath)) return;
      this.pendingAdded.add(filePath);
    } else {
      this.refCounts.set(filePath, count + 1);
    }
  }

  removeFromRoot(entry, filePath) {
    if (!entry.paths.delete(filePath)) return;
    entry.pathTree.delete(filePath);
    entry.cachedPaths = null;

    const count = this.refCounts.get(filePath);
    if (count === undefined) return;
    if (count > 1) {
      this.refCounts.set(filePath, count - 1);
      return;
    }

    this.refCounts.delete(filePath);
    this.cachedPaths = null;
    if (this.pendingAdded.delete(filePath)) return;
    this.pendingRemoved.add(filePath);
  }

  scheduleEmit(indexingEnded = false) {
    if (this.emitTimer != null) return;
    if (!indexingEnded && this.pendingAdded.size === 0 && this.pendingRemoved.size === 0) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emitNow(indexingEnded);
    }, EmitDebounceMs);
  }

  flushEmit() {
    this.clearEmitTimer();
    this.emitNow();
  }

  clearEmitTimer() {
    if (this.emitTimer == null) return;
    clearTimeout(this.emitTimer);
    this.emitTimer = null;
  }

  emitNow(indexingEnded = false) {
    if (this.destroyed) return;
    const indexing = this.isIndexing();
    // A replacement crawl can start before a queued idle notification. Any
    // path changes still belong in this window alongside the current state.
    if (indexingEnded && indexing && this.pendingAdded.size === 0 && this.pendingRemoved.size === 0)
      return;
    const added = Array.from(this.pendingAdded);
    const removed = Array.from(this.pendingRemoved);
    this.pendingAdded.clear();
    this.pendingRemoved.clear();
    // Every mutation is already applied, so a handler that calls back into the
    // index — to refresh it, or to read it — sees a consistent one.
    this.emitter.emit("did-change", { added, removed, indexing });
  }
};
