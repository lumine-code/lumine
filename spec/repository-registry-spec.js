const fs = require("fs");
const path = require("path");

const { Disposable, Emitter } = require("@lumine-code/event-kit");
const temp = require("@lumine-code/fs-temp").track();

const RepositoryRegistry = require("../src/repository-registry");
const RepositoryDiscovery = require("../src/repository-discovery");
const ServiceHub = require("../src/service-hub");
const GitRepository = require("../src/git-repository");
const GitRepositoryProvider = require("../src/git-repository-provider");

class FakeRepository {
  // A linked worktree's Git directory is not `<workdir>/.git` but a directory
  // under the main repository's, so it is passed in for those.
  constructor(workingDirectory, gitDirectory = path.join(workingDirectory, ".git")) {
    this.workingDirectory = workingDirectory;
    this.gitDirectory = gitDirectory;
    fs.mkdirSync(this.gitDirectory, { recursive: true });
    const gitDirectoryStats = fs.statSync(this.gitDirectory, { bigint: true });
    this.gitDirectoryIdentity =
      String(gitDirectoryStats.ino) === "0"
        ? null
        : {
            device: String(gitDirectoryStats.dev),
            inode: String(gitDirectoryStats.ino),
            ...(String(gitDirectoryStats.birthtimeNs) === "0"
              ? {}
              : { birthtime: String(gitDirectoryStats.birthtimeNs) }),
          };
    let workingDirectoryStats = null;
    try {
      if (this.workingDirectory) {
        workingDirectoryStats = fs.statSync(this.workingDirectory, { bigint: true });
      }
    } catch {
      // Some routing-only fakes intentionally name a not-yet-created worktree.
    }
    this.workingDirectoryIdentity =
      !workingDirectoryStats || String(workingDirectoryStats.ino) === "0"
        ? null
        : {
            device: String(workingDirectoryStats.dev),
            inode: String(workingDirectoryStats.ino),
            ...(String(workingDirectoryStats.birthtimeNs) === "0"
              ? {}
              : { birthtime: String(workingDirectoryStats.birthtimeNs) }),
          };
    this.emitter = new Emitter();
    this.destroyed = false;
    this.operations = null;
    this.refreshIndexCount = 0;
    this.refreshStatusCount = 0;
    this.refreshStatusSnapshotCount = 0;
    this.refreshRefsSnapshotCount = 0;
    this.scheduledStatusSnapshotRefreshCount = 0;
    this.scheduledRefsSnapshotRefreshCount = 0;
    this.statusSnapshot = { initialized: true };
    this.refsSnapshot = { initialized: true };
    this.workingDirectoryAliases = new Set();
    this.extraGitDirectoryAliases = new Set();
  }

  getStatusSnapshot() {
    return this.statusSnapshot;
  }

  getRefsSnapshot() {
    return this.refsSnapshot;
  }

  async refreshStatusSnapshot() {
    this.refreshStatusSnapshotCount++;
  }

  async refreshRefsSnapshot() {
    this.refreshRefsSnapshotCount++;
  }

  scheduleStatusSnapshotRefresh() {
    this.scheduledStatusSnapshotRefreshCount++;
  }

  scheduleRefsSnapshotRefresh() {
    this.scheduledRefsSnapshotRefreshCount++;
  }

  getWorkingDirectory() {
    return this.workingDirectory;
  }

  addWorkingDirectoryAlias(directoryPath) {
    this.workingDirectoryAliases.add(directoryPath);
  }

  removeWorkingDirectoryAlias(directoryPath) {
    const normalized = normalize(directoryPath);
    for (const alias of this.workingDirectoryAliases) {
      if (normalize(alias) === normalized) this.workingDirectoryAliases.delete(alias);
    }
    if (
      this.openedWorkingDirectoryPath &&
      normalize(this.openedWorkingDirectoryPath) === normalized
    ) {
      this.openedWorkingDirectoryPath = null;
    }
  }

  getWorkingDirectoryAliases() {
    return [
      this.workingDirectory || this.gitDirectory,
      this.openedWorkingDirectoryPath,
      ...this.workingDirectoryAliases,
    ].filter(Boolean);
  }

  addGitDirectoryAlias(directoryPath) {
    this.extraGitDirectoryAliases.add(directoryPath);
  }

  removeGitDirectoryAlias(directoryPath) {
    const normalized = normalize(directoryPath);
    for (const alias of this.extraGitDirectoryAliases) {
      if (normalize(alias) === normalized) this.extraGitDirectoryAliases.delete(alias);
    }
  }

  getGitDirectoryAliases() {
    return [this.gitDirectory, ...this.extraGitDirectoryAliases];
  }

  getGitDirectoryIdentity() {
    return this.gitDirectoryIdentity;
  }

  getWorkingDirectoryIdentity() {
    return this.workingDirectoryIdentity;
  }

  getPath() {
    return this.gitDirectory;
  }

  isDestroyed() {
    return this.destroyed;
  }

  isPresent() {
    return fs.existsSync(this.gitDirectory);
  }

  setOperations(operations) {
    this.operations = operations;
  }

  getOperations() {
    return this.operations;
  }

  refreshIndex() {
    this.refreshIndexCount++;
  }

  async refreshStatus() {
    this.refreshStatusCount++;
  }

  onDidDestroy(callback) {
    return this.emitter.once("did-destroy", callback);
  }

  onDidBecomeUnavailable(callback) {
    return this.emitter.on("did-become-unavailable", callback);
  }

  onDidChangeCachedState(callback) {
    return this.emitter.on("did-change-cached-state", callback);
  }

