const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { GitError, LargeRepoError } = require("../../../src/git/git-error");
const { filterPatch, MAX_PATCH_CHARS } = require("../../../src/git/diff/patch-filter");
const lumineModule = require("../../../exports/lumine");

describe("shared git core", () => {
  describe("git-error", () => {
    it("exposes GitError and LargeRepoError as Error subclasses carrying the message", () => {
      const error = new GitError("boom");
      assert.equal(error instanceof Error, true);
      assert.equal(error.message, "boom");
      assert.equal(new LargeRepoError("too big") instanceof Error, true);
    });

    it("re-exports the same classes from the lumine module for packages to share", () => {
      assert.equal(lumineModule.GitError, GitError);
      assert.equal(lumineModule.LargeRepoError, LargeRepoError);
      assert.equal(lumineModule.filterPatch, filterPatch);
      assert.equal(lumineModule.FileState, undefined);
    });
  });

  describe("filterPatch", () => {
    it("returns a small diff unchanged with nothing removed", () => {
      const diff = "diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-a\n+b\n";
      const { filtered, removed } = filterPatch(diff);
      assert.equal(filtered, diff);
      assert.equal(removed.size, 0);
    });

    it("drops whole file-patches that overflow the budget and reports their paths", () => {
      const big = "x".repeat(MAX_PATCH_CHARS);
      const diff =
        "diff --git a/small.txt b/small.txt\n@@ -1 +1 @@\n-a\n+b\n" +
        `diff --git a/big.txt b/big.txt\n@@ -1 +1 @@\n-${big}\n+${big}\n`;
      const { filtered, removed } = filterPatch(diff);
      assert.ok(filtered.includes("small.txt"));
      assert.ok(!filtered.includes("big.txt"));
      assert.equal(removed.has("big.txt"), true);
    });
  });
});
