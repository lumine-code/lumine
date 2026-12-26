const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const fs = require("fs");
const path = require("path");

const { Disposable, Emitter } = require("@lumine-code/event-kit");
const temp = require("@lumine-code/fs-temp").track();

const RepositoryRegistry = require("../../src/repository-registry");
const RepositoryDiscovery = require("../../src/repository-discovery");
const ServiceHub = require("../../src/service-hub");
const GitRepository = require("../../src/git-repository");
const GitRepositoryProvider = require("../../src/git-repository-provider");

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
  const promise = new Promise((complete, failRequest) => {
    resolve = complete;
    reject = failRequest;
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

  afterEach(() => {
    return registry.destroy();
  });

  it("forwards passive repository state and detaches it when an entry is removed", async (t) => {
    const repository = new FakeRepository(temp.mkdirSync("passive-repository-state"));
    const status = t.mock.method(repository, "scheduleStatusSnapshotRefresh");
    const refs = t.mock.method(repository, "scheduleRefsSnapshotRefresh");
    const changed = t.mock.fn();
    const subscription = registry.onDidChangeRepositoryState(changed);
    const entry = registry.register(repository);
    await Promise.resolve();
    assert.equal(status.mock.callCount(), 0);
    assert.equal(refs.mock.callCount(), 0);
    assert.equal(changed.mock.callCount(), 0);
    repository.emitter.emit("did-change-cached-state", { kind: "status" });
    repository.emitter.emit("did-change-cached-state", { kind: "refs" });
    assert.equal(changed.mock.callCount(), 2);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0], { repository });
    assert.equal(Object.isFrozen(changed.mock.calls.at(-1).arguments[0]), true);
    registry.removeEntry(entry, { destroy: false });
    repository.emitter.emit("did-change-cached-state", { kind: "status" });
    assert.equal(changed.mock.callCount(), 2);
    subscription.dispose();
    repository.destroy();
  });

  it("withdraws passive repository listeners when the registry is destroyed", (t) => {
    const repository = new FakeRepository(temp.mkdirSync("passive-registry-destroy"));
    const entry = registry.register(repository);
    const dispose = t.mock.method(entry.cachedStateSubscription, "dispose");
    registry.destroy();
    assert.equal(dispose.mock.callCount(), 1);
  });

  it("notifies operation provider availability without creating implementations or reading snapshots", (t) => {
    const repository = new FakeRepository(temp.mkdirSync("passive-provider-state"));
    registry.register(repository);
    const create = t.mock.fn(constant({ commit() {} }));
    const changed = t.mock.fn();
    registry.onDidChangeRepositoryState(changed);
    const provider = registry.addOperationProvider({ createRepositoryOperations: create });
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0], { repository });
    provider.dispose();
    assert.equal(changed.mock.callCount(), 2);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(repository.refreshStatusSnapshotCount, 0);
    assert.equal(repository.refreshRefsSnapshotCount, 0);
  });

  it("announces provider changes in an empty registry without invalidating routing or discovering paths", (t) => {
    const lookup = t.mock.fn();
    const discovery = new RepositoryDiscovery({
      registry,
      providers: [{ repositoryForPath: lookup }],
    });
    const cachedPath = path.resolve(__filename);
    const cached = Promise.resolve(null);
    discovery.repositoryPromisesByPath.set(cachedPath, cached);
    project.invalidateRepositoryPathCache = (prefixes) =>
      discovery.invalidateRepositoryPathCache(prefixes);
    const update = t.mock.fn();
    registry.bufferOwners.set(bufferFor(cachedPath), { update, subscriptions: new Disposable() });
    const activeItem = t.mock.fn();
    registry.workspace = { getCenter: () => ({ getActivePaneItem: activeItem }) };
    const changed = t.mock.fn();
    registry.onDidChange(changed);
    assert.equal(registry.canPerformWorkspaceOperation("initialize"), false);

    const provider = registry.addOperationProvider({ initializeRepository() {} });
    assert.equal(registry.canPerformWorkspaceOperation("initialize"), true);
    assert.equal(changed.mock.callCount(), 1);
    provider.dispose();
    assert.equal(registry.canPerformWorkspaceOperation("initialize"), false);
    assert.equal(changed.mock.callCount(), 2);
    for (const call of changed.mock.calls) {
      assert.deepEqual(call.arguments[0].updated, []);
      assert.deepEqual(call.arguments[0].routingChangedPrefixes, []);
    }
    assert.equal(discovery.repositoryPromisesByPath.get(cachedPath), cached);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(activeItem.mock.callCount(), 0);
  });

  it("treats the filesystem root as containing its descendants", () => {
    const rootPath = path.parse(process.cwd()).root;
    assert.equal(
      RepositoryRegistry.pathContains(rootPath, path.join(rootPath, "nested", "file.txt")),
      true,
    );
  });

  it("finds a repository containing a project root", () => {
    const workdir = temp.mkdirSync("containing-repository");
    const rootPath = path.join(workdir, "packages", "editor");
    repositories.push(new FakeRepository(workdir));

    registry.setProjectRoots([directoryFor(rootPath)]);

    assert.deepEqual(registry.getRepositories(), repositories);
    assert.equal(registry.getForPath(path.join(rootPath, "src", "main.js")), repositories[0]);
  });

  it("registers and routes a bare repository by its Git directory", () => {
    const gitDirectory = temp.mkdirSync("bare-repository");
    const repository = new FakeRepository(null, gitDirectory);

    const entry = registry.register(repository);

    assert.equal(entry.workingDirectory, gitDirectory);
    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(
      registry.getForPath(path.join(gitDirectory, "objects", "ab", "object")),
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

    assert.equal(registry.getForPath(path.join(outerPath, "README.md")), outer);
    assert.equal(registry.getForPath(path.join(nestedPath, "src", "main.js")), nested);
  });

  it("prefers a deeper registered repository over a stale provider cache result", async () => {
    const outerPath = temp.mkdirSync("cached-outer-repository");
    const nestedPath = path.join(outerPath, "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    registry.register(outer);
    registry.register(nested);
    project.repositoryForPathFromProviders = async () => outer;

    assert.equal(
      await registry.resolveForPath(path.join(nestedPath, "src", "main.js"), {
        refresh: false,
      }),
      nested,
    );
  });

  it("routes cached paths without filesystem calls", (t) => {
    const workdir = temp.mkdirSync("cached-routing-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    t.mock.method(fs.realpathSync, "native");

    for (let index = 0; index < 1000; index++) {
      registry.getForPath(path.join(workdir, "src", `file-${index}.js`));
    }

    assert.equal(fs.realpathSync.native.mock.callCount(), 0);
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
    assert.deepEqual(changes[0].routingChangedPrefixes, [
      ...entry.routingDirectories,
      ...entry.gitDirectoryAliases,
    ]);
    const normalizedAlias = path.resolve(repository.openedWorkingDirectoryPath);
    assert.ok(
      entry.routingDirectories.includes(
        process.platform === "win32" ? normalizedAlias.toLowerCase() : normalizedAlias,
      ),
    );

    repository.destroy();
    assert.deepEqual(changes.at(-1).routingChangedPrefixes, [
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

    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.isDestroyed(), false);
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].added, []);
    assert.deepEqual(changes[0].removed, []);
  });

  it("adds a newly discovered alias to an existing routing entry", () => {
    const workdir = temp.mkdirSync("late-routing-alias-repository");
    const aliasPath = path.join(path.dirname(workdir), "late-routing-alias");
    const repository = new FakeRepository(workdir);
    registry.register(repository);
    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), null);

    repository.addWorkingDirectoryAlias(aliasPath);
    registry.register(repository);

    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), repository);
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

    assert.deepEqual(registry.changeContextsFor(changedPath, path.dirname(changedPath)), [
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
    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), first);

    second.addWorkingDirectoryAlias(aliasPath);
    registry.register(second);

    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), second);
    assert.ok(!first.getWorkingDirectoryAliases().includes(aliasPath));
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
    assert.equal(repository.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), [repository]);

    project.directories = [directoryFor(aliasPath)];
    await registry.rescan();
    assert.equal(repository.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.ok(!changes.flatMap(({ added }) => added).includes(repository));
    assert.ok(!changes.flatMap(({ removed }) => removed).includes(repository));
  });

  it("releases a pending root reconciliation lease when the project detaches", () => {
    const workdir = temp.mkdirSync("detached-root-reconciliation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    registry.setProjectRoots([directoryFor(temp.mkdirSync("replacement-root"))]);
    assert.equal(registry.entryByRepository.get(repository).pendingRootReconciliation, true);
    registry.detachProject(project);

    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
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

    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.isDestroyed(), false);

    registry.setProjectRoots([]);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(repository.isDestroyed(), true);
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
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].removed, [repository]);
    for (const prefix of entry.routingDirectories) {
      assert.ok(changes[0].routingChangedPrefixes.includes(prefix));
    }
  });

  it("keeps a pinned repository after its root is removed", () => {
    const workdir = temp.mkdirSync("pinned-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    const pin = registry.retain(repository);
    registry.setProjectRoots([]);

    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.isDestroyed(), false);

    pin.dispose();
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(repository.isDestroyed(), true);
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
    assert.equal(repository.isDestroyed(), false);

    completeOperation("done");
    assert.equal(await operation, "done");
    assert.equal(repository.isDestroyed(), true);
  });

  it("preserves a generic operation failure alongside an error pruning its last repository lease", async (t) => {
    const workdir = temp.mkdirSync("failed-generic-operation-prune");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const operationFailure = Object.freeze(new Error("Generic operation failed"));
    const pruneFailure = new Error("Repository destruction failed");
    const destroy = repository.destroy.bind(repository);
    t.mock.method(repository, "destroy", () => {
      destroy();
      throw pruneFailure;
    });

    const failure = await registry
      .runOperation(repository, async () => {
        registry.setProjectRoots([]);
        throw operationFailure;
      })
      .catch((error) => error);

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [operationFailure, pruneFailure]);
    assert.equal(failure.errors[0], operationFailure);
    assert.equal(failure.cause, operationFailure);
    assert.equal(repository.destroy.mock.callCount(), 1);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(repository.getOperations(), null);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("assigns a stable write facade when a repository is registered", () => {
    const workdir = temp.mkdirSync("repository-operations-facade");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);

    assert.equal(repository.getOperations(), registry.getOperations(repository));
    assert.equal(repository.getOperations().isAvailable(), false);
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

    assert.equal(consumeService, "repositories.operations-provider");
    assert.equal(consumeVersion, "^1.0.0");
    assert.equal(await repository.getOperations().commit("Subject"), "service-commit");
  });

  it("fully releases a workspace-only provider when it is disposed", () => {
    const workdir = temp.mkdirSync("workspace-only-provider");
    const repository = new FakeRepository(workdir);
    const provider = { initializeRepository() {} };
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const providerDisposable = registry.addOperationProvider(provider);

    assert.equal(repository.getOperations().isAvailable("commit"), false);
    const entry = registry.entryByRepository.get(repository);
    assert.equal(entry.operationImplementations.has(provider), false);

    providerDisposable.dispose();
    assert.equal(entry.operationImplementations.has(provider), false);
  });

  describe("operation provider registration failures", () => {
    let repository, operations, fallbackCommit, fallbackDestroy;

    beforeEach((t) => {
      repository = new FakeRepository(temp.mkdirSync("failed-provider-registration"));
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(repository.getWorkingDirectory())]);
      operations = repository.getOperations();
      fallbackCommit = t.mock.fn(async () => "fallback");
      fallbackDestroy = t.mock.fn();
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

    it("rolls a throwing registration observer back, disposes its implementation once, and restores fallback", async (t) => {
      assert.equal(await operations.commit("before"), "fallback");
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const destroy = t.mock.fn();
      const commit = t.mock.fn(async () => "must not run");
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

      assert.equal(failure, original);
      assert.equal(registration, undefined);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(fallbackDestroy.mock.callCount(), 0);
      assert.equal(await operations.commit("after"), "fallback");
      assert.equal(destroy.mock.callCount(), 1);
    });

    it("attempts every failed registration cleanup and preserves the observer before both destructor errors", async (t) => {
      const second = new FakeRepository(temp.mkdirSync("failed-provider-registration-second"));
      repositories.push(second);
      registry.setProjectRoots([
        directoryFor(repository.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstDestroy = t.mock.fn(() => {
        throw firstFailure;
      });
      const secondDestroy = t.mock.fn(() => {
        throw secondFailure;
      });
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

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [original, firstFailure, secondFailure]);
      assert.equal(failure.errors[0], original);
      assert.equal(failure.cause, original);
      assert.equal(firstDestroy.mock.callCount(), 1);
      assert.equal(secondDestroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after"), "fallback");
      assert.equal(await second.getOperations().commit("after"), "fallback");
      assert.equal(fallbackDestroy.mock.callCount(), 0);
    });

    it("uses fallback for a public write queued reentrantly by the observer that rejects a provider", async (t) => {
      const original = new Error("Provider registration observer failed");
      const destroy = t.mock.fn();
      const commit = t.mock.fn(async () => "must not run");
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

      assert.equal(failure, original);
      assert.equal(await writing, "fallback");
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(destroy.mock.callCount(), 1);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("defers registration rollback disposal until a real internal execution and status refresh finish", async (t) => {
      const original = new Error("Provider registration observer failed");
      let finishWrite, startRefresh, finishRefresh;
      const writing = new Promise((resolve) => (finishWrite = resolve));
      const refreshStarted = new Promise((resolve) => (startRefresh = resolve));
      t.mock.method(repository, "refreshStatusSnapshot", () => {
        startRefresh();
        return new Promise((resolve) => (finishRefresh = resolve));
      });
      const commit = t.mock.fn(() => writing);
      const destroy = t.mock.fn();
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

      assert.equal(failure, original);
      assert.equal(commit.mock.callCount(), 1);
      assert.equal(destroy.mock.callCount(), 0);
      finishWrite("completed write");
      await refreshStarted;
      assert.equal(destroy.mock.callCount(), 0);
      finishRefresh();
      assert.equal(await execution, "completed write");
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(operations.isAvailable("commit"), true);
    });

    it("preserves the registration observer error after that observer destroys the registry", (t) => {
      const original = Object.freeze(new Error("Observer failed after registry destruction"));
      const destroy = t.mock.fn();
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

      assert.equal(failure, original);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(fallbackDestroy.mock.callCount(), 1);
      assert.equal(repository.isDestroyed(), true);
      assert.equal(repository.getOperations(), null);
      assert.deepEqual(registry.getRepositories(), []);
      registry.destroy();
      assert.equal(destroy.mock.callCount(), 1);
    });

    it("preserves an earlier same-object registration and cached implementation after a failed duplicate", async (t) => {
      const commit = t.mock.fn(async () => "shared");
      const destroy = t.mock.fn();
      const create = t.mock.fn(constant({ commit, destroy }));
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      assert.equal(await operations.commit("before"), "shared");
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

      assert.equal(failure, original);
      assert.equal(destroy.mock.callCount(), 0);
      assert.equal(await operations.commit("after"), "shared");
      assert.equal(create.mock.callCount(), 1);
      earlier.dispose();
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after last registration"), "fallback");
    });

    it("keeps a reentrant newer same-object registration at its own priority after an older rollback", async (t) => {
      const sharedCommit = t.mock.fn(async () => "shared");
      const destroy = t.mock.fn();
      const create = t.mock.fn(constant({ commit: sharedCommit, destroy }));
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      assert.equal(await operations.commit("before"), "shared");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "other" }),
      });
      assert.equal(await operations.commit("before duplicate"), "other");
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

      assert.equal(failure, original);
      assert.equal(await operations.commit("after rollback"), "shared");
      earlier.dispose();
      assert.equal(await operations.commit("newer still registered"), "shared");
      assert.equal(create.mock.callCount(), 1);
      assert.equal(destroy.mock.callCount(), 0);
      newer.dispose();
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after shared registrations"), "other");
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

    assert.equal(operations.isAvailable("commit"), true);
    assert.ok(operations.getCapabilities().includes("commit"));
    assert.equal(await operations.commit("Subject", { amend: true }), "created-commit");
    assert.deepEqual(providerContext, {
      repository,
      workingDirectory: workdir,
      gitDirectory: repository.getPath(),
    });
    assert.deepEqual(commits, [{ message: "Subject", options: { amend: true } }]);
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    assert.equal(repository.refreshRefsSnapshotCount, 1);
  });

  it("queries declared operation capabilities without creating or caching an implementation", async (t) => {
    const workdir = temp.mkdirSync("passive-operation-capabilities");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const create = t.mock.fn(constant({ commit: async () => "created" }));
    const provider = {
      getRepositoryOperationCapabilities: () => ["commit"],
      createRepositoryOperations: create,
    };
    registry.addOperationProvider(provider);
    const operations = repository.getOperations();
    assert.equal(operations.isAvailable("commit"), true);
    assert.equal(operations.isAvailable("push"), false);
    assert.deepEqual(operations.getCapabilities(), ["commit"]);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(registry.entryByRepository.get(repository).operationImplementations.size, 0);

    assert.equal(await operations.commit("Subject"), "created");
    assert.equal(create.mock.callCount(), 1);
  });

  it("removes a stale entry when a manual mutation reports its descriptor unavailable", async (t) => {
    const workdir = temp.mkdirSync("unavailable-operation-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "worktree-marker-missing";
    const removed = t.mock.fn();
    const unavailable = t.mock.fn((unavailableError) => {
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

    await assert.rejects(
      repository.getOperations().commit("Subject"),
      (thrown) => thrown === error,
    );

    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[repository]],
    );
    assert.deepEqual(
      unavailable.mock.calls.map((call) => call.arguments),
      [[error]],
    );
    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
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
    assert.deepEqual(counts(), [0, 0]);

    hint = "status";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [1, 0]);

    hint = "refs";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [1, 1]);

    hint = "both";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [2, 2]);

    // Unknown hint values refresh both snapshots — the safe default.
    hint = "everything";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [3, 3]);

    assert.equal(hintCalls[0][0], "commit");
    assert.equal(hintCalls[0][1][0], "Subject");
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

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    assert.equal(repository.refreshRefsSnapshotCount, 1);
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
    assert.equal(resolved, false);
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    refsFinished.resolve();
    assert.equal(await operation, "created-commit");
  });

  it("does not merge refs into a pending post-operation status refresh", async (t) => {
    const workdir = temp.mkdirSync("pending-status-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let releaseStatus;
    repository.refreshStatusSnapshot = () =>
      new Promise((resolve) => {
        releaseStatus = resolve;
      });
    repository.refreshRefsSnapshot = t.mock.fn(async () => undefined);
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
    assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 0);

    releaseStatus();
    assert.equal(await operation, "created-commit");
    assert.notEqual(repository.refreshRefsSnapshot.mock.callCount(), 0);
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
    assert.equal(await operation, "created-commit");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1].detail, "refs refresh failed");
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

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(reports, [refreshError]);
    assert.deepEqual(warnings, []);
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

    assert.equal(await repository.getOperations().commit("Subject"), "override");
    override.dispose();
    assert.equal(await repository.getOperations().commit("Subject"), "fallback");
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

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
  });

  for (const reporter of ["repository", "notification"]) {
    it(`preserves a successful write when both the read cache and its ${reporter} reporter fail`, async (t) => {
      const workdir = temp.mkdirSync("throwing-cache-refresh-reporter");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const cacheFailure = new Error("Status cache refresh failed");
      const reporterFailure = new Error("Refresh failure reporter failed");
      t.mock.method(repository, "refreshStatusSnapshot", async () => {
        throw cacheFailure;
      });
      const report = t.mock.fn(() => {
        throw reporterFailure;
      });
      if (reporter === "repository") repository.reportBackgroundSnapshotError = report;
      else registry.notificationManager = { addWarning: report };
      const logError = t.mock.method(console, "error", () => {});
      const commit = t.mock.fn(async () => "created-commit");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit,
          getOperationRefreshHint: () => "status",
        }),
      });
      const operations = repository.getOperations();
      const finished = [];
      operations.onDidFinishOperation((event) => finished.push(event));

      assert.equal(await operations.commit("Subject"), "created-commit");

      assert.equal(commit.mock.callCount(), 1);
      assert.equal(report.mock.callCount(), 1);
      assert.equal(logError.mock.callCount(), 1);
      const [message, reportedCacheFailure, reportedReporterFailure] =
        logError.mock.calls.at(-1).arguments;
      assert.equal(typeof message, "string");
      assert.equal(reportedCacheFailure, cacheFailure);
      assert.equal(reportedReporterFailure, reporterFailure);
      assert.equal(finished.length, 1);
      assert.equal(finished[0].status, "succeeded");
      assert.equal(finished[0].error, null);
      assert.deepEqual(operations.getPendingOperations(), []);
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

    assert.equal(error.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    assert.equal(error.operation, "push");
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
    assert.ok(operations.getCapabilities().includes("customWrite"));
    assert.equal(await operations.execute("customWrite"), "custom-result");
    assert.equal(operations.isAvailable("internalHelper"), false);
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
    assert.equal(repository.isDestroyed(), false);
    assert.equal(destroyCount, 0);

    finishCommit("done");
    assert.equal(await commit, "done");
    assert.equal(destroyCount, 1);
    assert.equal(repository.isDestroyed(), true);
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

    assert.deepEqual(calls, ["first"]);
    assert.deepEqual(
      operations.getPendingOperations().map((operation) => operation.status),
      ["running", "queued"],
    );

    finishFirst("first");
    assert.equal(await first, "first");
    assert.equal(await second, "second");
    assert.deepEqual(calls, ["first", "second"]);
    assert.deepEqual(events, [
      "queued:1",
      "queued:2",
      "started:1",
      "succeeded:1",
      "started:2",
      "succeeded:2",
    ]);
    assert.deepEqual(operations.getPendingOperations(), []);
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

    assert.equal(await first, "commit failed");
    assert.equal(await second, "second-commit");
  });

  for (const stage of ["Queue", "Start", "Finish"]) {
    it(`cleans up a throwing ${stage.toLowerCase()} observer and permits the next repository write`, async (t) => {
      const workdir = temp.mkdirSync("throwing-operation-observer");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const commit = t.mock.fn(async (message) => message);
      const destroy = t.mock.fn();
      const create = t.mock.fn(constant({ commit, destroy }));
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

      assert.equal(
        await operations.commit("fault").catch((error) => error),
        stage === "Finish" ? "fault" : failure,
      );

      assert.deepEqual(operations.getPendingOperations(), []);
      assert.equal(completions.length, 1);
      assert.deepEqual(completions[0].pending, []);
      assert.equal(completions[0].destroyed, false);
      assert.equal(completions[0].operation.status, stage === "Finish" ? "succeeded" : "failed");
      assert.equal(completions[0].operation.error, stage === "Finish" ? null : failure);
      if (stage !== "Finish") {
        assert.equal(create.mock.callCount(), 0);
        assert.equal(commit.mock.callCount(), 0);
      }
      assert.equal(await operations.commit("recovery"), "recovery");
      assert.deepEqual(operations.getPendingOperations(), []);
      registry.setProjectRoots([]);
      assert.equal(repository.isDestroyed(), true);
      assert.equal(destroy.mock.callCount(), 1);
    });
  }

  it("selects the current provider when a queued write starts after its predecessor's provider was removed", async (t) => {
    const workdir = temp.mkdirSync("provider-changed-before-queued-write");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let finishFirst, startFirst;
    const started = new Promise((resolve) => (startFirst = resolve));
    const destroy = t.mock.fn();
    const oldCommit = t.mock.fn(() => {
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
    const currentCommit = t.mock.fn(async () => "current-provider");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: currentCommit }),
    });
    assert.equal(destroy.mock.callCount(), 0);
    finishFirst("old-provider");

    assert.equal(await first, "old-provider");
    assert.equal(await second, "current-provider");
    assert.deepEqual(
      oldCommit.mock.calls.map((call) => call.arguments),
      [["first", undefined]],
    );
    assert.deepEqual(
      currentCommit.mock.calls.map((call) => call.arguments),
      [["second", undefined]],
    );
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
  });

  it("preserves a write failure alongside a failing deferred provider destructor", async (t) => {
    const workdir = temp.mkdirSync("failed-deferred-provider-cleanup");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const writeFailure = Object.freeze(new Error("Provider write failed"));
    const cleanupFailure = new Error("Provider cleanup failed");
    let startWrite, rejectWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = t.mock.fn(() => {
      throw cleanupFailure;
    });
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
    assert.equal(destroy.mock.callCount(), 0);
    rejectWrite(writeFailure);

    const failure = await failed;

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [writeFailure, cleanupFailure]);
    assert.equal(failure.errors[0], writeFailure);
    assert.equal(failure.cause, writeFailure);
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(destroy.mock.callCount(), 1);
  });

  it("defers active provider disposal when the entire registry is destroyed", async (t) => {
    const workdir = temp.mkdirSync("destroyed-registry-active-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let startWrite, finishWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = t.mock.fn();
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
    assert.equal(destroy.mock.callCount(), 0);
    finishWrite("completed write");

    assert.equal(await operation, "completed write");
    assert.equal(destroy.mock.callCount(), 1);
    registry.destroy();
    assert.equal(destroy.mock.callCount(), 1);
  });

  it("disposes and never executes an implementation whose factory unregisters its own provider", async (t) => {
    const workdir = temp.mkdirSync("self-unregistered-operation-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const commit = t.mock.fn(async () => "must not run");
    const destroy = t.mock.fn();
    let provider;
    provider = registry.addOperationProvider({
      createRepositoryOperations() {
        provider.dispose();
        return { commit, destroy };
      },
    });
    const operations = repository.getOperations();
    const failure = await operations.commit("obsolete").catch((error) => error);

    assert.equal(failure.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(destroy.mock.callCount(), 1);
  });

  for (const multipleFailures of [false, true]) {
    it(`destroys every repository and facade after ${multipleFailures ? "multiple provider destructors throw" : "the first provider destructor throws"}`, (t) => {
      const first = new FakeRepository(temp.mkdirSync("destroy-all-first"));
      const second = new FakeRepository(temp.mkdirSync("destroy-all-second"));
      repositories.push(first, second);
      registry.setProjectRoots([
        directoryFor(first.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstCleanup = t.mock.fn(() => {
        throw firstFailure;
      });
      const secondCleanup = t.mock.fn(() => {
        if (multipleFailures) throw secondFailure;
      });
      registry.addOperationProvider({
        createRepositoryOperations: ({ repository }) => ({
          commit: async () => "unused",
          destroy: repository === first ? firstCleanup : secondCleanup,
        }),
      });
      registry.operationManager.findOperationImplementation(first, "commit");
      assert.ok(first.getOperations().getCapabilities().includes("commit"));
      registry.operationManager.findOperationImplementation(second, "commit");
      assert.ok(second.getOperations().getCapabilities().includes("commit"));
      const firstDestroyed = t.mock.fn();
      const secondDestroyed = t.mock.fn();
      first.onDidDestroy(firstDestroyed);
      second.onDidDestroy(secondDestroyed);
      let failure;
      try {
        registry.destroy();
      } catch (error) {
        failure = error;
      }

      if (multipleFailures) {
        assert.equal(failure instanceof AggregateError, true);
        assert.deepEqual(failure.errors, [firstFailure, secondFailure]);
        assert.equal(failure.cause, firstFailure);
      } else {
        assert.equal(failure, firstFailure);
      }
      assert.equal(firstCleanup.mock.callCount(), 1);
      assert.equal(secondCleanup.mock.callCount(), 1);
      assert.equal(firstDestroyed.mock.callCount(), 1);
      assert.equal(secondDestroyed.mock.callCount(), 1);
      assert.equal(first.isDestroyed(), true);
      assert.equal(second.isDestroyed(), true);
      assert.equal(first.getOperations(), null);
      assert.equal(second.getOperations(), null);
      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(registry.getForPath(path.join(first.getWorkingDirectory(), "file.txt")), null);
      assert.equal(registry.getForPath(path.join(second.getWorkingDirectory(), "file.txt")), null);
      registry.destroy();
      assert.equal(firstCleanup.mock.callCount(), 1);
    });
  }

  it("removes every implementation and facade and publishes change even when cleanup and removal observers throw", (t) => {
    const workdir = temp.mkdirSync("failed-entry-cleanup-notifications");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const cleanupFailure = new Error("Implementation cleanup failed");
    const observerFailure = new Error("Removal observer failed");
    const laterCleanup = t.mock.fn();
    const laterProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: laterCleanup }),
    };
    registry.addOperationProvider(laterProvider);
    const firstCleanup = t.mock.fn(() => {
      throw cleanupFailure;
    });
    const firstProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: firstCleanup }),
    };
    registry.addOperationProvider(firstProvider);
    registry.operationManager.getOperationImplementation(repository, laterProvider);
    registry.operationManager.getOperationImplementation(repository, firstProvider);
    assert.ok(repository.getOperations().getCapabilities().includes("commit"));
    registry.setActiveRepository(repository, { pin: true });
    const activeChanged = t.mock.fn();
    const changed = t.mock.fn();
    const removed = t.mock.fn(() => {
      throw observerFailure;
    });
    registry.onDidChangeActiveRepository(activeChanged);
    registry.onDidRemoveRepository(removed);
    registry.onDidChange(changed);
    let failure;
    try {
      repository.becomeUnavailable();
    } catch (error) {
      failure = error;
    }

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [cleanupFailure, observerFailure]);
    assert.equal(failure.cause, cleanupFailure);
    assert.equal(firstCleanup.mock.callCount(), 1);
    assert.equal(laterCleanup.mock.callCount(), 1);
    assert.equal(repository.getOperations(), null);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(registry.getActiveRepository(), null);
    assert.equal(activeChanged.mock.callCount(), 1);
    assert.equal(activeChanged.mock.calls.at(-1).arguments[0].repository, null);
    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[repository]],
    );
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0].removed, [repository]);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(registry.getForPath(path.join(workdir, "file.txt")), null);
  });

  it("removes a provider from every entry and publishes its removal after the first destructor throws", (t) => {
    const first = new FakeRepository(temp.mkdirSync("remove-provider-first"));
    const second = new FakeRepository(temp.mkdirSync("remove-provider-second"));
    repositories.push(first, second);
    registry.setProjectRoots([
      directoryFor(first.getWorkingDirectory()),
      directoryFor(second.getWorkingDirectory()),
    ]);
    const cleanupFailure = new Error("First implementation cleanup failed");
    const firstCleanup = t.mock.fn(() => {
      throw cleanupFailure;
    });
    const secondCleanup = t.mock.fn();
    const provider = registry.addOperationProvider({
      createRepositoryOperations: ({ repository }) => ({
        commit: async () => "unused",
        destroy: repository === first ? firstCleanup : secondCleanup,
      }),
    });
    const firstOperations = first.getOperations();
    const secondOperations = second.getOperations();
    registry.operationManager.findOperationImplementation(first, "commit");
    assert.ok(firstOperations.getCapabilities().includes("commit"));
    registry.operationManager.findOperationImplementation(second, "commit");
    assert.ok(secondOperations.getCapabilities().includes("commit"));
    const changed = t.mock.fn();
    registry.onDidChange(changed);
    let failure;
    try {
      provider.dispose();
    } catch (error) {
      failure = error;
    }

    assert.equal(failure, cleanupFailure);
    assert.equal(firstCleanup.mock.callCount(), 1);
    assert.equal(secondCleanup.mock.callCount(), 1);
    assert.deepEqual(firstOperations.getCapabilities(), []);
    assert.deepEqual(secondOperations.getCapabilities(), []);
    assert.equal(first.isDestroyed(), false);
    assert.equal(second.isDestroyed(), false);
    assert.equal(first.getOperations(), firstOperations);
    assert.equal(second.getOperations(), secondOperations);
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0].updated, [first, second]);
    provider.dispose();
    assert.equal(firstCleanup.mock.callCount(), 1);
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

    assert.deepEqual(started, [firstPath, secondPath]);
    assert.deepEqual(operationIds, [1, 2]);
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
      assert.deepEqual(calls, ["stage"]);
      continueWorkflow.resolve();
      assert.equal(await workflow, "workflow commit");
      assert.equal(await separate, "separate commit");
      assert.deepEqual(calls, ["stage", "workflow commit", "separate commit"]);
    });

    it("rejects a saved direct facade after its callback has closed", async (t) => {
      const commit = t.mock.fn(async () => "created");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      let saved;
      assert.equal(
        await operations.runWorkflow("capture", (direct) => {
          saved = direct;
          return "captured";
        }),
        "captured",
      );
      assert.equal(saved.isAvailable("commit"), false);
      for (const invoke of [
        () => saved.commit("escaped"),
        () => saved.execute("commit", "escaped"),
      ]) {
        const failure = await invoke().catch((error) => error);
        assert.equal(failure.code, "ERR_GIT_WORKFLOW_CLOSED");
        assert.equal(failure.outcome, "not-started");
      }
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(await operations.commit("normal queued write"), "created");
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
      assert.equal(saved.isAvailable("commit"), false);
      assert.equal(settled, false);
      assert.deepEqual(calls, ["stage"]);
      completed.resolve("staged");
      assert.equal(await workflow, "callback completed");
      assert.equal(await following, "committed");
      assert.deepEqual(calls, ["stage", "commit"]);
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
      assert.equal(result, failure);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("reports a failed accepted step after a completed commit as partial without replay", async (t) => {
      const failure = new Error("Push failed");
      const commit = t.mock.fn(async () => "created");
      const push = t.mock.fn(async () => {
        throw failure;
      });
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit, push }) });
      const result = await operations
        .runWorkflow("unawaited-push", async (direct) => {
          await direct.commit("Subject");
          void direct.push("origin", "main");
        })
        .catch((error) => error);
      assert.equal(result.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.deepEqual(result.completedSteps, ["commit"]);
      assert.equal(result.cause, failure);
      assert.equal(commit.mock.callCount(), 1);
      assert.equal(push.mock.callCount(), 1);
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
      assert.equal(result, failure);
      assert.equal(result.outcome, "unknown");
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
      assert.deepEqual(calls, ["stage"]);
      completed.resolve("staged");
      assert.deepEqual(await workflow, ["staged", "committed"]);
      assert.deepEqual(calls, ["stage", "commit"]);
    });

    it("drains accepted steps on cancellation and prevents a later queued mutation", async (t) => {
      const started = deferred();
      const completed = deferred();
      const controller = new AbortController();
      const failure = new Error("Workflow cancelled");
      const stageFiles = t.mock.fn(async () => "must not stage");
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
      assert.equal(settled, false);
      completed.resolve("created despite cancellation");
      const result = await workflow;
      assert.equal(result.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.equal(result.cause, failure);
      assert.deepEqual(result.completedSteps, ["commit"]);
      assert.equal(stageFiles.mock.callCount(), 0);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("does not start an accepted successor after its predecessor fails", async (t) => {
      const failure = new Error("Stage failed");
      const commit = t.mock.fn(async () => "must not commit");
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
      assert.equal(result, failure);
      assert.equal(commit.mock.callCount(), 0);
    });

    it("keeps a successful workflow successful when its final refresh fails", async (t) => {
      const failure = new Error("Refresh failed");
      const warning = t.mock.method(registry.operationManager, "reportRefreshFailure", () => {});
      t.mock.method(registry.operationManager, "refreshRepositoryAfterOperation", async () => {
        throw failure;
      });
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "created" }),
      });
      assert.equal(
        await operations.runWorkflow("refresh-failure", (direct) => direct.commit("Subject")),
        "created",
      );
      assert.deepEqual(
        warning.mock.calls.map((call) => call.arguments),
        [[repository, failure]],
      );
    });

    it("reports completed steps after a later capability is unavailable without replaying them", async (t) => {
      const commit = t.mock.fn(async () => "created commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .runWorkflow("commit-and-push", async (direct) => {
          await direct.commit("Subject");
          await direct.push("origin", "main");
        })
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.equal(failure.outcome, "partial");
      assert.equal(failure.retriable, false);
      assert.deepEqual(failure.completedSteps, ["commit"]);
      assert.equal(failure.cause.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
      assert.deepEqual(
        commit.mock.calls.map((call) => call.arguments),
        [["Subject", {}]],
      );
      assert.deepEqual(operations.getPendingOperations(), []);
      assert.equal(await operations.commit("later"), "created commit");
      assert.equal(commit.mock.callCount(), 2);
    });

    it("refuses an expected HEAD mismatch before invoking a write", async (t) => {
      repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
      const commit = t.mock.fn(async () => "must not commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .commit("Subject", {
          expectedHead: { name: "feature", oid: "b".repeat(40) },
        })
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_CONTEXT_CHANGED");
      assert.equal(failure.outcome, "not-started");
      assert.equal(commit.mock.callCount(), 0);
    });

    it("checks the fresh HEAD for protected writes without refreshing status", async (t) => {
      repository.statusSnapshot.head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = t.mock.fn(async () => ({ name: "main", oid: "b".repeat(40) }));
      const values = { "git.protectCommits": true, "git.protectedBranches": ["main"] };
      t.mock.method(registry.config, "get", (key) => values[key]);
      const commit = t.mock.fn();
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });

      const signal = new AbortController().signal;
      await assert.rejects(operations.commit("Subject", { signal }), {
        code: "ERR_GIT_OPERATION_BLOCKED",
        outcome: "not-started",
      });

      assert.deepEqual(
        repository.readHead.mock.calls.map((call) => call.arguments),
        [[{ priority: "interactive", signal }]],
      );
      assert.equal(repository.refreshStatusSnapshotCount, 0);
      assert.equal(commit.mock.callCount(), 0);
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
      assert.equal(
        await operations.runWorkflow(
          "commit-and-push",
          async (direct) => {
            await direct.commit("Subject");
            return direct.push("origin", "feature");
          },
          { expectedHead: capturedHead },
        ),
        "pushed",
      );
      assert.deepEqual(calls, ["commit", "push"]);
    });

    for (const name of ["commit", "push"]) {
      it(`protects ${name} through every named and raw write facade`, async (t) => {
        repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
        const values = {
          "git.protectCommits": true,
          "git.protectPushes": true,
          "git.protectedBranches": ["main"],
        };
        t.mock.method(registry.config, "get", (key) => values[key]);
        const named = t.mock.fn(async () => "must not write");
        const raw = t.mock.fn(async () => "must not write");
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
          assert.equal(failure.code, "ERR_GIT_OPERATION_BLOCKED");
          assert.equal(failure.outcome, "not-started");
        }
        assert.equal(named.mock.callCount(), 0);
        assert.equal(raw.mock.callCount(), 0);
      });
    }

    it("confirms raw force pushes before invoking the transport", async (t) => {
      t.mock.method(registry.config, "get", (key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = t.mock.fn(async () => 1);
      const executeGit = t.mock.fn(async () => "must not push");
      registry.addOperationProvider({
        executeGit,
        createRepositoryOperations: () => ({ executeGit }),
      });
      const failure = await operations
        .executeGit(["-c", "color.ui=false", "push", "--force", "origin", "main"])
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_OPERATION_CANCELLED");
      assert.equal(registry.operationManager.workflowPolicy.confirm.mock.callCount(), 1);
      assert.equal(executeGit.mock.callCount(), 0);
    });

    it("rechecks the fresh HEAD after force-push confirmation", async (t) => {
      const head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = t.mock.fn(
        (
          (values) => () =>
            values.shift()
        )([Promise.resolve(head), Promise.resolve({ ...head, oid: "b".repeat(40) })]),
      );
      t.mock.method(registry.config, "get", (key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = t.mock.fn(async () => 0);
      const push = t.mock.fn();
      registry.addOperationProvider({ createRepositoryOperations: () => ({ push }) });

      await assert.rejects(operations.push("origin", "feature", { force: true }), {
        code: "ERR_GIT_CONTEXT_CHANGED",
        outcome: "not-started",
      });
      assert.equal(repository.readHead.mock.callCount(), 2);
      assert.equal(registry.operationManager.workflowPolicy.confirm.mock.callCount(), 1);
      assert.equal(repository.refreshStatusSnapshotCount, 0);
      assert.equal(push.mock.callCount(), 0);
    });

    it("queues raw repository writes behind named writes", async (t) => {
      const writing = deferred();
      const completeWrite = deferred();
      const executeGit = t.mock.fn(async () => {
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
      assert.deepEqual(calls, ["commit"]);
      completeWrite.resolve("commit result");
      assert.equal(await committing, "commit result");
      assert.equal(await raw, "raw result");
      assert.deepEqual(calls, ["commit", "raw"]);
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
    assert.deepEqual(started, [firstPath, thirdPath]);
    firstFinished.resolve("first");
    assert.equal(await one, "first");
    assert.equal(await two, "second");
    assert.deepEqual(started, [firstPath, thirdPath, secondPath]);
    thirdFinished.resolve("third");
    assert.equal(await three, "third");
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
    assert.equal(first.refreshRefsSnapshotCount, 1);
    assert.equal(second.refreshRefsSnapshotCount, 1);
    assert.equal(second.refreshStatusSnapshotCount, 0);
    assert.equal(unrelated.refreshRefsSnapshotCount, 0);
    hint = "both";
    await first.getOperations().fetch("origin", "main");
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
    second.refsSnapshot.initialized = false;
    second.statusSnapshot.initialized = false;
    await first.getOperations().fetch("origin", "main");
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
    hint = "status";
    second.refsSnapshot.initialized = true;
    second.statusSnapshot.initialized = true;
    await first.getOperations().stageFiles(["a.txt"]);
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
  });

  it("keeps primary snapshot readiness without waiting on peer worktree refreshes", async (t) => {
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
    const primaryRefs = t.mock.method(primary, "refreshRefsSnapshot", () => {
      primaryRefreshStarted.resolve();
      return primaryRefreshed.promise;
    });
    const peerRefs = t.mock.method(peer, "refreshRefsSnapshot", () => peerRefreshed.promise);
    const peerStatus = t.mock.method(peer, "refreshStatusSnapshot", () => peerRefreshed.promise);
    const stageFiles = t.mock.fn(async () => "staged");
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
      assert.equal(stageFiles.mock.callCount(), 0);
      assert.deepEqual(
        primaryRefs.mock.calls.map((call) => call.arguments),
        [[{ priority: "interactive" }]],
      );
      const backgroundOptions = { priority: "background", debounce: true };
      assert.deepEqual(
        peerRefs.mock.calls.map((call) => call.arguments),
        [[backgroundOptions]],
      );
      assert.deepEqual(
        peerStatus.mock.calls.map((call) => call.arguments),
        [[backgroundOptions]],
      );

      primaryRefreshed.resolve();
      assert.equal(await first, "fetched");
      assert.equal(await second, "staged");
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

    assert.equal(registry.canPerformWorkspaceOperation("initialize"), true);
    assert.deepEqual(registry.getWorkspaceOperationCapabilities(), ["initialize"]);
    const repository = await registry.initialize(workdir, { initialBranch: "main" });

    assert.equal(repository, repositories[0]);
    assert.deepEqual(initializeOptions, { initialBranch: "main" });
    assert.deepEqual(registry.getRepositories(), [repository]);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), false);
    registry.forget(repository);
    assert.equal(repository.isDestroyed(), true);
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

    assert.deepEqual(cloneArguments, {
      remoteUrl: "https://example.com/repository.git",
      workdir: destinationPath,
      options: { branch: "main" },
    });
    assert.equal(repository, repositories[0]);
    assert.equal(registry.getForPath(path.join(destinationPath, "README.md")), repository);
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

    beforeEach((t) => {
      destination = path.join(temp.mkdirSync("queued-workspace-operations"), "repository");
      created = { created: true };
      t.mock.method(registry.operationManager, "registerCreatedRepository", async () => created);
      initialize = t.mock.fn(async () => undefined);
      clone = t.mock.fn(async () => undefined);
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

        assert.equal(
          await registry.initialize(destination).catch((error) => error),
          stage === "Finish" ? created : failure,
        );

        assert.deepEqual(registry.getPendingOperations(), []);
        assert.equal(initialize.mock.callCount(), stage === "Finish" ? 1 : 0);
        assert.equal(
          registry.operationManager.registerCreatedRepository.mock.callCount(),
          stage === "Finish" ? 1 : 0,
        );
        assert.equal(finished.length, 1);
        assert.equal(finished[0].operation.repository, null);
        assert.equal(finished[0].operation.workingDirectory, destination);
        assert.equal(finished[0].operation.status, stage === "Finish" ? "succeeded" : "failed");
        assert.equal(finished[0].operation.error, stage === "Finish" ? null : failure);
        assert.deepEqual(finished[0].pending, []);
        assert.equal(await registry.clone("remote", destination), created);
        assert.equal(clone.mock.callCount(), 1);
        assert.deepEqual(registry.getPendingOperations(), []);
      });
    }

    it("keeps reentrant initialize and clone calls at aliased destinations in FIFO order", async () => {
      const alias = `${destination}${path.sep}child${path.sep}..`;
      const firstWrite = deferred();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      let cloning;
      registry.onDidQueueOperation((operation) => {
        if (operation.name === "initialize") cloning = registry.clone("remote", alias);
      });
      const initializing = registry.initialize(destination);
      await flushMicrotasks();

      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 0);
      firstWrite.resolve();
      assert.equal(await initializing, created);
      assert.equal(await cloning, created);
      assert.deepEqual(clone.mock.calls.at(-1).arguments, ["remote", alias, undefined]);
      assert.deepEqual(
        registry.operationManager.registerCreatedRepository.mock.calls.map(
          (call) => call.arguments,
        ),
        [
          [destination, "initialize"],
          [alias, "clone"],
        ],
      );
    });

    it("does not let a failed queued slot release a path queue or overtake an active initialize", async () => {
      const firstWrite = deferred();
      initialize.mock.mockImplementation(() => firstWrite.promise);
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

      assert.equal(rejected, true);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      firstWrite.resolve();
      assert.equal(await failed, failure);
      assert.equal(await initializing, created);
      assert.equal(await successor, created);
      assert.equal(clone.mock.callCount(), 1);
      assert.equal(clone.mock.calls.at(-1).arguments[0], "successor");
    });

    it("runs repository creation at different destinations in parallel", async () => {
      const writes = deferred();
      initialize.mock.mockImplementation(() => writes.promise);
      clone.mock.mockImplementation(() => writes.promise);
      const other = path.join(temp.mkdirSync("parallel-workspace-operation"), "repository");
      const first = registry.initialize(destination);
      const second = registry.clone("remote", other);
      await flushMicrotasks();

      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 1);
      assert.deepEqual(
        registry.getPendingOperations().map(({ status }) => status),
        ["running", "running"],
      );
      writes.resolve();
      assert.equal(await first, created);
      assert.equal(await second, created);
    });

    it("selects the provider when a queued workspace operation starts", async (t) => {
      const firstWrite = deferred();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      const initializing = registry.initialize(destination);
      await flushMicrotasks();
      const cloning = registry.clone("remote", destination);
      provider.dispose();
      const currentClone = t.mock.fn(async () => undefined);
      registry.addOperationProvider({ cloneRepository: currentClone });
      firstWrite.resolve();

      assert.equal(await initializing, created);
      assert.equal(await cloning, created);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(currentClone.mock.callCount(), 1);
      assert.deepEqual(currentClone.mock.calls.at(-1).arguments, [
        "remote",
        destination,
        undefined,
      ]);
    });

    it("rejects active late success and queued creation after destroy without executing or registering more work", async () => {
      const firstWrite = deferred();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await flushMicrotasks();
      const cloning = registry.clone("remote", destination).catch((error) => error);
      registry.destroy();
      firstWrite.resolve();

      const firstFailure = await initializing;
      const queuedFailure = await cloning;
      assert.ok(firstFailure.message.includes("destroyed RepositoryRegistry"));
      assert.ok(queuedFailure.message.includes("destroyed RepositoryRegistry"));
      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("preserves a provider's actual rejection after the registry is destroyed", async () => {
      const write = deferred();
      const original = Object.freeze(new Error("Initialize provider failed during shutdown"));
      initialize.mock.mockImplementation(() => write.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await flushMicrotasks();
      registry.destroy();
      write.reject(original);

      assert.equal(await initializing, original);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("preserves shared ids and insertion order across workspace keys and each original aliased path", async () => {
      const writes = deferred();
      initialize.mock.mockImplementation(() => writes.promise);
      clone.mock.mockImplementation(() => writes.promise);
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

      assert.deepEqual(
        pending.map(({ id }) => id),
        [1, 2, 3, 4],
      );
      assert.deepEqual(
        workspacePending.map(({ id }) => id),
        [2, 3, 4],
      );
      assert.deepEqual(
        workspacePending.map(({ workingDirectory }) => workingDirectory),
        [destination, other, alias],
      );
      assert.deepEqual(
        workspacePending.map(({ status }) => status),
        ["running", "running", "queued"],
      );
      writes.resolve();
      assert.equal(await repositoryWrite, "repo-write");
      await Promise.all([first, second, third]);
      for (const operation of events.filter(({ repository }) => repository === null)) {
        assert.equal(operation.workingDirectory, [destination, other, alias][operation.id - 2]);
      }
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("returns rejected Promises for invalid destination paths without pending work", async () => {
      for (const invalid of [null, undefined, 42]) {
        let initializing, cloning;
        assert.doesNotThrow(() => {
          initializing = registry.initialize(invalid);
          cloning = registry.clone("remote", invalid);
        });
        await assert.rejects(initializing);
        await assert.rejects(cloning);
        assert.deepEqual(registry.getPendingOperations(), []);
      }
      assert.equal(initialize.mock.callCount(), 0);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
    });

    for (const stage of ["provider", "discovery"]) {
      it(`preserves a ${stage} failure when the workspace finish observer also throws`, async () => {
        const original = Object.freeze(new Error(`${stage} failed`));
        const finishFailure = new Error("Workspace finish observer failed");
        const failing =
          stage === "provider" ? initialize : registry.operationManager.registerCreatedRepository;
        failing.mock.mockImplementation(async () => {
          throw original;
        });
        registry.onDidFinishOperation(() => {
          throw finishFailure;
        });

        const failure = await registry.initialize(destination).catch((error) => error);

        assert.deepEqual(failure.errors, [original, finishFailure]);
        assert.equal(failure.errors[0], original);
        assert.equal(failure.cause, original);
        assert.equal(initialize.mock.callCount(), 1);
        assert.equal(
          registry.operationManager.registerCreatedRepository.mock.callCount(),
          stage === "provider" ? 0 : 1,
        );
        assert.deepEqual(registry.getPendingOperations(), []);
      });
    }
  });

  it("returns null from add when a newly discovered repository is destroyed before its continuation", async () => {
    const workdir = temp.mkdirSync("destroyed-before-add-continuation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.onDidAddRepository(() => queueMicrotask(() => registry.destroy()));

    assert.equal(await registry.add(workdir), null);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(repository.getOperations(), null);
    assert.deepEqual(registry.getRepositories(), []);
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

    assert.ok(failure.message.includes("destroyed RepositoryRegistry"));
    assert.notEqual(failure.code, "ERR_REPOSITORY_DISCOVERY_FAILED");
    assert.equal(repositories[0].isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
    assert.deepEqual(registry.getPendingOperations(), []);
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

    assert.equal(registry.canExecuteGitCommands(), true);
    assert.deepEqual(await registry.executeGit(["status"], workingDirectory, { stdin: "input" }), {
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    });
    assert.deepEqual(calls, [
      {
        args: ["status"],
        workingDirectory,
        options: { stdin: "input" },
      },
    ]);
  });

  for (const asynchronous of [false, true]) {
    it(`returns a rejected Promise with the original raw Git ${asynchronous ? "Promise rejection" : "synchronous exception"}`, async (t) => {
      const original = Object.freeze(new Error("Raw Git execution failed"));
      const execute = t.mock.fn(() => {
        if (asynchronous) return Promise.reject(original);
        throw original;
      });
      registry.addOperationProvider({ executeGit: execute });
      let execution;

      assert.doesNotThrow(() => {
        execution = registry.executeGit(["status"], temp.dir);
      });
      assert.equal(typeof execution?.then, "function");
      assert.equal(await Promise.resolve(execution).catch((error) => error), original);
      assert.equal(execute.mock.callCount(), 1);
      assert.deepEqual(registry.getPendingOperations(), []);
    });
  }

  it("queues a synchronous raw Git provider and preserves its context and result", async (t) => {
    const args = ["status", "--short"];
    const workingDirectory = temp.mkdirSync("synchronous-raw-git-result");
    const options = { stdin: "input", customOption: true };
    const result = { exitCode: 0, stdout: "ok", stderr: "" };
    let receiver, forwarded;
    const execute = t.mock.fn(function (...values) {
      receiver = this;
      forwarded = values;
      return result;
    });
    const provider = { executeGit: execute };
    registry.addOperationProvider(provider);

    const execution = registry.executeGit(args, workingDirectory, options);

    assert.equal(typeof execution?.then, "function");
    assert.equal(await execution, result);
    assert.equal(execute.mock.callCount(), 1);
    assert.equal(receiver, provider);
    assert.equal(forwarded[0], args);
    assert.equal(forwarded[1], workingDirectory);
    assert.equal(forwarded[2], options);
  });

  it("keeps raw Git unavailable, argument validation, and destroyed-registry failures as Promise rejections", async (t) => {
    const unavailable = await registry.executeGit(["status"], temp.dir).catch((error) => error);
    assert.equal(unavailable.code, "ERR_GIT_EXECUTION_UNAVAILABLE");
    const execute = t.mock.fn(async () => "must not run");
    registry.addOperationProvider({ executeGit: execute });
    let invalid;
    assert.doesNotThrow(() => {
      invalid = registry.executeGit("status", temp.dir);
    });
    assert.equal(typeof invalid?.then, "function");
    const invalidFailure = await invalid.catch((error) => error);
    assert.equal(invalidFailure.message, "Git arguments must be an array");
    assert.equal(execute.mock.callCount(), 0);
    registry.destroy();
    const destroyed = await registry.executeGit(["status"], temp.dir).catch((error) => error);
    assert.ok(destroyed.message.includes("destroyed RepositoryRegistry"));
    assert.equal(execute.mock.callCount(), 0);
    assert.deepEqual(registry.getPendingOperations(), []);
  });

  describe("command context", () => {
    it("does not borrow a global editor when the captured window has no document", () => {
      const globalEditor = { getPath: () => path.join(temp.dir, "global.txt") };
      registry.workspace = { getActiveTextEditor: () => globalEditor };
      const context = registry.getCommandContext({ context: {} }, { scope: "file" });
      assert.deepEqual(context, { repository: null, editor: null, path: null });
      assert.equal(registry.getCommandContext(undefined, { scope: "file" }).editor, globalEditor);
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
      assert.equal(context.editor, local);
      assert.equal(context.repository, first);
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
      assert.equal(registry.getCommandContext().repository, pinned);
      assert.equal(registry.getCommandContext(undefined, { scope: "file" }).repository, first);
      const element = document.createElement("lumine-text-editor");
      element.getModel = () => originating;
      const child = document.createElement("span");
      element.append(child);
      const event = { target: child };
      assert.equal(registry.getCommandContext(event).repository, pinned);
      assert.deepEqual(registry.getCommandContext(event, { scope: "file" }), {
        repository: origin,
        editor: originating,
        path: originating.getPath(),
      });
      element.setAttribute("mini", "");
      assert.equal(registry.getCommandContext(event, { scope: "file" }).repository, first);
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
      assert.equal(registry.getActiveRepository(), repoA);
      assert.equal(registry.isActiveRepositoryPinned(), false);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirA);

      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoB);

      // Items without a path (settings tabs) keep the current selection.
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), repoB);

      // A path outside every repository clears the repository but keeps a
      // working directory, so consumers can offer initialize and clone.
      const outsideDir = temp.mkdirSync("active-outside");
      workspace.setActiveItem(itemFor(path.join(outsideDir, "loose.txt")));
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, outsideDir);

      // Path-less items also keep a null-repository context.
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, outsideDir);

      // Directory-backed items use their working directory as-is.
      const terminalDir = temp.mkdirSync("active-terminal");
      workspace.setActiveItem({ getWorkingDirectory: () => terminalDir });
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, terminalDir);

      workspace.setActiveItem(itemFor(path.join(workdirA, "back.txt")));
      assert.equal(registry.getActiveRepository(), repoA);

      assert.deepEqual(
        events.map((event) => [event.repository, event.workingDirectory]),
        [
          [repoB, workdirB],
          [null, outsideDir],
          [null, terminalDir],
          [repoA, workdirA],
        ],
      );
    });

    it("follows a new resource in the same active item and ignores inactive resources", () => {
      registry.attachWorkspace(workspace);
      let filePath = path.join(workdirA, "first.png");
      const item = { getPath: () => filePath };
      workspace.setActiveItem(item);
      assert.equal(registry.getActiveRepository(), repoA);

      const oldURI = filePath;
      filePath = path.join(workdirB, "second.png");
      workspace.emitter.emit("did-change-pane-item-uri", { item, oldURI, newURI: filePath });
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirB);

      workspace.emitter.emit("did-change-pane-item-uri", {
        item: itemFor(path.join(workdirA, "inactive.png")),
      });
      assert.equal(registry.getActiveRepository(), repoB);
    });

    it("anchors an out-of-repository path inside a project root to that root", () => {
      registry.attachWorkspace(workspace);
      const bareRoot = temp.mkdirSync("active-bare-root");
      registry.setProjectRoots([directoryFor(workdirA), directoryFor(bareRoot)]);

      workspace.setActiveItem(itemFor(path.join(bareRoot, "nested", "file.txt")));
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);
    });

    it("pins a manual selection until it is cleared", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));

      registry.setActiveRepository(repoB, { pin: true });
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), true);

      workspace.setActiveItem(itemFor(path.join(workdirA, "other.txt")));
      assert.equal(registry.getActiveRepository(), repoB);

      registry.setActiveRepository(null);
      assert.equal(registry.isActiveRepositoryPinned(), false);
      // Recomputed from the workspace's current active item.
      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("releases a pin and emits the change when the focused item keeps the same repository", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      registry.setActiveRepository(repoA, { pin: true });
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));

      registry.setActiveRepository(null);

      assert.equal(registry.getActiveRepository(), repoA);
      assert.deepEqual(events, [{ repository: repoA, workingDirectory: workdirA, pinned: false }]);
      registry.setProjectRoots([]);
      assert.equal(repoA.isDestroyed(), true);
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

      assert.equal(repository.isDestroyed(), true);
      assert.ok(!registry.getRepositories().includes(repository));
      assert.equal(registry.getActiveRepository(), null);
      assert.deepEqual(events, [{ repository: null, workingDirectory: null, pinned: false }]);
    });

    it("allows an unpinned manual selection to be superseded by the next item change", () => {
      registry.attachWorkspace(workspace);

      registry.setActiveRepository(repoB);
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), false);

      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("moves the active context when a deeper repository is registered", () => {
      const nestedPath = path.join(workdirA, "nested");
      const nested = new FakeRepository(nestedPath);
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(nestedPath, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoA);

      repositories.push(nested);
      registry.register(nested);

      assert.equal(registry.getActiveRepository(), nested);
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

      assert.equal(registry.getActiveRepository(), null);
      assert.ok(!registry.getRepositories().includes(firstRepository));

      resolvers.get(secondPath)(secondRepository);
      await flushMicrotasks();
      assert.equal(registry.getActiveRepository(), secondRepository);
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
      assert.equal(sharedRepository.isDestroyed(), false);

      resolvers.get(secondPath)(sharedRepository);
      await flushMicrotasks();
      assert.equal(registry.getActiveRepository(), sharedRepository);
      assert.equal(sharedRepository.isDestroyed(), false);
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

      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(registry.getActiveRepository(), null);
    });

    it("keeps a null-repository context on the focused item when its repository is removed", async () => {
      const events = [];
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoB);
      registry.onDidChangeActiveRepository((event) => events.push(event));

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      // The focused file is still inside workdirB, so the context stays there
      // instead of jumping to an unrelated repository.
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirB);
      assert.equal(events.at(-1).repository, null);
      assert.equal(events.at(-1).workingDirectory, workdirB);
    });

    it("clears the active repository when the active one is removed and a path-less item is focused", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      // A focused path-less item means the workspace center is not empty, so the
      // registry does not adopt an unrelated repository; it goes neutral. A
      // repository is only adopted as a default when the center is empty.
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, null);
    });

    it("adopts a repository when the active one is removed and the center is empty", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem(null);
      assert.equal(registry.getActiveRepository(), repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await flushMicrotasks();

      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("gives a window whose roots hold no repositories an initialize context", async () => {
      registry.attachWorkspace(workspace);
      const bareRoot = temp.mkdirSync("active-initialize-root");
      registry.setProjectRoots([directoryFor(bareRoot)]);
      await registry.scanProjectRoots({ depth: 0, generation: registry.scanGeneration });
      await flushMicrotasks();

      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);

      // A repository appearing at the context directory becomes active, as
      // after an initialize or clone operation completes there.
      const created = new FakeRepository(bareRoot);
      repositories.push(created);
      const registration = await registry.add(path.join(bareRoot, "file.txt"));
      await flushMicrotasks();

      assert.equal(registration.repository, created);
      assert.equal(registry.getActiveRepository(), created);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);
    });

    it("keeps a pinned out-of-project repository alive until it is deactivated", () => {
      registry.attachWorkspace(workspace);
      const workdirC = temp.mkdirSync("active-repository-c");
      const repoC = new FakeRepository(workdirC);
      repositories.push(repoC);
      registry.register(repoC);

      registry.setActiveRepository(repoC, { pin: true });
      assert.ok(registry.getRepositories().includes(repoC));

      registry.setActiveRepository(repoA);
      assert.equal(repoC.isDestroyed(), true);
    });

    it("resolves and activates a repository by path", async () => {
      registry.attachWorkspace(workspace);
      const repository = await registry.setActiveRepositoryForPath(
        path.join(workdirB, "deep", "file.txt"),
        { pin: true },
      );
      assert.equal(repository, repoB);
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), true);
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
    assert.deepEqual(calls, ["initialize"]);

    finishInitialize();
    await initialize;
    await clone;
    assert.deepEqual(calls, ["initialize", "clone"]);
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
    assert.ok(error.message.includes("destroyed RepositoryRegistry"));
  });

  it("keeps a repository until its last open buffer is destroyed", async () => {
    const workdir = temp.mkdirSync("buffer-owned-repository");
    const repository = new FakeRepository(workdir);
    const buffer = bufferFor(path.join(workdir, "src", "main.js"));
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    project.addBuffer(buffer);
    registry.setProjectRoots([]);

    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.isDestroyed(), false);

    buffer.destroy();
    await Promise.resolve();
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(repository.isDestroyed(), true);
  });

  it("subscribes once per buffer and refreshes only its current owner", async (t) => {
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
    t.mock.method(buffer, "onDidSave");
    t.mock.method(buffer, "onDidReload");
    t.mock.method(buffer, "onDidChangePath");
    project.addBuffer(buffer);
    for (let index = 0; index < 8; index++) await Promise.resolve();

    assert.equal(buffer.onDidSave.mock.callCount(), 1);
    assert.equal(buffer.onDidReload.mock.callCount(), 1);
    assert.equal(buffer.onDidChangePath.mock.callCount(), 1);

    buffer.save();
    buffer.reload();
    assert.equal(ownerRepository.scheduledStatusSnapshotRefreshCount, 2);
    assert.equal(nextOwnerRepository.scheduledStatusSnapshotRefreshCount, 0);
    for (const repository of repositories.slice(2)) {
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
    }

    buffer.setPath(path.join(nextOwnerPath, "moved.txt"));
    for (let index = 0; index < 8; index++) await Promise.resolve();

    assert.equal(ownerRepository.scheduledStatusSnapshotRefreshCount, 2);
    assert.equal(nextOwnerRepository.scheduledStatusSnapshotRefreshCount, 1);
    for (const repository of repositories.slice(2)) {
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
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
    assert.equal(registry.bufferOwners.get(buffer).entry.repository, outer);

    repositories.push(nested);
    registry.register(nested);
    assert.equal(registry.bufferOwners.get(buffer).entry.repository, nested);

    buffer.save();
    assert.equal(nested.scheduledStatusSnapshotRefreshCount, 1);
    assert.equal(outer.scheduledStatusSnapshotRefreshCount, 0);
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
    assert.equal(firstRepository.scheduledStatusSnapshotRefreshCount, 0);
    assert.equal(secondRepository.scheduledStatusSnapshotRefreshCount, 0);

    resolvers.get(secondFile)(secondRepository);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    assert.equal(firstRepository.scheduledStatusSnapshotRefreshCount, 0);
    assert.equal(secondRepository.scheduledStatusSnapshotRefreshCount, 1);
  });

  it("reports only discovery failures for the current buffer path", async (t) => {
    const root = temp.mkdirSync("buffer-discovery-errors");
    const firstPath = path.join(root, "first.txt");
    const nextPath = path.join(root, "next.txt");
    const pending = new Map();
    project.repositoryForPathFromProviders = (filePath) => {
      const discovery = deferred();
      pending.set(filePath, discovery);
      return discovery.promise;
    };
    const logError = t.mock.method(console, "error", () => {});
    const buffer = bufferFor(firstPath);
    project.addBuffer(buffer);
    buffer.setPath(nextPath);

    pending.get(firstPath).reject(new Error("The earlier lookup failed"));
    await flushMicrotasks();
    assert.equal(logError.mock.callCount(), 0);

    const currentError = new Error("Current lookup failed");
    pending.get(nextPath).reject(currentError);
    await flushMicrotasks();
    assert.deepEqual(
      logError.mock.calls.map((call) => call.arguments),
      [[`Unable to resolve Git repository for ${nextPath}`, currentError]],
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
    buffer.onDidChangePath(() => assert.equal(repository.isDestroyed(), false));
    buffer.setPath(path.join(temp.mkdirSync("outside-repository"), "main.js"));

    await Promise.resolve();
    assert.equal(repository.isDestroyed(), true);
  });

  it("discovers repositories below a project root to the requested depth", async () => {
    const rootPath = temp.mkdirSync("scanned-root");
    const nestedPath = path.join(rootPath, "packages", "nested");
    fs.mkdirSync(path.join(nestedPath, ".git"), { recursive: true });
    const nested = new FakeRepository(nestedPath);
    repositories.push(nested);

    registry.setProjectRoots([directoryFor(rootPath)]);
    await registry.scanProjectRoots({ depth: 2 });

    assert.ok(registry.getRepositories().includes(nested));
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

    assert.deepEqual(registry.getRepositories(), repositories);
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

    assert.ok(maximumActive > 1);
    assert.ok(maximumActive <= 4);
    assert.deepEqual(discovered, repositories);
    assert.deepEqual(registry.getRepositories(), repositories);
  });

  it("releases every pending scan discovery when its generation becomes stale", async (t) => {
    const rootPath = temp.mkdirSync("parallel-stale-scanned-root");
    for (let index = 0; index < 4; index++) {
      repositories.push(new FakeRepository(path.join(rootPath, `repo-${index}`)));
    }
    let startedProviders = 0;
    let releaseProviders;
    const allProvidersStarted = new Promise((resolve) => {
      releaseProviders = resolve;
    });
    const abandoned = t.mock.method(project, "repositoryForPathFromProviders", async (filePath) => {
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
    });
    project.abandonRepositoryForPath = t.mock.fn();
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    await registry.scanProjectRoots({ depth: 1 });
    await Promise.resolve();

    assert.equal(abandoned.mock.callCount(), 5);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(project.abandonRepositoryForPath.mock.callCount(), 4);
    assert.deepEqual(
      project.abandonRepositoryForPath.mock.calls
        .map((call) => call.arguments)
        .map(([repository]) => repository),
      repositories,
    );
  });

  it("releases sibling discoveries when a provider fails in the same scan batch", async (t) => {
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
    project.abandonRepositoryForPath = t.mock.fn();
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    await assert.rejects(registry.scanProjectRoots({ depth: 1 }), (thrown) => thrown === failure);
    await Promise.resolve();

    assert.deepEqual(registry.getRepositories(), []);
    assert.deepEqual(
      project.abandonRepositoryForPath.mock.calls
        .map((call) => call.arguments)
        .map(([repository]) => repository),
      repositories.slice(1),
    );
  });

  it("keeps the repository count cap while releasing surplus speculative discoveries", async (t) => {
    registry.destroy();
    registry = new RepositoryRegistry({ project, config: config({ "git.maxCount": 2 }) });
    const rootPath = temp.mkdirSync("parallel-limited-scanned-root");
    for (let index = 0; index < 4; index++) {
      repositories.push(new FakeRepository(path.join(rootPath, `repo-${index}`)));
    }
    project.abandonRepositoryForPath = t.mock.fn();
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });

    const discovered = await registry.scanProjectRoots({ depth: 1 });
    await Promise.resolve();

    assert.deepEqual(discovered, repositories.slice(0, 2));
    assert.deepEqual(registry.getRepositories(), repositories.slice(0, 2));
    assert.deepEqual(
      project.abandonRepositoryForPath.mock.calls
        .map((call) => call.arguments)
        .map(([repository]) => repository),
      repositories.slice(2),
    );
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
    assert.deepEqual(registry.getRepositories(), repositories);
    // A new, earlier candidate must not stop reconciliation of old entries.
    const surplus = new FakeRepository(path.join(rootPath, "a-new"));
    repositories.push(surplus);
    fs.rmSync(repositories[1].getPath(), { recursive: true });

    await registry.rescan();

    assert.deepEqual(registry.getRepositories(), [repositories[0], surplus]);
    assert.equal(repositories[1].isDestroyed(), true);
    assert.ok(registry.getRepositories().includes(surplus));
  });

  it("cancels count-cap slot refilling when the scan generation changes", async (t) => {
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
    project.abandonRepositoryForPath = t.mock.fn();

    await registry.rescan();
    await Promise.resolve();

    assert.equal(firstDiscoveries, 2);
    assert.equal(secondDiscoveries, 1);
    assert.deepEqual(registry.getRepositories(), []);
    assert.ok(
      project.abandonRepositoryForPath.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [first, first.getWorkingDirectory()]),
      ),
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

    assert.deepEqual(registry.getRepositories(), [surviving, replacement]);
    assert.equal(removed.isDestroyed(), true);
    assert.equal(surviving.isDestroyed(), false);
  });

  it("removes repositories that disappeared during a manual rescan", async () => {
    const workdir = temp.mkdirSync("removed-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    registry.setProjectRoots(project.directories);
    fs.rmSync(repository.getPath(), { recursive: true });
    await registry.rescan();

    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(repository.isDestroyed(), true);
  });

  it("emits lifecycle events around a manual rescan", async () => {
    const events = [];
    registry.onDidStartRescan((event) => events.push({ phase: "start", event }));
    registry.onDidFinishRescan((event) => events.push({ phase: "finish", event }));

    const repositories = await registry.rescan();

    assert.deepEqual(
      events.map(({ phase }) => phase),
      ["start", "finish"],
    );
    assert.equal(events[1].event.id, events[0].event.id);
    assert.deepEqual(events[1].event.repositories, repositories);
    assert.equal(events[1].event.error, null);
  });

  it("rescans and refreshes every initialized repository cache on update", async () => {
    const workdir = temp.mkdirSync("updated-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    const result = await registry.update();

    assert.deepEqual(result, [repository]);
    assert.equal(repository.refreshIndexCount, 1);
    assert.equal(repository.refreshStatusCount, 1);
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    assert.equal(repository.refreshRefsSnapshotCount, 1);
  });

  it("keeps uninitialized repository snapshots lazy on update", async () => {
    const workdir = temp.mkdirSync("lazily-updated-repository");
    const repository = new FakeRepository(workdir);
    repository.statusSnapshot = { initialized: false };
    repository.refsSnapshot = { initialized: false };
    repositories.push(repository);
    project.directories = [directoryFor(workdir)];

    await registry.update();

    assert.equal(repository.refreshIndexCount, 1);
    assert.equal(repository.refreshStatusCount, 1);
    assert.equal(repository.refreshStatusSnapshotCount, 0);
    assert.equal(repository.refreshRefsSnapshotCount, 0);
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
    assert.equal(registry.getForPath(nestedPath), repository);

    fs.rmSync(repository.getPath(), { recursive: true });
    await registry.discoverRepositoriesForFileChanges([{ path: repository.getPath() }]);
    assert.equal(registry.getForPath(nestedPath), null);
    assert.equal(repository.isDestroyed(), true);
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
    assert.deepEqual(registry.getRepositories(), [repository]);

    fs.rmSync(repository.getPath(), { recursive: true, maxRetries: 10, retryDelay: 50 });
    await registry.discoverRepositoriesForFileChanges([
      { action: "deleted", path: path.join(rawPath, ".git") },
    ]);

    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(repository.isDestroyed(), true);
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

      assert.deepEqual(removed, [repository]);
      assert.equal(repository.isDestroyed(), true);
      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(registry.getForPath(path.join(workingDirectory, "open.txt")), null);
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);

      registry.handleWindowFocus();
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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
      assert.notDeepEqual(copied.getGitDirectoryIdentity(), original.getGitDirectoryIdentity());
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: destinationPath },
      ]);
      await registry.rescan();
      assert.equal(registry.getForPath(destinationPath), null);
      assert.deepEqual(registry.getRepositories(), [original]);

      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      fs.rmSync(originalPath, { recursive: true });
      await transaction.complete([rename]);
      assert.equal(original.isDestroyed(), true);
      assert.deepEqual(registry.getRepositories(), [copied]);
      assert.equal(registry.getForPath(destinationPath), copied);
      assert.equal(registry.fileMoves.size, 0);
    });

    it("keeps the original repository on cancellation and releases destination suppression", async () => {
      const { transaction } = begin();
      await transaction.ready;
      assert.equal(registry.isFileMoveDestination(destinationPath), true);
      await transaction.complete([]);
      assert.deepEqual(registry.getRepositories(), [original]);
      assert.equal(original.isDestroyed(), false);
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
    });

    it("registers the confirmed copy when destination creation notices arrive during discovery", async (t) => {
      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(originalPath, { recursive: true });

      const lookup = project.repositoryForPathFromProviders.bind(project);
      const lateCreated = [destinationPath, path.join(destinationPath, ".git")];
      t.mock.method(project, "repositoryForPathFromProviders", async (filePath, options) => {
        const repository = await lookup(filePath, options);
        if (filePath === destinationPath && lateCreated.length) {
          await registry.handleProjectFileChanges([
            { action: "created", kind: "directory", path: lateCreated.shift() },
          ]);
        }
        return repository;
      });

      await transaction.complete([rename]);
      assert.equal(lateCreated.length, 1);
      assert.equal(original.isDestroyed(), true);
      assert.equal(registry.getForPath(destinationPath), copied);
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
    });

    it("does not register a copied repository removed during explicit discovery", async (t) => {
      registry.config = config({ "git.watchDiscovery": false, "git.scanDepth": 0 });
      const { rename, transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      fs.rmSync(originalPath, { recursive: true });

      const lookup = project.repositoryForPathFromProviders.bind(project);
      t.mock.method(project, "repositoryForPathFromProviders", async (filePath, options) => {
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
      assert.equal(fs.existsSync(destinationPath), false);
      assert.equal(original.isDestroyed(), true);
      assert.equal(registry.getForPath(destinationPath), null);
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
    });

    it("discovers a surviving destination copy after partial cleanup leaves the source", async () => {
      const { transaction } = begin();
      await transaction.ready;
      const copied = copyRepository();
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: destinationPath },
      ]);
      await transaction.complete([]);
      assert.deepEqual(registry.getRepositories(), [original, copied]);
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
      assert.equal(registry.getForPath(destinationPath), null);
      await transaction.complete([rename]);
      assert.equal(registry.getForPath(destinationPath), copied);
    });

    it("keeps concurrent destinations suppressed until their own transaction completes", async () => {
      const first = begin();
      const otherDestination = path.join(rootPath, "another-destination");
      const second = registry.beginFileMove([
        { oldPath: originalPath, newPath: otherDestination, isDirectory: true },
      ]);
      await Promise.all([first.transaction.ready, second.ready]);
      await first.transaction.complete([]);
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
      assert.equal(registry.isFileMoveDestination(otherDestination), true);
      await second.complete([]);
      assert.equal(registry.fileMoves.size, 0);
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
      assert.deepEqual(registry.getRepositories(), [copied, nested]);
      assert.equal(registry.getForPath(nested.getWorkingDirectory()), nested);
      assert.ok(!registry.getRepositories().includes(deeper));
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
      assert.equal(original.isDestroyed(), true);
      assert.equal(registry.getForPath(destinationPath), copied);
    });
  });

  it("replaces a repository moved within one watched project root", async (t) => {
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
      notificationManager: { addWarning: t.mock.fn() },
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

    assert.deepEqual(removed, [original]);
    assert.deepEqual(added, [moved]);
    assert.equal(original.isDestroyed(), true);
    assert.equal(moved.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), [moved]);
    assert.equal(registry.notificationManager.addWarning.mock.callCount(), 0);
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

    assert.equal(original.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), [moved]);
  });

  it("moves a real GitRepository through provider, registry, and cache lifecycle", async (t) => {
    registry.destroy();
    const rootPath = temp.mkdirSync("real-moved-repository-root");
    const originalPath = path.join(rootPath, "packages", "original");
    const movedPath = path.join(rootPath, "packages", "renamed");
    fs.cpSync(
      path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "git",
        "working-dir",
      ),
      originalPath,
      {
        recursive: true,
      },
    );
    fs.renameSync(path.join(originalPath, "git.git"), path.join(originalPath, ".git"));
    const notificationManager = { addWarning: t.mock.fn() };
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
    assert.deepEqual(registry.getRepositories(), []);
    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);

    const moved = registry.getForPath(movedPath);
    assert.deepEqual(removed, [original]);
    assert.deepEqual(added, [moved]);
    assert.equal(original.isDestroyed(), true);
    assert.ok(moved instanceof GitRepository);
    assert.notEqual(moved, original);
    assert.equal(
      fs.realpathSync.native(moved.getWorkingDirectory()),
      fs.realpathSync.native(movedPath),
    );
    assert.equal(
      fs.realpathSync.native(moved.getHostDescriptor().worktreeGitMarker.path),
      fs.realpathSync.native(path.join(movedPath, ".git")),
    );
    assert.equal(notificationManager.addWarning.mock.callCount(), 0);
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

    assert.equal(original.isDestroyed(), true);
    assert.equal(moved.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), [moved]);
    assert.equal(registry.getForPath(movedNestedPath), moved);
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

    assert.equal(original.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), [moved]);
    assert.equal(registry.getForPath(movedNestedPath), moved);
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

    assert.equal(original.isDestroyed(), true);
    assert.equal(moved.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("rediscovers a moved markerless core.worktree from its known Git directory", async (t) => {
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
    const added = t.mock.fn();
    const removed = t.mock.fn();
    registry.onDidAddRepository(added);
    registry.onDidRemoveRepository(removed);

    await registry.handleProjectFileChanges([
      { action: "created", kind: "directory", path: movedPath },
    ]);
    assert.deepEqual(registry.getRepositories(), [original]);
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: originalPath },
    ]);

    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[original]],
    );
    assert.deepEqual(
      added.mock.calls.map((call) => call.arguments),
      [[moved]],
    );
    assert.deepEqual(registry.getRepositories(), [moved]);
  });

  it("moves a real markerless core.worktree across split events and path aliases", async () => {
    registry.destroy();
    const rootPath = temp.mkdirSync("real-moved-markerless-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    const gitDirectory = path.join(temp.mkdirSync("real-moved-markerless-gitdir"), "repo.git");
    fs.mkdirSync(originalPath);
    fs.cpSync(
      path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "git",
        "working-dir",
        "git.git",
      ),
      gitDirectory,
      {
        recursive: true,
      },
    );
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
    assert.equal(original.isDestroyed(), true);
    assert.ok(moved instanceof GitRepository);
    assert.notEqual(moved, original);
    assert.equal(
      fs.realpathSync.native(moved.getWorkingDirectory()),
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
    fs.cpSync(
      path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "git",
        "working-dir",
        "git.git",
      ),
      gitDirectory,
      {
        recursive: true,
      },
    );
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
    assert.deepEqual(registry.getRepositories(), []);

    writeWorktreeConfig(movedPath);
    await registry.handleProjectFileChanges([
      { action: "modified", kind: "file", path: path.join(gitDirectory, "config") },
    ]);

    const moved = registry.getForPath(movedPath);
    assert.equal(original.isDestroyed(), true);
    assert.ok(moved instanceof GitRepository);
    assert.equal(
      fs.realpathSync.native(moved.getWorkingDirectory()),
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

    assert.deepEqual(registry.getRepositories(), []);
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

    assert.equal(registry.repositoryMoveCreatedPaths.size, 4096);
    assert.equal(registry.repositoryMoveCreatedPaths.has(normalize(laterPath)), true);
    assert.equal(
      registry.repositoryMoveCreatedPaths.has(normalize(path.join("C:\\ledger", "0"))),
      false,
    );
  });

  it("does not pair a removed repository with an unrelated created repository", async (t) => {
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
    const added = t.mock.fn();
    registry.onDidAddRepository(added);

    fs.rmSync(removedPath, { recursive: true });
    await registry.handleProjectFileChanges([
      { action: "deleted", kind: "directory", path: removedPath },
      { action: "created", kind: "directory", path: createdPath },
    ]);

    assert.equal(removedRepository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(added.mock.callCount(), 0);
  });

  it("does not rediscover a Git directory renamed away from its .git marker", async (t) => {
    registry.destroy();
    const workingDirectory = temp.mkdirSync("renamed-marker-worktree");
    const markerPath = path.join(workingDirectory, ".git");
    const renamedMarkerPath = path.join(workingDirectory, ".git-old");
    const original = new FakeRepository(workingDirectory);
    repositories.push(original);
    registry = new RepositoryRegistry({ project, config: config() });
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    registry.register(original);
    const added = t.mock.fn();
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

    assert.equal(original.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(added.mock.callCount(), 0);
  });

  it("does not run repository discovery for an ordinary created directory", async (t) => {
    registry.destroy();
    const rootPath = temp.mkdirSync("ordinary-created-directory-root");
    const repository = new FakeRepository(rootPath);
    repositories.push(repository);
    const discover = t.mock.method(project, "repositoryForPathFromProviders");
    registry = new RepositoryRegistry({
      project,
      config: config({ "git.watchDiscovery": true, "git.watchDepth": 1 }),
    });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(repository);
    discover.mock.resetCalls();
    const ordinaryDirectory = path.join(rootPath, "ordinary");
    fs.mkdirSync(ordinaryDirectory);

    await registry.handleProjectFileChanges([{ action: "created", path: ordinaryDirectory }]);

    assert.equal(discover.mock.callCount(), 0);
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

      assert.equal(repository.isDestroyed(), true);
      assert.equal(registry.getForPath(workingDirectory), null);
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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

    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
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

    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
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

    assert.equal(repository.isDestroyed(), false);
    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
  });

  it("validates a repository once for a large batch of deleted paths", async (t) => {
    const workingDirectory = temp.mkdirSync("deleted-path-batch-repository");
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });
    repository.scheduledStatusSnapshotRefreshCount = 0;
    const stat = t.mock.method(fs.promises, "stat");

    await registry.handleProjectFileChanges(
      Array.from({ length: 2000 }, (_, index) => ({
        action: "deleted",
        path: path.join(workingDirectory, `deleted-${index}.txt`),
      })),
    );

    const repositoryStats = stat.mock.calls
      .map((call) => call.arguments)
      .map(([filePath]) => filePath)
      .filter((filePath) => contains(workingDirectory, filePath));
    assert.deepEqual(repositoryStats, [workingDirectory, repository.getPath()]);
    assert.equal(repository.isDestroyed(), false);
    assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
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

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
    });

    it("refreshes the status alone when the index moves", async () => {
      project.emitFileChanges([
        { action: "created", path: path.join(repository.getPath(), "index.lock") },
        { action: "modified", path: path.join(repository.getPath(), "index") },
        { action: "deleted", path: path.join(repository.getPath(), "index.lock") },
      ]);
      await registry.fileChangeValidationTail;

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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
      assert.equal(plan.pending.get(submodule), "status");
      assert.equal(plan.pending.get(repository), "status");
      assert.equal(plan.pending.size, 2);
    });

    it("refreshes the refs too when a ref moves", async () => {
      project.emitFileChanges([
        { action: "modified", path: path.join(repository.getPath(), "HEAD") },
        { action: "modified", path: path.join(repository.getPath(), "refs", "heads", "master") },
      ]);
      await registry.fileChangeValidationTail;

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
    });

    for (const name of ["config", "config.worktree"]) {
      it(`refreshes refs and status when ${name} changes`, async () => {
        project.emitFileChanges([
          { action: "updated", path: path.join(repository.getPath(), name) },
        ]);
        await registry.fileChangeValidationTail;
        assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
      });
    }

    it("refreshes both snapshots when a reftable stack is published", async () => {
      project.emitFileChanges([
        { action: "updated", path: path.join(repository.getPath(), "reftable", "tables.list") },
      ]);
      await registry.fileChangeValidationTail;
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
    });

    for (const action of ["created", "updated", "deleted"]) {
      it(`refreshes both snapshots on a coarse reftable directory ${action} event`, async () => {
        const plan = registry.repositoryRefreshPlanForFileChanges([
          { action, path: path.join(repository.getPath(), "reftable") },
        ]);
        assert.equal(plan.pending.get(repository), "both");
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
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
    });

    it("ignores changes outside every repository", async () => {
      const outsidePath = temp.mkdirSync("outside-every-repository");
      project.emitFileChanges([{ action: "modified", path: path.join(outsidePath, "one.txt") }]);
      await registry.fileChangeValidationTail;

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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

        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 1);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 1);
        // The main repository's own working tree and index cannot have moved;
        // only the worktree list it reports carries that worktree's HEAD.
        assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
      });

      it("keeps private config.worktree changes distinct from shared metadata", async () => {
        worktree.getCommonDirectory = () => repository.getPath();
        project.emitFileChanges([
          { action: "updated", path: path.join(worktreeGitDirectory, "config.worktree") },
        ]);
        await registry.fileChangeValidationTail;
        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 1);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 1);
        assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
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
            assert.equal(plan.pending.get(owner), "status");
            assert.equal(plan.pending.has(other), false);
            assert.equal(plan.deletedRepositories.has(other), false);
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
        assert.equal(plan.pending.get(worktree), "status");
        assert.equal(plan.pending.has(repository), false);
      });

      it("still refreshes all worktrees for shared files in the same batch as a private index", () => {
        worktree.getCommonDirectory = () => repository.getPath();
        const plan = registry.repositoryRefreshPlanForFileChanges([
          { action: "updated", path: path.join(repository.getPath(), "index") },
          { action: "updated", path: path.join(repository.getPath(), "config") },
        ]);
        assert.equal(plan.pending.get(repository), "both");
        assert.equal(plan.pending.get(worktree), "both");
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
        assert.equal(plan.pending.get(worktree), "both");
        assert.equal(plan.pending.get(repository), "refs");
        assert.equal(
          registry.watcherCovers(registry.entryByRepository.get(worktree), [
            normalize(workingDirectory),
            normalize(worktreePath),
          ]),
          true,
        );
        assert.equal(registry.gitDirectoryOwners.get(normalize(privateAlias)), undefined);
      });

      it("refreshes the main repository's refs when a worktree is created", async () => {
        project.emitFileChanges([
          {
            action: "created",
            path: path.join(repository.getPath(), "worktrees", "unopened"),
          },
        ]);
        await registry.fileChangeValidationTail;

        assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 0);
      });

      it("still routes each working tree to its own repository", async () => {
        project.emitFileChanges([
          { action: "modified", path: path.join(worktreePath, "one.txt") },
          { action: "modified", path: path.join(workingDirectory, "two.txt") },
        ]);
        await registry.fileChangeValidationTail;

        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 1);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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
            assert.equal(each.scheduledStatusSnapshotRefreshCount, 1);
            assert.equal(each.scheduledRefsSnapshotRefreshCount, 1);
          }
          assert.equal(
            registry.gitDirectoryOwners.get(normalize(repository.getPath()))?.repository,
            repository,
          );
          assert.equal(
            registry.gitDirectoryOwners.get(normalize(worktreeGitDirectory))?.repository,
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

        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 0);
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

        assert.equal(worktree.isDestroyed(), true);
        assert.equal(registry.getForPath(worktreePath), null);
        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 0);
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

        assert.equal(worktree.isDestroyed(), true);
        assert.equal(registry.getForPath(worktreePath), null);
        assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 0);
        assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 0);
        assert.equal(repository.scheduledRefsSnapshotRefreshCount, 1);
        pin.dispose();
      });
    });

    // Discovery is opt-in and expensive; keeping a window's colours honest is
    // neither, so it must not ride on the same switch.
    it("does not depend on git.watchDiscovery", async () => {
      assert.ok(!registry.config.get("git.watchDiscovery"));

      project.emitFileChanges([
        { action: "modified", path: path.join(workingDirectory, "one.txt") },
      ]);
      await registry.fileChangeValidationTail;

      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 1);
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

      assert.equal(active.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(active.scheduledRefsSnapshotRefreshCount, 1);
      assert.equal(idle.scheduledStatusSnapshotRefreshCount, 0);
      assert.equal(idle.scheduledRefsSnapshotRefreshCount, 0);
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

      assert.equal(outside.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(outside.scheduledRefsSnapshotRefreshCount, 1);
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

      assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 1);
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
      assert.equal(worktree.scheduledStatusSnapshotRefreshCount, 1);
      assert.equal(worktree.scheduledRefsSnapshotRefreshCount, 1);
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
      assert.equal(registry.findWorkspaceOperationProvider("initialize"), provider);

      registry.destroy();
    });

    it("reconnects after the hub has been cleared", () => {
      const serviceHub = new ServiceHub();
      const registry = new RepositoryRegistry({ packageManager: { serviceHub } });
      const provider = fakeProvider();

      serviceHub.clear();
      registry.consumeServices({ serviceHub });
      serviceHub.provide("repositories.operations-provider", "1.0.0", provider);

      assert.equal(registry.findWorkspaceOperationProvider("initialize"), provider);

      registry.destroy();
    });
  });
});
