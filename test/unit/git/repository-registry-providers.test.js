const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("@lumine-code/event-kit");
const temporaryDirectory = require("../../helpers/temp-directory");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const ServiceHub = require("../../../src/packages/service-hub");
const {
  createRegistry,
  FakeRepository,
  directoryFor,
  config,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry providers", () => {
  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("assigns a stable write facade when a repository is registered", (t) => {
    const workdir = temporaryDirectory(t, "repository-operations-facade");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);

    registry.setProjectRoots([directoryFor(workdir)]);

    assert.equal(repository.getOperations(), registry.getOperations(repository));
    assert.equal(repository.getOperations().isAvailable(), false);
  });

  it("consumes operation providers directly from the package service hub", async (t) => {
    registry.destroy();
    let consumeService;
    let consumeVersion;
    let consumeCallback;
    const packageManager = {
      serviceHub: {
        consume(service, version, callback) {
          consumeService = service;
          consumeVersion = version;
          consumeCallback = callback;
          return new Disposable();
        },
      },
    };
    registry = new RepositoryRegistry({ project, config: config(), packageManager });
    const workdir = temporaryDirectory(t, "operation-provider-service");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);

    consumeCallback({
      createRepositoryOperations() {
        return { commit: async () => "service-commit" };
      },
    });

    assert.equal(consumeService, "repositories.operations-provider");
    assert.equal(consumeVersion, "^1.0.0");
    assert.equal(await repository.getOperations().commit("Subject"), "service-commit");
  });

  it("fully releases a workspace-only provider when it is disposed", (t) => {
    const workdir = temporaryDirectory(t, "workspace-only-provider");
    const repository = new FakeRepository(workdir);
    const provider = { initializeRepository() {} };
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const providerDisposable = registry.addOperationProvider(provider);

    assert.equal(repository.getOperations().isAvailable("commit"), false);
    const entry = registry.entryByRepository.get(repository);
    assert.equal(entry.operationImplementations.has(provider), false);

    providerDisposable.dispose();
    assert.equal(entry.operationImplementations.has(provider), false);
  });

  describe("operation provider registration failures", () => {
    let repository, operations, fallbackCommit, fallbackDestroy;

    beforeEach((t) => {
      repository = new FakeRepository(temporaryDirectory(t, "failed-provider-registration"));
      repositories.push(repository);
      registry.setProjectRoots([directoryFor(repository.getWorkingDirectory())]);
      operations = repository.getOperations();
      fallbackCommit = t.mock.fn(async () => "fallback");
      fallbackDestroy = t.mock.fn();
      registry.addOperationProvider(
        {
          createRepositoryOperations: () => ({
            commit: fallbackCommit,
            destroy: fallbackDestroy,
          }),
        },
        { fallback: true },
      );
      registry.operationManager.findOperationImplementation(repository, "commit");
    });

    it("rolls a throwing registration observer back, disposes its implementation once, and restores fallback", async (t) => {
      assert.equal(await operations.commit("before"), "fallback");
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const destroy = t.mock.fn();
      const commit = t.mock.fn(async () => "must not run");
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        throw original;
      });
      let registration, failure;
      try {
        registration = registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit, destroy }),
        });
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(registration, undefined);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(fallbackDestroy.mock.callCount(), 0);
      assert.equal(await operations.commit("after"), "fallback");
      assert.equal(destroy.mock.callCount(), 1);
    });

    it("attempts every failed registration cleanup and preserves the observer before both destructor errors", async (t) => {
      const second = new FakeRepository(
        temporaryDirectory(t, "failed-provider-registration-second"),
      );
      repositories.push(second);
      registry.setProjectRoots([
        directoryFor(repository.getWorkingDirectory()),
        directoryFor(second.getWorkingDirectory()),
      ]);
      const original = Object.freeze(new Error("Provider registration observer failed"));
      const firstFailure = new Error("First implementation cleanup failed");
      const secondFailure = new Error("Second implementation cleanup failed");
      const firstDestroy = t.mock.fn(() => {
        throw firstFailure;
      });
      const secondDestroy = t.mock.fn(() => {
        throw secondFailure;
      });
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        registry.operationManager.findOperationImplementation(second, "commit");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: ({ repository: current }) => ({
            commit: async () => "must not run",
            destroy: current === repository ? firstDestroy : secondDestroy,
          }),
        });
      } catch (error) {
        failure = error;
      }

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [original, firstFailure, secondFailure]);
      assert.equal(failure.errors[0], original);
      assert.equal(failure.cause, original);
      assert.equal(firstDestroy.mock.callCount(), 1);
      assert.equal(secondDestroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after"), "fallback");
      assert.equal(await second.getOperations().commit("after"), "fallback");
      assert.equal(fallbackDestroy.mock.callCount(), 0);
    });

    it("uses fallback for a public write queued reentrantly by the observer that rejects a provider", async (t) => {
      const original = new Error("Provider registration observer failed");
      const destroy = t.mock.fn();
      const commit = t.mock.fn(async () => "must not run");
      let writing;
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        writing = operations.commit("queued by observer");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit, destroy }),
        });
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(await writing, "fallback");
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(destroy.mock.callCount(), 1);
      assert.deepEqual(operations.getPendingOperations(), []);
    });

    it("defers registration rollback disposal until a real internal execution and status refresh finish", async (t) => {
      const original = new Error("Provider registration observer failed");
      const { promise: writing, resolve: finishWrite } = Promise.withResolvers();
      const { promise: refreshStarted, resolve: startRefresh } = Promise.withResolvers();
      const { promise: refresh, resolve: finishRefresh } = Promise.withResolvers();
      t.mock.method(repository, "refreshStatusSnapshot", () => {
        startRefresh();
        return refresh;
      });
      const commit = t.mock.fn(() => writing);
      const destroy = t.mock.fn();
      let execution;
      const subscription = registry.onDidChange(() => {
        subscription.dispose();
        // The public facade reserves a microtask queue slot. Enter the real
        // provider adapter directly to cover an already-active record rollback.
        execution = registry.operationManager.executeRepositoryOperation(
          registry.entryByRepository.get(repository),
          "commit",
          ["internal execution", undefined],
        );
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({
            commit,
            destroy,
            getOperationRefreshHint: () => "status",
          }),
        });
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(commit.mock.callCount(), 1);
      assert.equal(destroy.mock.callCount(), 0);
      finishWrite("completed write");
      await refreshStarted;
      assert.equal(destroy.mock.callCount(), 0);
      finishRefresh();
      assert.equal(await execution, "completed write");
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(operations.isAvailable("commit"), true);
    });

    it("preserves the registration observer error after that observer destroys the registry", (t) => {
      const original = Object.freeze(new Error("Observer failed after registry destruction"));
      const destroy = t.mock.fn();
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        registry.destroy();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider({
          createRepositoryOperations: () => ({ commit: async () => "unused", destroy }),
        });
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(fallbackDestroy.mock.callCount(), 1);
      assert.equal(repository.isDestroyed(), true);
      assert.equal(repository.getOperations(), null);
      assert.deepEqual(registry.getRepositories(), []);
      registry.destroy();
      assert.equal(destroy.mock.callCount(), 1);
    });

    it("preserves an earlier same-object registration and cached implementation after a failed duplicate", async (t) => {
      const commit = t.mock.fn(async () => "shared");
      const destroy = t.mock.fn();
      const implementation = { commit, destroy };
      const create = t.mock.fn(() => implementation);
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      assert.equal(await operations.commit("before"), "shared");
      const original = new Error("Duplicate provider observer failed");
      const subscription = registry.onDidChange(() => {
        registry.operationManager.findOperationImplementation(repository, "commit");
        subscription.dispose();
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider(shared);
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(destroy.mock.callCount(), 0);
      assert.equal(await operations.commit("after"), "shared");
      assert.equal(create.mock.callCount(), 1);
      earlier.dispose();
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after last registration"), "fallback");
    });

    it("keeps a reentrant newer same-object registration at its own priority after an older rollback", async (t) => {
      const sharedCommit = t.mock.fn(async () => "shared");
      const destroy = t.mock.fn();
      const implementation = { commit: sharedCommit, destroy };
      const create = t.mock.fn(() => implementation);
      const shared = { createRepositoryOperations: create };
      const earlier = registry.addOperationProvider(shared);
      assert.equal(await operations.commit("before"), "shared");
      registry.addOperationProvider({
        createRepositoryOperations: () => ({ commit: async () => "other" }),
      });
      assert.equal(await operations.commit("before duplicate"), "other");
      const original = new Error("Older duplicate registration failed");
      let newer;
      const subscription = registry.onDidChange(() => {
        subscription.dispose();
        newer = registry.addOperationProvider(shared);
        throw original;
      });
      let failure;
      try {
        registry.addOperationProvider(shared);
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, original);
      assert.equal(await operations.commit("after rollback"), "shared");
      earlier.dispose();
      assert.equal(await operations.commit("newer still registered"), "shared");
      assert.equal(create.mock.callCount(), 1);
      assert.equal(destroy.mock.callCount(), 0);
      newer.dispose();
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(await operations.commit("after shared registrations"), "other");
    });
  });

  it("dispatches writes through a provider that arrives after discovery", async (t) => {
    const workdir = temporaryDirectory(t, "late-operation-provider");
    const repository = new FakeRepository(workdir);
    const commits = [];
    let providerContext;
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const operations = repository.getOperations();

    registry.addOperationProvider({
      getRepositoryOperationCapabilities: () => ["commit"],
      createRepositoryOperations(context) {
        providerContext = context;
        return {
          async commit(message, options) {
            commits.push({ message, options });
            return "created-commit";
          },
        };
      },
    });

    assert.equal(operations.isAvailable("commit"), true);
    assert.ok(operations.getCapabilities().includes("commit"));
    assert.equal(await operations.commit("Subject", { amend: true }), "created-commit");
    assert.deepEqual(providerContext, {
      repository,
      workingDirectory: workdir,
      gitDirectory: repository.getPath(),
    });
    assert.deepEqual(commits, [{ message: "Subject", options: { amend: true } }]);
    assert.equal(repository.refreshStatusSnapshotCount, 1);
    assert.equal(repository.refreshRefsSnapshotCount, 1);
  });

  it("queries declared operation capabilities without creating or caching an implementation", async (t) => {
    const workdir = temporaryDirectory(t, "passive-operation-capabilities");
    const repository = new FakeRepository(workdir);
    repositories.push(repository);
    registry.setProjectRoots([directoryFor(workdir)]);
    const implementation = { commit: async () => "created" };
    const create = t.mock.fn(() => implementation);
    const provider = {
      getRepositoryOperationCapabilities: () => ["commit"],
      createRepositoryOperations: create,
    };
    registry.addOperationProvider(provider);
    const operations = repository.getOperations();
    assert.equal(operations.isAvailable("commit"), true);
    assert.equal(operations.isAvailable("push"), false);
    assert.deepEqual(operations.getCapabilities(), ["commit"]);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(registry.entryByRepository.get(repository).operationImplementations.size, 0);

    assert.equal(await operations.commit("Subject"), "created");
    assert.equal(create.mock.callCount(), 1);
  });

  // Resetting the window runs PackageManager#reset, which clears every consumer
  // off the service hub. A registry that subscribed only in its constructor
  // keeps that subscription in name alone afterwards, and no provider ever
  // reaches it again — silently, which is why this is pinned.
});

describe("consumeServices", () => {
  const fakeProvider = () => ({ initializeRepository: async () => null });

  it("receives providers registered on the hub", (t) => {
    const serviceHub = new ServiceHub();
    const registry = new RepositoryRegistry({ packageManager: { serviceHub } });
    t.after(() => registry.destroy());
    const provider = fakeProvider();

    serviceHub.provide("repositories.operations-provider", "1.0.0", provider);
    assert.equal(registry.operationManager.findWorkspaceOperationProvider("initialize"), provider);
  });

  it("reconnects after the hub has been cleared", (t) => {
    const serviceHub = new ServiceHub();
    const registry = new RepositoryRegistry({ packageManager: { serviceHub } });
    t.after(() => registry.destroy());
    const provider = fakeProvider();

    serviceHub.clear();
    registry.consumeServices({ serviceHub });
    serviceHub.provide("repositories.operations-provider", "1.0.0", provider);

    assert.equal(registry.operationManager.findWorkspaceOperationProvider("initialize"), provider);
  });
});
