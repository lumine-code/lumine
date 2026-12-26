const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const { Disposable, Emitter } = require("@lumine-code/event-kit");
const { GitError } = require("lumine");
const GitRunner = require("../../src/git-runner");
const GitRepositoryOperations = require("../../src/git-repository-operations");
const GitWorkflowPolicy = require("../../src/git-workflow-policy");
const RepositoryRegistry = require("../../src/repository-registry");
const RepositoryPathObserver = require("../../src/repository-path-observer");
const { serializeError, reviveError } = require("../../src/git-host-protocol");
const { createGitExec } = require("../../src/git-executor");

function deferred() {
  let resolve, reject;
  const promise = new Promise((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fakeRepository(directory) {
  const emitter = new Emitter();
  const snapshot = { initialized: true, head: { name: "main", oid: "a".repeat(40) } };
  let destroyed = false;
  return {
    snapshot,
    getWorkingDirectory: () => directory,
    getPath: () => path.join(directory, ".git"),
    getStatusSnapshot: () => snapshot,
    getRefsSnapshot: () => ({ initialized: false }),
    refreshStatusSnapshot: async () => snapshot,
    setOperations(operations) {
      this.operations = operations;
    },
    getOperations() {
      return this.operations;
    },
    isDestroyed: () => destroyed,
    onDidDestroy: (callback) => emitter.once("destroy", callback),
    destroy() {
      destroyed = true;
      emitter.emit("destroy");
      emitter.dispose();
    },
  };
}

describe("Git write boundaries", () => {
  const registries = new Set();
  afterEach(async () => {
    for (const registry of registries) registry.destroy();
    registries.clear();
    await temp.cleanup();
  });

  function registryFor(values = {}) {
    const registry = new RepositoryRegistry({
      config: { get: (key) => values[key] },
      notificationManager: { addWarning() {} },
    });
    registries.add(registry);
    return registry;
  }

  it("checks raw results from a provider that does not enforce exit codes", async () => {
    const registry = registryFor();
    const repository = fakeRepository(temp.mkdirSync("unchecked-provider-result"));
    registry.register(repository);
    const lease = registry.retain(repository, "test-owner");
    const result = { exitCode: 128, stdout: "probe output", stderr: "probe failed" };
    registry.addOperationProvider({
      createRepositoryOperations: () => ({ executeGit: async () => result }),
    });
    const failure = await repository
      .getOperations()
      .executeGit(["status"], { readOnly: true })
      .catch((error) => error);
    assert.equal(failure.code, "ERR_GIT_COMMAND_FAILED");
    assert.equal(failure.stdout, "probe output");
    assert.equal(failure.outcome, "failed");
    assert.deepEqual(registry.getPendingOperations(), []);
    assert.equal(
      await repository
        .getOperations()
        .executeGit(["status"], { readOnly: true, allowedExitCodes: [128] }),
      result,
    );
    lease.dispose();
  });

  it("uses the shared confirmation for named and raw force-with-lease pushes", async () => {
    let confirmations = 0;
    const policy = new GitWorkflowPolicy({
      config: { get: (key) => key === "git.confirmForcePush" },
      confirm: async () => {
        confirmations++;
        return 1;
      },
    });
    const repository = {
      refreshStatusSnapshot: async () => ({ head: { name: "feature", oid: "abc" } }),
    };
    for (const [name, args] of [
      ["push", ["origin", "feature", { forceWithLease: true }]],
      ["executeGit", [["push", "--force-with-lease=feature:abc"], {}]],
    ]) {
      assert.equal(policy.requiresCheck(name, args), true);
      const failure = await policy.assertAllowed(repository, name, args).catch((error) => error);
      assert.equal(failure.code, "ERR_GIT_OPERATION_CANCELLED");
      assert.equal(failure.outcome, "not-started");
    }
    assert.equal(confirmations, 2);
  });

  it("rejects repository selectors in bound raw argv, including after config arguments", async (t) => {
    const runRepositoryRaw = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })({ exitCode: 0 }),
    );
    const operations = new GitRepositoryOperations(
      { runRepositoryRaw },
      { workingDirectory: process.cwd() },
    );
    for (const prefix of [[], ["-c", "color.ui=false"], ["--config-env", "color.ui=COLOR_UI"]]) {
      for (const selector of [
        "--git-dir=elsewhere",
        "--work-tree=elsewhere",
        "--namespace=other",
        "-Celsewhere",
      ]) {
        let failure;
        try {
          await operations.executeGit([...prefix, selector, "status"]);
        } catch (error) {
          failure = error;
        }
        assert.equal(failure?.code, "ERR_GIT_REPOSITORY_SELECTOR", [...prefix, selector].join(" "));
      }
    }
    assert.ok(!(runRepositoryRaw.mock.callCount() > 0));
    await operations.executeGit(["log", "--", "--git-dir=filename"]);
    assert.equal(runRepositoryRaw.mock.callCount(), 1);
  });

  it("checks bound raw exit codes by default and revives the shared GitError identity", async () => {
    const result = { exitCode: 128, stdout: "diagnostic output", stderr: "invalid revision" };
    const runner = new GitRunner({ execute: async () => result });
    const operations = new GitRepositoryOperations(
      {
        runRepositoryRaw: (args, descriptor, options) =>
          runner.runRawResult(args, descriptor.workingDirectory, options),
      },
      { workingDirectory: process.cwd() },
    );
    const failure = await operations.executeGit(["show", "missing"]).catch((error) => error);
    assert.equal(failure instanceof GitError, true);
    assert.equal(failure.exitCode, 128);
    assert.equal(failure.stdout, result.stdout);
    const revived = reviveError(serializeError(failure));
    assert.equal(revived instanceof GitError, true);
    assert.equal(revived.exitCode, 128);
    assert.equal(revived.stderr, result.stderr);
    assert.deepEqual(
      await operations.executeGit(["show", "missing"], { allowedExitCodes: [0, 128] }),
      result,
    );
    await assert.rejects(
      operations.executeGit(["show", "missing"], { allowedExitCodes: [0, 1] }),
      (error) => error instanceof Error && /invalid revision/.test(error.message),
    );
  });

  it("discovers an uncached cwd and queues its raw command behind a named write", async (t) => {
    const directory = temp.mkdirSync("git-boundary-queue-");
    const repository = fakeRepository(directory);
    const registry = registryFor();
    const started = deferred(),
      finish = deferred();
    const calls = [];
    const unbound = t.mock.fn();
    const bound = t.mock.fn(async () => {
      calls.push("raw");
      return { exitCode: 0 };
    });
    registry.addOperationProvider({
      executeGit: unbound,
      createRepositoryOperations: () => ({
        executeGit: bound,
        commit: async () => {
          calls.push("commit");
          started.resolve();
          await finish.promise;
          return "written";
        },
      }),
    });
    const discovery = t.mock.method(registry, "resolveForPath", async () => {
      registry.register(repository);
      registry.retain(repository, "boundary-test");
      return repository;
    });
    assert.equal(registry.getForPath(directory), null);
    await registry.resolveForPath(directory);
    const first = repository.getOperations().commit("Subject");
    await started.promise;
    // Force this command's path lookup through discovery while the named turn is held.
    t.mock.method(registry, "getForPath", () => null);
    const next = registry.executeGit(["status"], directory, { readOnly: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(!(bound.mock.callCount() > 0));
    finish.resolve();
    assert.equal(await first, "written");
    assert.ok((await next).exitCode === 0);
    assert.deepEqual(calls, ["commit", "raw"]);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        discovery.mock.calls,
        [directory, { refresh: false }],
      ),
    );
    assert.ok(!(unbound.mock.callCount() > 0));
  });

  it("applies branch policy to a raw write after discovering its uncached cwd", async (t) => {
    const directory = temp.mkdirSync("git-boundary-policy-");
    const repository = fakeRepository(directory);
    const registry = registryFor({ "git.protectCommits": true, "git.protectedBranches": ["main"] });
    const transport = t.mock.fn();
    registry.addOperationProvider({
      executeGit: transport,
      createRepositoryOperations: () => ({ executeGit: transport }),
    });
    t.mock.method(registry, "resolveForPath", async () => {
      registry.register(repository);
      return repository;
    });
    assert.equal(registry.getForPath(directory), null);
    const failure = await registry
      .executeGit(["commit", "-m", "Subject"], directory)
      .catch((error) => error);
    assert.equal(failure.code, "ERR_GIT_OPERATION_BLOCKED");
    assert.equal(failure.outcome, "not-started");
    assert.ok(!(transport.mock.callCount() > 0));
  });

  it("refuses a force push whose confirmation outlives a switch to a protected HEAD", async (t) => {
    let head = { name: "feature", oid: "a" };
    const values = {
      "git.protectPushes": true,
      "git.protectedBranches": ["main"],
      "git.confirmForcePush": true,
    };
    const refresh = t.mock.fn(async () => ({ head }));
    const confirm = t.mock.fn(async () => {
      head = { name: "main", oid: "b" };
      return 0;
    });
    const policy = new GitWorkflowPolicy({ config: { get: (key) => values[key] }, confirm });
    const failure = await policy
      .assertAllowed({ refreshStatusSnapshot: refresh }, "executeGit", [["push", "--force"], {}])
      .catch((error) => error);
    assert.equal(failure.code, "ERR_GIT_OPERATION_BLOCKED");
    assert.equal(failure.outcome, "not-started");
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(refresh.mock.callCount(), 2);
  });

  it("preserves the newest readiness observer when its callback synchronously changes paths", async (t) => {
    const events = new Emitter(),
      paths = new Emitter(),
      statusEvents = new Emitter();
    const readiness = deferred();
    const first = {
      getStatusSnapshot: () => ({ initialized: true }),
      onDidDestroy: () => new Disposable(),
    };
    const status = { initialized: false };
    const second = {
      getStatusSnapshot: () => status,
      onDidDestroy: () => new Disposable(),
      onDidChangeStatusSnapshot: (callback) => statusEvents.on("status", callback),
      ensureStatusSnapshot: () => readiness.promise,
    };
    const routes = new Map([
      ["/first", first],
      ["/second", second],
    ]);
    let filePath = "/first";
    const callback = t.mock.fn((_repository, context) => {
      if (context.path === "/first") {
        filePath = "/second";
        paths.emit("path");
      }
    });
    const observer = new RepositoryPathObserver(
      {
        getForPath: (value) => routes.get(value),
        onDidChange: (handler) => events.on("routing", handler),
        retain: () => new Disposable(),
        resolveForPath: async (value) => routes.get(value),
      },
      () => filePath,
      callback,
      { snapshots: "status", onDidChangePath: (handler) => paths.on("path", handler) },
    );
    try {
      readiness.reject(new Error("initial load failed"));
      await Promise.resolve();
      await Promise.resolve();
      status.initialized = true;
      statusEvents.emit("status");
      assert.deepEqual(callback.mock.calls.at(-1).arguments, [
        second,
        { path: "/second", ready: true },
      ]);
    } finally {
      observer.dispose();
      events.dispose();
      paths.dispose();
      statusEvents.dispose();
    }
  });

  it(
    "drains a POSIX Git process group whose child ignores the first termination signal",
    { timeout: 15000 },
    async (t) => {
      if (process.platform === "win32") {
        t.skip("POSIX process-group escalation; Windows uses taskkill /T /F.");
        return;
      }
      const directory = temp.mkdirSync("git-boundary-cancel-");
      const marker = path.join(directory, "pid");
      const controller = new AbortController();
      const code =
        "const fs=require('fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);";
      const running = createGitExec(process.execPath)(["-e", code, marker], directory, {
        signal: controller.signal,
        env: { ELECTRON_RUN_AS_NODE: "1" },
      }).catch((error) => error);
      try {
        await conditionPromise(() => fs.existsSync(marker));
        const pid = Number(fs.readFileSync(marker, "utf8"));
        controller.abort();
        const failure = await running;
        assert.equal(failure.code, "ABORT_ERR");
        assert.throws(() => process.kill(pid, 0));
      } finally {
        controller.abort();
        await running;
      }
    },
  );
});
