const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const GitRepository = require("../../src/git-repository");
const GitRepositoryOperationProvider = require("../../src/git-repository-operation-provider");
const GitRepositoryRefsProvider = require("../../src/git-repository-refs-provider");
const { discoverRepositoryDescriptorAsync } = require("../../src/git-repository-descriptor");

describe("fresh Git HEAD reads", () => {
  it("queries just the symbolic ref and resolved object ID", async (t) => {
    const runner = {
      run: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(""),
      ),
    };
    const provider = new GitRepositoryRefsProvider({ runner });
    const signal = new AbortController().signal;
    await provider.readHead("repository", { priority: "interactive", signal });

    const options = { priority: "interactive", signal, allowedExitCodes: [0, 1] };
    assert.deepEqual(
      runner.run.mock.calls.map((call) => call.arguments),
      [
        [["symbolic-ref", "--quiet", "HEAD"], "repository", options],
        [["rev-parse", "--verify", "--quiet", "HEAD"], "repository", options],
      ],
    );
  });

  it("reads unborn and detached HEAD and resolves linked worktree HEAD independently", async () => {
    const provider = new GitRepositoryOperationProvider();
    const directory = temp.mkdirSync("fresh-git-head");
    await provider.initializeRepository(directory, { initialBranch: "main" });
    const repository = new GitRepository(await discoverRepositoryDescriptorAsync(directory));
    let linked;
    try {
      const operations = provider.createRepositoryOperations({ repository });
      const unborn = await repository.readHead();
      assert.deepEqual(unborn, {
        name: "main",
        ref: "refs/heads/main",
        oid: null,
        detached: false,
        unborn: true,
      });
      assert.equal(Object.isFrozen(unborn), true);

      await operations.setConfig("user.name", "Lumine Specs");
      await operations.setConfig("user.email", "specs@lumine.invalid");
      await operations.commit("First", { allowEmpty: true });
      const original = await repository.readHead();
      assert.match(original.oid, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
      assert.deepEqual(original, { ...unborn, oid: original.oid, unborn: false });

      const worktree = path.join(temp.mkdirSync("fresh-git-head-peer"), "linked");
      await operations.worktreeAdd(worktree, { branch: "feature" });
      linked = new GitRepository(await discoverRepositoryDescriptorAsync(worktree));
      await operations.checkout(original.oid, { detach: true });

      assert.deepEqual(await repository.readHead(), {
        oid: original.oid,
        name: null,
        ref: null,
        detached: true,
        unborn: false,
      });
      assert.deepEqual(await linked.readHead(), {
        ...original,
        name: "feature",
        ref: "refs/heads/feature",
      });
      assert.equal(repository.getStatusSnapshot().initialized, false);
      assert.equal(repository.getRefsSnapshot().initialized, false);
    } finally {
      linked?.destroy();
      repository.destroy();
    }
  });
});
