const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry operation refresh", () => {
  let registry, repositories;
  beforeEach(() => {
    ({ registry, repositories } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("removes a stale entry when a manual mutation reports its descriptor unavailable", async (t) => {
    const workdir = temporaryDirectory(t, "unavailable-operation-repository");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const error = new Error("Git repository is unavailable");
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    error.reason = "worktree-marker-missing";
    const removed = t.mock.fn();
    const unavailable = t.mock.fn((unavailableError) => {
      try {
        repository.becomeUnavailable(unavailableError);
      } catch {
        // GitRepository isolates lifecycle observers from the canonical error.
      }
    });
    repository.signalRepositoryUnavailable = unavailable;
    repository.onDidDestroy(() => {
      throw new Error("destroy observer failed");
    });
    registry.onDidRemoveRepository(removed);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => {
            throw error;
          },
        };
      },
    });

    await assert.rejects(
      repository.getOperations().commit("Subject"),
      (thrown) => thrown === error,
    );

    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[repository]],
    );
    assert.deepEqual(
      unavailable.mock.calls.map((call) => call.arguments),
      [[error]],
    );
    assert.equal(repository.isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("right-sizes the post-operation refresh from the implementation's hint", async (t) => {
    const workdir = temporaryDirectory(t, "operation-refresh-hints");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let hint;
    const hintCalls = [];
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => "created-commit",
          getOperationRefreshHint(name, args) {
            hintCalls.push([name, args]);
            return hint;
          },
        };
      },
    });
    const operations = repository.getOperations();
    const counts = () => [
      repository.refreshStatusSnapshotCount,
      repository.refreshRefsSnapshotCount,
    ];

    hint = "none";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [0, 0]);

    hint = "status";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [1, 0]);

    hint = "refs";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [1, 1]);

    hint = "both";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [2, 2]);

    // Unknown hint values refresh both snapshots — the safe default.
    hint = "everything";
    await operations.commit("Subject");
    assert.deepEqual(counts(), [3, 3]);

    assert.equal(hintCalls[0][0], "commit");
    assert.equal(hintCalls[0][1][0], "Subject");
  });

  it("refreshes both snapshots when the refresh hint getter throws", async (t) => {
    const workdir = temporaryDirectory(t, "throwing-refresh-hint");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit: async () => "created-commit",
          getOperationRefreshHint() {
            throw new Error("broken hint");
          },
        };
      },
    });

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    assert.equal(repository.refreshRefsSnapshotCount, 1);
  });

  it("waits for refs freshness before resolving a completed write", async (t) => {
    const workdir = temporaryDirectory(t, "awaited-refs-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const refsStarted = Promise.withResolvers();
    const refsFinished = Promise.withResolvers();
    repository.refreshRefsSnapshot = () => {
      refsStarted.resolve();
      return refsFinished.promise;
    };
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: async () => "created-commit" }),
    });
    let resolved = false;
    const operation = repository
      .getOperations()
      .commit("Subject")
      .then((value) => {
        resolved = true;
        return value;
      });
    await refsStarted.promise;
    assert.equal(resolved, false);
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    refsFinished.resolve();
    assert.equal(await operation, "created-commit");
  });

  it("does not merge refs into a pending post-operation status refresh", async (t) => {
    const workdir = temporaryDirectory(t, "pending-status-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const statusStarted = Promise.withResolvers();
    const status = Promise.withResolvers();
    repository.refreshStatusSnapshot = () => {
      statusStarted.resolve();
      return status.promise;
    };
    repository.refreshRefsSnapshot = t.mock.fn(async () => undefined);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    const operation = repository.getOperations().commit("Subject");
    await statusStarted.promise;
    assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 0);

    status.resolve();
    assert.equal(await operation, "created-commit");
    assert.notEqual(repository.refreshRefsSnapshot.mock.callCount(), 0);
  });

  it("reports a failed awaited refs refresh without changing write success", async (t) => {
    const warnings = [];
    const workdir = temporaryDirectory(t, "failed-refs-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.notificationManager = { addWarning: (...args) => warnings.push(args) };
    const started = Promise.withResolvers();
    const completed = Promise.withResolvers();
    repository.refreshRefsSnapshot = () => {
      started.resolve();
      return completed.promise;
    };
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: async () => "created-commit" }),
    });
    const operation = repository.getOperations().commit("Subject");
    await started.promise;
    completed.reject(new Error("refs refresh failed"));
    assert.equal(await operation, "created-commit");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1].detail, "refs refresh failed");
  });

  it("routes post-operation refresh failures through the repository dedupe gate", async (t) => {
    const warnings = [];
    const reports = [];
    const workdir = temporaryDirectory(t, "failed-operation-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.notificationManager = { addWarning: (...args) => warnings.push(args) };
    const refreshError = new Error("snapshot failed");
    refreshError.code = "ERR_GIT_COMMAND_FAILED";
    repository.refreshStatusSnapshot = async () => Promise.reject(refreshError);
    repository.refreshRefsSnapshot = async () => Promise.reject(refreshError);
    let reported = false;
    repository.reportBackgroundSnapshotError = (error) => {
      if (reported) return;
      reported = true;
      reports.push(error);
    };
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(reports, [refreshError]);
    assert.deepEqual(warnings, []);
  });

  it("uses service providers before the built-in fallback provider", async (t) => {
    const workdir = temporaryDirectory(t, "fallback-operation-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider(
      {
        createRepositoryOperations() {
          return { commit: async () => "fallback" };
        },
      },
      { fallback: true },
    );
    const override = registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "override" };
      },
    });

    assert.equal(await repository.getOperations().commit("Subject"), "override");
    override.dispose();
    assert.equal(await repository.getOperations().commit("Subject"), "fallback");
  });

  it("does not report a successful write as failed when cache refresh fails", async (t) => {
    const workdir = temporaryDirectory(t, "failed-operation-refresh");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    repository.refreshStatusSnapshot = async () => {
      throw new Error("refresh failed");
    };
    registry.addOperationProvider({
      createRepositoryOperations() {
        return { commit: async () => "created-commit" };
      },
    });

    assert.equal(await repository.getOperations().commit("Subject"), "created-commit");
  });

  for (const reporter of ["repository", "notification"]) {
    it(`preserves a successful write when both the read cache and its ${reporter} reporter fail`, async (t) => {
      const workdir = temporaryDirectory(t, "throwing-cache-refresh-reporter");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const cacheFailure = new Error("Status cache refresh failed");
      const reporterFailure = new Error("Refresh failure reporter failed");
      t.mock.method(repository, "refreshStatusSnapshot", async () => {
        throw cacheFailure;
      });
      const report = t.mock.fn(() => {
        throw reporterFailure;
      });
      if (reporter === "repository") repository.reportBackgroundSnapshotError = report;
      else registry.notificationManager = { addWarning: report };
      const logError = t.mock.method(console, "error", () => {});
      const commit = t.mock.fn(async () => "created-commit");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit,
          getOperationRefreshHint: () => "status",
        }),
      });
      const operations = repository.getOperations();
      const finished = [];
      operations.onDidFinishOperation((event) => finished.push(event));

      assert.equal(await operations.commit("Subject"), "created-commit");

      assert.equal(commit.mock.callCount(), 1);
      assert.equal(report.mock.callCount(), 1);
      assert.equal(logError.mock.callCount(), 1);
      const [message, reportedCacheFailure, reportedReporterFailure] =
        logError.mock.calls.at(-1).arguments;
      assert.equal(typeof message, "string");
      assert.equal(reportedCacheFailure, cacheFailure);
      assert.equal(reportedReporterFailure, reporterFailure);
      assert.equal(finished.length, 1);
      assert.equal(finished[0].status, "succeeded");
      assert.equal(finished[0].error, null);
      assert.deepEqual(operations.getPendingOperations(), []);
    });
  }

  it("reports an unavailable operation with a stable error code", async (t) => {
    const workdir = temporaryDirectory(t, "unavailable-operation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    let error;
    try {
      await repository.getOperations().push("origin", "main");
    } catch (caughtError) {
      error = caughtError;
    }

    assert.equal(error.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    assert.equal(error.operation, "push");
  });

  it("only exposes explicitly declared provider extensions", async (t) => {
    const workdir = temporaryDirectory(t, "custom-operation-capability");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      getRepositoryOperationCapabilities: () => ["customWrite"],
      createRepositoryOperations() {
        return {
          customWrite: async () => "custom-result",
          internalHelper: async () => "must-not-be-public",
          getCapabilities: () => ["customWrite"],
        };
      },
    });

    const operations = repository.getOperations();
    assert.ok(operations.getCapabilities().includes("customWrite"));
    assert.equal(await operations.execute("customWrite"), "custom-result");
    assert.equal(operations.isAvailable("internalHelper"), false);
  });
});
