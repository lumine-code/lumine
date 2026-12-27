const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const fs = require("@lumine-code/fs-plus");
const Project = require("../../../src/project/project");
const RepositoryDiscovery = require("../../../src/git/registry/repository-discovery");
const GitRepository = require("../../../src/git/git-repository");
const ProjectDirectory = require("../../../src/project/directories/project-directory");

describe("Project repositories", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  describe("when a custom repository-provider service is provided", () => {
    let fakeRepositoryProvider, fakeRepository;

    beforeEach(() => {
      fakeRepository = {
        workingDirectory: null,
        destroyed: false,
        getWorkingDirectory() {
          return this.workingDirectory;
        },
        getPath() {
          return path.join(this.workingDirectory, ".git");
        },
        isDestroyed() {
          return this.destroyed;
        },
        onDidDestroy() {
          return { dispose() {} };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      fakeRepositoryProvider = {
        repositoryForPath(filePath) {
          fakeRepository.workingDirectory = filePath;
          return Promise.resolve(fakeRepository);
        },
        getRepositoryForPath(filePath) {
          fakeRepository.workingDirectory = filePath;
          return fakeRepository;
        },
      };
    });

    it("uses it to create repositories for any paths that need one", async () => {
      const projectPath = globalThis.createTempDirectory("lumine-project");
      lumine.project.setPaths([projectPath]);
      assert.equal(lumine.repositories.getForPath(projectPath), null);

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      assert.equal(await lumine.repositories.resolveForPath(projectPath), fakeRepository);
    });

    it("allows a newly provided repository to become the nearest repository", async () => {
      const projectPath = lumine.project.getPaths()[0];
      const repository = await lumine.repositories.resolveForPath(projectPath);
      assert.ok(repository);

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      assert.equal(await lumine.repositories.resolveForPath(projectPath), fakeRepository);
      assert.equal(repository.isDestroyed(), false);
    });

    it("stops using it to create repositories when the service is removed", () => {
      lumine.project.setPaths([]);

      const disposable = lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );

      disposable.dispose();
      const projectPath = globalThis.createTempDirectory("lumine-project");
      lumine.project.addPath(projectPath);
      assert.equal(lumine.repositories.getForPath(projectPath), null);
    });

    it("discards an in-flight result from a provider that was removed", async () => {
      lumine.project.setPaths([]);
      const projectPath = globalThis.createTempDirectory("removed-repository-provider");
      let resolveRepository;
      const disposable = lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        {
          repositoryForPath: () =>
            new Promise((resolve) => {
              resolveRepository = resolve;
            }),
        },
      );

      const pending = lumine.repositories.resolveForPath(projectPath);
      await Promise.resolve();
      disposable.dispose();
      resolveRepository(fakeRepository);

      assert.equal(await pending, null);
      await Promise.resolve();
      assert.ok(!lumine.repositories.getRepositories().includes(fakeRepository));
    });
  });

  describe("when a custom directory-provider service is provided", () => {
    class DummyDirectory {
      constructor(aPath) {
        this.path = aPath;
      }
      getPath() {
        return this.path;
      }
      getFile() {
        return {
          existsSync() {
            return false;
          },
        };
      }
      getSubdirectory() {
        return {
          existsSync() {
            return false;
          },
        };
      }
      isRoot() {
        return true;
      }
      existsSync() {
        return this.path.endsWith("does-exist");
      }
      contains(filePath) {
        return filePath.startsWith(this.path);
      }
      onDidChangeFiles(callback) {
        onDidChangeFilesCallback = callback;
        return { dispose: () => {} };
      }
    }

    let serviceDisposable = null;
    let onDidChangeFilesCallback = null;

    beforeEach(() => {
      serviceDisposable = lumine.packages.serviceHub.provide(
        "project.directory-provider",
        "1.0.0",
        {
          directoryForURISync(uri) {
            if (uri.startsWith("ssh://")) {
              return new DummyDirectory(uri);
            } else {
              return null;
            }
          },
        },
      );
      onDidChangeFilesCallback = null;
    });

    it("uses the provider's custom directories for any paths that it handles", () => {
      const localPath = globalThis.createTempDirectory("local-path");
      const remotePath = "ssh://foreign-directory:8080/does-exist";

      lumine.project.setPaths([localPath, remotePath]);

      let directories = lumine.project.getDirectories();
      assert.equal(directories[0].getPath(), localPath);
      assert.equal(directories[0] instanceof ProjectDirectory, true);
      assert.equal(directories[1].getPath(), remotePath);
      assert.equal(directories[1] instanceof DummyDirectory, true);

      // It does not add new remote paths that do not exist
      const nonExistentRemotePath = "ssh://another-directory:8080/does-not-exist";
      lumine.project.addPath(nonExistentRemotePath);
      assert.equal(lumine.project.getDirectories().length, 2);

      // It adds new remote paths if their directories exist.
      const newRemotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.addPath(newRemotePath);
      directories = lumine.project.getDirectories();
      assert.equal(directories[2].getPath(), newRemotePath);
      assert.equal(directories[2] instanceof DummyDirectory, true);
    });

    it("stops using the provider when the service is removed", () => {
      serviceDisposable.dispose();
      lumine.project.setPaths(["ssh://foreign-directory:8080/does-exist"]);
      assert.equal(lumine.project.getDirectories().length, 0);
    });

    it("uses the custom onDidChangeFiles as the watcher if available", async (t) => {
      // Ensure that all preexisting watchers are stopped
      await lumine.fileWatchClient.disposeAll();

      const remotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.setPaths([remotePath]);
      await lumine.project.getWatcherPromise(remotePath);

      assert.notEqual(onDidChangeFilesCallback, null);

      const changeSpy = t.mock.fn();
      const disposable = lumine.project.onDidChangeFiles(changeSpy);

      const events = [{ action: "created", path: remotePath + "/test.txt" }];
      onDidChangeFilesCallback(events);

      globalThis.assertCalledWith(changeSpy, events);
      disposable.dispose();
    });
  });

  describe(".repositoryForDirectory(directory)", () => {
    it("resolves to null when the directory does not have a repository", async () => {
      const directory = new ProjectDirectory("/tmp");
      const result = await lumine.project.repositoryForDirectory(directory);

      assert.equal(result, null);
      assert.ok(lumine.project.repositoryDiscovery.repositoryProviders.length > 0);
      assert.equal(
        lumine.project.repositoryDiscovery.repositoryPromisesByPath.has(
          path.resolve(directory.getPath()),
        ),
        false,
      );
    });

    it("resolves to a GitRepository and is cached when the given directory is a Git repo", async () => {
      const directory = new ProjectDirectory(path.resolve(__dirname, "../../.."));

      const promise = lumine.project.repositoryForDirectory(directory);
      const result = await promise;

      assert.ok(result instanceof GitRepository);
      const dirPath = directory.getRealPathSync();
      assert.equal(result.getPath(), path.join(dirPath, ".git"));

      // Verify that the repository identity is cached.
      assert.equal(await lumine.project.repositoryForDirectory(directory), result);
    });

    it("creates a new repository if a previous one with the same directory had been destroyed", async () => {
      let repository;
      const directory = new ProjectDirectory(path.resolve(__dirname, "../../.."));

      repository = await lumine.project.repositoryForDirectory(directory);

      assert.equal(repository.isDestroyed(), false);
      repository.destroy();
      assert.equal(repository.isDestroyed(), true);

      repository = await lumine.project.repositoryForDirectory(directory);

      assert.equal(repository.isDestroyed(), false);
    });
  });

  describe(".repositoryForPath(filePath)", () => {
    const projectWithRepositoryProviders = (repositoryProviders) => {
      const project = Object.create(Project.prototype);
      project.alive = true;
      project.repositoryDiscovery = new RepositoryDiscovery({
        providers: repositoryProviders,
        isAvailable: () => !project.isDestroyed(),
      });
      return project;
    };

    it("resolves to null for a falsy path", async () => {
      assert.equal(await lumine.project.repositoryForPath(""), null);
      assert.equal(await lumine.project.repositoryForPath(null), null);
    });

    it("resolves to null when the path is not inside a repository", async () => {
      const dir = globalThis.createTempDirectory("linter-no-repo");
      assert.equal(await lumine.project.repositoryForPath(path.join(dir, "file.txt")), null);
    });

    it("resolves the repository that contains a given file path", async () => {
      // The caller passes a file path (not a Directory); it resolves to the
      // repository containing that file, mirroring repositoryForDirectory.
      const filePath = __filename;
      const result = await lumine.project.repositoryForPath(filePath);

      assert.ok(result instanceof GitRepository);
      const dirPath = new ProjectDirectory(path.resolve(__dirname, "../../..")).getRealPathSync();
      assert.equal(result.getPath(), path.join(dirPath, ".git"));
    });

    it("does not construct a Directory on the built-in asynchronous path", async (t) => {
      t.mock.method(lumine.project, "getDirectoryForProjectPath", () => {
        throw new Error("synchronous directory lookup");
      });

      const result = await lumine.project.repositoryForPath(__filename);

      assert.ok(result instanceof GitRepository);
      assert.equal(lumine.project.getDirectoryForProjectPath.mock.callCount(), 0);
    });

    it("waits for every provider before sweeping unregistered built-in results", async (t) => {
      let resolveSlowProvider;
      const repository = {};
      const fastProvider = {
        repositoryForPath: async () => repository,
        sweepUnregisteredRepositories: t.mock.fn(),
      };
      const slowProvider = {
        repositoryForPath: () =>
          new Promise((resolve) => {
            resolveSlowProvider = resolve;
          }),
      };
      const project = projectWithRepositoryProviders([slowProvider, fastProvider]);
      const pending = project.repositoryForPathFromProviders(
        path.join(globalThis.createTempDirectory("provider-aggregate"), "file.txt"),
        { refresh: true },
      );
      await nextTurn();
      assert.equal(fastProvider.sweepUnregisteredRepositories.mock.callCount(), 0);

      resolveSlowProvider(null);
      assert.equal(await pending, repository);
      await t.waitFor(() =>
        assert.ok(fastProvider.sweepUnregisteredRepositories.mock.callCount() > 0),
      );
    });

    it("waits for slower discovery before sweeping after another provider rejects", async (t) => {
      let resolveSlowProvider;
      const sweepingProvider = {
        repositoryForPath: () =>
          new Promise((resolve) => {
            resolveSlowProvider = resolve;
          }),
        sweepUnregisteredRepositories: t.mock.fn(),
      };
      const rejectingProvider = {
        repositoryForPath: async () => {
          throw new Error("provider failed");
        },
      };
      const project = projectWithRepositoryProviders([rejectingProvider, sweepingProvider]);
      const pending = project.repositoryForPathFromProviders(
        path.join(globalThis.createTempDirectory("rejecting-provider-aggregate"), "file.txt"),
        { refresh: true },
      );
      await assert.rejects(pending, { message: /provider failed/ });
      await nextTurn();
      assert.equal(sweepingProvider.sweepUnregisteredRepositories.mock.callCount(), 0);

      resolveSlowProvider({});
      await t.waitFor(() =>
        assert.ok(sweepingProvider.sweepUnregisteredRepositories.mock.callCount() > 0),
      );
    });
  });

  describe("lumine.repositories.observeRepositories() driven by project roots", () => {
    it("invokes the observer with current and future repositories", async () => {
      const observed = [];

      const directory1 = globalThis.createTempDirectory("git-repo1");
      const gitDirPath1 = fs.absolute(path.join(specRoot, "fixtures", "git", "master.git"));
      fs.copySync(gitDirPath1, path.join(directory1, ".git"));

      const directory2 = globalThis.createTempDirectory("git-repo2");
      const gitDirPath2 = fs.absolute(
        path.join(specRoot, "fixtures", "git", "repo-with-submodules", "git.git"),
      );
      fs.copySync(gitDirPath2, path.join(directory2, ".git"));

      lumine.project.setPaths([directory1]);
      await lumine.repositories.resolveForPath(directory1);

      const disposable = lumine.repositories.observeRepositories((repo) => observed.push(repo));
      const firstRepository = lumine.repositories.getForPath(directory1);
      assert.ok(observed.includes(firstRepository));
      await firstRepository.ensureRefsSnapshot();
      assert.equal(
        firstRepository.getReferenceTarget("refs/heads/master"),
        "ef046e9eecaa5255ea5e9817132d4001724d6ae1",
      );

      lumine.project.addPath(directory2);
      const secondRepository = await lumine.repositories.resolveForPath(directory2);
      assert.ok(observed.includes(secondRepository));
      await secondRepository.ensureRefsSnapshot();
      assert.equal(
        secondRepository.getReferenceTarget("refs/heads/master"),
        "d2b0ad9cbc6f6c4372e8956e5cc5af771b2342e5",
      );

      disposable.dispose();
    });
  });

  describe("lumine.repositories.onDidAddRepository() driven by project roots", () => {
    it("invokes callback when a path is added and the path is the root of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectRootPath = globalThis.createTempDirectory();
      const fixtureRepoPath = fs.absolute(path.join(specRoot, "fixtures", "git", "master.git"));
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      lumine.project.addPath(projectRootPath);
      const repository = await lumine.repositories.resolveForPath(projectRootPath);
      assert.ok(observed.includes(repository));
      await repository.ensureRefsSnapshot();
      assert.deepEqual(
        repository.getOriginURL(),
        "https://github.com/example-user/example-repo.git",
      );

      disposable.dispose();
    });

    it("invokes callback when a path is added and the path is subdirectory of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectRootPath = globalThis.createTempDirectory();
      const fixtureRepoPath = fs.absolute(path.join(specRoot, "fixtures", "git", "master.git"));
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      const projectSubDirPath = path.join(projectRootPath, "sub-dir");
      fs.mkdirSync(projectSubDirPath);

      lumine.project.addPath(projectSubDirPath);
      const repository = await lumine.repositories.resolveForPath(projectSubDirPath);
      assert.ok(observed.includes(repository));
      await repository.ensureRefsSnapshot();
      assert.deepEqual(
        repository.getOriginURL(),
        "https://github.com/example-user/example-repo.git",
      );

      disposable.dispose();
    });

    it("does not invoke callback when a path is added and the path is not part of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectPath = globalThis.createTempDirectory("not-a-repository");
      lumine.project.addPath(projectPath);
      assert.equal(await lumine.repositories.resolveForPath(projectPath), null);
      assert.equal(
        observed.some((repository) => repository.getWorkingDirectory() === projectPath),
        false,
      );

      disposable.dispose();
    });
  });
});
