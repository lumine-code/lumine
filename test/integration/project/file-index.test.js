const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const useTestClock = require("../../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { Emitter } = require("@lumine-code/event-kit");

const fsPlus = require("@lumine-code/fs-plus");
const FileIndex = require("../../../src/project/index/file-index");
const ProjectDirectory = require("../../../src/project/directories/project-directory");

// The index compares paths the way the filesystem does, so a spec that stands in
// for a symlinked root has to fold its stand-in the same way.
const fold = fsPlus.isCaseInsensitive() ? (p) => p.toLowerCase() : (p) => p;

// The index is reached through `Project` in production, but its state machine is
// almost all crawl bookkeeping and event classification — driving that through a
// real project, a real ripgrep and a real watcher would make thirty specs into
// thirty integration tests. This fake supplies the three things the index asks a
// project for, and hands back crawl handles the spec resolves by hand.
class FakeProject {
  constructor(config) {
    this.emitter = new Emitter();
    this.directories = [];
    this.crawls = [];
    this.config = config;
    this.repository = null;
    this.notificationManager = { warnings: [], addWarning: (m, o) => this.warn(m, o) };
  }

  warn(message, options) {
    this.notificationManager.warnings.push({ message, options });
  }

  setRoots(rootPaths) {
    this.directories = rootPaths.map((rootPath) => new ProjectDirectory(rootPath));
    this.emitter.emit("did-change-paths", rootPaths);
  }

  getDirectories() {
    return this.directories;
  }

  onDidChangePaths(callback) {
    return this.emitter.on("did-change-paths", callback);
  }

  onDidChangeFiles(callback) {
    return this.emitter.on("did-change-files", callback);
  }

  emitFileEvents(events) {
    this.emitter.emit("did-change-files", events);
  }

  crawl({ directoryPaths, didFindPaths }) {
    let resolve;
    let cancelled = false;
    const promise = new Promise((r) => (resolve = r));
    // Deliberately allow a late callback after cancellation to verify the
    // index's generation guard independently of ripgrep's cancellation policy.
    promise.cancel = () => {
      cancelled = true;
    };
    this.crawls.push({
      directoryPaths,
      rootPath: directoryPaths[0],
      didFindPaths,
      resolve,
      isCancelled: () => cancelled,
    });
    return promise;
  }

  // The crawl started most recently for a root, which is the one a spec means
  // whenever it drives results in.
  crawlFor(rootPath) {
    for (let i = this.crawls.length - 1; i >= 0; i--) {
      if (this.crawls[i].rootPath === rootPath) return this.crawls[i];
    }
    return null;
  }

  repositoryForPath() {
    return Promise.resolve(this.repository);
  }

  clearRepositoryPathCache() {}
}

class FakeConfig {
  constructor(values = {}) {
    this.values = {
      "core.ignoredNames": [],
      "core.followSymlinks": true,
      "core.excludeVcsIgnoredPaths": true,
      ...values,
    };
    this.emitter = new Emitter();
  }

  get(key) {
    return this.values[key];
  }

  set(key, value) {
    this.values[key] = value;
    this.emitter.emit(key, { newValue: value });
  }

  onDidChange(key, callback) {
    return this.emitter.on(key, callback);
  }
}

describe("FileIndex", () => {
  // A real directory even though the crawl is faked: `admitCreated` stats every
  // path it is about to admit, and stubbing that would mean spying on fs-plus,
  // whose Proxy never gives a spy back.
  let ROOT;
  let index;
  let project;
  let config;

  const under = (...parts) => path.join(ROOT, ...parts);

  // Create a real file so a "created" event for it can be admitted.
  const touch = (...parts) => {
    const filePath = under(...parts);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "");
    return filePath;
  };

  beforeEach(() => {
    ROOT = fs.realpathSync.native(globalThis.createTempDirectory("file-index-unit-"));
    config = new FakeConfig();
    project = new FakeProject(config);
    project.setRoots([ROOT]);
    index = new FileIndex({ config });
  });

  afterEach(() => {
    if (!index.destroyed) index.destroy();
  });

  // Resolve a root's crawl with the given paths, then let the emission window
  // elapse. Mirrors what one full ripgrep run does to the index.
  const completeCrawl = (paths, rootPath = ROOT) => {
    const crawl = project.crawlFor(rootPath);
    if (paths.length > 0) crawl.didFindPaths(paths);
    crawl.resolve();
    // The crawl promise's `.then` runs on a microtask.
    return Promise.resolve().then(() => index.whenIdle());
  };

  const attach = async (paths = []) => {
    index.attachProject(project);
    await completeCrawl(paths);
  };

  const exceedPathLimit = (rootPath = ROOT) => {
    // Keep a real, iterable Set so the cancelled crawl can still settle without
    // allocating half a million paths in each regression case.
    Object.defineProperty(index.entries.get(rootPath).staging, "size", { value: 500000 });
    const crawl = project.crawlFor(rootPath);
    crawl.didFindPaths([path.join(rootPath, "one-too-many.js")]);
    return crawl;
  };

  const waitForPendingAdmissions = async () => {
    await index.whenIdle();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (Array.from(index.entries.values()).every((entry) => entry.pendingAdmissions.size === 0)) {
        return;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("Timed out waiting for created paths to be admitted");
  };

  describe("arming and teardown", () => {
    it("starts one crawl per root when it is attached", () => {
      project.setRoots([ROOT, under("..", "other")]);
      index.attachProject(project);
      assert.equal(project.crawls.length, 2);
    });

    it("skips a root that is not a local directory", () => {
      // A `project.directory-provider` hands back its own directory class, which
      // reports the URI as given rather than putting it through `path.normalize`.
      project.directories = [
        new ProjectDirectory(ROOT),
        { getPath: () => "ssh://example.com/code" },
      ];
      index.attachProject(project);
      assert.equal(project.crawls.length, 1);
      assert.deepEqual(index.getRootPaths(), [ROOT]);
    });

    it("reports everything it holds as `added` to a new observer", async () => {
      await attach([under("a.js"), under("b.js")]);

      const batches = [];
      index.observe((change) => batches.push(change));

      assert.equal(batches.length, 1);
      assert.deepEqual(batches[0].added.sort(), [under("a.js"), under("b.js")]);
      assert.deepEqual(batches[0].removed, []);
      assert.equal(batches[0].indexing, false);
    });

    it("hands each observer its own array rather than the memoized one", async () => {
      await attach([under("a.js")]);
      let added;
      index.observe((change) => (added = change.added));
      assert.notEqual(added, index.getPaths());
      assert.deepEqual(added, index.getPaths());
    });

    it("releases everything on destroy", async () => {
      await attach([under("a.js")]);
      index.destroy();
      assert.deepEqual(index.getPaths(), []);
      assert.equal(index.getPathCount(), 0);
      assert.equal(index.isIndexing(), false);
    });

    it("cancels an in-flight crawl on destroy", () => {
      index.attachProject(project);
      const crawl = project.crawlFor(ROOT);
      index.destroy();
      assert.equal(crawl.isCancelled(), true);
    });

    it("refuses to attach after being destroyed", () => {
      index.destroy();
      assert.throws(() => index.attachProject(project));
    });
  });

  describe("crawling", () => {
    it("streams a first crawl into the index as batches arrive", () => {
      index.attachProject(project);
      const changes = [];
      index.observe((change) => changes.push(change));

      project.crawlFor(ROOT).didFindPaths([under("a.js")]);
      assert.equal(index.isIndexing(), true);
      // Nothing is delivered until the coalescing window elapses.
      assert.equal(changes.length, 1);

      clock.tick(200);
      assert.equal(changes.length, 2);
      assert.deepEqual(changes[1].added, [under("a.js")]);
      assert.equal(changes[1].indexing, true);
    });

    it("coalesces several batches into one emission", () => {
      index.attachProject(project);
      const changes = [];
      index.observe(() => changes.push(1));

      const crawl = project.crawlFor(ROOT);
      crawl.didFindPaths([under("a.js")]);
      crawl.didFindPaths([under("b.js")]);
      crawl.didFindPaths([under("c.js")]);
      clock.tick(200);

      assert.equal(changes.length, 2);
    });

    it("does not extend the coalescing window when more changes arrive", () => {
      index.attachProject(project);
      const changes = [];
      index.observe(() => changes.push(1));

      const crawl = project.crawlFor(ROOT);
      crawl.didFindPaths([under("a.js")]);
      clock.tick(60);
      crawl.didFindPaths([under("b.js")]);
      clock.tick(60);

      // A window that reset on every change would still be pending here, and a
      // continuous stream of events could starve delivery forever.
      assert.equal(changes.length, 2);
    });

    it("emits when indexing finishes even with nothing left to report", async () => {
      index.attachProject(project);
      const crawl = project.crawlFor(ROOT);
      crawl.didFindPaths([under("a.js")]);
      clock.tick(200);

      const changes = [];
      index.observe((change) => changes.push(change));
      crawl.resolve();
      await Promise.resolve().then(() => Promise.resolve());

      // Otherwise a consumer's spinner has nothing to clear on.
      assert.equal(changes.length, 2);
      assert.deepEqual(changes[1].added, []);
      assert.deepEqual(changes[1].removed, []);
      assert.equal(changes[1].indexing, false);
    });

    it("ignores results from a crawl that has been superseded", async () => {
      await attach([under("a.js")]);
      const stale = project.crawlFor(ROOT);

      index.refresh();
      stale.didFindPaths([under("ghost.js")]);
      stale.resolve();
      await Promise.resolve().then(() => Promise.resolve());

      // A cancelled crawl still flushes its partial batch, so nothing but the
      // generation guard stops this landing.
      assert.equal(index.has(under("ghost.js")), false);
      assert.equal(index.has(under("a.js")), true);
    });

    it("keeps the old contents readable until a refresh completes", async () => {
      await attach([under("a.js"), under("b.js")]);
      index.refresh();

      assert.deepEqual(index.getPaths().sort(), [under("a.js"), under("b.js")]);
      assert.equal(index.isIndexing(), true);

      await completeCrawl([under("b.js"), under("c.js")]);
      assert.deepEqual(index.getPaths().sort(), [under("b.js"), under("c.js")]);
    });

    it("reports only the difference after a refresh", async () => {
      await attach([under("a.js"), under("b.js")]);
      const changes = [];
      index.observe((change) => changes.push(change));

      index.refresh();
      await completeCrawl([under("b.js"), under("c.js")]);

      const last = changes[changes.length - 1];
      assert.deepEqual(last.added, [under("c.js")]);
      assert.deepEqual(last.removed, [under("a.js")]);
    });

    it("re-crawls when a policy setting changes", async () => {
      await attach([under("a.js")]);
      const before = project.crawls.length;
      config.set("core.ignoredNames", ["node_modules"]);
      assert.equal(project.crawls.length, before + 1);
    });

    it("stops and warns once when a root exceeds the path limit", () => {
      index.attachProject(project);
      const crawl = exceedPathLimit();
      crawl.didFindPaths([under("and-another.js")]);

      assert.equal(crawl.isCancelled(), true);
      assert.equal(project.notificationManager.warnings.length, 1);
    });

    it("ignores late results from a limit-cancelled crawl even if staging shrinks", () => {
      index.attachProject(project);
      const crawl = exceedPathLimit();

      index.entries.get(ROOT).staging = new Set();
      crawl.didFindPaths([under("late.js")]);

      assert.deepEqual(index.getPaths(), []);
      assert.equal(project.notificationManager.warnings.length, 1);
    });

    it("keeps cancelling oversized refreshes without repeating the root's warning", async () => {
      index.attachProject(project);
      exceedPathLimit();
      await completeCrawl([]);

      for (let attempt = 0; attempt < 3; attempt++) {
        const refresh = index.refresh();
        const crawl = exceedPathLimit();
        assert.equal(crawl.isCancelled(), true);
        await completeCrawl([]);
        await refresh;
      }

      assert.equal(project.notificationManager.warnings.length, 1);
    });

    it("does not repeat the warning after automatic filesystem reconciliation", async () => {
      index.attachProject(project);
      exceedPathLimit();
      await completeCrawl([]);

      for (let attempt = 0; attempt < 3; attempt++) {
        const before = project.crawls.length;
        project.emitFileEvents([{ action: "updated", path: under(".gitignore") }]);
        clock.tick(2500);
        assert.equal(project.crawls.length, before + 1);
        assert.equal(exceedPathLimit().isCancelled(), true);
        await completeCrawl([]);
      }

      assert.equal(project.notificationManager.warnings.length, 1);
    });

    it("does not repeat the warning after an indexing policy change", async () => {
      index.attachProject(project);
      exceedPathLimit();
      await completeCrawl([]);

      config.set("core.ignoredNames", ["generated"]);
      assert.equal(exceedPathLimit().isCancelled(), true);
      await completeCrawl([]);

      assert.equal(project.notificationManager.warnings.length, 1);
    });

    it("warns independently for each oversized root", () => {
      const second = under("second");
      project.setRoots([ROOT, second]);
      index.attachProject(project);

      assert.equal(exceedPathLimit().isCancelled(), true);
      assert.equal(exceedPathLimit(second).isCancelled(), true);

      const warnings = project.notificationManager.warnings;
      assert.equal(warnings.length, 2);
      assert.equal(warnings[0].options.detail, `Path: ${ROOT}`);
      assert.equal(warnings[1].options.detail, `Path: ${second}`);
      assert.ok(!warnings[0].options.description.includes(ROOT));
      assert.ok(!warnings[1].options.description.includes(second));
    });

    it("can warn again after the oversized root is removed and reopened", async () => {
      index.attachProject(project);
      exceedPathLimit();
      await completeCrawl([]);

      project.setRoots([]);
      await index.whenIdle();
      project.setRoots([ROOT]);
      assert.equal(exceedPathLimit().isCancelled(), true);

      assert.equal(project.notificationManager.warnings.length, 2);
    });
  });

  describe("root changes", () => {
    it("indexes a root added later", async () => {
      await attach([under("a.js")]);
      const second = path.join(path.dirname(ROOT), "second");
      project.setRoots([ROOT, second]);

      assert.notEqual(project.crawlFor(second), null);
      await completeCrawl([path.join(second, "z.js")], second);
      assert.equal(index.has(path.join(second, "z.js")), true);
    });

    it("reports every path under a removed root as removed", async () => {
      await attach([under("a.js"), under("b.js")]);
      const changes = [];
      index.observe((change) => changes.push(change));

      project.setRoots([]);
      clock.tick(200);

      const last = changes[changes.length - 1];
      assert.deepEqual(last.removed.sort(), [under("a.js"), under("b.js")]);
      assert.deepEqual(index.getPaths(), []);
    });

    it("reports idle when the last root is removed during an empty crawl", async () => {
      index.attachProject(project);
      const crawl = project.crawlFor(ROOT);
      const changes = [];
      index.observe((change) => changes.push(change));

      project.setRoots([]);
      assert.equal(crawl.isCancelled(), true);
      assert.equal(index.isIndexing(), false);
      assert.deepEqual(changes, [{ added: [], removed: [], indexing: true }]);

      crawl.didFindPaths([under("cancelled.js")]);
      crawl.resolve();
      await Promise.resolve();
      clock.tick(200);
      assert.deepEqual(changes, [
        { added: [], removed: [], indexing: true },
        { added: [], removed: [], indexing: false },
      ]);
    });

    it("keeps the existing delivery window and deltas when cancelling the final crawl", () => {
      index.attachProject(project);
      const crawl = project.crawlFor(ROOT);
      const changes = [];
      index.observe((change) => changes.push(change));
      const old = under("published.js");
      crawl.didFindPaths([old]);
      clock.tick(100);

      crawl.didFindPaths([under("not-yet-published.js")]);
      clock.tick(60);
      project.setRoots([]);
      assert.equal(changes.length, 2);

      clock.tick(40);
      assert.deepEqual(changes, [
        { added: [], removed: [], indexing: true },
        { added: [old], removed: [], indexing: true },
        { added: [], removed: [old], indexing: false },
      ]);
    });

    it("keeps observers indexing when another crawl replaces the cancelled one", async () => {
      index.attachProject(project);
      const changes = [];
      index.observe((change) => changes.push(change));
      project.setRoots([under("replacement")]);
      project.setRoots([]);
      project.setRoots([ROOT]);
      clock.tick(200);

      assert.deepEqual(changes, [{ added: [], removed: [], indexing: true }]);
      await completeCrawl([]);
      assert.deepEqual(changes, [
        { added: [], removed: [], indexing: true },
        { added: [], removed: [], indexing: false },
      ]);
    });

    it("drops a queued idle notification when the index is destroyed", () => {
      index.attachProject(project);
      const changes = [];
      index.observe((change) => changes.push(change));
      project.setRoots([]);
      index.destroy();
      clock.tick(200);

      assert.deepEqual(changes, [{ added: [], removed: [], indexing: true }]);
    });

    it("re-reads the project's directories rather than trusting the event argument", () => {
      index.attachProject(project);
      // `setPaths` emits the array it was handed, and a file path in it becomes
      // its parent directory — so the argument can name a root that does not
      // exist. Emit a bogus argument while the real roots are unchanged.
      project.emitter.emit("did-change-paths", [under("not-a-root.js")]);
      assert.deepEqual(index.getRootPaths(), [ROOT]);
    });

    it("lists a file under every root that contains it", async () => {
      const nested = under("packages");
      project.setRoots([ROOT, nested]);
      index.attachProject(project);

      const shared = path.join(nested, "a.js");
      await completeCrawl([shared], ROOT);
      await completeCrawl([shared], nested);

      assert.deepEqual(index.getPathsForRoot(ROOT), [shared]);
      assert.deepEqual(index.getPathsForRoot(nested), [shared]);
      // ...but the union counts it once.
      assert.equal(index.getPathCount(), 1);
    });

    it("keeps a file the other root still holds when one root drops it", async () => {
      const nested = under("packages");
      project.setRoots([ROOT, nested]);
      index.attachProject(project);
      const shared = path.join(nested, "a.js");
      await completeCrawl([shared], ROOT);
      await completeCrawl([shared], nested);

      const changes = [];
      index.observe((change) => changes.push(change));
      project.setRoots([ROOT]);
      clock.tick(200);

      assert.equal(index.has(shared), true);
      assert.equal(changes.length, 1);
    });
  });

  describe("filesystem events", () => {
    beforeEach(async () => {
      await attach([under("a.js")]);
    });

    const emit = async (events) => {
      project.emitFileEvents(events);
      await waitForPendingAdmissions();
      clock.tick(200);
    };

    it("removes a deleted directory from both an enclosing and nested root", async () => {
      const nested = under("src");
      project.setRoots([ROOT, nested]);
      const shared = under("src", "a.js");
      await completeCrawl([shared], nested);
      index.refresh({ rootPaths: [ROOT] });
      await completeCrawl([shared, under("keep.js")]);
      assert.equal(index.refCounts.get(shared), 2);

      await emit([{ action: "deleted", path: nested }]);

      assert.equal(index.has(shared), false);
      assert.deepEqual(index.getPathsForRoot(nested), []);
      assert.deepEqual(index.getPaths(), [under("keep.js")]);
    });

    it("adds a created file", async () => {
      const created = touch("new.js");
      await emit([{ action: "created", path: created }]);
      assert.equal(index.has(created), true);
    });

    it("does not add a created directory", async () => {
      const subdir = under("subdir");
      fs.mkdirSync(subdir, { recursive: true });
      // The recursive backend reports no entry kind, so the index has to ask.
      await emit([{ action: "created", path: subdir }]);
      assert.equal(index.has(subdir), false);
    });

    it("does not add a created path that no longer exists", async () => {
      await emit([{ action: "created", path: under("gone-already.js") }]);
      assert.equal(index.has(under("gone-already.js")), false);
    });

    it("removes a deleted file", async () => {
      await emit([{ action: "deleted", path: under("a.js") }]);
      assert.equal(index.has(under("a.js")), false);
    });

    it("removes every indexed file under a deleted directory", async () => {
      index.refresh();
      await completeCrawl([under("src", "one.js"), under("src", "two.js"), under("keep.js")]);

      await emit([{ action: "deleted", path: under("src") }]);

      // A recursive delete arrives as one event for the directory, so an index
      // that only removed the exact path would keep both files forever.
      assert.equal(index.has(under("src", "one.js")), false);
      assert.equal(index.has(under("src", "two.js")), false);
      assert.equal(index.has(under("keep.js")), true);
    });

    it("does not iterate the root's file set for unknown deletions", async (t) => {
      const entry = index.entries.get(ROOT);
      t.mock.method(entry.paths, Symbol.iterator, () => {
        throw new Error("Unexpected full-root scan");
      });
      const events = Array.from({ length: 2000 }, (_, i) => ({
        action: "deleted",
        path: under("uncached", `gone-${i}.tmp`),
      }));

      await emit(events);

      assert.equal(index.has(under("a.js")), true);
      assert.equal(index.getPathCount(), 1);
    });

    it("removes only the addressed directory, including its deeper descendants", async () => {
      index.refresh();
      await completeCrawl([
        under("src", "one.js"),
        under("src", "deep", "two.js"),
        under("src-other", "keep.js"),
      ]);

      await emit([{ action: "deleted", path: under("src") }]);

      assert.deepEqual(index.getPaths(), [under("src-other", "keep.js")]);
    });

    it("deletes staged paths and suppresses unseen late crawl results for the subtree", async () => {
      index.refresh();
      const crawl = project.crawlFor(ROOT);
      crawl.didFindPaths([under("src", "staged.js"), under("keep.js")]);

      await emit([{ action: "deleted", path: under("src") }]);
      crawl.didFindPaths([under("src", "staged.js"), under("src", "late.js")]);
      crawl.resolve();
      await Promise.resolve().then(() => index.whenIdle());

      assert.deepEqual(index.getPaths(), [under("keep.js")]);
    });

    it("suppresses an unseen deleted file returned later by the first crawl", async () => {
      index.refresh();
      await emit([{ action: "deleted", path: under("late.js") }]);
      await completeCrawl([under("a.js"), under("late.js")]);
      assert.equal(index.has(under("late.js")), false);
    });

    it("cancels admissions inside a deleted directory while repository status is loading", async () => {
      let resolveStatus;
      project.repository = {
        refreshStatusSnapshot: () => new Promise((resolve) => (resolveStatus = resolve)),
        isPathIgnored: () => false,
      };
      const created = touch("src", "new.js");
      project.emitFileEvents([{ action: "created", path: created }]);
      for (let i = 0; !resolveStatus && i < 100; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.notEqual(resolveStatus, undefined);

      project.emitFileEvents([{ action: "deleted", path: under("src") }]);
      resolveStatus();
      await index.whenIdle();

      assert.equal(index.has(created), false);
      assert.equal(index.entries.get(ROOT).pendingAdmissions.size, 0);
    });

    it("keeps create and delete order within the same watcher batch", async () => {
      const deletedLast = touch("deleted-last.js");
      const createdLast = touch("created-last.js");
      await emit([
        { action: "created", path: deletedLast },
        { action: "deleted", path: deletedLast },
        { action: "deleted", path: createdLast },
        { action: "created", path: createdLast },
      ]);

      assert.equal(index.has(deletedLast), false);
      assert.equal(index.has(createdLast), true);
    });

    it("allows a recreated file while suppressing old siblings returned by the crawl", async () => {
      index.refresh();
      const recreated = touch("src", "recreated.js");
      await emit([
        { action: "deleted", path: under("src") },
        { action: "created", path: recreated },
      ]);
      await completeCrawl([recreated, under("src", "old.js")]);

      assert.deepEqual(index.getPaths(), [recreated]);
    });

    it("ignores an updated event", async () => {
      const changes = [];
      index.observe((change) => changes.push(change));
      await emit([{ action: "updated", path: under("a.js") }]);
      assert.equal(changes.length, 1);
      assert.equal(index.has(under("a.js")), true);
    });

    it("ignores an event outside every root", async () => {
      const outside = path.join(path.dirname(ROOT), "elsewhere", "x.js");
      await emit([{ action: "created", path: outside }]);
      assert.equal(index.has(outside), false);
    });

    it("tolerates a renamed event, which recursive roots never send", async () => {
      const renamed = touch("b.js");
      await emit([{ action: "renamed", oldPath: under("a.js"), path: renamed }]);
      assert.equal(index.has(under("a.js")), false);
      assert.equal(index.has(renamed), true);
    });

    it("reports a path added and removed within one window in neither array", async () => {
      const blip = touch("blip.js");
      const changes = [];
      index.observe((change) => changes.push(change));

      project.emitFileEvents([{ action: "created", path: blip }]);
      project.emitFileEvents([{ action: "deleted", path: blip }]);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      clock.tick(200);

      for (const change of changes.slice(1)) {
        assert.ok(!change.added.includes(blip));
        assert.ok(!change.removed.includes(blip));
      }
    });

    it("does not admit a created file that core policy excludes", async () => {
      config.values["core.ignoredNames"] = ["node_modules"];
      index.ignoredNamesMatcher = null;
      index.ignoreSource = null;
      const ignored = touch("node_modules", "dep.js");
      await emit([{ action: "created", path: ignored }]);
      assert.equal(index.has(ignored), false);
    });

    it("does not consult VCS when its exclusions are disabled", async (t) => {
      config.values["core.excludeVcsIgnoredPaths"] = false;
      const refreshStatusSnapshot = t.mock.fn(async () => {});
      project.repository = {
        refreshStatusSnapshot,
        isPathIgnored: () => true,
      };
      const created = touch("ignored-by-vcs.js");

      await emit([{ action: "created", path: created }]);

      assert.equal(refreshStatusSnapshot.mock.callCount(), 0);
      assert.equal(index.has(created), true);
    });
  });

  describe("cooperative reconciliation", () => {
    const forceSlices = () => {
      let now = 0;
      mock.method(performance, "now", () => (now += 6));
    };

    const manyPaths = (directory = "src") =>
      Array.from({ length: 2000 }, (_, i) => under(directory, `f${i}.js`));

    it("yields during a subtree deletion and applies subsequent batches in order", async () => {
      const paths = manyPaths();
      await attach([...paths, under("keep.js")]);
      forceSlices();
      let yielded = false;
      setImmediate(() => (yielded = true));

      project.emitFileEvents([{ action: "deleted", path: under("src") }]);
      assert.ok(index.getPathCount() > 1);
      const recreated = touch("src", "after.js");
      project.emitFileEvents([{ action: "created", path: recreated }]);
      await index.whenIdle();

      assert.equal(yielded, true);
      assert.deepEqual(index.getPaths().sort(), [recreated, under("keep.js")].sort());
    });

    it("keeps indexing true until deferred reconciliation is included in refresh's promise", async () => {
      await attach(manyPaths());
      forceSlices();
      const refresh = index.refresh();
      project.crawlFor(ROOT).didFindPaths([under("new.js")]);
      project.crawlFor(ROOT).resolve();
      await Promise.resolve();

      assert.equal(index.isIndexing(), true);
      await refresh;

      assert.equal(index.isIndexing(), false);
      assert.deepEqual(index.getPaths(), [under("new.js")]);
    });

    it("abandons an old reconciliation when a newer refresh supersedes it", async () => {
      await attach(manyPaths());
      forceSlices();
      index.refresh();
      project.crawlFor(ROOT).didFindPaths([under("obsolete.js")]);
      project.crawlFor(ROOT).resolve();
      await Promise.resolve();
      const latest = index.refresh();
      project.crawlFor(ROOT).didFindPaths([under("fresh.js")]);
      project.crawlFor(ROOT).resolve();
      await latest;
      await index.whenIdle();

      assert.deepEqual(index.getPaths(), [under("fresh.js")]);
    });

    it("does not apply queued events to a root removed and added again", async () => {
      await attach(manyPaths());
      forceSlices();
      project.emitFileEvents([{ action: "deleted", path: under("src") }]);
      const stale = touch("stale.js");
      project.emitFileEvents([{ action: "created", path: stale }]);
      project.setRoots([]);
      project.setRoots([ROOT]);
      await completeCrawl([under("src", "f1999.js"), under("fresh.js")]);
      await index.whenIdle();

      assert.deepEqual(index.getPaths().sort(), [under("fresh.js"), under("src", "f1999.js")]);
      assert.equal(index.has(stale), false);
    });

    it("keeps a newer crawl authoritative when refresh interrupts a deletion", async () => {
      await attach(manyPaths());
      forceSlices();
      const fresh = under("src", "fresh.js");
      project.emitFileEvents([{ action: "deleted", path: under("src") }]);
      project.emitFileEvents([{ action: "deleted", path: fresh }]);
      const latest = index.refresh();
      project.crawlFor(ROOT).didFindPaths([fresh]);
      project.crawlFor(ROOT).resolve();
      await latest;
      await index.whenIdle();

      // The new crawl began after both filesystem events. Old deletion work
      // must neither change its contents nor apply an obsolete queued batch.
      assert.deepEqual(index.getPaths(), [fresh]);
    });

    it("stops deferred work after destroy", async () => {
      await attach(manyPaths());
      forceSlices();
      project.emitFileEvents([{ action: "deleted", path: under("src") }]);
      index.destroy();
      await index.whenIdle();

      assert.equal(index.getPathCount(), 0);
      assert.equal(index.isIndexing(), false);
    });
  });

  describe("created-file volume rules", () => {
    beforeEach(async () => {
      await attach([]);
    });

    it("admits nothing from a bulk burst and re-crawls the root instead", async (t) => {
      const events = [];
      for (let i = 0; i < 150; i++) {
        events.push({ action: "created", path: touch("bulk", `f${i}.js`) });
      }
      const before = project.crawls.length;
      // Force classification to yield before admission arms the recrawl timer,
      // rather than depending on how quickly this runner processes the burst.
      let now = 0;
      t.mock.method(performance, "now", () => (now += 6));
      project.emitFileEvents(events);
      await index.whenIdle();

      // Guessing 150 times is both slower and less accurate than one ripgrep run.
      assert.equal(index.getPathCount(), 0);
      assert.equal(project.crawls.length, before);
      clock.tick(2500);
      assert.equal(project.crawls.length, before + 1);
    });

    it("checks every small-batch file against VCS before admitting it", async (t) => {
      const refreshStatusSnapshot = t.mock.fn(async () => {});
      const repositoryForPath = t.mock.method(project, "repositoryForPath");
      project.repository = {
        refreshStatusSnapshot,
        isPathIgnored: (filePath) => path.basename(filePath) === "ignored.js",
      };
      const visible = touch("out", "visible.js");
      const ignored = touch("out", "ignored.js");

      project.emitFileEvents([
        { action: "created", path: visible },
        { action: "created", path: ignored },
      ]);
      await waitForPendingAdmissions();

      assert.equal(refreshStatusSnapshot.mock.callCount(), 1);
      assert.equal(repositoryForPath.mock.callCount(), 1);
      globalThis.assertCalledWith(repositoryForPath, path.dirname(visible), { refresh: false });
      assert.equal(index.has(visible), true);
      assert.equal(index.has(ignored), false);
    });

    it("uses one batched ignore query without refreshing Git status", async (t) => {
      const visible = touch("out", "visible.js");
      const ignored = touch("out", "ignored.js");
      const refreshStatusSnapshot = t.mock.fn();
      const checkIgnoredPaths = t.mock.fn(globalThis.mockResult.resolve([ignored]));
      project.repository = { checkIgnoredPaths, refreshStatusSnapshot };

      project.emitFileEvents([
        { action: "created", path: visible },
        { action: "created", path: ignored },
      ]);
      await waitForPendingAdmissions();

      assert.equal(checkIgnoredPaths.mock.callCount(), 1);
      assert.deepEqual(
        checkIgnoredPaths.mock.calls.at(-1).arguments[0].slice().sort(),
        [ignored, visible].sort(),
      );
      assert.equal(refreshStatusSnapshot.mock.callCount(), 0);
      assert.equal(index.has(visible), true);
      assert.equal(index.has(ignored), false);
    });

    it("defers to a recrawl when a non-VCS ignore file can affect the path", async () => {
      fs.writeFileSync(under(".ignore"), "generated.js\n");
      const generated = touch("generated.js");
      const before = project.crawls.length;

      project.emitFileEvents([{ action: "created", path: generated }]);
      await waitForPendingAdmissions();

      assert.equal(index.has(generated), false);
      clock.tick(2500);
      assert.equal(project.crawls.length, before + 1);
    });

    it("re-crawls when an ignore file is written", () => {
      const before = project.crawls.length;
      project.emitFileEvents([{ action: "updated", path: under(".gitignore") }]);
      clock.tick(2500);
      assert.equal(project.crawls.length, before + 1);
    });

    it("re-crawls when .git/info/exclude is written", () => {
      const before = project.crawls.length;
      project.emitFileEvents([{ action: "updated", path: under(".git", "info", "exclude") }]);
      clock.tick(2500);
      assert.equal(project.crawls.length, before + 1);
    });

    it("invalidates repository discovery when a nested .git boundary changes", (t) => {
      const clearRepositoryPathCache = t.mock.method(project, "clearRepositoryPathCache", () => {});
      const before = project.crawls.length;

      project.emitFileEvents([{ action: "created", path: under("nested", ".git") }]);

      assert.ok(clearRepositoryPathCache.mock.callCount() > 0);
      clock.tick(2500);
      assert.equal(project.crawls.length, before + 1);
    });
  });

  describe("the ignore predicate", () => {
    const ignoring = (names) => {
      config.values["core.ignoredNames"] = names;
      index.ignoredNamesMatcher = null;
      index.ignoreSource = null;
      return (relativePath) => index.isIgnoredRelativePath(relativePath.split("/").join(path.sep));
    };

    it("matches a slashless pattern against a basename at any depth", () => {
      const ignored = ignoring(["node_modules"]);
      assert.equal(ignored("node_modules"), true);
      assert.equal(ignored("a/node_modules"), true);
      assert.equal(ignored("a/node_modules/b/c.js"), true);
      assert.equal(ignored("a/not_node_modules/c.js"), false);
    });

    it("matches a wildcard basename pattern", () => {
      const ignored = ignoring(["._*", "*.pyc"]);
      assert.equal(ignored("a/._hidden"), true);
      assert.equal(ignored("a/b/mod.pyc"), true);
      assert.equal(ignored("a/keep.py"), false);
    });

    it("anchors a pattern that contains a slash", () => {
      const ignored = ignoring(["build/output"]);
      assert.equal(ignored("build/output"), true);
      assert.equal(ignored("build/output/x.js"), true);
      // The point of anchoring: it does not match at an arbitrary depth.
      assert.equal(ignored("a/build/output/y.js"), false);
    });

    it("treats a leading slash as anchored to the root", () => {
      const ignored = ignoring(["/dist"]);
      assert.equal(ignored("dist/app.js"), true);
      assert.equal(ignored("packages/dist/app.js"), false);
    });

    it("always excludes the VCS directories, whatever the setting says", () => {
      const ignored = ignoring([]);
      assert.equal(ignored(".git/config"), true);
      assert.equal(ignored(".hg/store"), true);
      assert.equal(ignored(".svn/wc.db"), true);
      assert.equal(ignored("src/app.js"), false);
    });
  });

  describe("path spelling", () => {
    it("indexes an event under the root's registered spelling", async () => {
      await attach([]);
      const entry = index.entries.get(ROOT);
      // Stand in for a symlinked root: the watcher's realpath differs from the
      // path the root was registered under.
      const realRoot = path.join(path.dirname(ROOT), "real-root");
      entry.foldedReal = fold(realRoot);
      entry.foldedRealPrefix = fold(realRoot + path.sep);
      // The file exists under the registered spelling, which is where the index
      // will look for it — as it would through a real symlinked root.
      touch("Deep", "File.JS");

      project.emitFileEvents([{ action: "created", path: path.join(realRoot, "Deep", "File.JS") }]);
      await waitForPendingAdmissions();
      clock.tick(200);

      // Rewritten onto the registered root, and the tail keeps the case the
      // filesystem gave it.
      assert.equal(index.has(under("Deep", "File.JS")), true);
      assert.equal(index.has(path.join(realRoot, "Deep", "File.JS")), false);
    });

    it("removes a subtree reached through the root's realpath alias", async () => {
      await attach([under("Deep", "File.JS"), under("Other", "Keep.JS")]);
      const entry = index.entries.get(ROOT);
      const realRoot = path.join(path.dirname(ROOT), "real-root");
      entry.foldedReal = fold(realRoot);
      entry.foldedRealPrefix = fold(realRoot + path.sep);

      project.emitFileEvents([{ action: "deleted", path: path.join(realRoot, "Deep") }]);
      await index.whenIdle();

      assert.deepEqual(index.getPaths(), [under("Other", "Keep.JS")]);
    });
  });
});

describe("FileIndex with a real crawl and watcher", () => {
  let dir;

  // Built at runtime rather than committed, so a literal `.git`/`.gitignore`
  // never lands in the repository.
  const buildFixture = () => {
    const root = fs.realpathSync.native(globalThis.createTempDirectory("file-index-"));
    fs.writeFileSync(path.join(root, "visible.txt"), "");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "");
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
    fs.writeFileSync(path.join(root, "ignored.txt"), "");
    fs.cpSync(
      path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir", "git.git"),
      path.join(root, ".git"),
      {
        recursive: true,
      },
    );
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "node_modules", "dep.js"), "");
    fs.mkdirSync(path.join(root, "build", "output"), { recursive: true });
    fs.writeFileSync(path.join(root, "build", "output", "bundle.js"), "");
    fs.mkdirSync(path.join(root, "a", "build", "output"), { recursive: true });
    fs.writeFileSync(path.join(root, "a", "build", "output", "other.js"), "");
    return root;
  };

  const relativize = (paths) =>
    new Set(paths.map((p) => path.relative(dir, p).split(path.sep).join("/")));

  beforeEach(() => {
    dir = buildFixture();
  });

  afterEach(async () => {
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.disposeAll();
  });

  const indexOnce = async () => {
    lumine.project.setPaths([dir]);
    await new Promise((resolve) => {
      const sub = lumine.project.observeFilePaths(({ indexing }) => {
        if (indexing) return;
        sub.dispose();
        resolve();
      });
    });
  };

  it("indexes what a crawl finds, honouring core policy", async () => {
    clock.useRealClock();
    lumine.config.set("core.ignoredNames", ["node_modules"]);
    await indexOnce();

    const relative = relativize(lumine.project.getFilePaths());
    assert.equal(relative.has("visible.txt"), true);
    assert.equal(relative.has("sub/nested.txt"), true);
    assert.equal(relative.has("ignored.txt"), false);
    assert.equal(relative.has("node_modules/dep.js"), false);
    assert.equal(
      [...relative].some((p) => p.startsWith(".git/")),
      false,
    );
  });

  // The differential spec: whatever ripgrep excludes for a given
  // `core.ignoredNames`, the in-process predicate must exclude too. The index
  // filters created files with the predicate and seeds itself with the crawl, so
  // any drift between them shows up as a file that appears and then vanishes.
  it("rejects in process exactly what ripgrep's globs reject", async () => {
    clock.useRealClock();
    const ignoredNames = ["node_modules", "build/output", "*.tmp"];

    const withoutNames = [];
    await lumine.project.crawl({
      directoryPaths: [dir],
      ignoredNames: [],
      didFindPaths: (paths) => withoutNames.push(...paths),
    });
    const withNames = [];
    await lumine.project.crawl({
      directoryPaths: [dir],
      ignoredNames,
      didFindPaths: (paths) => withNames.push(...paths),
    });

    const kept = new Set(withNames);
    const excludedByRipgrep = withoutNames.filter((p) => !kept.has(p));
    assert.ok(excludedByRipgrep.length > 0);

    const FileIndexClass = require("../../../src/project/index/file-index");
    const predicate = new FileIndexClass({
      config: { get: (key) => (key === "core.ignoredNames" ? ignoredNames : null) },
    });

    const rejects = (absolutePath) =>
      predicate.isIgnoredRelativePath(path.relative(dir, absolutePath));

    for (const excluded of excludedByRipgrep) {
      assert.equal(
        `${path.relative(dir, excluded)} rejected: ${rejects(excluded)}`,
        `${path.relative(dir, excluded)} rejected: true`,
      );
    }
    for (const keptPath of withNames) {
      assert.equal(
        `${path.relative(dir, keptPath)} rejected: ${rejects(keptPath)}`,
        `${path.relative(dir, keptPath)} rejected: false`,
      );
    }
    predicate.destroy();
  });

  it("follows the filesystem after the first crawl", { timeout: 30000 }, async () => {
    clock.useRealClock();
    await lumine.fileWatchClient.disposeAll();
    lumine.config.set("core.ignoredNames", ["node_modules"]);
    await indexOnce();
    await lumine.project.getWatcherPromise(dir);

    // The watcher promise confirms the subscription exists, but events can
    // still be dropped in its start-up window. Prove the watch is delivering
    // before the real writes.
    const probeFile = path.join(dir, "probe.txt");
    let probeCount = 0;
    await conditionPromise(() => {
      fs.writeFileSync(probeFile, `probe ${++probeCount}`);
      return lumine.project.hasFilePath(probeFile);
    }, "the watcher to start delivering events");

    const created = path.join(dir, "created-later.txt");
    fs.writeFileSync(created, "");
    await conditionPromise(
      () => lumine.project.hasFilePath(created),
      "the created file to be indexed",
    );

    fs.unlinkSync(created);
    await conditionPromise(
      () => !lumine.project.hasFilePath(created),
      "the deleted file to leave the index",
    );

    const ignored = path.join(dir, "node_modules", "added.js");
    fs.writeFileSync(ignored, "");
    // Nothing should ever admit this; give it a beat to prove it does not.
    await timeoutPromise(500);
    assert.equal(lumine.project.hasFilePath(ignored), false);
  });

  it("never admits a newly created VCS-ignored file", { timeout: 30000 }, async () => {
    clock.useRealClock();
    await lumine.fileWatchClient.disposeAll();
    lumine.config.set("core.ignoredNames", []);
    await indexOnce();
    await lumine.project.getWatcherPromise(dir);

    const probeFile = path.join(dir, "watcher-probe.txt");
    let probeCount = 0;
    await conditionPromise(() => {
      fs.writeFileSync(probeFile, `probe ${++probeCount}`);
      return lumine.project.hasFilePath(probeFile);
    }, "the watcher to start delivering events");

    const ignored = path.join(dir, "ignored.txt");
    fs.rmSync(ignored, { force: true });
    await timeoutPromise(250);

    const added = [];
    const subscription = lumine.project.observeFilePaths((change) => added.push(...change.added));
    fs.writeFileSync(ignored, "ignored again\n");
    await timeoutPromise(1000);
    subscription.dispose();

    assert.equal(lumine.project.hasFilePath(ignored), false);
    assert.ok(!added.includes(ignored));
  });

  it(
    "observes broken, new and restored file links across project boundaries",
    { timeout: 60000 },
    async (t) => {
      clock.useRealClock();
      lumine.config.set("core.followSymlinks", true);
      const external = path.join(
        globalThis.createTempDirectory("index-target-"),
        "absent",
        "a.txt",
      );
      const internal = path.join(dir, "visible.txt");
      const folder = path.join(dir, "links only");
      fs.mkdirSync(folder);
      const first = path.join(folder, "[a].link");
      const second = path.join(dir, "second.link");
      const watched = t.mock.method(lumine.fileWatchClient, "watchFile");
      try {
        fs.symlinkSync(external, first, "file");
      } catch (error) {
        if (process.platform === "win32" && error.code === "EPERM")
          return t.skip("File symlinks require Developer Mode or elevation");
        throw error;
      }
      await indexOnce();
      await lumine.project.getWatcherPromise(dir);
      const has = (file) => lumine.project.hasFilePath(file);
      assert.ok(has(internal));
      assert.ok(!has(first));
      fs.mkdirSync(path.dirname(external));
      fs.writeFileSync(external, "");
      await conditionPromise(() => has(first), "an initially dangling link to recover");
      fs.symlinkSync(internal, second, "file");
      await conditionPromise(() => has(second), "a newly created link to enter the index");
      fs.unlinkSync(external);
      fs.unlinkSync(internal);
      await conditionPromise(
        () => !has(first) && !has(second),
        "both missing targets to leave the index",
      );
      assert.ok(has(path.join(dir, "sub", "nested.txt")));
      fs.writeFileSync(external, "");
      fs.writeFileSync(internal, "");
      await conditionPromise(() => has(first) && has(second), "both aliases to return");
      lumine.config.set("core.followSymlinks", false);
      await conditionPromise(() => !has(first) && !has(second), "link tracking to stop");
      assert.ok(has(internal));
      for (const link of [first, second]) {
        const handles = watched.mock.calls.filter((call) => call.arguments[0] === link);
        assert.ok(handles.length > 0);
        for (const { result } of handles) assert.ok(result.isDisposed);
      }
    },
  );

  it(
    "keeps a linked directory observable across target removal and recreation",
    { timeout: 45000 },
    async (t) => {
      clock.useRealClock();
      lumine.config.set("core.followSymlinks", true);
      const external = fs.realpathSync.native(globalThis.createTempDirectory("index-dir-target-"));
      const watched = t.mock.method(lumine.fileWatchClient, "watchDirectory");
      const folder = path.join(external, "folder");
      const target = path.join(folder, "child.txt");
      const alias = path.join(dir, "linked");
      const child = path.join(alias, "child.txt");
      fs.mkdirSync(folder);
      fs.writeFileSync(target, "");
      fs.symlinkSync(folder, alias, process.platform === "win32" ? "junction" : "dir");
      await indexOnce();
      await lumine.project.getWatcherPromise(dir);
      await conditionPromise(() => !lumine.project.isIndexing(), "the initial crawl to finish");
      await lumine.project.fileIndex.whenIdle();
      assert.ok(lumine.project.hasFilePath(child));
      fs.unlinkSync(target);
      fs.rmdirSync(folder);
      await conditionPromise(
        () => !lumine.project.hasFilePath(child),
        "the linked directory to disappear",
      );
      fs.mkdirSync(folder);
      fs.writeFileSync(target, "");
      await conditionPromise(
        () => lumine.project.hasFilePath(child),
        "the linked directory to return",
      );
      await lumine.project.fileIndex.whenIdle();
      fs.unlinkSync(target);
      await conditionPromise(
        () => !lumine.project.hasFilePath(child),
        "the linked directory to empty",
      );
      await lumine.project.fileIndex.whenIdle();
      fs.writeFileSync(target, "");
      await conditionPromise(
        () => lumine.project.hasFilePath(child),
        "a file to return in the linked directory",
      );
      lumine.project.setPaths([]);
      const handles = watched.mock.calls.filter((call) => call.arguments[0] === alias);
      assert.ok(handles.length > 0);
      for (const { result } of handles) assert.ok(result.isDisposed);
    },
  );

  it("keeps the previous index if the Node worker fails and allows a retry", async (t) => {
    clock.useRealClock();
    lumine.config.set("core.followSymlinks", true);
    await indexOnce();
    await lumine.project.getWatcherPromise(dir);
    await lumine.project.refreshFilePaths();
    const original = lumine.project.getFilePaths();
    assert.ok(original.length);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const crawler = lumine.project.fileCrawler;
    const listing = t.mock.method(crawler, "startListing", () => {
      throw new Error("Cannot start file index worker");
    });
    try {
      await lumine.project.refreshFilePaths();
      assert.equal(lumine.project.isIndexing(), false);
      assert.deepEqual(lumine.project.getFilePaths(), original);
      assert.equal(warning.mock.callCount(), 1);
      assert.match(warning.mock.calls[0].arguments[1].detail, /Cannot start file index worker/);
    } finally {
      listing.mock.restore();
    }
    await lumine.project.refreshFilePaths();
    assert.deepEqual(new Set(lumine.project.getFilePaths()), new Set(original));
    assert.equal(warning.mock.callCount(), 1);
  });

  // POSIX only: creating a symlink on Windows needs elevation or Developer Mode,
  // so the fixture cannot be built there reliably.
  if (process.platform !== "win32") {
    it("lists files under a symlinked root using the registered spelling", async () => {
      clock.useRealClock();
      const linkDir = path.join(globalThis.createTempDirectory("file-index-link-"), "link");
      fs.symlinkSync(dir, linkDir);

      lumine.project.setPaths([linkDir]);
      await new Promise((resolve) => {
        const sub = lumine.project.observeFilePaths(({ indexing }) => {
          if (indexing) return;
          sub.dispose();
          resolve();
        });
      });

      const paths = lumine.project.getFilePaths();
      assert.ok(paths.length > 0);
      assert.equal(
        paths.every((p) => p.startsWith(linkDir + path.sep)),
        true,
      );
      assert.equal(
        paths.some((p) => p.startsWith(dir + path.sep)),
        false,
      );
    });
  }
});
