const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const GitRepository = require("../../../src/git/git-repository");
const GitRepositoryProvider = require("../../../src/git/providers/repository-provider");
const ProjectPathIndex = require("../../../src/project/directories/project-path-index");
const {
  createRegistry,
  FakeRepository,
  directoryFor,
  normalize,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry editor", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  function useGitProvider(project, registry) {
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
  }
  describe("command context", () => {
    it("does not borrow a global editor when the captured window has no document", () => {
      const globalEditor = { getPath: () => path.resolve("global.txt") };
      registry.workspace = { getActiveTextEditor: () => globalEditor };
      const context = registry.getCommandContext({ context: {} }, { scope: "file" });
      assert.deepEqual(context, { repository: null, editor: null, path: null });
      assert.equal(registry.getCommandContext(undefined, { scope: "file" }).editor, globalEditor);
    });

    it("uses the captured window editor when dispatch comes from a local non-editor surface", () => {
      const first = new FakeRepository(globalThis.createTempDirectory("context-local-window"));
      const other = new FakeRepository(globalThis.createTempDirectory("context-other-window"));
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
      const first = new FakeRepository(globalThis.createTempDirectory("context-focused-a"));
      const pinned = new FakeRepository(globalThis.createTempDirectory("context-pinned-b"));
      const origin = new FakeRepository(globalThis.createTempDirectory("context-origin-c"));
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

  it("moves a real GitRepository through provider, registry, and cache lifecycle", async (t) => {
    const rootPath = globalThis.createTempDirectory("real-moved-repository-root");
    const originalPath = path.join(rootPath, "packages", "original");
    const movedPath = path.join(rootPath, "packages", "renamed");
    fs.cpSync(
      path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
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
    registry.notificationManager = notificationManager;
    useGitProvider(project, registry);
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

  for (const [title, delayConfig] of [
    ["moves a real markerless core.worktree across split events and path aliases", false],
    ["retries a markerless move when core.worktree changes after the move events", true],
  ]) {
    it(title, async () => {
      const rootPath = globalThis.createTempDirectory("real-moved-markerless-root");
      const originalPath = path.join(rootPath, "original");
      const movedPath = path.join(rootPath, "renamed");
      const gitDirectory = path.join(
        globalThis.createTempDirectory("real-moved-markerless-gitdir"),
        "repo.git",
      );
      fs.mkdirSync(originalPath);
      fs.cpSync(
        path.join(
          require("node:path").resolve(__dirname, "../../../spec"),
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
      useGitProvider(project, registry);
      registry.setProjectRoots([directoryFor(rootPath)], { scan: false });
      const original = await registry.resolveForPath(gitDirectory, { refresh: true });

      fs.renameSync(originalPath, movedPath);
      if (!delayConfig) writeWorktreeConfig(movedPath);
      await registry.handleProjectFileChanges([
        { action: "created", kind: "directory", path: movedPath },
      ]);
      await registry.handleProjectFileChanges([
        { action: "deleted", kind: "directory", path: originalPath },
      ]);

      if (delayConfig) {
        assert.deepEqual(registry.getRepositories(), []);
        writeWorktreeConfig(movedPath);
        await registry.handleProjectFileChanges([
          { action: "modified", kind: "file", path: path.join(gitDirectory, "config") },
        ]);
      }
      const moved = registry.getForPath(movedPath);
      assert.equal(original.isDestroyed(), true);
      assert.ok(moved instanceof GitRepository);
      assert.notEqual(moved, original);
      assert.equal(
        fs.realpathSync.native(moved.getWorkingDirectory()),
        fs.realpathSync.native(movedPath),
      );
    });
  }

  // A repository refreshes on window focus, on a buffer save, and after its own
  // operations, so anything that changes the working tree from inside the window
  // without going through a buffer — a build, a `git` command in a terminal, a
  // package rewriting a file — used to leave every Git colour in the window as
  // it was until an unrelated event forced a refresh.
  describe("refreshing from watched file changes", () => {
    let repository, workingDirectory;

    beforeEach(() => {
      workingDirectory = globalThis.createTempDirectory("watched-repository");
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
      it(`refreshes both snapshots on a coarse reftable directory ${action} event`, () => {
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
      const outsidePath = globalThis.createTempDirectory("outside-every-repository");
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
        worktreePath = globalThis.createTempDirectory("watched-worktree");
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
          registry.watcherCovers(
            registry.entryByRepository.get(worktree),
            new ProjectPathIndex([workingDirectory, worktreePath]),
          ),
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
      const rootPath = globalThis.createTempDirectory("focus-root");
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
      const rootPath = globalThis.createTempDirectory("focus-root");
      const covered = new FakeRepository(path.join(rootPath, "covered"));
      const outside = new FakeRepository(globalThis.createTempDirectory("focus-outside"));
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
      const rootPath = globalThis.createTempDirectory("focus-root");
      const covered = new FakeRepository(path.join(rootPath, "covered"));
      const mainPath = globalThis.createTempDirectory("focus-worktree-main");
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
      const rootPath = globalThis.createTempDirectory("focus-common-outside");
      const active = new FakeRepository(path.join(rootPath, "active"));
      const worktree = new FakeRepository(path.join(rootPath, "linked"));
      worktree.getCommonDirectory = () =>
        path.join(path.dirname(rootPath), "outside-common-metadata");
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
});
