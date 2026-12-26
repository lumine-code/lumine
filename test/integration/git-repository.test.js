const { describe, beforeEach, afterEach, it } = require("node:test");
const useTestClock = require("../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const CoreGitRepository = require("../../src/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../src/git-repository-descriptor");
const Project = require("../../src/project");
const RepositoryRegistry = require("../../src/repository-registry");
const { parseRefsSnapshot } = require("../../src/repository-refs-snapshot");
const { parseStatusSnapshot } = require("../../src/repository-status-snapshot");

async function createGitRepository(filePath, options) {
  return new CoreGitRepository(await discoverRepositoryDescriptorAsync(filePath), options);
}

function snapshotClient({ statusSnapshotProvider, refsSnapshotProvider } = {}) {
  return {
    async getSnapshot(descriptor, request, options = {}) {
      const result = {};
      if (request.status) {
        const includeIgnored = request.includeIgnored === true;
        const output = await statusSnapshotProvider.getStatus(descriptor.workingDirectory, {
          ...options,
          includeIgnored,
        });
        const fingerprint = `${includeIgnored}\0${output}`;
        result.status =
          request.knownFingerprints?.status === fingerprint
            ? { fingerprint, unchanged: true }
            : {
                fingerprint,
                unchanged: false,
                value: parseStatusSnapshot(output, {
                  generation: request.generations.status,
                  includesIgnored: includeIgnored,
                }),
              };
      }
      if (request.refs) {
        const output = await refsSnapshotProvider.getRefs(descriptor.workingDirectory, options);
        const fingerprint = JSON.stringify(output);
        result.refs =
          request.knownFingerprints?.refs === fingerprint
            ? { fingerprint, unchanged: true }
            : {
                fingerprint,
                unchanged: false,
                value: parseRefsSnapshot(output, { generation: request.generations.refs }),
              };
      }
      return result;
    },
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

async function waitForBufferOwner(registry, buffer, repository) {
  // A foreground lookup can finish while the buffer's independent discovery
  // is still doing I/O. Wait for the lease that actually routes buffer events.
  await conditionPromise(() => {
    const owner = registry.bufferOwners.get(buffer);
    return owner && owner.resolvingGeneration === null && owner.refreshGeneration === null;
  }, "the buffer's repository ownership");
  assert.equal(registry.bufferOwners.get(buffer).entry?.repository || null, repository);
}

function snapshotRefRecord(fields) {
  return [...fields, ...Array(21 - fields.length).fill("")].join("\0");
}

describe("GitRepository", () => {
  let repo;

  beforeEach(() => {
    const gitPath = path.join(temp.dir, ".git");
    if (fs.isDirectorySync(gitPath)) fs.removeSync(gitPath);
  });

  afterEach(() => {
    if (repo && !repo.isDestroyed()) repo.destroy();
  });

  describe("@open(path)", () => {
    it("returns null when no repository is found", async () => {
      assert.equal(await CoreGitRepository.open(path.join(temp.dir, "nogit.txt")), null);
    });

    it("discovers repositories without synchronous filesystem calls", async (t) => {
      const workingDirectory = copyRepository();
      const realpathSync = t.mock.method(fs.realpathSync, "native");

      repo = await CoreGitRepository.open(path.join(workingDirectory, "a.txt"));

      assert.notEqual(repo, null);
      assert.ok(!(realpathSync.mock.callCount() > 0));
    });
  });

  describe("new GitRepository(descriptor)", () => {
    it("requires an already-discovered descriptor", () => {
      assert.throws(
        () => new CoreGitRepository(null),
        (error) => error instanceof TypeError && /descriptor/.test(error.message),
      );
    });
  });

  describe(".getPath()", () => {
    it("returns the repository path for a .git directory path with a directory", async () => {
      repo = await createGitRepository(
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git", "objects"),
      );
      assert.equal(
        repo.getPath(),
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git"),
      );
    });

    it("returns the repository path for a repository path", async () => {
      repo = await createGitRepository(
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git"),
      );
      assert.equal(
        repo.getPath(),
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git"),
      );
    });
  });

  describe(".relativize(path) and .getWorkingDirectory()", () => {
    it("relativizes paths in, at, and outside the working directory", async () => {
      const workingDirectory = copyRepository();
      repo = await createGitRepository(workingDirectory);

      assert.ok(repo.getWorkingDirectory());
      assert.equal(repo.relativize(path.join(workingDirectory, "a.txt")), "a.txt");
      assert.equal(repo.relativize(path.join(workingDirectory, "dir", "b.txt")), "dir/b.txt");
      assert.equal(
        repo.relativize(path.join(workingDirectory, "does-not-exist.txt")),
        "does-not-exist.txt",
      );
      assert.equal(repo.relativize(workingDirectory), "");
      assert.equal(repo.relativize(""), "");
    });

    it("performs cached path queries without filesystem access", async (t) => {
      const workingDirectory = copyRepository();
      repo = await createGitRepository(workingDirectory);
      const realpathSync = t.mock.method(fs.realpathSync, "native");

      for (let index = 0; index < 1000; index++) {
        repo.relativize(path.join(workingDirectory, "src", `file-${index}.js`));
      }

      assert.ok(!(realpathSync.mock.callCount() > 0));
    });

    it("routes paths inside a bare repository through its Git directory", async () => {
      const bareDirectory = temp.mkdirSync("bare-routing-repository-");
      fs.copySync(
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git"),
        bareDirectory,
      );
      fs.writeFileSync(path.join(bareDirectory, "config"), "[core]\n\tbare = true\n");
      const aliasPath = path.join(temp.mkdirSync("bare-routing-alias-parent-"), "bare-link");
      fs.symlinkSync(bareDirectory, aliasPath, process.platform === "win32" ? "junction" : "dir");
      repo = await createGitRepository(path.join(aliasPath, "objects"));

      const barePath = path.normalize(fs.realpathSync.native(bareDirectory));
      const routingPaths = repo.getWorkingDirectoryAliases().map((alias) => path.normalize(alias));
      assert.equal(repo.getWorkingDirectory(), null);
      assert.equal(path.normalize(repo.getPath()), barePath);
      assert.ok(routingPaths.includes(barePath));
      assert.equal(repo.relativize(path.join(aliasPath, "objects")), "objects");
    });
  });

  describe(".isPathIgnored(path)", () => {
    it("reads ignored paths from the status snapshot", async () => {
      const workingDirectory = copyRepository();
      fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "ignored.txt\n");
      fs.writeFileSync(path.join(workingDirectory, "ignored.txt"), "secret");
      repo = await createGitRepository(workingDirectory);
      await repo.refreshStatusSnapshot();

      assert.equal(repo.isPathIgnored(path.join(workingDirectory, "ignored.txt")), true);
      assert.equal(repo.isPathIgnored(path.join(workingDirectory, "a.txt")), false);
    });

    it("returns false before the status snapshot has loaded", async () => {
      repo = await createGitRepository(copyRepository());
      assert.equal(repo.isPathIgnored("a.txt"), false);
    });
  });

  it("checks current ignore rules in one read and leaves the status cache lazy", async () => {
    const workingDirectory = copyRepository();
    const ignored = path.join(workingDirectory, "hidden.build");
    const visible = path.join(workingDirectory, "visible.build");
    const tracked = path.join(workingDirectory, "a.txt");
    fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "*.build\n!visible.build\na.txt\n");
    repo = await createGitRepository(workingDirectory);
    assert.deepEqual(await repo.checkIgnoredPaths([ignored, visible, tracked]), [ignored, tracked]);
    assert.equal(repo.getStatusSnapshot().initialized, false);

    fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "visible.build\n");
    assert.deepEqual(await repo.checkIgnoredPaths([ignored, visible]), [visible]);
    assert.equal(repo.getStatusSnapshot().initialized, false);
  });

  it("reports only changed status paths, directory aggregates and ignore prefixes", async (t) => {
    const workingDirectory = copyRepository();
    let output = "? left/a.txt\0? right/b.txt\0! old-cache/\0! quiet.log\0";
    repo = await createGitRepository(workingDirectory, {
      gitHostClient: snapshotClient({ statusSnapshotProvider: { getStatus: () => output } }),
    });
    const listener = t.mock.fn();
    const subscription = repo.onDidChangeStatusPaths(listener);
    try {
      await repo.refreshStatusSnapshot();
      assert.equal(listener.mock.calls.at(-1).arguments[0].reset, true);
      assert.equal(
        repo.isPathIgnoredCached(path.join(workingDirectory, "old-cache", "a.txt")),
        true,
      );
      assert.equal(repo.isPathIgnoredCached(path.join(workingDirectory, "old-cache-other")), false);

      output = "? left/c.txt\0? right/b.txt\0! new-cache/\0! quiet.log\0";
      await repo.refreshStatusSnapshot();
      const change = listener.mock.calls.at(-1).arguments[0];
      assert.equal(change.reset, false);
      assert.deepEqual(change.files.slice().sort(), ["left/a.txt", "left/c.txt"]);
      assert.deepEqual(change.directories, []);
      assert.deepEqual(change.ignoredFiles, []);
      assert.deepEqual(change.ignoredDirectories.slice().sort(), ["new-cache", "old-cache"]);
      assert.equal(Object.isFrozen(change.files), true);
      assert.equal(
        repo.getStatusPathKey(path.join(workingDirectory, "left", "c.txt")),
        "left/c.txt",
      );

      output = "? right/b.txt\0! new-cache/\0";
      await repo.refreshStatusSnapshot();
      assert.deepEqual(listener.mock.calls.at(-1).arguments[0].directories, ["left"]);
      assert.deepEqual(listener.mock.calls.at(-1).arguments[0].ignoredFiles, ["quiet.log"]);
    } finally {
      subscription.dispose();
    }
  });

  describe(".isPathModified(path)", () => {
    let filePath, newPath, workingDirPath;

    beforeEach(async () => {
      workingDirPath = copyRepository();
      repo = await createGitRepository(workingDirPath);
      filePath = path.join(workingDirPath, "a.txt");
      newPath = path.join(workingDirPath, "new-path.txt");
    });

    it("reflects the status snapshot for modified and deleted paths", async () => {
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(filePath), false);

      fs.writeFileSync(filePath, "change");
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(filePath), true);

      fs.removeSync(filePath);
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(filePath), true);
    });

    it("returns false for a new (untracked) path", async () => {
      fs.writeFileSync(newPath, "new");
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(newPath), false);
    });
  });

  describe(".isPathNew(path)", () => {
    let filePath, newPath, workingDirPath;

    beforeEach(async () => {
      workingDirPath = copyRepository();
      repo = await createGitRepository(workingDirPath);
      filePath = path.join(workingDirPath, "a.txt");
      newPath = path.join(workingDirPath, "new-path.txt");
      fs.writeFileSync(newPath, "i'm new here");
    });

    it("returns true for an untracked path from the status snapshot", async () => {
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathNew(newPath), true);
      assert.equal(repo.isPathNew(filePath), false);
    });
  });

  describe(".checkoutHead(path)", () => {
    let filePath;

    beforeEach(async () => {
      const workingDirPath = copyRepository();
      lumine.project.setPaths([workingDirPath]);
      repo = await lumine.repositories.resolveForPath(workingDirPath);
      filePath = path.join(workingDirPath, "a.txt");
    });

    it("restores the contents of the path to the version at HEAD", async () => {
      fs.writeFileSync(filePath, "ch ch changes");
      assert.equal(await repo.checkoutHead(filePath), true);
      assert.equal(fs.readFileSync(filePath, "utf8"), "");
    });

    it("reports the path as unmodified after checkout", async () => {
      fs.writeFileSync(filePath, "ch ch changes");
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(filePath), true);

      await repo.checkoutHead(filePath);
      await repo.refreshStatusSnapshot();
      assert.equal(repo.isPathModified(filePath), false);
    });
  });

  describe(".checkoutHeadForEditor(editor)", () => {
    let filePath, editor;

    beforeEach(async () => {
      const workingDirPath = copyRepository();
      lumine.project.setPaths([workingDirPath]);
      repo = await lumine.repositories.resolveForPath(workingDirPath);
      filePath = path.join(workingDirPath, "a.txt");
      fs.writeFileSync(filePath, "ch ch changes");

      editor = await lumine.workspace.open(filePath);
    });

    it("restores the editor's file to the version at HEAD", async () => {
      await repo.checkoutHeadForEditor(editor);
      assert.equal(fs.readFileSync(filePath, "utf8"), "");
    });

    it("preserves unsaved edits when checkout fails", async (t) => {
      editor.setText("unsaved changes");
      const failure = new Error("Git index is locked");
      t.mock.method(
        repo,
        "checkoutHead",
        ((value) => () => {
          return Promise.reject(value);
        })(failure),
      );
      const reload = t.mock.method(editor.getBuffer(), "reload");
      await assert.rejects(
        repo.checkoutHeadForEditor(editor),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(failure),
      );
      assert.equal(editor.getText(), "unsaved changes");
      assert.ok(!(reload.mock.callCount() > 0));
    });

    it("preserves unsaved edits when no restore operation is available", async (t) => {
      editor.setText("unsaved changes");
      t.mock.method(
        repo,
        "checkoutHead",
        ((value) => () => {
          return Promise.resolve(value);
        })(false),
      );
      const reload = t.mock.method(editor.getBuffer(), "reload");
      assert.equal(await repo.checkoutHeadForEditor(editor), false);
      assert.equal(editor.getText(), "unsaved changes");
      assert.ok(!(reload.mock.callCount() > 0));
    });
  });

  describe(".destroy()", () => {
    it("throws an exception when any method is called after it is called", async () => {
      repo = await createGitRepository(
        path.join(__dirname, "../../spec", "fixtures", "git", "master.git"),
      );
      repo.destroy();
      assert.throws(() => repo.getShortHead());
    });
  });

  describe(".getDirectoryStatusSummary(path)", () => {
    let directoryPath, filePath, workingDirectory;

    beforeEach(async () => {
      workingDirectory = copyRepository();
      repo = await createGitRepository(workingDirectory);
      directoryPath = path.join(workingDirectory, "fresh-dir");
      filePath = path.join(directoryPath, "new.txt");
    });

    it("aggregates the status of the files inside the directory from the snapshot", async () => {
      await repo.refreshStatusSnapshot();
      assert.equal(repo.getDirectoryStatusSummary(directoryPath), null);

      fs.mkdirSync(directoryPath);
      fs.writeFileSync(filePath, "abc");
      await repo.refreshStatusSnapshot();
      assert.equal(repo.getDirectoryStatusSummary(directoryPath).added, true);
    });
  });

  describe(".refreshStatusSnapshot()", () => {
    let output, statusSnapshotProvider, workingDirectory;

    beforeEach(async (t) => {
      workingDirectory = copyRepository();
      output = ["# branch.oid abc123", "# branch.head main", "? new file.txt", ""].join("\0");
      statusSnapshotProvider = {
        getStatus: t.mock.fn(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(workingDirectory, {
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("caches immutable entries and only emits semantic changes", async (t) => {
      const changeHandler = t.mock.fn();
      repo.onDidChangeStatusSnapshot(changeHandler);

      const firstSnapshot = await repo.refreshStatusSnapshot();
      const secondSnapshot = await repo.refreshStatusSnapshot();

      assert.equal(firstSnapshot.initialized, true);
      assert.equal(firstSnapshot.generation, 1);
      assert.equal(secondSnapshot, firstSnapshot);
      assert.equal(changeHandler.mock.callCount(), 1);
      assert.equal(repo.getStatusEntry("new file.txt"), firstSnapshot.files[0]);
      assert.equal(
        repo.getStatusEntry(path.join(workingDirectory, "new file.txt")),
        firstSnapshot.files[0],
      );

      output = "# branch.oid abc123\0# branch.head main\0";
      const cleanSnapshot = await repo.refreshStatusSnapshot();
      assert.equal(cleanSnapshot.generation, 2);
      assert.deepEqual(cleanSnapshot.files, []);
      assert.equal(repo.getStatusEntry("new file.txt"), null);
      assert.equal(changeHandler.mock.callCount(), 2);
    });

    it("uses an owned cancellation signal and forwards ignored-file options", async () => {
      const controller = new AbortController();
      const snapshot = await repo.refreshStatusSnapshot({
        includeIgnored: true,
        signal: controller.signal,
      });

      assert.equal(snapshot.includesIgnored, true);
      const [statusPath, statusOptions] = statusSnapshotProvider.getStatus.mock.calls[0].arguments;
      assert.equal(statusPath, repo.getWorkingDirectory());
      assert.equal(statusOptions.includeIgnored, true);
      assert.notEqual(statusOptions.signal, controller.signal);
      assert.equal(statusOptions.signal.aborted, false);
    });

    it("resolves ignore state from the snapshot's ignored entries", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "! secret.key",
        "! node_modules/",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();

      assert.equal(repo.isPathIgnoredCached(path.join(workingDirectory, "secret.key")), true);
      assert.equal(
        repo.isPathIgnoredCached(path.join(workingDirectory, "node_modules", "foo.js")),
        true,
      );
      assert.equal(repo.isPathIgnoredCached(path.join(workingDirectory, "node_modules")), true);
      assert.equal(repo.isPathIgnoredCached(path.join(workingDirectory, "src", "index.js")), false);
    });

    it("coalesces concurrent refreshes into one flight and one trailing run", async () => {
      const resolvers = [];
      statusSnapshotProvider.getStatus.mock.mockImplementation(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshStatusSnapshot();
      await Promise.resolve();
      const trailingA = repo.refreshStatusSnapshot();
      const trailingB = repo.refreshStatusSnapshot();
      // Requests during the flight join one queued trailing run; nothing else
      // spawns.
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);

      resolvers[0]("# branch.oid older\0# branch.head main\0? older.txt\0");
      const flightSnapshot = await flight;
      assert.equal(flightSnapshot.files[0].path, "older.txt");

      // The trailing run started only after the flight settled, so it captures
      // state changed while the flight was already running.
      await flushMicrotasks();
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 2);
      resolvers[1]("# branch.oid newest\0# branch.head main\0? newest.txt\0");
      const trailingSnapshot = await trailingA;
      assert.equal(await trailingB, trailingSnapshot);
      assert.equal(trailingSnapshot.files[0].path, "newest.txt");
      assert.equal(repo.getStatusSnapshot(), trailingSnapshot);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 2);
    });

    it("merges trailing options from every coalesced requester", async () => {
      const optionsSeen = [];
      const resolvers = [];
      statusSnapshotProvider.getStatus.mock.mockImplementation((workingDir, statusOptions) => {
        optionsSeen.push(statusOptions);
        return new Promise((resolve) => resolvers.push(resolve));
      });

      const flight = repo.refreshStatusSnapshot({ includeIgnored: false });
      await Promise.resolve();
      const trailingController = new AbortController();
      const trailingA = repo.refreshStatusSnapshot({
        includeIgnored: false,
        signal: trailingController.signal,
      });
      const trailingB = repo.refreshStatusSnapshot({ priority: "interactive" });

      resolvers[0](output);
      await flight;
      await flushMicrotasks();
      resolvers[1](output);
      await Promise.all([trailingA, trailingB]);

      assert.equal(optionsSeen[0].includeIgnored, false);
      // One requester wanted ignored entries (the default) and interactive
      // priority, so the shared trailing run honors both. It owns a signal that
      // no individual requester can abort while another waiter remains.
      assert.equal(optionsSeen[1].includeIgnored, true);
      assert.equal(optionsSeen[1].priority, "interactive");
      assert.equal(optionsSeen[1].signal.aborted, false);
    });

    it("rejects one aborted waiter without cancelling shared work", async () => {
      const controller = new AbortController();
      const resolvers = [];
      const signals = [];
      statusSnapshotProvider.getStatus.mock.mockImplementation((workingDir, statusOptions) => {
        signals.push(statusOptions.signal);
        return new Promise((resolve) => resolvers.push(resolve));
      });

      const aborted = repo.refreshStatusSnapshot({ signal: controller.signal });
      const shared = repo.refreshStatusSnapshot();
      await Promise.resolve();
      controller.abort();

      await assert.rejects(
        aborted,
        (error) => error instanceof Error && /aborted/.test(error.message),
      );
      assert.equal(signals[0].aborted, false);
      resolvers[0](output);
      assert.equal((await shared).initialized, true);
    });

    it("cancels worker work when its only waiter aborts", async () => {
      const controller = new AbortController();
      let ownedSignal;
      statusSnapshotProvider.getStatus.mock.mockImplementation((workingDir, statusOptions) => {
        ownedSignal = statusOptions.signal;
        return new Promise((resolve, reject) => {
          ownedSignal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("worker aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      });

      const pending = repo.refreshStatusSnapshot({ signal: controller.signal });
      await Promise.resolve();
      controller.abort();

      await assert.rejects(
        pending,
        (error) => error instanceof Error && /aborted/.test(error.message),
      );
      assert.equal(ownedSignal.aborted, true);
    });

    it("does not start a trailing refresh after its only waiter aborts", async () => {
      const controller = new AbortController();
      const resolvers = [];
      statusSnapshotProvider.getStatus.mock.mockImplementation(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshStatusSnapshot();
      await Promise.resolve();
      const trailing = repo.refreshStatusSnapshot({ signal: controller.signal });
      controller.abort();

      await assert.rejects(
        trailing,
        (error) => error instanceof Error && /aborted/.test(error.message),
      );
      resolvers[0](output);
      await flight;
      for (let index = 0; index < 3; index++) await Promise.resolve();
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("aborts in-flight snapshot work when destroyed", async () => {
      let ownedSignal;
      statusSnapshotProvider.getStatus.mock.mockImplementation((workingDir, statusOptions) => {
        ownedSignal = statusOptions.signal;
        return new Promise(() => {});
      });

      const pending = repo.refreshStatusSnapshot();
      await Promise.resolve();
      repo.destroy();

      assert.equal(ownedSignal.aborted, true);
      await assert.rejects(
        pending,
        (error) => error instanceof Error && /aborted/.test(error.message),
      );
    });
  });

  describe("status snapshot scheduling", () => {
    let output, statusSnapshotProvider;

    // The spec clock is fake: advanceClock() fires the debounce timer, then a
    // few microtask turns let the provider promise settle.
    const runScheduler = async () => {
      clock.tick(1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    beforeEach(async (t) => {
      output = "# branch.oid abc123\0# branch.head main\0? new.txt\0";
      statusSnapshotProvider = {
        getStatus: t.mock.fn(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(copyRepository(), {
        statusSnapshotDebounceMs: 0,
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("loads the snapshot when the first subscriber attaches", async () => {
      assert.equal(repo.getStatusSnapshot().initialized, false);

      const snapshotPromise = new Promise((resolve) => repo.onDidChangeStatusSnapshot(resolve));
      await runScheduler();

      const snapshot = await snapshotPromise;
      assert.equal(snapshot.initialized, true);
      assert.equal(repo.getStatusSnapshot(), snapshot);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("coalesces refresh triggers within the debounce window", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      repo.onDidChangeStatusSnapshot(() => {});
      repo.scheduleStatusSnapshotRefresh();
      repo.scheduleStatusSnapshotRefresh();

      await runScheduler();
      await runScheduler();

      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("does not refresh a maintained snapshot for each additional subscriber", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      for (let index = 0; index < 20; index++) repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("lets a manual refresh fulfill the pending background refresh", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await repo.refreshStatusSnapshot();
      await runScheduler();

      assert.equal(repo.snapshotRefreshTimer, null);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("keeps background interest when the absorbing manual caller aborts", async () => {
      let resolveStatus;
      let ownedSignal;
      statusSnapshotProvider.getStatus.mock.mockImplementation((_workingDir, options) => {
        ownedSignal = options.signal;
        return new Promise((resolve) => (resolveStatus = resolve));
      });
      const changed = new Promise((resolve) => repo.onDidChangeStatusSnapshot(resolve));
      const controller = new AbortController();
      const manual = repo.refreshStatusSnapshot({ signal: controller.signal });
      await Promise.resolve();
      controller.abort();

      await assert.rejects(
        manual,
        (error) => error instanceof Error && /aborted/.test(error.message),
      );
      assert.equal(ownedSignal.aborted, false);
      resolveStatus(output);
      assert.equal((await changed).initialized, true);
      await runScheduler();
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("cancels the pending load when its last subscriber leaves", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      subscription.dispose();
      await runScheduler();

      assert.equal(repo.snapshotRefreshTimer, null);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 0);
      assert.equal((await repo.refreshStatusSnapshot()).initialized, true);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("does not spawn a status subprocess without subscribers", async () => {
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 0);
    });

    it("refreshes again when scheduled while a subscriber exists", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      output = "# branch.oid def456\0# branch.head main\0? other.txt\0";
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      assert.equal(repo.getStatusSnapshot().files[0].path, "other.txt");
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 2);
    });

    it("stops scheduling after the last subscriber is disposed", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      subscription.dispose();
      subscription.dispose();
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("refreshes on resubscription so a returning consumer never sees stale state", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();
      subscription.dispose();

      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 2);
    });

    it("shares one in-flight load between concurrent ensureStatusSnapshot callers", async () => {
      const resolvers = [];
      statusSnapshotProvider.getStatus.mock.mockImplementation(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const firstEnsure = repo.ensureStatusSnapshot();
      const secondEnsure = repo.ensureStatusSnapshot();
      await Promise.resolve();
      resolvers[0](output);

      const snapshot = await firstEnsure;
      assert.equal(await secondEnsure, snapshot);
      assert.equal(snapshot.initialized, true);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);

      assert.equal(await repo.ensureStatusSnapshot(), snapshot);
      assert.equal(statusSnapshotProvider.getStatus.mock.callCount(), 1);
    });

    it("survives destruction while a refresh is scheduled or in flight", async () => {
      statusSnapshotProvider.getStatus.mock.mockImplementation(() => new Promise(() => {}));
      repo.onDidChangeStatusSnapshot(() => {});
      repo.destroy();
      await runScheduler();

      const scheduled = await createGitRepository(copyRepository(), {
        statusSnapshotDebounceMs: 1000,
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
      scheduled.onDidChangeStatusSnapshot(() => {});
      scheduled.destroy();
      assert.equal(scheduled.snapshotRefreshTimer, null);
    });
  });

  describe("refs snapshot scheduling", () => {
    let refsOutputs, refsSnapshotProvider;

    const runScheduler = async () => {
      clock.tick(1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    const makeOutputs = (branch) => ({
      forEachRef: snapshotRefRecord([
        `refs/heads/${branch}`,
        branch,
        "aaaa",
        "commit",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "*",
        "",
      ]),
      remotes: "",
      worktrees: "",
      symbolicHead: `refs/heads/${branch}\n`,
      headOid: "aaaa\n",
    });

    beforeEach(async (t) => {
      refsOutputs = makeOutputs("main");
      refsSnapshotProvider = {
        getRefs: t.mock.fn(() => Promise.resolve(refsOutputs)),
      };
      repo = await createGitRepository(copyRepository(), {
        refsSnapshotDebounceMs: 0,
        gitHostClient: snapshotClient({ refsSnapshotProvider }),
      });
    });

    it("loads the refs snapshot when the first subscriber attaches", async () => {
      assert.equal(repo.getRefsSnapshot().initialized, false);

      const snapshotPromise = new Promise((resolve) => repo.onDidChangeRefsSnapshot(resolve));
      await runScheduler();

      const snapshot = await snapshotPromise;
      assert.equal(snapshot.initialized, true);
      assert.equal(snapshot.head.name, "main");
      assert.equal(snapshot.branches[0].isHead, true);
      assert.equal(repo.getRefsSnapshot(), snapshot);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
    });

    it("does not refresh maintained refs for each additional subscriber", async () => {
      repo.onDidChangeRefsSnapshot(() => {});
      await runScheduler();

      for (let index = 0; index < 20; index++) repo.onDidChangeRefsSnapshot(() => {});
      await runScheduler();

      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
    });

    it("lets a manual refs refresh fulfill the pending background refresh", async () => {
      repo.onDidChangeRefsSnapshot(() => {});
      await repo.refreshRefsSnapshot();
      await runScheduler();

      assert.equal(repo.snapshotRefreshTimer, null);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
    });

    it("cancels the pending refs load when its last subscriber leaves", async () => {
      const subscription = repo.onDidChangeRefsSnapshot(() => {});
      subscription.dispose();
      await runScheduler();

      assert.equal(repo.snapshotRefreshTimer, null);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 0);
      assert.equal((await repo.refreshRefsSnapshot()).initialized, true);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
    });

    it("does not emit when the raw outputs are unchanged", async (t) => {
      const changeHandler = t.mock.fn();
      repo.onDidChangeRefsSnapshot(changeHandler);
      await runScheduler();

      const firstSnapshot = await repo.refreshRefsSnapshot();
      assert.equal(await repo.refreshRefsSnapshot(), firstSnapshot);
      assert.equal(changeHandler.mock.callCount(), 1);

      refsOutputs = makeOutputs("feature");
      const secondSnapshot = await repo.refreshRefsSnapshot();
      assert.equal(secondSnapshot.generation, 2);
      assert.equal(secondSnapshot.head.name, "feature");
      assert.equal(changeHandler.mock.callCount(), 2);
    });

    it("coalesces concurrent refs refreshes into one flight and one trailing run", async () => {
      const resolvers = [];
      refsSnapshotProvider.getRefs.mock.mockImplementation(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshRefsSnapshot();
      await Promise.resolve();
      const trailingA = repo.refreshRefsSnapshot();
      const trailingB = repo.refreshRefsSnapshot();
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);

      resolvers[0](makeOutputs("older"));
      const flightSnapshot = await flight;
      assert.equal(flightSnapshot.head.name, "older");

      // The trailing run starts after the flight settles and captures the
      // newer state; both piggybacked requesters share it.
      await flushMicrotasks();
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 2);
      resolvers[1](makeOutputs("newest"));
      const trailingSnapshot = await trailingA;
      assert.equal(await trailingB, trailingSnapshot);
      assert.equal(repo.getRefsSnapshot().head.name, "newest");
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 2);
    });

    it("refreshes refs again when scheduled while a subscriber exists", async () => {
      let resolveChange;
      repo.onDidChangeRefsSnapshot((snapshot) => {
        resolveChange?.(snapshot);
        resolveChange = null;
      });
      const nextChange = () => new Promise((resolve) => (resolveChange = resolve));

      const initialChange = nextChange();
      clock.tick(1);
      await initialChange;

      refsOutputs = makeOutputs("switched");
      const switchedChange = nextChange();
      repo.scheduleRefsSnapshotRefresh();
      clock.tick(1);
      await switchedChange;

      assert.equal(repo.getRefsSnapshot().head.name, "switched");
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 2);
    });

    it("shares one in-flight load between concurrent ensureRefsSnapshot callers", async () => {
      const resolvers = [];
      refsSnapshotProvider.getRefs.mock.mockImplementation(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const firstEnsure = repo.ensureRefsSnapshot();
      const secondEnsure = repo.ensureRefsSnapshot();
      await Promise.resolve();
      resolvers[0](refsOutputs);

      const snapshot = await firstEnsure;
      assert.equal(await secondEnsure, snapshot);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
      assert.equal(await repo.ensureRefsSnapshot(), snapshot);
      assert.equal(refsSnapshotProvider.getRefs.mock.callCount(), 1);
    });

    it("clears the pending refresh timer on destroy", async () => {
      const scheduled = await createGitRepository(copyRepository(), {
        refsSnapshotDebounceMs: 1000,
        gitHostClient: snapshotClient({ refsSnapshotProvider }),
      });
      scheduled.onDidChangeRefsSnapshot(() => {});
      scheduled.destroy();
      assert.equal(scheduled.snapshotRefreshTimer, null);
    });
  });

  describe("ref reads backed by the refs snapshot", () => {
    let repoWithRefs;

    beforeEach(async () => {
      const forEachRef = [
        // main branch, tracking origin/main, 2 ahead and 1 behind, is HEAD
        snapshotRefRecord([
          "refs/heads/main",
          "main",
          "aaaa1111",
          "commit",
          "",
          "refs/remotes/origin/main",
          "origin/main",
          "ahead 2, behind 1",
          "",
          "",
          "",
          "*",
          "",
        ]),
        snapshotRefRecord(["refs/remotes/origin/main", "origin/main", "bbbb2222", "commit"]),
        snapshotRefRecord(["refs/tags/v1", "v1", "cccc3333", "commit"]),
      ].join("\n");
      const refsSnapshotProvider = {
        getRefs: () =>
          Promise.resolve({
            forEachRef,
            remotes:
              "origin\thttps://github.com/some-user/some-repo.git (fetch)\n" +
              "origin\thttps://github.com/some-user/some-repo.git (push)",
            worktrees: "",
            symbolicHead: "refs/heads/main\n",
            headOid: "aaaa1111\n",
          }),
      };
      repoWithRefs = await createGitRepository(copyRepository(), {
        gitHostClient: snapshotClient({ refsSnapshotProvider }),
      });
      await repoWithRefs.refreshRefsSnapshot();
    });

    afterEach(() => {
      if (repoWithRefs && !repoWithRefs.isDestroyed()) repoWithRefs.destroy();
    });

    it("resolves reference targets from the refs snapshot", () => {
      assert.equal(repoWithRefs.getReferenceTarget("HEAD"), "aaaa1111");
      assert.equal(repoWithRefs.getReferenceTarget("refs/heads/main"), "aaaa1111");
      assert.equal(repoWithRefs.getReferenceTarget("refs/remotes/origin/main"), "bbbb2222");
      assert.equal(repoWithRefs.getReferenceTarget("refs/tags/v1"), "cccc3333");
      assert.equal(repoWithRefs.hasBranch("main"), true);
    });

    it("lists references from the snapshot", () => {
      assert.deepEqual(repoWithRefs.getReferences(), {
        heads: ["refs/heads/main"],
        remotes: ["refs/remotes/origin/main"],
        tags: ["refs/tags/v1"],
      });
    });

    it("reads the upstream branch and ahead/behind counts from the snapshot", () => {
      assert.equal(repoWithRefs.getUpstreamBranch(), "refs/remotes/origin/main");
      assert.deepEqual(repoWithRefs.getAheadBehindCount("main"), { ahead: 2, behind: 1 });
      assert.deepEqual(repoWithRefs.getCachedUpstreamAheadBehindCount(), { ahead: 2, behind: 1 });
    });

    it("reads the origin URL from the snapshot remotes", () => {
      assert.equal(repoWithRefs.getOriginURL(), "https://github.com/some-user/some-repo.git");
    });
  });

  describe("status summaries", () => {
    let output, statusSnapshotProvider, workingDirectory;

    beforeEach(async (t) => {
      workingDirectory = copyRepository();
      output = "# branch.oid abc123\0# branch.head main\0";
      statusSnapshotProvider = {
        getStatus: t.mock.fn(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(workingDirectory, {
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("returns null for every query before the snapshot loads", () => {
      assert.equal(repo.getPathStatusSummary(path.join(workingDirectory, "a.txt")), null);
      assert.equal(repo.getDirectoryStatusSummary(workingDirectory), null);
    });

    it("preserves staged and unstaged flags in file and directory summaries", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "1 M. N... 100644 100644 100644 aaa bbb staged/edited.txt",
        "1 A. N... 000000 100644 100644 000 bbb staged/new.txt",
        "1 .M N... 100644 100644 100644 aaa bbb unstaged/edited.txt",
        "1 MM N... 100644 100644 100644 aaa bbb mixed/edited.txt",
        "? untracked/new.txt",
        "! ignored/cache.txt",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();
      for (const [name, staged, unstaged] of [
        ["staged/edited.txt", true, false],
        ["staged/new.txt", true, false],
        ["unstaged/edited.txt", false, true],
        ["mixed/edited.txt", true, true],
        ["untracked/new.txt", false, true],
      ]) {
        assert.partialDeepStrictEqual(repo.getPathStatusSummary(name), { staged, unstaged });
        assert.partialDeepStrictEqual(repo.getDirectoryStatusSummary(path.dirname(name)), {
          staged,
          unstaged,
        });
      }
      assert.partialDeepStrictEqual(repo.getDirectoryStatusSummary(workingDirectory), {
        staged: true,
        unstaged: true,
      });
      assert.equal(repo.getDirectoryStatusSummary("ignored"), null);
    });

    it("pins the snapshot classification to the public modified-beats-added order", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "1 .M N... 100644 100644 100644 aaa bbb modified.txt",
        "1 A. N... 000000 100644 100644 000 bbb added.txt",
        "1 AM N... 000000 100644 100644 000 bbb added-modified.txt",
        "1 .D N... 100644 100644 000000 aaa bbb deleted.txt",
        "2 R. N... 100644 100644 100644 aaa bbb R100 renamed.txt",
        "old-name.txt",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflicted.txt",
        "? untracked.txt",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();

      const summaryOf = (name) => repo.getPathStatusSummary(name);
      assert.partialDeepStrictEqual(summaryOf("modified.txt"), {
        source: "snapshot",
        modified: true,
        added: false,
      });
      assert.partialDeepStrictEqual(summaryOf("added.txt"), { added: true, modified: false });
      assert.partialDeepStrictEqual(summaryOf("added-modified.txt"), {
        modified: true,
        added: false,
      });
      assert.partialDeepStrictEqual(summaryOf("deleted.txt"), { modified: true });
      assert.partialDeepStrictEqual(summaryOf("renamed.txt"), { modified: true, renamed: true });
      assert.partialDeepStrictEqual(summaryOf("conflicted.txt"), {
        conflicted: true,
        modified: false,
        added: false,
      });
      assert.partialDeepStrictEqual(summaryOf("untracked.txt"), { added: true, modified: false });
      assert.equal(summaryOf("absent.txt"), null);
    });

    it("aggregates directory status from the snapshot in one pass", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "1 .M N... 100644 100644 100644 aaa bbb src/a.txt",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/deep/c.txt",
        "? src/deep/new.txt",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();

      const deep = repo.getDirectoryStatusSummary(path.join(workingDirectory, "src", "deep"));
      assert.equal(deep.source, "snapshot");
      assert.equal(deep.conflicted, true);
      assert.equal(deep.added, true);
      assert.equal(deep.modified, false);

      const src = repo.getDirectoryStatusSummary(path.join(workingDirectory, "src"));
      assert.equal(src.conflicted, true);
      assert.equal(src.modified, true);
      assert.equal(src.added, true);

      const root = repo.getDirectoryStatusSummary(workingDirectory);
      assert.equal(root.source, "snapshot");
      assert.equal(root.conflicted, true);

      assert.equal(repo.getDirectoryStatusSummary(path.join(workingDirectory, "dir")), null);
    });

    it("rebuilds the aggregates when a newer snapshot arrives", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "1 .M N... 100644 100644 100644 aaa bbb src/a.txt",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();
      assert.equal(repo.getDirectoryStatusSummary(workingDirectory).modified, true);

      output = "# branch.oid abc123\0# branch.head main\0";
      await repo.refreshStatusSnapshot();
      assert.equal(repo.getDirectoryStatusSummary(workingDirectory), null);
    });
  });

  describe("buffer events", () => {
    let editor, repository;

    beforeEach(async () => {
      lumine.project.setPaths([copyRepository()]);
      editor = await lumine.workspace.open("other.txt");
      repository = await lumine.repositories.resolveForPath(editor.getPath());
      await waitForBufferOwner(lumine.repositories, editor.getBuffer(), repository);
    });

    it("schedules a status snapshot refresh when a buffer is saved", async (t) => {
      editor.insertNewline();
      const refresh = t.mock.method(repository, "scheduleStatusSnapshotRefresh", () => {});
      await editor.save();
      assert.ok(refresh.mock.callCount() > 0);
    });

    it("schedules a status snapshot refresh when a buffer is reloaded", async (t) => {
      fs.writeFileSync(editor.getPath(), "changed");
      const refresh = t.mock.method(repository, "scheduleStatusSnapshotRefresh", () => {});
      await editor.getBuffer().reload();
      assert.ok(refresh.mock.callCount() > 0);
    });

    it("schedules a status snapshot refresh when a buffer's path changes", async (t) => {
      const buffer = editor.getBuffer();
      const registry = lumine.repositories;
      const refresh = t.mock.method(repository, "scheduleStatusSnapshotRefresh", () => {});
      const owner = registry.bufferOwners.get(buffer);
      assert.equal(owner.entry.repository, repository);
      buffer.setPath(path.join(repository.getWorkingDirectory(), "renamed-buffer.txt"));
      await waitForBufferOwner(registry, buffer, repository);
      assert.equal(owner.entry.repository, repository);
      assert.equal(owner.resolvingGeneration, null);
      assert.equal(owner.refreshGeneration, null);
      assert.ok(refresh.mock.callCount() > 0);
    });

    // The registry routes a buffer event only to its current owner; one save
    // must not fan out to every registered repository.
    it("does not schedule a refresh when a saved buffer is outside the repository", async (t) => {
      const outsidePath = path.join(temp.mkdirSync("outside-any-repo"), "stray.txt");
      fs.writeFileSync(outsidePath, "elsewhere");
      const outsideEditor = await lumine.workspace.open(outsidePath);
      await waitForBufferOwner(lumine.repositories, outsideEditor.getBuffer(), null);

      outsideEditor.insertNewline();
      const refresh = t.mock.method(repository, "scheduleStatusSnapshotRefresh", () => {});
      await outsideEditor.save();
      assert.ok(!(refresh.mock.callCount() > 0));
    });

    it("stops listening to the buffer when the repository is destroyed (regression)", () => {
      repository.destroy();
      assert.doesNotThrow(() => editor.save());
    });
  });

  describe("when a project is deserialized", () => {
    let buffer, project2, repositoryRegistry2;

    afterEach(() => {
      if (project2) project2.destroy();
      if (repositoryRegistry2) repositoryRegistry2.destroy();
    });

    it("tracks all serialized buffers through the repository registry", async (t) => {
      lumine.project.setPaths([copyRepository()]);

      await lumine.workspace.open("file.txt");

      repositoryRegistry2 = new RepositoryRegistry({
        config: lumine.config,
        notificationManager: lumine.notifications,
      });
      project2 = new Project({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
        applicationDelegate: lumine.applicationDelegate,
        repositoryRegistry: repositoryRegistry2,
      });
      await project2.deserialize(lumine.project.serialize({ isUnloading: false }));

      buffer = project2.getBuffers()[0];
      buffer.append("changes");

      const repository = await repositoryRegistry2.resolveForPath(buffer.getPath());
      await waitForBufferOwner(repositoryRegistry2, buffer, repository);
      const refresh = t.mock.method(repository, "scheduleStatusSnapshotRefresh", () => {});
      await buffer.save();

      assert.ok(refresh.mock.callCount() > 0);
    });
  });
});

function copyRepository() {
  const workingDirPath = temp.mkdirSync("lumine-spec-git");
  fs.copySync(path.join(__dirname, "../../spec", "fixtures", "git", "working-dir"), workingDirPath);
  fs.renameSync(path.join(workingDirPath, "git.git"), path.join(workingDirPath, ".git"));
  return workingDirPath;
}
