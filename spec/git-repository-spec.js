const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const CoreGitRepository = require("../src/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../src/git-repository-descriptor");
const Project = require("../src/project");
const RepositoryRegistry = require("../src/repository-registry");
const { parseRefsSnapshot } = require("../src/repository-refs-snapshot");
const { parseStatusSnapshot } = require("../src/repository-status-snapshot");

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
  expect(registry.bufferOwners.get(buffer).entry?.repository || null).toBe(repository);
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
      expect(await CoreGitRepository.open(path.join(temp.dir, "nogit.txt"))).toBeNull();
    });

    it("discovers repositories without synchronous filesystem calls", async () => {
      const workingDirectory = copyRepository();
      const realpathSync = spyOn(fs.realpathSync, "native").and.callThrough();

      repo = await CoreGitRepository.open(path.join(workingDirectory, "a.txt"));

      expect(repo).not.toBeNull();
      expect(realpathSync).not.toHaveBeenCalled();
    });
  });

  describe("new GitRepository(descriptor)", () => {
    it("requires an already-discovered descriptor", () => {
      expect(() => new CoreGitRepository(null)).toThrowError(TypeError, /descriptor/);
    });
  });

  describe(".getPath()", () => {
    it("returns the repository path for a .git directory path with a directory", async () => {
      repo = await createGitRepository(
        path.join(__dirname, "fixtures", "git", "master.git", "objects"),
      );
      expect(repo.getPath()).toBe(path.join(__dirname, "fixtures", "git", "master.git"));
    });

    it("returns the repository path for a repository path", async () => {
      repo = await createGitRepository(path.join(__dirname, "fixtures", "git", "master.git"));
      expect(repo.getPath()).toBe(path.join(__dirname, "fixtures", "git", "master.git"));
    });
  });

  describe(".relativize(path) and .getWorkingDirectory()", () => {
    it("relativizes paths in, at, and outside the working directory", async () => {
      const workingDirectory = copyRepository();
      repo = await createGitRepository(workingDirectory);

      expect(repo.getWorkingDirectory()).toBeTruthy();
      expect(repo.relativize(path.join(workingDirectory, "a.txt"))).toBe("a.txt");
      expect(repo.relativize(path.join(workingDirectory, "dir", "b.txt"))).toBe("dir/b.txt");
      expect(repo.relativize(path.join(workingDirectory, "does-not-exist.txt"))).toBe(
        "does-not-exist.txt",
      );
      expect(repo.relativize(workingDirectory)).toBe("");
      expect(repo.relativize("")).toBe("");
    });

    it("performs cached path queries without filesystem access", async () => {
      const workingDirectory = copyRepository();
      repo = await createGitRepository(workingDirectory);
      const realpathSync = spyOn(fs.realpathSync, "native").and.callThrough();

      for (let index = 0; index < 1000; index++) {
        repo.relativize(path.join(workingDirectory, "src", `file-${index}.js`));
      }

      expect(realpathSync).not.toHaveBeenCalled();
    });

    it("routes paths inside a bare repository through its Git directory", async () => {
      const bareDirectory = temp.mkdirSync("bare-routing-repository-");
      fs.copySync(path.join(__dirname, "fixtures", "git", "master.git"), bareDirectory);
      fs.writeFileSync(path.join(bareDirectory, "config"), "[core]\n\tbare = true\n");
      const aliasPath = path.join(temp.mkdirSync("bare-routing-alias-parent-"), "bare-link");
      fs.symlinkSync(bareDirectory, aliasPath, process.platform === "win32" ? "junction" : "dir");
      repo = await createGitRepository(path.join(aliasPath, "objects"));

      const barePath = path.normalize(fs.realpathSync.native(bareDirectory));
      const routingPaths = repo.getWorkingDirectoryAliases().map((alias) => path.normalize(alias));
      expect(repo.getWorkingDirectory()).toBeNull();
      expect(path.normalize(repo.getPath())).toBe(barePath);
      expect(routingPaths).toContain(barePath);
      expect(repo.relativize(path.join(aliasPath, "objects"))).toBe("objects");
    });
  });

  describe(".isPathIgnored(path)", () => {
    it("reads ignored paths from the status snapshot", async () => {
      const workingDirectory = copyRepository();
      fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "ignored.txt\n");
      fs.writeFileSync(path.join(workingDirectory, "ignored.txt"), "secret");
      repo = await createGitRepository(workingDirectory);
      await repo.refreshStatusSnapshot();

      expect(repo.isPathIgnored(path.join(workingDirectory, "ignored.txt"))).toBe(true);
      expect(repo.isPathIgnored(path.join(workingDirectory, "a.txt"))).toBe(false);
    });

    it("returns false before the status snapshot has loaded", async () => {
      repo = await createGitRepository(copyRepository());
      expect(repo.isPathIgnored("a.txt")).toBe(false);
    });
  });

  it("checks current ignore rules in one read and leaves the status cache lazy", async () => {
    const workingDirectory = copyRepository();
    const ignored = path.join(workingDirectory, "hidden.build");
    const visible = path.join(workingDirectory, "visible.build");
    const tracked = path.join(workingDirectory, "a.txt");
    fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "*.build\n!visible.build\na.txt\n");
    repo = await createGitRepository(workingDirectory);
    expect(await repo.checkIgnoredPaths([ignored, visible, tracked])).toEqual([ignored, tracked]);
    expect(repo.getStatusSnapshot().initialized).toBe(false);

    fs.writeFileSync(path.join(workingDirectory, ".gitignore"), "visible.build\n");
    expect(await repo.checkIgnoredPaths([ignored, visible])).toEqual([visible]);
    expect(repo.getStatusSnapshot().initialized).toBe(false);
  });

  it("reports only changed status paths, directory aggregates and ignore prefixes", async () => {
    const workingDirectory = copyRepository();
    let output = "? left/a.txt\0? right/b.txt\0! old-cache/\0! quiet.log\0";
    repo = await createGitRepository(workingDirectory, {
      gitHostClient: snapshotClient({ statusSnapshotProvider: { getStatus: () => output } }),
    });
    const listener = jasmine.createSpy("status change");
    const subscription = repo.onDidChangeStatusPaths(listener);
    try {
      await repo.refreshStatusSnapshot();
      expect(listener.calls.mostRecent().args[0].reset).toBe(true);
      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "old-cache", "a.txt"))).toBe(
        true,
      );
      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "old-cache-other"))).toBe(false);

      output = "? left/c.txt\0? right/b.txt\0! new-cache/\0! quiet.log\0";
      await repo.refreshStatusSnapshot();
      const change = listener.calls.mostRecent().args[0];
      expect(change.reset).toBe(false);
      expect(change.files.slice().sort()).toEqual(["left/a.txt", "left/c.txt"]);
      expect(change.directories).toEqual([]);
      expect(change.ignoredFiles).toEqual([]);
      expect(change.ignoredDirectories.slice().sort()).toEqual(["new-cache", "old-cache"]);
      expect(Object.isFrozen(change.files)).toBe(true);
      expect(repo.getStatusPathKey(path.join(workingDirectory, "left", "c.txt"))).toBe(
        "left/c.txt",
      );

      output = "? right/b.txt\0! new-cache/\0";
      await repo.refreshStatusSnapshot();
      expect(listener.calls.mostRecent().args[0].directories).toEqual(["left"]);
      expect(listener.calls.mostRecent().args[0].ignoredFiles).toEqual(["quiet.log"]);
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
      expect(repo.isPathModified(filePath)).toBe(false);

      fs.writeFileSync(filePath, "change");
      await repo.refreshStatusSnapshot();
      expect(repo.isPathModified(filePath)).toBe(true);

      fs.removeSync(filePath);
      await repo.refreshStatusSnapshot();
      expect(repo.isPathModified(filePath)).toBe(true);
    });

    it("returns false for a new (untracked) path", async () => {
      fs.writeFileSync(newPath, "new");
      await repo.refreshStatusSnapshot();
      expect(repo.isPathModified(newPath)).toBe(false);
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
      expect(repo.isPathNew(newPath)).toBe(true);
      expect(repo.isPathNew(filePath)).toBe(false);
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
      expect(await repo.checkoutHead(filePath)).toBe(true);
      expect(fs.readFileSync(filePath, "utf8")).toBe("");
    });

    it("reports the path as unmodified after checkout", async () => {
      fs.writeFileSync(filePath, "ch ch changes");
      await repo.refreshStatusSnapshot();
      expect(repo.isPathModified(filePath)).toBe(true);

      await repo.checkoutHead(filePath);
      await repo.refreshStatusSnapshot();
      expect(repo.isPathModified(filePath)).toBe(false);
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
      expect(fs.readFileSync(filePath, "utf8")).toBe("");
    });

    it("preserves unsaved edits when checkout fails", async () => {
      editor.setText("unsaved changes");
      const failure = new Error("Git index is locked");
      spyOn(repo, "checkoutHead").and.rejectWith(failure);
      const reload = spyOn(editor.getBuffer(), "reload").and.callThrough();
      await expectAsync(repo.checkoutHeadForEditor(editor)).toBeRejectedWith(failure);
      expect(editor.getText()).toBe("unsaved changes");
      expect(reload).not.toHaveBeenCalled();
    });

    it("preserves unsaved edits when no restore operation is available", async () => {
      editor.setText("unsaved changes");
      spyOn(repo, "checkoutHead").and.resolveTo(false);
      const reload = spyOn(editor.getBuffer(), "reload").and.callThrough();
      expect(await repo.checkoutHeadForEditor(editor)).toBe(false);
      expect(editor.getText()).toBe("unsaved changes");
      expect(reload).not.toHaveBeenCalled();
    });
  });

  describe(".destroy()", () => {
    it("throws an exception when any method is called after it is called", async () => {
      repo = await createGitRepository(path.join(__dirname, "fixtures", "git", "master.git"));
      repo.destroy();
      expect(() => repo.getShortHead()).toThrow();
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
      expect(repo.getDirectoryStatusSummary(directoryPath)).toBeNull();

      fs.mkdirSync(directoryPath);
      fs.writeFileSync(filePath, "abc");
      await repo.refreshStatusSnapshot();
      expect(repo.getDirectoryStatusSummary(directoryPath).added).toBe(true);
    });
  });

  describe(".refreshStatusSnapshot()", () => {
    let output, statusSnapshotProvider, workingDirectory;

    beforeEach(async () => {
      workingDirectory = copyRepository();
      output = ["# branch.oid abc123", "# branch.head main", "? new file.txt", ""].join("\0");
      statusSnapshotProvider = {
        getStatus: jasmine.createSpy("getStatus").and.callFake(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(workingDirectory, {
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("caches immutable entries and only emits semantic changes", async () => {
      const changeHandler = jasmine.createSpy("changeHandler");
      repo.onDidChangeStatusSnapshot(changeHandler);

      const firstSnapshot = await repo.refreshStatusSnapshot();
      const secondSnapshot = await repo.refreshStatusSnapshot();

      expect(firstSnapshot.initialized).toBe(true);
      expect(firstSnapshot.generation).toBe(1);
      expect(secondSnapshot).toBe(firstSnapshot);
      expect(changeHandler.calls.count()).toBe(1);
      expect(repo.getStatusEntry("new file.txt")).toBe(firstSnapshot.files[0]);
      expect(repo.getStatusEntry(path.join(workingDirectory, "new file.txt"))).toBe(
        firstSnapshot.files[0],
      );

      output = "# branch.oid abc123\0# branch.head main\0";
      const cleanSnapshot = await repo.refreshStatusSnapshot();
      expect(cleanSnapshot.generation).toBe(2);
      expect(cleanSnapshot.files).toEqual([]);
      expect(repo.getStatusEntry("new file.txt")).toBeNull();
      expect(changeHandler.calls.count()).toBe(2);
    });

    it("uses an owned cancellation signal and forwards ignored-file options", async () => {
      const controller = new AbortController();
      const snapshot = await repo.refreshStatusSnapshot({
        includeIgnored: true,
        signal: controller.signal,
      });

      expect(snapshot.includesIgnored).toBe(true);
      const [statusPath, statusOptions] = statusSnapshotProvider.getStatus.calls.argsFor(0);
      expect(statusPath).toBe(repo.getWorkingDirectory());
      expect(statusOptions.includeIgnored).toBe(true);
      expect(statusOptions.signal).not.toBe(controller.signal);
      expect(statusOptions.signal.aborted).toBe(false);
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

      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "secret.key"))).toBe(true);
      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "node_modules", "foo.js"))).toBe(
        true,
      );
      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "node_modules"))).toBe(true);
      expect(repo.isPathIgnoredCached(path.join(workingDirectory, "src", "index.js"))).toBe(false);
    });

    it("coalesces concurrent refreshes into one flight and one trailing run", async () => {
      const resolvers = [];
      statusSnapshotProvider.getStatus.and.callFake(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshStatusSnapshot();
      await Promise.resolve();
      const trailingA = repo.refreshStatusSnapshot();
      const trailingB = repo.refreshStatusSnapshot();
      // Requests during the flight join one queued trailing run; nothing else
      // spawns.
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);

      resolvers[0]("# branch.oid older\0# branch.head main\0? older.txt\0");
      const flightSnapshot = await flight;
      expect(flightSnapshot.files[0].path).toBe("older.txt");

      // The trailing run started only after the flight settled, so it captures
      // state changed while the flight was already running.
      await flushMicrotasks();
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(2);
      resolvers[1]("# branch.oid newest\0# branch.head main\0? newest.txt\0");
      const trailingSnapshot = await trailingA;
      expect(await trailingB).toBe(trailingSnapshot);
      expect(trailingSnapshot.files[0].path).toBe("newest.txt");
      expect(repo.getStatusSnapshot()).toBe(trailingSnapshot);
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(2);
    });

    it("merges trailing options from every coalesced requester", async () => {
      const optionsSeen = [];
      const resolvers = [];
      statusSnapshotProvider.getStatus.and.callFake((workingDir, statusOptions) => {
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

      expect(optionsSeen[0].includeIgnored).toBe(false);
      // One requester wanted ignored entries (the default) and interactive
      // priority, so the shared trailing run honors both. It owns a signal that
      // no individual requester can abort while another waiter remains.
      expect(optionsSeen[1].includeIgnored).toBe(true);
      expect(optionsSeen[1].priority).toBe("interactive");
      expect(optionsSeen[1].signal.aborted).toBe(false);
    });

    it("rejects one aborted waiter without cancelling shared work", async () => {
      const controller = new AbortController();
      const resolvers = [];
      const signals = [];
      statusSnapshotProvider.getStatus.and.callFake((workingDir, statusOptions) => {
        signals.push(statusOptions.signal);
        return new Promise((resolve) => resolvers.push(resolve));
      });

      const aborted = repo.refreshStatusSnapshot({ signal: controller.signal });
      const shared = repo.refreshStatusSnapshot();
      await Promise.resolve();
      controller.abort();

      await expectAsync(aborted).toBeRejectedWithError(Error, /aborted/);
      expect(signals[0].aborted).toBe(false);
      resolvers[0](output);
      expect((await shared).initialized).toBe(true);
    });

    it("cancels worker work when its only waiter aborts", async () => {
      const controller = new AbortController();
      let ownedSignal;
      statusSnapshotProvider.getStatus.and.callFake((workingDir, statusOptions) => {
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

      await expectAsync(pending).toBeRejectedWithError(Error, /aborted/);
      expect(ownedSignal.aborted).toBe(true);
    });

    it("does not start a trailing refresh after its only waiter aborts", async () => {
      const controller = new AbortController();
      const resolvers = [];
      statusSnapshotProvider.getStatus.and.callFake(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshStatusSnapshot();
      await Promise.resolve();
      const trailing = repo.refreshStatusSnapshot({ signal: controller.signal });
      controller.abort();

      await expectAsync(trailing).toBeRejectedWithError(Error, /aborted/);
      resolvers[0](output);
      await flight;
      for (let index = 0; index < 3; index++) await Promise.resolve();
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("aborts in-flight snapshot work when destroyed", async () => {
      let ownedSignal;
      statusSnapshotProvider.getStatus.and.callFake((workingDir, statusOptions) => {
        ownedSignal = statusOptions.signal;
        return new Promise(() => {});
      });

      const pending = repo.refreshStatusSnapshot();
      await Promise.resolve();
      repo.destroy();

      expect(ownedSignal.aborted).toBe(true);
      await expectAsync(pending).toBeRejectedWithError(Error, /aborted/);
    });
  });

  describe("status snapshot scheduling", () => {
    let output, statusSnapshotProvider;

    // The spec clock is fake: advanceClock() fires the debounce timer, then a
    // few microtask turns let the provider promise settle.
    const runScheduler = async () => {
      advanceClock(1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    beforeEach(async () => {
      output = "# branch.oid abc123\0# branch.head main\0? new.txt\0";
      statusSnapshotProvider = {
        getStatus: jasmine.createSpy("getStatus").and.callFake(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(copyRepository(), {
        statusSnapshotDebounceMs: 0,
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("loads the snapshot when the first subscriber attaches", async () => {
      expect(repo.getStatusSnapshot().initialized).toBe(false);

      const snapshotPromise = new Promise((resolve) => repo.onDidChangeStatusSnapshot(resolve));
      await runScheduler();

      const snapshot = await snapshotPromise;
      expect(snapshot.initialized).toBe(true);
      expect(repo.getStatusSnapshot()).toBe(snapshot);
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("coalesces refresh triggers within the debounce window", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      repo.onDidChangeStatusSnapshot(() => {});
      repo.scheduleStatusSnapshotRefresh();
      repo.scheduleStatusSnapshotRefresh();

      await runScheduler();
      await runScheduler();

      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("does not refresh a maintained snapshot for each additional subscriber", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      for (let index = 0; index < 20; index++) repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("lets a manual refresh fulfill the pending background refresh", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await repo.refreshStatusSnapshot();
      await runScheduler();

      expect(repo.snapshotRefreshTimer).toBeNull();
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("keeps background interest when the absorbing manual caller aborts", async () => {
      let resolveStatus;
      let ownedSignal;
      statusSnapshotProvider.getStatus.and.callFake((_workingDir, options) => {
        ownedSignal = options.signal;
        return new Promise((resolve) => (resolveStatus = resolve));
      });
      const changed = new Promise((resolve) => repo.onDidChangeStatusSnapshot(resolve));
      const controller = new AbortController();
      const manual = repo.refreshStatusSnapshot({ signal: controller.signal });
      await Promise.resolve();
      controller.abort();

      await expectAsync(manual).toBeRejectedWithError(Error, /aborted/);
      expect(ownedSignal.aborted).toBe(false);
      resolveStatus(output);
      expect((await changed).initialized).toBe(true);
      await runScheduler();
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("cancels the pending load when its last subscriber leaves", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      subscription.dispose();
      await runScheduler();

      expect(repo.snapshotRefreshTimer).toBeNull();
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(0);
      expect((await repo.refreshStatusSnapshot()).initialized).toBe(true);
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("does not spawn a status subprocess without subscribers", async () => {
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(0);
    });

    it("refreshes again when scheduled while a subscriber exists", async () => {
      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      output = "# branch.oid def456\0# branch.head main\0? other.txt\0";
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      expect(repo.getStatusSnapshot().files[0].path).toBe("other.txt");
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(2);
    });

    it("stops scheduling after the last subscriber is disposed", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      subscription.dispose();
      subscription.dispose();
      repo.scheduleStatusSnapshotRefresh();
      await runScheduler();

      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("refreshes on resubscription so a returning consumer never sees stale state", async () => {
      const subscription = repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();
      subscription.dispose();

      repo.onDidChangeStatusSnapshot(() => {});
      await runScheduler();

      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(2);
    });

    it("shares one in-flight load between concurrent ensureStatusSnapshot callers", async () => {
      const resolvers = [];
      statusSnapshotProvider.getStatus.and.callFake(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const firstEnsure = repo.ensureStatusSnapshot();
      const secondEnsure = repo.ensureStatusSnapshot();
      await Promise.resolve();
      resolvers[0](output);

      const snapshot = await firstEnsure;
      expect(await secondEnsure).toBe(snapshot);
      expect(snapshot.initialized).toBe(true);
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);

      expect(await repo.ensureStatusSnapshot()).toBe(snapshot);
      expect(statusSnapshotProvider.getStatus.calls.count()).toBe(1);
    });

    it("survives destruction while a refresh is scheduled or in flight", async () => {
      statusSnapshotProvider.getStatus.and.callFake(() => new Promise(() => {}));
      repo.onDidChangeStatusSnapshot(() => {});
      repo.destroy();
      await runScheduler();

      const scheduled = await createGitRepository(copyRepository(), {
        statusSnapshotDebounceMs: 1000,
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
      scheduled.onDidChangeStatusSnapshot(() => {});
      scheduled.destroy();
      expect(scheduled.snapshotRefreshTimer).toBeNull();
    });
  });

  describe("refs snapshot scheduling", () => {
    let refsOutputs, refsSnapshotProvider;

    const runScheduler = async () => {
      advanceClock(1);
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

    beforeEach(async () => {
      refsOutputs = makeOutputs("main");
      refsSnapshotProvider = {
        getRefs: jasmine.createSpy("getRefs").and.callFake(() => Promise.resolve(refsOutputs)),
      };
      repo = await createGitRepository(copyRepository(), {
        refsSnapshotDebounceMs: 0,
        gitHostClient: snapshotClient({ refsSnapshotProvider }),
      });
    });

    it("loads the refs snapshot when the first subscriber attaches", async () => {
      expect(repo.getRefsSnapshot().initialized).toBe(false);

      const snapshotPromise = new Promise((resolve) => repo.onDidChangeRefsSnapshot(resolve));
      await runScheduler();

      const snapshot = await snapshotPromise;
      expect(snapshot.initialized).toBe(true);
      expect(snapshot.head.name).toBe("main");
      expect(snapshot.branches[0].isHead).toBe(true);
      expect(repo.getRefsSnapshot()).toBe(snapshot);
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
    });

    it("does not refresh maintained refs for each additional subscriber", async () => {
      repo.onDidChangeRefsSnapshot(() => {});
      await runScheduler();

      for (let index = 0; index < 20; index++) repo.onDidChangeRefsSnapshot(() => {});
      await runScheduler();

      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
    });

    it("lets a manual refs refresh fulfill the pending background refresh", async () => {
      repo.onDidChangeRefsSnapshot(() => {});
      await repo.refreshRefsSnapshot();
      await runScheduler();

      expect(repo.snapshotRefreshTimer).toBeNull();
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
    });

    it("cancels the pending refs load when its last subscriber leaves", async () => {
      const subscription = repo.onDidChangeRefsSnapshot(() => {});
      subscription.dispose();
      await runScheduler();

      expect(repo.snapshotRefreshTimer).toBeNull();
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(0);
      expect((await repo.refreshRefsSnapshot()).initialized).toBe(true);
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
    });

    it("does not emit when the raw outputs are unchanged", async () => {
      const changeHandler = jasmine.createSpy("changeHandler");
      repo.onDidChangeRefsSnapshot(changeHandler);
      await runScheduler();

      const firstSnapshot = await repo.refreshRefsSnapshot();
      expect(await repo.refreshRefsSnapshot()).toBe(firstSnapshot);
      expect(changeHandler.calls.count()).toBe(1);

      refsOutputs = makeOutputs("feature");
      const secondSnapshot = await repo.refreshRefsSnapshot();
      expect(secondSnapshot.generation).toBe(2);
      expect(secondSnapshot.head.name).toBe("feature");
      expect(changeHandler.calls.count()).toBe(2);
    });

    it("coalesces concurrent refs refreshes into one flight and one trailing run", async () => {
      const resolvers = [];
      refsSnapshotProvider.getRefs.and.callFake(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const flight = repo.refreshRefsSnapshot();
      await Promise.resolve();
      const trailingA = repo.refreshRefsSnapshot();
      const trailingB = repo.refreshRefsSnapshot();
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);

      resolvers[0](makeOutputs("older"));
      const flightSnapshot = await flight;
      expect(flightSnapshot.head.name).toBe("older");

      // The trailing run starts after the flight settles and captures the
      // newer state; both piggybacked requesters share it.
      await flushMicrotasks();
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(2);
      resolvers[1](makeOutputs("newest"));
      const trailingSnapshot = await trailingA;
      expect(await trailingB).toBe(trailingSnapshot);
      expect(repo.getRefsSnapshot().head.name).toBe("newest");
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(2);
    });

    it("refreshes refs again when scheduled while a subscriber exists", async () => {
      let resolveChange;
      repo.onDidChangeRefsSnapshot((snapshot) => {
        resolveChange?.(snapshot);
        resolveChange = null;
      });
      const nextChange = () => new Promise((resolve) => (resolveChange = resolve));

      const initialChange = nextChange();
      advanceClock(1);
      await initialChange;

      refsOutputs = makeOutputs("switched");
      const switchedChange = nextChange();
      repo.scheduleRefsSnapshotRefresh();
      advanceClock(1);
      await switchedChange;

      expect(repo.getRefsSnapshot().head.name).toBe("switched");
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(2);
    });

    it("shares one in-flight load between concurrent ensureRefsSnapshot callers", async () => {
      const resolvers = [];
      refsSnapshotProvider.getRefs.and.callFake(
        () => new Promise((resolve) => resolvers.push(resolve)),
      );

      const firstEnsure = repo.ensureRefsSnapshot();
      const secondEnsure = repo.ensureRefsSnapshot();
      await Promise.resolve();
      resolvers[0](refsOutputs);

      const snapshot = await firstEnsure;
      expect(await secondEnsure).toBe(snapshot);
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
      expect(await repo.ensureRefsSnapshot()).toBe(snapshot);
      expect(refsSnapshotProvider.getRefs.calls.count()).toBe(1);
    });

    it("clears the pending refresh timer on destroy", async () => {
      const scheduled = await createGitRepository(copyRepository(), {
        refsSnapshotDebounceMs: 1000,
        gitHostClient: snapshotClient({ refsSnapshotProvider }),
      });
      scheduled.onDidChangeRefsSnapshot(() => {});
      scheduled.destroy();
      expect(scheduled.snapshotRefreshTimer).toBeNull();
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
      expect(repoWithRefs.getReferenceTarget("HEAD")).toBe("aaaa1111");
      expect(repoWithRefs.getReferenceTarget("refs/heads/main")).toBe("aaaa1111");
      expect(repoWithRefs.getReferenceTarget("refs/remotes/origin/main")).toBe("bbbb2222");
      expect(repoWithRefs.getReferenceTarget("refs/tags/v1")).toBe("cccc3333");
      expect(repoWithRefs.hasBranch("main")).toBe(true);
    });

    it("lists references from the snapshot", () => {
      expect(repoWithRefs.getReferences()).toEqual({
        heads: ["refs/heads/main"],
        remotes: ["refs/remotes/origin/main"],
        tags: ["refs/tags/v1"],
      });
    });

    it("reads the upstream branch and ahead/behind counts from the snapshot", () => {
      expect(repoWithRefs.getUpstreamBranch()).toBe("refs/remotes/origin/main");
      expect(repoWithRefs.getAheadBehindCount("main")).toEqual({ ahead: 2, behind: 1 });
      expect(repoWithRefs.getCachedUpstreamAheadBehindCount()).toEqual({ ahead: 2, behind: 1 });
    });

    it("reads the origin URL from the snapshot remotes", () => {
      expect(repoWithRefs.getOriginURL()).toBe("https://github.com/some-user/some-repo.git");
    });
  });

  describe("status summaries", () => {
    let output, statusSnapshotProvider, workingDirectory;

    beforeEach(async () => {
      workingDirectory = copyRepository();
      output = "# branch.oid abc123\0# branch.head main\0";
      statusSnapshotProvider = {
        getStatus: jasmine.createSpy("getStatus").and.callFake(() => Promise.resolve(output)),
      };
      repo = await createGitRepository(workingDirectory, {
        gitHostClient: snapshotClient({ statusSnapshotProvider }),
      });
    });

    it("returns null for every query before the snapshot loads", () => {
      expect(repo.getPathStatusSummary(path.join(workingDirectory, "a.txt"))).toBeNull();
      expect(repo.getDirectoryStatusSummary(workingDirectory)).toBeNull();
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
        expect(repo.getPathStatusSummary(name)).toEqual(
          jasmine.objectContaining({ staged, unstaged }),
        );
        expect(repo.getDirectoryStatusSummary(path.dirname(name))).toEqual(
          jasmine.objectContaining({ staged, unstaged }),
        );
      }
      expect(repo.getDirectoryStatusSummary(workingDirectory)).toEqual(
        jasmine.objectContaining({ staged: true, unstaged: true }),
      );
      expect(repo.getDirectoryStatusSummary("ignored")).toBeNull();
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
      expect(summaryOf("modified.txt")).toEqual(
        jasmine.objectContaining({ source: "snapshot", modified: true, added: false }),
      );
      expect(summaryOf("added.txt")).toEqual(
        jasmine.objectContaining({ added: true, modified: false }),
      );
      expect(summaryOf("added-modified.txt")).toEqual(
        jasmine.objectContaining({ modified: true, added: false }),
      );
      expect(summaryOf("deleted.txt")).toEqual(jasmine.objectContaining({ modified: true }));
      expect(summaryOf("renamed.txt")).toEqual(
        jasmine.objectContaining({ modified: true, renamed: true }),
      );
      expect(summaryOf("conflicted.txt")).toEqual(
        jasmine.objectContaining({ conflicted: true, modified: false, added: false }),
      );
      expect(summaryOf("untracked.txt")).toEqual(
        jasmine.objectContaining({ added: true, modified: false }),
      );
      expect(summaryOf("absent.txt")).toBeNull();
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
      expect(deep.source).toBe("snapshot");
      expect(deep.conflicted).toBe(true);
      expect(deep.added).toBe(true);
      expect(deep.modified).toBe(false);

      const src = repo.getDirectoryStatusSummary(path.join(workingDirectory, "src"));
      expect(src.conflicted).toBe(true);
      expect(src.modified).toBe(true);
      expect(src.added).toBe(true);

      const root = repo.getDirectoryStatusSummary(workingDirectory);
      expect(root.source).toBe("snapshot");
      expect(root.conflicted).toBe(true);

      expect(repo.getDirectoryStatusSummary(path.join(workingDirectory, "dir"))).toBeNull();
    });

    it("rebuilds the aggregates when a newer snapshot arrives", async () => {
      output = [
        "# branch.oid abc123",
        "# branch.head main",
        "1 .M N... 100644 100644 100644 aaa bbb src/a.txt",
        "",
      ].join("\0");
      await repo.refreshStatusSnapshot();
      expect(repo.getDirectoryStatusSummary(workingDirectory).modified).toBe(true);

      output = "# branch.oid abc123\0# branch.head main\0";
      await repo.refreshStatusSnapshot();
      expect(repo.getDirectoryStatusSummary(workingDirectory)).toBeNull();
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

    it("schedules a status snapshot refresh when a buffer is saved", async () => {
      editor.insertNewline();
      const refresh = spyOn(repository, "scheduleStatusSnapshotRefresh");
      await editor.save();
      expect(refresh).toHaveBeenCalled();
    });

    it("schedules a status snapshot refresh when a buffer is reloaded", async () => {
      fs.writeFileSync(editor.getPath(), "changed");
      const refresh = spyOn(repository, "scheduleStatusSnapshotRefresh");
      await editor.getBuffer().reload();
      expect(refresh).toHaveBeenCalled();
    });

    it("schedules a status snapshot refresh when a buffer's path changes", async () => {
      const buffer = editor.getBuffer();
      const registry = lumine.repositories;
      const refresh = spyOn(repository, "scheduleStatusSnapshotRefresh");
      const owner = registry.bufferOwners.get(buffer);
      expect(owner.entry.repository).toBe(repository);
      buffer.setPath(path.join(repository.getWorkingDirectory(), "renamed-buffer.txt"));
      await waitForBufferOwner(registry, buffer, repository);
      expect(owner.entry.repository).toBe(repository);
      expect(owner.resolvingGeneration).toBeNull();
      expect(owner.refreshGeneration).toBeNull();
      expect(refresh).toHaveBeenCalled();
    });

    // The registry routes a buffer event only to its current owner; one save
    // must not fan out to every registered repository.
    it("does not schedule a refresh when a saved buffer is outside the repository", async () => {
      const outsidePath = path.join(temp.mkdirSync("outside-any-repo"), "stray.txt");
      fs.writeFileSync(outsidePath, "elsewhere");
      const outsideEditor = await lumine.workspace.open(outsidePath);
      await waitForBufferOwner(lumine.repositories, outsideEditor.getBuffer(), null);

      outsideEditor.insertNewline();
      const refresh = spyOn(repository, "scheduleStatusSnapshotRefresh");
      await outsideEditor.save();
      expect(refresh).not.toHaveBeenCalled();
    });

    it("stops listening to the buffer when the repository is destroyed (regression)", () => {
      repository.destroy();
      expect(() => editor.save()).not.toThrow();
    });
  });

  describe("when a project is deserialized", () => {
    let buffer, project2, repositoryRegistry2;

    afterEach(() => {
      if (project2) project2.destroy();
      if (repositoryRegistry2) repositoryRegistry2.destroy();
    });

    it("tracks all serialized buffers through the repository registry", async () => {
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
      const refresh = spyOn(repository, "scheduleStatusSnapshotRefresh");
      await buffer.save();

      expect(refresh).toHaveBeenCalled();
    });
  });
});

function copyRepository() {
  const workingDirPath = temp.mkdirSync("lumine-spec-git");
  fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir"), workingDirPath);
  fs.renameSync(path.join(workingDirPath, "git.git"), path.join(workingDirPath, ".git"));
  return workingDirPath;
}
