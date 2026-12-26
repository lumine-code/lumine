const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("@lumine-code/fs-plus");

const { useFixtureDirectory } = require("../../helpers/project");

describe("Project paths", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  beforeEach(useFixtureDirectory);

  describe(".replace", () => {
    let projectSpecification, projectPath1, projectPath2;
    beforeEach(() => {
      lumine.project.replace(null);
      projectPath1 = globalThis.createTempDirectory("project-path1");
      projectPath2 = globalThis.createTempDirectory("project-path2");
      projectSpecification = {
        paths: [projectPath1, projectPath2],
        originPath: "originPath",
        config: {
          baz: "buzz",
        },
      };
    });
    it("sets a project specification", () => {
      assert.equal(lumine.config.get("baz"), undefined);
      lumine.project.replace(projectSpecification);
      assert.deepEqual(lumine.project.getPaths(), [projectPath1, projectPath2]);
      assert.equal(lumine.config.get("baz"), "buzz");
    });

    it("clears a project through replace with no params", () => {
      assert.equal(lumine.config.get("baz"), undefined);
      lumine.project.replace(projectSpecification);
      assert.equal(lumine.config.get("baz"), "buzz");
      assert.deepEqual(lumine.project.getPaths(), [projectPath1, projectPath2]);
      lumine.project.replace();
      assert.equal(lumine.config.get("baz"), undefined);
      assert.deepEqual(lumine.project.getPaths(), []);
    });

    it("responds to change of project specification", () => {
      let wasCalled = false;
      const callback = () => {
        wasCalled = true;
      };
      lumine.project.onDidReplace(callback);
      lumine.project.replace(projectSpecification);
      assert.equal(wasCalled, true);
      wasCalled = false;
      lumine.project.replace();
      assert.equal(wasCalled, true);
    });
  });

  describe(".setPaths(paths, options)", () => {
    it("reports normalized roots without duplicate file inputs", (t) => {
      const filePath = require.resolve("../../../spec/fixtures/dir/a");
      const didChangePaths = t.mock.fn();
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        lumine.project.setPaths([filePath, filePath]);

        assert.deepEqual(globalThis.callArgs(didChangePaths), [[[path.dirname(filePath)]]]);
        assert.deepEqual(didChangePaths.mock.calls.at(-1).arguments[0], lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    it("reports accepted roots before rejecting missing paths", (t) => {
      const root = globalThis.createTempDirectory("exists");
      const missing = path.join(root, "missing", "child");
      const didChangePaths = t.mock.fn();
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        assert.throws(
          () => lumine.project.setPaths([root, missing], { mustExist: true, exact: true }),
          { message: "One or more project directories do not exist" },
        );

        assert.deepEqual(globalThis.callArgs(didChangePaths), [[[root]]]);
        assert.deepEqual(didChangePaths.mock.calls.at(-1).arguments[0], lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    describe("when path is a file", () => {
      it("sets its path to the file's parent directory and updates the root directory", () => {
        const filePath = require.resolve("../../../spec/fixtures/dir/a");
        lumine.project.setPaths([filePath]);
        assert.deepEqual(lumine.project.getPaths()[0], path.dirname(filePath));
        assert.deepEqual(lumine.project.getDirectories()[0].path, path.dirname(filePath));
      });
    });

    describe("when path is a directory", () => {
      it("assigns the directories and repositories", async () => {
        const directory1 = globalThis.createTempDirectory("non-git-repo");
        const directory2 = globalThis.createTempDirectory("git-repo1");
        const directory3 = globalThis.createTempDirectory("git-repo2");

        const gitDirPath = fs.absolute(path.join(specRoot, "fixtures", "git", "master.git"));
        fs.copySync(gitDirPath, path.join(directory2, ".git"));
        fs.copySync(gitDirPath, path.join(directory3, ".git"));

        lumine.project.setPaths([directory1, directory2, directory3]);

        const repo1 = lumine.repositories.getForPath(directory1);
        const [repo2, repo3] = await Promise.all([
          lumine.repositories.resolveForPath(directory2),
          lumine.repositories.resolveForPath(directory3),
        ]);
        assert.equal(repo1, null);
        // The short head is read from the refs snapshot, loaded on demand.
        await repo2.ensureRefsSnapshot();
        await repo3.ensureRefsSnapshot();
        assert.equal(repo2.getShortHead(), "master");
        // `realpathSync.native` canonicalizes 8.3 short path segments (e.g. a
        // shortened temp dir) to their long form, matching how the repository
        // resolves its path. Plain `realpathSync` leaves them short.
        assert.equal(repo2.getPath(), fs.realpathSync.native(path.join(directory2, ".git")));
        assert.equal(repo3.getShortHead(), "master");
        assert.equal(repo3.getPath(), fs.realpathSync.native(path.join(directory3, ".git")));
      });

      it("calls callbacks registered with ::onDidChangePaths", (t) => {
        const onDidChangePathsSpy = t.mock.fn();
        lumine.project.onDidChangePaths(onDidChangePathsSpy);

        const paths = [
          globalThis.createTempDirectory("dir1"),
          globalThis.createTempDirectory("dir2"),
        ];
        lumine.project.setPaths(paths);

        assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
        assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], paths);
      });

      it("optionally throws an error with any paths that did not exist", () => {
        const first = globalThis.createTempDirectory("exists0");
        const second = globalThis.createTempDirectory("exists1");
        // A missing child alone falls back to its parent directory.
        const paths = [
          first,
          path.join(first, "absent", "a"),
          second,
          path.join(second, "absent", "b"),
        ];

        assert.throws(() => lumine.project.setPaths(paths, { mustExist: true }), {
          missingProjectPaths: [paths[1], paths[3]],
        });

        assert.deepEqual(lumine.project.getPaths(), [first, second]);
      });
    });

    describe("when no paths are given", () => {
      it("clears its path", () => {
        lumine.project.setPaths([]);
        assert.deepEqual(lumine.project.getPaths(), []);
        assert.deepEqual(lumine.project.getDirectories(), []);
      });
    });

    it("normalizes the path to remove consecutive slashes, ., and .. segments", () => {
      lumine.project.setPaths([
        `${require.resolve("../../../spec/fixtures/dir/a")}${path.sep}b${path.sep}${path.sep}..`,
      ]);
      assert.deepEqual(
        lumine.project.getPaths()[0],
        path.dirname(require.resolve("../../../spec/fixtures/dir/a")),
      );
      assert.deepEqual(
        lumine.project.getDirectories()[0].path,
        path.dirname(require.resolve("../../../spec/fixtures/dir/a")),
      );
    });
  });

  describe(".addPath(path, options)", () => {
    it("calls callbacks registered with ::onDidChangePaths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();

      const newPath = globalThis.createTempDirectory("dir");
      lumine.project.addPath(newPath);

      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
      assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], [oldPath, newPath]);
    });

    it("doesn't add redundant paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
      const [oldPath] = lumine.project.getPaths();

      // Doesn't re-add an existing root directory
      lumine.project.addPath(oldPath);
      assert.deepEqual(lumine.project.getPaths(), [oldPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);

      // Doesn't add an entry for a file-path within an existing root directory
      lumine.project.addPath(path.join(oldPath, "some-file.txt"));
      assert.deepEqual(lumine.project.getPaths(), [oldPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);

      // Does add an entry for a directory within an existing directory
      const newPath = path.join(oldPath, "a-dir");
      lumine.project.addPath(newPath);
      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath]);
      assert.notEqual(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("doesn't add non-existent directories", () => {
      const previousPaths = lumine.project.getPaths();
      lumine.project.addPath("/this-definitely/does-not-exist");
      assert.deepEqual(lumine.project.getPaths(), previousPaths);
    });

    it("optionally throws on non-existent directories", () => {
      assert.throws(() =>
        lumine.project.addPath("/this-definitely/does-not-exist", {
          mustExist: true,
        }),
      );
    });
  });

  describe(".addPaths(projectPaths, options)", () => {
    it("adds multiple paths and emits a single did-change-paths event", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath1 = globalThis.createTempDirectory("dir1");
      const newPath2 = globalThis.createTempDirectory("dir2");
      lumine.project.addPaths([newPath1, newPath2]);

      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath1, newPath2]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
      assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], [
        oldPath,
        newPath1,
        newPath2,
      ]);
    });

    it("does not fire an event if all paths are already project paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      lumine.project.addPaths([oldPath]);

      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("fires an event if only some paths are already project paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath = globalThis.createTempDirectory("dir");
      lumine.project.addPaths([oldPath, newPath]);

      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
    });
  });

  describe(".removePath(path)", () => {
    let onDidChangePathsSpy = null;

    beforeEach((t) => {
      onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
    });

    it("removes the directory and repository for the path", () => {
      const result = lumine.project.removePath(lumine.project.getPaths()[0]);
      assert.deepEqual(lumine.project.getDirectories(), []);
      assert.deepEqual(lumine.repositories.getRepositories(), []);
      assert.deepEqual(lumine.project.getPaths(), []);
      assert.equal(result, true);
      assert.notEqual(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("does nothing if the path is not one of the project's root paths", () => {
      const originalPaths = lumine.project.getPaths();
      const result = lumine.project.removePath(originalPaths[0] + "xyz");
      assert.equal(result, false);
      assert.deepEqual(lumine.project.getPaths(), originalPaths);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("doesn't destroy the repository if it is shared by another root directory", async () => {
      lumine.project.setPaths([specRoot, path.join(specRoot, "..", "src")]);
      const repository = await lumine.repositories.resolveForPath(specRoot);
      lumine.project.removePath(specRoot);
      assert.deepEqual(lumine.project.getPaths(), [path.join(specRoot, "..", "src")]);
      assert.equal(repository.isDestroyed(), false);
      assert.equal(repository.isSubmodule("src"), false);
    });

    it("removes a path that is represented as a URI", () => {
      lumine.packages.serviceHub.provide("project.directory-provider", "1.0.0", {
        directoryForURISync(uri) {
          return {
            getPath() {
              return uri;
            },
            getSubdirectory() {
              return {};
            },
            isRoot() {
              return true;
            },
            existsSync() {
              return true;
            },
            off() {},
          };
        },
      });

      const ftpURI = "ftp://example.com/some/folder";

      lumine.project.setPaths([ftpURI]);
      assert.deepEqual(lumine.project.getPaths(), [ftpURI]);

      lumine.project.removePath(ftpURI);
      assert.deepEqual(lumine.project.getPaths(), []);
    });
  });

  describe(".reset()", () => {
    it("revives a destroyed project and re-attaches its repository registry", async () => {
      lumine.project.destroy();
      assert.equal(lumine.project.isDestroyed(), true);
      assert.doesNotThrow(() => lumine.project.reset(lumine.packages));
      assert.equal(lumine.project.isAlive(), true);

      lumine.project.setPaths([specRoot]);
      assert.ok(await lumine.repositories.resolveForPath(specRoot));
    });
  });

  describe(".relativize(path)", () => {
    it("returns the path, relative to whichever root directory it is inside of", () => {
      lumine.project.addPath(globalThis.createTempDirectory("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.relativize(childPath), path.join("some", "child", "directory"));

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.relativize(childPath), path.join("some", "child", "directory"));
    });

    it("returns the given path if it is not in any of the root directories", () => {
      const randomPath = path.join("some", "random", "path");
      assert.equal(lumine.project.relativize(randomPath), randomPath);
    });
  });

  describe(".relativizePath(path)", () => {
    it("returns the root path that contains the given path, and the path relativized to that root path", () => {
      lumine.project.addPath(globalThis.createTempDirectory("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      assert.deepEqual(lumine.project.relativizePath(childPath), [
        rootPath,
        path.join("some", "child", "directory"),
      ]);

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      assert.deepEqual(lumine.project.relativizePath(childPath), [
        rootPath,
        path.join("some", "child", "directory"),
      ]);
    });

    describe("when the given path isn't inside of any of the project's path", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const randomPath = path.join("some", "random", "path");
        assert.deepEqual(lumine.project.relativizePath(randomPath), [null, randomPath]);
      });
    });

    describe("when the given path is a URL", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const url = "http://the-path";
        assert.deepEqual(lumine.project.relativizePath(url), [null, url]);
      });
    });

    describe("when the given path is inside more than one root folder", () => {
      it("uses the root folder that is closest to the given path", () => {
        lumine.project.addPath(path.join(lumine.project.getPaths()[0], "a-dir"));

        const inputPath = path.join(lumine.project.getPaths()[1], "somewhere/something.txt");

        assert.equal(lumine.project.getDirectories()[0].contains(inputPath), true);
        assert.equal(lumine.project.getDirectories()[1].contains(inputPath), true);
        assert.deepEqual(lumine.project.relativizePath(inputPath), [
          lumine.project.getPaths()[1],
          path.join("somewhere", "something.txt"),
        ]);
      });
    });
  });

  describe(".contains(path)", () => {
    it("returns whether or not the given path is in one of the root directories", () => {
      const rootPath = lumine.project.getPaths()[0];
      const childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.contains(childPath), true);

      const randomPath = path.join("some", "random", "path");
      assert.equal(lumine.project.contains(randomPath), false);
    });
  });

  if (process.platform === "win32") {
    describe(".resolvePath(uri)", () => {
      it("normalizes disk drive letter in passed path on win32", () => {
        assert.deepEqual(lumine.project.resolvePath("d:\\file.txt"), "D:\\file.txt");
      });
    });
  }
});
