const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { constant } = require("@lumine-code/underscore-plus");
const temporaryDirectory = require("../helpers/temp-directory");

const { createRegistry, FakeRepository, directoryFor } = require("../helpers/repository-registry");

describe("RepositoryRegistry operation queue", () => {
  let registry, repositories;
  beforeEach(() => {
    ({ registry, repositories } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("keeps an active provider implementation alive until its write completes", async (t) => {
    const workdir = temporaryDirectory(t, "active-operation-provider");
    const repository = new FakeRepository(workdir);
    const entered = Promise.withResolvers();
    const commitResult = Promise.withResolvers();
    let destroyCount = 0;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const providerDisposable = registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit() {
            entered.resolve();
            return commitResult.promise;
          },
          destroy() {
            destroyCount++;
          },
        };
      },
    });

    const commit = repository.getOperations().commit("Subject");
    await entered.promise;
    registry.setProjectRoots([]);
    providerDisposable.dispose();
    assert.equal(repository.isDestroyed(), false);
    assert.equal(destroyCount, 0);

    commitResult.resolve("done");
    assert.equal(await commit, "done");
    assert.equal(destroyCount, 1);
    assert.equal(repository.isDestroyed(), true);
  });

  it("serializes writes to one repository and emits operation lifecycle events", async (t) => {
    const workdir = temporaryDirectory(t, "serialized-repository-operations");
    const repository = new FakeRepository(workdir);
    const calls = [];
    const events = [];
    const entered = Promise.withResolvers();
    const firstResult = Promise.withResolvers();
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit(message) {
            calls.push(message);
            if (message === "first") {
              entered.resolve();
              return firstResult.promise;
            }
            return Promise.resolve(message);
          },
        };
      },
    });
    const operations = repository.getOperations();
    operations.onDidQueueOperation((event) => events.push(`queued:${event.id}`));
    operations.onDidStartOperation((event) => events.push(`started:${event.id}`));
    operations.onDidFinishOperation((event) => events.push(`${event.status}:${event.id}`));

    const first = operations.commit("first");
    const second = operations.commit("second");
    await entered.promise;

    assert.deepEqual(calls, ["first"]);
    assert.deepEqual(
      operations.getPendingOperations().map((operation) => operation.status),
      ["running", "queued"],
    );

    firstResult.resolve("first");
    assert.equal(await first, "first");
    assert.equal(await second, "second");
    assert.deepEqual(calls, ["first", "second"]);
    assert.deepEqual(events, [
      "queued:1",
      "queued:2",
      "started:1",
      "succeeded:1",
      "started:2",
      "succeeded:2",
    ]);
    assert.deepEqual(operations.getPendingOperations(), []);
  });

  it("continues a repository queue after a failed write", async (t) => {
    const workdir = temporaryDirectory(t, "failed-queued-operation");
    const repository = new FakeRepository(workdir);
    let callCount = 0;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    registry.addOperationProvider({
      createRepositoryOperations() {
        return {
          commit() {
            callCount++;
            if (callCount === 1) throw new Error("commit failed");
            return "second-commit";
          },
        };
      },
    });

    const first = repository
      .getOperations()
      .commit("first")
      .catch((error) => error.message);
    const second = repository.getOperations().commit("second");

    assert.equal(await first, "commit failed");
    assert.equal(await second, "second-commit");
  });

  for (const stage of ["Queue", "Start", "Finish"]) {
    it(`cleans up a throwing ${stage.toLowerCase()} observer and permits the next repository write`, async (t) => {
      const report = t.mock.method(console, "error", () => {});
      const workdir = temporaryDirectory(t, "throwing-operation-observer");
      const repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      const commit = t.mock.fn(async (message) => message);
      const destroy = t.mock.fn();
      const create = t.mock.fn(constant({ commit, destroy }));
      registry.addOperationProvider({ createRepositoryOperations: create });
      const operations = repository.getOperations();
      const completions = [];
      operations.onDidFinishOperation((operation) => {
        completions.push({
          operation,
          pending: operations.getPendingOperations(),
          destroyed: repository.isDestroyed(),
        });
      });
      const failure = Object.freeze(new Error(`${stage} observer failed`));
      const subscription = operations[`onDid${stage}Operation`](() => {
        subscription.dispose();
        throw failure;
      });

      assert.equal(
        await operations.commit("fault").catch((error) => error),
        stage === "Finish" ? "fault" : failure,
      );

      assert.deepEqual(operations.getPendingOperations(), []);
      assert.equal(completions.length, 1);
      assert.deepEqual(completions[0].pending, []);
      assert.equal(completions[0].destroyed, false);
      assert.equal(completions[0].operation.status, stage === "Finish" ? "succeeded" : "failed");
      assert.equal(completions[0].operation.error, stage === "Finish" ? null : failure);
      assert.deepEqual(
        report.mock.calls.map((call) => call.arguments[0]),
        stage === "Finish" ? [failure] : [],
      );
      if (stage !== "Finish") {
        assert.equal(create.mock.callCount(), 0);
        assert.equal(commit.mock.callCount(), 0);
      }
      assert.equal(await operations.commit("recovery"), "recovery");
      assert.deepEqual(operations.getPendingOperations(), []);
      registry.setProjectRoots([]);
      assert.equal(repository.isDestroyed(), true);
      assert.equal(destroy.mock.callCount(), 1);
    });
  }

  it("selects the current provider when a queued write starts after its predecessor's provider was removed", async (t) => {
    const workdir = temporaryDirectory(t, "provider-changed-before-queued-write");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let finishFirst, startFirst;
    const started = new Promise((resolve) => (startFirst = resolve));
    const destroy = t.mock.fn();
    const oldCommit = t.mock.fn(() => {
      startFirst();
      return new Promise((resolve) => (finishFirst = resolve));
    });
    const oldProvider = registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: oldCommit, destroy }),
    });
    const operations = repository.getOperations();
    const first = operations.commit("first");
    await started;
    const second = operations.commit("second");
    oldProvider.dispose();
    const currentCommit = t.mock.fn(async () => "current-provider");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ commit: currentCommit }),
    });
    assert.equal(destroy.mock.callCount(), 0);
    finishFirst("old-provider");

    assert.equal(await first, "old-provider");
    assert.equal(await second, "current-provider");
    assert.deepEqual(
      oldCommit.mock.calls.map((call) => call.arguments),
      [["first", undefined]],
    );
    assert.deepEqual(
      currentCommit.mock.calls.map((call) => call.arguments),
      [["second", undefined]],
    );
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
  });

  it("preserves a write failure alongside a failing deferred provider destructor", async (t) => {
    const workdir = temporaryDirectory(t, "failed-deferred-provider-cleanup");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const writeFailure = Object.freeze(new Error("Provider write failed"));
    const cleanupFailure = new Error("Provider cleanup failed");
    let startWrite, rejectWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = t.mock.fn(() => {
      throw cleanupFailure;
    });
    const provider = registry.addOperationProvider({
      createRepositoryOperations: () => ({
        commit() {
          startWrite();
          return new Promise((_resolve, reject) => (rejectWrite = reject));
        },
        destroy,
      }),
    });
    const operations = repository.getOperations();
    const failed = operations.commit("fault").catch((error) => error);
    await started;
    provider.dispose();
    assert.equal(destroy.mock.callCount(), 0);
    rejectWrite(writeFailure);

    const failure = await failed;

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [writeFailure, cleanupFailure]);
    assert.equal(failure.errors[0], writeFailure);
    assert.equal(failure.cause, writeFailure);
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(destroy.mock.callCount(), 1);
  });

  it("defers active provider disposal when the entire registry is destroyed", async (t) => {
    const workdir = temporaryDirectory(t, "destroyed-registry-active-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    let startWrite, finishWrite;
    const started = new Promise((resolve) => (startWrite = resolve));
    const destroy = t.mock.fn();
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        commit() {
          startWrite();
          return new Promise((resolve) => (finishWrite = resolve));
        },
        destroy,
      }),
    });
    const operation = repository.getOperations().commit("active");
    await started;
    registry.destroy();
    assert.equal(destroy.mock.callCount(), 0);
    finishWrite("completed write");

    assert.equal(await operation, "completed write");
    assert.equal(destroy.mock.callCount(), 1);
    registry.destroy();
    assert.equal(destroy.mock.callCount(), 1);
  });

  it("disposes and never executes an implementation whose factory unregisters its own provider", async (t) => {
    const workdir = temporaryDirectory(t, "self-unregistered-operation-provider");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const commit = t.mock.fn(async () => "must not run");
    const destroy = t.mock.fn();
    let provider;
    provider = registry.addOperationProvider({
      createRepositoryOperations() {
        provider.dispose();
        return { commit, destroy };
      },
    });
    const operations = repository.getOperations();
    const failure = await operations.commit("obsolete").catch((error) => error);

    assert.equal(failure.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual(operations.getPendingOperations(), []);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(destroy.mock.callCount(), 1);
  });

  for (const multipleFailures of [false, true]) {
    it(`destroys every repository and facade after ${multipleFailures ? "multiple provider destructors throw" : "the first provider destructor throws"}`, (t) => {
      const first = new FakeRepository(temporaryDirectory(t, "destroy-all-first"));
      const second = new FakeRepository(temporaryDirectory(t, "destroy-all-second"));
      repositories.push(first, second);
      registry.setProjectRoots([
        directoryFor(first.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstCleanup = t.mock.fn(() => {
        throw firstFailure;
      });
      const secondCleanup = t.mock.fn(() => {
        if (multipleFailures) throw secondFailure;
      });
      registry.addOperationProvider({
        createRepositoryOperations: ({ repository }) => ({
          commit: async () => "unused",
          destroy: repository === first ? firstCleanup : secondCleanup,
        }),
      });
      registry.operationManager.findOperationImplementation(first, "commit");
      assert.ok(first.getOperations().getCapabilities().includes("commit"));
      registry.operationManager.findOperationImplementation(second, "commit");
      assert.ok(second.getOperations().getCapabilities().includes("commit"));
      const firstDestroyed = t.mock.fn();
      const secondDestroyed = t.mock.fn();
      first.onDidDestroy(firstDestroyed);
      second.onDidDestroy(secondDestroyed);
      let failure;
      try {
        registry.destroy();
      } catch (error) {
        failure = error;
      }

      if (multipleFailures) {
        assert.equal(failure instanceof AggregateError, true);
        assert.deepEqual(failure.errors, [firstFailure, secondFailure]);
        assert.equal(failure.cause, firstFailure);
      } else {
        assert.equal(failure, firstFailure);
      }
      assert.equal(firstCleanup.mock.callCount(), 1);
      assert.equal(secondCleanup.mock.callCount(), 1);
      assert.equal(firstDestroyed.mock.callCount(), 1);
      assert.equal(secondDestroyed.mock.callCount(), 1);
      assert.equal(first.isDestroyed(), true);
      assert.equal(second.isDestroyed(), true);
      assert.equal(first.getOperations(), null);
      assert.equal(second.getOperations(), null);
      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(registry.getForPath(path.join(first.getWorkingDirectory(), "file.txt")), null);
      assert.equal(registry.getForPath(path.join(second.getWorkingDirectory(), "file.txt")), null);
      registry.destroy();
      assert.equal(firstCleanup.mock.callCount(), 1);
    });
  }

  it("removes every implementation and facade and publishes change even when cleanup and removal observers throw", (t) => {
    const workdir = temporaryDirectory(t, "failed-entry-cleanup-notifications");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const cleanupFailure = new Error("Implementation cleanup failed");
    const observerFailure = new Error("Removal observer failed");
    const laterCleanup = t.mock.fn();
    const laterProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: laterCleanup }),
    };
    registry.addOperationProvider(laterProvider);
    const firstCleanup = t.mock.fn(() => {
      throw cleanupFailure;
    });
    const firstProvider = {
      createRepositoryOperations: () => ({ commit: async () => "unused", destroy: firstCleanup }),
    };
    registry.addOperationProvider(firstProvider);
    registry.operationManager.getOperationImplementation(repository, laterProvider);
    registry.operationManager.getOperationImplementation(repository, firstProvider);
    assert.ok(repository.getOperations().getCapabilities().includes("commit"));
    registry.setActiveRepository(repository, { pin: true });
    const activeChanged = t.mock.fn();
    const changed = t.mock.fn();
    const removed = t.mock.fn(() => {
      throw observerFailure;
    });
    registry.onDidChangeActiveRepository(activeChanged);
    registry.onDidRemoveRepository(removed);
    registry.onDidChange(changed);
    let failure;
    try {
      repository.becomeUnavailable();
    } catch (error) {
      failure = error;
    }

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [cleanupFailure, observerFailure]);
    assert.equal(failure.cause, cleanupFailure);
    assert.equal(firstCleanup.mock.callCount(), 1);
    assert.equal(laterCleanup.mock.callCount(), 1);
    assert.equal(repository.getOperations(), null);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(registry.getActiveRepository(), null);
    assert.equal(activeChanged.mock.callCount(), 1);
    assert.equal(activeChanged.mock.calls.at(-1).arguments[0].repository, null);
    assert.deepEqual(
      removed.mock.calls.map((call) => call.arguments),
      [[repository]],
    );
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0].removed, [repository]);
    assert.deepEqual(registry.getRepositories(), []);
    assert.equal(registry.getForPath(path.join(workdir, "file.txt")), null);
  });

  it("removes a provider from every entry and publishes its removal after the first destructor throws", (t) => {
    const first = new FakeRepository(temporaryDirectory(t, "remove-provider-first"));
    const second = new FakeRepository(temporaryDirectory(t, "remove-provider-second"));
    repositories.push(first, second);
    registry.setProjectRoots([
      directoryFor(first.getWorkingDirectory()),
      directoryFor(second.getWorkingDirectory()),
    ]);
    const cleanupFailure = new Error("First implementation cleanup failed");
    const firstCleanup = t.mock.fn(() => {
      throw cleanupFailure;
    });
    const secondCleanup = t.mock.fn();
    const provider = registry.addOperationProvider({
      createRepositoryOperations: ({ repository }) => ({
        commit: async () => "unused",
        destroy: repository === first ? firstCleanup : secondCleanup,
      }),
    });
    const firstOperations = first.getOperations();
    const secondOperations = second.getOperations();
    registry.operationManager.findOperationImplementation(first, "commit");
    assert.ok(firstOperations.getCapabilities().includes("commit"));
    registry.operationManager.findOperationImplementation(second, "commit");
    assert.ok(secondOperations.getCapabilities().includes("commit"));
    const changed = t.mock.fn();
    registry.onDidChange(changed);
    let failure;
    try {
      provider.dispose();
    } catch (error) {
      failure = error;
    }

    assert.equal(failure, cleanupFailure);
    assert.equal(firstCleanup.mock.callCount(), 1);
    assert.equal(secondCleanup.mock.callCount(), 1);
    assert.deepEqual(firstOperations.getCapabilities(), []);
    assert.deepEqual(secondOperations.getCapabilities(), []);
    assert.equal(first.isDestroyed(), false);
    assert.equal(second.isDestroyed(), false);
    assert.equal(first.getOperations(), firstOperations);
    assert.equal(second.getOperations(), secondOperations);
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(changed.mock.calls.at(-1).arguments[0].updated, [first, second]);
    provider.dispose();
    assert.equal(firstCleanup.mock.callCount(), 1);
  });

  it("runs writes to different repositories in parallel", async (t) => {
    const firstPath = temporaryDirectory(t, "parallel-repository-one");
    const secondPath = temporaryDirectory(t, "parallel-repository-two");
    const firstRepository = new FakeRepository(firstPath);
    const secondRepository = new FakeRepository(secondPath);
    const started = [];
    const operationIds = [];
    const bothStarted = Promise.withResolvers();
    const writes = Promise.withResolvers();
    repositories.push(firstRepository, secondRepository);
    registry.setProjectRoots([directoryFor(firstPath), directoryFor(secondPath)]);
    registry.onDidQueueOperation(({ id }) => operationIds.push(id));
    registry.addOperationProvider({
      createRepositoryOperations({ workingDirectory }) {
        return {
          commit() {
            started.push(workingDirectory);
            if (started.length === 2) bothStarted.resolve();
            return writes.promise;
          },
        };
      },
    });

    const first = firstRepository.getOperations().commit("first");
    const second = secondRepository.getOperations().commit("second");
    await bothStarted.promise;

    assert.deepEqual(started, [firstPath, secondPath]);
    assert.deepEqual(operationIds, [1, 2]);
    writes.resolve();
    await Promise.all([first, second]);
  });
});