  becomeUnavailable(error = new Error("Repository unavailable")) {
    this.emitter.emit("did-become-unavailable", { repository: this, error });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

class FakeProject {
  constructor(repositories) {
    this.repositories = repositories;
    this.directories = [];
    this.buffers = [];
    this.emitter = new Emitter();
  }

  getBuffers() {
    return this.buffers;
  }

  addBuffer(buffer) {
    this.buffers.push(buffer);
    this.emitter.emit("did-add-buffer", buffer);
  }

  onDidAddBuffer(callback) {
    return this.emitter.on("did-add-buffer", callback);
  }

  onDidChangeFiles(callback) {
    return this.emitter.on("did-change-files", callback);
  }

  emitFileChanges(events) {
    this.emitter.emit("did-change-files", events);
  }

  getDirectories() {
    return this.directories;
  }

  getDirectoryForProjectPath(filePath) {
    return directoryFor(filePath);
  }

  repositoryForPathFromProvidersCached(filePath) {
    return (
      this.repositories
        .filter((repository) => contains(repository.getWorkingDirectory(), filePath))
        .sort(
          (left, right) => right.getWorkingDirectory().length - left.getWorkingDirectory().length,
        )[0] || null
    );
  }

  async repositoryForPathFromProviders(filePath) {
    const repository = this.repositoryForPathFromProvidersCached(filePath);
    return repository && fs.existsSync(repository.getPath()) ? repository : null;
  }
}

function normalize(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function contains(parentPath, childPath) {
  const parent = normalize(parentPath);
  const child = normalize(childPath);
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function directoryFor(directoryPath) {
  return {
    getPath() {
      return directoryPath;
    },
    getRealPathSync() {
      return directoryPath;
    },
  };
}

function config(values = {}) {
  return {
    get(key) {
      return values[key];
    },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function bufferFor(filePath) {
  const emitter = new Emitter();
  let currentPath = filePath;
  return {
    getPath() {
      return currentPath;
    },
    onDidChangePath(callback) {
      return emitter.on("did-change-path", callback);
    },
    onDidSave(callback) {
      return emitter.on("did-save", callback);
    },
    onDidReload(callback) {
      return emitter.on("did-reload", callback);
    },
    onDidDestroy(callback) {
      return emitter.once("did-destroy", callback);
    },
    save() {
      emitter.emit("did-save");
    },
    reload() {
      emitter.emit("did-reload");
    },
    destroy() {
      emitter.emit("did-destroy");
      emitter.dispose();
    },
    setPath(nextPath) {
      currentPath = nextPath;
      emitter.emit("did-change-path");
    },
  };
}

describe("RepositoryRegistry", () => {
  let project;
  let registry;
  let repositories;

  beforeEach(() => {
    repositories = [];
    project = new FakeProject(repositories);
    registry = new RepositoryRegistry({ project, config: config() });
  });

  afterEach(() => registry.destroy());

  it("forwards passive repository state and detaches it when an entry is removed", async () => {
    const repository = new FakeRepository(temp.mkdirSync("passive-repository-state"));
    const status = spyOn(repository, "scheduleStatusSnapshotRefresh").and.callThrough();
    const refs = spyOn(repository, "scheduleRefsSnapshotRefresh").and.callThrough();
    const changed = jasmine.createSpy("repository state");
    const subscription = registry.onDidChangeRepositoryState(changed);
    const entry = registry.register(repository);
    await Promise.resolve();
    expect(status).not.toHaveBeenCalled();
    expect(refs).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    repository.emitter.emit("did-change-cached-state", { kind: "status" });
    repository.emitter.emit("did-change-cached-state", { kind: "refs" });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed.calls.mostRecent().args[0]).toEqual({ repository });
    expect(Object.isFrozen(changed.calls.mostRecent().args[0])).toBe(true);
    registry.removeEntry(entry, { destroy: false });
    repository.emitter.emit("did-change-cached-state", { kind: "status" });
    expect(changed).toHaveBeenCalledTimes(2);
    subscription.dispose();
    repository.destroy();
  });

  it("withdraws passive repository listeners when the registry is destroyed", () => {
    const repository = new FakeRepository(temp.mkdirSync("passive-registry-destroy"));
    const entry = registry.register(repository);
    const dispose = spyOn(entry.cachedStateSubscription, "dispose").and.callThrough();
    registry.destroy();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("notifies operation provider availability without creating implementations or reading snapshots", () => {
    const repository = new FakeRepository(temp.mkdirSync("passive-provider-state"));
    registry.register(repository);
    const create = jasmine.createSpy("create implementation").and.returnValue({ commit() {} });
    const changed = jasmine.createSpy("provider availability");
    registry.onDidChangeRepositoryState(changed);
    const provider = registry.addOperationProvider({ createRepositoryOperations: create });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.calls.mostRecent().args[0]).toEqual({ repository });
    provider.dispose();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
    expect(repository.refreshStatusSnapshotCount).toBe(0);
    expect(repository.refreshRefsSnapshotCount).toBe(0);
  });

  it("announces provider changes in an empty registry without invalidating routing or discovering paths", () => {
    const lookup = jasmine.createSpy("repository lookup");
    const discovery = new RepositoryDiscovery({
      registry,
      providers: [{ repositoryForPath: lookup }],
    });
    const cachedPath = path.resolve(__filename);
    const cached = Promise.resolve(null);
    discovery.repositoryPromisesByPath.set(cachedPath, cached);
    project.invalidateRepositoryPathCache = (prefixes) =>
      discovery.invalidateRepositoryPathCache(prefixes);
    const update = jasmine.createSpy("buffer routing update");
    registry.bufferOwners.set(bufferFor(cachedPath), { update, subscriptions: new Disposable() });
    const activeItem = jasmine.createSpy("active item read");
    registry.workspace = { getCenter: () => ({ getActivePaneItem: activeItem }) };
    const changed = jasmine.createSpy("global availability");
    registry.onDidChange(changed);
    expect(registry.canPerformWorkspaceOperation("initialize")).toBe(false);

    const provider = registry.addOperationProvider({ initializeRepository() {} });
    expect(registry.canPerformWorkspaceOperation("initialize")).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    provider.dispose();
    expect(registry.canPerformWorkspaceOperation("initialize")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    for (const call of changed.calls.all()) {
      expect(call.args[0].updated).toEqual([]);
      expect(call.args[0].routingChangedPrefixes).toEqual([]);
    }
    expect(discovery.repositoryPromisesByPath.get(cachedPath)).toBe(cached);
    expect(lookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(activeItem).not.toHaveBeenCalled();
  });

  it("treats the filesystem root as containing its descendants", () => {
    const rootPath = path.parse(process.cwd()).root;
    expect(
      RepositoryRegistry.pathContains(rootPath, path.join(rootPath, "nested", "file.txt")),
    ).toBe(true);
  });

  it("finds a repository containing a project root", () => {
    const workdir = temp.mkdirSync("containing-repository");
    const rootPath = path.join(workdir, "packages", "editor");
    repositories.push(new FakeRepository(workdir));

    registry.setProjectRoots([directoryFor(rootPath)]);

    expect(registry.getRepositories()).toEqual(repositories);
    expect(registry.getForPath(path.join(rootPath, "src", "main.js"))).toBe(repositories[0]);
  });

  it("registers and routes a bare repository by its Git directory", () => {
    const gitDirectory = temp.mkdirSync("bare-repository");
    const repository = new FakeRepository(null, gitDirectory);

    const entry = registry.register(repository);

    expect(entry.workingDirectory).toBe(gitDirectory);
    expect(registry.getRepositories()).toEqual([repository]);
    expect(registry.getForPath(path.join(gitDirectory, "objects", "ab", "object"))).toBe(
      repository,
    );
  });

  it("routes a path to the nearest nested repository", () => {
    const outerPath = temp.mkdirSync("outer-repository");
    const nestedPath = path.join(outerPath, "packages", "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    repositories.push(outer, nested);

    registry.setProjectRoots([directoryFor(outerPath)]);
    registry.register(nested);

    expect(registry.getForPath(path.join(outerPath, "README.md"))).toBe(outer);
    expect(registry.getForPath(path.join(nestedPath, "src", "main.js"))).toBe(nested);
  });

  it("prefers a deeper registered repository over a stale provider cache result", async () => {
    const outerPath = temp.mkdirSync("cached-outer-repository");
    const nestedPath = path.join(outerPath, "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    registry.register(outer);
    registry.register(nested);
    project.repositoryForPathFromProviders = async () => outer;

    expect(
      await registry.resolveForPath(path.join(nestedPath, "src", "main.js"), {
        refresh: false,
      }),
    ).toBe(nested);
  });

  it("routes cached paths without filesystem calls", () => {
    const workdir = temp.mkdirSync("cached-routing-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    spyOn(fs.realpathSync, "native").and.callThrough();

    for (let index = 0; index < 1000; index++) {
      registry.getForPath(path.join(workdir, "src", `file-${index}.js`));
    }

    expect(fs.realpathSync.native).not.toHaveBeenCalled();
  });

  it("reports every routing alias when a repository is added or removed", () => {
    const workdir = temp.mkdirSync("aliased-routing-repository");
    const repository = new FakeRepository(workdir);
    repository.openedWorkingDirectoryPath = path.join(
      path.dirname(workdir),
      "opened-through-alias",
    );
    repositories.push(repository);
    const changes = [];
    registry.onDidChange((change) => changes.push(change));

    const entry = registry.register(repository);
    expect(changes[0].routingChangedPrefixes).toEqual([
      ...entry.routingDirectories,
      ...entry.gitDirectoryAliases,
    ]);
    const normalizedAlias = path.resolve(repository.openedWorkingDirectoryPath);
    expect(entry.routingDirectories).toContain(
      process.platform === "win32" ? normalizedAlias.toLowerCase() : normalizedAlias,
    );

    repository.destroy();
    expect(changes.at(-1).routingChangedPrefixes).toEqual([
      ...entry.routingDirectories,
      ...entry.gitDirectoryAliases,
    ]);
  });

  it("does not remove and re-add a repository when roots are replaced inside it", () => {
    const workdir = temp.mkdirSync("reconciled-repository");
    const repository = new FakeRepository(workdir);
    const changes = [];
    repositories.push(repository);
    registry.onDidChange((change) => changes.push(change));

    registry.setProjectRoots([directoryFor(path.join(workdir, "frontend"))]);
    changes.length = 0;
    registry.setProjectRoots([directoryFor(path.join(workdir, "backend"))]);

    expect(registry.getRepositories()).toEqual([repository]);
    expect(repository.isDestroyed()).toBe(false);
    expect(changes.length).toBe(1);
    expect(changes[0].added).toEqual([]);
    expect(changes[0].removed).toEqual([]);
  });

  it("adds a newly discovered alias to an existing routing entry", () => {
    const workdir = temp.mkdirSync("late-routing-alias-repository");
    const aliasPath = path.join(path.dirname(workdir), "late-routing-alias");
    const repository = new FakeRepository(workdir);
    registry.register(repository);
    expect(registry.getForPath(path.join(aliasPath, "file.txt"))).toBeNull();

    repository.addWorkingDirectoryAlias(aliasPath);
    registry.register(repository);

    expect(registry.getForPath(path.join(aliasPath, "file.txt"))).toBe(repository);
  });

  it("classifies ref changes through a newly discovered Git-directory alias", () => {
    const workdir = temp.mkdirSync("late-git-directory-alias");
    const aliasPath = path.join(temp.mkdirSync("late-git-alias-parent"), "repository-link");
    const repository = new FakeRepository(workdir);
    registry.register(repository);
    repository.addWorkingDirectoryAlias(aliasPath);
    repository.addGitDirectoryAlias(path.join(aliasPath, ".git"));
    registry.register(repository);
    const changedPath = path.join(aliasPath, ".git", "refs", "heads", "main");

    expect(registry.changeContextsFor(changedPath, path.dirname(changedPath))).toEqual([
      { repository, gitRelativeDirectory: "refs/heads" },
    ]);
  });

  it("transfers a retargeted alias to its newly discovered repository", () => {
    const first = new FakeRepository(temp.mkdirSync("retargeted-alias-first"));
    const second = new FakeRepository(temp.mkdirSync("retargeted-alias-second"));
    const aliasPath = path.join(temp.mkdirSync("retargeted-alias-parent"), "repository-link");
    registry.register(first);
    registry.register(second);
    const firstHold = registry.retain(first);
    const secondHold = registry.retain(second);
    first.addWorkingDirectoryAlias(aliasPath);
    registry.register(first);
    expect(registry.getForPath(path.join(aliasPath, "file.txt"))).toBe(first);

    second.addWorkingDirectoryAlias(aliasPath);
    registry.register(second);

    expect(registry.getForPath(path.join(aliasPath, "file.txt"))).toBe(second);
    expect(first.getWorkingDirectoryAliases()).not.toContain(aliasPath);
    firstHold.dispose();
    secondHold.dispose();
  });

  it("keeps root ownership while an asynchronous scan resolves a replacement alias", async () => {
    const workdir = temp.mkdirSync("aliased-root-repository");
    const aliasParent = temp.mkdirSync("aliased-root-parent");
    const aliasPath = path.join(aliasParent, "repository-link");
    fs.symlinkSync(workdir, aliasPath, process.platform === "win32" ? "junction" : "dir");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const changes = [];
    registry.onDidChange((change) => changes.push(change));
    project.repositoryForPathFromProviders = async (filePath) =>
      contains(aliasPath, filePath) ? repository : null;

    registry.setProjectRoots([directoryFor(aliasPath)]);
    expect(repository.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([repository]);

    project.directories = [directoryFor(aliasPath)];
    await registry.rescan();
    expect(repository.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([repository]);
    expect(changes.flatMap(({ added }) => added)).not.toContain(repository);
    expect(changes.flatMap(({ removed }) => removed)).not.toContain(repository);
  });

  it("releases a pending root reconciliation lease when the project detaches", () => {
    const workdir = temp.mkdirSync("detached-root-reconciliation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    registry.setProjectRoots([directoryFor(temp.mkdirSync("replacement-root"))]);
    expect(registry.entryByRepository.get(repository).pendingRootReconciliation).toBe(true);
    registry.detachProject(project);

    expect(repository.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
  });

  it("keeps a repository until its last root owner is removed", () => {
    const workdir = temp.mkdirSync("multi-root-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([
      directoryFor(path.join(workdir, "frontend")),
      directoryFor(path.join(workdir, "backend")),
    ]);
    registry.setProjectRoots([directoryFor(path.join(workdir, "backend"))]);

    expect(registry.getRepositories()).toEqual([repository]);
    expect(repository.isDestroyed()).toBe(false);

    registry.setProjectRoots([]);
    expect(registry.getRepositories()).toEqual([]);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("reports repository aliases when a root change removes its last owner", () => {
    const workdir = temp.mkdirSync("removed-root-alias-repository");
    const repository = new FakeRepository(workdir);
    repository.openedWorkingDirectoryPath = path.join(path.dirname(workdir), "removed-root-alias");
    repositories.push(repository);
    const changes = [];
    registry.onDidChange((change) => changes.push(change));
    registry.setProjectRoots([directoryFor(path.join(workdir, "frontend"))]);
    const entry = registry.entryByRepository.get(repository);
    changes.length = 0;

    registry.setProjectRoots([]);
    expect(changes).toHaveSize(1);
    expect(changes[0].removed).toEqual([repository]);
    for (const prefix of entry.routingDirectories) {
      expect(changes[0].routingChangedPrefixes).toContain(prefix);
    }
  });

  it("keeps a pinned repository after its root is removed", () => {
    const workdir = temp.mkdirSync("pinned-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    const pin = registry.retain(repository);
    registry.setProjectRoots([]);

    expect(registry.getRepositories()).toEqual([repository]);
    expect(repository.isDestroyed()).toBe(false);

    pin.dispose();
    expect(registry.getRepositories()).toEqual([]);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("keeps a repository alive until an operation completes", async () => {
    const workdir = temp.mkdirSync("operation-owned-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    let completeOperation;
    const operation = registry.runOperation(
      repository,
      () => new Promise((resolve) => (completeOperation = resolve)),
    );
    registry.setProjectRoots([]);
    expect(repository.isDestroyed()).toBe(false);

    completeOperation("done");
    expect(await operation).toBe("done");
    expect(repository.isDestroyed()).toBe(true);
  });

  it("preserves a generic operation failure alongside an error pruning its last repository lease", async () => {
    const workdir = temp.mkdirSync("failed-generic-operation-prune");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const operationFailure = Object.freeze(new Error("Generic operation failed"));
    const pruneFailure = new Error("Repository destruction failed");
    const destroy = repository.destroy.bind(repository);
    spyOn(repository, "destroy").and.callFake(() => {
      destroy();
      throw pruneFailure;
    });

    const failure = await registry
      .runOperation(repository, async () => {
        registry.setProjectRoots([]);
        throw operationFailure;
      })
      .catch((error) => error);

    expect(failure instanceof AggregateError).toBe(true);
    expect(failure.errors).toEqual([operationFailure, pruneFailure]);
    expect(failure.errors[0]).toBe(operationFailure);
    expect(failure.cause).toBe(operationFailure);
    expect(repository.destroy).toHaveBeenCalledTimes(1);
    expect(repository.isDestroyed()).toBe(true);
    expect(repository.getOperations()).toBeNull();
    expect(registry.getRepositories()).toEqual([]);
  });

  it("assigns a stable write facade when a repository is registered", () => {
    const workdir = temp.mkdirSync("repository-operations-facade");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);

    expect(repository.getOperations()).toBe(registry.getOperations(repository));
    expect(repository.getOperations().isAvailable()).toBe(false);
  });

  it("consumes operation providers directly from the package service hub", async () => {
    registry.destroy();
    let consumeService;
    let consumeVersion;
    let consumeCallback;
    const packageManager = {
      serviceHub: {
        consume(service, version, callback) {
          consumeService = service;
          consumeVersion = version;
          consumeCallback = callback;
          return new Disposable();
        },
      },
    };
    registry = new RepositoryRegistry({ project, config: config(), packageManager });
    const workdir = temp.mkdirSync("operation-provider-service");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    consumeCallback({
      createRepositoryOperations() {
        return { commit: async () => "service-commit" };
      },
    });

    expect(consumeService).toBe("repositories.operations-provider");
    expect(consumeVersion).toBe("^1.0.0");
    expect(await repository.getOperations().commit("Subject")).toBe("service-commit");
  });

  it("fully releases a workspace-only provider when it is disposed", () => {
    const workdir = temp.mkdirSync("workspace-only-provider");
    const repository = new FakeRepository(workdir);
    const provider = { initializeRepository() {} };
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const providerDisposable = registry.addOperationProvider(provider);

    expect(repository.getOperations().isAvailable("commit")).toBe(false);
    const entry = registry.entryByRepository.get(repository);
    expect(entry.operationImplementations.has(provider)).toBe(false);

    providerDisposable.dispose();
    expect(entry.operationImplementations.has(provider)).toBe(false);
  });

  describe("operation provider registration failures", () => {
    let repository, operations, fallbackCommit, fallbackDestroy;

    beforeEach(() => {
      repository = new FakeRepository(temp.mkdirSync("failed-provider-registration"));
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(repository.getWorkingDirectory())]);
      operations = repository.getOperations();
      fallbackCommit = jasmine.createSpy("fallback commit").and.resolveTo("fallback");
      fallbackDestroy = jasmine.createSpy("fallback implementation cleanup");
      registry.addOperationProvider(
        {
          createRepositoryOperations: () => ({
            commit: fallbackCommit,
            destroy: fallbackDestroy,
          }),
        },
        { fallback: true },
      );
      registry.operationManager.findOperationImplementation(repository, "commit");
    });

    it("rolls a throwing registration observer back, disposes its implementation once, and restores fallback", async () => {
      expect(await operations.commit("before")).toBe("fallback");
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const destroy = jasmine.createSpy("failed provider cleanup");
      const commit = jasmine.createSpy("failed provider commit").and.resolveTo("must not run");
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        throw original;
      });
      let registration, failure;
      try {
        registration = registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit, destroy }),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(registration).toBeUndefined();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(commit).not.toHaveBeenCalled();
      expect(fallbackDestroy).not.toHaveBeenCalled();
      expect(await operations.commit("after")).toBe("fallback");
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it("attempts every failed registration cleanup and preserves the observer before both destructor errors", async () => {
      const second = new FakeRepository(temp.mkdirSync("failed-provider-registration-second"));
      repositories.push(second);
      registry.setProjectRoots([
        directoryFor(repository.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstDestroy = jasmine.createSpy("first cleanup").and.throwError(firstFailure);
      const secondDestroy = jasmine.createSpy("second cleanup").and.throwError(secondFailure);
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        registry.operationManager.findOperationImplementation(second, "commit");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: ({ repository: current }) => ({
            commit: async () => "must not run",
            destroy: current === repository ? firstDestroy : secondDestroy,
          }),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure instanceof AggregateError).toBe(true);
      expect(failure.errors).toEqual([original, firstFailure, secondFailure]);
      expect(failure.errors[0]).toBe(original);
      expect(failure.cause).toBe(original);
      expect(firstDestroy).toHaveBeenCalledTimes(1);
      expect(secondDestroy).toHaveBeenCalledTimes(1);
      expect(await operations.commit("after")).toBe("fallback");
      expect(await second.getOperations().commit("after")).toBe("fallback");
      expect(fallbackDestroy).not.toHaveBeenCalled();
    });

    it("uses fallback for a public write queued reentrantly by the observer that rejects a provider", async () => {
      const original = new Error("Provider registration observer failed");
      const destroy = jasmine.createSpy("failed provider cleanup");
      const commit = jasmine.createSpy("failed provider commit").and.resolveTo("must not run");
      let writing;
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        writing = operations.commit("queued by observer");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit, destroy }),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(await writing).toBe("fallback");
      expect(commit).not.toHaveBeenCalled();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(operations.getPendingOperations()).toEqual([]);
    });

    it("defers registration rollback disposal until a real internal execution and status refresh finish", async () => {
      const original = new Error("Provider registration observer failed");
      let finishWrite, startRefresh, finishRefresh;
      const writing = new Promise((resolve) => (finishWrite = resolve));
      const refreshStarted = new Promise((resolve) => (startRefresh = resolve));
      spyOn(repository, "refreshStatusSnapshot").and.callFake(() => {
        startRefresh();
        return new Promise((resolve) => (finishRefresh = resolve));
      });
      const commit = jasmine.createSpy("active provider commit").and.returnValue(writing);
      const destroy = jasmine.createSpy("active provider cleanup");
      let execution;
      const subscription = registry.onDidChange(() => {
        subscription.dispose();
        // The public facade reserves a microtask queue slot. Enter the real
        // provider adapter directly to cover an already-active record rollback.
        execution = registry.executeRepositoryOperation(
          registry.entryByRepository.get(repository),
          "commit",
          ["internal execution", undefined],
        );
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({
            commit,
            destroy,
            getOperationRefreshHint: () => "status",
          }),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();
      finishWrite("completed write");
      await refreshStarted;
      expect(destroy).not.toHaveBeenCalled();
      finishRefresh();
      expect(await execution).toBe("completed write");
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(operations.isAvailable("commit")).toBe(true);
    });

    it("preserves the registration observer error after that observer destroys the registry", () => {
      const original = Object.freeze(new Error("Observer failed after registry destruction"));
      const destroy = jasmine.createSpy("failed provider cleanup");
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        registry.destroy();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit: async () => "unused", destroy }),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(fallbackDestroy).toHaveBeenCalledTimes(1);
      expect(repository.isDestroyed()).toBe(true);
      expect(repository.getOperations()).toBeNull();
      expect(registry.getRepositories()).toEqual([]);
      registry.destroy();
      expect(destroy).toHaveBeenCalledTimes(1);
    });

    it("preserves an earlier same-object registration and cached implementation after a failed duplicate", async () => {
      const commit = jasmine.createSpy("shared provider commit").and.resolveTo("shared");
      const destroy = jasmine.createSpy("shared provider cleanup");
      const create = jasmine
        .createSpy("shared provider factory")
        .and.returnValue({ commit, destroy });
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      expect(await operations.commit("before")).toBe("shared");
      const original = new Error("Duplicate provider observer failed");
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider(shared);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(destroy).not.toHaveBeenCalled();
      expect(await operations.commit("after")).toBe("shared");
      expect(create).toHaveBeenCalledTimes(1);
      earlier.dispose();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(await operations.commit("after last registration")).toBe("fallback");
    });

    it("keeps a reentrant newer same-object registration at its own priority after an older rollback", async () => {
      const sharedCommit = jasmine.createSpy("shared provider commit").and.resolveTo("shared");
      const destroy = jasmine.createSpy("shared provider cleanup");
      const create = jasmine
        .createSpy("shared provider factory")
        .and.returnValue({ commit: sharedCommit, destroy });
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      expect(await operations.commit("before")).toBe("shared");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "other" }),
      });
      expect(await operations.commit("before duplicate")).toBe("other");
      const original = new Error("Older duplicate registration failed");
      let newer;
      const subscription = registry.onDidChange(() => {
        subscription.dispose();
        newer = registry.addOperationProvider(shared);
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider(shared);
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(original);
      expect(await operations.commit("after rollback")).toBe("shared");
      earlier.dispose();
      expect(await operations.commit("newer still registered")).toBe("shared");
      expect(create).toHaveBeenCalledTimes(1);
      expect(destroy).not.toHaveBeenCalled();
      newer.dispose();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(await operations.commit("after shared registrations")).toBe("other");
    });
  });

  it("dispatches writes through a provider that arrives after discovery", async () => {
    const workdir = temp.mkdirSync("late-operation-provider");
    const repository = new FakeRepository(workdir);
    const commits = [];
    let providerContext;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const operations = repository.getOperations();

    registry.addOperationProvider({
      getRepositoryOperationCapabilities: () => ["commit"],
      createRepositoryOperations(context) {
        providerContext = context;
        return {
          async commit(message, options) {
            commits.push({ message, options });
            return "created-commit";
          },
        };
      },
    });

    expect(operations.isAvailable("commit")).toBe(true);
    expect(operations.getCapabilities()).toContain("commit");
    expect(await operations.commit("Subject", { amend: true })).toBe("created-commit");
    expect(providerContext).toEqual({
      repository,
      workingDirectory: workdir,
      gitDirectory: repository.getPath(),
    });
    expect(commits).toEqual([{ message: "Subject", options: { amend: true } }]);
    expect(repository.refreshStatusSnapshotCount).toBe(1);
    expect(repository.refreshRefsSnapshotCount).toBe(1);
  });

  it("queries declared operation capabilities without creating or caching an implementation", async () => {
    const workdir = temp.mkdirSync("passive-operation-capabilities");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const create = jasmine
      .createSpy("lazy operation factory")
      .and.returnValue({ commit: async () => "created" });
    const provider = {
      getRepositoryOperationCapabilities: () => ["commit"],
      createRepositoryOperations: create,
    };
    registry.addOperationProvider(provider);
    const operations = repository.getOperations();
    expect(operations.isAvailable("commit")).toBe(true);
    expect(operations.isAvailable("push")).toBe(false);
    expect(operations.getCapabilities()).toEqual(["commit"]);
    expect(create).not.toHaveBeenCalled();
    expect(registry.entryByRepository.get(repository).operationImplementations.size).toBe(0);

    expect(await operations.commit("Subject")).toBe("created");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("removes a stale entry when a manual mutation reports its descriptor unavailable", async () => {
    const workdir = temp.mkdirSync("unavailable-operation-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "worktree-marker-missing";
    const removed = jasmine.createSpy("removed");
    const unavailable = jasmine.createSpy("unavailable").and.callFake((unavailableError) => {
      try {
        repository.becomeUnavailable(unavailableError);
      } catch {
        // GitRepository isolates lifecycle observers from the canonical error.
      }
    });
    repository.signalRepositoryUnavailable = unavailable;
    repository.onDidDestroy(() => {
      throw new Error("destroy observer failed");
    });
    registry.onDidRemoveRepository(removed);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => {
            throw error;
          },
        };
      },
    });

    await expectAsync(repository.getOperations().commit("Subject")).toBeRejectedWith(error);

    expect(removed).toHaveBeenCalledOnceWith(repository);
    expect(unavailable).toHaveBeenCalledOnceWith(error);
    expect(repository.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
  });

  it("right-sizes the post-operation refresh from the implementation's hint", async () => {
    const workdir = temp.mkdirSync("operation-refresh-hints");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let hint;
    const hintCalls = [];
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => "created-commit",
          getOperationRefreshHint(name, args) {
            hintCalls.push([name, args]);
            return hint;
          },
        };
      },
    });
    const operations = repository.getOperations();
    const counts = () => [
      repository.refreshStatusSnapshotCount,
      repository.refreshRefsSnapshotCount,
    ];

    hint = "none";
    await operations.commit("Subject");
    expect(counts()).toEqual([0, 0]);

    hint = "status";
    await operations.commit("Subject");
    expect(counts()).toEqual([1, 0]);

    hint = "refs";
    await operations.commit("Subject");
    expect(counts()).toEqual([1, 1]);

    hint = "both";
    await operations.commit("Subject");
    expect(counts()).toEqual([2, 2]);

    // Unknown hint values refresh both snapshots — the safe default.
    hint = "everything";
    await operations.commit("Subject");
    expect(counts()).toEqual([3, 3]);

    expect(hintCalls[0][0]).toBe("commit");
    expect(hintCalls[0][1][0]).toBe("Subject");
  });

  it("refreshes both snapshots when the refresh hint getter throws", async () => {
    const workdir = temp.mkdirSync("throwing-refresh-hint");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => "created-commit",
          getOperationRefreshHint() {
            throw new Error("broken hint");
          },
        };
      },
    });

    expect(await repository.getOperations().commit("Subject")).toBe("created-commit");
    expect(repository.refreshStatusSnapshotCount).toBe(1);
    expect(repository.refreshRefsSnapshotCount).toBe(1);
  });

  it("waits for refs freshness before resolving a completed write", async () => {
    const workdir = temp.mkdirSync("awaited-refs-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const refsStarted = deferred();
    const refsFinished = deferred();
    repository.refreshRefsSnapshot = () => {
      refsStarted.resolve();
      return refsFinished.promise;
    };
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: async () => "created-commit" }),
    });
    let resolved = false;
    const operation = repository
      .getOperations()
      .commit("Subject")
      .then((value) => {
        resolved = true;
        return value;
      });
    await refsStarted.promise;
    expect(resolved).toBe(false);
    expect(repository.refreshStatusSnapshotCount).toBe(1);
    refsFinished.resolve();
    expect(await operation).toBe("created-commit");
  });

  it("does not merge refs into a pending post-operation status refresh", async () => {
    const workdir = temp.mkdirSync("pending-status-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let releaseStatus;
    repository.refreshStatusSnapshot = () =>
      new Promise((resolve) => {
        releaseStatus = resolve;
      });
    repository.refreshRefsSnapshot = jasmine.createSpy("refreshRefsSnapshot").and.resolveTo();
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    const operation = repository.getOperations().commit("Subject");
    await conditionPromise(
      () => typeof releaseStatus === "function",
      "post-operation status refresh",
    );
    expect(repository.refreshRefsSnapshot).not.toHaveBeenCalled();

    releaseStatus();
    expect(await operation).toBe("created-commit");
    expect(repository.refreshRefsSnapshot).toHaveBeenCalled();
  });

  it("reports a failed awaited refs refresh without changing write success", async () => {
    const warnings = [];
    const workdir = temp.mkdirSync("failed-refs-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.notificationManager = { addWarning: (...args) => warnings.push(args) };
    const started = deferred();
    const completed = deferred();
    repository.refreshRefsSnapshot = () => {
      started.resolve();
      return completed.promise;
    };
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: async () => "created-commit" }),
    });
    const operation = repository.getOperations().commit("Subject");
    await started.promise;
    completed.reject(new Error("refs refresh failed"));
    expect(await operation).toBe("created-commit");
    expect(warnings.length).toBe(1);
    expect(warnings[0][1].detail).toBe("refs refresh failed");
  });

  it("routes post-operation refresh failures through the repository dedupe gate", async () => {
    const warnings = [];
    const reports = [];
    const workdir = temp.mkdirSync("failed-operation-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.notificationManager = { addWarning: (...args) => warnings.push(args) };
    const refreshError = new Error("snapshot failed");
    refreshError.code = "ERR_GIT_COMMAND_FAILED";
    repository.refreshStatusSnapshot = async () => Promise.reject(refreshError);
    repository.refreshRefsSnapshot = async () => Promise.reject(refreshError);
    let reported = false;
    repository.reportBackgroundSnapshotError = (error) => {
      if (reported) return;
      reported = true;
      reports.push(error);
    };
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    expect(await repository.getOperations().commit("Subject")).toBe("created-commit");
    await Promise.resolve();
    await Promise.resolve();
    expect(reports).toEqual([refreshError]);
    expect(warnings).toEqual([]);
  });

  it("uses service providers before the built-in fallback provider", async () => {
    const workdir = temp.mkdirSync("fallback-operation-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider(
      {
        createRepositoryOperations() {
          return { commit: async () => "fallback" };
        },
      },
      { fallback: true },
    );
    const override = registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "override" };
      },
    });

    expect(await repository.getOperations().commit("Subject")).toBe("override");
    override.dispose();
    expect(await repository.getOperations().commit("Subject")).toBe("fallback");
  });

  it("does not report a successful write as failed when cache refresh fails", async () => {
    const workdir = temp.mkdirSync("failed-operation-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    repository.refreshStatusSnapshot = async () => {
      throw new Error("refresh failed");
    };
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    expect(await repository.getOperations().commit("Subject")).toBe("created-commit");
  });

  for (const reporter of ["repository", "notification"]) {
    it(`preserves a successful write when both the read cache and its ${reporter} reporter fail`, async () => {
      const workdir = temp.mkdirSync("throwing-cache-refresh-reporter");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const cacheFailure = new Error("Status cache refresh failed");
      const reporterFailure = new Error("Refresh failure reporter failed");
      spyOn(repository, "refreshStatusSnapshot").and.callFake(async () => {
        throw cacheFailure;
      });
      const report = jasmine.createSpy("refresh reporter").and.throwError(reporterFailure);
      if (reporter === "repository") repository.reportBackgroundSnapshotError = report;
      else registry.notificationManager = { addWarning: report };
      const logError = spyOn(console, "error");
      const commit = jasmine.createSpy("commit").and.resolveTo("created-commit");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit,
          getOperationRefreshHint: () => "status",
        }),
      });
      const operations = repository.getOperations();
      const finished = [];
      operations.onDidFinishOperation((event) => finished.push(event));

      expect(await operations.commit("Subject")).toBe("created-commit");

      expect(commit).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledTimes(1);
      const [message, reportedCacheFailure, reportedReporterFailure] =
        logError.calls.mostRecent().args;
      expect(typeof message).toBe("string");
      expect(reportedCacheFailure).toBe(cacheFailure);
      expect(reportedReporterFailure).toBe(reporterFailure);
      expect(finished.length).toBe(1);
      expect(finished[0].status).toBe("succeeded");
      expect(finished[0].error).toBeNull();
      expect(operations.getPendingOperations()).toEqual([]);
    });
  }

  it("reports an unavailable operation with a stable error code", async () => {
    const workdir = temp.mkdirSync("unavailable-operation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    let error;
    try {
      await repository.getOperations().push("origin", "main");
    } catch (caughtError) {
      error = caughtError;
    }

    expect(error.code).toBe("ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    expect(error.operation).toBe("push");
  });

  it("only exposes explicitly declared provider extensions", async () => {
    const workdir = temp.mkdirSync("custom-operation-capability");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      getRepositoryOperationCapabilities: () => ["customWrite"],
      createRepositoryOperations() {
        return {
          customWrite: async () => "custom-result",
          internalHelper: async () => "must-not-be-public",
          getCapabilities: () => ["customWrite"],
        };
      },
    });

    const operations = repository.getOperations();
    expect(operations.getCapabilities()).toContain("customWrite");
    expect(await operations.execute("customWrite")).toBe("custom-result");
    expect(operations.isAvailable("internalHelper")).toBe(false);
  });

  it("keeps an active provider implementation alive until its write completes", async () => {
    const workdir = temp.mkdirSync("active-operation-provider");
    const repository = new FakeRepository(workdir);
    let finishCommit;
    let destroyCount = 0;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const providerDisposable = registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit() {
            return new Promise((resolve) => (finishCommit = resolve));
          },
          destroy() {
            destroyCount++;
          },
        };
      },
    });

    const commit = repository.getOperations().commit("Subject");
    await conditionPromise(() => typeof finishCommit === "function", "active provider write");
    registry.setProjectRoots([]);
    providerDisposable.dispose();
    expect(repository.isDestroyed()).toBe(false);
    expect(destroyCount).toBe(0);

    finishCommit("done");
    expect(await commit).toBe("done");
    expect(destroyCount).toBe(1);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("serializes writes to one repository and emits operation lifecycle events", async () => {
    const workdir = temp.mkdirSync("serialized-repository-operations");
    const repository = new FakeRepository(workdir);
    const calls = [];
    const events = [];
    let finishFirst;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit(message) {
            calls.push(message);
            if (message === "first") {
              return new Promise((resolve) => (finishFirst = resolve));
            }
            return Promise.resolve(message);
          },
        };
      },
    });
    const operations = repository.getOperations();
    operations.onDidQueueOperation((event) => events.push(`queued:${event.id}`));
    operations.onDidStartOperation((event) => events.push(`started:${event.id}`));
    operations.onDidFinishOperation((event) => events.push(`${event.status}:${event.id}`));

    const first = operations.commit("first");
    const second = operations.commit("second");
    await conditionPromise(() => typeof finishFirst === "function", "first serialized write");

    expect(calls).toEqual(["first"]);
    expect(operations.getPendingOperations().map((operation) => operation.status)).toEqual([
      "running",
      "queued",
    ]);

    finishFirst("first");
    expect(await first).toBe("first");
    expect(await second).toBe("second");
    expect(calls).toEqual(["first", "second"]);
    expect(events).toEqual([
      "queued:1",
      "queued:2",
      "started:1",
      "succeeded:1",
      "started:2",
      "succeeded:2",
    ]);
    expect(operations.getPendingOperations()).toEqual([]);
  });

  it("continues a repository queue after a failed write", async () => {
    const workdir = temp.mkdirSync("failed-queued-operation");
    const repository = new FakeRepository(workdir);
    let callCount = 0;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit() {
            callCount++;
            if (callCount === 1) throw new Error("commit failed");
            return "second-commit";
          },
        };
      },
    });

    const first = repository
      .getOperations()
      .commit("first")
      .catch((error) => error.message);
    const second = repository.getOperations().commit("second");

    expect(await first).toBe("commit failed");
    expect(await second).toBe("second-commit");
  });

  for (const stage of ["Queue", "Start", "Finish"]) {
    it(`cleans up a throwing ${stage.toLowerCase()} observer and permits the next repository write`, async () => {
      const workdir = temp.mkdirSync("throwing-operation-observer");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const commit = jasmine.createSpy("commit").and.callFake(async (message) => message);
      const destroy = jasmine.createSpy("destroy implementation");
      const create = jasmine
        .createSpy("create implementation")
        .and.returnValue({ commit, destroy });
      registry.addOperationProvider({ createRepositoryOperations: create });
      const operations = repository.getOperations();
      const completions = [];
      operations.onDidFinishOperation((operation) => {
        completions.push({
          operation,
          pending: operations.getPendingOperations(),
          destroyed: repository.isDestroyed(),
        });
      });
      const failure = Object.freeze(new Error(`${stage} observer failed`));
      const subscription = operations[`onDid${stage}Operation`](() => {
        subscription.dispose();
        throw failure;
      });

      expect(await operations.commit("fault").catch((error) => error)).toBe(
        stage === "Finish" ? "fault" : failure,
      );

      expect(operations.getPendingOperations()).toEqual([]);
      expect(completions.length).toBe(1);
      expect(completions[0].pending).toEqual([]);
      expect(completions[0].destroyed).toBe(false);
      expect(completions[0].operation.status).toBe(stage === "Finish" ? "succeeded" : "failed");
      expect(completions[0].operation.error).toBe(stage === "Finish" ? null : failure);
      if (stage !== "Finish") {
        expect(create).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
      }
      expect(await operations.commit("recovery")).toBe("recovery");
      expect(operations.getPendingOperations()).toEqual([]);
      registry.setProjectRoots([]);
      expect(repository.isDestroyed()).toBe(true);
      expect(destroy).toHaveBeenCalledTimes(1);
    });
  }

  it("selects the current provider when a queued write starts after its predecessor's provider was removed", async () => {
    const workdir = temp.mkdirSync("provider-changed-before-queued-write");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let finishFirst, startFirst;
    const started = new Promise((resolve) => (startFirst = resolve));
    const destroy = jasmine.createSpy("destroy old implementation");
    const oldCommit = jasmine.createSpy("old commit").and.callFake(() => {
      startFirst();
      return new Promise((resolve) => (finishFirst = resolve));
    });
    const oldProvider = registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: oldCommit, destroy }),
    });
    const operations = repository.getOperations();
    const first = operations.commit("first");
    await started;
    const second = operations.commit("second");
    oldProvider.dispose();
    const currentCommit = jasmine.createSpy("current commit").and.resolveTo("current-provider");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: currentCommit }),
    });
    expect(destroy).not.toHaveBeenCalled();
    finishFirst("old-provider");

    expect(await first).toBe("old-provider");
    expect(await second).toBe("current-provider");
    expect(oldCommit).toHaveBeenCalledOnceWith("first", undefined);
    expect(currentCommit).toHaveBeenCalledOnceWith("second", undefined);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(operations.getPendingOperations()).toEqual([]);
  });

  it("preserves a write failure alongside a failing deferred provider destructor", async () => {
    const workdir = temp.mkdirSync("failed-deferred-provider-cleanup");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const writeFailure = Object.freeze(new Error("Provider write failed"));
    const cleanupFailure = new Error("Provider cleanup failed");
    let startWrite, rejectWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = jasmine.createSpy("destroy implementation").and.throwError(cleanupFailure);
    const provider = registry.addOperationProvider({
      createRepositoryOperations: () => ({
        commit() {
          startWrite();
          return new Promise((_resolve, reject) => (rejectWrite = reject));
        },
        destroy,
      }),
    });
    const operations = repository.getOperations();
    const failed = operations.commit("fault").catch((error) => error);
    await started;
    provider.dispose();
    expect(destroy).not.toHaveBeenCalled();
    rejectWrite(writeFailure);

    const failure = await failed;

    expect(failure instanceof AggregateError).toBe(true);
    expect(failure.errors).toEqual([writeFailure, cleanupFailure]);
    expect(failure.errors[0]).toBe(writeFailure);
    expect(failure.cause).toBe(writeFailure);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(operations.getPendingOperations()).toEqual([]);
    registry.setProjectRoots([]);
    expect(repository.isDestroyed()).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("defers active provider disposal when the entire registry is destroyed", async () => {
    const workdir = temp.mkdirSync("destroyed-registry-active-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let startWrite, finishWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = jasmine.createSpy("destroy implementation");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        commit() {
          startWrite();
          return new Promise((resolve) => (finishWrite = resolve));
        },
        destroy,
      }),
    });
    const operation = repository.getOperations().commit("active");
    await started;
    registry.destroy();
    expect(destroy).not.toHaveBeenCalled();
    finishWrite("completed write");

    expect(await operation).toBe("completed write");
    expect(destroy).toHaveBeenCalledTimes(1);
    registry.destroy();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("disposes and never executes an implementation whose factory unregisters its own provider", async () => {
    const workdir = temp.mkdirSync("self-unregistered-operation-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const commit = jasmine.createSpy("obsolete commit").and.resolveTo("must not run");
    const destroy = jasmine.createSpy("destroy obsolete implementation");
    let provider;
    provider = registry.addOperationProvider({
      createRepositoryOperations() {
        provider.dispose();
        return { commit, destroy };
      },
    });
    const operations = repository.getOperations();
    const failure = await operations.commit("obsolete").catch((error) => error);

    expect(failure.code).toBe("ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    expect(commit).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(operations.getPendingOperations()).toEqual([]);
    registry.setProjectRoots([]);
    expect(repository.isDestroyed()).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  for (const multipleFailures of [false, true]) {
    it(`destroys every repository and facade after ${multipleFailures ? "multiple provider destructors throw" : "the first provider destructor throws"}`, () => {
      const first = new FakeRepository(temp.mkdirSync("destroy-all-first"));
      const second = new FakeRepository(temp.mkdirSync("destroy-all-second"));
      repositories.push(first, second);
      registry.setProjectRoots([
        directoryFor(first.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstCleanup = jasmine.createSpy("first cleanup").and.throwError(firstFailure);
      const secondCleanup = jasmine.createSpy("second cleanup").and.callFake(() => {
        if (multipleFailures) throw secondFailure;
      });
      registry.addOperationProvider({
        createRepositoryOperations: ({ repository }) => ({
          commit: async () => "unused",
          destroy: repository === first ? firstCleanup : secondCleanup,
        }),
      });
      registry.operationManager.findOperationImplementation(first, "commit");
      expect(first.getOperations().getCapabilities()).toContain("commit");
      registry.operationManager.findOperationImplementation(second, "commit");
      expect(second.getOperations().getCapabilities()).toContain("commit");
      const firstDestroyed = jasmine.createSpy("first repository destroyed");
      const secondDestroyed = jasmine.createSpy("second repository destroyed");
      first.onDidDestroy(firstDestroyed);
      second.onDidDestroy(secondDestroyed);
      let failure;
      try {
        registry.destroy();
      } catch (error) {
        failure = error;
      }

      if (multipleFailures) {
        expect(failure instanceof AggregateError).toBe(true);
        expect(failure.errors).toEqual([firstFailure, secondFailure]);
        expect(failure.cause).toBe(firstFailure);
      } else {
        expect(failure).toBe(firstFailure);
      }
      expect(firstCleanup).toHaveBeenCalledTimes(1);
      expect(secondCleanup).toHaveBeenCalledTimes(1);
      expect(firstDestroyed).toHaveBeenCalledTimes(1);
      expect(secondDestroyed).toHaveBeenCalledTimes(1);
      expect(first.isDestroyed()).toBe(true);
      expect(second.isDestroyed()).toBe(true);
      expect(first.getOperations()).toBeNull();
      expect(second.getOperations()).toBeNull();
      expect(registry.getRepositories()).toEqual([]);
      expect(registry.getForPath(path.join(first.getWorkingDirectory(), "file.txt"))).toBeNull();
      expect(registry.getForPath(path.join(second.getWorkingDirectory(), "file.txt"))).toBeNull();
      registry.destroy();
      expect(firstCleanup).toHaveBeenCalledTimes(1);
    });
  }

  it("removes every implementation and facade and publishes change even when cleanup and removal observers throw", () => {
    const workdir = temp.mkdirSync("failed-entry-cleanup-notifications");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const cleanupFailure = new Error("Implementation cleanup failed");
    const observerFailure = new Error("Removal observer failed");
    const laterCleanup = jasmine.createSpy("later implementation cleanup");
    const laterProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: laterCleanup }),
    };
    registry.addOperationProvider(laterProvider);
    const firstCleanup = jasmine
      .createSpy("first implementation cleanup")
      .and.throwError(cleanupFailure);
    const firstProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: firstCleanup }),
    };
    registry.addOperationProvider(firstProvider);
    registry.operationManager.getOperationImplementation(repository, laterProvider);
    registry.operationManager.getOperationImplementation(repository, firstProvider);
    expect(repository.getOperations().getCapabilities()).toContain("commit");
    registry.setActiveRepository(repository, { pin: true });
    const activeChanged = jasmine.createSpy("active repository cleared");
    const changed = jasmine.createSpy("routing changed");
    const removed = jasmine.createSpy("repository removed").and.throwError(observerFailure);
    registry.onDidChangeActiveRepository(activeChanged);
    registry.onDidRemoveRepository(removed);
    registry.onDidChange(changed);
    let failure;
    try {
      repository.becomeUnavailable();
    } catch (error) {
      failure = error;
    }

    expect(failure instanceof AggregateError).toBe(true);
    expect(failure.errors).toEqual([cleanupFailure, observerFailure]);
    expect(failure.cause).toBe(cleanupFailure);
    expect(firstCleanup).toHaveBeenCalledTimes(1);
    expect(laterCleanup).toHaveBeenCalledTimes(1);
    expect(repository.getOperations()).toBeNull();
    expect(repository.isDestroyed()).toBe(true);
    expect(registry.getActiveRepository()).toBeNull();
    expect(activeChanged).toHaveBeenCalledTimes(1);
    expect(activeChanged.calls.mostRecent().args[0].repository).toBeNull();
    expect(removed).toHaveBeenCalledOnceWith(repository);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.calls.mostRecent().args[0].removed).toEqual([repository]);
    expect(registry.getRepositories()).toEqual([]);
    expect(registry.getForPath(path.join(workdir, "file.txt"))).toBeNull();
  });

  it("removes a provider from every entry and publishes its removal after the first destructor throws", () => {
    const first = new FakeRepository(temp.mkdirSync("remove-provider-first"));
    const second = new FakeRepository(temp.mkdirSync("remove-provider-second"));
    repositories.push(first, second);
    registry.setProjectRoots([
      directoryFor(first.getWorkingDirectory()),
      directoryFor(second.getWorkingDirectory()),
    ]);
    const cleanupFailure = new Error("First implementation cleanup failed");
    const firstCleanup = jasmine.createSpy("first cleanup").and.throwError(cleanupFailure);
    const secondCleanup = jasmine.createSpy("second cleanup");
    const provider = registry.addOperationProvider({
      createRepositoryOperations: ({ repository }) => ({
        commit: async () => "unused",
        destroy: repository === first ? firstCleanup : secondCleanup,
      }),
    });
    const firstOperations = first.getOperations();
    const secondOperations = second.getOperations();
    registry.operationManager.findOperationImplementation(first, "commit");
    expect(firstOperations.getCapabilities()).toContain("commit");
    registry.operationManager.findOperationImplementation(second, "commit");
    expect(secondOperations.getCapabilities()).toContain("commit");
    const changed = jasmine.createSpy("provider removal published");
    registry.onDidChange(changed);
    let failure;
    try {
      provider.dispose();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBe(cleanupFailure);
    expect(firstCleanup).toHaveBeenCalledTimes(1);
    expect(secondCleanup).toHaveBeenCalledTimes(1);
    expect(firstOperations.getCapabilities()).toEqual([]);
    expect(secondOperations.getCapabilities()).toEqual([]);
    expect(first.isDestroyed()).toBe(false);
    expect(second.isDestroyed()).toBe(false);
    expect(first.getOperations()).toBe(firstOperations);
    expect(second.getOperations()).toBe(secondOperations);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.calls.mostRecent().args[0].updated).toEqual([first, second]);
    provider.dispose();
    expect(firstCleanup).toHaveBeenCalledTimes(1);
  });

  it("runs writes to different repositories in parallel", async () => {
    const firstPath = temp.mkdirSync("parallel-repository-one");
    const secondPath = temp.mkdirSync("parallel-repository-two");
    const firstRepository = new FakeRepository(firstPath);
    const secondRepository = new FakeRepository(secondPath);
    const started = [];
    const operationIds = [];
    let finishWrites;
    const writes = new Promise((resolve) => (finishWrites = resolve));
    repositories.push(firstRepository, secondRepository);
    registry.setProjectRoots([directoryFor(firstPath), directoryFor(secondPath)]);
    registry.onDidQueueOperation(({ id }) => operationIds.push(id));
    registry.addOperationProvider({
      createRepositoryOperations({ workingDirectory }) {
        return {
          commit() {
            started.push(workingDirectory);
            return writes;
          },
        };
      },
    });

    const first = firstRepository.getOperations().commit("first");
    const second = secondRepository.getOperations().commit("second");
    await conditionPromise(() => started.length === 2, "parallel provider writes");

    expect(started).toEqual([firstPath, secondPath]);
    expect(operationIds).toEqual([1, 2]);
    finishWrites();
    await Promise.all([first, second]);
  });

  describe("repository workflows", () => {
    let repository, operations, calls;

    beforeEach(() => {
      const workdir = temp.mkdirSync("repository-workflow");
      repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      operations = repository.getOperations();
      calls = [];
    });

    it("holds one write turn for every workflow step", async () => {
      const staged = deferred();
      const continueWorkflow = deferred();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            calls.push("stage");
            staged.resolve();
          },
          commit: async (message) => {
            calls.push(message);
            return message;
          },
        }),
      });
      const workflow = operations.runWorkflow("stage-and-commit", async (direct) => {
        await direct.stageFiles(["a.txt"]);
        await continueWorkflow.promise;
        return direct.commit("workflow commit");
      });
      await staged.promise;
      const separate = operations.commit("separate commit");
      expect(calls).toEqual(["stage"]);
      continueWorkflow.resolve();
      expect(await workflow).toBe("workflow commit");
      expect(await separate).toBe("separate commit");
      expect(calls).toEqual(["stage", "workflow commit", "separate commit"]);
    });

    it("rejects a saved direct facade after its callback has closed", async () => {
      const commit = jasmine.createSpy("commit").and.resolveTo("created");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      let saved;
      expect(
        await operations.runWorkflow("capture", (direct) => {
          saved = direct;
          return "captured";
        }),
      ).toBe("captured");
      expect(saved.isAvailable("commit")).toBe(false);
      for (const invoke of [
        () => saved.commit("escaped"),
        () => saved.execute("commit", "escaped"),
      ]) {
        const failure = await invoke().catch((error) => error);
        expect(failure.code).toBe("ERR_GIT_WORKFLOW_CLOSED");
        expect(failure.outcome).toBe("not-started");
      }
      expect(commit).not.toHaveBeenCalled();
      expect(await operations.commit("normal queued write")).toBe("created");
    });

    it("keeps an unawaited accepted step in the write turn until its backend finishes", async () => {
      const started = deferred();
      const completed = deferred();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: () => {
            calls.push("stage");
            started.resolve();
            return completed.promise;
          },
          commit: async () => {
            calls.push("commit");
            return "committed";
          },
        }),
      });
      let saved;
      let settled = false;
      const workflow = operations
        .runWorkflow("unawaited-stage", (direct) => {
          saved = direct;
          void direct.stageFiles(["a.txt"]);
          return "callback completed";
        })
        .then((value) => {
          settled = true;
          return value;
        });
      await started.promise;
      const following = operations.commit("following");
      expect(saved.isAvailable("commit")).toBe(false);
      expect(settled).toBe(false);
      expect(calls).toEqual(["stage"]);
      completed.resolve("staged");
      expect(await workflow).toBe("callback completed");
      expect(await following).toBe("committed");
      expect(calls).toEqual(["stage", "commit"]);
    });

    it("reports an unawaited failed step with its original error before any completed write", async () => {
      const failure = new Error("Stage failed");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            throw failure;
          },
        }),
      });
      const result = await operations
        .runWorkflow("unawaited-failure", (direct) => {
          void direct.stageFiles(["a.txt"]);
          return "must not succeed";
        })
        .catch((error) => error);
      expect(result).toBe(failure);
      expect(operations.getPendingOperations()).toEqual([]);
    });

    it("reports a failed accepted step after a completed commit as partial without replay", async () => {
      const failure = new Error("Push failed");
      const commit = jasmine.createSpy("commit").and.resolveTo("created");
      const push = jasmine.createSpy("push").and.rejectWith(failure);
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit, push }) });
      const result = await operations
        .runWorkflow("unawaited-push", async (direct) => {
          await direct.commit("Subject");
          void direct.push("origin", "main");
        })
        .catch((error) => error);
      expect(result.code).toBe("ERR_GIT_WORKFLOW_PARTIAL");
      expect(result.completedSteps).toEqual(["commit"]);
      expect(result.cause).toBe(failure);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(1);
    });

    it("preserves an unknown outcome from an unawaited accepted write", async () => {
      const failure = Object.assign(new Error("Worker exited"), {
        outcome: "unknown",
        retriable: false,
      });
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: async () => "created",
          push: async () => {
            throw failure;
          },
        }),
      });
      const result = await operations
        .runWorkflow("unknown-push", async (direct) => {
          await direct.commit("Subject");
          void direct.push("origin", "main");
        })
        .catch((error) => error);
      expect(result).toBe(failure);
      expect(result.outcome).toBe("unknown");
    });

    it("serializes direct steps submitted concurrently", async () => {
      const started = deferred();
      const completed = deferred();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: () => {
            calls.push("stage");
            started.resolve();
            return completed.promise;
          },
          commit: async () => {
            calls.push("commit");
            return "committed";
          },
        }),
      });
      const workflow = operations.runWorkflow("parallel-submissions", (direct) =>
        Promise.all([direct.stageFiles(["a.txt"]), direct.commit("Subject")]),
      );
      await started.promise;
      expect(calls).toEqual(["stage"]);
      completed.resolve("staged");
      expect(await workflow).toEqual(["staged", "committed"]);
      expect(calls).toEqual(["stage", "commit"]);
    });

    it("drains accepted steps on cancellation and prevents a later queued mutation", async () => {
      const started = deferred();
      const completed = deferred();
      const controller = new AbortController();
      const failure = new Error("Workflow cancelled");
      const stageFiles = jasmine.createSpy("stage").and.resolveTo("must not stage");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: () => {
            started.resolve();
            return completed.promise;
          },
          stageFiles,
        }),
      });
      let settled = false;
      const workflow = operations
        .runWorkflow(
          "cancel-queued-step",
          (direct) => {
            void direct.commit("Subject");
            void direct.stageFiles(["a.txt"]);
          },
          { signal: controller.signal },
        )
        .catch((error) => {
          settled = true;
          return error;
        });
      await started.promise;
      controller.abort(failure);
      expect(settled).toBe(false);
      completed.resolve("created despite cancellation");
      const result = await workflow;
      expect(result.code).toBe("ERR_GIT_WORKFLOW_PARTIAL");
      expect(result.cause).toBe(failure);
      expect(result.completedSteps).toEqual(["commit"]);
      expect(stageFiles).not.toHaveBeenCalled();
      expect(operations.getPendingOperations()).toEqual([]);
    });

    it("does not start an accepted successor after its predecessor fails", async () => {
      const failure = new Error("Stage failed");
      const commit = jasmine.createSpy("commit").and.resolveTo("must not commit");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            throw failure;
          },
          commit,
        }),
      });
      const result = await operations
        .runWorkflow("stop-on-failure", (direct) => {
          void direct.stageFiles(["a.txt"]);
          void direct.commit("Subject");
        })
        .catch((error) => error);
      expect(result).toBe(failure);
      expect(commit).not.toHaveBeenCalled();
    });

    it("keeps a successful workflow successful when its final refresh fails", async () => {
      const failure = new Error("Refresh failed");
      const warning = spyOn(registry.operationManager, "reportRefreshFailure");
      spyOn(registry.operationManager, "refreshRepositoryAfterOperation").and.rejectWith(failure);
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "created" }),
      });
      expect(
        await operations.runWorkflow("refresh-failure", (direct) => direct.commit("Subject")),
      ).toBe("created");
      expect(warning).toHaveBeenCalledOnceWith(repository, failure);
    });

    it("reports completed steps after a later capability is unavailable without replaying them", async () => {
      const commit = jasmine.createSpy("commit").and.resolveTo("created commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .runWorkflow("commit-and-push", async (direct) => {
          await direct.commit("Subject");
          await direct.push("origin", "main");
        })
        .catch((error) => error);
      expect(failure.code).toBe("ERR_GIT_WORKFLOW_PARTIAL");
      expect(failure.outcome).toBe("partial");
      expect(failure.retriable).toBe(false);
      expect(failure.completedSteps).toEqual(["commit"]);
      expect(failure.cause.code).toBe("ERR_REPOSITORY_OPERATION_UNAVAILABLE");
      expect(commit).toHaveBeenCalledOnceWith("Subject", {});
      expect(operations.getPendingOperations()).toEqual([]);
      expect(await operations.commit("later")).toBe("created commit");
      expect(commit.calls.count()).toBe(2);
    });

    it("refuses an expected HEAD mismatch before invoking a write", async () => {
      repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
      const commit = jasmine.createSpy("commit").and.resolveTo("must not commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .commit("Subject", {
          expectedHead: { name: "feature", oid: "b".repeat(40) },
        })
        .catch((error) => error);
      expect(failure.code).toBe("ERR_GIT_CONTEXT_CHANGED");
      expect(failure.outcome).toBe("not-started");
      expect(commit).not.toHaveBeenCalled();
    });

    it("checks the fresh HEAD for protected writes without refreshing status", async () => {
      repository.statusSnapshot.head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = jasmine
        .createSpy("fresh HEAD")
        .and.resolveTo({ name: "main", oid: "b".repeat(40) });
      const values = { "git.protectCommits": true, "git.protectedBranches": ["main"] };
      spyOn(registry.config, "get").and.callFake((key) => values[key]);
      const commit = jasmine.createSpy("commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });

      const signal = new AbortController().signal;
      await expectAsync(operations.commit("Subject", { signal })).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_GIT_OPERATION_BLOCKED", outcome: "not-started" }),
      );

      expect(repository.readHead).toHaveBeenCalledOnceWith({ priority: "interactive", signal });
      expect(repository.refreshStatusSnapshotCount).toBe(0);
      expect(commit).not.toHaveBeenCalled();
    });

    it("checks the captured HEAD once before a workflow that creates its own commit", async () => {
      const capturedHead = { name: "feature", oid: "a".repeat(40) };
      repository.statusSnapshot.head = capturedHead;
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: async () => {
            calls.push("commit");
            repository.statusSnapshot.head = { name: "feature", oid: "b".repeat(40) };
            return "created commit";
          },
          push: async () => {
            calls.push("push");
            return "pushed";
          },
        }),
      });
      expect(
        await operations.runWorkflow(
          "commit-and-push",
          async (direct) => {
            await direct.commit("Subject");
            return direct.push("origin", "feature");
          },
          { expectedHead: capturedHead },
        ),
      ).toBe("pushed");
      expect(calls).toEqual(["commit", "push"]);
    });

    for (const name of ["commit", "push"]) {
      it(`protects ${name} through every named and raw write facade`, async () => {
        repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
        const values = {
          "git.protectCommits": true,
          "git.protectPushes": true,
          "git.protectedBranches": ["main"],
        };
        spyOn(registry.config, "get").and.callFake((key) => values[key]);
        const named = jasmine.createSpy(name).and.resolveTo("must not write");
        const raw = jasmine.createSpy("raw Git").and.resolveTo("must not write");
        registry.addOperationProvider({
          executeGit: raw,
          createRepositoryOperations: () => ({ [name]: named, executeGit: raw }),
        });
        const args = name === "commit" ? ["Subject"] : ["origin", "main"];
        const rawArgs =
          name === "commit" ? ["commit", "-m", "Subject"] : ["push", "origin", "main"];
        for (const invoke of [
          () => operations[name](...args),
          () => operations.execute(name, ...args),
          () => registry.performOperation(repository, name, args),
          () => operations.runWorkflow(`protected-${name}`, (direct) => direct[name](...args)),
          () => operations.executeGit(rawArgs),
          () => registry.executeGit(rawArgs, repository.getWorkingDirectory()),
          () =>
            operations.executeGit([
              "-c",
              "color.ui=false",
              "-C",
              repository.getWorkingDirectory(),
              ...rawArgs,
            ]),
        ]) {
          const failure = await invoke().catch((error) => error);
          expect(failure.code).toBe("ERR_GIT_OPERATION_BLOCKED");
          expect(failure.outcome).toBe("not-started");
        }
        expect(named).not.toHaveBeenCalled();
        expect(raw).not.toHaveBeenCalled();
      });
    }

    it("confirms raw force pushes before invoking the transport", async () => {
      spyOn(registry.config, "get").and.callFake((key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = jasmine
        .createSpy("confirm force push")
        .and.resolveTo(1);
      const executeGit = jasmine.createSpy("raw transport").and.resolveTo("must not push");
      registry.addOperationProvider({
        executeGit,
        createRepositoryOperations: () => ({ executeGit }),
      });
      const failure = await operations
        .executeGit(["-c", "color.ui=false", "push", "--force", "origin", "main"])
        .catch((error) => error);
      expect(failure.code).toBe("ERR_GIT_OPERATION_CANCELLED");
      expect(registry.operationManager.workflowPolicy.confirm).toHaveBeenCalledTimes(1);
      expect(executeGit).not.toHaveBeenCalled();
    });

    it("rechecks the fresh HEAD after force-push confirmation", async () => {
      const head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = jasmine
        .createSpy("fresh HEAD")
        .and.returnValues(Promise.resolve(head), Promise.resolve({ ...head, oid: "b".repeat(40) }));
      spyOn(registry.config, "get").and.callFake((key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = jasmine
        .createSpy("confirm force push")
        .and.resolveTo(0);
      const push = jasmine.createSpy("push");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ push }) });

      await expectAsync(operations.push("origin", "feature", { force: true })).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_GIT_CONTEXT_CHANGED", outcome: "not-started" }),
      );
      expect(repository.readHead).toHaveBeenCalledTimes(2);
      expect(registry.operationManager.workflowPolicy.confirm).toHaveBeenCalledTimes(1);
      expect(repository.refreshStatusSnapshotCount).toBe(0);
      expect(push).not.toHaveBeenCalled();
    });

    it("queues raw repository writes behind named writes", async () => {
      const writing = deferred();
      const completeWrite = deferred();
      const executeGit = jasmine.createSpy("raw transport").and.callFake(async () => {
        calls.push("raw");
        return "raw result";
      });
      registry.addOperationProvider({
        executeGit,
        createRepositoryOperations: () => ({
          commit: () => {
            calls.push("commit");
            writing.resolve();
            return completeWrite.promise;
          },
          executeGit,
        }),
      });
      const committing = operations.commit("Subject");
      await writing.promise;
      const raw = registry.executeGit(
        ["config", "core.filemode", "true"],
        repository.getWorkingDirectory(),
      );
      expect(calls).toEqual(["commit"]);
      completeWrite.resolve("commit result");
      expect(await committing).toBe("commit result");
      expect(await raw).toBe("raw result");
      expect(calls).toEqual(["commit", "raw"]);
    });
  });

  it("serializes linked worktrees sharing metadata while an unrelated repository remains parallel", async () => {
    const firstPath = temp.mkdirSync("shared-metadata-first");
    const secondPath = temp.mkdirSync("shared-metadata-second");
    const thirdPath = temp.mkdirSync("unrelated-metadata-third");
    const first = new FakeRepository(firstPath);
    const second = new FakeRepository(secondPath);
    const third = new FakeRepository(thirdPath);
    const common = first.getPath();
    first.getCommonDirectory = () => common;
    second.getCommonDirectory = () => common;
    repositories.push(first, second, third);
    registry.setProjectRoots([
      directoryFor(firstPath),
      directoryFor(secondPath),
      directoryFor(thirdPath),
    ]);
    const entered = deferred();
    const firstFinished = deferred();
    const thirdFinished = deferred();
    const started = [];
    registry.addOperationProvider({
      createRepositoryOperations: ({ workingDirectory }) => ({
        commit: () => {
          started.push(workingDirectory);
          if (started.length === 2) entered.resolve();
          if (workingDirectory === firstPath) return firstFinished.promise;
          if (workingDirectory === thirdPath) return thirdFinished.promise;
          return Promise.resolve("second");
        },
      }),
    });
    const one = first.getOperations().commit("first");
    const two = second.getOperations().commit("second");
    const three = third.getOperations().commit("third");
    await entered.promise;
    expect(started).toEqual([firstPath, thirdPath]);
    firstFinished.resolve("first");
    expect(await one).toBe("first");
    expect(await two).toBe("second");
    expect(started).toEqual([firstPath, thirdPath, secondPath]);
    thirdFinished.resolve("third");
    expect(await three).toBe("third");
  });

  it("refreshes initialized peer worktrees after a shared ref mutation", async () => {
    const first = new FakeRepository(temp.mkdirSync("peer-refresh-first"));
    const second = new FakeRepository(temp.mkdirSync("peer-refresh-second"));
    const unrelated = new FakeRepository(temp.mkdirSync("peer-refresh-unrelated"));
    first.getCommonDirectory = () => first.getPath();
    second.getCommonDirectory = () => first.getPath();
    repositories.push(first, second, unrelated);
    registry.setProjectRoots(
      repositories.map((repository) => directoryFor(repository.getWorkingDirectory())),
    );
    let hint = "refs";
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        fetch: async () => "fetched",
        stageFiles: async () => "staged",
        getOperationRefreshHint: () => hint,
      }),
    });
    await first.getOperations().fetch("origin", "main");
    expect(first.refreshRefsSnapshotCount).toBe(1);
    expect(second.refreshRefsSnapshotCount).toBe(1);
    expect(second.refreshStatusSnapshotCount).toBe(0);
    expect(unrelated.refreshRefsSnapshotCount).toBe(0);
    hint = "both";
    await first.getOperations().fetch("origin", "main");
    expect(second.refreshRefsSnapshotCount).toBe(2);
    expect(second.refreshStatusSnapshotCount).toBe(1);
    second.refsSnapshot.initialized = false;
    second.statusSnapshot.initialized = false;
    await first.getOperations().fetch("origin", "main");
    expect(second.refreshRefsSnapshotCount).toBe(2);
    expect(second.refreshStatusSnapshotCount).toBe(1);
    hint = "status";
    second.refsSnapshot.initialized = true;
    second.statusSnapshot.initialized = true;
    await first.getOperations().stageFiles(["a.txt"]);
    expect(second.refreshRefsSnapshotCount).toBe(2);
    expect(second.refreshStatusSnapshotCount).toBe(1);
  });

  it("keeps primary snapshot readiness without waiting on peer worktree refreshes", async () => {
    const primary = new FakeRepository(temp.mkdirSync("primary-operation-refresh"));
    const peer = new FakeRepository(temp.mkdirSync("background-peer-operation-refresh"));
    peer.getCommonDirectory = () => primary.getPath();
    repositories.push(primary, peer);
    registry.setProjectRoots(
      repositories.map((repository) => directoryFor(repository.getWorkingDirectory())),
    );
    const primaryRefreshStarted = deferred();
    const primaryRefreshed = deferred();
    const peerRefreshed = deferred();
    const primaryRefs = spyOn(primary, "refreshRefsSnapshot").and.callFake(() => {
      primaryRefreshStarted.resolve();
      return primaryRefreshed.promise;
    });
    const peerRefs = spyOn(peer, "refreshRefsSnapshot").and.returnValue(peerRefreshed.promise);
    const peerStatus = spyOn(peer, "refreshStatusSnapshot").and.returnValue(peerRefreshed.promise);
    const stageFiles = jasmine.createSpy("stageFiles").and.resolveTo("staged");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        fetch: async () => "fetched",
        stageFiles,
        getOperationRefreshHint: (name) => (name === "fetch" ? "both" : "none"),
      }),
    });

    const first = primary.getOperations().fetch("origin", "main");
    try {
      await primaryRefreshStarted.promise;
      const second = peer.getOperations().stageFiles(["a.txt"]);
      expect(stageFiles).not.toHaveBeenCalled();
      expect(primaryRefs).toHaveBeenCalledOnceWith({ priority: "interactive" });
      const backgroundOptions = { priority: "background", debounce: true };
      expect(peerRefs).toHaveBeenCalledOnceWith(backgroundOptions);
      expect(peerStatus).toHaveBeenCalledOnceWith(backgroundOptions);

      primaryRefreshed.resolve();
      expect(await first).toBe("fetched");
      expect(await second).toBe("staged");
    } finally {
      primaryRefreshed.resolve();
      peerRefreshed.resolve();
    }
  });

  it("initializes and registers a repository through a workspace provider", async () => {
    const workdir = temp.mkdirSync("initialized-repository");
    let initializeOptions;
    registry.addOperationProvider({
      async initializeRepository(directoryPath, options) {
        initializeOptions = options;
        repositories.push(new FakeRepository(directoryPath));
      },
    });

    expect(registry.canPerformWorkspaceOperation("initialize")).toBe(true);
    expect(registry.getWorkspaceOperationCapabilities()).toEqual(["initialize"]);
    const repository = await registry.initialize(workdir, { initialBranch: "main" });

    expect(repository).toBe(repositories[0]);
    expect(initializeOptions).toEqual({ initialBranch: "main" });
    expect(registry.getRepositories()).toEqual([repository]);
    registry.setProjectRoots([]);
    expect(repository.isDestroyed()).toBe(false);
    registry.forget(repository);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("clones and registers a repository through a workspace provider", async () => {
    const destinationPath = path.join(temp.mkdirSync("clone-parent"), "cloned");
    let cloneArguments;
    registry.addOperationProvider({
      async cloneRepository(remoteUrl, workdir, options) {
        cloneArguments = { remoteUrl, workdir, options };
        repositories.push(new FakeRepository(workdir));
      },
    });

    const repository = await registry.clone("https://example.com/repository.git", destinationPath, {
      branch: "main",
    });

    expect(cloneArguments).toEqual({
      remoteUrl: "https://example.com/repository.git",
      workdir: destinationPath,
      options: { branch: "main" },
    });
    expect(repository).toBe(repositories[0]);
    expect(registry.getForPath(path.join(destinationPath, "README.md"))).toBe(repository);
  });

  describe("workspace operation queues", () => {
    let destination, created, initialize, clone, provider;

    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    };

    beforeEach(() => {
      destination = path.join(temp.mkdirSync("queued-workspace-operations"), "repository");
      created = { created: true };
      spyOn(registry.operationManager, "registerCreatedRepository").and.resolveTo(created);
      initialize = jasmine.createSpy("initialize provider").and.resolveTo();
      clone = jasmine.createSpy("clone provider").and.resolveTo();
      provider = registry.addOperationProvider({
        initializeRepository: initialize,
        cloneRepository: clone,
      });
    });

    for (const stage of ["Queue", "Start", "Finish"]) {
      it(`cleans up a throwing workspace ${stage.toLowerCase()} observer and recovers on the same path`, async () => {
        const failure = Object.freeze(new Error(`${stage} observer failed`));
        const finished = [];
        registry.onDidFinishOperation((operation) => {
          finished.push({ operation, pending: registry.getPendingOperations() });
        });
        const subscription = registry[`onDid${stage}Operation`](() => {
          subscription.dispose();
          throw failure;
        });

        expect(await registry.initialize(destination).catch((error) => error)).toBe(
          stage === "Finish" ? created : failure,
        );

        expect(registry.getPendingOperations()).toEqual([]);
        expect(initialize.calls.count()).toBe(stage === "Finish" ? 1 : 0);
        expect(registry.operationManager.registerCreatedRepository.calls.count()).toBe(
          stage === "Finish" ? 1 : 0,
        );
        expect(finished.length).toBe(1);
        expect(finished[0].operation.repository).toBeNull();
        expect(finished[0].operation.workingDirectory).toBe(destination);
        expect(finished[0].operation.status).toBe(stage === "Finish" ? "succeeded" : "failed");
        expect(finished[0].operation.error).toBe(stage === "Finish" ? null : failure);
        expect(finished[0].pending).toEqual([]);
        expect(await registry.clone("remote", destination)).toBe(created);
        expect(clone.calls.count()).toBe(1);
        expect(registry.getPendingOperations()).toEqual([]);
      });
    }

    it("keeps reentrant initialize and clone calls at aliased destinations in FIFO order", async () => {
      const alias = `${destination}${path.sep}child${path.sep}..`;
      const firstWrite = deferred();
      initialize.and.callFake(() => firstWrite.promise);
      let cloning;
      registry.onDidQueueOperation((operation) => {
        if (operation.name === "initialize") cloning = registry.clone("remote", alias);
      });
      const initializing = registry.initialize(destination);
      await flushMicrotasks();

      expect(initialize.calls.count()).toBe(1);
      expect(clone).not.toHaveBeenCalled();
      firstWrite.resolve();
      expect(await initializing).toBe(created);
      expect(await cloning).toBe(created);
      expect(clone.calls.mostRecent().args).toEqual(["remote", alias, undefined]);
      expect(registry.operationManager.registerCreatedRepository.calls.allArgs()).toEqual([
        [destination, "initialize"],
        [alias, "clone"],
      ]);
    });

    it("does not let a failed queued slot release a path queue or overtake an active initialize", async () => {
      const firstWrite = deferred();
      initialize.and.callFake(() => firstWrite.promise);
      const initializing = registry.initialize(destination);
      await flushMicrotasks();
      const failure = new Error("Queued workspace observer failed");
      const subscription = registry.onDidQueueOperation(() => {
        subscription.dispose();
        throw failure;
      });
      let rejected = false;
      const failed = registry.clone("failed", destination).catch((error) => {
        rejected = true;
        return error;
      });
      await flushMicrotasks();
      const successor = registry.clone("successor", destination);
      await flushMicrotasks();

      expect(rejected).toBe(true);
      expect(clone).not.toHaveBeenCalled();
      expect(registry.operationManager.registerCreatedRepository).not.toHaveBeenCalled();
      firstWrite.resolve();
      expect(await failed).toBe(failure);
      expect(await initializing).toBe(created);
      expect(await successor).toBe(created);
      expect(clone.calls.count()).toBe(1);
      expect(clone.calls.mostRecent().args[0]).toBe("successor");
    });

    it("runs repository creation at different destinations in parallel", async () => {
      const writes = deferred();
      initialize.and.callFake(() => writes.promise);
      clone.and.callFake(() => writes.promise);
      const other = path.join(temp.mkdirSync("parallel-workspace-operation"), "repository");
      const first = registry.initialize(destination);
      const second = registry.clone("remote", other);
      await flushMicrotasks();

      expect(initialize.calls.count()).toBe(1);
      expect(clone.calls.count()).toBe(1);
      expect(registry.getPendingOperations().map(({ status }) => status)).toEqual([
        "running",
        "running",
      ]);
      writes.resolve();
      expect(await first).toBe(created);
      expect(await second).toBe(created);
    });

    it("selects the provider when a queued workspace operation starts", async () => {
      const firstWrite = deferred();
      initialize.and.callFake(() => firstWrite.promise);
      const initializing = registry.initialize(destination);
      await flushMicrotasks();
      const cloning = registry.clone("remote", destination);
      provider.dispose();
      const currentClone = jasmine.createSpy("current clone provider").and.resolveTo();
      registry.addOperationProvider({ cloneRepository: currentClone });
      firstWrite.resolve();

      expect(await initializing).toBe(created);
      expect(await cloning).toBe(created);
      expect(clone).not.toHaveBeenCalled();
      expect(currentClone.calls.count()).toBe(1);
      expect(currentClone.calls.mostRecent().args).toEqual(["remote", destination, undefined]);
    });

    it("rejects active late success and queued creation after destroy without executing or registering more work", async () => {
      const firstWrite = deferred();
      initialize.and.callFake(() => firstWrite.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await flushMicrotasks();
      const cloning = registry.clone("remote", destination).catch((error) => error);
      registry.destroy();
      firstWrite.resolve();

      const firstFailure = await initializing;
      const queuedFailure = await cloning;
      expect(firstFailure.message).toContain("destroyed RepositoryRegistry");
      expect(queuedFailure.message).toContain("destroyed RepositoryRegistry");
      expect(initialize.calls.count()).toBe(1);
      expect(clone).not.toHaveBeenCalled();
      expect(registry.operationManager.registerCreatedRepository).not.toHaveBeenCalled();
      expect(registry.getPendingOperations()).toEqual([]);
    });

    it("preserves a provider's actual rejection after the registry is destroyed", async () => {
      const write = deferred();
      const original = Object.freeze(new Error("Initialize provider failed during shutdown"));
      initialize.and.callFake(() => write.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await flushMicrotasks();
      registry.destroy();
      write.reject(original);

      expect(await initializing).toBe(original);
      expect(registry.operationManager.registerCreatedRepository).not.toHaveBeenCalled();
      expect(registry.getPendingOperations()).toEqual([]);
    });

    it("preserves shared ids and insertion order across workspace keys and each original aliased path", async () => {
      const writes = deferred();
      initialize.and.callFake(() => writes.promise);
      clone.and.callFake(() => writes.promise);
      const repository = new FakeRepository(temp.mkdirSync("shared-operation-ids"));
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(repository.getWorkingDirectory())]);
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          async commit() {
            await writes.promise;
            return "repo-write";
          },
        }),
      });
      const events = [];
      registry.onDidQueueOperation((operation) => events.push(operation));
      registry.onDidStartOperation((operation) => events.push(operation));
      registry.onDidFinishOperation((operation) => events.push(operation));
      const other = path.join(temp.mkdirSync("workspace-metadata-key"), "repository");
      const alias = `${destination}${path.sep}child${path.sep}..`;
      const repositoryWrite = repository.getOperations().commit("held");
      const first = registry.initialize(destination);
      const second = registry.clone("remote", other);
      const third = registry.clone("remote", alias);
      await flushMicrotasks();
      const pending = registry.getPendingOperations();
      const workspacePending = pending.filter(({ repository }) => repository === null);

      expect(pending.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
      expect(workspacePending.map(({ id }) => id)).toEqual([2, 3, 4]);
      expect(workspacePending.map(({ workingDirectory }) => workingDirectory)).toEqual([
        destination,
        other,
        alias,
      ]);
      expect(workspacePending.map(({ status }) => status)).toEqual([
        "running",
        "running",
        "queued",
      ]);
      writes.resolve();
      expect(await repositoryWrite).toBe("repo-write");
      await Promise.all([first, second, third]);
      for (const operation of events.filter(({ repository }) => repository === null)) {
        expect(operation.workingDirectory).toBe([destination, other, alias][operation.id - 2]);
      }
      expect(registry.getPendingOperations()).toEqual([]);
    });

    it("returns rejected Promises for invalid destination paths without pending work", async () => {
      for (const invalid of [null, undefined, 42]) {
        let initializing, cloning;
        expect(() => {
          initializing = registry.initialize(invalid);
          cloning = registry.clone("remote", invalid);
        }).not.toThrow();
        await expectAsync(initializing).toBeRejected();
        await expectAsync(cloning).toBeRejected();
        expect(registry.getPendingOperations()).toEqual([]);
      }
      expect(initialize).not.toHaveBeenCalled();
      expect(clone).not.toHaveBeenCalled();
      expect(registry.operationManager.registerCreatedRepository).not.toHaveBeenCalled();
    });

    for (const stage of ["provider", "discovery"]) {
      it(`preserves a ${stage} failure when the workspace finish observer also throws`, async () => {
        const original = Object.freeze(new Error(`${stage} failed`));
        const finishFailure = new Error("Workspace finish observer failed");
        const failing =
          stage === "provider" ? initialize : registry.operationManager.registerCreatedRepository;
        failing.and.callFake(async () => {
          throw original;
        });
        registry.onDidFinishOperation(() => {
          throw finishFailure;
        });

        const failure = await registry.initialize(destination).catch((error) => error);

        expect(failure.errors).toEqual([original, finishFailure]);
        expect(failure.errors[0]).toBe(original);
        expect(failure.cause).toBe(original);
        expect(initialize.calls.count()).toBe(1);
        expect(registry.operationManager.registerCreatedRepository.calls.count()).toBe(
          stage === "provider" ? 0 : 1,
        );
        expect(registry.getPendingOperations()).toEqual([]);
      });
    }
  });

  it("returns null from add when a newly discovered repository is destroyed before its continuation", async () => {
    const workdir = temp.mkdirSync("destroyed-before-add-continuation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.onDidAddRepository(() => queueMicrotask(() => registry.destroy()));

    expect(await registry.add(workdir)).toBeNull();
    expect(repository.isDestroyed()).toBe(true);
    expect(repository.getOperations()).toBeNull();
    expect(registry.getRepositories()).toEqual([]);
  });

  it("reports shutdown during real creation discovery without a missing-entry TypeError or discovery error", async () => {
    const workdir = temp.mkdirSync("destroyed-during-created-repository-discovery");
    registry.addOperationProvider({
      initializeRepository(directory) {
        repositories.push(new FakeRepository(directory));
      },
    });
    registry.onDidAddRepository(() => queueMicrotask(() => registry.destroy()));

    const failure = await registry.initialize(workdir).catch((error) => error);

    expect(failure.message).toContain("destroyed RepositoryRegistry");
    expect(failure.code).not.toBe("ERR_REPOSITORY_DISCOVERY_FAILED");
    expect(repositories[0].isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
    expect(registry.getPendingOperations()).toEqual([]);
  });

  it("executes raw Git commands through the preferred transport provider", async () => {
    const calls = [];
    registry.addOperationProvider(
      {
        executeGit() {
          throw new Error("fallback provider should not be used");
        },
      },
      { fallback: true },
    );
    registry.addOperationProvider({
      executeGit(args, workingDirectory, options) {
        calls.push({ args, workingDirectory, options });
        return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
      },
    });
    const workingDirectory = temp.mkdirSync("raw-git-transport");

    expect(registry.canExecuteGitCommands()).toBe(true);
    expect(await registry.executeGit(["status"], workingDirectory, { stdin: "input" })).toEqual({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    });
    expect(calls).toEqual([
      {
        args: ["status"],
        workingDirectory,
        options: { stdin: "input" },
      },
    ]);
  });

  for (const asynchronous of [false, true]) {
    it(`returns a rejected Promise with the original raw Git ${asynchronous ? "Promise rejection" : "synchronous exception"}`, async () => {
      const original = Object.freeze(new Error("Raw Git execution failed"));
      const execute = jasmine.createSpy("execute Git").and.callFake(() => {
        if (asynchronous) return Promise.reject(original);
        throw original;
      });
      registry.addOperationProvider({ executeGit: execute });
      let execution;

      expect(() => {
        execution = registry.executeGit(["status"], temp.dir);
      }).not.toThrow();
      expect(typeof execution?.then).toBe("function");
      expect(await Promise.resolve(execution).catch((error) => error)).toBe(original);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(registry.getPendingOperations()).toEqual([]);
    });
  }

  it("queues a synchronous raw Git provider and preserves its context and result", async () => {
    const args = ["status", "--short"];
    const workingDirectory = temp.mkdirSync("synchronous-raw-git-result");
    const options = { stdin: "input", customOption: true };
    const result = { exitCode: 0, stdout: "ok", stderr: "" };
    let receiver, forwarded;
    const execute = jasmine.createSpy("execute Git").and.callFake(function (...values) {
      receiver = this;
      forwarded = values;
      return result;
    });
    const provider = { executeGit: execute };
    registry.addOperationProvider(provider);

    const execution = registry.executeGit(args, workingDirectory, options);

    expect(typeof execution?.then).toBe("function");
    expect(await execution).toBe(result);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(receiver).toBe(provider);
    expect(forwarded[0]).toBe(args);
    expect(forwarded[1]).toBe(workingDirectory);
    expect(forwarded[2]).toBe(options);
  });

  it("keeps raw Git unavailable, argument validation, and destroyed-registry failures as Promise rejections", async () => {
    const unavailable = await registry.executeGit(["status"], temp.dir).catch((error) => error);
    expect(unavailable.code).toBe("ERR_GIT_EXECUTION_UNAVAILABLE");
    const execute = jasmine.createSpy("execute Git").and.resolveTo("must not run");
    registry.addOperationProvider({ executeGit: execute });
    let invalid;
    expect(() => {
      invalid = registry.executeGit("status", temp.dir);
    }).not.toThrow();
    expect(typeof invalid?.then).toBe("function");
    const invalidFailure = await invalid.catch((error) => error);
    expect(invalidFailure.message).toBe("Git arguments must be an array");
    expect(execute).not.toHaveBeenCalled();
    registry.destroy();
    const destroyed = await registry.executeGit(["status"], temp.dir).catch((error) => error);
    expect(destroyed.message).toContain("destroyed RepositoryRegistry");
    expect(execute).not.toHaveBeenCalled();
    expect(registry.getPendingOperations()).toEqual([]);
  });

  describe("command context", () => {
    it("does not borrow a global editor when the captured window has no document", () => {
      const globalEditor = { getPath: () => path.join(temp.dir, "global.txt") };
      registry.workspace = { getActiveTextEditor: () => globalEditor };
      const context = registry.getCommandContext({ context: {} }, { scope: "file" });
      expect(context).toEqual({ repository: null, editor: null, path: null });
      expect(registry.getCommandContext(undefined, { scope: "file" }).editor).toBe(globalEditor);
    });

    it("uses the captured window editor when dispatch comes from a local non-editor surface", () => {
      const first = new FakeRepository(temp.mkdirSync("context-local-window"));
      const other = new FakeRepository(temp.mkdirSync("context-other-window"));
      const local = { getPath: () => path.join(first.getWorkingDirectory(), "local.js") };
      repositories.push(first, other);
      registry.register(first);
      registry.register(other);
      registry.workspace = {
        getActiveTextEditor: () => ({
          getPath: () => path.join(other.getWorkingDirectory(), "other.js"),
        }),
      };
      const context = registry.getCommandContext(
        {
          context: { fileEditor: local, embeddedEditor: registry.workspace.getActiveTextEditor() },
        },
        { scope: "file" },
      );
      expect(context.editor).toBe(local);
      expect(context.repository).toBe(first);
    });

    it("keeps repository commands on pinned B while file commands follow focused A or originating C", () => {
      const first = new FakeRepository(temp.mkdirSync("context-focused-a"));
      const pinned = new FakeRepository(temp.mkdirSync("context-pinned-b"));
      const origin = new FakeRepository(temp.mkdirSync("context-origin-c"));
      repositories.push(first, pinned, origin);
      registry.setProjectRoots(
        repositories.map((repository) => directoryFor(repository.getWorkingDirectory())),
      );
      const focused = { getPath: () => path.join(first.getWorkingDirectory(), "focused.txt") };
      const originating = { getPath: () => path.join(origin.getWorkingDirectory(), "origin.txt") };
      registry.workspace = { getActiveTextEditor: () => focused };
      registry.setActiveRepository(pinned, { pin: true });
      expect(registry.getCommandContext().repository).toBe(pinned);
      expect(registry.getCommandContext(undefined, { scope: "file" }).repository).toBe(first);
      const element = document.createElement("lumine-text-editor");
      element.getModel = () => originating;
      const child = document.createElement("span");
      element.append(child);
      const event = { target: child };
      expect(registry.getCommandContext(event).repository).toBe(pinned);
      expect(registry.getCommandContext(event, { scope: "file" })).toEqual({
        repository: origin,
        editor: originating,
        path: originating.getPath(),
      });
      element.setAttribute("mini", "");
      expect(registry.getCommandContext(event, { scope: "file" }).repository).toBe(first);
    });
  });

  describe("active repository", () => {
    class FakeWorkspace {
      constructor() {
        this.emitter = new Emitter();
        this.activeItem = null;
        this.center = {
          onDidChangeActivePaneItem: (callback) =>
            this.emitter.on("did-change-active-pane-item", callback),
          getActivePaneItem: () => this.activeItem,
        };
      }

      getCenter() {
        return this.center;
      }

      onDidChangePaneItemURI(callback) {
        return this.emitter.on("did-change-pane-item-uri", callback);
      }

      setActiveItem(item) {
        this.activeItem = item;
        this.emitter.emit("did-change-active-pane-item", item);
      }
    }

    function itemFor(filePath) {
      return { getPath: () => filePath };
    }

    async function flushMicrotasks() {
      // The harness fakes timers, so drain the microtask queue directly.
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
    }

    let workspace;
    let workdirA;
    let workdirB;
    let repoA;
    let repoB;

    beforeEach(() => {
      workspace = new FakeWorkspace();
      workdirA = temp.mkdirSync("active-repository-a");
      workdirB = temp.mkdirSync("active-repository-b");
      repoA = new FakeRepository(workdirA);
      repoB = new FakeRepository(workdirB);
      repositories.push(repoA, repoB);
      registry.setProjectRoots([directoryFor(workdirA), directoryFor(workdirB)]);
    });

    it("follows the active pane item, including paths outside every repository", () => {
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));
      registry.attachWorkspace(workspace);

      // Registering the project roots already adopted the first repository.
      expect(registry.getActiveRepository()).toBe(repoA);
      expect(registry.isActiveRepositoryPinned()).toBe(false);
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(workdirA);

      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      expect(registry.getActiveRepository()).toBe(repoB);

      // Items without a path (settings tabs) keep the current selection.
      workspace.setActiveItem({});
      expect(registry.getActiveRepository()).toBe(repoB);

      // A path outside every repository clears the repository but keeps a
      // working directory, so consumers can offer initialize and clone.
      const outsideDir = temp.mkdirSync("active-outside");
      workspace.setActiveItem(itemFor(path.join(outsideDir, "loose.txt")));
      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(outsideDir);

      // Path-less items also keep a null-repository context.
      workspace.setActiveItem({});
      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(outsideDir);

      // Directory-backed items use their working directory as-is.
      const terminalDir = temp.mkdirSync("active-terminal");
      workspace.setActiveItem({ getWorkingDirectory: () => terminalDir });
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(terminalDir);

      workspace.setActiveItem(itemFor(path.join(workdirA, "back.txt")));
      expect(registry.getActiveRepository()).toBe(repoA);

      expect(events.map((event) => [event.repository, event.workingDirectory])).toEqual([
        [repoB, workdirB],
        [null, outsideDir],
        [null, terminalDir],
        [repoA, workdirA],
      ]);
    });

    it("follows a new resource in the same active item and ignores inactive resources", () => {
      registry.attachWorkspace(workspace);
      let filePath = path.join(workdirA, "first.png");
      const item = { getPath: () => filePath };
      workspace.setActiveItem(item);
      expect(registry.getActiveRepository()).toBe(repoA);

      const oldURI = filePath;
      filePath = path.join(workdirB, "second.png");
      workspace.emitter.emit("did-change-pane-item-uri", { item, oldURI, newURI: filePath });
      expect(registry.getActiveRepository()).toBe(repoB);
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(workdirB);

      workspace.emitter.emit("did-change-pane-item-uri", {
        item: itemFor(path.join(workdirA, "inactive.png")),
      });
      expect(registry.getActiveRepository()).toBe(repoB);
    });

    it("anchors an out-of-repository path inside a project root to that root", () => {
      registry.attachWorkspace(workspace);
      const bareRoot = temp.mkdirSync("active-bare-root");
      registry.setProjectRoots([directoryFor(workdirA), directoryFor(bareRoot)]);

      workspace.setActiveItem(itemFor(path.join(bareRoot, "nested", "file.txt")));
      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(bareRoot);
    });

    it("pins a manual selection until it is cleared", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));

      registry.setActiveRepository(repoB, { pin: true });
      expect(registry.getActiveRepository()).toBe(repoB);
      expect(registry.isActiveRepositoryPinned()).toBe(true);

      workspace.setActiveItem(itemFor(path.join(workdirA, "other.txt")));
      expect(registry.getActiveRepository()).toBe(repoB);

      registry.setActiveRepository(null);
      expect(registry.isActiveRepositoryPinned()).toBe(false);
      // Recomputed from the workspace's current active item.
      expect(registry.getActiveRepository()).toBe(repoA);
    });

    it("releases a pin and emits the change when the focused item keeps the same repository", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      registry.setActiveRepository(repoA, { pin: true });
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));

      registry.setActiveRepository(null);

      expect(registry.getActiveRepository()).toBe(repoA);
      expect(events).toEqual([{ repository: repoA, workingDirectory: workdirA, pinned: false }]);
      registry.setProjectRoots([]);
      expect(repoA.isDestroyed()).toBe(true);
    });

    it("does not reselect a repository pruned when its active pin is released", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem({});
      const repository = new FakeRepository(temp.mkdirSync("active-repository-pin-only"));
      registry.setActiveRepository(repository, { pin: true });
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));

      registry.setActiveRepository(null);
      await flushMicrotasks();

      expect(repository.isDestroyed()).toBe(true);
      expect(registry.getRepositories()).not.toContain(repository);
      expect(registry.getActiveRepository()).toBeNull();
      expect(events).toEqual([{ repository: null, workingDirectory: null, pinned: false }]);
    });

    it("allows an unpinned manual selection to be superseded by the next item change", () => {
      registry.attachWorkspace(workspace);

      registry.setActiveRepository(repoB);
      expect(registry.getActiveRepository()).toBe(repoB);
      expect(registry.isActiveRepositoryPinned()).toBe(false);

      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      expect(registry.getActiveRepository()).toBe(repoA);
    });

    it("moves the active context when a deeper repository is registered", () => {
      const nestedPath = path.join(workdirA, "nested");
      const nested = new FakeRepository(nestedPath);
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(nestedPath, "file.txt")));
      expect(registry.getActiveRepository()).toBe(repoA);

      repositories.push(nested);
      registry.register(nested);

      expect(registry.getActiveRepository()).toBe(nested);
    });

    it("ignores an asynchronous repository result for a stale active item", async () => {
      const firstPath = path.join(temp.mkdirSync("stale-active-first"), "file.txt");
      const secondPath = path.join(temp.mkdirSync("stale-active-second"), "file.txt");
      const firstRepository = new FakeRepository(path.dirname(firstPath));
      const secondRepository = new FakeRepository(path.dirname(secondPath));
      const resolvers = new Map();
      project.repositoryForPathFromProviders = (filePath) =>
        new Promise((resolve) => resolvers.set(filePath, resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(firstPath));
      workspace.setActiveItem(itemFor(secondPath));
      resolvers.get(firstPath)(firstRepository);
      await flushMicrotasks();

      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getRepositories()).not.toContain(firstRepository);

      resolvers.get(secondPath)(secondRepository);
      await flushMicrotasks();
      expect(registry.getActiveRepository()).toBe(secondRepository);
    });

    it("does not destroy a shared repository returned by stale and current discovery", async () => {
      const firstPath = path.join(temp.mkdirSync("shared-active-first"), "file.txt");
      const secondPath = path.join(temp.mkdirSync("shared-active-second"), "file.txt");
      const sharedRepository = new FakeRepository(path.dirname(secondPath));
      const resolvers = new Map();
      project.repositoryForPathFromProviders = (filePath) =>
        new Promise((resolve) => resolvers.set(filePath, resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(firstPath));
      workspace.setActiveItem(itemFor(secondPath));
      resolvers.get(firstPath)(sharedRepository);
      await flushMicrotasks();
      expect(sharedRepository.isDestroyed()).toBe(false);

      resolvers.get(secondPath)(sharedRepository);
      await flushMicrotasks();
      expect(registry.getActiveRepository()).toBe(sharedRepository);
      expect(sharedRepository.isDestroyed()).toBe(false);
    });

    it("ignores an asynchronous repository result after the project is detached", async () => {
      const filePath = path.join(temp.mkdirSync("detached-active-project"), "file.txt");
      const repository = new FakeRepository(path.dirname(filePath));
      let resolveRepository;
      project.repositoryForPathFromProviders = () =>
        new Promise((resolve) => (resolveRepository = resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(filePath));
      registry.detachProject(project);
      resolveRepository(repository);
      await flushMicrotasks();

      expect(registry.getRepositories()).toEqual([]);
      expect(registry.getActiveRepository()).toBeNull();
    });

    it("keeps a null-repository context on the focused item when its repository is removed", async () => {
      const events = [];
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      expect(registry.getActiveRepository()).toBe(repoB);
      registry.onDidChangeActiveRepository((event) => events.push(event));

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      // The focused file is still inside workdirB, so the context stays there
      // instead of jumping to an unrelated repository.
      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(workdirB);
      expect(events.at(-1).repository).toBeNull();
      expect(events.at(-1).workingDirectory).toBe(workdirB);
    });

    it("clears the active repository when the active one is removed and a path-less item is focused", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem({});
      expect(registry.getActiveRepository()).toBe(repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      // A focused path-less item means the workspace center is not empty, so the
      // registry does not adopt an unrelated repository; it goes neutral. A
      // repository is only adopted as a default when the center is empty.
      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBeNull();
    });

    it("adopts a repository when the active one is removed and the center is empty", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem(null);
      expect(registry.getActiveRepository()).toBe(repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      expect(registry.getActiveRepository()).toBe(repoA);
    });

    it("gives a window whose roots hold no repositories an initialize context", async () => {
      registry.attachWorkspace(workspace);
      const bareRoot = temp.mkdirSync("active-initialize-root");
      registry.setProjectRoots([directoryFor(bareRoot)]);
      await registry.scanProjectRoots({ depth: 0, generation: registry.scanGeneration });
      await flushMicrotasks();

      expect(registry.getActiveRepository()).toBeNull();
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(bareRoot);

      // A repository appearing at the context directory becomes active, as
      // after an initialize or clone operation completes there.
      const created = new FakeRepository(bareRoot);
      repositories.push(created);
      const registration = await registry.add(path.join(bareRoot, "file.txt"));
      await flushMicrotasks();

      expect(registration.repository).toBe(created);
      expect(registry.getActiveRepository()).toBe(created);
      expect(registry.getActiveRepositoryContext().workingDirectory).toBe(bareRoot);
    });

    it("keeps a pinned out-of-project repository alive until it is deactivated", () => {
      registry.attachWorkspace(workspace);
      const workdirC = temp.mkdirSync("active-repository-c");
      const repoC = new FakeRepository(workdirC);
      repositories.push(repoC);
      registry.register(repoC);

      registry.setActiveRepository(repoC, { pin: true });
      expect(registry.getRepositories()).toContain(repoC);

      registry.setActiveRepository(repoA);
      expect(repoC.isDestroyed()).toBe(true);
    });

    it("resolves and activates a repository by path", async () => {
      registry.attachWorkspace(workspace);
      const repository = await registry.setActiveRepositoryForPath(
        path.join(workdirB, "deep", "file.txt"),
        { pin: true },
      );
      expect(repository).toBe(repoB);
      expect(registry.getActiveRepository()).toBe(repoB);
      expect(registry.isActiveRepositoryPinned()).toBe(true);
    });
  });

  it("serializes initialize and clone operations targeting the same destination", async () => {
    const destinationPath = path.join(temp.mkdirSync("workspace-operation-parent"), "repository");
    const calls = [];
    let finishInitialize;
    registry.addOperationProvider({
      initializeRepository() {
        calls.push("initialize");
        return new Promise((resolve) => (finishInitialize = resolve));
      },
      cloneRepository() {
        calls.push("clone");
        repositories.push(new FakeRepository(destinationPath));
      },
    });

    const initialize = registry.initialize(destinationPath).catch((error) => error);
    const clone = registry.clone("https://example.com/repository.git", destinationPath);
    await Promise.resolve();
    expect(calls).toEqual(["initialize"]);

    finishInitialize();
    await initialize;
    await clone;
    expect(calls).toEqual(["initialize", "clone"]);
  });

  it("rejects workspace operations after the registry is destroyed", async () => {
    registry.addOperationProvider({ initializeRepository() {} });
    registry.destroy();

    let error;
    try {
      await registry.initialize(temp.mkdirSync("destroyed-registry-operation"));
    } catch (caughtError) {
      error = caughtError;
    }
    expect(error.message).toContain("destroyed RepositoryRegistry");
  });

  it("keeps a repository until its last open buffer is destroyed", async () => {
    const workdir = temp.mkdirSync("buffer-owned-repository");
    const repository = new FakeRepository(workdir);
    const buffer = bufferFor(path.join(workdir, "src", "main.js"));
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    project.addBuffer(buffer);
    registry.setProjectRoots([]);

    expect(registry.getRepositories()).toEqual([repository]);
    expect(repository.isDestroyed()).toBe(false);

    buffer.destroy();
    await Promise.resolve();
    expect(registry.getRepositories()).toEqual([]);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("subscribes once per buffer and refreshes only its current owner", async () => {
    const ownerPath = temp.mkdirSync("buffer-refresh-owner");
    const nextOwnerPath = temp.mkdirSync("buffer-refresh-next-owner");
    const ownerRepository = new FakeRepository(ownerPath);
    const nextOwnerRepository = new FakeRepository(nextOwnerPath);
    repositories.push(ownerRepository, nextOwnerRepository);

    // Registered repositories do not add listeners of their own. Listener
    // count stays constant as this collection grows; the registry alone owns
    // one subscription for each buffer event.
    for (let index = 0; index < 20; index++) {
      const unrelatedPath = temp.mkdirSync(`buffer-refresh-unrelated-${index}`);
      repositories.push(new FakeRepository(unrelatedPath));
    }
    for (const repository of repositories) registry.register(repository);

    const buffer = bufferFor(path.join(ownerPath, "file.txt"));
    spyOn(buffer, "onDidSave").and.callThrough();
    spyOn(buffer, "onDidReload").and.callThrough();
    spyOn(buffer, "onDidChangePath").and.callThrough();
    project.addBuffer(buffer);
    for (let index = 0; index < 8; index++) await Promise.resolve();

    expect(buffer.onDidSave.calls.count()).toBe(1);
    expect(buffer.onDidReload.calls.count()).toBe(1);
    expect(buffer.onDidChangePath.calls.count()).toBe(1);

    buffer.save();
    buffer.reload();
    expect(ownerRepository.scheduledStatusSnapshotRefreshCount).toBe(2);
    expect(nextOwnerRepository.scheduledStatusSnapshotRefreshCount).toBe(0);
    for (const repository of repositories.slice(2)) {
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
    }

    buffer.setPath(path.join(nextOwnerPath, "moved.txt"));
    for (let index = 0; index < 8; index++) await Promise.resolve();

    expect(ownerRepository.scheduledStatusSnapshotRefreshCount).toBe(2);
    expect(nextOwnerRepository.scheduledStatusSnapshotRefreshCount).toBe(1);
    for (const repository of repositories.slice(2)) {
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
    }
  });

  it("moves an existing buffer owner when a deeper repository is registered", async () => {
    const outerPath = temp.mkdirSync("buffer-routing-outer");
    const nestedPath = path.join(outerPath, "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    repositories.push(outer);
    registry.setProjectRoots([directoryFor(outerPath)]);
    const buffer = bufferFor(path.join(nestedPath, "file.txt"));
    project.addBuffer(buffer);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(registry.bufferOwners.get(buffer).entry.repository).toBe(outer);

    repositories.push(nested);
    registry.register(nested);
    expect(registry.bufferOwners.get(buffer).entry.repository).toBe(nested);

    buffer.save();
    expect(nested.scheduledStatusSnapshotRefreshCount).toBe(1);
    expect(outer.scheduledStatusSnapshotRefreshCount).toBe(0);
  });

  it("does not refresh a stale owner after rapid buffer path changes", async () => {
    const firstPath = temp.mkdirSync("stale-buffer-refresh-first");
    const secondPath = temp.mkdirSync("stale-buffer-refresh-second");
    const firstRepository = new FakeRepository(firstPath);
    const secondRepository = new FakeRepository(secondPath);
    registry.register(firstRepository);
    registry.register(secondRepository);

    const resolvers = new Map();
    project.repositoryForPathFromProviders = (filePath) =>
      new Promise((resolve) => resolvers.set(filePath, resolve));
    const firstFile = path.join(firstPath, "first.txt");
    const secondFile = path.join(secondPath, "second.txt");
    const buffer = bufferFor(firstFile);
    project.addBuffer(buffer);
    buffer.setPath(secondFile);

    resolvers.get(firstFile)(firstRepository);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(firstRepository.scheduledStatusSnapshotRefreshCount).toBe(0);
    expect(secondRepository.scheduledStatusSnapshotRefreshCount).toBe(0);

    resolvers.get(secondFile)(secondRepository);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(firstRepository.scheduledStatusSnapshotRefreshCount).toBe(0);
    expect(secondRepository.scheduledStatusSnapshotRefreshCount).toBe(1);
  });

  it("reports only discovery failures for the current buffer path", async () => {
    const root = temp.mkdirSync("buffer-discovery-errors");
    const firstPath = path.join(root, "first.txt");
    const nextPath = path.join(root, "next.txt");
    const pending = new Map();
    project.repositoryForPathFromProviders = (filePath) => {
      const discovery = deferred();
      pending.set(filePath, discovery);
      return discovery.promise;
    };
    const logError = spyOn(console, "error");
    const buffer = bufferFor(firstPath);
    project.addBuffer(buffer);
    buffer.setPath(nextPath);

    pending.get(firstPath).reject(new Error("The earlier lookup failed"));
    await flushMicrotasks();
    expect(logError).not.toHaveBeenCalled();

    const currentError = new Error("Current lookup failed");
    pending.get(nextPath).reject(currentError);
    await flushMicrotasks();
    expect(logError).toHaveBeenCalledOnceWith(
      `Unable to resolve Git repository for ${nextPath}`,
      currentError,
    );
  });

  it("releases an old buffer repository after all path listeners run", async () => {
    const workdir = temp.mkdirSync("moved-buffer-repository");
    const repository = new FakeRepository(workdir);
    const buffer = bufferFor(path.join(workdir, "main.js"));
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    project.addBuffer(buffer);
    registry.setProjectRoots([]);
    buffer.onDidChangePath(() => expect(repository.isDestroyed()).toBe(false));
    buffer.setPath(path.join(temp.mkdirSync("outside-repository"), "main.js"));

    await Promise.resolve();
    expect(repository.isDestroyed()).toBe(true);
  });

  it("discovers repositories below a project root to the requested depth", async () => {
    const rootPath = temp.mkdirSync("scanned-root");
    const nestedPath = path.join(rootPath, "packages", "nested");
    fs.mkdirSync(path.join(nestedPath, ".git"), { recursive: true });
    const nested = new FakeRepository(nestedPath);
    repositories.push(nested);

    registry.setProjectRoots([directoryFor(rootPath)]);
    await registry.scanProjectRoots({ depth: 2 });

    expect(registry.getRepositories()).toContain(nested);
  });

  it("treats a maximum repository count of zero as unlimited", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({
      project,
      config: config({ "git.maxCount": 0 }),
    });
    const rootPath = temp.mkdirSync("unlimited-scanned-root");
    const repositoryPaths = [path.join(rootPath, "first"), path.join(rootPath, "second")];
    for (const repositoryPath of repositoryPaths) {
      repositories.push(new FakeRepository(repositoryPath));
    }

    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    await registry.scanProjectRoots({ depth: 1 });

    expect(registry.getRepositories()).toEqual(repositories);
  });

  it("overlaps sibling discovery with a bounded batch and accepts repositories in scan order", async () => {
    const rootPath = temp.mkdirSync("parallel-scanned-root");
    for (let index = 0; index < 12; index++) {
      repositories.push(
        new FakeRepository(path.join(rootPath, `repo-${String(index).padStart(2, "0")}`)),
      );
    }
    let active = 0;
    let maximumActive = 0;
    project.repositoryForPathFromProviders = async (filePath) => {
      if (filePath === rootPath) return null;
      const repository = repositories.find(
        (candidate) => candidate.getWorkingDirectory() === filePath,
      );
      active++;
      maximumActive = Math.max(maximumActive, active);
      // Earlier paths finish later, so completion order cannot be acceptance order.
      const index = repositories.indexOf(repository);
      for (let tick = 0; tick < 12 - (index % 4) * 3; tick++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      active--;
      return repository;
    };
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    const discovered = await registry.scanProjectRoots({ depth: 1 });

    expect(maximumActive).toBeGreaterThan(1);
    expect(maximumActive).toBeLessThanOrEqual(4);
    expect(discovered).toEqual(repositories);
    expect(registry.getRepositories()).toEqual(repositories);
  });

  it("releases every pending scan discovery when its generation becomes stale", async () => {
    const rootPath = temp.mkdirSync("parallel-stale-scanned-root");
    for (let index = 0; index < 4; index++) {
      repositories.push(new FakeRepository(path.join(rootPath, `repo-${index}`)));
    }
    let startedProviders = 0;
    let releaseProviders;
    const allProvidersStarted = new Promise((resolve) => {
      releaseProviders = resolve;
    });
    const abandoned = spyOn(project, "repositoryForPathFromProviders").and.callFake(
      async (filePath) => {
        if (filePath === rootPath) return null;
        const repository = repositories.find(
          (candidate) => candidate.getWorkingDirectory() === filePath,
        );
        // A sibling can still be reading its directory after others reach the
        // provider. Invalidate only after all four discoveries are pending.
        if (++startedProviders === repositories.length) releaseProviders();
        await allProvidersStarted;
        if (repository === repositories[0]) registry.setProjectRoots([], { scan: false });
        return repository;
      },
    );
    project.abandonRepositoryForPath = jasmine.createSpy("abandonRepositoryForPath");
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    await registry.scanProjectRoots({ depth: 1 });
    await Promise.resolve();

    expect(abandoned.calls.count()).toBe(5);
    expect(registry.getRepositories()).toEqual([]);
    expect(project.abandonRepositoryForPath.calls.count()).toBe(4);
    expect(
      project.abandonRepositoryForPath.calls.allArgs().map(([repository]) => repository),
    ).toEqual(repositories);
  });

  it("releases sibling discoveries when a provider fails in the same scan batch", async () => {
    const rootPath = temp.mkdirSync("parallel-failed-scanned-root");
    for (let index = 0; index < 4; index++) {
      repositories.push(new FakeRepository(path.join(rootPath, `repo-${index}`)));
    }
    const failure = new Error("Repository provider failed");
    project.repositoryForPathFromProviders = async (filePath) => {
      if (filePath === rootPath) return null;
      if (filePath === repositories[0].getWorkingDirectory()) throw failure;
      return repositories.find((candidate) => candidate.getWorkingDirectory() === filePath);
    };
    project.abandonRepositoryForPath = jasmine.createSpy("abandonRepositoryForPath");
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    await expectAsync(registry.scanProjectRoots({ depth: 1 })).toBeRejectedWith(failure);
    await Promise.resolve();

    expect(registry.getRepositories()).toEqual([]);
    expect(
      project.abandonRepositoryForPath.calls.allArgs().map(([repository]) => repository),
    ).toEqual(repositories.slice(1));
  });

  it("keeps the repository count cap while releasing surplus speculative discoveries", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({ project, config: config({ "git.maxCount": 2 }) });
    const rootPath = temp.mkdirSync("parallel-limited-scanned-root");
    for (let index = 0; index < 4; index++) {
      repositories.push(new FakeRepository(path.join(rootPath, `repo-${index}`)));
    }
    project.abandonRepositoryForPath = jasmine.createSpy("abandonRepositoryForPath");
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    const discovered = await registry.scanProjectRoots({ depth: 1 });
    await Promise.resolve();

    expect(discovered).toEqual(repositories.slice(0, 2));
    expect(registry.getRepositories()).toEqual(repositories.slice(0, 2));
    expect(
      project.abandonRepositoryForPath.calls.allArgs().map(([repository]) => repository),
    ).toEqual(repositories.slice(2));
  });

  it("rescans known repositories and removes vanished ones after reaching the count cap", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({ project, config: config({ "git.maxCount": 2 }) });
    const rootPath = temp.mkdirSync("limited-rescanned-root");
    for (const name of ["b-existing", "c-removed"]) {
      repositories.push(new FakeRepository(path.join(rootPath, name)));
    }
    project.directories = [directoryFor(rootPath)];
    registry.setProjectRoots(project.directories, { scan: false });
    await registry.scanProjectRoots({ depth: 1 });
    expect(registry.getRepositories()).toEqual(repositories);
    // A new, earlier candidate must not stop reconciliation of old entries.
    const surplus = new FakeRepository(path.join(rootPath, "a-new"));
    repositories.push(surplus);
    fs.rmSync(repositories[1].getPath(), { recursive: true });

    await registry.rescan();

    expect(registry.getRepositories()).toEqual([repositories[0], surplus]);
    expect(repositories[1].isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toContain(surplus);
  });

  it("cancels count-cap slot refilling when the scan generation changes", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({ project, config: config({ "git.maxCount": 1 }) });
    const rootPath = temp.mkdirSync("limited-stale-refill-root");
    const original = new FakeRepository(path.join(rootPath, "b-original"));
    repositories.push(original);
    project.directories = [directoryFor(rootPath)];
    registry.setProjectRoots(project.directories, { scan: false });
    await registry.scanProjectRoots({ depth: 1 });
    fs.rmSync(original.getPath(), { recursive: true });
    const first = new FakeRepository(path.join(rootPath, "a-new"));
    const second = new FakeRepository(path.join(rootPath, "c-new"));
    repositories.push(first, second);
    let firstDiscoveries = 0;
    let secondDiscoveries = 0;
    project.repositoryForPathFromProviders = async (filePath) => {
      if (filePath === first.getWorkingDirectory()) {
        if (++firstDiscoveries === 2) registry.setProjectRoots([], { scan: false });
        return first;
      }
      if (filePath === second.getWorkingDirectory()) {
        secondDiscoveries++;
        return second;
      }
      return null;
    };
    project.abandonRepositoryForPath = jasmine.createSpy("abandonRepositoryForPath");

    await registry.rescan();
    await Promise.resolve();

    expect(firstDiscoveries).toBe(2);
    expect(secondDiscoveries).toBe(1);
    expect(registry.getRepositories()).toEqual([]);
    expect(project.abandonRepositoryForPath).toHaveBeenCalledWith(
      first,
      first.getWorkingDirectory(),
    );
  });

  it("fills freed count-cap slots without pruning known repositories under another root", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({ project, config: config({ "git.maxCount": 2 }) });
    const firstRoot = temp.mkdirSync("limited-refill-first-root");
    const secondRoot = temp.mkdirSync("limited-refill-second-root");
    const removed = new FakeRepository(path.join(firstRoot, "b-removed"));
    const surviving = new FakeRepository(path.join(secondRoot, "existing"));
    repositories.push(removed, surviving);
    project.directories = [directoryFor(firstRoot), directoryFor(secondRoot)];
    registry.setProjectRoots(project.directories, { scan: false });
    await registry.scanProjectRoots({ depth: 1 });
    fs.rmSync(removed.getPath(), { recursive: true });
    const replacement = new FakeRepository(path.join(firstRoot, "a-new"));
    repositories.push(replacement);

    await registry.rescan();

    expect(registry.getRepositories()).toEqual([surviving, replacement]);
    expect(removed.isDestroyed()).toBe(true);
    expect(surviving.isDestroyed()).toBe(false);
  });

  it("removes repositories that disappeared during a manual rescan", async () => {
    const workdir = temp.mkdirSync("removed-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    registry.setProjectRoots(project.directories);
    fs.rmSync(repository.getPath(), { recursive: true });
    await registry.rescan();

    expect(registry.getRepositories()).toEqual([]);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("emits lifecycle events around a manual rescan", async () => {
    const events = [];
    registry.onDidStartRescan((event) => events.push({ phase: "start", event }));
    registry.onDidFinishRescan((event) => events.push({ phase: "finish", event }));

    const repositories = await registry.rescan();

    expect(events.map(({ phase }) => phase)).toEqual(["start", "finish"]);
    expect(events[1].event.id).toBe(events[0].event.id);
    expect(events[1].event.repositories).toEqual(repositories);
    expect(events[1].event.error).toBeNull();
  });

  it("rescans and refreshes every initialized repository cache on update", async () => {
    const workdir = temp.mkdirSync("updated-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    const result = await registry.update();

    expect(result).toEqual([repository]);
    expect(repository.refreshIndexCount).toBe(1);
    expect(repository.refreshStatusCount).toBe(1);
    expect(repository.refreshStatusSnapshotCount).toBe(1);
    expect(repository.refreshRefsSnapshotCount).toBe(1);
  });

  it("keeps uninitialized repository snapshots lazy on update", async () => {
    const workdir = temp.mkdirSync("lazily-updated-repository");
    const repository = new FakeRepository(workdir);
    repository.statusSnapshot = { initialized: false };
    repository.refsSnapshot = { initialized: false };
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    await registry.update();

    expect(repository.refreshIndexCount).toBe(1);
    expect(repository.refreshStatusCount).toBe(1);
    expect(repository.refreshStatusSnapshotCount).toBe(0);
    expect(repository.refreshRefsSnapshotCount).toBe(0);
  });

  it("optionally detects repositories added and removed below a root", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({
      project,
      config: config({
        "git.watchDiscovery": true,
        "git.watchDepth": 1,
      }),
    });
    const rootPath = temp.mkdirSync("watched-root");
    const nestedPath = path.join(rootPath, "nested");
    fs.mkdirSync(nestedPath);
    registry.setProjectRoots([directoryFor(rootPath)]);

    const repository = new FakeRepository(nestedPath);
    repositories.push(repository);
    await registry.discoverRepositoriesForFileChanges([{ path: repository.getPath() }]);
    expect(registry.getForPath(nestedPath)).toBe(repository);

    fs.rmSync(repository.getPath(), { recursive: true });
    await registry.discoverRepositoriesForFileChanges([{ path: repository.getPath() }]);
    expect(registry.getForPath(nestedPath)).toBeNull();
    expect(repository.isDestroyed()).toBe(true);
  });

  // A watcher reports whichever spelling the OS handed it and a registered
  // repository knows its own — on Windows an 8.3 alias against a long name, on
  // macOS /var against /private/var. The removal branch compared the two
  // lexically and matched nothing, so a deleted `.git` left its repository
  // registered and neither the tree view nor the Git panel was ever told.
  it("removes a repository whose .git disappears under an aliased spelling", async () => {
    registry.destroy();
    registry = new RepositoryRegistry({
      project,
      config: config({ "git.watchDiscovery": true, "git.watchDepth": 1 }),
    });

    const rawPath = temp.mkdirSync("aliased-repository");
    const canonicalPath = fs.realpathSync.native(rawPath);
    const repository = new FakeRepository(canonicalPath);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(canonicalPath)]);
    expect(registry.getRepositories()).toEqual([repository]);

    fs.rmSync(repository.getPath(), { recursive: true, maxRetries: 10, retryDelay: 50 });
    await registry.discoverRepositoriesForFileChanges([
      { action: "deleted", path: path.join(rawPath, ".git") },
    ]);

    expect(registry.getRepositories()).toEqual([]);
    expect(repository.isDestroyed()).toBe(true);
  });

  it("removes a moved repository even while roots, buffers, and a pin own it", async () => {
    const workingDirectory = temp.mkdirSync("moved-watched-repository");
    const movedDirectory = `${workingDirectory}-new-name`;
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    project.directories = [directoryFor(workingDirectory)];
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    const buffer = bufferFor(path.join(workingDirectory, "open.txt"));
    project.addBuffer(buffer);
    const pin = registry.retain(repository, "moved-repository-spec");
    const removed = [];
    registry.onDidRemoveRepository((removedRepository) => removed.push(removedRepository));

    try {
      fs.renameSync(workingDirectory, movedDirectory);
      const removal = registry.handleProjectFileChanges([
        { action: "deleted", path: path.join(workingDirectory, "condensed-child.txt") },
      ]);
      const laterUnrelatedBatch = registry.handleProjectFileChanges([
        { action: "modified", path: path.join(temp.dir, "unrelated.txt") },
      ]);
      const sameRootRescan = registry.rescan();
      await Promise.all([removal, laterUnrelatedBatch, sameRootRescan]);

      expect(removed).toEqual([repository]);
      expect(repository.isDestroyed()).toBe(true);
      expect(registry.getRepositories()).toEqual([]);
      expect(registry.getForPath(path.join(workingDirectory, "open.txt"))).toBeNull();
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);

      registry.handleWindowFocus();
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    } finally {
      pin.dispose();
      if (fs.existsSync(movedDirectory)) fs.renameSync(movedDirectory, workingDirectory);
    }
  });

  describe("explicit file moves", () => {
    let rootPath, originalPath, destinationPath, original;
    beforeEach(() => {
      rootPath = temp.mkdirSync("explicit-repository-move");
      originalPath = path.join(rootPath, "source", "repository");
      destinationPath = path.join(rootPath, "destination", "deep", "repository");
      original = new FakeRepository(originalPath);
      repositories.push(original);
      project.directories = [directoryFor(rootPath)];
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      registry.register(original);
    });

    function begin() {
      const rename = { oldPath: originalPath, newPath: destinationPath, isDirectory: true };
      return { rename, transaction: registry.beginFileMove([rename]) };
    }

    function copyRepository() {
      fs.cpSync(originalPath, destinationPath, { recursive: true });
      const copied = new FakeRepository(destinationPath);
      repositories.push(copied);
      return copied;
    }

    it("defers discovery of a partially copied destination and resolves a confirmed copy beyond scan depth", async () => {
      registry.config = config({
        "git.watchDiscovery": true,
        "git.watchDepth": 10,
        "git.scanDepth": 10,
      });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      expect(copied.getGitDirectoryIdentity()).not.toEqual(original.getGitDirectoryIdentity());
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: destinationPath },
      ]);
      await registry.rescan();
      expect(registry.getForPath(destinationPath)).toBeNull();
      expect(registry.getRepositories()).toEqual([original]);

      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      fs.rmSync(originalPath, { recursive: true });
      await transaction.complete([rename]);
      expect(original.isDestroyed()).toBe(true);
      expect(registry.getRepositories()).toEqual([copied]);
      expect(registry.getForPath(destinationPath)).toBe(copied);
      expect(registry.fileMoves.size).toBe(0);
    });

    it("keeps the original repository on cancellation and releases destination suppression", async () => {
      const { transaction } = begin();
      await transaction.ready;
      expect(registry.isFileMoveDestination(destinationPath)).toBe(true);
      await transaction.complete([]);
      expect(registry.getRepositories()).toEqual([original]);
      expect(original.isDestroyed()).toBe(false);
      expect(registry.isFileMoveDestination(destinationPath)).toBe(false);
    });

    it("registers the confirmed copy when destination creation notices arrive during discovery", async () => {
      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(originalPath, { recursive: true });

      const lookup = project.repositoryForPathFromProviders.bind(project);
      const lateCreated = [destinationPath, path.join(destinationPath, ".git")];
      spyOn(project, "repositoryForPathFromProviders").and.callFake(async (filePath, options) => {
        const repository = await lookup(filePath, options);
        if (filePath === destinationPath && lateCreated.length) {
          await registry.handleProjectFileChanges([
            { action: "created", kind: "directory", path: lateCreated.shift() },
          ]);
        }
        return repository;
      });

      await transaction.complete([rename]);
      expect(lateCreated).toHaveSize(1);
      expect(original.isDestroyed()).toBe(true);
      expect(registry.getForPath(destinationPath)).toBe(copied);
      expect(registry.isFileMoveDestination(destinationPath)).toBe(false);
    });

    it("does not register a copied repository removed during explicit discovery", async () => {
      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(originalPath, { recursive: true });

      const lookup = project.repositoryForPathFromProviders.bind(project);
      spyOn(project, "repositoryForPathFromProviders").and.callFake(async (filePath, options) => {
        const repository = await lookup(filePath, options);
        if (filePath === destinationPath && repository === copied) {
          fs.rmSync(destinationPath, { recursive: true });
          await registry.handleProjectFileChanges([
            { action: "deleted", kind: "directory", path: destinationPath },
          ]);
        }
        return repository;
      });

      await transaction.complete([rename]);
      expect(fs.existsSync(destinationPath)).toBe(false);
      expect(original.isDestroyed()).toBe(true);
      expect(registry.getForPath(destinationPath)).toBeNull();
      expect(registry.isFileMoveDestination(destinationPath)).toBe(false);
    });

    it("discovers a surviving destination copy after partial cleanup leaves the source", async () => {
      const { transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: destinationPath },
      ]);
      await transaction.complete([]);
      expect(registry.getRepositories()).toEqual([original, copied]);
    });

    it("discovers an unknown moved repository after releasing its suppressed events", async () => {
      registry.destroy();
      registry = new RepositoryRegistry({
        project,
        config: config({ "git.watchDiscovery": true, "git.watchDepth": 10 }),
      });
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(originalPath, { recursive: true });
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: destinationPath },
      ]);
      expect(registry.getForPath(destinationPath)).toBeNull();
      await transaction.complete([rename]);
      expect(registry.getForPath(destinationPath)).toBe(copied);
    });

    it("keeps concurrent destinations suppressed until their own transaction completes", async () => {
      const first = begin();
      const otherDestination = path.join(rootPath, "another-destination");
      const second = registry.beginFileMove([
        { oldPath: originalPath, newPath: otherDestination, isDirectory: true },
      ]);
      await Promise.all([first.transaction.ready, second.ready]);
      await first.transaction.complete([]);
      expect(registry.isFileMoveDestination(destinationPath)).toBe(false);
      expect(registry.isFileMoveDestination(otherDestination)).toBe(true);
      await second.complete([]);
      expect(registry.fileMoves.size).toBe(0);
    });

    it("discovers unknown nested destination repositories within the configured watch depth", async () => {
      registry.config = config({ "git.watchDiscovery": true, "git.watchDepth": 4 });
      const nestedPath = path.join(originalPath, "nested");
      const deeperPath = path.join(nestedPath, "deeper");
      repositories.push(new FakeRepository(nestedPath), new FakeRepository(deeperPath));
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      const nested = new FakeRepository(path.join(destinationPath, "nested"));
      const deeper = new FakeRepository(path.join(destinationPath, "nested", "deeper"));
      repositories.push(nested, deeper);
      fs.rmSync(originalPath, { recursive: true });
      await transaction.complete([rename]);
      expect(registry.getRepositories()).toEqual([copied, nested]);
      expect(registry.getForPath(nested.getWorkingDirectory())).toBe(nested);
      expect(registry.getRepositories()).not.toContain(deeper);
    });

    it("resolves confirmed child moves through a source directory alias", async () => {
      const sourceAlias = path.join(rootPath, "source-alias");
      fs.symlinkSync(originalPath, sourceAlias, process.platform === "win32" ? "junction" : "dir");
      const transaction = registry.beginFileMove([
        { oldPath: sourceAlias, newPath: destinationPath, isDirectory: true },
      ]);
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(path.join(originalPath, ".git"), { recursive: true });
      fs.writeFileSync(path.join(originalPath, "retained.txt"), "retained");
      await transaction.complete([
        {
          oldPath: path.join(sourceAlias, ".git"),
          newPath: path.join(destinationPath, ".git"),
          isDirectory: true,
        },
      ]);
      expect(original.isDestroyed()).toBe(true);
      expect(registry.getForPath(destinationPath)).toBe(copied);
    });
  });

  it("replaces a repository moved within one watched project root", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("moved-within-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath);
    repositories.push(original);
    registry = new RepositoryRegistry({
      project,
      config: config(),
      notificationManager: { addWarning: jasmine.createSpy("warning") },
    });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);
    const added = [];
    const removed = [];
    registry.onDidAddRepository((repository) => added.push(repository));
    registry.onDidRemoveRepository((repository) => removed.push(repository));

    fs.renameSync(originalPath, movedPath);
    const moved = new FakeRepository(movedPath);
    repositories.push(moved);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
      { action: "created", kind: "directory", path: movedPath },
    ]);

    expect(removed).toEqual([original]);
    expect(added).toEqual([moved]);
    expect(original.isDestroyed()).toBe(true);
    expect(moved.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([moved]);
    expect(registry.notificationManager.addWarning).not.toHaveBeenCalled();
  });

  it("reconciles a created path after background refresh removes the old repository", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("background-moved-repository-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);

    fs.renameSync(originalPath, movedPath);
    const moved = new FakeRepository(movedPath);
    repositories.push(moved);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);
    original.becomeUnavailable();
    await Promise.resolve();
    await registry.fileChangeValidationTail;

    expect(original.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([moved]);
  });

  it("moves a real GitRepository through provider, registry, and cache lifecycle", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("real-moved-repository-root");
    const originalPath = path.join(rootPath, "packages", "original");
    const movedPath = path.join(rootPath, "packages", "renamed");
    fs.cpSync(path.join(__dirname, "fixtures", "git", "working-dir"), originalPath, {
      recursive: true,
    });
    fs.renameSync(path.join(originalPath, "git.git"), path.join(originalPath, ".git"));
    const notificationManager = { addWarning: jasmine.createSpy("warning") };
    project = new FakeProject([]);
    let provider;
    registry = new RepositoryRegistry({ project, config: config(), notificationManager });
    provider = new GitRepositoryProvider({
      isRegistered: (repository) => registry.hasRepository(repository),
    });
    project.repositoryForPathFromProviders = (filePath) => provider.repositoryForPath(filePath);
    project.repositoryForPathFromProvidersCached = (filePath) =>
      provider.getRepositoryForPath(filePath);
    project.commitRepositoryForPath = (repository, filePath) =>
      provider.commitRepositoryForPath(repository, filePath);
    project.abandonRepositoryForPath = (repository, filePath) =>
      provider.abandonRepositoryForPath(repository, filePath);
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    const original = await registry.resolveForPath(originalPath, { refresh: true });
    const added = [];
    const removed = [];
    registry.onDidAddRepository((repository) => added.push(repository));
    registry.onDidRemoveRepository((repository) => removed.push(repository));

    fs.renameSync(originalPath, movedPath);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
    ]);
    expect(registry.getRepositories()).toEqual([]);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);

    const moved = registry.getForPath(movedPath);
    expect(removed).toEqual([original]);
    expect(added).toEqual([moved]);
    expect(original.isDestroyed()).toBe(true);
    expect(moved).toEqual(jasmine.any(GitRepository));
    expect(moved).not.toBe(original);
    expect(fs.realpathSync.native(moved.getWorkingDirectory())).toBe(
      fs.realpathSync.native(movedPath),
    );
    expect(fs.realpathSync.native(moved.getHostDescriptor().worktreeGitMarker.path)).toBe(
      fs.realpathSync.native(path.join(movedPath, ".git")),
    );
    expect(notificationManager.addWarning).not.toHaveBeenCalled();
  });

  it("rediscovers a nested repository from condensed parent move events", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("condensed-parent-move-root");
    const originalParentPath = path.join(rootPath, "packages");
    const movedParentPath = path.join(rootPath, "packages-renamed");
    const nestedPath = path.join(originalParentPath, "nested-repository");
    const movedNestedPath = path.join(movedParentPath, "nested-repository");
    const original = new FakeRepository(nestedPath);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);

    fs.renameSync(originalParentPath, movedParentPath);
    const moved = new FakeRepository(movedNestedPath);
    repositories.push(moved);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedParentPath },
    ]);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalParentPath },
    ]);

    expect(original.isDestroyed()).toBe(true);
    expect(moved.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([moved]);
    expect(registry.getForPath(movedNestedPath)).toBe(moved);
  });

  it("enriches an unavailable tombstone with a later condensed parent deletion", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("late-condensed-parent-move-root");
    const originalParentPath = path.join(rootPath, "packages");
    const movedParentPath = path.join(rootPath, "packages-renamed");
    const nestedPath = path.join(originalParentPath, "nested-repository");
    const movedNestedPath = path.join(movedParentPath, "nested-repository");
    const original = new FakeRepository(nestedPath);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);

    fs.renameSync(originalParentPath, movedParentPath);
    const moved = new FakeRepository(movedNestedPath);
    repositories.push(moved);
    original.becomeUnavailable();
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedParentPath },
      { action: "deleted", kind: "directory", path: originalParentPath },
    ]);

    expect(original.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([moved]);
    expect(registry.getForPath(movedNestedPath)).toBe(moved);
  });

  it("does not commit a moved repository outside every project root", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("out-of-root-move-root");
    const outsideRoot = temp.mkdirSync("out-of-root-move-destination");
    const originalPath = path.join(rootPath, "repository");
    const movedPath = path.join(outsideRoot, "repository");
    const original = new FakeRepository(originalPath);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);

    fs.renameSync(originalPath, movedPath);
    const moved = new FakeRepository(movedPath);
    repositories.push(moved);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
      { action: "created", kind: "directory", path: movedPath },
    ]);

    expect(original.isDestroyed()).toBe(true);
    expect(moved.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([]);
  });

  it("rediscovers a moved markerless core.worktree from its known Git directory", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("moved-configured-worktree-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    const gitDirectory = temp.mkdirSync("moved-configured-worktree-gitdir");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath, gitDirectory);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(original);

    fs.renameSync(originalPath, movedPath);
    const moved = new FakeRepository(movedPath, gitDirectory);
    repositories.push(moved);
    project.repositoryForPathFromProviders = async (filePath) =>
      normalize(filePath) === normalize(gitDirectory) ? moved : null;
    const added = jasmine.createSpy("added");
    const removed = jasmine.createSpy("removed");
    registry.onDidAddRepository(added);
    registry.onDidRemoveRepository(removed);

    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);
    expect(registry.getRepositories()).toEqual([original]);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
    ]);

    expect(removed).toHaveBeenCalledOnceWith(original);
    expect(added).toHaveBeenCalledOnceWith(moved);
    expect(registry.getRepositories()).toEqual([moved]);
  });

  it("moves a real markerless core.worktree across split events and path aliases", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("real-moved-markerless-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    const gitDirectory = path.join(temp.mkdirSync("real-moved-markerless-gitdir"), "repo.git");
    fs.mkdirSync(originalPath);
    fs.cpSync(path.join(__dirname, "fixtures", "git", "working-dir", "git.git"), gitDirectory, {
      recursive: true,
    });
    const writeWorktreeConfig = (workingDirectory) =>
      fs.writeFileSync(
        path.join(gitDirectory, "config"),
        `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
      );
    writeWorktreeConfig(originalPath);
    project = new FakeProject([]);
    registry = new RepositoryRegistry({ project, config: config() });
    const provider = new GitRepositoryProvider({
      isRegistered: (repository) => registry.hasRepository(repository),
    });
    project.repositoryForPathFromProviders = (filePath) => provider.repositoryForPath(filePath);
    project.repositoryForPathFromProvidersCached = (filePath) =>
      provider.getRepositoryForPath(filePath);
    project.commitRepositoryForPath = (repository, filePath) =>
      provider.commitRepositoryForPath(repository, filePath);
    project.abandonRepositoryForPath = (repository, filePath) =>
      provider.abandonRepositoryForPath(repository, filePath);
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    const original = await registry.resolveForPath(gitDirectory, { refresh: true });

    fs.renameSync(originalPath, movedPath);
    writeWorktreeConfig(movedPath);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
    ]);

    const moved = registry.getForPath(movedPath);
    expect(original.isDestroyed()).toBe(true);
    expect(moved).toEqual(jasmine.any(GitRepository));
    expect(moved).not.toBe(original);
    expect(fs.realpathSync.native(moved.getWorkingDirectory())).toBe(
      fs.realpathSync.native(movedPath),
    );
  });

  it("retries a markerless move when core.worktree changes after the move events", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("late-markerless-move-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    const gitDirectory = path.join(temp.mkdirSync("late-markerless-move-gitdir"), "repo.git");
    fs.mkdirSync(originalPath);
    fs.cpSync(path.join(__dirname, "fixtures", "git", "working-dir", "git.git"), gitDirectory, {
      recursive: true,
    });
    const writeWorktreeConfig = (workingDirectory) =>
      fs.writeFileSync(
        path.join(gitDirectory, "config"),
        `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
      );
    writeWorktreeConfig(originalPath);
    project = new FakeProject([]);
    registry = new RepositoryRegistry({ project, config: config() });
    const provider = new GitRepositoryProvider({
      isRegistered: (repository) => registry.hasRepository(repository),
    });
    project.repositoryForPathFromProviders = (filePath) => provider.repositoryForPath(filePath);
    project.repositoryForPathFromProvidersCached = (filePath) =>
      provider.getRepositoryForPath(filePath);
    project.commitRepositoryForPath = (repository, filePath) =>
      provider.commitRepositoryForPath(repository, filePath);
    project.abandonRepositoryForPath = (repository, filePath) =>
      provider.abandonRepositoryForPath(repository, filePath);
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    const original = await registry.resolveForPath(gitDirectory, { refresh: true });

    fs.renameSync(originalPath, movedPath);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
    ]);
    expect(registry.getRepositories()).toEqual([]);

    writeWorktreeConfig(movedPath);
    await registry.handleProjectFileChanges([
      { action: "modified", kind: "file", path: path.join(gitDirectory, "config") },
    ]);

    const moved = registry.getForPath(movedPath);
    expect(original.isDestroyed()).toBe(true);
    expect(moved).toEqual(jasmine.any(GitRepository));
    expect(fs.realpathSync.native(moved.getWorkingDirectory())).toBe(
      fs.realpathSync.native(movedPath),
    );
  });

  it("keeps discovery opt-in for an unknown moved repository", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("unknown-renamed-repository-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const unknown = new FakeRepository(originalPath);
    repositories.push(unknown);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    fs.renameSync(originalPath, movedPath);
    const moved = new FakeRepository(movedPath);
    repositories.push(moved);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
      { action: "created", kind: "directory", path: movedPath },
    ]);

    expect(registry.getRepositories()).toEqual([]);
  });

  it("retains a later move candidate when the correlation ledger is full", async () => {
    const generation = registry.fileChangeGeneration;
    const recordedAt = Date.now();
    for (let index = 0; index < 4096; index++) {
      const candidatePath = path.join("C:\\ledger", String(index));
      const key = normalize(candidatePath);
      registry.repositoryMoveCreatedPaths.set(key, {
        key,
        path: candidatePath,
        generation,
        recordedAt,
        revision: index,
      });
    }
    const laterPath = path.join("C:\\ledger", "later");

    await registry.rememberRepositoryMoveCreatedPaths(
      [{ action: "created", kind: "directory", path: laterPath }],
      generation,
    );

    expect(registry.repositoryMoveCreatedPaths.size).toBe(4096);
    expect(registry.repositoryMoveCreatedPaths.has(normalize(laterPath))).toBe(true);
    expect(registry.repositoryMoveCreatedPaths.has(normalize(path.join("C:\\ledger", "0")))).toBe(
      false,
    );
  });

  it("does not pair a removed repository with an unrelated created repository", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("unrelated-repository-correlation-root");
    const removedPath = path.join(rootPath, "removed");
    const createdPath = path.join(rootPath, "created");
    fs.mkdirSync(removedPath);
    fs.mkdirSync(createdPath);
    const removedRepository = new FakeRepository(removedPath);
    const unrelatedRepository = new FakeRepository(createdPath);
    repositories.push(removedRepository, unrelatedRepository);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(removedRepository);
    const added = jasmine.createSpy("added");
    registry.onDidAddRepository(added);

    fs.rmSync(removedPath, { recursive: true });
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: removedPath },
      { action: "created", kind: "directory", path: createdPath },
    ]);

    expect(removedRepository.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
    expect(added).not.toHaveBeenCalled();
  });

  it("does not rediscover a Git directory renamed away from its .git marker", async () => {
    registry.destroy();
    const workingDirectory = temp.mkdirSync("renamed-marker-worktree");
    const markerPath = path.join(workingDirectory, ".git");
    const renamedMarkerPath = path.join(workingDirectory, ".git-old");
    const original = new FakeRepository(workingDirectory);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    registry.register(original);
    const added = jasmine.createSpy("added");
    registry.onDidAddRepository(added);

    fs.writeFileSync(path.join(markerPath, "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(markerPath, "objects"));
    fs.mkdirSync(path.join(markerPath, "refs"));
    fs.renameSync(markerPath, renamedMarkerPath);
    const invalidReplacement = new FakeRepository(workingDirectory, renamedMarkerPath);
    repositories.push(invalidReplacement);
    project.repositoryForPathFromProviders = async (filePath) =>
      normalize(filePath) === normalize(renamedMarkerPath) ? invalidReplacement : null;
    await registry.handleProjectFileChanges([
      { action: "renamed", oldPath: markerPath, path: renamedMarkerPath },
    ]);

    expect(original.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
    expect(added).not.toHaveBeenCalled();
  });

  it("does not run repository discovery for an ordinary created directory", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("ordinary-created-directory-root");
    const repository = new FakeRepository(rootPath);
    repositories.push(repository);
    const discover = spyOn(project, "repositoryForPathFromProviders").and.callThrough();
    registry = new RepositoryRegistry({
      project,
      config: config({ "git.watchDiscovery": true, "git.watchDepth": 1 }),
    });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(repository);
    discover.calls.reset();
    const ordinaryDirectory = path.join(rootPath, "ordinary");
    fs.mkdirSync(ordinaryDirectory);

    await registry.handleProjectFileChanges([{ action: "created", path: ordinaryDirectory }]);

    expect(discover).not.toHaveBeenCalled();
  });

  it("removes a nested repository from one condensed parent-directory event", async () => {
    const rootPath = temp.mkdirSync("nested-parent-removal-root");
    const parentPath = path.join(rootPath, "packages");
    const movedParentPath = path.join(rootPath, "packages-moved");
    const workingDirectory = path.join(parentPath, "nested-repository");
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(repository);
    const pin = registry.retain(repository, "nested-parent-removal-spec");

    try {
      fs.renameSync(parentPath, movedParentPath);
      await registry.handleProjectFileChanges([{ action: "deleted", path: parentPath }]);

      expect(repository.isDestroyed()).toBe(true);
      expect(registry.getForPath(workingDirectory)).toBeNull();
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    } finally {
      pin.dispose();
      if (fs.existsSync(movedParentPath)) fs.renameSync(movedParentPath, parentPath);
    }
  });

  it("removes a stale repository when its background refresh reports it unavailable", () => {
    const workingDirectory = temp.mkdirSync("unavailable-repository");
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });

    repository.becomeUnavailable();

    expect(repository.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
  });

  it("removes a repository when its gitfile marker is retargeted in place", async () => {
    const workingDirectory = temp.mkdirSync("retargeted-marker-worktree");
    const metadataRoot = temp.mkdirSync("retargeted-marker-metadata");
    const gitDirectory = path.join(metadataRoot, "original.git");
    const replacementGitDirectory = path.join(metadataRoot, "replacement.git");
    const repository = new FakeRepository(workingDirectory, gitDirectory);
    fs.mkdirSync(replacementGitDirectory);
    const markerPath = path.join(workingDirectory, ".git");
    fs.writeFileSync(markerPath, `gitdir: ${gitDirectory}\n`);
    repository.getType = () => "git";
    repository.getHostDescriptor = () => ({
      gitDirectory,
      workingDirectory,
      worktreeGitMarker: { path: markerPath, kind: "gitfile" },
    });
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    const pin = registry.retain(repository, "retargeted-marker-spec");

    fs.writeFileSync(markerPath, `gitdir: ${replacementGitDirectory}\n`);
    await registry.handleProjectFileChanges([{ action: "modified", path: markerPath }]);

    expect(repository.isDestroyed()).toBe(true);
    expect(registry.getRepositories()).toEqual([]);
    pin.dispose();
  });

  it("keeps a valid markerless core.worktree repository", async () => {
    const workingDirectory = temp.mkdirSync("configured-worktree");
    const metadataRoot = temp.mkdirSync("configured-worktree-metadata");
    const gitDirectory = path.join(metadataRoot, "repository.git");
    const repository = new FakeRepository(workingDirectory, gitDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );
    repository.getType = () => "git";
    repository.getHostDescriptor = () => ({
      gitDirectory: fs.realpathSync.native(gitDirectory),
      workingDirectory: fs.realpathSync.native(workingDirectory),
      worktreeGitMarker: null,
    });
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    repository.scheduledStatusSnapshotRefreshCount = 0;

    await registry.handleProjectFileChanges([
      { action: "deleted", path: path.join(workingDirectory, "removed.txt") },
    ]);

    expect(repository.isDestroyed()).toBe(false);
    expect(registry.getRepositories()).toEqual([repository]);
    expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
  });

  it("validates a repository once for a large batch of deleted paths", async () => {
    const workingDirectory = temp.mkdirSync("deleted-path-batch-repository");
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    repository.scheduledStatusSnapshotRefreshCount = 0;
    const stat = spyOn(fs.promises, "stat").and.callThrough();

    await registry.handleProjectFileChanges(
      Array.from({ length: 2000 }, (_, index) => ({
        action: "deleted",
        path: path.join(workingDirectory, `deleted-${index}.txt`),
      })),
    );

    const repositoryStats = stat.calls
      .allArgs()
      .map(([filePath]) => filePath)
      .filter((filePath) => contains(workingDirectory, filePath));
    expect(repositoryStats).toEqual([workingDirectory, repository.getPath()]);
    expect(repository.isDestroyed()).toBe(false);
    expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
  });

  // A repository refreshes on window focus, on a buffer save, and after its own
  // operations, so anything that changes the working tree from inside the window
  // without going through a buffer — a build, a `git` command in a terminal, a
  // package rewriting a file — used to leave every Git colour in the window as
  // it was until an unrelated event forced a refresh.
  describe("refreshing from watched file changes", () => {
    let repository, workingDirectory;

    beforeEach(() => {
      workingDirectory = temp.mkdirSync("watched-repository");
      repository = new FakeRepository(workingDirectory);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workingDirectory)]);
      repository.scheduledStatusSnapshotRefreshCount = 0;
      repository.scheduledRefsSnapshotRefreshCount = 0;
    });

    it("refreshes the status once for a batch of working-tree changes", async () => {
      project.emitFileChanges([
        { action: "modified", path: path.join(workingDirectory, "one.txt") },
        { action: "modified", path: path.join(workingDirectory, "nested", "two.txt") },
        {
          action: "renamed",
          path: path.join(workingDirectory, "four.txt"),
          oldPath: path.join(workingDirectory, "three.txt"),
        },
      ]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    it("refreshes the status alone when the index moves", async () => {
      project.emitFileChanges([
        { action: "created", path: path.join(repository.getPath(), "index.lock") },
        { action: "modified", path: path.join(repository.getPath(), "index") },
        { action: "deleted", path: path.join(repository.getPath(), "index.lock") },
      ]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    it("refreshes a submodule and its superproject when the submodule index moves", () => {
      const moduleWorkdir = path.join(workingDirectory, "modules", "fixture");
      fs.mkdirSync(moduleWorkdir, { recursive: true });
      const moduleGitDir = path.join(repository.getPath(), "modules", "fixture");
      const submodule = new FakeRepository(moduleWorkdir, moduleGitDir);
      registry.register(submodule);

      const plan = registry.repositoryRefreshPlanForFileChanges([
        {
          action: "renamed",
          path: path.join(moduleGitDir, "index"),
          oldPath: path.join(moduleGitDir, "index.lock"),
        },
      ]);
      expect(plan.pending.get(submodule)).toBe("status");
      expect(plan.pending.get(repository)).toBe("status");
      expect(plan.pending.size).toBe(2);
    });

    it("refreshes the refs too when a ref moves", async () => {
      project.emitFileChanges([
        { action: "modified", path: path.join(repository.getPath(), "HEAD") },
        { action: "modified", path: path.join(repository.getPath(), "refs", "heads", "master") },
      ]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
    });

    for (const name of ["config", "config.worktree"]) {
      it(`refreshes refs and status when ${name} changes`, async () => {
        project.emitFileChanges([
          { action: "updated", path: path.join(repository.getPath(), name) },
        ]);
        await registry.fileChangeValidationTail;
        expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
      });
    }

    it("refreshes both snapshots when a reftable stack is published", async () => {
      project.emitFileChanges([
        { action: "updated", path: path.join(repository.getPath(), "reftable", "tables.list") },
      ]);
      await registry.fileChangeValidationTail;
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
    });

    for (const action of ["created", "updated", "deleted"]) {
      it(`refreshes both snapshots on a coarse reftable directory ${action} event`, async () => {
        const plan = registry.repositoryRefreshPlanForFileChanges([
          { action, path: path.join(repository.getPath(), "reftable") },
        ]);
        expect(plan.pending.get(repository)).toBe("both");
      });
    }

    it("ignores unpublished reftable files, temporary lists and locks", async () => {
      project.emitFileChanges([
        { action: "created", path: path.join(repository.getPath(), "reftable", "0001.ref") },
        { action: "updated", path: path.join(repository.getPath(), "reftable", "tables.list.tmp") },
        {
          action: "deleted",
          path: path.join(repository.getPath(), "reftable", "tables.list.lock"),
        },
      ]);
      await registry.fileChangeValidationTail;
      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    // A fetch writes thousands of loose objects and every Git write pairs with
    // a lock file. Neither changes what a status or a ref reads.
    it("ignores loose objects and lock files", async () => {
      project.emitFileChanges([
        { action: "created", path: path.join(repository.getPath(), "objects", "96", "7631210c04") },
        {
          action: "created",
          path: path.join(repository.getPath(), "objects", "pack", "pack-a.idx"),
        },
        {
          action: "created",
          path: path.join(repository.getPath(), "refs", "heads", "master.lock"),
        },
      ]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    it("ignores changes outside every repository", async () => {
      const outsidePath = temp.mkdirSync("outside-every-repository");
      project.emitFileChanges([{ action: "modified", path: path.join(outsidePath, "one.txt") }]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    // A linked worktree's Git directory lives under its main repository's, so
    // routing by working tree hands every one of its HEAD moves to the main
    // repository and never tells the worktree's own entry at all.
    describe("with a linked worktree", () => {
      let worktree, worktreePath, worktreeGitDirectory;

      beforeEach(() => {
        worktreePath = temp.mkdirSync("watched-worktree");
        worktreeGitDirectory = path.join(repository.getPath(), "worktrees", "feature");
        worktree = new FakeRepository(worktreePath, worktreeGitDirectory);
        repositories.push(worktree);
        registry.setProjectRoots([directoryFor(workingDirectory), directoryFor(worktreePath)]);
        for (const each of [repository, worktree]) {
          each.scheduledStatusSnapshotRefreshCount = 0;
          each.scheduledRefsSnapshotRefreshCount = 0;
        }
      });

      it("routes a worktree HEAD move to the worktree, and its list to the main repository", async () => {
        project.emitFileChanges([
          { action: "modified", path: path.join(worktreeGitDirectory, "HEAD") },
        ]);
        await registry.fileChangeValidationTail;

        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(1);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(1);
        // The main repository's own working tree and index cannot have moved;
        // only the worktree list it reports carries that worktree's HEAD.
        expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
      });

      it("keeps private config.worktree changes distinct from shared metadata", async () => {
        worktree.getCommonDirectory = () => repository.getPath();
        project.emitFileChanges([
          { action: "updated", path: path.join(worktreeGitDirectory, "config.worktree") },
        ]);
        await registry.fileChangeValidationTail;
        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(1);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(1);
        expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
      });

      for (const indexName of ["index", "sharedindex." + "a".repeat(40)]) {
        it("keeps main and linked index writes private for " + indexName, () => {
          worktree.getCommonDirectory = () => repository.getPath();
          for (const [gitDirectory, owner, other] of [
            [repository.getPath(), repository, worktree],
            [worktreeGitDirectory, worktree, repository],
          ]) {
            const plan = registry.repositoryRefreshPlanForFileChanges([
              {
                action: "renamed",
                path: path.join(gitDirectory, indexName),
                oldPath: path.join(gitDirectory, indexName + ".lock"),
              },
            ]);
            expect(plan.pending.get(owner)).toBe("status");
            expect(plan.pending.has(other)).toBe(false);
            expect(plan.deletedRepositories.has(other)).toBe(false);
          }
        });
      }

      it("routes a translated private worktree index alias to its owner", () => {
        const commonAlias = path.join(workingDirectory, "common-index-alias");
        const mainEntry = registry.entryByRepository.get(repository);
        registry.claimGitDirectory(mainEntry, normalize(commonAlias));
        mainEntry.gitDirectoryAliases.push(normalize(commonAlias));
        worktree.getCommonDirectory = () => repository.getPath();

        const plan = registry.repositoryRefreshPlanForFileChanges([
          {
            action: "updated",
            path: path.join(commonAlias, "worktrees", "feature", "index"),
          },
        ]);
        expect(plan.pending.get(worktree)).toBe("status");
        expect(plan.pending.has(repository)).toBe(false);
      });

      it("still refreshes all worktrees for shared files in the same batch as a private index", () => {
        worktree.getCommonDirectory = () => repository.getPath();
        const plan = registry.repositoryRefreshPlanForFileChanges([
          { action: "updated", path: path.join(repository.getPath(), "index") },
          { action: "updated", path: path.join(repository.getPath(), "config") },
        ]);
        expect(plan.pending.get(repository)).toBe("both");
        expect(plan.pending.get(worktree)).toBe("both");
      });

      it("routes private and common metadata through a discovered main-root alias without claiming shared ownership", () => {
        const commonAlias = path.join(workingDirectory, "common-alias");
        const mainEntry = registry.entryByRepository.get(repository);
        registry.claimGitDirectory(mainEntry, normalize(commonAlias));
        mainEntry.gitDirectoryAliases.push(normalize(commonAlias));
        worktree.getCommonDirectory = () => repository.getPath();
        const privateAlias = path.join(commonAlias, "worktrees", "feature");
        const plan = registry.repositoryRefreshPlanForFileChanges([
          { action: "updated", path: path.join(privateAlias, "HEAD") },
        ]);
        expect(plan.pending.get(worktree)).toBe("both");
        expect(plan.pending.get(repository)).toBe("refs");
        expect(
          registry.watcherCovers(registry.entryByRepository.get(worktree), [
            normalize(workingDirectory),
            normalize(worktreePath),
          ]),
        ).toBe(true);
        expect(registry.gitDirectoryOwners.get(normalize(privateAlias))).toBeUndefined();
      });

      it("refreshes the main repository's refs when a worktree is created", async () => {
        project.emitFileChanges([
          {
            action: "created",
            path: path.join(repository.getPath(), "worktrees", "unopened"),
          },
        ]);
        await registry.fileChangeValidationTail;

        expect(repository.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(0);
      });

      it("still routes each working tree to its own repository", async () => {
        project.emitFileChanges([
          { action: "modified", path: path.join(worktreePath, "one.txt") },
          { action: "modified", path: path.join(workingDirectory, "two.txt") },
        ]);
        await registry.fileChangeValidationTail;

        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(1);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
      });

      for (const relative of [
        path.join("refs", "heads", "feature"),
        "config",
        path.join("reftable", "tables.list"),
      ]) {
        it(`refreshes both repositories for a common metadata change at ${relative}`, async () => {
          worktree.getCommonDirectory = () => repository.getPath();
          project.emitFileChanges([
            { action: "updated", path: path.join(repository.getPath(), relative) },
          ]);
          await registry.fileChangeValidationTail;
          for (const each of [repository, worktree]) {
            expect(each.scheduledStatusSnapshotRefreshCount).toBe(1);
            expect(each.scheduledRefsSnapshotRefreshCount).toBe(1);
          }
          expect(registry.gitDirectoryOwners.get(normalize(repository.getPath()))?.repository).toBe(
            repository,
          );
          expect(registry.gitDirectoryOwners.get(normalize(worktreeGitDirectory))?.repository).toBe(
            worktree,
          );
        });
      }

      // The lock file every Git write pairs with is still noise, wherever it is.
      it("ignores lock files inside a worktree Git directory", async () => {
        project.emitFileChanges([
          { action: "created", path: path.join(worktreeGitDirectory, "HEAD.lock") },
        ]);
        await registry.fileChangeValidationTail;

        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(0);
      });

      it("removes a linked worktree when its .git marker disappears", async () => {
        const markerPath = path.join(worktreePath, ".git");
        fs.writeFileSync(markerPath, `gitdir: ${worktreeGitDirectory}\n`);
        worktree.getType = () => "git";
        worktree.getHostDescriptor = () => ({
          gitDirectory: worktreeGitDirectory,
          workingDirectory: worktreePath,
          worktreeGitMarker: { path: markerPath, kind: "gitfile" },
        });
        const pin = registry.retain(worktree, "missing-worktree-marker-spec");

        fs.rmSync(markerPath);
        await registry.handleProjectFileChanges([{ action: "deleted", path: markerPath }]);

        expect(worktree.isDestroyed()).toBe(true);
        expect(registry.getForPath(worktreePath)).toBeNull();
        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(0);
        pin.dispose();
      });

      it("removes a linked worktree when its separate Git directory disappears", async () => {
        const markerPath = path.join(worktreePath, ".git");
        fs.writeFileSync(markerPath, `gitdir: ${worktreeGitDirectory}\n`);
        worktree.getType = () => "git";
        worktree.getHostDescriptor = () => ({
          gitDirectory: worktreeGitDirectory,
          workingDirectory: worktreePath,
          worktreeGitMarker: { path: markerPath, kind: "gitfile" },
        });
        const pin = registry.retain(worktree, "missing-worktree-gitdir-spec");

        fs.rmSync(worktreeGitDirectory, { recursive: true });
        await registry.handleProjectFileChanges([
          { action: "deleted", path: worktreeGitDirectory },
        ]);

        expect(worktree.isDestroyed()).toBe(true);
        expect(registry.getForPath(worktreePath)).toBeNull();
        expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(0);
        expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(0);
        expect(repository.scheduledRefsSnapshotRefreshCount).toBe(1);
        pin.dispose();
      });
    });

    // Discovery is opt-in and expensive; keeping a window's colours honest is
    // neither, so it must not ride on the same switch.
    it("does not depend on git.watchDiscovery", async () => {
      expect(registry.config.get("git.watchDiscovery")).toBeFalsy();

      project.emitFileChanges([
        { action: "modified", path: path.join(workingDirectory, "one.txt") },
      ]);
      await registry.fileChangeValidationTail;

      expect(repository.scheduledStatusSnapshotRefreshCount).toBe(1);
    });
  });

  // The project watcher reports changes whether or not the window is focused,
  // so focus refreshes only what the watcher cannot have kept fresh — plus the
  // active repository, whose staleness is the one on screen. Without this
  // targeting, every focus event ran a `git status` on every registered
  // repository: one hundred processes per alt-tab in a many-repository
  // workspace.
  describe("refreshing on window focus", () => {
    const resetCounts = (...repos) => {
      for (const repo of repos) {
        repo.scheduledStatusSnapshotRefreshCount = 0;
        repo.scheduledRefsSnapshotRefreshCount = 0;
      }
    };

    it("refreshes the active repository and leaves watcher-covered ones alone", () => {
      const rootPath = temp.mkdirSync("focus-root");
      const active = new FakeRepository(path.join(rootPath, "active"));
      const idle = new FakeRepository(path.join(rootPath, "idle"));
      repositories.push(active, idle);
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      registry.register(active);
      registry.register(idle);
      registry.setActiveRepository(active);
      resetCounts(active, idle);

      registry.handleWindowFocus();

      expect(active.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(active.scheduledRefsSnapshotRefreshCount).toBe(1);
      expect(idle.scheduledStatusSnapshotRefreshCount).toBe(0);
      expect(idle.scheduledRefsSnapshotRefreshCount).toBe(0);
    });

    it("refreshes a repository outside every project root even when not active", () => {
      const rootPath = temp.mkdirSync("focus-root");
      const covered = new FakeRepository(path.join(rootPath, "covered"));
      const outside = new FakeRepository(temp.mkdirSync("focus-outside"));
      repositories.push(covered, outside);
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      registry.register(covered);
      registry.register(outside);
      registry.setActiveRepository(covered);
      resetCounts(covered, outside);

      registry.handleWindowFocus();

      expect(outside.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(outside.scheduledRefsSnapshotRefreshCount).toBe(1);
    });

    // A linked worktree inside the roots can still commit through a Git
    // directory outside them, which the watcher never sees.
    it("refreshes a worktree whose Git directory lies outside every root", () => {
      const rootPath = temp.mkdirSync("focus-root");
      const covered = new FakeRepository(path.join(rootPath, "covered"));
      const mainPath = temp.mkdirSync("focus-worktree-main");
      const worktree = new FakeRepository(
        path.join(rootPath, "feature"),
        path.join(mainPath, ".git", "worktrees", "feature"),
      );
      repositories.push(covered, worktree);
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      registry.register(covered);
      registry.register(worktree);
      registry.setActiveRepository(covered);
      resetCounts(covered, worktree);

      registry.handleWindowFocus();

      expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(1);
    });

    it("uses focus fallback if common metadata lies outside covered private and working roots", () => {
      const rootPath = temp.mkdirSync("focus-common-outside");
      const active = new FakeRepository(path.join(rootPath, "active"));
      const worktree = new FakeRepository(path.join(rootPath, "linked"));
      worktree.getCommonDirectory = () => path.join(temp.dir, "outside-common-metadata");
      repositories.push(active, worktree);
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      registry.register(active);
      registry.register(worktree);
      registry.setActiveRepository(active);
      resetCounts(active, worktree);
      registry.handleWindowFocus();
      expect(worktree.scheduledStatusSnapshotRefreshCount).toBe(1);
      expect(worktree.scheduledRefsSnapshotRefreshCount).toBe(1);
    });
  });

  // Resetting the window runs PackageManager#reset, which clears every consumer
  // off the service hub. A registry that subscribed only in its constructor
  // keeps that subscription in name alone afterwards, and no provider ever
  // reaches it again — silently, which is why this is pinned.
  describe("consumeServices", () => {
    const fakeProvider = () => ({ initializeRepository: async () => null });

    it("receives providers registered on the hub", () => {
      const serviceHub = new ServiceHub();
      const registry = new RepositoryRegistry({ packageManager: { serviceHub } });
      const provider = fakeProvider();

      serviceHub.provide("repositories.operations-provider", "1.0.0", provider);
      expect(registry.findWorkspaceOperationProvider("initialize")).toBe(provider);

      registry.destroy();
    });

    it("reconnects after the hub has been cleared", () => {
      const serviceHub = new ServiceHub();
      const registry = new RepositoryRegistry({ packageManager: { serviceHub } });
      const provider = fakeProvider();

      serviceHub.clear();
      registry.consumeServices({ serviceHub });
      serviceHub.provide("repositories.operations-provider", "1.0.0", provider);

      expect(registry.findWorkspaceOperationProvider("initialize")).toBe(provider);

      registry.destroy();
    });
  });
});
