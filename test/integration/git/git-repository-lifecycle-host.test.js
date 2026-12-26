const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const GitHost = require("../../../src/git/host/git-host");
const GitRepository = require("../../../src/git/git-repository");

describe("Git repository lifecycle through the real worker", () => {
  let repositories;

  beforeEach(() => {
    repositories = [];
    GitHost.reset();
    GitHost.setForkModeForTesting(true);
    GitHost.setChildFactoryForTesting(null);
  });

  afterEach(() => {
    for (const repository of repositories) repository.destroy();
    GitHost.reset();
    GitHost.setForkModeForTesting(null);
  });

  function copyRepository(directory) {
    fs.copySync(path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir"), directory);
    fs.renameSync(path.join(directory, "git.git"), path.join(directory, ".git"));
  }

  async function open(directory) {
    const repository = await GitRepository.open(directory);
    assert.notEqual(repository, null);
    repositories.push(repository);
    return repository;
  }

  async function configure(repository, value) {
    await GitHost.instance().request("execRepository", {
      descriptor: repository.getHostDescriptor(),
      args: ["config", "lumine.lifecycle", value],
      options: {},
      raw: false,
    });
  }

  it("retires the old descriptor after a move and reads the new location independently", async (t) => {
    const root = globalThis.createTempDirectory("git-lifecycle-move-");
    const original = path.join(root, "original");
    const moved = path.join(root, "moved");
    copyRepository(original);
    const repository = await open(original);
    await configure(repository, "original");
    const baseline = await repository.refreshStatusSnapshot();
    const unavailable = t.mock.fn();
    repository.onDidBecomeUnavailable(unavailable);
    fs.renameSync(original, moved);

    await assert.rejects(repository.getConfigValueAsync("lumine.lifecycle"), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
    });
    await assert.rejects(repository.refreshStatusSnapshot(), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
    });
    assert.equal(unavailable.mock.callCount(), 1);
    assert.equal(repository.getStatusSnapshot(), baseline);

    const replacement = await open(moved);
    assert.equal(await replacement.getConfigValueAsync("lumine.lifecycle"), "original");
    assert.equal((await replacement.refreshStatusSnapshot()).head.oid, baseline.head.oid);
  });

  it("rejects stale writes after metadata is replaced at the same working directory", async () => {
    const root = globalThis.createTempDirectory("git-lifecycle-replace-");
    const workingDirectory = path.join(root, "repository");
    copyRepository(workingDirectory);
    const original = await open(workingDirectory);
    await configure(original, "original");
    const descriptor = original.getHostDescriptor();
    // Move the old metadata away to prevent filesystem inode reuse from
    // making two genuinely different repositories look like one identity.
    fs.renameSync(path.join(workingDirectory, ".git"), path.join(root, "old.git"));
    fs.copySync(
      path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir", "git.git"),
      path.join(workingDirectory, ".git"),
    );
    const replacement = await open(workingDirectory);
    await configure(replacement, "replacement");

    await assert.rejects(
      GitHost.instance().request("execRepository", {
        descriptor,
        args: ["config", "lumine.lifecycle", "stale-write"],
        options: {},
        raw: false,
      }),
      { code: "ERR_GIT_REPOSITORY_UNAVAILABLE" },
    );
    await assert.rejects(original.getConfigValueAsync("lumine.lifecycle"), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
    });
    assert.equal(await replacement.getConfigValueAsync("lumine.lifecycle"), "replacement");
  });

  it("reports missing Git structure without publishing another status snapshot", async () => {
    const root = globalThis.createTempDirectory("git-lifecycle-delete-");
    copyRepository(root);
    const repository = await open(root);
    const baseline = await repository.refreshStatusSnapshot();
    fs.unlinkSync(path.join(root, ".git", "HEAD"));
    await assert.rejects(repository.refreshStatusSnapshot(), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
    });
    assert.equal(repository.getStatusSnapshot(), baseline);
  });

  it("handles a case-only rename according to the filesystem's path semantics", async () => {
    const root = globalThis.createTempDirectory("git-lifecycle-case-");
    const original = path.join(root, "repository");
    const renamed = path.join(root, "REPOSITORY");
    copyRepository(original);
    const repository = await open(original);
    await configure(repository, "case-rename");
    fs.renameSync(original, renamed);
    // Case-insensitive filesystems still resolve the subscriber's old spelling.
    if (fs.existsSync(original)) {
      assert.equal(await repository.getConfigValueAsync("lumine.lifecycle"), "case-rename");
    } else {
      await assert.rejects(repository.getConfigValueAsync("lumine.lifecycle"), {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
      });
    }
    const replacement = await open(renamed);
    assert.equal(await replacement.getConfigValueAsync("lumine.lifecycle"), "case-rename");
  });
});
