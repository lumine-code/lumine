const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseGitRemote } = require("../../../src/git/remote");

describe("Git remote addresses", () => {
  it("normalizes URL and scp transports without retaining credentials", () => {
    for (const remote of [
      "git@github.com:team/repo.git",
      "github.com:team/repo.git",
      "ssh://alice@github.com/team/repo.git",
      "git://github.com/team/repo.git/",
      "https://alice:secret@github.com/team/repo.git",
    ]) {
      const parsed = parseGitRemote(remote);
      assert.equal(parsed.host, "github.com");
      assert.equal(parsed.namespace, "team");
      assert.equal(parsed.repository, "repo");
      assert.equal(parsed.webURL, "https://github.com/team/repo");
      assert.equal(Object.isFrozen(parsed), true);
      assert.ok(!JSON.stringify(parsed).includes("secret"));
    }
  });

  it("preserves nested namespaces and HTTP ports, while keeping SSH ports out of browser URLs", () => {
    assert.deepEqual(parseGitRemote("https://gitlab.example:8443/team/subgroup/repo.git"), {
      transport: "https",
      host: "gitlab.example",
      port: "8443",
      namespace: "team/subgroup",
      repository: "repo",
      path: "team/subgroup/repo",
      webURL: "https://gitlab.example:8443/team/subgroup/repo",
    });
    const ssh = parseGitRemote("ssh://alice@gitlab.example:2222/team/repo.git");
    assert.equal(ssh.port, "2222");
    assert.equal(ssh.webURL, "https://gitlab.example/team/repo");
    assert.equal(
      parseGitRemote("http://forge.example/team/repo").webURL,
      "http://forge.example/team/repo",
    );
  });

  it("does not infer a different host from a substring", () => {
    assert.equal(parseGitRemote("https://notgithub.com/team/repo.git").host, "notgithub.com");
    assert.equal(
      parseGitRemote("https://github.com.example/team/repo.git").host,
      "github.com.example",
    );
  });

  it("accepts a root repository such as a GitHub gist", () => {
    const gist = parseGitRemote("git@gist.github.com:abc123.git");
    assert.equal(gist.namespace, "");
    assert.equal(gist.repository, "abc123");
    assert.equal(gist.webURL, "https://gist.github.com/abc123");
  });

  it("rejects local paths, unsupported protocols and incomplete repository addresses", () => {
    for (const remote of [
      null,
      "",
      "../repo",
      "C:\\repos\\sample",
      "/repos/sample",
      "file:///team/repo",
      "ftp://host/team/repo",
      "https://host/",
      "git@host:team//repo",
      "git@invalid host:team/repo",
    ]) {
      assert.equal(parseGitRemote(remote), null, String(remote));
    }
  });
});
