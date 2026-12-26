const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
  bufferFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry buffers", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("keeps a repository until its last open buffer is destroyed", async (t) => {
    const workdir = temporaryDirectory(t, "buffer-owned-repository");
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
    const ownerPath = temporaryDirectory(t, "buffer-refresh-owner");
    const nextOwnerPath = temporaryDirectory(t, "buffer-refresh-next-owner");
    const ownerRepository = new FakeRepository(ownerPath);
    const nextOwnerRepository = new FakeRepository(nextOwnerPath);
    repositories.push(ownerRepository, nextOwnerRepository);

    // Registered repositories do not add listeners of their own. Listener
    // count stays constant as this collection grows; the registry alone owns
    // one subscription for each buffer event.
    for (let index = 0; index < 20; index++) {
      const unrelatedPath = temporaryDirectory(t, `buffer-refresh-unrelated-${index}`);
      repositories.push(new FakeRepository(unrelatedPath));
    }
    for (const repository of repositories) registry.register(repository);

    const buffer = bufferFor(path.join(ownerPath, "file.txt"));
    t.mock.method(buffer, "onDidSave");
    t.mock.method(buffer, "onDidReload");
    t.mock.method(buffer, "onDidChangePath");
    project.addBuffer(buffer);
    await nextTurn();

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
    await nextTurn();

    assert.equal(ownerRepository.scheduledStatusSnapshotRefreshCount, 2);
    assert.equal(nextOwnerRepository.scheduledStatusSnapshotRefreshCount, 1);
    for (const repository of repositories.slice(2)) {
      assert.equal(repository.scheduledStatusSnapshotRefreshCount, 0);
    }
  });

  it("moves an existing buffer owner when a deeper repository is registered", async (t) => {
    const outerPath = temporaryDirectory(t, "buffer-routing-outer");
    const nestedPath = path.join(outerPath, "nested");
    const outer = new FakeRepository(outerPath);
    const nested = new FakeRepository(nestedPath);
    repositories.push(outer);
    registry.setProjectRoots([directoryFor(outerPath)]);
    const buffer = bufferFor(path.join(nestedPath, "file.txt"));
    project.addBuffer(buffer);
    await nextTurn();
    assert.equal(registry.bufferOwners.get(buffer).entry.repository, outer);

    repositories.push(nested);
    registry.register(nested);
    assert.equal(registry.bufferOwners.get(buffer).entry.repository, nested);

    buffer.save();
    assert.equal(nested.scheduledStatusSnapshotRefreshCount, 1);
    assert.equal(outer.scheduledStatusSnapshotRefreshCount, 0);
  });

  it("does not refresh a stale owner after rapid buffer path changes", async (t) => {
    const firstPath = temporaryDirectory(t, "stale-buffer-refresh-first");
    const secondPath = temporaryDirectory(t, "stale-buffer-refresh-second");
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
    await nextTurn();
    assert.equal(firstRepository.scheduledStatusSnapshotRefreshCount, 0);
    assert.equal(secondRepository.scheduledStatusSnapshotRefreshCount, 0);

    resolvers.get(secondFile)(secondRepository);
    await nextTurn();
    assert.equal(firstRepository.scheduledStatusSnapshotRefreshCount, 0);
    assert.equal(secondRepository.scheduledStatusSnapshotRefreshCount, 1);
  });

  it("reports only discovery failures for the current buffer path", async (t) => {
    const root = temporaryDirectory(t, "buffer-discovery-errors");
    const firstPath = path.join(root, "first.txt");
    const nextPath = path.join(root, "next.txt");
    const pending = new Map();
    project.repositoryForPathFromProviders = (filePath) => {
      const discovery = Promise.withResolvers();
      pending.set(filePath, discovery);
      return discovery.promise;
    };
    const logError = t.mock.method(console, "error", () => {});
    const buffer = bufferFor(firstPath);
    project.addBuffer(buffer);
    buffer.setPath(nextPath);

    pending.get(firstPath).reject(new Error("The earlier lookup failed"));
    await nextTurn();
    assert.equal(logError.mock.callCount(), 0);

    const currentError = new Error("Current lookup failed");
    pending.get(nextPath).reject(currentError);
    await nextTurn();
    assert.deepEqual(
      logError.mock.calls.map((call) => call.arguments),
      [[`Unable to resolve Git repository for ${nextPath}`, currentError]],
    );
  });

  it("releases an old buffer repository after all path listeners run", async (t) => {
    const workdir = temporaryDirectory(t, "moved-buffer-repository");
    const repository = new FakeRepository(workdir);
    const buffer = bufferFor(path.join(workdir, "main.js"));
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);
    project.addBuffer(buffer);
    registry.setProjectRoots([]);
    buffer.onDidChangePath(() => assert.equal(repository.isDestroyed(), false));
    buffer.setPath(path.join(temporaryDirectory(t, "outside-repository"), "main.js"));

    await Promise.resolve();
    assert.equal(repository.isDestroyed(), true);
  });
});
