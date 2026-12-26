const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const {
  discoverRepositoryDescriptorAsync,
  inspectRepositoryDescriptorAsync,
  assertRepositoryDescriptorAvailableAsync,
} = require("../../../src/git/git-repository-descriptor");

// Pin repository discovery and working-directory computation against the real
// filesystem so identity and path routing cannot silently drift.
describe("git repository descriptor", () => {
  const fixturePath = (...segments) =>
    path.join(__dirname, "../../../spec", "fixtures", "git", ...segments);
  const real = (p) => fs.realpathSync.native(p);
  const canonical = (p) => real(p).replace(/\\/g, "/");

  function copyFixture(name) {
    const dir = globalThis.createTempDirectory(`descriptor-${name}-`);
    fs.copySync(fixturePath(name), dir);
    fs.renameSync(path.join(dir, "git.git"), path.join(dir, ".git"));
    return dir;
  }

  function copyGitDirectory(destination) {
    fs.copySync(fixturePath("working-dir", "git.git"), destination);
  }

  function createGitfileRepository() {
    const root = globalThis.createTempDirectory("descriptor-gitfile-");
    const workingDirectory = path.join(root, "worktree");
    const gitDirectory = path.join(root, "metadata.git");
    fs.mkdirSync(workingDirectory);
    copyGitDirectory(gitDirectory);
    fs.writeFileSync(
      path.join(workingDirectory, ".git"),
      `gitdir: ${path.relative(workingDirectory, gitDirectory)}\n`,
    );
    return { root, workingDirectory, gitDirectory };
  }

  it("discovers the git directory and working directory for a working tree", async () => {
    const workingDir = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDir);

    assert.equal(real(descriptor.getWorkingDirectory()), real(workingDir));
    assert.equal(real(descriptor.getPath()), real(path.join(workingDir, ".git")));
    assert.equal(descriptor.getWorktreeGitMarker().kind, "directory");
    assert.equal(descriptor.getWorktreeGitMarker().path, canonical(path.join(workingDir, ".git")));
    assert.equal(descriptor.caseInsensitiveFs, fs.isCaseInsensitive());
  });

  it("does not fall back to synchronous realpath calls during asynchronous discovery", async (t) => {
    const workingDir = copyFixture("working-dir");
    const realpathSync = t.mock.method(fs.realpathSync, "native");

    const descriptor = await discoverRepositoryDescriptorAsync(
      path.join(workingDir, "missing", "file.txt"),
    );

    assert.notEqual(descriptor, null);
    assert.equal(realpathSync.mock.callCount(), 0);
  });

  it("discovers the repository from a nested path", async () => {
    const workingDir = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(path.join(workingDir, "a.txt"));

    assert.equal(real(descriptor.getWorkingDirectory()), real(workingDir));
    assert.equal(real(descriptor.getPath()), real(path.join(workingDir, ".git")));
  });

  it("discovers from a missing nested path", async () => {
    const workingDir = copyFixture("working-dir");
    const missingPath = path.join(workingDir, "missing", "b#", "file#hash.md");

    const asynchronous = await discoverRepositoryDescriptorAsync(missingPath);

    assert.equal(real(asynchronous.getWorkingDirectory()), real(workingDir));
  });

  it("retains a symlink alias for a missing descendant", async () => {
    const workingDir = copyFixture("working-dir");
    const aliasRoot = globalThis.createTempDirectory("descriptor-alias-");
    const alias = path.join(aliasRoot, "repo-link");
    fs.symlinkSync(workingDir, alias, process.platform === "win32" ? "junction" : "dir");
    const missingPath = path.join(alias, "missing", "file.txt");

    const asynchronous = await discoverRepositoryDescriptorAsync(missingPath);

    assert.equal(path.resolve(asynchronous.openedWorkingDirectory), path.resolve(alias));
    assert.equal(
      asynchronous
        .getGitDirectoryAliases()
        .some((gitDirectory) => path.resolve(gitDirectory) === path.resolve(alias, ".git")),
      true,
    );
  });

  it("walks up into a bare-style git directory", async () => {
    const descriptor = await discoverRepositoryDescriptorAsync(
      fixturePath("master.git", "objects"),
    );

    assert.equal(real(descriptor.getPath()), real(fixturePath("master.git")));
    // master.git declares an explicit core.worktree pointing at its parent.
    assert.equal(real(descriptor.getWorkingDirectory()), real(fixturePath()));
    assert.equal(descriptor.worktreeGitMarker, null);
  });

  it("rejects a direct non-bare Git directory with no worktree relationship", async () => {
    const gitDirectory = path.join(
      globalThis.createTempDirectory("descriptor-unbound-gitdir-"),
      "metadata.git",
    );
    copyGitDirectory(gitDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      "[core]\n\trepositoryformatversion = 0\n\tbare = false\n",
    );

    assert.equal(await discoverRepositoryDescriptorAsync(path.join(gitDirectory, "objects")), null);
  });

  it("uses the discovered gitfile worktree for --separate-git-dir repositories", async () => {
    const { workingDirectory, gitDirectory } = createGitfileRepository();
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = "../old location"\n',
    );

    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    assert.equal(descriptor.getPath().replace(/\\/g, "/"), canonical(gitDirectory));
    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.deepEqual(descriptor.worktreeGitMarker, {
      path: canonical(path.join(workingDirectory, ".git")),
      kind: "gitfile",
    });
    assert.equal(fs.existsSync(path.join(gitDirectory, "gitdir")), false);
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("validates linked worktrees without requiring a gitdir backlink", async () => {
    const root = globalThis.createTempDirectory("descriptor-linked-worktree-");
    const commonDirectory = path.join(root, "common.git");
    const workingDirectory = path.join(root, "linked");
    copyGitDirectory(commonDirectory);
    fs.mkdirSync(workingDirectory);
    const gitDirectory = path.join(commonDirectory, "worktrees", "linked");
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../..\n");
    fs.writeFileSync(
      path.join(workingDirectory, ".git"),
      `gitdir: ${path.relative(workingDirectory, gitDirectory)}\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const inspection = await inspectRepositoryDescriptorAsync(descriptor);

    assert.equal(fs.existsSync(path.join(gitDirectory, "gitdir")), false);
    assert.equal(descriptor.worktreeGitMarker.kind, "gitfile");
    assert.equal(inspection.available, true);
    assert.equal(inspection.descriptor.gitDirectory, canonical(gitDirectory));
  });

  it("retains a linked worktree marker when discovery starts in its Git directory", async () => {
    const root = globalThis.createTempDirectory("descriptor-linked-backlink-");
    const commonDirectory = path.join(root, "common.git");
    const workingDirectory = path.join(root, "linked");
    copyGitDirectory(commonDirectory);
    fs.mkdirSync(workingDirectory);
    const gitDirectory = path.join(commonDirectory, "worktrees", "linked");
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../..\n");
    const markerPath = path.join(workingDirectory, ".git");
    fs.writeFileSync(markerPath, `gitdir: ${gitDirectory}\n`);
    fs.writeFileSync(path.join(gitDirectory, "gitdir"), `${markerPath}\n`);

    const descriptor = await discoverRepositoryDescriptorAsync(path.join(gitDirectory, "HEAD"));

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.deepEqual(descriptor.worktreeGitMarker, {
      path: canonical(markerPath),
      kind: "gitfile",
    });
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);

    fs.unlinkSync(path.join(gitDirectory, "gitdir"));
    assert.equal(await discoverRepositoryDescriptorAsync(gitDirectory), null);
  });

  it("retains the gitfile marker for a submodule", async () => {
    const root = globalThis.createTempDirectory("descriptor-submodule-");
    fs.copySync(fixturePath("repo-with-submodules"), root);
    fs.renameSync(path.join(root, "git.git"), path.join(root, ".git"));
    fs.renameSync(path.join(root, "jstips", "git.git"), path.join(root, "jstips", ".git"));

    const descriptor = await discoverRepositoryDescriptorAsync(path.join(root, "jstips"));

    assert.equal(descriptor.worktreeGitMarker.kind, "gitfile");
    assert.equal(descriptor.getWorkingDirectory(), canonical(path.join(root, "jstips")));
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("normalizes and freezes an available host descriptor", async () => {
    const workingDirectory = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    const inspection = await inspectRepositoryDescriptorAsync({
      gitDirectory: descriptor.getPath(),
      workingDirectory: descriptor.getWorkingDirectory(),
      worktreeGitMarker: descriptor.worktreeGitMarker,
      gitDirectoryIdentity: descriptor.getGitDirectoryIdentity(),
      workingDirectoryIdentity: descriptor.getWorkingDirectoryIdentity(),
      commonDirectory: descriptor.getCommonDirectory(),
      commonDirectoryIdentity: descriptor.getCommonDirectoryIdentity(),
    });
    const identity = (candidate) => {
      const stats = fs.statSync(candidate, { bigint: true });
      return {
        device: String(stats.dev),
        inode: String(stats.ino),
        ...(String(stats.birthtimeNs) === "0" ? {} : { birthtime: String(stats.birthtimeNs) }),
      };
    };

    assert.deepEqual(inspection, {
      available: true,
      descriptor: {
        gitDirectory: descriptor.getPath().replace(/\\/g, "/"),
        workingDirectory: descriptor.getWorkingDirectory(),
        worktreeGitMarker: descriptor.worktreeGitMarker,
        gitDirectoryIdentity: identity(descriptor.getPath()),
        workingDirectoryIdentity: identity(descriptor.getWorkingDirectory()),
        commonDirectory: descriptor.getPath().replace(/\\/g, "/"),
        commonDirectoryIdentity: identity(descriptor.getPath()),
      },
    });
    assert.equal(Object.isFrozen(inspection), true);
    assert.equal(Object.isFrozen(inspection.descriptor), true);
    assert.equal(Object.isFrozen(inspection.descriptor.worktreeGitMarker), true);
  });

  it("reports a missing, malformed, and retargeted gitfile marker", async () => {
    const { workingDirectory, gitDirectory } = createGitfileRepository();
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const markerPath = path.join(workingDirectory, ".git");

    fs.unlinkSync(markerPath);
    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "worktree-marker-missing",
    });

    fs.writeFileSync(markerPath, "not a gitfile\n");
    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "worktree-marker-invalid",
    });

    fs.unlinkSync(markerPath);
    fs.mkdirSync(markerPath);
    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "worktree-marker-wrong-type",
    });

    fs.rmdirSync(markerPath);
    const otherGitDirectory = path.join(path.dirname(gitDirectory), "other.git");
    copyGitDirectory(otherGitDirectory);
    fs.writeFileSync(markerPath, `gitdir: ${path.relative(workingDirectory, otherGitDirectory)}\n`);
    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "worktree-marker-mismatch",
    });
  });

  it("uses stable reasons for missing and wrong-type repository directories", async () => {
    {
      const { workingDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      fs.removeSync(workingDirectory);
      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "working-directory-missing",
      });
    }
    {
      const { workingDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      fs.removeSync(workingDirectory);
      fs.writeFileSync(workingDirectory, "not a directory");
      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "working-directory-not-directory",
      });
    }
    {
      const { workingDirectory, gitDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      fs.removeSync(gitDirectory);
      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "git-directory-missing",
      });
    }
    {
      const { workingDirectory, gitDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      fs.removeSync(gitDirectory);
      fs.writeFileSync(gitDirectory, "not a directory");
      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "git-directory-not-directory",
      });
    }
    {
      const { workingDirectory, gitDirectory, root } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      const commonPath = path.join(root, "common-file");
      fs.writeFileSync(commonPath, "not a directory");
      fs.writeFileSync(path.join(gitDirectory, "commondir"), "../common-file\n");
      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "common-directory-not-directory",
      });
    }
  });

  it("detects partial Git metadata removal while its directory still exists", async () => {
    for (const metadataName of ["HEAD", "objects", "refs"]) {
      const { workingDirectory, gitDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      fs.removeSync(path.join(gitDirectory, metadataName));

      assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
      assert.deepEqual(
        await inspectRepositoryDescriptorAsync(descriptor, { checkGitMetadata: true }),
        { available: false, reason: "git-metadata-missing" },
        metadataName,
      );
      await assert.rejects(
        assertRepositoryDescriptorAvailableAsync(descriptor, {
          operation: "snapshot",
          checkGitMetadata: true,
        }),
        {
          code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
          operation: "snapshot",
          reason: "git-metadata-missing",
        },
      );
    }
  });

  it("compares a directory marker target by filesystem identity", async () => {
    const root = globalThis.createTempDirectory("descriptor-directory-marker-");
    const workingDirectory = path.join(root, "worktree");
    const originalGitDirectory = path.join(root, "original.git");
    const replacementGitDirectory = path.join(root, "replacement.git");
    fs.mkdirSync(workingDirectory);
    copyGitDirectory(originalGitDirectory);
    copyGitDirectory(replacementGitDirectory);
    const markerPath = path.join(workingDirectory, ".git");
    fs.symlinkSync(
      originalGitDirectory,
      markerPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);

    fs.unlinkSync(markerPath);
    fs.symlinkSync(
      replacementGitDirectory,
      markerPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "worktree-marker-mismatch",
    });
  });

  it("does not retarget a descriptor through a replacement worktree junction", async () => {
    const root = globalThis.createTempDirectory("descriptor-retargeted-worktree-");
    const workingDirectory = path.join(root, "original");
    const movedDirectory = path.join(root, "moved");
    fs.copySync(fixturePath("working-dir"), workingDirectory);
    fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    fs.renameSync(workingDirectory, movedDirectory);
    fs.symlinkSync(
      movedDirectory,
      workingDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "working-directory-mismatch",
    });
  });

  it("rejects a different Git directory created at the same path", async () => {
    const workingDirectory = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const gitDirectory = path.join(workingDirectory, ".git");

    fs.removeSync(gitDirectory);
    copyGitDirectory(gitDirectory);

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "git-directory-mismatch",
    });
  });

  it("detects a Git directory replaced during descriptor inspection", async (t) => {
    const workingDirectory = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const gitDirectory = path.join(workingDirectory, ".git");
    const replacement = path.join(workingDirectory, "replacement.git");
    copyGitDirectory(replacement);
    const realpath = fs.promises.realpath.bind(fs.promises);
    let replaced = false;
    t.mock.method(fs.promises, "realpath", (candidate, ...args) => {
      if (!replaced && path.basename(candidate) === ".git") {
        replaced = true;
        fs.removeSync(gitDirectory);
        fs.renameSync(replacement, gitDirectory);
      }
      return realpath(candidate, ...args);
    });

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "git-directory-mismatch",
    });
    assert.equal(replaced, true);
  });

  it("validates bare and markerless core.worktree repositories", async () => {
    const root = globalThis.createTempDirectory("descriptor-markerless-");
    const bareGitDirectory = path.join(root, "bare.git");
    copyGitDirectory(bareGitDirectory);
    fs.writeFileSync(
      path.join(bareGitDirectory, "config"),
      "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
    );
    const bare = await discoverRepositoryDescriptorAsync(path.join(bareGitDirectory, "objects"));
    assert.equal(bare.getWorkingDirectory(), null);
    assert.equal(bare.worktreeGitMarker, null);
    assert.equal((await inspectRepositoryDescriptorAsync(bare)).available, true);

    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "configured worktree");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${JSON.stringify(
        workingDirectory,
      )}\n`,
    );
    const configured = await discoverRepositoryDescriptorAsync(path.join(gitDirectory, "objects"));
    assert.equal(configured.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal(configured.worktreeGitMarker, null);
    assert.equal((await inspectRepositoryDescriptorAsync(configured)).available, true);

    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = "../somewhere else"\n',
    );
    assert.deepEqual(await inspectRepositoryDescriptorAsync(configured), {
      available: false,
      reason: "core-worktree-mismatch",
    });
  });

  it("reads bare booleans and core.worktree from per-worktree config", async () => {
    const root = globalThis.createTempDirectory("descriptor-worktree-config-");
    const bareGitDirectory = path.join(root, "bare.git");
    copyGitDirectory(bareGitDirectory);
    fs.writeFileSync(path.join(bareGitDirectory, "config"), "[core]\n\tbare\n");
    const bare = await discoverRepositoryDescriptorAsync(bareGitDirectory);
    assert.equal(bare.getWorkingDirectory(), null);
    assert.equal((await inspectRepositoryDescriptorAsync(bare)).available, true);

    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "configured worktree");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      "[core]\n\tbare = false\n[extensions]\n\tworktreeConfig\n",
    );
    fs.writeFileSync(
      path.join(gitDirectory, "config.worktree"),
      `[core]\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );
    const configured = await discoverRepositoryDescriptorAsync(gitDirectory);
    assert.equal(configured.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal((await inspectRepositoryDescriptorAsync(configured)).available, true);
  });

  it("parses exact config sections, quoted comments, and empty booleans", async () => {
    const root = globalThis.createTempDirectory("descriptor-config-syntax-");
    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "configured # worktree");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\tbare =\n\trepositoryformatversion = 0 # a comment ending in ${"\\"}\n\tworktree = ${JSON.stringify(
        workingDirectory,
      )} # keep the quoted hash\n[core "ignored"]\n\tworktree = ../wrong\n[extensions]\n\tworktreeConfig = false\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("treats malformed repository config as an operational error", async () => {
    const root = globalThis.createTempDirectory("descriptor-invalid-config-");
    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "worktree");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );
    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    for (const contents of [
      '[core]\n\tworktree = "unterminated\n',
      "[core\n\tworktree = ../worktree\n",
      "[core]\n\tworktree = ../worktree\n\tthis is not valid\n",
      "[core]\n\tworktree = C:\\invalid\n",
    ]) {
      fs.writeFileSync(path.join(gitDirectory, "config"), contents);
      let error;
      try {
        await inspectRepositoryDescriptorAsync(descriptor);
      } catch (caught) {
        error = caught;
      }
      assert.equal(error.code, "ERR_GIT_CONFIG_INVALID");
      assert.notEqual(error.code, "ERR_GIT_REPOSITORY_UNAVAILABLE");
    }
  });

  it("returns null when a markerless core.worktree directory is missing", async () => {
    const root = globalThis.createTempDirectory("descriptor-missing-core-worktree-");
    const gitDirectory = path.join(root, "configured.git");
    const missingWorkingDirectory = path.join(root, "missing-worktree");
    copyGitDirectory(gitDirectory);
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(missingWorkingDirectory)}\n`,
    );

    assert.equal(await discoverRepositoryDescriptorAsync(gitDirectory), null);
  });

  it("resolves markerless core.worktree through an included repository config", async () => {
    const root = globalThis.createTempDirectory("descriptor-included-core-worktree-");
    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "included-worktree");
    const includedConfig = path.join(root, "worktree.config");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      includedConfig,
      `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[include]\n\tpath = ${JSON.stringify(includedConfig)}\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("resolves core.worktree through a gitdir includeIf with literal parentheses", async () => {
    const root = globalThis.createTempDirectory("descriptor-conditional-core-worktree-");
    const gitDirectory = path.join(root, "configured(repo).git");
    const workingDirectory = path.join(root, "conditional-worktree");
    const includedConfig = path.join(root, "worktree.config");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(
      includedConfig,
      `[core]\n\tbare = false\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[includeIf "gitdir:**/configured(repo).git"]\n\tpath = ${JSON.stringify(includedConfig)}\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("parses a continued core.worktree value", async () => {
    const root = globalThis.createTempDirectory("descriptor-continued-core-worktree-");
    const gitDirectory = path.join(root, "configured.git");
    const workingDirectory = path.join(root, "continued-worktree");
    copyGitDirectory(gitDirectory);
    fs.mkdirSync(workingDirectory);
    const configuredPath = workingDirectory.replace(/\\/g, "/");
    const splitAt = configuredPath.length - "worktree".length;
    const continuedPath = `${configuredPath.slice(0, splitAt)}\\\n${configuredPath.slice(splitAt)}`;
    fs.writeFileSync(
      path.join(gitDirectory, "config"),
      `[core]\n\tbare = false\n\tworktree = ${continuedPath}\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  if (process.platform === "win32") {
    it("parses Git-for-Windows escaped unquoted paths", async () => {
      const root = globalThis.createTempDirectory("descriptor-windows-escaped-worktree-");
      const gitDirectory = path.join(root, "configured.git");
      const workingDirectory = path.join(root, "escaped-worktree");
      copyGitDirectory(gitDirectory);
      fs.mkdirSync(workingDirectory);
      fs.writeFileSync(
        path.join(gitDirectory, "config"),
        `[core]\n\tbare = false\n\tworktree = ${workingDirectory.replace(/\\/g, "\\\\")}\n`,
      );

      const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

      assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
      assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
    });
  }

  it("accepts a linked worktree with a nonstandard commondir layout", async () => {
    const root = globalThis.createTempDirectory("descriptor-arbitrary-common-");
    const commonDirectory = path.join(root, "object-store.git");
    const workingDirectory = path.join(root, "linked");
    const gitDirectory = path.join(root, "metadata", "linked.git");
    copyGitDirectory(commonDirectory);
    fs.mkdirSync(workingDirectory);
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(
      path.join(gitDirectory, "commondir"),
      `${path.relative(gitDirectory, commonDirectory)}\n`,
    );
    fs.writeFileSync(path.join(workingDirectory, ".git"), `gitdir: ${gitDirectory}\n`);

    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const inspection = await inspectRepositoryDescriptorAsync(descriptor);

    assert.equal(descriptor.getCommonDirectory(), canonical(commonDirectory));
    assert.equal(inspection.available, true);
    assert.equal(inspection.descriptor.commonDirectory, canonical(commonDirectory));
  });

  it("discovers markerless core.worktree from per-worktree config with commondir", async () => {
    const root = globalThis.createTempDirectory("descriptor-markerless-common-");
    const commonDirectory = path.join(root, "common.git");
    const gitDirectory = path.join(root, "metadata", "linked.git");
    const workingDirectory = path.join(root, "linked-worktree");
    copyGitDirectory(commonDirectory);
    fs.writeFileSync(
      path.join(commonDirectory, "config"),
      "[core]\n\tbare = false\n[extensions]\n\tworktreeConfig\n",
    );
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.mkdirSync(workingDirectory);
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(
      path.join(gitDirectory, "commondir"),
      `${path.relative(gitDirectory, commonDirectory)}\n`,
    );
    fs.writeFileSync(
      path.join(gitDirectory, "config.worktree"),
      `[core]\n\tworktree = ${JSON.stringify(workingDirectory)}\n`,
    );

    const descriptor = await discoverRepositoryDescriptorAsync(gitDirectory);

    assert.equal(descriptor.getWorkingDirectory(), canonical(workingDirectory));
    assert.equal(descriptor.getWorktreeGitMarker(), null);
    assert.equal((await inspectRepositoryDescriptorAsync(descriptor)).available, true);
  });

  it("checks the linked worktree common directory", async () => {
    const root = globalThis.createTempDirectory("descriptor-missing-common-");
    const commonDirectory = path.join(root, "common.git");
    const workingDirectory = path.join(root, "linked");
    copyGitDirectory(commonDirectory);
    fs.mkdirSync(workingDirectory);
    const gitDirectory = path.join(commonDirectory, "worktrees", "linked");
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../..\n");
    fs.writeFileSync(path.join(workingDirectory, ".git"), `gitdir: ${gitDirectory}\n`);
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../../../missing.git\n");

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "common-directory-missing",
    });
  });

  it("rejects a linked worktree whose commondir is retargeted", async () => {
    const root = globalThis.createTempDirectory("descriptor-retargeted-common-");
    const commonDirectory = path.join(root, "common.git");
    const otherCommonDirectory = path.join(root, "other.git");
    const workingDirectory = path.join(root, "linked");
    copyGitDirectory(commonDirectory);
    copyGitDirectory(otherCommonDirectory);
    fs.mkdirSync(workingDirectory);
    const gitDirectory = path.join(commonDirectory, "worktrees", "linked");
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    fs.writeFileSync(path.join(gitDirectory, "commondir"), "../..\n");
    fs.writeFileSync(path.join(workingDirectory, ".git"), `gitdir: ${gitDirectory}\n`);
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    fs.writeFileSync(path.join(gitDirectory, "commondir"), `${otherCommonDirectory}\n`);

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "common-directory-mismatch",
    });
  });

  it("detects commondir retargeting during descriptor inspection", async (t) => {
    const root = globalThis.createTempDirectory("descriptor-racing-common-");
    const commonDirectory = path.join(root, "common.git");
    const otherCommonDirectory = path.join(root, "other.git");
    const workingDirectory = path.join(root, "linked");
    copyGitDirectory(commonDirectory);
    copyGitDirectory(otherCommonDirectory);
    fs.mkdirSync(workingDirectory);
    const gitDirectory = path.join(commonDirectory, "worktrees", "linked");
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, "HEAD"), "ref: refs/heads/master\n");
    const commonPointer = path.join(gitDirectory, "commondir");
    fs.writeFileSync(commonPointer, "../..\n");
    fs.writeFileSync(path.join(workingDirectory, ".git"), `gitdir: ${gitDirectory}\n`);
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const stat = fs.promises.stat.bind(fs.promises);
    let pointerChecks = 0;
    t.mock.method(fs.promises, "stat", (candidate, ...args) => {
      if (path.basename(candidate) === "commondir" && ++pointerChecks === 2) {
        fs.writeFileSync(commonPointer, `${otherCommonDirectory}\n`);
      }
      return stat(candidate, ...args);
    });

    assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
      available: false,
      reason: "common-directory-mismatch",
    });
  });

  if (process.platform !== "win32") {
    it("classifies a looping worktree marker as unavailable", async () => {
      const { workingDirectory } = createGitfileRepository();
      const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
      const markerPath = path.join(workingDirectory, ".git");
      fs.unlinkSync(markerPath);
      fs.symlinkSync(".git", markerPath);

      assert.deepEqual(await inspectRepositoryDescriptorAsync(descriptor), {
        available: false,
        reason: "worktree-marker-invalid",
      });
    });
  }

  it("throws a repository-unavailable error with stable identity details", async () => {
    const { workingDirectory } = createGitfileRepository();
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    fs.unlinkSync(path.join(workingDirectory, ".git"));

    let error;
    try {
      await assertRepositoryDescriptorAvailableAsync(descriptor, { operation: "status" });
    } catch (caught) {
      error = caught;
    }

    assert.equal(error.code, "ERR_GIT_REPOSITORY_UNAVAILABLE");
    assert.equal(error.operation, "status");
    assert.equal(error.reason, "worktree-marker-missing");
    assert.equal(error.gitDirectory, descriptor.getPath().replace(/\\/g, "/"));
    assert.equal(error.workingDirectory, descriptor.getWorkingDirectory());
  });

  it("rejects an incomplete legacy host descriptor", async () => {
    const workingDirectory = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);

    await assert.rejects(
      assertRepositoryDescriptorAvailableAsync({
        gitDirectory: descriptor.getPath(),
        workingDirectory: descriptor.getWorkingDirectory(),
        worktreeGitMarker: descriptor.getWorktreeGitMarker(),
      }),
      {
        code: "ERR_GIT_REPOSITORY_DESCRIPTOR",
      },
    );
  });

  it("stops at a malformed or dangling nested .git marker instead of using its parent", async () => {
    const outerWorkingDirectory = copyFixture("working-dir");
    const nestedDirectory = path.join(outerWorkingDirectory, "nested");
    fs.mkdirSync(nestedDirectory);
    const markerPath = path.join(nestedDirectory, ".git");

    for (const contents of [
      "broken\n",
      "gitdir: ../missing.git\n",
      "junk\ngitdir: ../.git\n",
      "gitdir:\n../.git\n",
    ]) {
      fs.writeFileSync(markerPath, contents);
      assert.equal(await discoverRepositoryDescriptorAsync(nestedDirectory), null);
    }

    fs.unlinkSync(markerPath);
    fs.symlinkSync(
      path.join(nestedDirectory, "missing.git"),
      markerPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(await discoverRepositoryDescriptorAsync(nestedDirectory), null);
  });

  it("returns null outside a repository", async () => {
    const dir = globalThis.createTempDirectory("descriptor-no-repo-");
    assert.equal(await discoverRepositoryDescriptorAsync(dir), null);
  });

  it("does not fall through to a parent repository when a nested marker is inaccessible", async (t) => {
    const workingDirectory = copyFixture("working-dir");
    const nestedDirectory = path.join(workingDirectory, "nested");
    const markerPath = path.join(nestedDirectory, ".git");
    fs.mkdirSync(nestedDirectory);
    const permissionError = Object.assign(new Error("marker access denied"), { code: "EACCES" });
    const lstat = fs.promises.lstat.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", (candidate, ...args) =>
      path.resolve(candidate) === path.resolve(markerPath)
        ? Promise.reject(permissionError)
        : lstat(candidate, ...args),
    );

    await assert.rejects(discoverRepositoryDescriptorAsync(nestedDirectory), (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, permissionError),
    );
  });

  it("propagates inspection permission errors without classifying them as unavailable", async (t) => {
    const workingDirectory = copyFixture("working-dir");
    const descriptor = await discoverRepositoryDescriptorAsync(workingDirectory);
    const permissionError = Object.assign(new Error("Git directory access denied"), {
      code: "EACCES",
    });
    const stat = fs.promises.stat.bind(fs.promises);
    t.mock.method(fs.promises, "stat", (candidate, ...args) =>
      path.resolve(candidate) === path.resolve(descriptor.getPath())
        ? Promise.reject(permissionError)
        : stat(candidate, ...args),
    );

    await assert.rejects(assertRepositoryDescriptorAvailableAsync(descriptor), (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, permissionError),
    );
  });
});
