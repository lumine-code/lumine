"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const GitRepository = require("../../../src/git/git-repository");
const { bufferFor, createRegistry } = require("../../helpers/repository-registry");

function setup(t) {
  const { registry, project } = createRegistry();
  t.after(() => registry.destroy());
  const repository = (name = "checkout") => {
    const root = path.resolve(name);
    return new GitRepository(
      { getPath: () => path.join(root, ".git"), getWorkingDirectory: () => root },
      { gitHostClient: {} },
    );
  };
  return { registry, project, repository };
}

test("a throwing destroy listener cannot leave a dead repository in the registry", (t) => {
  const { registry, repository } = setup(t);
  const repo = repository();
  const first = new Error("first");
  const last = new Error("last");
  repo.onDidDestroy(() => {
    throw first;
  });
  registry.register(repo);
  const observed = [];
  repo.onDidDestroy(() => {
    observed.push(registry.getRepositories().length);
    throw last;
  });
  assert.throws(
    () => repo.destroy(),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, first);
      assert.deepEqual(error.errors, [first, last]);
      return true;
    },
  );
  assert.deepEqual(observed, [0]);
  assert.equal(registry.getRepositories().length, 0);
  assert.doesNotThrow(() => repo.destroy());
});

test("an unavailable repository notifies every owner and preserves its original failure", async (t) => {
  const { registry, repository } = setup(t);
  const repo = repository();
  const unavailable = Object.assign(new Error("not trusted"), {
    code: "ERR_GIT_REPOSITORY_UNTRUSTED",
  });
  const observed = [];
  repo.onDidBecomeUnavailable(() => {
    throw new Error("observer failed");
  });
  registry.register(repo);
  repo.onDidBecomeUnavailable(({ error }) => observed.push(error));
  repo.signalRepositoryUnavailable(unavailable);
  assert.deepEqual(observed, [unavailable]);
  assert.equal(registry.getRepositories().length, 0);
  assert.equal(repo.isDestroyed(), true);
  await assert.rejects(repo.refreshRefsSnapshot(), (error) => error === unavailable);
});

test("abort handlers cannot start a second repository read during destruction", async (t) => {
  const { repository } = setup(t);
  const repo = repository();
  let reentered = false,
    retry;
  const read = repo.repositoryHostRequest(
    (_client, _descriptor, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          retry = repo
            .repositoryHostRequest(() => {
              reentered = true;
            })
            .catch((error) => error);
          reject(signal.reason);
        });
      }),
  );
  repo.destroy();
  await assert.rejects(read, { code: "ABORT_ERR" });
  assert.equal((await retry).code, "ERR_GIT_REPOSITORY_DESTROYED");
  assert.equal(reentered, false);
  assert.equal(repo.repositoryReadControllers.size, 0);
});

test("a failed buffer registration rolls back already attached listeners", (t) => {
  const { registry } = setup(t);
  const buffer = bufferFor(null);
  const detached = t.mock.fn();
  buffer.onDidSave = () => new Disposable(detached);
  buffer.onDidReload = () => {
    throw new Error("reload failed");
  };
  assert.throws(() => registry.trackBuffer(buffer), /reload failed/);
  assert.equal(registry.bufferOwners.has(buffer), false);
  assert.equal(detached.mock.callCount(), 1);
});

test("destroy unlinks the buffer owner even if one of its subscriptions throws", (t) => {
  const { registry } = setup(t);
  const buffer = bufferFor(null);
  registry.trackBuffer(buffer);
  const failure = new Error("detach failed");
  registry.bufferOwners.get(buffer).subscriptions.add(
    new Disposable(() => {
      throw failure;
    }),
  );
  assert.throws(
    () => buffer.destroy(),
    (error) => error === failure,
  );
  assert.equal(registry.bufferOwners.has(buffer), false);
});

test("a project detach releases every owner after failures and accepts a new project", (t) => {
  const { registry, project, repository } = setup(t);
  const repo = repository();
  registry.register(repo);
  const buffer = bufferFor(null);
  registry.trackBuffer(buffer);
  const failures = [new Error("project"), new Error("buffer")];
  registry.projectSubscriptions.add(
    new Disposable(() => {
      throw failures[0];
    }),
  );
  registry.bufferOwners.get(buffer).subscriptions.add(
    new Disposable(() => {
      throw failures[1];
    }),
  );
  assert.throws(
    () => registry.detachProject(project),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, failures);
      return true;
    },
  );
  assert.equal(registry.project, null);
  assert.equal(registry.bufferOwners.size, 0);
  assert.equal(repo.isDestroyed(), true);
  assert.equal(registry.getRepositories().length, 0);
  registry.attachProject(project);
  project.addBuffer(buffer);
  assert.equal(registry.bufferOwners.has(buffer), true);
});
