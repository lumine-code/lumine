const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const temporaryDirectory = require("../../helpers/temp-directory");
const fs = require("node:fs");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
  config,
  bufferFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry discovery", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("discovers repositories below a project root to the requested depth", async (t) => {
    const rootPath = temporaryDirectory(t, "scanned-root");
    const nestedPath = path.join(rootPath, "packages", "nested");
    fs.mkdirSync(path.join(nestedPath, ".git"), { recursive: true });
    const nested = new FakeRepository(nestedPath);
    repositories.push(nested);

    registry.setProjectRoots([directoryFor(rootPath)]);
    await registry.scanProjectRoots({ depth: 2 });

    assert.ok(registry.getRepositories().includes(nested));
  });

  it("treats a maximum repository count of zero as unlimited", async (t) => {
    registry.config = config({ "git.maxCount": 0 });
    const rootPath = temporaryDirectory(t, "unlimited-scanned-root");
    const repositoryPaths = [path.join(rootPath, "first"), path.join(rootPath, "second")];
    for (const repositoryPath of repositoryPaths) {
      repositories.push(new FakeRepository(repositoryPath));
    }

    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    await registry.scanProjectRoots({ depth: 1 });

    assert.deepEqual(registry.getRepositories(), repositories);
  });

  it("overlaps sibling discovery with a bounded batch and accepts repositories in scan order", async (t) => {
    const rootPath = temporaryDirectory(t, "parallel-scanned-root");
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
        await nextTurn();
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
    const rootPath = temporaryDirectory(t, "parallel-stale-scanned-root");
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
    const rootPath = temporaryDirectory(t, "parallel-failed-scanned-root");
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
    registry.config = config({ "git.maxCount": 2 });
    const rootPath = temporaryDirectory(t, "parallel-limited-scanned-root");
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

  it("rescans known repositories and removes vanished ones after reaching the count cap", async (t) => {
    registry.config = config({ "git.maxCount": 2 });
    const rootPath = temporaryDirectory(t, "limited-rescanned-root");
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
    registry.config = config({ "git.maxCount": 1 });
    const rootPath = temporaryDirectory(t, "limited-stale-refill-root");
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

  it("fills freed count-cap slots without pruning known repositories under another root", async (t) => {
    registry.config = config({ "git.maxCount": 2 });
    const firstRoot = temporaryDirectory(t, "limited-refill-first-root");
    const secondRoot = temporaryDirectory(t, "limited-refill-second-root");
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

  it("removes repositories that disappeared during a manual rescan", async (t) => {
    const workdir = temporaryDirectory(t, "removed-repository");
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

  it("rescans and refreshes every initialized repository cache on update", async (t) => {
    const workdir = temporaryDirectory(t, "updated-repository");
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

  it("keeps uninitialized repository snapshots lazy on update", async (t) => {
    const workdir = temporaryDirectory(t, "lazily-updated-repository");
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

  it("optionally detects repositories added and removed below a root", async (t) => {
    registry.config = config({
      "git.watchDiscovery": true,
      "git.watchDepth": 1,
    });
    const rootPath = temporaryDirectory(t, "watched-root");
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
  it("removes a repository whose .git disappears under an aliased spelling", async (t) => {
    registry.config = config({ "git.watchDiscovery": true, "git.watchDepth": 1 });

    const rawPath = temporaryDirectory(t, "aliased-repository");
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

  it("removes a moved repository even while roots, buffers, and a pin own it", async (t) => {
    const parent = temporaryDirectory(t, "moved-watched-repository-");
    const workingDirectory = path.join(parent, "checkout");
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
        { action: "modified", path: path.join(parent, "unrelated.txt") },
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
});
