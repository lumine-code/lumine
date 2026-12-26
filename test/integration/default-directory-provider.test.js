const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DefaultDirectoryProvider = require("../../src/default-directory-provider");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();

describe("DefaultDirectoryProvider", function () {
  let tmp = null;

  beforeEach(() => (tmp = temp.mkdirSync("lumine-spec-default-dir-provider")));

  afterEach(function () {
    try {
      temp.cleanupSync();
    } catch {
      /* ignore cleanup failure */
    }
  });

  describe(".directoryForURISync(uri)", function () {
    it("returns a Directory with a path that matches the uri", function () {
      const provider = new DefaultDirectoryProvider();

      const directory = provider.directoryForURISync(tmp);
      assert.deepEqual(directory.getPath(), tmp);
    });

    it("normalizes its input before creating a Directory for it", function () {
      const provider = new DefaultDirectoryProvider();
      const nonNormalizedPath = tmp + path.sep + ".." + path.sep + path.basename(tmp);
      assert.equal(tmp.includes(".."), false);
      assert.equal(nonNormalizedPath.includes(".."), true);

      const directory = provider.directoryForURISync(nonNormalizedPath);
      assert.deepEqual(directory.getPath(), tmp);
    });

    if (process.platform === "win32") {
      it("normalizes disk drive letter in path on win32", function () {
        const provider = new DefaultDirectoryProvider();
        const nonNormalizedPath = tmp[0].toLowerCase() + tmp.slice(1);
        assert.doesNotMatch(tmp, /^[a-z]:/);
        assert.match(nonNormalizedPath, /^[a-z]:/);

        const directory = provider.directoryForURISync(nonNormalizedPath);
        assert.deepEqual(directory.getPath(), tmp);
      });
    }

    it("creates a Directory for its parent dir when passed a file", function () {
      const provider = new DefaultDirectoryProvider();
      const file = path.join(tmp, "example.txt");
      fs.writeFileSync(file, "data");

      const directory = provider.directoryForURISync(file);
      assert.deepEqual(directory.getPath(), tmp);
    });

    it("creates a Directory with a path as a uri when passed a uri", function () {
      const provider = new DefaultDirectoryProvider();
      const uri = "remote://server:6792/path/to/a/dir";
      const directory = provider.directoryForURISync(uri);
      assert.deepEqual(directory.getPath(), uri);
    });
  });

  describe(".directoryForURI(uri)", () =>
    it("returns a Promise that resolves to a Directory with a path that matches the uri", async function () {
      const provider = new DefaultDirectoryProvider();

      let directory = await provider.directoryForURI(tmp);
      assert.deepEqual(directory.getPath(), tmp);
    }));
});
