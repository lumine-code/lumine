const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry workspace operations", () => {
  let registry, repositories;
  beforeEach(() => {
    ({ registry, repositories } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("initializes and registers a repository through a workspace provider", async (t) => {
    const workdir = temporaryDirectory(t, "initialized-repository");
    let initializeOptions;
    registry.addOperationProvider({
      async initializeRepository(directoryPath, options) {
        initializeOptions = options;
        repositories.push(new FakeRepository(directoryPath));
      },
    });

    assert.equal(registry.canPerformWorkspaceOperation("initialize"), true);
    assert.deepEqual(registry.getWorkspaceOperationCapabilities(), ["initialize"]);
    const repository = await registry.initialize(workdir, { initialBranch: "main" });

    assert.equal(repository, repositories[0]);
    assert.deepEqual(initializeOptions, { initialBranch: "main" });
    assert.deepEqual(registry.getRepositories(), [repository]);
    registry.setProjectRoots([]);
    assert.equal(repository.isDestroyed(), false);
    registry.forget(repository);
    assert.equal(repository.isDestroyed(), true);
  });

  it("clones and registers a repository through a workspace provider", async (t) => {
    const destinationPath = path.join(temporaryDirectory(t, "clone-parent"), "cloned");
    let cloneArguments;
    registry.addOperationProvider({
      async cloneRepository(remoteUrl, workdir, options) {
        cloneArguments = { remoteUrl, workdir, options };
        repositories.push(new FakeRepository(workdir));
      },
    });

    const repository = await registry.clone("https://example.com/repository.git", destinationPath, {
      branch: "main",
    });

    assert.deepEqual(cloneArguments, {
      remoteUrl: "https://example.com/repository.git",
      workdir: destinationPath,
      options: { branch: "main" },
    });
    assert.equal(repository, repositories[0]);
    assert.equal(registry.getForPath(path.join(destinationPath, "README.md")), repository);
  });

  describe("workspace operation queues", () => {
    let destination, created, initialize, clone, provider;

    beforeEach((t) => {
      destination = path.join(temporaryDirectory(t, "queued-workspace-operations"), "repository");
      created = { created: true };
      t.mock.method(registry.operationManager, "registerCreatedRepository", async () => created);
      initialize = t.mock.fn(async () => undefined);
      clone = t.mock.fn(async () => undefined);
      provider = registry.addOperationProvider({
        initializeRepository: initialize,
        cloneRepository: clone,
      });
    });

    for (const stage of ["Queue", "Start", "Finish"]) {
      it(`cleans up a throwing workspace ${stage.toLowerCase()} observer and recovers on the same path`, async (t) => {
        const report = t.mock.method(console, "error", () => {});
        const failure = Object.freeze(new Error(`${stage} observer failed`));
        const finished = [];
        registry.onDidFinishOperation((operation) => {
          finished.push({ operation, pending: registry.getPendingOperations() });
        });
        const subscription = registry[`onDid${stage}Operation`](() => {
          subscription.dispose();
          throw failure;
        });

        assert.equal(
          await registry.initialize(destination).catch((error) => error),
          stage === "Finish" ? created : failure,
        );

        assert.deepEqual(registry.getPendingOperations(), []);
        assert.equal(initialize.mock.callCount(), stage === "Finish" ? 1 : 0);
        assert.equal(
          registry.operationManager.registerCreatedRepository.mock.callCount(),
          stage === "Finish" ? 1 : 0,
        );
        assert.equal(finished.length, 1);
        assert.equal(finished[0].operation.repository, null);
        assert.equal(finished[0].operation.workingDirectory, destination);
        assert.equal(finished[0].operation.status, stage === "Finish" ? "succeeded" : "failed");
        assert.equal(finished[0].operation.error, stage === "Finish" ? null : failure);
        assert.deepEqual(
          report.mock.calls.map((call) => call.arguments[0]),
          stage === "Finish" ? [failure] : [],
        );
        assert.deepEqual(finished[0].pending, []);
        assert.equal(await registry.clone("remote", destination), created);
        assert.equal(clone.mock.callCount(), 1);
        assert.deepEqual(registry.getPendingOperations(), []);
      });
    }

    it("keeps reentrant initialize and clone calls at aliased destinations in FIFO order", async () => {
      const alias = `${destination}${path.sep}child${path.sep}..`;
      const firstWrite = Promise.withResolvers();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      let cloning;
      registry.onDidQueueOperation((operation) => {
        if (operation.name === "initialize") cloning = registry.clone("remote", alias);
      });
      const initializing = registry.initialize(destination);
      await nextTurn();

      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 0);
      firstWrite.resolve();
      assert.equal(await initializing, created);
      assert.equal(await cloning, created);
      assert.deepEqual(clone.mock.calls.at(-1).arguments, ["remote", alias, undefined]);
      assert.deepEqual(
        registry.operationManager.registerCreatedRepository.mock.calls.map(
          (call) => call.arguments,
        ),
        [
          [destination, "initialize"],
          [alias, "clone"],
        ],
      );
    });

    it("does not let a failed queued slot release a path queue or overtake an active initialize", async () => {
      const firstWrite = Promise.withResolvers();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      const initializing = registry.initialize(destination);
      await nextTurn();
      const failure = new Error("Queued workspace observer failed");
      const subscription = registry.onDidQueueOperation(() => {
        subscription.dispose();
        throw failure;
      });
      let rejected = false;
      const failed = registry.clone("failed", destination).catch((error) => {
        rejected = true;
        return error;
      });
      await nextTurn();
      const successor = registry.clone("successor", destination);
      await nextTurn();

      assert.equal(rejected, true);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      firstWrite.resolve();
      assert.equal(await failed, failure);
      assert.equal(await initializing, created);
      assert.equal(await successor, created);
      assert.equal(clone.mock.callCount(), 1);
      assert.equal(clone.mock.calls.at(-1).arguments[0], "successor");
    });

    it("runs repository creation at different destinations in parallel", async (t) => {
      const writes = Promise.withResolvers();
      initialize.mock.mockImplementation(() => writes.promise);
      clone.mock.mockImplementation(() => writes.promise);
      const other = path.join(temporaryDirectory(t, "parallel-workspace-operation"), "repository");
      const first = registry.initialize(destination);
      const second = registry.clone("remote", other);
      await nextTurn();

      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 1);
      assert.deepEqual(
        registry.getPendingOperations().map(({ status }) => status),
        ["running", "running"],
      );
      writes.resolve();
      assert.equal(await first, created);
      assert.equal(await second, created);
    });

    it("selects the provider when a queued workspace operation starts", async (t) => {
      const firstWrite = Promise.withResolvers();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      const initializing = registry.initialize(destination);
      await nextTurn();
      const cloning = registry.clone("remote", destination);
      provider.dispose();
      const currentClone = t.mock.fn(async () => undefined);
      registry.addOperationProvider({ cloneRepository: currentClone });
      firstWrite.resolve();

      assert.equal(await initializing, created);
      assert.equal(await cloning, created);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(currentClone.mock.callCount(), 1);
      assert.deepEqual(currentClone.mock.calls.at(-1).arguments, [
        "remote",
        destination,
        undefined,
      ]);
    });

    it("rejects active late success and queued creation after destroy without executing or registering more work", async () => {
      const firstWrite = Promise.withResolvers();
      initialize.mock.mockImplementation(() => firstWrite.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await nextTurn();
      const cloning = registry.clone("remote", destination).catch((error) => error);
      registry.destroy();
      firstWrite.resolve();

      const firstFailure = await initializing;
      const queuedFailure = await cloning;
      assert.ok(firstFailure.message.includes("destroyed RepositoryRegistry"));
      assert.ok(queuedFailure.message.includes("destroyed RepositoryRegistry"));
      assert.equal(initialize.mock.callCount(), 1);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("preserves a provider's actual rejection after the registry is destroyed", async () => {
      const write = Promise.withResolvers();
      const original = Object.freeze(new Error("Initialize provider failed during shutdown"));
      initialize.mock.mockImplementation(() => write.promise);
      const initializing = registry.initialize(destination).catch((error) => error);
      await nextTurn();
      registry.destroy();
      write.reject(original);

      assert.equal(await initializing, original);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("preserves shared ids and insertion order across workspace keys and each original aliased path", async (t) => {
      const writes = Promise.withResolvers();
      initialize.mock.mockImplementation(() => writes.promise);
      clone.mock.mockImplementation(() => writes.promise);
      const repository = new FakeRepository(temporaryDirectory(t, "shared-operation-ids"));
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(repository.getWorkingDirectory())]);
      registry.addOperationProvider({
        createRepositoryOperations: () => ({
          async commit() {
            await writes.promise;
            return "repo-write";
          },
        }),
      });
      const events = [];
      registry.onDidQueueOperation((operation) => events.push(operation));
      registry.onDidStartOperation((operation) => events.push(operation));
      registry.onDidFinishOperation((operation) => events.push(operation));
      const other = path.join(temporaryDirectory(t, "workspace-metadata-key"), "repository");
      const alias = `${destination}${path.sep}child${path.sep}..`;
      const repositoryWrite = repository.getOperations().commit("held");
      const first = registry.initialize(destination);
      const second = registry.clone("remote", other);
      const third = registry.clone("remote", alias);
      await nextTurn();
      const pending = registry.getPendingOperations();
      const workspacePending = pending.filter(({ repository }) => repository === null);

      assert.deepEqual(
        pending.map(({ id }) => id),
        [1, 2, 3, 4],
      );
      assert.deepEqual(
        workspacePending.map(({ id }) => id),
        [2, 3, 4],
      );
      assert.deepEqual(
        workspacePending.map(({ workingDirectory }) => workingDirectory),
        [destination, other, alias],
      );
      assert.deepEqual(
        workspacePending.map(({ status }) => status),
        ["running", "running", "queued"],
      );
      writes.resolve();
      assert.equal(await repositoryWrite, "repo-write");
      await Promise.all([first, second, third]);
      for (const operation of events.filter(({ repository }) => repository === null)) {
        assert.equal(operation.workingDirectory, [destination, other, alias][operation.id - 2]);
      }
      assert.deepEqual(registry.getPendingOperations(), []);
    });

    it("returns rejected Promises for invalid destination paths without pending work", async () => {
      for (const invalid of [null, undefined, 42]) {
        let initializing, cloning;
        assert.doesNotThrow(() => {
          initializing = registry.initialize(invalid);
          cloning = registry.clone("remote", invalid);
        });
        await assert.rejects(initializing);
        await assert.rejects(cloning);
        assert.deepEqual(registry.getPendingOperations(), []);
      }
      assert.equal(initialize.mock.callCount(), 0);
      assert.equal(clone.mock.callCount(), 0);
      assert.equal(registry.operationManager.registerCreatedRepository.mock.callCount(), 0);
    });

    for (const stage of ["provider", "discovery"]) {
      it(`preserves a ${stage} failure when the workspace finish observer also throws`, async () => {
        const original = Object.freeze(new Error(`${stage} failed`));
        const finishFailure = new Error("Workspace finish observer failed");
        const failing =
          stage === "provider" ? initialize : registry.operationManager.registerCreatedRepository;
        failing.mock.mockImplementation(async () => {
          throw original;
        });
        registry.onDidFinishOperation(() => {
          throw finishFailure;
        });

        const failure = await registry.initialize(destination).catch((error) => error);

        assert.deepEqual(failure.errors, [original, finishFailure]);
        assert.equal(failure.errors[0], original);
        assert.equal(failure.cause, original);
        assert.equal(initialize.mock.callCount(), 1);
        assert.equal(
          registry.operationManager.registerCreatedRepository.mock.callCount(),
          stage === "provider" ? 0 : 1,
        );
        assert.deepEqual(registry.getPendingOperations(), []);
      });
    }
  });

  it("returns null from add when a newly discovered repository is destroyed before its continuation", async (t) => {
    const workdir = temporaryDirectory(t, "destroyed-before-add-continuation");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.onDidAddRepository(() => queueMicrotask(() => registry.destroy()));

    assert.equal(await registry.add(workdir), null);
    assert.equal(repository.isDestroyed(), true);
    assert.equal(repository.getOperations(), null);
    assert.deepEqual(registry.getRepositories(), []);
  });

  it("reports shutdown during real creation discovery without a missing-entry TypeError or discovery error", async (t) => {
    const workdir = temporaryDirectory(t, "destroyed-during-created-repository-discovery");
    registry.addOperationProvider({
      initializeRepository(directory) {
        repositories.push(new FakeRepository(directory));
      },
    });
    registry.onDidAddRepository(() => queueMicrotask(() => registry.destroy()));

    const failure = await registry.initialize(workdir).catch((error) => error);

    assert.ok(failure.message.includes("destroyed RepositoryRegistry"));
    assert.notEqual(failure.code, "ERR_REPOSITORY_DISCOVERY_FAILED");
    assert.equal(repositories[0].isDestroyed(), true);
    assert.deepEqual(registry.getRepositories(), []);
    assert.deepEqual(registry.getPendingOperations(), []);
  });

  it("serializes initialize and clone operations targeting the same destination", async (t) => {
    const destinationPath = path.join(
      temporaryDirectory(t, "workspace-operation-parent"),
      "repository",
    );
    const calls = [];
    let finishInitialize;
    registry.addOperationProvider({
      initializeRepository() {
        calls.push("initialize");
        return new Promise((resolve) => (finishInitialize = resolve));
      },
      cloneRepository() {
        calls.push("clone");
        repositories.push(new FakeRepository(destinationPath));
      },
    });

    const initialize = registry.initialize(destinationPath).catch((error) => error);
    const clone = registry.clone("https://example.com/repository.git", destinationPath);
    await Promise.resolve();
    assert.deepEqual(calls, ["initialize"]);

    finishInitialize();
    await initialize;
    await clone;
    assert.deepEqual(calls, ["initialize", "clone"]);
  });

  it("rejects workspace operations after the registry is destroyed", async (t) => {
    registry.addOperationProvider({ initializeRepository() {} });
    registry.destroy();

    let error;
    try {
      await registry.initialize(temporaryDirectory(t, "destroyed-registry-operation"));
    } catch (caughtError) {
      error = caughtError;
    }
    assert.ok(error.message.includes("destroyed RepositoryRegistry"));
  });
});
