const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { Emitter } = require("@lumine-code/event-kit");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const GitRepositoryProvider = require("../../../src/git/providers/repository-provider");
const { deferred } = require("../../../src/platform/file-watch/protocol");

describe("Repository filesystem lifecycle", () => {
  let directory;
  let rootPath;
  let project;
  let provider;
  let registry;

  beforeEach(() => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "lumine-repository-lifecycle-")),
    );
    rootPath = path.join(directory, "project");
    fs.mkdirSync(rootPath);
    const emitter = new Emitter();
    project = {
      getBuffers: () => [],
      getDirectories: () => [{ getPath: () => rootPath }],
      onDidAddBuffer: (callback) => emitter.on("did-add-buffer", callback),
      onDidChangeFiles: (callback) => emitter.on("did-change-files", callback),
      repositoryForPathFromProviders: (filePath) => provider.repositoryForPath(filePath),
      repositoryForPathFromProvidersCached: (filePath) => provider.getRepositoryForPath(filePath),
      commitRepositoryForPath: (repository, filePath) =>
        provider.commitRepositoryForPath(repository, filePath),
      abandonRepositoryForPath: (repository, filePath) =>
        provider.abandonRepositoryForPath(repository, filePath),
      invalidateRepositoryPathCache() {},
      emitter,
    };
    const values = { "git.watchDiscovery": true, "git.watchDepth": 2, "git.scanDepth": 2 };
    registry = new RepositoryRegistry({ project, config: { get: (key) => values[key] } });
    provider = new GitRepositoryProvider({
      isRegistered: (repository) => registry.hasRepository(repository),
    });
    registry.setProjectRoots(project.getDirectories(), { scan: false });
  });

  afterEach(async () => {
    registry.destroy();
    await registry.fileChangeValidationTail;
    await new Promise((resolve) => setImmediate(resolve));
    provider.sweepUnregisteredRepositories();
    project.emitter.dispose();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function copyRepository(targetPath) {
    fs.cpSync(
      path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "fixtures",
        "git",
        "working-dir",
      ),
      targetPath,
      {
        recursive: true,
      },
    );
    fs.renameSync(path.join(targetPath, "git.git"), path.join(targetPath, ".git"));
    return targetPath;
  }

  function gitInit(targetPath, { bare = false } = {}) {
    const result = spawnSync(
      "git",
      ["init", "--quiet", "--initial-branch=main", ...(bare ? ["--bare"] : []), targetPath],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(result.status, 0, result.stderr);
  }

  for (const readyEntry of ["HEAD", "objects", "refs"]) {
    it(`discovers git init completed with ${readyEntry} after the .git directory's initial notification`, async () => {
      const workdir = path.join(rootPath, "initialized");
      fs.mkdirSync(path.join(workdir, ".git"), { recursive: true });
      await registry.handleProjectFileChanges([
        { action: "created", path: path.join(workdir, ".git") },
      ]);
      assert.equal(registry.getForPath(workdir), null);

      gitInit(workdir);
      await registry.handleProjectFileChanges([
        { action: "created", path: path.join(workdir, ".git", readyEntry) },
      ]);
      assert.equal(
        path.normalize(registry.getForPath(workdir)?.getWorkingDirectory() || ""),
        workdir,
      );
    });

    it(`removes and rediscovers a repository whose ${readyEntry} is removed and restored`, async () => {
      const workdir = copyRepository(path.join(rootPath, "restored-metadata"));
      const original = await registry.resolveForPath(workdir);
      const metadata = path.join(workdir, ".git", readyEntry);
      const savedMetadata = path.join(directory, "saved-metadata");
      fs.renameSync(metadata, savedMetadata);
      await registry.handleProjectFileChanges([{ action: "deleted", path: metadata }]);
      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(original.isDestroyed(), true);

      fs.renameSync(savedMetadata, metadata);
      await registry.handleProjectFileChanges([{ action: "created", path: metadata }]);
      const replacement = registry.getForPath(workdir);
      assert.notEqual(replacement, null);
      assert.notEqual(replacement, original);
      assert.deepEqual(replacement.getGitDirectoryIdentity(), original.getGitDirectoryIdentity());
    });
  }

  it("discovers bare git init completed after the root-directory notification", async () => {
    const workdir = path.join(rootPath, "bare.git");
    fs.mkdirSync(workdir);
    await registry.handleProjectFileChanges([{ action: "created", path: workdir }]);
    assert.equal(registry.getForPath(workdir), null);
    gitInit(workdir, { bare: true });
    await registry.handleProjectFileChanges([
      { action: "created", path: path.join(workdir, "HEAD") },
    ]);
    const repository = registry.getForPath(workdir);
    assert.notEqual(repository, null);
    assert.equal(repository.getWorkingDirectory(), null);
    assert.equal(path.normalize(repository.getPath()), workdir);
  });

  it("forgets registry ownership when .git is removed and registers its replacement", async () => {
    const workdir = copyRepository(path.join(rootPath, "reinitialized"));
    const original = await registry.resolveForPath(workdir);
    fs.rmSync(path.join(workdir, ".git"), { recursive: true });
    await registry.handleProjectFileChanges([
      { action: "deleted", path: path.join(workdir, ".git") },
    ]);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(registry.hasRepository(original), false);
    assert.equal(original.isDestroyed(), true);

    gitInit(workdir);
    await registry.handleProjectFileChanges([
      { action: "created", path: path.join(workdir, ".git") },
    ]);
    const replacement = registry.getForPath(workdir);
    assert.notEqual(replacement, null);
    assert.notEqual(replacement, original);
    assert.notDeepEqual(replacement.getGitDirectoryIdentity(), original.getGitDirectoryIdentity());
  });

  it("does not resurrect a scan result whose .git disappeared while discovery was pending", async () => {
    const workdir = copyRepository(path.join(rootPath, "pending"));
    const started = deferred();
    const finish = deferred();
    const discover = project.repositoryForPathFromProviders;
    project.repositoryForPathFromProviders = async (filePath) => {
      const repository = await discover(filePath);
      if (filePath === workdir && repository) {
        started.resolve(repository);
        await finish.promise;
      }
      return repository;
    };
    const scan = registry.scanProjectRoots();
    const obsolete = await started.promise;
    try {
      fs.rmSync(path.join(workdir, ".git"), { recursive: true });
      await registry.handleProjectFileChanges([
        { action: "deleted", path: path.join(workdir, ".git") },
      ]);
    } finally {
      finish.resolve();
    }
    await scan;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(obsolete.isDestroyed(), true);
    assert.equal(provider.pendingDescriptorsByPath.size, 0);
  });

  it("rejects a stale completed result waiting behind another scan candidate", async () => {
    const firstPath = copyRepository(path.join(rootPath, "a-first"));
    const laterPath = copyRepository(path.join(rootPath, "b-later"));
    const firstStarted = deferred();
    const laterStarted = deferred();
    const finish = deferred();
    const discover = project.repositoryForPathFromProviders;
    project.repositoryForPathFromProviders = async (filePath) => {
      const repository = await discover(filePath);
      if (filePath === firstPath && repository) {
        firstStarted.resolve(repository);
        await finish.promise;
      }
      if (filePath === laterPath && repository) laterStarted.resolve(repository);
      return repository;
    };
    const scan = registry.scanProjectRoots();
    const [first, obsolete] = await Promise.all([firstStarted.promise, laterStarted.promise]);
    await new Promise((resolve) => setImmediate(resolve));
    try {
      fs.rmSync(path.join(laterPath, ".git"), { recursive: true });
      await registry.handleProjectFileChanges([
        { action: "deleted", path: path.join(laterPath, ".git") },
      ]);
    } finally {
      finish.resolve();
    }
    await scan;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(registry.getRepositories(), [first]);
    assert.equal(obsolete.isDestroyed(), true);
  });

  it("accepts a scan's fresh retry after a delayed .git creation hint", async () => {
    const workdir = copyRepository(path.join(rootPath, "delayed-creation"));
    const discovered = [];
    const discover = project.repositoryForPathFromProviders;
    project.repositoryForPathFromProviders = async (filePath) => {
      const repository = await discover(filePath);
      if (filePath === workdir && repository) {
        discovered.push(repository);
        if (discovered.length === 1) {
          registry.recordRepositoryDiscoveryChanges([
            { action: "created", path: path.join(workdir, ".git") },
          ]);
        }
      }
      return repository;
    };
    await registry.scanProjectRoots();
    assert.equal(discovered.length, 2);
    assert.equal(discovered[0].isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), [discovered[1]]);
    assert.equal(registry.getForPath(workdir), discovered[1]);
  });

  it("does not retry an authoritative negative discovery after a topology hint", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "negative-discovery"));
    const lookup = t.mock.method(project, "repositoryForPathFromProviders", async () => {
      registry.recordRepositoryDiscoveryChanges([
        { action: "created", path: path.join(workdir, ".git") },
      ]);
      return null;
    });
    assert.equal(await registry.resolveForPath(workdir), null);
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("registers an initialized repository after separate directory and metadata notices", async (t) => {
    const workdir = path.join(rootPath, "separate-init-notices");
    const initializeRepository = t.mock.fn((directory) => gitInit(directory));
    registry.addOperationProvider({ initializeRepository });
    const hints = [".git", ".git/config", ".git/refs", ".git/HEAD", ".git/objects"];
    const attempts = [];
    t.mock.method(project, "repositoryForPathFromProviders", async (filePath, options) => {
      const repository = await provider.repositoryForPath(filePath);
      if (filePath === workdir) {
        assert.ok(repository);
        const hint = hints[attempts.length];
        attempts.push({ repository, options });
        if (hint)
          registry.recordRepositoryDiscoveryChanges([
            { action: "created", path: path.join(workdir, hint) },
          ]);
      }
      return repository;
    });

    const registered = await registry.initialize(workdir);
    assert.equal(initializeRepository.mock.callCount(), 1);
    assert.equal(attempts.length, hints.length + 1);
    assert.ok(attempts.slice(1).every(({ options }) => options.refresh && !options.joinPending));
    assert.ok(attempts.slice(0, -1).every(({ repository }) => repository.isDestroyed()));
    assert.ok(registered === attempts.at(-1).repository);
    assert.ok(registry.getForPath(workdir) === registered);
    assert.equal(provider.pendingDescriptorsByPath.size, 0);
  });

  it("never registers a stale result under continuous repository changes", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "continuous-notices"));
    let attempts = 0;
    t.mock.method(project, "repositoryForPathFromProviders", async (filePath) => {
      assert.ok(++attempts <= 6, "discovery must stop when the metadata never settles");
      const repository = await provider.repositoryForPath(filePath);
      registry.recordRepositoryDiscoveryChanges([
        { action: "updated", path: path.join(workdir, ".git", "config") },
      ]);
      return repository;
    });
    assert.equal(await registry.resolveForPath(workdir), null);
    await Promise.resolve();
    assert.ok(attempts > 1);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(provider.pendingDescriptorsByPath.size, 0);
  });

  it("does not retry a provider facade destroyed before its discovery returns", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "destroyed-discovery"));
    const lookup = t.mock.method(project, "repositoryForPathFromProviders", async (filePath) => {
      const repository = await provider.repositoryForPath(filePath);
      registry.recordRepositoryDiscoveryChanges([
        { action: "created", path: path.join(workdir, ".git") },
      ]);
      repository.destroy();
      return repository;
    });
    assert.equal(await registry.resolveForPath(workdir), null);
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(provider.pendingDescriptorsByPath.size, 0);
  });

  it("rejects topology changed while the scan awaits its destination guard", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "guard-race"));
    const started = deferred();
    const finish = deferred();
    const discovered = [];
    const discover = project.repositoryForPathFromProviders;
    project.repositoryForPathFromProviders = async (filePath) => {
      const repository = await discover(filePath);
      if (filePath === workdir && repository) discovered.push(repository);
      return repository;
    };
    let checks = 0;
    t.mock.method(registry, "isFileMoveDestinationAsync", async (filePath) => {
      if (filePath === workdir && ++checks === 2) {
        started.resolve();
        await finish.promise;
      }
      return false;
    });
    const scan = registry.scanProjectRoots();
    await started.promise;
    try {
      fs.rmSync(path.join(workdir, ".git"), { recursive: true });
      await registry.handleProjectFileChanges([
        { action: "deleted", path: path.join(workdir, ".git") },
      ]);
    } finally {
      finish.resolve();
    }
    await scan;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].isDestroyed(), true);
  });

  it("keeps discovery current through unrelated working-tree writes", async () => {
    const workdir = copyRepository(path.join(rootPath, "busy"));
    const started = deferred();
    const finish = deferred();
    const discover = project.repositoryForPathFromProviders;
    project.repositoryForPathFromProviders = async (filePath) => {
      const repository = await discover(filePath);
      if (filePath === workdir && repository) {
        started.resolve(repository);
        await finish.promise;
      }
      return repository;
    };
    const scan = registry.scanProjectRoots();
    const repository = await started.promise;
    try {
      fs.writeFileSync(path.join(workdir, "unrelated.txt"), "changed");
      await registry.handleProjectFileChanges([
        { action: "created", path: path.join(workdir, "unrelated.txt") },
        { action: "updated", path: path.join(workdir, "unrelated.txt") },
      ]);
    } finally {
      finish.resolve();
    }
    await scan;
    assert.deepEqual(registry.getRepositories(), [repository]);
    assert.equal(repository.isDestroyed(), false);
  });

  it("keeps object bursts and existing HEAD writes out of filesystem rediscovery", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "busy-metadata"));
    const repository = await registry.resolveForPath(workdir);
    const objects = path.join(workdir, ".git", "objects", "ab");
    fs.mkdirSync(objects, { recursive: true });
    const events = Array.from({ length: 1000 }, (_, index) => {
      const objectPath = path.join(objects, index.toString(16).padStart(38, "0"));
      fs.writeFileSync(objectPath, "object contents");
      return { action: "created", path: objectPath };
    });
    const discovery = t.mock.method(project, "repositoryForPathFromProviders");
    const stat = t.mock.method(fs.promises, "stat");
    const status = t.mock.method(repository, "scheduleStatusSnapshotRefresh");
    const refs = t.mock.method(repository, "scheduleRefsSnapshotRefresh");
    events.push({ action: "updated", path: path.join(workdir, ".git", "HEAD") });
    await registry.handleProjectFileChanges(events);
    assert.equal(discovery.mock.callCount(), 0);
    assert.equal(stat.mock.callCount(), 0);
    assert.equal(status.mock.callCount(), 1);
    assert.equal(refs.mock.callCount(), 1);
  });

  it("refreshes refs after a condensed update to the refs directory", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "condensed-refs"));
    const repository = await registry.resolveForPath(workdir);
    const status = t.mock.method(repository, "scheduleStatusSnapshotRefresh");
    const refs = t.mock.method(repository, "scheduleRefsSnapshotRefresh");
    await registry.handleProjectFileChanges([
      { action: "updated", path: path.join(workdir, ".git", "refs") },
    ]);
    assert.equal(status.mock.callCount(), 1);
    assert.equal(refs.mock.callCount(), 1);
  });

  it("keeps copies distinct and does not correlate removal with an unrelated copy", async () => {
    const source = copyRepository(path.join(rootPath, "source"));
    const original = await registry.resolveForPath(source);
    const copiedPath = path.join(rootPath, "copy");
    fs.cpSync(source, copiedPath, { recursive: true });
    await registry.handleProjectFileChanges([{ action: "created", path: copiedPath }]);
    const copied = registry.getForPath(copiedPath);
    assert.notEqual(copied, null);
    assert.notEqual(copied, original);
    assert.notDeepEqual(copied.getGitDirectoryIdentity(), original.getGitDirectoryIdentity());
    assert.equal(registry.getRepositories().length, 2);

    fs.rmSync(source, { recursive: true });
    await registry.handleProjectFileChanges([{ action: "deleted", path: source }]);
    assert.deepEqual(registry.getRepositories(), [copied]);
    assert.equal(copied.isDestroyed(), false);
    assert.equal(original.isDestroyed(), true);
  });

  it("replaces a moved repository within the project and removes one moved outside it", async () => {
    const source = copyRepository(path.join(rootPath, "source"));
    const original = await registry.resolveForPath(source);
    const movedPath = path.join(rootPath, "moved");
    fs.renameSync(source, movedPath);
    await registry.handleProjectFileChanges([
      { action: "deleted", path: source },
      { action: "created", path: movedPath },
    ]);
    const moved = registry.getForPath(movedPath);
    assert.notEqual(moved, null);
    assert.notEqual(moved, original);
    assert.deepEqual(moved.getGitDirectoryIdentity(), original.getGitDirectoryIdentity());
    assert.equal(original.isDestroyed(), true);
    assert.equal(registry.getForPath(source), null);

    fs.renameSync(movedPath, path.join(directory, "outside"));
    await registry.handleProjectFileChanges([{ action: "deleted", path: movedPath }]);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(moved.isDestroyed(), true);
  });

  it("discovers a repository moved into the project from an external directory", async () => {
    const outside = copyRepository(path.join(directory, "outside"));
    const destination = path.join(rootPath, "arrived");
    fs.renameSync(outside, destination);
    await registry.handleProjectFileChanges([{ action: "created", path: destination }]);
    assert.equal(
      path.normalize(registry.getForPath(destination)?.getWorkingDirectory() || ""),
      destination,
    );
    assert.equal(registry.getRepositories().length, 1);
  });

  it("rejects a queued write after the repository is replaced without invoking its provider", async (t) => {
    const workdir = copyRepository(path.join(rootPath, "queued"));
    const repository = await registry.resolveForPath(workdir);
    const started = deferred();
    const finish = deferred();
    const writes = [];
    const create = t.mock.fn(() => ({
      async commit(message) {
        writes.push(message);
        if (message === "first") {
          started.resolve();
          await finish.promise;
        }
        return message;
      },
      getOperationRefreshHint: () => "none",
    }));
    registry.addOperationProvider({ createRepositoryOperations: create });
    const first = registry.performOperation(repository, "commit", ["first"]);
    await started.promise;
    const queued = registry.performOperation(repository, "commit", ["queued"]).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    try {
      fs.rmSync(path.join(workdir, ".git"), { recursive: true });
      gitInit(workdir);
      await registry.handleProjectFileChanges([
        { action: "deleted", path: path.join(workdir, ".git") },
        { action: "created", path: path.join(workdir, ".git") },
      ]);
      assert.equal(repository.isDestroyed(), true);
    } finally {
      finish.resolve();
    }
    await first;
    const outcome = await queued;
    assert.equal(outcome.error?.code, "ERR_GIT_REPOSITORY_DESTROYED");
    assert.deepEqual(writes, ["first"]);
    assert.equal(create.mock.callCount(), 1);
  });
});
