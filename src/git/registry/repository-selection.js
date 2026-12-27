const path = require("path");
const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

const EMPTY_CONTEXT = Object.freeze({ repository: null, workingDirectory: null, pinned: false });

// Items may report the repository they belong to either through a file path
// or, for path-less views such as terminals and diff panes, through a
// working directory.
function pathForPaneItem(item) {
  if (typeof item?.getWorkingDirectory === "function") {
    const workingDirectory = item.getWorkingDirectory();
    if (workingDirectory) return workingDirectory;
  }
  return typeof item?.getPath === "function" ? item.getPath() : null;
}

// Owns window selection, including its subscriptions, discovery and keep-alive pin.
module.exports = class RepositorySelection {
  #registry;
  #normalizePath;
  #pathContains;
  #workspaceSubscriptions = new CompositeDisposable();
  #context = EMPTY_CONTEXT;
  #pin = null;
  #resolutionGeneration = 0;

  constructor(registry, { normalizePath, pathContains }) {
    this.#registry = registry;
    this.#normalizePath = normalizePath;
    this.#pathContains = pathContains;
  }

  get repository() {
    return this.#context.repository;
  }

  get pinned() {
    return this.#context.pinned;
  }

  invalidateDiscovery() {
    this.#resolutionGeneration++;
  }

  clear() {
    this.#apply(null, { pinned: false });
  }

  reset() {
    this.invalidateDiscovery();
    return this.#resetContext();
  }

  #resetContext() {
    const pin = this.#pin;
    this.#pin = null;
    this.#context = EMPTY_CONTEXT;
    return pin;
  }

  disposeWorkspaceSubscriptions() {
    this.#workspaceSubscriptions.dispose();
  }

  #emitChange() {
    this.#registry.emitter.emit("did-change-active-repository", this.getContext());
  }

  // Follow the workspace's active pane item to maintain the active repository.
  // Safe to call again after the workspace resets its pane containers.
  attachWorkspace(workspace) {
    if (this.#registry.destroyed) throw new Error("Cannot attach a destroyed RepositoryRegistry");
    this.#workspaceSubscriptions.dispose();
    this.#workspaceSubscriptions = new CompositeDisposable();
    this.#registry.workspace = workspace;
    this.#workspaceSubscriptions.add(
      workspace.getCenter().onDidChangeActivePaneItem((item) => {
        this.#followPaneItem(item);
      }),
      workspace.onDidChangePaneItemURI?.(({ item }) => {
        if (item === workspace.getCenter().getActivePaneItem()) {
          this.#followPaneItem(item);
        }
      }) ?? new Disposable(),
    );
    this.#followPaneItem(workspace.getCenter().getActivePaneItem());
  }

  detachWorkspace(workspace) {
    if (this.#registry.workspace !== workspace) return;
    this.#workspaceSubscriptions.dispose();
    this.#workspaceSubscriptions = new CompositeDisposable();
    this.#registry.workspace = null;
  }

  getContext() {
    return Object.freeze({ ...this.#context });
  }

  setRepository(repository, pin) {
    if (this.#registry.destroyed)
      throw new Error("Cannot activate a repository on a destroyed registry");

    if (repository == null) {
      this.#recompute();
      return;
    }

    const generation = ++this.#resolutionGeneration;

    const entry =
      this.#registry.entryByRepository.get(repository) || this.#registry.register(repository);
    if (!entry) {
      throw new TypeError("Cannot activate an unregistered or destroyed repository");
    }
    if (generation !== this.#resolutionGeneration) return;
    this.#apply(entry.repository, { pinned: pin });
  }

  #followPaneItem(item, { discover = true } = {}) {
    if (this.#registry.destroyed || this.pinned) return;

    const itemPath = pathForPaneItem(item);
    if (itemPath) {
      // The context follows every file-backed item, even outside all known
      // repositories, so consumers can offer initialize/clone for the focused
      // location instead of showing an unrelated repository.
      const generation = ++this.#resolutionGeneration;
      const repository = this.#registry.getForPath(itemPath);
      if (this.#context.untrustedGitRepository?.startPath !== itemPath) {
        this.#apply(repository, {
          workingDirectory: repository ? null : this.#workingDirectoryFor(item, itemPath),
          pinned: false,
        });
      }
      if (!discover) return;
      this.#discoverForItem(item, itemPath, generation);
      return;
    }

    // Path-less items (settings tabs, untitled buffers) keep the current
    // context so transient tabs never blank it out.
    if (this.repository && !this.repository.isDestroyed?.()) {
      return;
    }
    if (!this.repository && this.#context.workingDirectory) {
      return;
    }
    const context = this.#defaultContext();
    this.#apply(context.repository, {
      workingDirectory: context.workingDirectory,
      untrustedGitRepository: context.untrustedGitRepository,
      pinned: false,
    });
  }

  #recompute() {
    const generation = ++this.#resolutionGeneration;
    const context = this.#deriveContext();
    this.#apply(context.repository, {
      workingDirectory: context.workingDirectory,
      pinned: false,
    });
    const item = this.#activeItem();
    const itemPath = pathForPaneItem(item);
    if (itemPath) {
      this.#discoverForItem(item, itemPath, generation);
    }
  }

  #deriveContext() {
    const item = this.#activeItem();
    const itemPath = pathForPaneItem(item);
    if (
      this.#context.untrustedGitRepository &&
      item &&
      (!itemPath || this.#context.untrustedGitRepository.startPath === itemPath)
    ) {
      return this.#context;
    }
    if (itemPath) {
      const repository = this.#registry.getForPath(itemPath);
      return {
        repository,
        workingDirectory: repository ? null : this.#workingDirectoryFor(item, itemPath),
      };
    }
    const { repository, workingDirectory } = this.#context;
    if (repository && !repository.isDestroyed?.()) {
      return { repository, workingDirectory: null };
    }
    if (workingDirectory) {
      // A repository may have appeared at the focused out-of-repository
      // directory (for example after `initialize` completes).
      const discovered = this.#registry.getForPath(workingDirectory);
      return { repository: discovered, workingDirectory: discovered ? null : workingDirectory };
    }
    return this.#defaultContext();
  }

  #defaultContext() {
    // Adopt a repository as the default only when the workspace center is empty
    // (no active pane item). When any item is focused — a file, even one in a
    // no-repo root, or a path-less tab such as the About page — the panel
    // follows that item instead of jumping to an arbitrary discovered repo.
    const centerItem = this.#activeItem();
    if (centerItem) {
      return { repository: null, workingDirectory: null };
    }

    for (const rootPath of this.#registry.rootPaths) {
      const repository = this.#registry.getForPath(rootPath);
      if (repository) {
        return { repository, workingDirectory: null };
      }
    }
    const repositories = this.#registry.getRepositories();
    if (repositories.length > 0) {
      return { repository: repositories[0], workingDirectory: null };
    }
    // A window whose roots hold no repositories still gets a context, so a
    // fresh project can offer initialize/clone for its first root.
    if (this.#registry.rootPaths.length > 0) {
      return { repository: null, workingDirectory: this.#registry.rootPaths[0] };
    }
    return { repository: null, workingDirectory: null };
  }

  #workingDirectoryFor(item, itemPath) {
    const containingRoot = this.#registry.rootPaths.find((rootPath) =>
      this.#pathContains(rootPath, itemPath),
    );
    if (containingRoot) return containingRoot;
    // pathForPaneItem prefers getWorkingDirectory, so a truthy working
    // directory means itemPath already names a directory.
    if (typeof item?.getWorkingDirectory === "function" && item.getWorkingDirectory()) {
      return itemPath;
    }
    return path.dirname(itemPath);
  }

  #apply(repository, { workingDirectory = null, pinned, untrustedGitRepository } = {}) {
    const normalized = repository && !repository.isDestroyed?.() ? repository : null;
    const nextWorkingDirectory = normalized
      ? this.#registry.entryByRepository.get(normalized)?.workingDirectory ||
        normalized.getWorkingDirectory()
      : workingDirectory || null;
    const nextPinned = normalized ? pinned : false;
    const previous = this.#context;
    const repositoryChanged = normalized !== previous.repository;
    const workingDirectoryChanged =
      (nextWorkingDirectory ? this.#normalizePath(nextWorkingDirectory) : null) !==
      (previous.workingDirectory ? this.#normalizePath(previous.workingDirectory) : null);
    const trustChanged =
      untrustedGitRepository?.trustToken !== previous.untrustedGitRepository?.trustToken ||
      untrustedGitRepository?.startPath !== previous.untrustedGitRepository?.startPath;
    if (
      !repositoryChanged &&
      !workingDirectoryChanged &&
      !trustChanged &&
      nextPinned === previous.pinned
    )
      return;

    const previousPin = this.#pin;
    const next = {
      repository: normalized,
      workingDirectory: nextWorkingDirectory,
      pinned: nextPinned,
    };
    if (untrustedGitRepository) next.untrustedGitRepository = untrustedGitRepository;
    this.#pin =
      normalized && nextPinned ? this.#registry.retain(normalized, "active-repository") : null;
    this.#context = next;
    // Releasing the last pin can synchronously remove the repository and
    // select another context. Emit this one only if it survived that cleanup.
    completeCleanup(
      [
        () => previousPin?.dispose(),
        () => {
          if (this.#context === next) this.#emitChange();
        },
      ],
      "Unable to change the active repository cleanly",
    );
  }

  async #discoverForItem(item, itemPath, generation) {
    const registry = this.#registry;
    const isCurrent = () =>
      !registry.destroyed &&
      !this.pinned &&
      generation === this.#resolutionGeneration &&
      pathForPaneItem(this.#activeItem()) === itemPath;

    try {
      const discovered = await registry.discoverForPath(itemPath);
      if (!isCurrent()) {
        registry.abandonDiscoveredRepository(discovered, itemPath);
        return;
      }

      if (!discovered) {
        // A registered ancestor can still match this path when discovery has
        // stopped at an untrusted nested checkout.
        const gitDiscovery = await registry.discoverGitRepository(itemPath).catch((error) => {
          if (isCurrent()) console.error(`Unable to check Git ownership for ${itemPath}`, error);
          return null;
        });
        if (!isCurrent()) return;
        if (gitDiscovery?.status === "untrusted") {
          this.#apply(null, {
            workingDirectory: gitDiscovery.workingDirectoryPath || gitDiscovery.repositoryPath,
            untrustedGitRepository: Object.freeze({ ...gitDiscovery, startPath: itemPath }),
            pinned: false,
          });
          return;
        }
      }

      registry.commitDiscoveredRepository(discovered, itemPath);
      const registered = registry.register(discovered);
      if (!isCurrent()) return;
      const registeredRepository =
        registered && registry.entriesById.get(registered.id) === registered
          ? registered.repository
          : null;
      const resolved = registry.getForPath(itemPath) || registeredRepository;
      this.#apply(resolved, {
        workingDirectory: resolved ? null : this.#workingDirectoryFor(item, itemPath),
        pinned: false,
      });
    } catch (error) {
      if (isCurrent()) console.error(`Unable to resolve Git repository for ${itemPath}`, error);
    }
  }

  #activeItem() {
    return this.#registry.workspace?.getCenter?.().getActivePaneItem?.();
  }

  projectRootsChanged(rootsRemoved, repositoriesAdded) {
    // Recompute the active context only to adopt a repository that arrived with
    // the roots, or to invalidate a no-repository context whose directory was
    // removed. Wait for discovery or pane focus before showing an empty
    // "initialize here" context at startup.
    const { workingDirectory } = this.#context;
    const activeDirInvalidated =
      workingDirectory &&
      rootsRemoved.some((rootPath) => this.#pathContains(rootPath, workingDirectory));
    if (!this.pinned && !this.repository && (repositoriesAdded || activeDirInvalidated)) {
      this.#recompute();
    }
  }

  repositoryRegistered() {
    // A window without an active repository adopts the first one that appears.
    if (!this.repository) this.#scheduleRecompute();
  }

  repositoryRemoved(repository) {
    if (repository !== this.repository) return [];
    const activePin = this.#resetContext();
    // The registry runs these actions alongside the entry's other teardown,
    // even when an observer or a resource cleanup throws.
    return [
      () => activePin?.dispose(),
      () => {
        if (!this.#registry.destroyed && this.#context === EMPTY_CONTEXT) {
          this.#emitChange();
        }
      },
      () => this.#scheduleRecompute(),
    ];
  }

  #scheduleRecompute() {
    queueMicrotask(() => {
      if (!this.#registry.destroyed && !this.repository) this.#recompute();
    });
  }

  routingChanged(affected) {
    if (!this.pinned) {
      const item = this.#activeItem();
      const itemPath = pathForPaneItem(item);
      if (itemPath && affected(itemPath)) {
        this.#followPaneItem(item, { discover: false });
      }
    }
  }
};
