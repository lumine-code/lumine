const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
} = require("../../helpers/repository-registry");

function returningInOrder(values) {
  return () => values.shift();
}

describe("RepositoryRegistry workflows", () => {
  let registry, repositories;
  beforeEach(() => {
    ({ registry, repositories } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  describe("repository workflows", () => {
    let repository, operations, calls;

    beforeEach((t) => {
      const workdir = temporaryDirectory(t, "repository-workflow");
      repository = new FakeRepository(workdir);
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(workdir)]);
      operations = repository.getOperations();
      calls = [];
    });

    it("holds one write turn for every workflow step", async () => {
      const staged = Promise.withResolvers();
      const continueWorkflow = Promise.withResolvers();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            calls.push("stage");
            staged.resolve();
          },
          commit: async (message) => {
            calls.push(message);
            return message;
          },
        }),
      });
      const workflow = operations.runWorkflow("stage-and-commit", async (direct) => {
        await direct.stageFiles(["a.txt"]);
        await continueWorkflow.promise;
        return direct.commit("workflow commit");
      });
      await staged.promise;
      const separate = operations.commit("separate commit");
      assert.deepEqual(calls, ["stage"]);
      continueWorkflow.resolve();
      assert.equal(await workflow, "workflow commit");
      assert.equal(await separate, "separate commit");
      assert.deepEqual(calls, ["stage", "workflow commit", "separate commit"]);
    });

    it("rejects a saved direct facade after its callback has closed", async (t) => {
      const commit = t.mock.fn(async () => "created");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      let saved;
      assert.equal(
        await operations.runWorkflow("capture", (direct) => {
          saved = direct;
          return "captured";
        }),
        "captured",
      );
      assert.equal(saved.isAvailable("commit"), false);
      for (const invoke of [
        () => saved.commit("escaped"),
        () => saved.execute("commit", "escaped"),
      ]) {
        const failure = await invoke().catch((error) => error);
        assert.equal(failure.code, "ERR_GIT_WORKFLOW_CLOSED");
        assert.equal(failure.outcome, "not-started");
      }
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(await operations.commit("normal queued write"), "created");
    });

    it("keeps an unawaited accepted step in the write turn until its backend finishes", async () => {
      const started = Promise.withResolvers();
      const completed = Promise.withResolvers();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: () => {
            calls.push("stage");
            started.resolve();
            return completed.promise;
          },
          commit: async () => {
            calls.push("commit");
            return "committed";
          },
        }),
      });
      let saved;
      let settled = false;
      const workflow = operations
        .runWorkflow("unawaited-stage", (direct) => {
          saved = direct;
          void direct.stageFiles(["a.txt"]);
          return "callback completed";
        })
        .then((value) => {
          settled = true;
          return value;
        });
      await started.promise;
      const following = operations.commit("following");
      assert.equal(saved.isAvailable("commit"), false);
      assert.equal(settled, false);
      assert.deepEqual(calls, ["stage"]);
      completed.resolve("staged");
      assert.equal(await workflow, "callback completed");
      assert.equal(await following, "committed");
      assert.deepEqual(calls, ["stage", "commit"]);
    });

    it("reports an unawaited failed step with its original error before any completed write", async () => {
      const failure = new Error("Stage failed");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            throw failure;
          },
        }),
      });
      const result = await operations
        .runWorkflow("unawaited-failure", (direct) => {
          void direct.stageFiles(["a.txt"]);
          return "must not succeed";
        })
        .catch((error) => error);
      assert.equal(result, failure);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("reports a failed accepted step after a completed commit as partial without replay", async (t) => {
      const failure = new Error("Push failed");
      const commit = t.mock.fn(async () => "created");
      const push = t.mock.fn(async () => {
        throw failure;
      });
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit, push }) });
      const result = await operations
        .runWorkflow("unawaited-push", async (direct) => {
          await direct.commit("Subject");
          void direct.push("origin", "main");
        })
        .catch((error) => error);
      assert.equal(result.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.deepEqual(result.completedSteps, ["commit"]);
      assert.equal(result.cause, failure);
      assert.equal(commit.mock.callCount(), 1);
      assert.equal(push.mock.callCount(), 1);
    });

    it("preserves an unknown outcome from an unawaited accepted write", async () => {
      const failure = Object.assign(new Error("Worker exited"), {
        outcome: "unknown",
        retriable: false,
      });
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: async () => "created",
          push: async () => {
            throw failure;
          },
        }),
      });
      const result = await operations
        .runWorkflow("unknown-push", async (direct) => {
          await direct.commit("Subject");
          void direct.push("origin", "main");
        })
        .catch((error) => error);
      assert.equal(result, failure);
      assert.equal(result.outcome, "unknown");
    });

    it("serializes direct steps submitted concurrently", async () => {
      const started = Promise.withResolvers();
      const completed = Promise.withResolvers();
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: () => {
            calls.push("stage");
            started.resolve();
            return completed.promise;
          },
          commit: async () => {
            calls.push("commit");
            return "committed";
          },
        }),
      });
      const workflow = operations.runWorkflow("parallel-submissions", (direct) =>
        Promise.all([direct.stageFiles(["a.txt"]), direct.commit("Subject")]),
      );
      await started.promise;
      assert.deepEqual(calls, ["stage"]);
      completed.resolve("staged");
      assert.deepEqual(await workflow, ["staged", "committed"]);
      assert.deepEqual(calls, ["stage", "commit"]);
    });

    it("drains accepted steps on cancellation and prevents a later queued mutation", async (t) => {
      const started = Promise.withResolvers();
      const completed = Promise.withResolvers();
      const controller = new AbortController();
      const failure = new Error("Workflow cancelled");
      const stageFiles = t.mock.fn(async () => "must not stage");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: () => {
            started.resolve();
            return completed.promise;
          },
          stageFiles,
        }),
      });
      let settled = false;
      const workflow = operations
        .runWorkflow(
          "cancel-queued-step",
          (direct) => {
            void direct.commit("Subject");
            void direct.stageFiles(["a.txt"]);
          },
          { signal: controller.signal },
        )
        .catch((error) => {
          settled = true;
          return error;
        });
      await started.promise;
      controller.abort(failure);
      assert.equal(settled, false);
      completed.resolve("created despite cancellation");
      const result = await workflow;
      assert.equal(result.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.equal(result.cause, failure);
      assert.deepEqual(result.completedSteps, ["commit"]);
      assert.equal(stageFiles.mock.callCount(), 0);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("does not start an accepted successor after its predecessor fails", async (t) => {
      const failure = new Error("Stage failed");
      const commit = t.mock.fn(async () => "must not commit");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          stageFiles: async () => {
            throw failure;
          },
          commit,
        }),
      });
      const result = await operations
        .runWorkflow("stop-on-failure", (direct) => {
          void direct.stageFiles(["a.txt"]);
          void direct.commit("Subject");
        })
        .catch((error) => error);
      assert.equal(result, failure);
      assert.equal(commit.mock.callCount(), 0);
    });

    it("keeps a successful workflow successful when its final refresh fails", async (t) => {
      const failure = new Error("Refresh failed");
      const warning = t.mock.method(registry.operationManager, "reportRefreshFailure", () => {});
      t.mock.method(registry.operationManager, "refreshRepositoryAfterOperation", async () => {
        throw failure;
      });
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "created" }),
      });
      assert.equal(
        await operations.runWorkflow("refresh-failure", (direct) => direct.commit("Subject")),
        "created",
      );
      assert.deepEqual(
        warning.mock.calls.map((call) => call.arguments),
        [[repository, failure]],
      );
    });

    it("reports completed steps after a later capability is unavailable without replaying them", async (t) => {
      const commit = t.mock.fn(async () => "created commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .runWorkflow("commit-and-push", async (direct) => {
          await direct.commit("Subject");
          await direct.push("origin", "main");
        })
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_WORKFLOW_PARTIAL");
      assert.equal(failure.outcome, "partial");
      assert.equal(failure.retriable, false);
      assert.deepEqual(failure.completedSteps, ["commit"]);
      assert.equal(failure.cause.code, "ERR_REPOSITORY_OPERATION_UNAVAILABLE");
      assert.deepEqual(
        commit.mock.calls.map((call) => call.arguments),
        [["Subject", {}]],
      );
      assert.deepEqual(operations.getPendingOperations(), []);
      assert.equal(await operations.commit("later"), "created commit");
      assert.equal(commit.mock.callCount(), 2);
    });

    it("refuses an expected HEAD mismatch before invoking a write", async (t) => {
      repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
      const commit = t.mock.fn(async () => "must not commit");
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });
      const failure = await operations
        .commit("Subject", {
          expectedHead: { name: "feature", oid: "b".repeat(40) },
        })
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_CONTEXT_CHANGED");
      assert.equal(failure.outcome, "not-started");
      assert.equal(commit.mock.callCount(), 0);
    });

    it("checks the fresh HEAD for protected writes without refreshing status", async (t) => {
      repository.statusSnapshot.head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = t.mock.fn(async () => ({ name: "main", oid: "b".repeat(40) }));
      const values = { "git.protectCommits": true, "git.protectedBranches": ["main"] };
      t.mock.method(registry.config, "get", (key) => values[key]);
      const commit = t.mock.fn();
      registry.addOperationProvider({ createRepositoryOperations: () => ({ commit }) });

      const signal = new AbortController().signal;
      await assert.rejects(operations.commit("Subject", { signal }), {
        code: "ERR_GIT_OPERATION_BLOCKED",
        outcome: "not-started",
      });

      assert.deepEqual(
        repository.readHead.mock.calls.map((call) => call.arguments),
        [[{ priority: "interactive", signal }]],
      );
      assert.equal(repository.refreshStatusSnapshotCount, 0);
      assert.equal(commit.mock.callCount(), 0);
    });

    it("checks the captured HEAD once before a workflow that creates its own commit", async () => {
      const capturedHead = { name: "feature", oid: "a".repeat(40) };
      repository.statusSnapshot.head = capturedHead;
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          commit: async () => {
            calls.push("commit");
            repository.statusSnapshot.head = { name: "feature", oid: "b".repeat(40) };
            return "created commit";
          },
          push: async () => {
            calls.push("push");
            return "pushed";
          },
        }),
      });
      assert.equal(
        await operations.runWorkflow(
          "commit-and-push",
          async (direct) => {
            await direct.commit("Subject");
            return direct.push("origin", "feature");
          },
          { expectedHead: capturedHead },
        ),
        "pushed",
      );
      assert.deepEqual(calls, ["commit", "push"]);
    });

    for (const name of ["commit", "push"]) {
      it(`protects ${name} through every named and raw write facade`, async (t) => {
        repository.statusSnapshot.head = { name: "main", oid: "a".repeat(40) };
        const values = {
          "git.protectCommits": true,
          "git.protectPushes": true,
          "git.protectedBranches": ["main"],
        };
        t.mock.method(registry.config, "get", (key) => values[key]);
        const named = t.mock.fn(async () => "must not write");
        const raw = t.mock.fn(async () => "must not write");
        registry.addOperationProvider({
          executeGit: raw,
          createRepositoryOperations: () => ({ [name]: named, executeGit: raw }),
        });
        const args = name === "commit" ? ["Subject"] : ["origin", "main"];
        const rawArgs =
          name === "commit" ? ["commit", "-m", "Subject"] : ["push", "origin", "main"];
        for (const invoke of [
          () => operations[name](...args),
          () => operations.execute(name, ...args),
          () => registry.performOperation(repository, name, args),
          () => operations.runWorkflow(`protected-${name}`, (direct) => direct[name](...args)),
          () => operations.executeGit(rawArgs),
          () => registry.executeGit(rawArgs, repository.getWorkingDirectory()),
          () =>
            operations.executeGit([
              "-c",
              "color.ui=false",
              "-C",
              repository.getWorkingDirectory(),
              ...rawArgs,
            ]),
        ]) {
          const failure = await invoke().catch((error) => error);
          assert.equal(failure.code, "ERR_GIT_OPERATION_BLOCKED");
          assert.equal(failure.outcome, "not-started");
        }
        assert.equal(named.mock.callCount(), 0);
        assert.equal(raw.mock.callCount(), 0);
      });
    }

    it("confirms raw force pushes before invoking the transport", async (t) => {
      t.mock.method(registry.config, "get", (key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = t.mock.fn(async () => 1);
      const executeGit = t.mock.fn(async () => "must not push");
      registry.addOperationProvider({
        executeGit,
        createRepositoryOperations: () => ({ executeGit }),
      });
      const failure = await operations
        .executeGit(["-c", "color.ui=false", "push", "--force", "origin", "main"])
        .catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_OPERATION_CANCELLED");
      assert.equal(registry.operationManager.workflowPolicy.confirm.mock.callCount(), 1);
      assert.equal(executeGit.mock.callCount(), 0);
    });

    it("rechecks the fresh HEAD after force-push confirmation", async (t) => {
      const head = { name: "feature", oid: "a".repeat(40) };
      repository.readHead = t.mock.fn(
        returningInOrder([
          Promise.resolve(head),
          Promise.resolve({ ...head, oid: "b".repeat(40) }),
        ]),
      );
      t.mock.method(registry.config, "get", (key) => key === "git.confirmForcePush");
      registry.operationManager.workflowPolicy.confirm = t.mock.fn(async () => 0);
      const push = t.mock.fn();
      registry.addOperationProvider({ createRepositoryOperations: () => ({ push }) });

      await assert.rejects(operations.push("origin", "feature", { force: true }), {
        code: "ERR_GIT_CONTEXT_CHANGED",
        outcome: "not-started",
      });
      assert.equal(repository.readHead.mock.callCount(), 2);
      assert.equal(registry.operationManager.workflowPolicy.confirm.mock.callCount(), 1);
      assert.equal(repository.refreshStatusSnapshotCount, 0);
      assert.equal(push.mock.callCount(), 0);
    });

    it("queues raw repository writes behind named writes", async (t) => {
      const writing = Promise.withResolvers();
      const completeWrite = Promise.withResolvers();
      const executeGit = t.mock.fn(async () => {
        calls.push("raw");
        return "raw result";
      });
      registry.addOperationProvider({
        executeGit,
        createRepositoryOperations: () => ({
          commit: () => {
            calls.push("commit");
            writing.resolve();
            return completeWrite.promise;
          },
          executeGit,
        }),
      });
      const committing = operations.commit("Subject");
      await writing.promise;
      const raw = registry.executeGit(
        ["config", "core.filemode", "true"],
        repository.getWorkingDirectory(),
      );
      assert.deepEqual(calls, ["commit"]);
      completeWrite.resolve("commit result");
      assert.equal(await committing, "commit result");
      assert.equal(await raw, "raw result");
      assert.deepEqual(calls, ["commit", "raw"]);
    });
  });
});
