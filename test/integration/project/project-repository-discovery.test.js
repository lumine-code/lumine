const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Project = require("../../../src/project/project");
const ServiceHub = require("../../../src/packages/service-hub");
const GitRepository = require("../../../src/git/git-repository");
const RepositoryRegistry = require("../../../src/git/repository-registry");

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

describe("Project repository discovery", () => {
  let registry, project, workingDirectory, fileWatchHandle;

  beforeEach(() => {
    workingDirectory = fs.realpathSync.native(
      copyRepository(globalThis.createTempDirectory("project-discovery-repository")),
    );
    registry = new RepositoryRegistry({ config: lumine.config });
    // A copied .git directory can still produce native creation notifications.
    // Those legitimately invalidate an in-flight descriptor. Control this
    // fixture's watcher epoch while keeping filesystem discovery real.
    fileWatchHandle = {
      ready: Promise.resolve(),
      dispose() {},
      onDidChange(callback) {
        this.didChange = callback;
      },
      onDidInvalidate() {},
      onDidError() {},
    };
    project = new Project({
      repositoryRegistry: registry,
      config: lumine.config,
      grammarRegistry: lumine.grammars,
      notificationManager: lumine.notifications,
      packageManager: { serviceHub: new ServiceHub() },
      fileWatchClient: { watchDirectory: () => fileWatchHandle },
    });
  });

  afterEach(async () => {
    project.destroy();
    registry.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    for (const provider of project.repositoryDiscovery.repositoryProviders)
      provider.sweepUnregisteredRepositories?.();
  });

  it("shares a pending explicit lookup with the automatic scan when its project root is added", async (t) => {
    const entered = Promise.withResolvers();
    const finishCandidate = Promise.withResolvers();
    const finishSecondLookup = Promise.withResolvers();
    const stat = fs.promises.stat.bind(fs.promises);
    const metadataPath = path.join(workingDirectory, ".git");
    let holdCandidate = true;
    t.mock.method(fs.promises, "stat", async (filePath, options) => {
      const value = await stat(filePath, options);
      if (path.resolve(filePath) === metadataPath) {
        if (holdCandidate && options?.bigint !== true) {
          holdCandidate = false;
          entered.resolve();
          await finishCandidate.promise;
        }
      }
      return value;
    });
    const provider = project.repositoryDiscovery.repositoryProviders[0];
    const lookup = provider.repositoryForPath.bind(provider);
    let lookupCount = 0;
    const providerLookups = t.mock.method(provider, "repositoryForPath", async (filePath) => {
      const call = ++lookupCount;
      const repository = await lookup(filePath);
      if (call === 2) {
        // Hold a duplicate scan result so its registration cannot mask the
        // failed explicit discovery that the newer provider call superseded.
        await finishSecondLookup.promise;
      }
      return repository;
    });
    const lookups = t.mock.method(project, "repositoryForPathFromProviders");
    const scanned = Promise.withResolvers();
    const scan = registry.scanProjectRoots.bind(registry);
    t.mock.method(registry, "scanProjectRoots", async (...args) => {
      const result = await scan(...args);
      scanned.resolve(result);
      return result;
    });
    project.setPaths([workingDirectory]);
    const explicit = project.repositoryForPath(workingDirectory);
    await entered.promise;
    try {
      await conditionPromise(() => lookups.mock.callCount() >= 2, "automatic project discovery");
      finishCandidate.resolve();
      assert.ok((await explicit) instanceof GitRepository);
      assert.equal(providerLookups.mock.callCount(), 1);
    } finally {
      finishCandidate.resolve();
      finishSecondLookup.resolve();
      await scanned.promise;
    }
  });

  it("revalidates a pending lookup when its watcher reports newly created Git metadata", async (t) => {
    const entered = Promise.withResolvers();
    const finishCandidate = Promise.withResolvers();
    const stat = fs.promises.stat.bind(fs.promises);
    const metadataPath = path.join(workingDirectory, ".git");
    let holdCandidate = true;
    t.mock.method(fs.promises, "stat", async (filePath, options) => {
      const value = await stat(filePath, options);
      if (holdCandidate && path.resolve(filePath) === metadataPath && options?.bigint !== true) {
        holdCandidate = false;
        entered.resolve();
        await finishCandidate.promise;
      }
      return value;
    });
    const provider = project.repositoryDiscovery.repositoryProviders[0];
    const providerLookups = t.mock.method(provider, "repositoryForPath");
    project.setPaths([workingDirectory]);
    const explicit = project.repositoryForPath(workingDirectory);
    await entered.promise;
    try {
      fileWatchHandle.didChange([{ action: "created", kind: "directory", path: metadataPath }]);
      await conditionPromise(
        () => providerLookups.mock.callCount() > 1,
        "fresh metadata discovery",
      );
      finishCandidate.resolve();
      const repository = await explicit;
      assert.ok(repository instanceof GitRepository);
      await registry.fileChangeValidationTail;
      assert.equal(registry.getForPath(workingDirectory), repository);
      assert.equal(repository.isDestroyed(), false);
    } finally {
      finishCandidate.resolve();
    }
  });

  for (const change of ["a retargeted directory alias", "replaced Git metadata"]) {
    it(`keeps explicit refresh fresh after ${change} before watcher notification`, async (t) => {
      const entered = Promise.withResolvers();
      const finishOlder = Promise.withResolvers();
      const stat = fs.promises.stat.bind(fs.promises);
      const metadataPath = path.join(workingDirectory, ".git");
      let hold = true;
      t.mock.method(fs.promises, "stat", async (filePath, options) => {
        const value = await stat(filePath, options);
        if (hold && path.resolve(filePath) === metadataPath && options?.bigint === true) {
          hold = false;
          entered.resolve(value);
          await finishOlder.promise;
        }
        return value;
      });
      let lookupPath = workingDirectory;
      if (change === "a retargeted directory alias") {
        lookupPath = path.join(globalThis.createTempDirectory("project-discovery-alias"), "alias");
        fs.symlinkSync(
          workingDirectory,
          lookupPath,
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const older = project.repositoryForPath(lookupPath);
      const originalIdentity = await entered.promise;
      let expectedWorkingDirectory = workingDirectory;
      try {
        if (change === "a retargeted directory alias") {
          expectedWorkingDirectory = copyRepository(
            globalThis.createTempDirectory("project-discovery-new-target"),
          );
          fs.unlinkSync(lookupPath);
          fs.symlinkSync(
            expectedWorkingDirectory,
            lookupPath,
            process.platform === "win32" ? "junction" : "dir",
          );
        } else {
          const savedMetadata = path.join(workingDirectory, "saved-metadata.git");
          fs.renameSync(metadataPath, savedMetadata);
          fs.cpSync(savedMetadata, metadataPath, { recursive: true });
        }
        const current = await project.repositoryForPath(lookupPath, { refresh: true });
        assert.ok(current instanceof GitRepository);
        assert.equal(
          path.resolve(current.getWorkingDirectory()),
          fs.realpathSync.native(expectedWorkingDirectory),
        );
        const identity = current.getGitDirectoryIdentity();
        assert.notEqual(identity.inode, String(originalIdentity.ino));
      } finally {
        // End the older consumer's lifecycle before releasing its old reads;
        // the explicit refresh above must complete independently of those reads.
        project.destroy();
        finishOlder.resolve();
        assert.equal(await older, null);
      }
    });
  }
});
