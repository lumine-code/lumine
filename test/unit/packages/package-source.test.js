const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  assertSafeCatalogPackageSource,
  cloneUrlForRepository,
  listPackageRepositoryRefs,
  normalizeRepositoryOrigin,
  parsePackageSource,
  parseRemoteTags,
  resolvePackageSource,
  selectLatestTag,
  sortRemoteTags,
} = require("../../../src/packages/install/source");

describe("package source", function () {
  it("defaults to the latest release selector", function () {
    assert.deepEqual(parsePackageSource("owner/repo"), {
      repository: "owner/repo",
      selector: { type: "latest", value: null },
      source: "owner/repo",
    });
  });

  it("parses explicit branches, tags, and commits", function () {
    assert.deepEqual(parsePackageSource("owner/repo#branch:next").selector, {
      type: "branch",
      value: "next",
    });
    assert.deepEqual(parsePackageSource("owner/repo#tag:v2.0.0").selector, {
      type: "tag",
      value: "v2.0.0",
    });
    assert.deepEqual(parsePackageSource("owner/repo#commit:abcdef1").selector, {
      type: "commit",
      value: "abcdef1",
    });
  });

  it("parses compact tag, commit, and branch selectors", function () {
    assert.deepEqual(parsePackageSource("owner/repo@2.1.1").selector, {
      type: "tag",
      value: "2.1.1",
    });
    assert.deepEqual(parsePackageSource("owner/repo#abcdef1").selector, {
      type: "commit",
      value: "abcdef1",
    });
    assert.deepEqual(parsePackageSource("owner/repo~feature/Next").selector, {
      type: "branch",
      value: "feature/Next",
    });
  });

  it("supports GitHub shorthand and generic Git URLs", function () {
    assert.equal(cloneUrlForRepository("owner/repo"), "https://github.com/owner/repo.git");
    assert.equal(
      cloneUrlForRepository("https://example.com/owner/repo.git"),
      "https://example.com/owner/repo.git",
    );
  });

  it("normalizes transports and preserves unknown-host path case", function () {
    assert.equal(normalizeRepositoryOrigin("Owner/Repo@1.0.0"), "github.com/owner/repo");
    assert.equal(
      normalizeRepositoryOrigin("git@github.com:OWNER/Repo.git"),
      "github.com/owner/repo",
    );
    assert.equal(
      normalizeRepositoryOrigin("ssh://git@example.test:22/Owner/Repo.git"),
      "example.test/Owner/Repo",
    );
    assert.equal(
      normalizeRepositoryOrigin("https://example.test/owner/repo.git"),
      "example.test/owner/repo",
    );
    assert.equal(
      normalizeRepositoryOrigin("https://Example.test:8443/Owner/Repo.git"),
      "example.test:8443/Owner/Repo",
    );
    assert.equal(
      normalizeRepositoryOrigin("https://[2001:4860:4860::8888]:8443/Owner/Repo.git"),
      "[2001:4860:4860::8888]:8443/Owner/Repo",
    );
  });

  it("limits automatic catalog sources to public HTTPS", function () {
    assert.equal(assertSafeCatalogPackageSource("Owner/Repo").originKey, "github.com/owner/repo");
    assert.throws(() => assertSafeCatalogPackageSource("git@github.com:owner/repo.git"));
    assert.throws(() => assertSafeCatalogPackageSource("git://github.com/owner/repo.git"));
    assert.throws(() => assertSafeCatalogPackageSource("ext::helper owner/repo"));
    assert.throws(() => assertSafeCatalogPackageSource("file:///tmp/owner/repo"));
    assert.throws(() => assertSafeCatalogPackageSource("https://localhost/owner/repo"));
    assert.throws(() => assertSafeCatalogPackageSource("https://10.0.0.1/owner/repo"));
    assert.throws(() => assertSafeCatalogPackageSource("../repo"));
  });

  it("selects the highest stable semver tag and uses peeled annotated tag SHAs", function () {
    const tags = parseRemoteTags(
      [
        "1111111111111111111111111111111111111111\trefs/tags/v1.0.0",
        "2222222222222222222222222222222222222222\trefs/tags/v2.0.0-beta.1",
        "3333333333333333333333333333333333333333\trefs/tags/v1.5.0",
        "4444444444444444444444444444444444444444\trefs/tags/v1.5.0^{}",
      ].join("\n"),
    );
    assert.deepEqual(selectLatestTag(tags), {
      name: "v1.5.0",
      sha: "4444444444444444444444444444444444444444",
      version: "1.5.0",
    });
  });

  it("falls back to the default branch when a repository has only prerelease tags", async () => {
    assert.equal(
      selectLatestTag([{ name: "v2.0.0-beta.1", sha: "2222222222222222222222222222222222222222" }]),
      null,
    );

    let call = 0;
    const resolved = await resolvePackageSource("owner/repo", async () => {
      call++;
      return call === 1
        ? "2222222222222222222222222222222222222222\trefs/tags/v2.0.0-beta.1"
        : "1111111111111111111111111111111111111111\tHEAD";
    });

    assert.deepEqual(resolved.selector, { type: "default", value: "HEAD" });
    assert.equal(resolved.updatePolicy, "default-branch");
  });

  it("resolves the default selector to the latest stable tag", async () => {
    const resolved = await resolvePackageSource("owner/repo", async (_url, options) => {
      assert.deepEqual(options, ["--tags"]);
      return [
        "1111111111111111111111111111111111111111\trefs/tags/v1.0.0",
        "2222222222222222222222222222222222222222\trefs/tags/v2.0.0",
      ].join("\n");
    });

    assert.equal(resolved.fetchRef, "refs/tags/v2.0.0");
    assert.equal(resolved.sha, "2222222222222222222222222222222222222222");
    assert.equal(resolved.updatePolicy, "latest-tag");
  });

  it("resolves an unprefixed semantic version to a v-prefixed tag when necessary", async () => {
    const resolved = await resolvePackageSource(
      "owner/repo@2.1.1",
      async () => "1111111111111111111111111111111111111111\trefs/tags/v2.1.1",
    );

    assert.deepEqual(resolved.selector, { type: "tag", value: "v2.1.1" });
    assert.equal(resolved.fetchRef, "refs/tags/v2.1.1");
    assert.equal(resolved.updatePolicy, "pinned");
  });

  it("sorts stable, prerelease, and textual tags and lists branches lazily", async () => {
    assert.deepEqual(
      sortRemoteTags([
        { name: "nightly", sha: SHA },
        { name: "v2.0.0-beta.1", sha: SHA },
        { name: "v1.0.0", sha: SHA },
      ]).map(({ name }) => name),
      ["v1.0.0", "v2.0.0-beta.1", "nightly"],
    );

    const refs = await listPackageRepositoryRefs(
      "owner/repo",
      async () =>
        ["ref: refs/heads/main\tHEAD", `${SHA}\tHEAD`, `${SHA}\trefs/heads/main`].join("\n"),
      { includeBranches: true },
    );

    assert.equal(refs.defaultBranch, "main");
    assert.deepEqual(refs.branches, [{ name: "main", sha: SHA }]);
  });
});

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
