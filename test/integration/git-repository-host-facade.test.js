const { describe, it, afterEach } = require("node:test");
const useTestClock = require("../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const CoreGitRepository = require("../../src/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../src/git-repository-descriptor");

async function createGitRepository(filePath, options) {
  return new CoreGitRepository(await discoverRepositoryDescriptorAsync(filePath), options);
}

function copyRepository() {
  const workingDirectory = temp.mkdirSync("lumine-host-facade-spec");
  fs.copySync(
    path.join(__dirname, "../../spec", "fixtures", "git", "working-dir"),
    workingDirectory,
  );
  fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
  return workingDirectory;
}

describe("repository common metadata path", () => {
  it("uses the discovered common path without filesystem lookups", (t) => {
    const privateDirectory = path.resolve("private-metadata");
    const commonDirectory = path.resolve("shared-metadata");
    const repository = new CoreGitRepository({
      getPath: () => privateDirectory,
      getWorkingDirectory: () => null,
      getCommonDirectory: () => commonDirectory,
    });
    const stat = t.mock.method(fs, "statSync");
    try {
      assert.equal(repository.getCommonDirectory(), commonDirectory);
      assert.equal(repository.getPath(), privateDirectory);
      assert.ok(!(stat.mock.callCount() > 0));
    } finally {
      repository.destroy();
    }
  });

  it("uses the private directory when there is no separate common directory", () => {
    const privateDirectory = path.resolve("normal-metadata");
    const repository = new CoreGitRepository({
      getPath: () => privateDirectory,
      getWorkingDirectory: () => null,
    });
    try {
      assert.equal(repository.getCommonDirectory(), privateDirectory);
    } finally {
      repository.destroy();
    }
  });
});

const statusValue = (generation) => ({
  schemaVersion: 1,
  generation,
  initialized: true,
  includesIgnored: true,
  head: { oid: "a".repeat(40), name: "main", detached: false, unborn: false },
  upstream: null,
  files: [],
  counts: { total: 0, staged: 0, unstaged: 0, conflicted: 0, untracked: 0, ignored: 0 },
});

const refsValue = (generation) => ({
  schemaVersion: 1,
  generation,
  initialized: true,
  head: {
    oid: "a".repeat(40),
    ref: "refs/heads/main",
    name: "main",
    detached: false,
    unborn: false,
  },
  branches: [],
  remoteBranches: [],
  tags: [],
  remotes: [],
  worktrees: [],
});

describe("GitRepository host facade", () => {
  let repo;

  afterEach(() => {
    if (repo && !repo.isDestroyed()) repo.destroy();
  });

  it("observes cached state without declaring snapshot interest or starting reads", async (t) => {
    const read = t.mock.fn();
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getSnapshot: read } });
    const status = t.mock.method(repo, "scheduleStatusSnapshotRefresh");
    const refs = t.mock.method(repo, "scheduleRefsSnapshotRefresh");
    const changed = t.mock.fn();
    const subscription = repo.onDidChangeCachedState(changed);
    await Promise.resolve();
    assert.ok(repo.statusSnapshotSubscriberCount === 0);
    assert.ok(repo.refsSnapshotSubscriberCount === 0);
    assert.ok(!(status.mock.callCount() > 0));
    assert.ok(!(refs.mock.callCount() > 0));
    assert.ok(!(read.mock.callCount() > 0));
    assert.ok(!(changed.mock.callCount() > 0));
    subscription.dispose();
    subscription.dispose();
    assert.ok(repo.statusSnapshotSubscriberCount === 0);
    assert.ok(repo.refsSnapshotSubscriberCount === 0);
  });

  it("does not notify passive observers for a response rejected after cancellation", async (t) => {
    let finish;
    repo = await createGitRepository(copyRepository(), {
      gitHostClient: {
        getSnapshot: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
    });
    const changed = t.mock.fn();
    repo.onDidChangeCachedState(changed);
    const controller = new AbortController();
    const pending = repo.refreshStatusSnapshot({ signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    finish({ status: { fingerprint: "late", unchanged: false, value: statusValue(1) } });
    await assert.rejects(pending);
    assert.ok(!(changed.mock.callCount() > 0));
    assert.equal(repo.getStatusSnapshot().initialized, false);
  });

  it("combines status and refs requests and reuses fingerprints", async (t) => {
    const calls = [];
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        calls.push({ descriptor, request });
        const result = {};
        if (request.status) {
          result.status = request.knownFingerprints.status
            ? { fingerprint: "status-fingerprint", unchanged: true }
            : {
                fingerprint: "status-fingerprint",
                unchanged: false,
                value: statusValue(request.generations.status),
              };
        }
        if (request.refs) {
          result.refs = request.knownFingerprints.refs
            ? { fingerprint: "refs-fingerprint", unchanged: true }
            : {
                fingerprint: "refs-fingerprint",
                unchanged: false,
                value: refsValue(request.generations.refs),
              };
        }
        return result;
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const statusChanged = t.mock.fn();
    const refsChanged = t.mock.fn();
    const cachedChanged = t.mock.fn();
    repo.onDidChangeCachedState(cachedChanged);
    repo.onDidChangeStatusSnapshot(statusChanged);
    repo.onDidChangeRefsSnapshot(refsChanged);

    const [status, refs] = await Promise.all([
      repo.refreshStatusSnapshot(),
      repo.refreshRefsSnapshot(),
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.status, true);
    assert.equal(calls[0].request.refs, true);
    assert.deepEqual(calls[0].descriptor, {
      gitDirectory: repo.getPath(),
      workingDirectory: repo.getWorkingDirectory(),
      worktreeGitMarker: repo.descriptor.getWorktreeGitMarker(),
      gitDirectoryIdentity: repo.descriptor.getGitDirectoryIdentity(),
      workingDirectoryIdentity: repo.descriptor.getWorkingDirectoryIdentity(),
      commonDirectory: repo.descriptor.getCommonDirectory(),
      commonDirectoryIdentity: repo.descriptor.getCommonDirectoryIdentity(),
    });
    assert.equal(Object.isFrozen(status), true);
    assert.equal(Object.isFrozen(refs), true);
    assert.equal(statusChanged.mock.callCount(), 1);
    assert.equal(refsChanged.mock.callCount(), 1);
    assert.equal(cachedChanged.mock.callCount(), 2);

    await Promise.all([repo.refreshStatusSnapshot(), repo.refreshRefsSnapshot()]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].request.knownFingerprints, {
      status: "status-fingerprint",
      refs: "refs-fingerprint",
    });
    assert.equal(statusChanged.mock.callCount(), 1);
    assert.equal(refsChanged.mock.callCount(), 1);
    assert.equal(cachedChanged.mock.callCount(), 2);
  });

  it("queues a different snapshot kind behind an active request", async () => {
    const calls = [];
    const pending = [];
    const gitHostClient = {
      getSnapshot(descriptor, request) {
        calls.push(request);
        return new Promise((resolve) => pending.push({ request, resolve }));
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });

    const status = repo.refreshStatusSnapshot();
    await Promise.resolve();
    const refs = repo.refreshRefsSnapshot();
    assert.equal(calls.length, 1);
    assert.partialDeepStrictEqual(calls[0], { status: true, refs: false });

    pending[0].resolve({
      status: {
        fingerprint: "status",
        unchanged: false,
        value: statusValue(pending[0].request.generations.status),
      },
    });
    await status;
    for (let index = 0; index < 8; index++) await Promise.resolve();

    assert.equal(calls.length, 2);
    assert.partialDeepStrictEqual(calls[1], { status: false, refs: true });
    pending[1].resolve({
      refs: {
        fingerprint: "refs",
        unchanged: false,
        value: refsValue(pending[1].request.generations.refs),
      },
    });
    assert.equal((await refs).initialized, true);
  });

  it("cancels one subscriber-free scheduled kind while preserving the other kind", async () => {
    const calls = [];
    const gitHostClient = {
      async getSnapshot(_descriptor, request) {
        calls.push(request);
        return {
          refs: {
            fingerprint: "refs",
            unchanged: false,
            value: refsValue(request.generations.refs),
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), {
      gitHostClient,
      statusSnapshotDebounceMs: 0,
      refsSnapshotDebounceMs: 0,
    });
    const statusSubscription = repo.onDidChangeStatusSnapshot(() => {});
    const changed = new Promise((resolve) => repo.onDidChangeRefsSnapshot(resolve));
    statusSubscription.dispose();
    clock.tick(1);
    await changed;

    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, false);
    assert.equal(calls[0].refs, true);
    assert.equal(repo.getStatusSnapshot().initialized, false);
  });

  it("does not add an already-aborted caller's kind to a queued snapshot", async () => {
    const calls = [];
    const gitHostClient = {
      async getSnapshot(_descriptor, request) {
        calls.push(request);
        return {
          status: {
            fingerprint: "status",
            unchanged: false,
            value: statusValue(request.generations.status),
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();
    controller.abort();
    const status = repo.refreshStatusSnapshot();
    await assert.rejects(repo.refreshRefsSnapshot({ signal: controller.signal }));
    await status;

    assert.equal(calls.length, 1);
    assert.equal(calls[0].refs, false);
  });

  it("refreshes declared submodules in the worker without leaking routing data", async () => {
    const workingDirectory = copyRepository();
    repo = await createGitRepository(workingDirectory);
    assert.equal(repo.isSubmodule("vendor/library"), false);

    fs.writeFileSync(
      path.join(workingDirectory, ".gitmodules"),
      '[submodule "library"]\n\tpath = vendor/library\n\turl = ../library.git\n',
    );
    await repo.getSubmodulePaths();
    assert.equal(repo.isSubmodule("vendor/library"), true);
    assert.deepEqual(repo.getHostDescriptor(), {
      gitDirectory: repo.getPath(),
      workingDirectory: repo.getWorkingDirectory(),
      worktreeGitMarker: repo.descriptor.getWorktreeGitMarker(),
      gitDirectoryIdentity: repo.descriptor.getGitDirectoryIdentity(),
      workingDirectoryIdentity: repo.descriptor.getWorkingDirectoryIdentity(),
      commonDirectory: repo.descriptor.getCommonDirectory(),
      commonDirectoryIdentity: repo.descriptor.getCommonDirectoryIdentity(),
    });

    fs.removeSync(path.join(workingDirectory, ".gitmodules"));
    await repo.getSubmodulePaths();
    assert.equal(repo.isSubmodule("vendor/library"), false);
  });

  it("batches config keys and fills omitted values with null", async (t) => {
    const getConfigValues = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })({ "user.name": "Lumine" }),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });

    const values = await repo.getConfigValuesAsync(["user.name", "user.email"]);
    assert.deepEqual(values, { "user.name": "Lumine", "user.email": null });
    assert.deepEqual(getConfigValues.mock.calls[0].arguments[1], ["user.name", "user.email"]);
  });

  it("rejects pre-aborted single and batched config reads without returning late values", async (t) => {
    const getConfigValues = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })({ "user.name": "Lumine" }),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      repo.getConfigValueAsync("user.name", { signal: controller.signal }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    await assert.rejects(
      repo.getConfigValuesAsync(["user.name"], { signal: controller.signal }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );

    for (const [, , options] of getConfigValues.mock.calls.map((call) => call.arguments)) {
      assert.notEqual(options.signal, controller.signal);
      assert.equal(options.signal.aborted, true);
    }
    assert.ok(repo.repositoryReadControllers.size === 0);
  });

  it("cancels one in-flight config read while preserving an independent caller", async (t) => {
    const reads = [];
    const getConfigValues = t.mock.fn(
      (_descriptor, _keys, { signal }) =>
        new Promise((resolve, reject) => {
          reads.push({ signal, resolve });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    const controller = new AbortController();
    const single = repo.getConfigValueAsync("user.name", { signal: controller.signal });
    const batch = repo.getConfigValuesAsync(["user.email"]);
    controller.abort();

    await assert.rejects(
      single,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    assert.notEqual(reads[0].signal, controller.signal);
    assert.equal(reads[0].signal.aborted, true);
    assert.equal(reads[1].signal.aborted, false);
    reads[1].resolve({ "user.email": "lumine@example.com" });
    assert.deepEqual(await batch, { "user.email": "lumine@example.com" });
    assert.ok(repo.repositoryReadControllers.size === 0);
  });

  it("discards a batched config result that finishes after its caller aborts", async (t) => {
    let finishRead;
    const getConfigValues = t.mock.fn(() => new Promise((resolve) => (finishRead = resolve)));
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    const controller = new AbortController();
    const pending = repo.getConfigValuesAsync(["user.name"], { signal: controller.signal });
    controller.abort();
    finishRead({ "user.name": "late value" });

    await assert.rejects(
      pending,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    assert.ok(repo.repositoryReadControllers.size === 0);
  });

  it("reads the short HEAD from the latest status or refs refresh", async () => {
    let branch = "main";
    const gitHostClient = {
      async getSnapshot(_descriptor, request) {
        if (request.status) {
          return {
            status: {
              fingerprint: branch || "detached",
              unchanged: false,
              value: {
                ...statusValue(request.generations.status),
                head: { oid: "b".repeat(40), name: branch, detached: !branch, unborn: false },
              },
            },
          };
        }
        return {
          refs: {
            fingerprint: branch,
            unchanged: false,
            value: { ...refsValue(request.generations.refs), head: { name: branch } },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    assert.equal(repo.getShortHead(), "");
    await repo.refreshStatusSnapshot();
    assert.equal(repo.getShortHead(), "main");

    branch = "feature";
    await repo.refreshRefsSnapshot();
    assert.equal(repo.getShortHead(), "feature");

    branch = null;
    await repo.refreshStatusSnapshot();
    assert.equal(repo.getShortHead(), "bbbbbbb");
  });

  it("uses an unchanged section's HEAD when it is refreshed after another section", async (t) => {
    const gitHostClient = {
      async getSnapshot(_descriptor, request) {
        if (request.status) {
          return {
            status: request.knownFingerprints.status
              ? { fingerprint: "status", unchanged: true }
              : { fingerprint: "status", unchanged: false, value: statusValue(1) },
          };
        }
        return {
          refs: {
            fingerprint: "refs",
            unchanged: false,
            value: { ...refsValue(1), head: { name: "feature" } },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    await repo.refreshStatusSnapshot();
    await repo.refreshRefsSnapshot();
    assert.equal(repo.getShortHead(), "feature");

    const changed = t.mock.fn();
    repo.onDidChangeCachedState(changed);
    await repo.refreshStatusSnapshot();
    assert.equal(repo.getShortHead(), "main");
    assert.equal(changed.mock.calls.at(-1).arguments[0].kind, "status");
    changed.mock.resetCalls();
    await repo.refreshStatusSnapshot();
    assert.ok(!(changed.mock.callCount() > 0));
  });

  it("reads an explicit stage-0 index object through the host client", async (t) => {
    const getIndexFile = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })("staged contents\n"),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getIndexFile } });

    assert.equal(await repo.getIndexFile("nested/staged.txt"), "staged contents\n");
    const [descriptor, relativePath, options] = getIndexFile.mock.calls[0].arguments;
    assert.deepEqual([descriptor, relativePath], [repo.getHostDescriptor(), "nested/staged.txt"]);
    assert.equal(options.encoding, "utf8");
    assert.equal(options.signal.aborted, false);
  });

  it("expresses all-ref history without leaking a Git CLI flag", async (t) => {
    const getHistory = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })([]),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getHistory } });

    await repo.getCommits({ allRefs: true, limit: 25 });
    assert.deepEqual(getHistory.mock.calls[0].arguments[1], {
      revision: "HEAD",
      allRefs: true,
      path: null,
      limit: 26,
      skip: 0,
    });
    await assert.rejects(
      repo.getCommits({ revision: "--all" }),
      (error) =>
        error instanceof TypeError &&
        error.message === "revision must be a non-empty Git revision, not a command-line option",
    );
  });

  it("rejects command-line options in every public revision position", async () => {
    repo = await createGitRepository(copyRepository());

    await assert.rejects(repo.getCommit("--all"), TypeError);
    await assert.rejects(
      repo.getDiff({
        from: { type: "commit", revision: "--stat" },
        to: { type: "worktree" },
      }),
      TypeError,
    );
    await assert.rejects(repo.getBlame("a.txt", { revision: "--reverse" }), TypeError);
    assert.throws(() => repo.getBranchesContaining("--all"), TypeError);
  });

  it("forwards empty-to-index and empty-to-commit diffs in every result format", async () => {
    const requests = [];
    const gitHostClient = {
      async getDiff(descriptor, request) {
        requests.push(request);
        return {
          schemaVersion: 1,
          files: request.format === "patch" ? [] : [],
          ...(request.format === "structured" ? {} : { rawPatch: "diff --git a/a b/a\n" }),
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });

    await repo.getDiff({ from: { type: "empty" }, to: { type: "index" } });
    await repo.getDiff({
      from: { type: "empty" },
      to: { type: "commit", revision: "HEAD" },
      format: "both",
    });
    const patch = await repo.getDiff({
      from: { type: "empty" },
      to: { type: "index" },
      format: "patch",
    });

    assert.deepEqual(
      requests.map(({ from, to, format }) => [from.type, to.type, format]),
      [
        ["empty", "index", "structured"],
        ["empty", "commit", "both"],
        ["empty", "index", "patch"],
      ],
    );
    assert.deepEqual(patch.files, []);
    assert.ok(patch.rawPatch.includes("diff --git"));
  });

  it("keeps the last good snapshots when a refresh rejects", async () => {
    let fail = false;
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        if (fail) {
          const error = new Error("index is corrupt");
          error.code = "ERR_GIT_SNAPSHOT";
          throw error;
        }
        return {
          status: {
            fingerprint: "good",
            unchanged: false,
            value: statusValue(request.generations.status),
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const good = await repo.refreshStatusSnapshot();
    fail = true;

    await assert.rejects(repo.refreshStatusSnapshot());
    assert.equal(repo.getStatusSnapshot(), good);
  });

  it("yields and aborts while indexing a very large status snapshot", async () => {
    const files = Array.from({ length: 4001 }, (_, index) => ({
      path: `directory/file-${index}.txt`,
      originalPath: null,
      kind: "untracked",
      indexStatus: null,
      worktreeStatus: null,
      staged: false,
      unstaged: true,
      conflicted: false,
      untracked: true,
      ignored: false,
      similarity: null,
      submodule: {
        isSubmodule: false,
        commitChanged: false,
        modified: false,
        hasUntrackedChanges: false,
      },
    }));
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          status: {
            fingerprint: "large",
            unchanged: false,
            value: {
              ...statusValue(request.generations.status),
              files,
              counts: {
                total: files.length,
                staged: 0,
                unstaged: files.length,
                conflicted: 0,
                untracked: files.length,
                ignored: 0,
              },
            },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();

    const pending = repo.refreshStatusSnapshot({ signal: controller.signal });
    setImmediate(() => controller.abort());

    await assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    assert.equal(repo.getStatusSnapshot().initialized, false);
  });

  it("yields and aborts while indexing the ancestors of one deeply nested status path", async () => {
    const file = {
      path: `${Array.from({ length: 10000 }, () => "nested").join("/")}/file.txt`,
      originalPath: null,
      kind: "untracked",
      indexStatus: null,
      worktreeStatus: null,
      staged: false,
      unstaged: true,
      conflicted: false,
      untracked: true,
      ignored: false,
      similarity: null,
      submodule: {
        isSubmodule: false,
        commitChanged: false,
        modified: false,
        hasUntrackedChanges: false,
      },
    };
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          status: {
            fingerprint: "deep",
            unchanged: false,
            value: {
              ...statusValue(request.generations.status),
              files: [file],
              counts: {
                total: 1,
                staged: 0,
                unstaged: 1,
                conflicted: 0,
                untracked: 1,
                ignored: 0,
              },
            },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();

    const pending = repo.refreshStatusSnapshot({ signal: controller.signal });
    setImmediate(() => controller.abort());

    await assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    assert.equal(repo.getStatusSnapshot().initialized, false);
  });

  it("yields and aborts while freezing a very large refs snapshot", async () => {
    const branches = Array.from({ length: 20000 }, (_, index) => ({
      name: `branch-${index}`,
      ref: `refs/heads/branch-${index}`,
      oid: index.toString(16).padStart(40, "0"),
      isHead: index === 0,
      upstream: null,
      push: null,
      lastCommit: {
        oid: index.toString(16).padStart(40, "0"),
        parents: [],
        authorName: "Lumine",
        committerDate: new Date(0),
        subject: `Commit ${index}`,
      },
    }));
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          refs: {
            fingerprint: "large-refs",
            unchanged: false,
            value: { ...refsValue(request.generations.refs), branches },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();

    const pending = repo.refreshRefsSnapshot({ signal: controller.signal });
    setImmediate(() => controller.abort());

    await assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    assert.equal(repo.getRefsSnapshot().initialized, false);
  });

  it("publishes deeply frozen refs after time-sliced processing completes", async () => {
    const branch = {
      name: "main",
      ref: "refs/heads/main",
      oid: "a".repeat(40),
      isHead: true,
      upstream: {
        ref: "refs/remotes/origin/main",
        name: "origin/main",
        ahead: 0,
        behind: 0,
        gone: false,
      },
      push: null,
      lastCommit: {
        oid: "a".repeat(40),
        parents: ["b".repeat(40)],
        authorName: "Lumine",
        committerDate: new Date(0),
        subject: "Initial commit",
      },
    };
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          refs: {
            fingerprint: "frozen-refs",
            unchanged: false,
            value: { ...refsValue(request.generations.refs), branches: [branch] },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });

    const snapshot = await repo.refreshRefsSnapshot();

    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.branches), true);
    assert.equal(Object.isFrozen(snapshot.branches[0]), true);
    assert.equal(Object.isFrozen(snapshot.branches[0].upstream), true);
    assert.equal(Object.isFrozen(snapshot.branches[0].lastCommit), true);
    assert.equal(Object.isFrozen(snapshot.branches[0].lastCommit.parents), true);
  });

  it("does not apply refs after aborting a combined snapshot while status is indexing", async () => {
    const files = Array.from({ length: 4001 }, (_, index) => ({
      path: `directory/file-${index}.txt`,
      originalPath: null,
      kind: "untracked",
      indexStatus: null,
      worktreeStatus: null,
      staged: false,
      unstaged: true,
      conflicted: false,
      untracked: true,
      ignored: false,
      similarity: null,
      submodule: {
        isSubmodule: false,
        commitChanged: false,
        modified: false,
        hasUntrackedChanges: false,
      },
    }));
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          status: {
            fingerprint: "large",
            unchanged: false,
            value: { ...statusValue(request.generations.status), files },
          },
          refs: {
            fingerprint: "refs",
            unchanged: false,
            value: refsValue(request.generations.refs),
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();

    const status = repo.refreshStatusSnapshot({ signal: controller.signal });
    const refs = repo.refreshRefsSnapshot({ signal: controller.signal });
    setImmediate(() => controller.abort());

    const results = await Promise.allSettled([status, refs]);
    assert.deepEqual(
      results.map(({ status: resultStatus }) => resultStatus),
      ["rejected", "rejected"],
    );
    assert.equal(repo.getStatusSnapshot().initialized, false);
    assert.equal(repo.getRefsSnapshot().initialized, false);
  });

  it("does not apply status after aborting a combined snapshot while refs are indexing", async () => {
    const remoteBranches = Array.from({ length: 20000 }, (_, index) => ({
      name: `origin/branch-${index}`,
      ref: `refs/remotes/origin/branch-${index}`,
      oid: index.toString(16).padStart(40, "0"),
      remoteName: "origin",
      symrefTarget: null,
      lastCommit: null,
    }));
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          status: {
            fingerprint: "status",
            unchanged: false,
            value: statusValue(request.generations.status),
          },
          refs: {
            fingerprint: "large-refs",
            unchanged: false,
            value: { ...refsValue(request.generations.refs), remoteBranches },
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const controller = new AbortController();

    const status = repo.refreshStatusSnapshot({ signal: controller.signal });
    const refs = repo.refreshRefsSnapshot({ signal: controller.signal });
    setImmediate(() => controller.abort());

    const results = await Promise.allSettled([status, refs]);
    assert.equal(
      results.every(({ status: resultStatus }) => resultStatus === "rejected"),
      true,
    );
    assert.equal(repo.getStatusSnapshot().initialized, false);
    assert.equal(repo.getRefsSnapshot().initialized, false);
  });

  it("applies a valid combined snapshot section before rejecting its invalid sibling", async () => {
    for (const successfulKind of ["status", "refs"]) {
      const gitHostClient = {
        async getSnapshot(descriptor, request) {
          return successfulKind === "status"
            ? {
                status: {
                  fingerprint: "valid-status",
                  unchanged: false,
                  value: statusValue(request.generations.status),
                },
              }
            : {
                refs: {
                  fingerprint: "valid-refs",
                  unchanged: false,
                  value: refsValue(request.generations.refs),
                },
              };
        },
      };
      repo = await createGitRepository(copyRepository(), { gitHostClient });
      const accepted = [];
      repo.onDidChangeCachedState(({ kind }) => accepted.push(kind));

      await assert.rejects(
        Promise.all([repo.refreshStatusSnapshot(), repo.refreshRefsSnapshot()]),
        (error) => error instanceof Error && /omitted the requested/.test(error.message),
      );
      assert.equal(repo.getStatusSnapshot().initialized, successfulKind === "status");
      assert.equal(repo.getRefsSnapshot().initialized, successfulKind === "refs");
      assert.deepEqual(accepted, [successfulKind]);
      repo.destroy();
    }
  });

  it("publishes both combined states before emitting either snapshot event", async (t) => {
    const gitHostClient = {
      async getSnapshot(descriptor, request) {
        return {
          status: {
            fingerprint: "status",
            unchanged: false,
            value: statusValue(request.generations.status),
          },
          refs: {
            fingerprint: "refs",
            unchanged: false,
            value: refsValue(request.generations.refs),
          },
        };
      },
    };
    repo = await createGitRepository(copyRepository(), { gitHostClient });
    const refsChanged = t.mock.fn();
    const accepted = [];
    repo.onDidChangeCachedState((event) => {
      assert.equal(Object.isFrozen(event), true);
      assert.equal(event.repository, repo);
      assert.equal(repo.getStatusSnapshot().initialized, true);
      assert.equal(repo.getRefsSnapshot().initialized, true);
      accepted.push(event.kind);
    });
    repo.onDidChangeStatusSnapshot(() => {
      assert.equal(repo.getRefsSnapshot().initialized, true);
      throw new Error("status listener failed");
    });
    repo.onDidChangeRefsSnapshot(refsChanged);

    await assert.rejects(
      Promise.all([repo.refreshStatusSnapshot(), repo.refreshRefsSnapshot()]),
      (error) => error instanceof Error && /status listener failed/.test(error.message),
    );
    assert.equal(repo.getStatusSnapshot().initialized, true);
    assert.equal(repo.getRefsSnapshot().initialized, true);
    assert.ok(refsChanged.mock.callCount() > 0);
    assert.deepEqual(accepted, ["status", "refs"]);
  });

  it("reports background snapshot failures with at most one warning per repository", async (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const diagnostic = t.mock.method(console, "error", () => {});
    const codes = ["ERR_GIT_SNAPSHOT", "ERR_GIT_COMMAND_FAILED", "ERR_GIT_HOST_RESTART"];

    for (const code of codes) {
      repo = await createGitRepository(copyRepository());
      const error = new Error(`${code} snapshot failed`);
      error.code = code;
      repo.reportBackgroundSnapshotError(error);
      repo.reportBackgroundSnapshotError(error);
      repo.destroy();
    }

    assert.equal(warning.mock.callCount(), codes.length);
    assert.equal(diagnostic.mock.callCount(), codes.length * 2);
    assert.equal(warning.mock.calls[0].arguments[0], "Git repository data could not be refreshed");
  });

  it("treats an unavailable descriptor as repository lifecycle, not a warning", async (t) => {
    repo = await createGitRepository(copyRepository());
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const diagnostic = t.mock.method(console, "error", () => {});
    const unavailable = t.mock.fn();
    repo.onDidBecomeUnavailable(unavailable);
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "working-directory-missing";

    repo.reportBackgroundSnapshotError(error);

    assert.ok(unavailable.mock.callCount() > 0);
    const event = unavailable.mock.calls.at(-1).arguments[0];
    assert.equal(event.repository, repo);
    assert.equal(event.error, error);
    assert.ok(!(warning.mock.callCount() > 0));
    assert.ok(!(diagnostic.mock.callCount() > 0));
  });

  it("does not warn when a background refresh is cancelled", async (t) => {
    repo = await createGitRepository(copyRepository());
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const diagnostic = t.mock.method(console, "error", () => {});

    repo.reportBackgroundSnapshotError(
      Object.assign(new Error("cancelled"), { name: "AbortError" }),
    );
    repo.reportBackgroundSnapshotError(
      Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }),
    );

    assert.ok(!(warning.mock.callCount() > 0));
    assert.ok(!(diagnostic.mock.callCount() > 0));
  });

  it("classifies facade reads started after disposal as repository lifecycle", async (t) => {
    const getHistory = t.mock.fn();
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getHistory } });
    repo.destroy();

    await assert.rejects(repo.getCommits(), { code: "ERR_GIT_REPOSITORY_DESTROYED" });
    await assert.rejects(repo.refreshStatusSnapshot(), { code: "ERR_GIT_REPOSITORY_DESTROYED" });
    assert.ok(!(getHistory.mock.callCount() > 0));
  });

  it("emits unavailable once and still rejects a manual request", async (t) => {
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "worktree-marker-mismatch";
    const getConfigValues = t.mock.fn(
      ((value) => () => {
        return Promise.reject(value);
      })(error),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    const unavailable = t.mock.fn();
    repo.onDidBecomeUnavailable(unavailable);
    repo.onDidBecomeUnavailable(() => repo.destroy());

    await assert.rejects(
      repo.getConfigValuesAsync(["core.filemode"]),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    await assert.rejects(
      repo.getConfigValuesAsync(["core.filemode"]),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );

    assert.equal(unavailable.mock.callCount(), 1);
    assert.deepEqual(unavailable.mock.calls.at(-1).arguments[0], { repository: repo, error });
    assert.equal(getConfigValues.mock.callCount(), 1);
    assert.equal(repo.isDestroyed(), true);
  });

  it("preserves the unavailable error when its lifecycle listener throws", async (t) => {
    const unavailableError = new Error("Git repository is unavailable");
    unavailableError.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    unavailableError.reason = "worktree-marker-mismatch";
    const listenerError = new Error("unavailable listener failed");
    const getConfigValues = t.mock.fn(
      ((value) => () => {
        return Promise.reject(value);
      })(unavailableError),
    );
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    const unavailable = t.mock.fn(() => {
      throw listenerError;
    });
    repo.onDidBecomeUnavailable(unavailable);

    await assert.rejects(
      repo.getConfigValuesAsync(["core.filemode"]),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(unavailableError),
    );
    await assert.rejects(
      repo.getConfigValuesAsync(["core.filemode"]),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(unavailableError),
    );

    assert.equal(unavailable.mock.callCount(), 1);
    assert.equal(getConfigValues.mock.callCount(), 1);
  });

  it("finishes cleanup when an onDidDestroy listener throws", async () => {
    repo = await createGitRepository(copyRepository());
    const listenerError = new Error("destroy listener failed");
    repo.onDidDestroy(() => {
      throw listenerError;
    });

    assert.throws(
      () => repo.destroy(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(listenerError),
    );
    assert.equal(repo.isDestroyed(), true);
    assert.equal(repo.emitter, null);
    assert.equal(repo.gitHostClient, null);
    assert.ok(repo.repositoryReadControllers.size === 0);
    assert.doesNotThrow(() => repo.destroy());
  });

  it("preserves the unavailable error when lifecycle removal destroys an active refresh", async (t) => {
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "worktree-marker-missing";
    repo = await createGitRepository(copyRepository(), {
      gitHostClient: {
        getSnapshot: t.mock.fn(
          ((value) => () => {
            return Promise.reject(value);
          })(error),
        ),
      },
    });
    repo.onDidBecomeUnavailable(() => repo.destroy());

    await assert.rejects(
      repo.refreshStatusSnapshot(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.equal(repo.isDestroyed(), true);
  });

  it("does not publish a manual read that finishes after the repository becomes unavailable", async (t) => {
    let resolveConfig;
    let hostSignal;
    const getConfigValues = t.mock.fn((_descriptor, _keys, options) => {
      hostSignal = options.signal;
      return new Promise((resolve) => (resolveConfig = resolve));
    });
    const error = Object.assign(new Error("Git repository is unavailable"), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
      reason: "worktree-marker-mismatch",
    });
    repo = await createGitRepository(copyRepository(), { gitHostClient: { getConfigValues } });
    repo.onDidBecomeUnavailable(() => repo.destroy());

    const read = repo.getConfigValuesAsync(["core.filemode"]);
    await Promise.resolve();
    repo.signalRepositoryUnavailable(error);
    assert.equal(hostSignal.aborted, true);
    resolveConfig({ "core.filemode": "true" });

    await assert.rejects(
      read,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.equal(repo.isDestroyed(), true);
  });

  it("reports a missing shared Git executable only once per window", async (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const diagnostic = t.mock.method(console, "error", () => {});
    const error = new Error("Git executable could not be started");
    error.code = "ERR_GIT_SNAPSHOT";
    error.gitCode = "ERR_GIT_EXECUTABLE_NOT_FOUND";

    for (let index = 0; index < 2; index++) {
      repo = await createGitRepository(copyRepository());
      repo.reportBackgroundSnapshotError(error);
      repo.destroy();
    }

    assert.equal(warning.mock.callCount(), 1);
    assert.equal(warning.mock.calls.at(-1).arguments[0], "Git executable could not be started");
    assert.equal(diagnostic.mock.callCount(), 2);
  });
});
