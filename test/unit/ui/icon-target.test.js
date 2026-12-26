const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  normalizeTarget,
  cacheKeyFor,
  defaultDataName,
} = require("../../../src/ui/icons/icon-target");

describe("icon targets", () => {
  describe("normalizeTarget", () => {
    for (const input of ["foo.js", null, undefined]) {
      it(`rejects ${JSON.stringify(input)} as an icon target`, () => {
        assert.throws(() => normalizeTarget(input));
      });
    }

    for (const [input, type] of [
      [{ path: "/a/b.js" }, "path"],
      [{ name: "gear" }, "name"],
      [{ kind: "class" }, "kind"],
      [{}, "none"],
    ]) {
      it(`infers the ${type} type`, () => {
        assert.equal(normalizeTarget(input).type, type);
      });
    }

    it("keeps only the key matching the type", () => {
      const target = normalizeTarget({ name: "gear", path: "/a/b.js" });
      assert.equal(target.type, "name");
      assert.equal(target.name, "gear");
      assert.equal(target.path, null);
    });

    describe("for a pane item", () => {
      it("prefers getIconName over the item's path", () => {
        const item = { getIconName: () => "markdown", getPath: () => "/a/b.md" };
        const target = normalizeTarget({ item });
        assert.equal(target.type, "name");
        assert.equal(target.name, "markdown");
      });

      it("falls back to the path when getIconName returns nothing", () => {
        const item = { getIconName: () => null, getPath: () => "/a/b.md" };
        assert.equal(normalizeTarget({ item }).path, "/a/b.md");
      });

      it("falls back to a URI only when it is not a scheme", () => {
        assert.equal(normalizeTarget({ item: { getURI: () => "/a/b.md" } }).path, "/a/b.md");
        assert.equal(normalizeTarget({ item: { getURI: () => "lumine://config" } }).type, "none");
      });

      it("lets an explicit path or name on the target win", () => {
        const item = { getIconName: () => "markdown" };
        assert.equal(normalizeTarget({ item, name: "search" }).name, "search");
      });
    });

    describe("hints", () => {
      it("keeps absent hints undefined rather than false", () => {
        const target = normalizeTarget({ path: "/a", hints: { directory: true } });
        assert.equal(target.hints.directory, true);
        assert.equal(target.hints.symlink, undefined);
      });

      it("coerces supplied hints to booleans", () => {
        const target = normalizeTarget({ path: "/a", hints: { directory: 1, symlink: 0 } });
        assert.equal(target.hints.directory, true);
        assert.equal(target.hints.symlink, false);
      });
    });
  });

  describe("cacheKeyFor", () => {
    it("separates the three vocabularies", () => {
      const keys = ["path", "name", "kind"].map((key) =>
        cacheKeyFor(normalizeTarget({ [key]: "x" })),
      );
      assert.equal(new Set(keys).size, 3);
    });

    // A tree view knows a path is a directory; a fuzzy finder does not. They
    // must not share a cache entry, or whichever asked first wins forever.
    it("distinguishes a known hint from an unknown one", () => {
      const known = cacheKeyFor(normalizeTarget({ path: "/a", hints: { directory: false } }));
      const unknown = cacheKeyFor(normalizeTarget({ path: "/a" }));
      const other = cacheKeyFor(normalizeTarget({ path: "/a", hints: { directory: true } }));
      assert.notEqual(known, unknown);
      assert.notEqual(known, other);
    });

    it("includes the context only when asked to", () => {
      const withContext = normalizeTarget({ path: "/a", context: "tabs" });
      const without = normalizeTarget({ path: "/a" });
      assert.notEqual(cacheKeyFor(withContext), cacheKeyFor(without));
      assert.equal(
        cacheKeyFor(withContext, { context: false }),
        cacheKeyFor(without, { context: false }),
      );
    });

    it("has no key for an empty target", () => {
      assert.equal(cacheKeyFor(normalizeTarget({})), null);
    });
  });

  describe("defaultDataName", () => {
    it("is the basename of a path target", () => {
      assert.equal(defaultDataName(normalizeTarget({ path: path.join("a", "b", "c.js") })), "c.js");
    });

    it("is nothing for a name or kind target", () => {
      assert.equal(defaultDataName(normalizeTarget({ name: "gear" })), null);
      assert.equal(defaultDataName(normalizeTarget({ kind: "class" })), null);
    });
  });
});
