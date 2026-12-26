const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const createPathProvider = require("../../../src/ui/icons/icon-path-provider");
const { normalizeTarget } = require("../../../src/ui/icons/icon-target");

describe("the built-in path icon provider", () => {
  let provider;
  let tempDir;

  beforeEach(() => {
    provider = createPathProvider();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "icon-path-"));
  });

  afterEach(() => {
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const classesFor = (target) => provider.iconFor(normalizeTarget(target))?.classes;

  const write = (name) => {
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, "");
    return filePath;
  };

  it("only answers for path targets", () => {
    assert.deepEqual(provider.handles, ["path"]);
    assert.equal(provider.iconFor(normalizeTarget({ path: "" })), null);
  });

  describe("for paths that exist", () => {
    it("identifies directories", () => {
      const dirPath = path.join(tempDir, "sub");
      fs.mkdirSync(dirPath);
      assert.deepEqual(classesFor({ path: dirPath, hints: { directory: true } }), [
        "icon-file-directory",
      ]);
    });

    it("classifies files by extension", () => {
      assert.deepEqual(classesFor({ path: write("a.png") }), ["icon-file-media"]);
      assert.deepEqual(classesFor({ path: write("a.pdf") }), ["icon-file-pdf"]);
      assert.deepEqual(classesFor({ path: write("a.zip") }), ["icon-file-zip"]);
      assert.deepEqual(classesFor({ path: write("a.exe") }), ["icon-file-binary"]);
      assert.deepEqual(classesFor({ path: write("a.js") }), ["icon-file-text"]);
    });

    it("recognises readmes with and without an extension", () => {
      assert.deepEqual(classesFor({ path: write("README.md") }), ["icon-book"]);
      assert.deepEqual(classesFor({ path: write("readme") }), ["icon-book"]);
      assert.deepEqual(classesFor({ path: write("readme.js") }), ["icon-file-text"]);
    });
  });

  // Archive entries, remote items, and results for a file that has since been
  // deleted are all classified by name — only the directory and symlink checks
  // need the path to be on disk.
  describe("for paths that are not on disk", () => {
    it("still classifies by extension", () => {
      assert.deepEqual(classesFor({ path: "/nope/a.png" }), ["icon-file-media"]);
      assert.deepEqual(classesFor({ path: "/nope/a.pdf" }), ["icon-file-pdf"]);
      assert.deepEqual(classesFor({ path: "/nope/a.zip" }), ["icon-file-zip"]);
      assert.deepEqual(classesFor({ path: "/nope/sunn.o" }), ["icon-file-binary"]);
      assert.deepEqual(classesFor({ path: "/nope/README.md" }), ["icon-book"]);
    });

    it("falls back to the generic icon for unknown extensions", () => {
      assert.deepEqual(classesFor({ path: "/nope/a.qqq" }), ["icon-file-text"]);
    });
  });

  describe("when the caller supplies hints", () => {
    it("takes the caller's word for a directory without touching the disk", (t) => {
      const spy = t.mock.method(fs, "lstatSync");
      assert.deepEqual(classesFor({ path: "/nope/thing", hints: { directory: true } }), [
        "icon-file-directory",
      ]);
      assert.equal(spy.mock.callCount(), 0);
    });

    it("skips the disk for a file too", (t) => {
      const spy = t.mock.method(fs, "lstatSync");
      assert.deepEqual(classesFor({ path: write("a.png"), hints: { directory: false } }), [
        "icon-file-media",
      ]);
      assert.equal(spy.mock.callCount(), 0);
    });

    // A virtual path — an entry inside an archive — cannot be stat'd, and
    // trying costs a syscall per row for an answer that never arrives.
    it("skips the disk for virtual paths", (t) => {
      const spy = t.mock.method(fs, "lstatSync");
      assert.deepEqual(classesFor({ path: "/a.zip/inner/x.png", hints: { virtual: true } }), [
        "icon-file-media",
      ]);
      assert.equal(spy.mock.callCount(), 0);
    });

    // The order here is the one tree-view used before the registry owned it.
    it("ranks symlink over repository root over submodule", () => {
      const directory = { directory: true };
      assert.deepEqual(
        classesFor({ path: "/a", hints: { ...directory, symlink: true, repositoryRoot: true } }),
        ["icon-file-symlink-directory"],
      );
      assert.deepEqual(
        classesFor({ path: "/a", hints: { ...directory, repositoryRoot: true, submodule: true } }),
        ["icon-repo"],
      );
      assert.deepEqual(classesFor({ path: "/a", hints: { ...directory, submodule: true } }), [
        "icon-file-submodule",
      ]);
    });

    it("marks symlinked files", () => {
      assert.deepEqual(
        classesFor({ path: "/a/b.js", hints: { directory: false, symlink: true } }),
        ["icon-file-symlink-file"],
      );
    });
  });
});
