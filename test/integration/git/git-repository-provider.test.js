const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const ProjectDirectory = require("../../../src/project/directories/project-directory");
const GitRepository = require("../../../src/git/git-repository");
const GitRepositoryProvider = require("../../../src/git/providers/repository-provider");

describe("GitRepositoryProvider", () => {
  let provider;

  beforeEach(() => {
    provider = new GitRepositoryProvider();
  });

  afterEach(() => {
    if (provider) {
      Object.keys(provider.pathToRepository).forEach((key) => {
        provider.pathToRepository[key].destroy();
      });
    }
  });

  function copyWorkingRepository() {
    const workingDirectory = globalThis.createTempDirectory("provider-working-repository-");
    fs.copySync(
      path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir"),
      workingDirectory,
    );
    fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
    return workingDirectory;
  }

  function createExternalCommonDirectoryRepository() {
    const root = globalThis.createTempDirectory("provider-common-directory-");
    const workingDirectory = path.join(root, "worktree");
    const gitDirectory = path.join(root, "private.git");
    const commonDirectory = path.join(root, "common.git");
    fs.mkdirSync(workingDirectory);
    fs.mkdirSync(gitDirectory);
    fs.copySync(
      path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir", "git.git"),
      commonDirectory,
    );
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../common.git\n");
    fs.writeFileSync(path.join(workingDirectory, ".git"), "gitdir: ../private.git\n");
    return { root, workingDirectory, gitDirectory, commonDirectory };
  }

  describe(".repositoryForPath(filePath)", () => {
    describe("when specified a Directory with a Git repository", () => {
      it("resolves with a GitRepository", async () => {
        const directory = new ProjectDirectory(
          path.join(__dirname, "../../../spec", "fixtures", "git", "master.git"),
        );
        const result = await provider.repositoryForPath(directory.getPath());
        assert.equal(result instanceof GitRepository, true);
        assert.ok(Object.values(provider.pathToRepository).includes(result));
        assert.equal(result.getType(), "git");
      });

      it("does not eagerly refresh status at open time", async (t) => {
        // The provider no longer forces a status pass when a repository is
        // discovered; consumers drive refreshes by subscribing to the Git
        // snapshot. This keeps startup off the per-repo status burst.
        const refreshStatusSnapshot = t.mock.method(
          GitRepository.prototype,
          "refreshStatusSnapshot",
        );
        const directory = new ProjectDirectory(
          path.join(__dirname, "../../../spec", "fixtures", "git", "master.git"),
        );
        const result = await provider.repositoryForPath(directory.getPath());
        assert.equal(result instanceof GitRepository, true);
        assert.equal(refreshStatusSnapshot.mock.callCount(), 0);
      });

      it("resolves with the same GitRepository for different Directory objects in the same repo", async () => {
        const firstRepo = await provider.repositoryForPath(
          path.join(__dirname, "../../../spec", "fixtures", "git", "master.git"),
        );
        const secondRepo = await provider.repositoryForPath(
          path.join(__dirname, "../../../spec", "fixtures", "git", "master.git", "objects"),
        );

        assert.equal(firstRepo instanceof GitRepository, true);
        assert.equal(firstRepo, secondRepo);
      });
    });

    describe("when specified a Directory without a Git repository", () => {
      it("resolves with null", async () => {
        const directory = new ProjectDirectory(globalThis.createTempDirectory("dir"));
        const repo = await provider.repositoryForPath(directory.getPath());
        assert.equal(repo, null);
      });
    });

    describe("when specified a Directory with an invalid Git repository", () => {
      it("resolves with null", async () => {
        const dirPath = globalThis.createTempDirectory("dir");
        fs.writeFileSync(path.join(dirPath, ".git", "objects"), "");
        fs.writeFileSync(path.join(dirPath, ".git", "HEAD"), "");
        fs.writeFileSync(path.join(dirPath, ".git", "refs"), "");

        const directory = new ProjectDirectory(dirPath);
        const repo = await provider.repositoryForPath(directory.getPath());
        assert.equal(repo, null);
      });
    });

    describe("when specified a Directory with a valid gitfile-linked repository", () => {
      it("returns a Promise that resolves to a GitRepository", async () => {
        const gitDirPath = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
        const workDirPath = globalThis.createTempDirectory("git-workdir");
        fs.writeFileSync(path.join(workDirPath, ".git"), `gitdir: ${gitDirPath}\n`);

        const directory = new ProjectDirectory(workDirPath);
        const result = await provider.repositoryForPath(directory.getPath());
        assert.equal(result instanceof GitRepository, true);
        assert.ok(Object.values(provider.pathToRepository).includes(result));
        assert.equal(result.getType(), "git");
      });
    });

    describe("when specified a Directory with a commondir file for a worktree", () => {
      it("returns a Promise that resolves to a GitRepository", async () => {
        const root = globalThis.createTempDirectory("provider-linked-worktree-");
        const commonDirectory = path.join(root, "master.git");
        const workingDirectory = path.join(root, "worktree");
        fs.copySync(
          path.join(__dirname, "../../../spec", "fixtures", "git", "master.git"),
          commonDirectory,
        );
        fs.mkdirSync(workingDirectory);
        const gitDirectory = path.join(commonDirectory, "worktrees", "worktree-dir");
        const markerPath = path.join(workingDirectory, ".git");
        fs.writeFileSync(markerPath, `gitdir: ${gitDirectory}\n`);
        fs.writeFileSync(path.join(gitDirectory, "gitdir"), `${markerPath}\n`);
        const directory = new ProjectDirectory(gitDirectory);
        const result = await provider.repositoryForPath(directory.getPath());
        assert.equal(result instanceof GitRepository, true);
        assert.equal(
          result.getWorkingDirectory(),
          fs.realpathSync.native(workingDirectory).replace(/\\/g, "/"),
        );
        assert.ok(Object.values(provider.pathToRepository).includes(result));
        assert.equal(result.getType(), "git");
      });
    });

    describe("when specified a plain directory path string with no repository", () => {
      it("returns a Promise that resolves to null", async () => {
        const repo = await provider.repositoryForPath(globalThis.createTempDirectory("dir"));
        assert.equal(repo, null);
      });
    });

    it("answers cache-only containment lookups without filesystem access", async (t) => {
      const rootPath = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const repository = await provider.repositoryForPath(rootPath);
      const outsidePath = globalThis.createTempDirectory("outside-repository");
      const realpathSync = t.mock.method(fs.realpathSync, "native");

      assert.equal(provider.getRepositoryForPath(path.join(rootPath, "objects", "nested")), null);
      provider.commitRepositoryForPath(repository, rootPath);
      assert.equal(
        provider.getRepositoryForPath(path.join(rootPath, "objects", "nested")),
        repository,
      );
      assert.equal(provider.getRepositoryForPath(outsidePath), null);
      assert.equal(realpathSync.mock.callCount(), 0);
    });

    it("releases a discovered repository that no registry claims", async () => {
      provider = new GitRepositoryProvider({ isRegistered: () => false });
      const repositoryPath = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const repository = await provider.repositoryForPath(repositoryPath);
      provider.commitRepositoryForPath(repository, repositoryPath);
      assert.equal(repository.isDestroyed(), false);

      provider.sweepUnregisteredRepositories();

      assert.equal(repository.isDestroyed(), true);
      assert.ok(!Object.values(provider.pathToRepository).includes(repository));
    });

    it("does not destroy a pending repository before its caller can commit it", async (t) => {
      let registeredRepository = null;
      provider = new GitRepositoryProvider({
        isRegistered: (repository) => repository === registeredRepository,
      });
      const repositoryPath = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const repository = await provider.repositoryForPath(repositoryPath);
      const destroy = t.mock.method(repository, "destroy");

      provider.sweepUnregisteredRepositories();

      assert.equal(destroy.mock.callCount(), 0);
      assert.equal(repository.isDestroyed(), false);
      assert.ok(Object.values(provider.pathToRepository).includes(repository));

      registeredRepository = repository;
      provider.commitRepositoryForPath(repository, repositoryPath);
      provider.sweepUnregisteredRepositories();

      assert.equal(destroy.mock.callCount(), 0);
      assert.equal(repository.isDestroyed(), false);
      assert.equal(provider.getRepositoryForPath(repositoryPath), repository);
    });

    it("does not reuse a cached repository after replacement at the same paths", async () => {
      let registeredRepository = null;
      provider = new GitRepositoryProvider({
        isRegistered: (repository) => repository === registeredRepository,
      });
      const workingDirectory = copyWorkingRepository();
      const gitDirectory = path.join(workingDirectory, ".git");
      const original = await provider.repositoryForPath(workingDirectory);
      provider.commitRepositoryForPath(original, workingDirectory);
      registeredRepository = original;

      fs.removeSync(gitDirectory);
      fs.copySync(
        path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir", "git.git"),
        gitDirectory,
      );
      const replacement = await provider.repositoryForPath(workingDirectory);

      assert.notEqual(replacement, original);
      assert.equal(original.isDestroyed(), false);
      provider.abandonRepositoryForPath(replacement, workingDirectory);
      assert.equal(replacement.isDestroyed(), true);
      assert.equal(provider.getRepositoryForPath(workingDirectory), original);

      const committedReplacement = await provider.repositoryForPath(workingDirectory);
      registeredRepository = committedReplacement;
      provider.commitRepositoryForPath(committedReplacement, workingDirectory);

      assert.notEqual(committedReplacement, original);
      assert.equal(original.isDestroyed(), true);
      assert.equal(committedReplacement.isDestroyed(), false);
      assert.equal(provider.getRepositoryForPath(workingDirectory), committedReplacement);
    });

    it("replaces a linked worktree facade when its common directory is retargeted", async () => {
      const { root, workingDirectory, gitDirectory, commonDirectory } =
        createExternalCommonDirectoryRepository();
      const original = await provider.repositoryForPath(workingDirectory);
      provider.commitRepositoryForPath(original, workingDirectory);
      const otherCommonDirectory = path.join(root, "other-common.git");
      fs.copySync(commonDirectory, otherCommonDirectory);
      fs.writeFileSync(path.join(gitDirectory, "commondir"), "../other-common.git\n");

      const replacement = await provider.repositoryForPath(workingDirectory);

      assert.notEqual(replacement, original);
      assert.equal(original.isDestroyed(), false);
      provider.commitRepositoryForPath(replacement, workingDirectory);
      assert.equal(original.isDestroyed(), true);
      assert.equal(
        replacement.getHostDescriptor().commonDirectory,
        fs.realpathSync.native(otherCommonDirectory).replace(/\\/g, "/"),
      );
    });

    it("detects replacement of a linked worktree common directory at the same path", async () => {
      provider = new GitRepositoryProvider({ isRegistered: () => false });
      const { root, workingDirectory, commonDirectory } = createExternalCommonDirectoryRepository();
      const original = await provider.repositoryForPath(workingDirectory);
      provider.commitRepositoryForPath(original, workingDirectory);
      const originalIdentity = original.getHostDescriptor().commonDirectoryIdentity;
      fs.renameSync(commonDirectory, path.join(root, "old-common.git"));
      fs.copySync(path.join(root, "old-common.git"), commonDirectory);

      const replacement = await provider.repositoryForPath(workingDirectory);

      assert.notEqual(replacement, original);
      assert.notDeepEqual(
        replacement.getHostDescriptor().commonDirectoryIdentity,
        originalIdentity,
      );
      provider.abandonRepositoryForPath(replacement, workingDirectory);
      assert.equal(replacement.isDestroyed(), true);
      assert.equal(original.isDestroyed(), false);
      assert.equal(provider.getRepositoryForPath(workingDirectory), original);
    });

    it("keys repositories by both Git directory and working directory", async (t) => {
      const gitDirectory = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const firstWorktree = globalThis.createTempDirectory("provider-first-worktree-");
      const secondWorktree = globalThis.createTempDirectory("provider-second-worktree-");
      fs.writeFileSync(path.join(firstWorktree, ".git"), `gitdir: ${gitDirectory}\n`);
      fs.writeFileSync(path.join(secondWorktree, ".git"), `gitdir: ${gitDirectory}\n`);

      const firstRepository = await provider.repositoryForPath(firstWorktree);
      provider.commitRepositoryForPath(firstRepository, firstWorktree);
      const destroyFirst = t.mock.method(firstRepository, "destroy");

      const secondRepository = await provider.repositoryForPath(secondWorktree);

      assert.notEqual(secondRepository, firstRepository);
      assert.equal(firstRepository.isDestroyed(), false);
      assert.equal(destroyFirst.mock.callCount(), 0);
      assert.equal(provider.getRepositoryForPath(secondWorktree), null);

      provider.commitRepositoryForPath(secondRepository, secondWorktree);

      assert.equal(destroyFirst.mock.callCount(), 1);
      assert.equal(firstRepository.isDestroyed(), true);
      assert.equal(secondRepository.isDestroyed(), false);
      assert.equal(provider.getRepositoryForPath(secondWorktree), secondRepository);
      assert.deepEqual(Object.values(provider.pathToRepository), [secondRepository]);
    });

    it("keeps the committed worktree when a replacement discovery is abandoned", async (t) => {
      let registeredRepository = null;
      provider = new GitRepositoryProvider({
        isRegistered: (repository) => repository === registeredRepository,
      });
      const gitDirectory = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const firstWorktree = globalThis.createTempDirectory("provider-current-worktree-");
      const staleWorktree = globalThis.createTempDirectory("provider-stale-worktree-");
      fs.writeFileSync(path.join(firstWorktree, ".git"), `gitdir: ${gitDirectory}\n`);
      fs.writeFileSync(path.join(staleWorktree, ".git"), `gitdir: ${gitDirectory}\n`);

      const firstRepository = await provider.repositoryForPath(firstWorktree);
      provider.commitRepositoryForPath(firstRepository, firstWorktree);
      registeredRepository = firstRepository;
      const destroyFirst = t.mock.method(firstRepository, "destroy");

      const abandonedRepository = await provider.repositoryForPath(staleWorktree);
      const destroyAbandoned = t.mock.method(abandonedRepository, "destroy");
      assert.equal(provider.abandonRepositoryForPath(abandonedRepository, staleWorktree), true);

      assert.equal(destroyFirst.mock.callCount(), 0);
      assert.equal(firstRepository.isDestroyed(), false);
      assert.equal(destroyAbandoned.mock.callCount(), 1);
      assert.equal(abandonedRepository.isDestroyed(), true);
      assert.deepEqual(Object.values(provider.pathToRepository), [firstRepository]);
    });

    it("does not destroy a pending replacement when the current identity is recommitted", async (t) => {
      const gitDirectory = path.join(__dirname, "../../../spec", "fixtures", "git", "master.git");
      const currentWorktree = globalThis.createTempDirectory("provider-recommitted-worktree-");
      const replacementWorktree = globalThis.createTempDirectory("provider-pending-worktree-");
      fs.writeFileSync(path.join(currentWorktree, ".git"), `gitdir: ${gitDirectory}\n`);
      fs.writeFileSync(path.join(replacementWorktree, ".git"), `gitdir: ${gitDirectory}\n`);

      const currentRepository = await provider.repositoryForPath(currentWorktree);
      provider.commitRepositoryForPath(currentRepository, currentWorktree);
      const pendingRepository = await provider.repositoryForPath(replacementWorktree);
      const destroyPending = t.mock.method(pendingRepository, "destroy");

      assert.equal(await provider.repositoryForPath(currentWorktree), currentRepository);
      provider.commitRepositoryForPath(currentRepository, currentWorktree);

      assert.equal(destroyPending.mock.callCount(), 0);
      assert.equal(pendingRepository.isDestroyed(), false);

      provider.commitRepositoryForPath(pendingRepository, replacementWorktree);
      assert.equal(currentRepository.isDestroyed(), true);
      assert.equal(pendingRepository.isDestroyed(), false);
    });

    it("never returns the candidate evicted by the pending descriptor cap", async () => {
      provider = new GitRepositoryProvider({
        isRegistered: () => false,
        maxPendingDescriptors: 1,
      });
      const workingDirectory = copyWorkingRepository();
      const firstRepository = await provider.repositoryForPath(
        path.join(workingDirectory, "first.txt"),
      );

      const secondRepository = await provider.repositoryForPath(
        path.join(workingDirectory, "second.txt"),
      );

      assert.equal(firstRepository.isDestroyed(), true);
      assert.notEqual(secondRepository, firstRepository);
      assert.equal(secondRepository.isDestroyed(), false);
      assert.deepEqual(Object.values(provider.pathToRepository), [secondRepository]);
    });

    it("reuses an ordinary repository with the same exact identity", async () => {
      const workingDirectory = copyWorkingRepository();
      const firstRepository = await provider.repositoryForPath(workingDirectory);
      provider.commitRepositoryForPath(firstRepository, workingDirectory);

      const nestedPath = path.join(workingDirectory, "nested", "file.txt");
      const secondRepository = await provider.repositoryForPath(nestedPath);
      provider.commitRepositoryForPath(secondRepository, nestedPath);

      assert.equal(secondRepository, firstRepository);
      assert.deepEqual(Object.values(provider.pathToRepository), [firstRepository]);
    });

    it("accumulates aliases discovered after the repository was cached", async () => {
      const workingDirectory = copyWorkingRepository();
      const repository = await provider.repositoryForPath(workingDirectory);
      const aliasParent = globalThis.createTempDirectory("provider-alias-parent-");
      const aliasPath = path.join(aliasParent, "repository-link");
      fs.symlinkSync(
        workingDirectory,
        aliasPath,
        process.platform === "win32" ? "junction" : "dir",
      );

      const throughAlias = await provider.repositoryForPath(path.join(aliasPath, "a.txt"));
      assert.equal(
        repository.relativize(path.join(aliasPath, "a.txt")),
        path.resolve(aliasPath, "a.txt").replace(/\\/g, "/"),
      );
      provider.abandonRepositoryForPath(throughAlias, path.join(aliasPath, "a.txt"));
      provider.commitRepositoryForPath(throughAlias, path.join(aliasPath, "a.txt"));
      assert.equal(
        repository.relativize(path.join(aliasPath, "a.txt")),
        path.resolve(aliasPath, "a.txt").replace(/\\/g, "/"),
      );

      const rediscovered = await provider.repositoryForPath(path.join(aliasPath, "a.txt"));
      provider.commitRepositoryForPath(rediscovered, path.join(aliasPath, "a.txt"));

      assert.equal(rediscovered, repository);
      assert.equal(repository.relativize(path.join(aliasPath, "a.txt")), "a.txt");
      assert.equal(
        repository
          .getWorkingDirectoryAliases()
          .some((alias) => path.resolve(alias) === path.resolve(aliasPath)),
        true,
      );
      assert.equal(
        repository
          .getGitDirectoryAliases()
          .some((alias) => path.resolve(alias) === path.resolve(path.join(aliasPath, ".git"))),
        true,
      );
    });
  });
});
