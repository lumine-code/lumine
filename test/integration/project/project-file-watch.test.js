const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("@lumine-code/fs-plus");

const GitRepository = require("../../../src/git/git-repository");

describe("Project file watch", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  describe(".onDidChangeFiles()", () => {
    const CHANGE_NOTIFICATION_DEADLINE = 30000;

    async function watchDirectory(t, root) {
      await lumine.fileWatchClient.disposeAll();
      lumine.project.setPaths([root]);
      await lumine.project.getWatcherPromise(root);
      // A successful subscription can still precede native delivery. Probe the actual root spelling, including symlinks.
      const events = [];
      const probe = path.join(root, "probe.txt");
      const ready = Promise.withResolvers();
      const subscription = lumine.project.onDidChangeFiles((incoming) => {
        events.push(...incoming);
        if (incoming.some((event) => event.path === probe)) ready.resolve();
      });
      t.after(() => subscription.dispose());
      let count = 0;
      const write = () => fs.writeFileSync(probe, "probe " + ++count);
      const timer = setInterval(() => {
        try {
          write();
        } catch (error) {
          ready.reject(error);
        }
      }, 500);
      const deadline = setTimeout(
        () => ready.reject(new Error("No file events for " + probe)),
        10000,
      );
      try {
        write();
        await ready.promise;
      } finally {
        clearInterval(timer);
        clearTimeout(deadline);
      }
      events.length = 0;
      return events;
    }

    function waitForEvents(t, events, paths) {
      return t.waitFor(
        () => {
          const seen = new Set(events.map((event) => event.path));
          assert.deepEqual(
            paths.filter((file) => !seen.has(file)),
            [],
            "Missing project file events",
          );
        },
        { timeout: 10000 },
      );
    }

    it(
      "reports filesystem changes within project paths",
      { timeout: CHANGE_NOTIFICATION_DEADLINE },
      async (t) => {
        const dirOne = globalThis.createTempDirectory("lumine-spec-project-one");
        const fileOne = path.join(dirOne, "file-one.txt");
        const fileTwo = path.join(dirOne, "file-two.txt");
        const dirTwo = globalThis.createTempDirectory("lumine-spec-project-two");
        const fileThree = path.join(dirTwo, "file-three.txt");

        const events = await watchDirectory(t, dirOne);

        assert.deepEqual(lumine.project.watchersByPath.get(dirTwo), undefined);
        fs.writeFileSync(fileThree, "three\n");
        fs.writeFileSync(fileTwo, "two\n");
        fs.writeFileSync(fileOne, "one\n");
        await waitForEvents(t, events, [fileOne, fileTwo]);
        assert.ok(!events.some((event) => event.path === fileThree));
      },
    );

    it(
      "removes and rediscovers a real repository moved by the recursive watcher",
      { timeout: CHANGE_NOTIFICATION_DEADLINE },
      async (t) => {
        const rootPath = globalThis.createTempDirectory("lumine-real-repository-move");
        const originalPath = path.join(rootPath, "packages", "original");
        const movedPath = path.join(rootPath, "packages", "renamed");
        fs.copySync(path.join(specRoot, "fixtures", "git", "working-dir"), originalPath);
        fs.renameSync(path.join(originalPath, "git.git"), path.join(originalPath, ".git"));
        const previousWatchDiscovery = lumine.config.get("git.watchDiscovery");
        const previousWatchDepth = lumine.config.get("git.watchDepth");

        const events = await watchDirectory(t, rootPath);

        const original = await lumine.repositories.resolveForPath(originalPath, {
          refresh: true,
        });
        const added = [];
        const removed = [];
        const addedSubscription = lumine.repositories.onDidAddRepository((repository) =>
          added.push(repository),
        );
        const removedSubscription = lumine.repositories.onDidRemoveRepository((repository) =>
          removed.push(repository),
        );
        lumine.config.set("git.watchDiscovery", false);
        lumine.config.set("git.watchDepth", 1);
        try {
          fs.renameSync(originalPath, movedPath);
          const moved = await t.waitFor(
            () => {
              const repository = lumine.repositories.getForPath(movedPath);
              assert.ok(
                original.isDestroyed() && repository && repository !== original,
                "Waiting for moved repository discovery: " + JSON.stringify(events),
              );
              return repository;
            },
            { timeout: 20000 },
          );

          assert.equal(
            events.some((event) => event.action === "deleted" && event.path === originalPath),
            true,
          );
          assert.equal(
            events.some((event) => event.action === "created" && event.path === movedPath),
            true,
          );
          assert.equal(removed.filter((repository) => repository === original).length, 1);
          assert.equal(added.filter((repository) => repository === moved).length, 1);
          assert.ok(moved instanceof GitRepository);
          assert.equal(
            fs.realpathSync.native(moved.getWorkingDirectory()),
            fs.realpathSync.native(movedPath),
          );
        } finally {
          addedSubscription.dispose();
          removedSubscription.dispose();
          lumine.project.setPaths([]);
          if (previousWatchDiscovery === undefined) lumine.config.unset("git.watchDiscovery");
          else lumine.config.set("git.watchDiscovery", previousWatchDiscovery);
          if (previousWatchDepth === undefined) lumine.config.unset("git.watchDepth");
          else lumine.config.set("git.watchDepth", previousWatchDepth);
        }
      },
    );

    // POSIX only: creating a symlink on Windows needs elevation or Developer
    // Mode, so the fixture cannot be built there reliably.
    if (process.platform !== "win32") {
      it(
        "reports paths spelled the way the root was registered, not resolved",
        { timeout: CHANGE_NOTIFICATION_DEADLINE },
        async (t) => {
          const realDir = fs.realpathSync(
            globalThis.createTempDirectory("lumine-spec-project-real"),
          );
          const linkDir = path.join(
            globalThis.createTempDirectory("lumine-spec-project-link"),
            "link",
          );
          fs.symlinkSync(realDir, linkDir);

          const events = await watchDirectory(t, linkDir);

          const linkedFile = path.join(linkDir, "under-link.txt");
          fs.writeFileSync(linkedFile, "hello\n");
          await waitForEvents(t, events, [linkedFile]);
          // The whole point: a consumer can compare an event path against a path
          // it stored. Reporting the resolved spelling here is what silently
          // broke icon invalidation and every package-side path cache.
          assert.equal(
            events.every((event) => !event.path.startsWith(realDir)),
            true,
          );
        },
      );
    }
  });
});
