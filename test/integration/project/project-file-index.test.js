const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { useProjectFactory } = require("../../helpers/project");

describe("Project file index", () => {
  const buildProject = useProjectFactory();
  const specRoot = path.resolve(__dirname, "../../../spec");

  describe("the file index", () => {
    let project;

    beforeEach((t) => {
      project = buildProject({ config: lumine.config });
      t.mock.method(project, "crawl", () => {
        const promise = Promise.resolve();
        promise.cancel = () => {};
        return promise;
      });
    });

    // The guarantee the whole design rests on, and the one most likely to
    // regress silently when someone adds an innocuous-looking call to a
    // package's `activate()`.
    it("is not built, and crawls nothing, until something asks", () => {
      project.setPaths([specRoot]);
      assert.equal(project.fileIndex, null);
      assert.equal(project.crawl.mock.callCount(), 0);
    });

    it("is built by the first request and reused by later ones", () => {
      project.setPaths([specRoot]);

      assert.deepEqual(project.getFilePaths(), []);
      assert.notEqual(project.fileIndex, null);
      assert.equal(project.crawl.mock.callCount(), 1);

      const built = project.fileIndex;
      project.getFilePathCount();
      project.hasFilePath(__filename);
      project.observeFilePaths(() => {}).dispose();
      assert.equal(project.fileIndex, built);
      assert.equal(project.crawl.mock.callCount(), 1);
    });

    it("reports that it is indexing until the first crawl settles", async () => {
      project.setPaths([specRoot]);
      assert.equal(project.isIndexing(), true);
      await project.refreshFilePaths();
      assert.equal(project.isIndexing(), false);
    });

    it("drops the index on reset, and rebuilds it against the new emitter", () => {
      project.setPaths([specRoot]);
      project.getFilePaths();
      assert.notEqual(project.fileIndex, null);

      project.reset(lumine.packages);
      assert.equal(project.fileIndex, null);

      // `reset` replaces the emitter, so a rebuilt index has to subscribe to the
      // new one — proved by a root change reaching it.
      project.getFilePaths();
      const rebuilt = project.fileIndex;
      project.setPaths([specRoot]);
      assert.deepEqual(rebuilt.getRootPaths(), [specRoot]);
    });

    it("drops the index when the project is destroyed", () => {
      project.setPaths([specRoot]);
      project.getFilePaths();
      project.destroy();
      assert.equal(project.fileIndex, null);
    });
  });

  describe("ignored-name discovery policy", () => {
    let project;
    let originalIgnoredNames;
    let originalExcludeVcsIgnoredPaths;

    beforeEach(() => {
      originalIgnoredNames = lumine.config.get("core.ignoredNames");
      originalExcludeVcsIgnoredPaths = lumine.config.get("core.excludeVcsIgnoredPaths");
      lumine.config.set("core.ignoredNames", ["core-only", "shared"]);
      lumine.config.set("core.excludeVcsIgnoredPaths", true);
      project = buildProject({ config: lumine.config });
    });

    afterEach(() => {
      lumine.config.set("core.ignoredNames", originalIgnoredNames);
      lumine.config.set("core.excludeVcsIgnoredPaths", originalExcludeVcsIgnoredPaths);
    });

    it("compiles core and additional names into a snapshot", () => {
      const matcher = project.compileIgnoredNames(["package-only", "shared"]);
      lumine.config.set("core.ignoredNames", ["changed-later"]);

      assert.deepEqual(matcher.patterns, ["core-only", "shared", "package-only"]);
      assert.equal(matcher.matches("src/core-only/file.js"), true);
      assert.equal(matcher.matches("src/package-only/file.js"), true);
      assert.equal(matcher.matches("changed-later/file.js"), false);
    });

    it("can compile package names without the core list", () => {
      const matcher = project.compileIgnoredNames(["package-only"], {
        useCoreIgnoredNames: false,
      });

      assert.deepEqual(matcher.patterns, ["package-only"]);
      assert.equal(matcher.matches("core-only/file.js"), false);
      assert.equal(matcher.matches("package-only/file.js"), true);
    });

    it("passes merged names and resolved VCS policy to the crawler", () => {
      let receivedOptions;
      const completed = Promise.resolve();
      completed.cancel = () => {};
      project.fileCrawler = {
        crawl(_directoryPaths, options) {
          receivedOptions = options;
          return completed;
        },
      };

      assert.equal(
        project.crawl({
          ignoredNames: ["package-only"],
          excludeVcsIgnoredPaths: false,
        }),
        completed,
      );
      assert.deepEqual(receivedOptions.ignoredNames, ["core-only", "shared", "package-only"]);
      assert.equal(receivedOptions.excludeVcsIgnoredPaths, false);

      project.crawl({
        ignoredNames: ["package-only"],
        useCoreIgnoredNames: false,
      });
      assert.deepEqual(receivedOptions.ignoredNames, ["package-only"]);
      assert.equal(receivedOptions.excludeVcsIgnoredPaths, true);
    });
  });
});
