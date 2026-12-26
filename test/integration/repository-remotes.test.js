const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const GitRepository = require("../../src/git-repository");

describe("repository remote reads", () => {
  let repository;

  afterEach(() => {
    return repository?.destroy();
  });

  it("reads effective fetch and push URLs without loading either snapshot", async (t) => {
    const directory = temp.mkdirSync("git-remotes-");
    fs.copySync(
      path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "git",
        "working-dir",
      ),
      directory,
    );
    const gitDirectory = path.join(directory, ".git");
    fs.renameSync(path.join(directory, "git.git"), gitDirectory);
    const config = path.join(gitDirectory, "config");
    fs.appendFileSync(
      config,
      '\n[remote "remote-spec"]\n\turl = remote-spec-prefix:owner/repo.git\n' +
        '\tpushurl = git@example.invalid:owner/repo.git\n[url "https://example.invalid/"]\n' +
        "\tinsteadOf = remote-spec-prefix:\n",
    );
    repository = await GitRepository.open(directory);
    const request = t.mock.method(repository.gitHostClient, "request");

    const remotes = await repository.readRemotes();
    const remote = remotes.find(({ name }) => name === "remote-spec");
    assert.deepEqual(remote, {
      name: "remote-spec",
      fetchUrl: "https://example.invalid/owner/repo.git",
      pushUrl: "git@example.invalid:owner/repo.git",
    });
    assert.equal(Object.isFrozen(remotes), true);
    assert.equal(Object.isFrozen(remote), true);
    assert.deepEqual(
      request.mock.calls.map((call) => call.arguments).map(([operation]) => operation),
      ["readRemotes"],
    );
    assert.equal(repository.getStatusSnapshot().initialized, false);
    assert.equal(repository.getRefsSnapshot().initialized, false);
  });
});
