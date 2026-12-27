const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const temporaryDirectory = require("../../helpers/temp-directory");
const fs = require("node:fs");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const RepositoryDiscovery = require("../../../src/git/registry/repository-discovery");
const {
  createRegistry,
  FakeRepository,
  directoryFor,
  bufferFor,
  contains,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry routing", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("keeps an existing scan valid when only project order changes", async (t) => {
    const directories = ["one", "two", "three"].map((name) => directoryFor(path.resolve(name)));
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const scanned = t.mock.method(registry, "scanProjectRoots", async () => {
      started.resolve();
      await finish.promise;
    });
    registry.setProjectRoots(directories);
    await started.promise;
    const generation = registry.scanGeneration;
    const updated = directories.toReversed();
    registry.setProjectRoots(updated, { reorderOnly: true });
    assert.deepEqual(
      registry.rootPaths,
      updated.map((d) => d.getPath()),
    );
    assert.equal(registry.scanGeneration, generation);
    finish.resolve();
    await Promise.resolve();
    assert.equal(scanned.mock.callCount(), 1);
  });

  it("keeps every overlapping worktree across root changes without matching sibling prefixes", (t) => {
    const parent = temporaryDirectory(t, "repository-root-index");
    const folder = path.join(parent, "team");
    const outer = new FakeRepository(parent);
    const nested = new FakeRepository(path.join(folder, "nested"));
    const sibling = new FakeRepository(path.join(parent, "team-tools"));
    for (const repository of [outer, nested, sibling])
      registry.register(repository, { emit: false });
    const changes = [];
    const subscription = registry.onDidChange((event) => changes.push(event));
    t.after(() => subscription.dispose());
    const unrelated = Array.from({ length: 80 }, (_, i) => path.join(parent, "other" + i));
    const roots = [...unrelated, folder];
    registry.setProjectRoots(roots.map(directoryFor), { scan: false });
    assert.equal(outer.isDestroyed(), false);
    assert.equal(nested.isDestroyed(), false);
    assert.equal(sibling.isDestroyed(), true);
    assert.deepEqual(changes.at(-1).rootsAdded, roots);
    const count = changes.length;
    registry.setProjectRoots(
      [folder + path.sep + ".", ...unrelated.toReversed()].map(directoryFor),
      { scan: false },
    );
    assert.equal(changes.length, count);
    assert.equal(nested.isDestroyed(), false);
    registry.setProjectRoots(unrelated.map(directoryFor), { scan: false });
    assert.equal(nested.isDestroyed(), true);
    assert.equal(outer.isDestroyed(), false);
    assert.deepEqual(changes.at(-1).rootsRemoved, [folder + path.sep + "."]);
    registry.setProjectRoots([], { scan: false });
    assert.equal(outer.isDestroyed(), true);
  });

  it("forwards passive repository state and detaches it when an entry is removed", async (t) => {
    const repository = new FakeRepository(temporaryDirectory(t, "passive-repository-state"));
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
    const repository = new FakeRepository(temporaryDirectory(t, "passive-registry-destroy"));
    const entry = registry.register(repository);
    const dispose = t.mock.method(entry.cachedStateSubscription, "dispose");
    registry.destroy();
    assert.equal(dispose.mock.callCount(), 1);
  });

  it("notifies operation provider availability without creating implementations or reading snapshots", (t) => {
    const repository = new FakeRepository(temporaryDirectory(t, "passive-provider-state"));
    registry.register(repository);
    const implementation = { commit() {} };
    const create = t.mock.fn(() => implementation);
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

  it("finds a repository containing a project root", (t) => {
    const workdir = temporaryDirectory(t, "containing-repository");
    const rootPath = path.join(workdir, "packages", "editor");
    repositories.push(new FakeRepository(workdir));

    registry.setProjectRoots([directoryFor(rootPath)]);

    assert.deepEqual(registry.getRepositories(), repositories);
    assert.equal(registry.getForPath(path.join(rootPath, "src", "main.js")), repositories[0]);
  });

  it("registers and routes a bare repository by its Git directory", (t) => {
    const gitDirectory = temporaryDirectory(t, "bare-repository");
    const repository = new FakeRepository(null, gitDirectory);

    const entry = registry.register(repository);

    assert.equal(entry.workingDirectory, gitDirectory);
    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(
      registry.getForPath(path.join(gitDirectory, "objects", "ab", "object")),
      repository,
    );
  });

  it("routes a path to the nearest nested repository", (t) => {
    const outerPath = temporaryDirectory(t, "outer-repository");
    const nestedPath = path.join(outerPath, "packages", "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    repositories.push(outer, nested);

    registry.setProjectRoots([directoryFor(outerPath)]);
    registry.register(nested);

    assert.equal(registry.getForPath(path.join(outerPath, "README.md")), outer);
    assert.equal(registry.getForPath(path.join(nestedPath, "src", "main.js")), nested);
  });

  it("prefers a deeper registered repository over a stale provider cache result", async (t) => {
    const outerPath = temporaryDirectory(t, "cached-outer-repository");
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
    const workdir = temporaryDirectory(t, "cached-routing-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    t.mock.method(fs.realpathSync, "native");

    for (let index = 0; index < 1000; index++) {
      registry.getForPath(path.join(workdir, "src", `file-${index}.js`));
    }

    assert.equal(fs.realpathSync.native.mock.callCount(), 0);
  });

  it("reports every routing alias when a repository is added or removed", (t) => {
    const workdir = temporaryDirectory(t, "aliased-routing-repository");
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

  it("does not remove and re-add a repository when roots are replaced inside it", (t) => {
    const workdir = temporaryDirectory(t, "reconciled-repository");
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

  it("adds a newly discovered alias to an existing routing entry", (t) => {
    const workdir = temporaryDirectory(t, "late-routing-alias-repository");
    const aliasPath = path.join(path.dirname(workdir), "late-routing-alias");
    const repository = new FakeRepository(workdir);
    registry.register(repository);
    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), null);

    repository.addWorkingDirectoryAlias(aliasPath);
    registry.register(repository);

    assert.equal(registry.getForPath(path.join(aliasPath, "file.txt")), repository);
  });

  it("classifies ref changes through a newly discovered Git-directory alias", (t) => {
    const workdir = temporaryDirectory(t, "late-git-directory-alias");
    const aliasPath = path.join(temporaryDirectory(t, "late-git-alias-parent"), "repository-link");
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

  it("transfers a retargeted alias to its newly discovered repository", (t) => {
    const first = new FakeRepository(temporaryDirectory(t, "retargeted-alias-first"));
    const second = new FakeRepository(temporaryDirectory(t, "retargeted-alias-second"));
    const aliasPath = path.join(
      temporaryDirectory(t, "retargeted-alias-parent"),
      "repository-link",
    );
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

  it("keeps root ownership while an asynchronous scan resolves a replacement alias", async (t) => {
    const workdir = temporaryDirectory(t, "aliased-root-repository");
    const aliasParent = temporaryDirectory(t, "aliased-root-parent");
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

  it("releases a pending root reconciliation lease when the project detaches", (t) => {
    const workdir = temporaryDirectory(t, "detached-root-reconciliation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    registry.setProjectRoots([directoryFor(temporaryDirectory(t, "replacement-root"))]);
    assert.equal(registry.entryByRepository.get(repository).pendingRootReconciliation, true);
    registry.detachProject(project);

    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("keeps a repository until its last root owner is removed", (t) => {
    const workdir = temporaryDirectory(t, "multi-root-repository");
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

  it("reports repository aliases when a root change removes its last owner", (t) => {
    const workdir = temporaryDirectory(t, "removed-root-alias-repository");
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

  it("keeps a pinned repository after its root is removed", (t) => {
    const workdir = temporaryDirectory(t, "pinned-repository");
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

  it("keeps a repository alive until an operation completes", async (t) => {
    const workdir = temporaryDirectory(t, "operation-owned-repository");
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
    const workdir = temporaryDirectory(t, "failed-generic-operation-prune");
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
});
