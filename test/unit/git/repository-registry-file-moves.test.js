const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const fs = require("node:fs");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const {
  createRegistry,
  FakeRepository,
  directoryFor,
  config,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry file moves", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  describe("explicit file moves", () => {
    let rootPath, originalPath, destinationPath, original;
    beforeEach((t) => {
      rootPath = temporaryDirectory(t, "explicit-repository-move");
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

    it("does not suppress the destination if a repository cannot describe its move", (t) => {
      const failure = new Error("metadata read failed");
      const getPath = t.mock.method(original, "getPath", () => {
        throw failure;
      });
      try {
        assert.throws(begin, (error) => error === failure);
        assert.equal(registry.isFileMoveDestination(destinationPath), false);
      } finally {
        getPath.mock.restore();
      }
    });

    it("retires the move on detach even when the same project is immediately reattached", async (t) => {
      const { rename, transaction } = begin();
      await transaction.ready;
      registry.detachProject(project);
      registry.attachProject(project);
      const discover = t.mock.method(registry, "discoverRepositoriesForFileChanges");
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
      await transaction.complete([rename]);
      assert.equal(discover.mock.callCount(), 0);
    });

    it("releases the destination on failed preparation without requiring completion", async () => {
      const transaction = registry.beginFileMove([
        { oldPath: null, newPath: destinationPath, isDirectory: true },
      ]);
      await assert.rejects(transaction.ready, TypeError);
      assert.equal(registry.isFileMoveDestination(destinationPath), false);
      await assert.rejects(transaction.complete(), TypeError);
    });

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
});
