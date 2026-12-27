const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");

const {
  compile,
  merge,
  toRipgrepGlobArgs,
  toRipgrepGlobs,
} = require("../../../src/project/directories/ignored-names");

describe("ignored names", () => {
  it("exposes cloneable background rules with the same matching semantics", () => {
    const matcher = compile([
      "cache",
      "*.log",
      "/dist",
      "src/**/temp",
      "[ab].js",
      "name{one,two}",
      "!literal",
    ]);
    const rules = structuredClone(matcher.rules);
    for (const input of [
      "cache/a",
      "nested/cache/a",
      "x.log",
      "UPPER.LOG",
      "dist/a",
      "nested/dist/a",
      "src/a/temp/file",
      "a.js",
      "c.js",
      "nameone",
      "namethree",
      "!literal",
      ".scratch/kept",
    ]) {
      let prefix = "";
      const matched = input.split("/").some((part) => {
        prefix = prefix ? `${prefix}/${part}` : part;
        return rules.some(({ anchored, regex }) => regex.test(anchored ? prefix : part));
      });
      assert.equal(matched, matcher.matches(input));
    }
    assert.equal(matcher.caseInsensitive, fs.isCaseInsensitive());
  });
  it("normalizes and deduplicates portable patterns", () => {
    assert.deepEqual(merge(["node_modules", "build\\output/"], ["node_modules", "./dist"]), [
      "node_modules",
      "build/output",
      "/dist",
    ]);
  });

  it("matches slashless patterns against every path component", () => {
    const matcher = compile(["node_modules", "*.pyc"]);

    assert.equal(matcher.matches("node_modules/dep.js"), true);
    assert.equal(matcher.matches("packages/node_modules/dep.js"), true);
    assert.equal(matcher.matches("src/cache/value.pyc"), true);
    assert.equal(matcher.matches("src/not_node_modules/value.py"), false);
  });

  it("anchors patterns containing a slash and carries directory matches to descendants", () => {
    const matcher = compile(["build/output", "/dist"]);

    assert.equal(matcher.matches("build/output/bundle.js"), true);
    assert.equal(matcher.matches("a/build/output/bundle.js"), false);
    assert.equal(matcher.matches("dist/app.js"), true);
    assert.equal(matcher.matches("packages/dist/app.js"), false);
  });

  it("accepts either path separator and treats a leading bang literally", () => {
    const matcher = compile(["deep\\cache", "!literal"]);

    assert.equal(matcher.matches("deep\\cache\\value.txt"), true);
    assert.equal(matcher.matches("src/!literal/file.txt"), true);
    assert.equal(matcher.matches("src/literal/file.txt"), false);
  });

  it("keeps to the glob syntax shared with ripgrep", () => {
    const matcher = compile(["@(src|spec)"]);

    assert.equal(matcher.matches("src/file.js"), false);
    assert.equal(matcher.matches("spec/file.js"), false);
  });

  it("uses the filesystem's case sensitivity", () => {
    const matcher = compile(["Cache"]);

    assert.equal(matcher.matches("src/cache/value.txt"), fs.isCaseInsensitive());
  });

  it("returns an immutable snapshot", () => {
    const matcher = compile(["one", "two"]);

    assert.equal(Object.isFrozen(matcher), true);
    assert.equal(Object.isFrozen(matcher.patterns), true);
    assert.deepEqual(matcher.patterns, ["one", "two"]);
  });

  it("generates filesystem-sensitive ripgrep exclusion arguments", () => {
    assert.deepEqual(toRipgrepGlobArgs(["Cache"], { exclude: true }), [
      fs.isCaseInsensitive() ? "--iglob" : "--glob",
      "!Cache",
    ]);
  });

  it("drops an invalid glob and warns only once", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const invalid = "unique-unclosed-[";

    assert.deepEqual(compile([invalid]).patterns, []);
    assert.deepEqual(toRipgrepGlobs([invalid]), []);
    assert.equal(warn.mock.callCount(), 1);
  });
});
