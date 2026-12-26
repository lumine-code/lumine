const RepositoryMoveLedger = require("../../../src/git/registry/move-ledger");
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const fs = require("node:fs");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
  config,
  normalize,
  contains,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry move discovery", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("replaces a repository moved within one watched project root", async (t) => {
    const rootPath = temporaryDirectory(t, "moved-within-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath);
    repositories.push(original);
    registry.notificationManager = { addWarning: t.mock.fn() };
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

  it("reconciles a created path after background refresh removes the old repository", async (t) => {
    const rootPath = temporaryDirectory(t, "background-moved-repository-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath);
    repositories.push(original);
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

  it("rediscovers a nested repository from condensed parent move events", async (t) => {
    const rootPath = temporaryDirectory(t, "condensed-parent-move-root");
    const originalParentPath = path.join(rootPath, "packages");
    const movedParentPath = path.join(rootPath, "packages-renamed");
    const nestedPath = path.join(originalParentPath, "nested-repository");
    const movedNestedPath = path.join(movedParentPath, "nested-repository");
    const original = new FakeRepository(nestedPath);
    repositories.push(original);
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

  it("enriches an unavailable tombstone with a later condensed parent deletion", async (t) => {
    const rootPath = temporaryDirectory(t, "late-condensed-parent-move-root");
    const originalParentPath = path.join(rootPath, "packages");
    const movedParentPath = path.join(rootPath, "packages-renamed");
    const nestedPath = path.join(originalParentPath, "nested-repository");
    const movedNestedPath = path.join(movedParentPath, "nested-repository");
    const original = new FakeRepository(nestedPath);
    repositories.push(original);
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

  it("does not commit a moved repository outside every project root", async (t) => {
    const rootPath = temporaryDirectory(t, "out-of-root-move-root");
    const outsideRoot = temporaryDirectory(t, "out-of-root-move-destination");
    const originalPath = path.join(rootPath, "repository");
    const movedPath = path.join(outsideRoot, "repository");
    const original = new FakeRepository(originalPath);
    repositories.push(original);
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
    const rootPath = temporaryDirectory(t, "moved-configured-worktree-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    const gitDirectory = temporaryDirectory(t, "moved-configured-worktree-gitdir");
    fs.mkdirSync(originalPath);
    const original = new FakeRepository(originalPath, gitDirectory);
    repositories.push(original);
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

  it("keeps discovery opt-in for an unknown moved repository", async (t) => {
    const rootPath = temporaryDirectory(t, "unknown-renamed-repository-root");
    const originalPath = path.join(rootPath, "original");
    const movedPath = path.join(rootPath, "renamed");
    fs.mkdirSync(originalPath);
    const unknown = new FakeRepository(originalPath);
    repositories.push(unknown);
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
    const ledger = new RepositoryMoveLedger(registry);
    const generation = registry.fileChangeGeneration;
    const recordedAt = Date.now();
    for (let index = 0; index < 4096; index++) {
      const candidatePath = path.join("C:\\ledger", String(index));
      const key = normalize(candidatePath);
      ledger.createdPaths.set(key, {
        key,
        path: candidatePath,
        generation,
        recordedAt,
        revision: index,
      });
    }
    const laterPath = path.join("C:\\ledger", "later");

    await ledger.rememberCreatedPaths(
      [{ action: "created", kind: "directory", path: laterPath }],
      generation,
    );

    assert.equal(ledger.createdPaths.size, 4096);
    assert.equal(ledger.createdPaths.has(normalize(laterPath)), true);
    assert.equal(ledger.createdPaths.has(normalize(path.join("C:\\ledger", "0"))), false);
  });

  it("does not pair a removed repository with an unrelated created repository", async (t) => {
    const rootPath = temporaryDirectory(t, "unrelated-repository-correlation-root");
    const removedPath = path.join(rootPath, "removed");
    const createdPath = path.join(rootPath, "created");
    fs.mkdirSync(removedPath);
    fs.mkdirSync(createdPath);
    const removedRepository = new FakeRepository(removedPath);
    const unrelatedRepository = new FakeRepository(createdPath);
    repositories.push(removedRepository, unrelatedRepository);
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
    const workingDirectory = temporaryDirectory(t, "renamed-marker-worktree");
    const markerPath = path.join(workingDirectory, ".git");
    const renamedMarkerPath = path.join(workingDirectory, ".git-old");
    const original = new FakeRepository(workingDirectory);
    repositories.push(original);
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
    const rootPath = temporaryDirectory(t, "ordinary-created-directory-root");
    const repository = new FakeRepository(rootPath);
    repositories.push(repository);
    const discover = t.mock.method(project, "repositoryForPathFromProviders");
    registry.config = config({ "git.watchDiscovery": true, "git.watchDepth": 1 });
    registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
    registry.register(repository);
    discover.mock.resetCalls();
    const ordinaryDirectory = path.join(rootPath, "ordinary");
    fs.mkdirSync(ordinaryDirectory);

    await registry.handleProjectFileChanges([{ action: "created", path: ordinaryDirectory }]);

    assert.equal(discover.mock.callCount(), 0);
  });

  it("removes a nested repository from one condensed parent-directory event", async (t) => {
    const rootPath = temporaryDirectory(t, "nested-parent-removal-root");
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

  it("removes a stale repository when its background refresh reports it unavailable", (t) => {
    const workingDirectory = temporaryDirectory(t, "unavailable-repository");
    const repository = new FakeRepository(workingDirectory);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workingDirectory)], { scan: false });

    repository.becomeUnavailable();

    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("removes a repository when its gitfile marker is retargeted in place", async (t) => {
    const workingDirectory = temporaryDirectory(t, "retargeted-marker-worktree");
    const metadataRoot = temporaryDirectory(t, "retargeted-marker-metadata");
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

  it("keeps a valid markerless core.worktree repository", async (t) => {
    const workingDirectory = temporaryDirectory(t, "configured-worktree");
    const metadataRoot = temporaryDirectory(t, "configured-worktree-metadata");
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
    const workingDirectory = temporaryDirectory(t, "deleted-path-batch-repository");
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
});
