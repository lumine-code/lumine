const { describe, afterEach, mock, beforeEach, it } = require("node:test");
afterEach(() => mock.restoreAll());
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ChildProcess = require("node:child_process");
const GitRepositoryProvider = require("../../src/git-repository-provider");
const GitRunner = require("../../src/git-runner");
const { discoverRepositoryDescriptorAsync } = require("../../src/git-repository-descriptor");
const repositoryPaths = require("../../src/repository-paths");
const { deferred } = require("../../src/file-watch-protocol");

describe("Git repository provider filesystem lifecycle", () => {
  let directory;
  let provider;
  let links;

  const canonical = (target) => fs.realpathSync.native(target).replace(/\\/g, "/");
  const git = (args) => ChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();

  function makeFilesWritable(root) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const target = path.join(root, entry.name);
      if (entry.isDirectory()) makeFilesWritable(target);
      else fs.chmodSync(target, 0o666);
    }
  }

  function init(name, options = []) {
    const target = path.join(directory, name);
    git(["init", "--quiet", ...options, target]);
    return target;
  }

  function link(target, name) {
    const alias = path.join(directory, name);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    links.add(alias);
    return alias;
  }

  async function overlappingLookups(name) {
    const target = init(name);
    const entered = deferred();
    const finish = deferred();
    const stat = fs.promises.stat.bind(fs.promises);
    let hold = true;
    mock.method(fs.promises, "stat", async (candidate, options) => {
      const value = await stat(candidate, options);
      if (hold && path.resolve(candidate) === path.join(target, ".git") && options?.bigint) {
        hold = false;
        entered.resolve();
        await finish.promise;
      }
      return value;
    });
    const older = provider.repositoryForPath(target);
    await entered.promise;
    let newer;
    try {
      newer = await provider.repositoryForPath(target);
    } finally {
      finish.resolve();
    }
    return { target, older: await older, newer };
  }

  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lumine-provider-")));
    provider = new GitRepositoryProvider({ isRegistered: () => false });
    links = new Set();
  });

  afterEach(() => {
    const repositories = new Set(
      [...provider.repositoriesByGitDirectory.values()].flatMap((group) => [...group]),
    );
    for (const repository of repositories) repository.destroy();
    for (const alias of [...links].reverse()) {
      try {
        fs.unlinkSync(alias);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    assert.equal(path.dirname(path.resolve(directory)), fs.realpathSync.native(os.tmpdir()));
    makeFilesWritable(directory);
    fs.rmSync(directory, { recursive: true, force: true });
    repositoryPaths.clearRealpathCache();
  });

  it("does not discover a lexical parent through a link into an external non-repository", async () => {
    const outer = init("outer");
    const external = path.join(directory, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "file"), "outside");
    const alias = link(external, "outer/linked");
    const requested = path.join(alias, "file");
    const result = ChildProcess.spawnSync("git", ["-C", alias, "rev-parse", "--show-toplevel"]);

    assert.equal(result.status, 128);
    assert.equal(await discoverRepositoryDescriptorAsync(requested), null);
    assert.equal(await provider.repositoryForPath(path.join(alias, "missing", "file")), null);
    assert.notEqual(await provider.repositoryForPath(outer), null);
  });

  it("routes a symlinked directory to the repository containing its physical target", async () => {
    init("outer");
    const target = init("target");
    const nested = path.join(target, "nested");
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, "file"), "target");
    const alias = link(nested, "outer/linked");
    const requested = path.join(alias, "file");

    assert.equal(canonical(git(["-C", alias, "rev-parse", "--show-toplevel"])), canonical(target));
    assert.equal(
      (await discoverRepositoryDescriptorAsync(requested)).getWorkingDirectory(),
      canonical(target),
    );
  });

  it("resolves a relative gitfile against the physical worktree through an alias", async () => {
    const metadata = path.join(directory, "metadata.git");
    const target = init("worktree", ["--separate-git-dir", metadata]);
    fs.unlinkSync(path.join(target, ".git"));
    fs.writeFileSync(path.join(target, ".git"), "gitdir: ../metadata.git\n");
    const alias = link(target, "aliases/repository");
    const repository = await provider.repositoryForPath(alias);

    assert.equal(
      canonical(git(["-C", alias, "rev-parse", "--absolute-git-dir"])),
      canonical(metadata),
    );
    assert.equal(repository.getPath().replace(/\\/g, "/"), canonical(metadata));
    assert.equal(
      (await discoverRepositoryDescriptorAsync(alias)).getPath().replace(/\\/g, "/"),
      canonical(metadata),
    );
    provider.commitRepositoryForPath(repository, alias);
    assert.equal(provider.getRepositoryForPath(path.join(alias, "file")), repository);
  });

  it("rediscovers a retargeted alias despite primed synchronous path caches", async () => {
    const first = init("first");
    const second = init("second");
    fs.writeFileSync(path.join(first, "file"), "first");
    fs.writeFileSync(path.join(second, "file"), "second");
    const alias = link(first, "alias");
    repositoryPaths.normalizePath(alias, true);
    repositoryPaths.realpathRecursive(path.join(alias, "file"));
    assert.equal(
      (await discoverRepositoryDescriptorAsync(alias)).getWorkingDirectory(),
      canonical(first),
    );
    fs.unlinkSync(alias);
    fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");

    assert.equal(
      (await discoverRepositoryDescriptorAsync(alias)).getWorkingDirectory(),
      canonical(second),
    );
  });

  it("preserves the opened alias for a bare repository", async () => {
    const target = init("bare.git", ["--bare"]);
    const alias = link(target, "bare-alias");
    const repository = await provider.repositoryForPath(path.join(alias, "objects"));
    provider.commitRepositoryForPath(repository, path.join(alias, "objects"));

    assert.equal(repository.getWorkingDirectory(), null);
    assert.equal(repository.getPath().replace(/\\/g, "/"), canonical(target));
    assert.equal(provider.getRepositoryForPath(path.join(alias, "objects")), repository);
  });

  it("releases a pending candidate after negative rediscovery of a deleted marker", async () => {
    const target = init("pending");
    const repository = await provider.repositoryForPath(target);
    fs.rmSync(path.join(target, ".git"), { recursive: true, force: true });

    assert.equal(await provider.repositoryForPath(target), null);
    provider.sweepUnregisteredRepositories();
    provider.commitRepositoryForPath(repository, target);
    assert.equal(repository.isDestroyed(), true);
    assert.ok(provider.pendingDescriptorsByPath.size === 0);
    assert.deepEqual(Object.values(provider.pathToRepository), []);
  });

  it("does not let an older negative lookup destroy a newer pending initialization", async (t) => {
    const target = path.join(directory, "initialized-during-discovery");
    fs.mkdirSync(target);
    const entered = deferred();
    const finish = deferred();
    const stat = fs.promises.stat.bind(fs.promises);
    let hold = true;
    t.mock.method(fs.promises, "stat", async (candidate, options) => {
      if (hold && path.resolve(candidate) === path.join(directory, "HEAD")) {
        hold = false;
        entered.resolve();
        await finish.promise;
      }
      return stat(candidate, options);
    });
    const older = provider.repositoryForPath(target);
    await entered.promise;
    let current;
    try {
      git(["init", "--quiet", target]);
      current = await provider.repositoryForPath(target);
      assert.notEqual(current, null);
    } finally {
      finish.resolve();
    }
    assert.equal(await older, null);
    assert.equal(current.isDestroyed(), false);
    provider.commitRepositoryForPath(current, target);
    assert.equal(provider.getRepositoryForPath(target), current);
  });

  it("discards an older positive result without replacing a newer pending candidate", async (t) => {
    const target = init("positive-result-race");
    const metadata = path.join(target, ".git");
    const entered = deferred();
    const finish = deferred();
    const stat = fs.promises.stat.bind(fs.promises);
    let hold = true;
    t.mock.method(fs.promises, "stat", async (candidate, options) => {
      const value = await stat(candidate, options);
      if (hold && path.resolve(candidate) === metadata && options?.bigint === true) {
        hold = false;
        entered.resolve();
        await finish.promise;
      }
      return value;
    });
    const older = provider.repositoryForPath(target);
    await entered.promise;
    let current;
    try {
      fs.renameSync(metadata, path.join(directory, "old-positive-metadata.git"));
      git(["init", "--quiet", target]);
      current = await provider.repositoryForPath(target);
    } finally {
      finish.resolve();
    }
    assert.equal(await older, null);
    assert.equal(current.isDestroyed(), false);
    provider.commitRepositoryForPath(current, target);
    assert.equal(provider.getRepositoryForPath(target), current);
    assert.deepEqual(Object.values(provider.pathToRepository), [current]);
  });

  it("adopts the current identity without letting an older abandonment destroy its owner", async () => {
    const { target, older, newer } = await overlappingLookups("concurrent-abandonment");
    assert.equal(older, newer);
    assert.notEqual(older, null);
    assert.equal(provider.abandonRepositoryForPath(older, target), true);
    assert.equal(newer.isDestroyed(), false);
    provider.commitRepositoryForPath(newer, target);
    assert.equal(provider.getRepositoryForPath(target), newer);
    assert.ok(provider.pendingDescriptorsByPath.size === 0);
    assert.ok(provider.pendingDiscoveryRequestsByPath.size === 0);
  });

  it("keeps an older accepted lookup alive when the newer overlapping lookup is abandoned", async () => {
    const { target, older, newer } = await overlappingLookups("concurrent-acceptance");
    assert.equal(older, newer);
    assert.notEqual(older, null);
    provider.commitRepositoryForPath(older, target);
    assert.equal(provider.abandonRepositoryForPath(newer, target), true);
    assert.equal(older.isDestroyed(), false);
    assert.equal(provider.getRepositoryForPath(target), older);
    assert.ok(provider.pendingDescriptorsByPath.size === 0);
    assert.ok(provider.pendingDiscoveryRequestsByPath.size === 0);
  });

  it("uses a new identity when Git is initialized again at the same path", async () => {
    const target = init("reinitialized");
    const original = await provider.repositoryForPath(target);
    provider.commitRepositoryForPath(original, target);
    fs.renameSync(path.join(target, ".git"), path.join(directory, "old-metadata.git"));
    git(["init", "--quiet", target]);
    const replacement = await provider.repositoryForPath(target);

    assert.notEqual(replacement, original);
    assert.equal(original.isDestroyed(), false);
    provider.commitRepositoryForPath(replacement, target);
    assert.equal(original.isDestroyed(), true);
    assert.equal(provider.getRepositoryForPath(target), replacement);
  });

  it("discovers Git initialization after an earlier negative lookup", async () => {
    const target = path.join(directory, "not-yet-initialized");
    fs.mkdirSync(target);
    assert.equal(await provider.repositoryForPath(target), null);
    git(["init", "--quiet", target]);
    const repository = await provider.repositoryForPath(target);
    assert.notEqual(repository, null);
    provider.commitRepositoryForPath(repository, target);
    assert.equal(provider.getRepositoryForPath(target), repository);
  });

  it("uses a new identity when a repository is replaced by a copy at the same path", async () => {
    const target = init("replaced-by-copy");
    const original = await provider.repositoryForPath(target);
    provider.commitRepositoryForPath(original, target);
    const moved = path.join(directory, "saved-original");
    fs.renameSync(target, moved);
    fs.cpSync(moved, target, { recursive: true });
    const replacement = await provider.repositoryForPath(target);
    assert.notEqual(replacement, original);
    assert.notDeepEqual(
      replacement.getWorkingDirectoryIdentity(),
      original.getWorkingDirectoryIdentity(),
    );
    provider.commitRepositoryForPath(replacement, target);
    assert.equal(original.isDestroyed(), true);
    assert.equal(provider.getRepositoryForPath(target), replacement);
  });

  it("replaces the facade after a worktree move updates its gitfile relationship", async () => {
    const main = init("main");
    fs.writeFileSync(path.join(main, "file"), "committed");
    git(["-C", main, "add", "file"]);
    git([
      "-C",
      main,
      "-c",
      "user.name=Provider Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "Initial",
    ]);
    const oldPath = path.join(directory, "old-worktree");
    const newPath = path.join(directory, "moved-worktree");
    git(["-C", main, "worktree", "add", "--quiet", "--detach", oldPath]);
    const original = await provider.repositoryForPath(oldPath);
    provider.commitRepositoryForPath(original, oldPath);
    git(["-C", main, "worktree", "move", oldPath, newPath]);
    const moved = await provider.repositoryForPath(newPath);

    assert.notEqual(moved, original);
    assert.equal(moved.getPath(), original.getPath());
    assert.equal(original.isDestroyed(), false);
    provider.commitRepositoryForPath(moved, newPath);
    assert.equal(original.isDestroyed(), true);
    assert.equal(moved.getWorkingDirectory(), canonical(newPath));
  });

  it("shares concurrent candidate reads while preserving fresh final identity reads", async (t) => {
    const target = init("many-files");
    const files = Array.from({ length: 40 }, (_, index) => path.join(target, `file-${index}`));
    for (const file of files) fs.writeFileSync(file, "contents");
    const lstat = t.mock.method(fs.promises, "lstat");
    const stat = t.mock.method(fs.promises, "stat");
    const runResult = t.mock.method(GitRunner.prototype, "runResult");
    const repositories = await Promise.all(files.map((file) => provider.repositoryForPath(file)));
    const marker = path.join(target, ".git");
    const markerWalks = lstat.mock.calls
      .map((call) => call.arguments)
      .filter(([candidate, options]) => path.resolve(candidate) === marker && !options?.bigint);
    const identityReads = stat.mock.calls
      .map((call) => call.arguments)
      .filter(
        ([candidate, options]) => path.resolve(candidate) === marker && options?.bigint === true,
      );
    const ownershipProbes = runResult.mock.calls
      .map((call) => call.arguments)
      .filter(
        ([args, cwd]) =>
          args[0] === "rev-parse" &&
          args[1] === "--absolute-git-dir" &&
          path.resolve(cwd) === target,
      );

    assert.equal(new Set(repositories).size, 1);
    assert.ok(markerWalks.length < files.length / 2);
    assert.ok(identityReads.length >= files.length * 2);
    assert.ok(ownershipProbes.length > 0);
    assert.ok(ownershipProbes.length < files.length / 2);
    for (let index = 0; index < files.length; index++) {
      provider.commitRepositoryForPath(repositories[index], files[index]);
    }
    assert.ok(provider.pendingDescriptorsByPath.size === 0);
  });

  it("does not borrow a previous request's final identity after same-path replacement", async (t) => {
    const target = init("concurrent-replacement");
    const metadata = path.join(target, ".git");
    const entered = deferred();
    const finish = deferred();
    const stat = fs.promises.stat.bind(fs.promises);
    let hold = true;
    let oldIdentity;
    t.mock.method(fs.promises, "stat", async (candidate, options) => {
      const value = await stat(candidate, options);
      if (hold && path.resolve(candidate) === metadata && options?.bigint === true) {
        hold = false;
        oldIdentity = String(value.ino);
        entered.resolve();
        await finish.promise;
      }
      return value;
    });
    const first = discoverRepositoryDescriptorAsync(target);
    await entered.promise;
    fs.renameSync(metadata, path.join(directory, "old-concurrent-metadata.git"));
    git(["init", "--quiet", target]);
    let second;
    const ready = discoverRepositoryDescriptorAsync(target);
    let timeout;
    try {
      second = await Promise.race([
        ready,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Final identity read was borrowed")), 5000);
        }),
      ]);
      assert.notEqual(second.getGitDirectoryIdentity().inode, oldIdentity);
    } finally {
      clearTimeout(timeout);
      finish.resolve();
      await first;
      await ready;
    }
  });
});
