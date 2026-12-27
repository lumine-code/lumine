const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const ProjectDirectory = require("../../../src/project/directories/project-directory");

describe("ProjectDirectory", () => {
  it("keeps the filesystem root as an absolute directory", () => {
    const root = path.parse(process.cwd()).root;
    const directory = new ProjectDirectory(root);
    assert.equal(directory.getPath(), root);
    assert.equal(path.isAbsolute(directory.getPath()), true);
    assert.equal(directory.getParent().getPath(), root);
  });

  it("contains and relativizes paths below a filesystem root", () => {
    const root = path.parse(process.cwd()).root;
    const directory = new ProjectDirectory(root);
    const child = path.join(root, "project", "file.txt");
    assert.equal(directory.contains(child), true);
    assert.equal(directory.relativize(child), path.join("project", "file.txt"));
    assert.equal(directory.relativize(root), "");
  });

  if (process.platform === "win32") {
    it("preserves a UNC share root", () => {
      const root = "\\\\server\\share\\";
      const directory = new ProjectDirectory(root);
      assert.equal(directory.getPath(), root);
      assert.equal(directory.contains(`${root}file.txt`), true);
      assert.equal(directory.relativize(`${root}file.txt`), "file.txt");
    });
  }
});
