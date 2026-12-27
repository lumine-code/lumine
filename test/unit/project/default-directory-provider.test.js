const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const DefaultDirectoryProvider = require("../../../src/project/directories/default-directory-provider");

describe("DefaultDirectoryProvider", () => {
  let root, provider;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-directory-"));
    provider = new DefaultDirectoryProvider();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("resolves an existing directory synchronously", () => {
    assert.equal(provider.directoryForURISync(root).getPath(), root);
  });
  it("resolves an existing directory asynchronously", async () => {
    assert.equal((await provider.directoryForURI(root)).getPath(), root);
  });
  it("normalizes relative path segments before resolving a directory", () => {
    const input = [root, "..", path.basename(root)].join(path.sep);
    assert.equal(root.includes(".."), false);
    assert.equal(input.includes(".."), true);
    assert.equal(provider.directoryForURISync(input).getPath(), root);
  });
  if (process.platform === "win32") {
    it("normalizes a lowercase Windows drive letter", () => {
      const input = root[0].toLowerCase() + root.slice(1);
      assert.doesNotMatch(root, /^[a-z]:/);
      assert.match(input, /^[a-z]:/);
      assert.equal(provider.directoryForURISync(input).getPath(), root);
    });
  }
  it("resolves a file to its parent directory", () => {
    const file = path.join(root, "example.txt");
    fs.writeFileSync(file, "data");
    assert.equal(provider.directoryForURISync(file).getPath(), root);
  });
  it("preserves remote URIs", () => {
    const uri = "remote://server:6792/path/to/a/dir";
    assert.equal(provider.directoryForURISync(uri).getPath(), uri);
  });
});
