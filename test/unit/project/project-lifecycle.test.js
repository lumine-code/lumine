"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Writable } = require("node:stream");
const { Disposable } = require("@lumine-code/event-kit");
const Project = require("../../../src/project/project");
const TextBuffer = require("../../../src/buffer/text-buffer");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const ServiceHub = require("../../../src/packages/service-hub");

function setup(t, hub = new ServiceHub()) {
  const registry = new RepositoryRegistry({});
  const packages = { serviceHub: hub };
  const project = new Project({
    packageManager: packages,
    repositoryRegistry: registry,
    grammarRegistry: { maintainLanguageMode: () => new Disposable() },
  });
  t.after(() => {
    project.destroy();
    registry.destroy();
    hub.clear();
  });
  return { hub, registry, project, packages };
}

test("destroy unlinks both project providers before any later delivery", (t) => {
  const { hub, registry, project } = setup(t);
  const rescan = t.mock.method(registry, "rescan", async () => {});
  const directory = { directoryForURISync() {} };
  const repository = { repositoryForPath() {} };
  hub.provide("project.directory-provider", "1.0.0", directory);
  hub.provide("project.repository-provider", "1.0.0", repository);
  assert.equal(rescan.mock.callCount(), 1);
  project.destroy();
  hub.provide("project.directory-provider", "1.0.0", {});
  hub.provide("project.repository-provider", "1.0.0", repository);
  assert.equal(hub.consumers.size, 0);
  assert.deepEqual(project.directoryProviders, []);
  assert.equal(project.repositoryDiscovery.repositoryProviders.includes(repository), false);
  assert.equal(rescan.mock.callCount(), 1);
});

for (const action of ["destroy", "reset"]) {
  test(`${action} during repository replay stops the old consumer before its next delivery`, (t) => {
    const { registry, project, packages } = setup(t);
    const replay = new ServiceHub();
    t.after(() => replay.clear());
    const scans = [];
    for (const name of ["first", "second"])
      replay.provide("project.repository-provider", "1.0.0", provider(name));
    const listener = registry.onDidStartRescan(() => {
      scans.push(project.isAlive());
      if (scans.length === 1) project[action](packages);
    });
    t.after(() => listener.dispose());
    project.reset({ serviceHub: replay });
    assert.deepEqual(scans, [true]);
    assert.equal(replay.consumers.size, 0);
    assert.equal(project.isAlive(), action === "reset");
    assert.equal(packages.serviceHub.consumers.size, action === "reset" ? 2 : 0);
    if (action === "reset") {
      packages.serviceHub.provide("project.repository-provider", "1.0.0", provider("new"));
      assert.deepEqual(scans, [true, true]);
    }
  });
}

test("a direct reset replaces project service consumers even without clearing the hub", (t) => {
  const { hub, registry, project, packages } = setup(t);
  const rescan = t.mock.method(registry, "rescan", async () => {});
  const directory = { directoryForURISync() {} };
  hub.provide("project.directory-provider", "1.0.0", directory);
  project.reset(packages);
  project.reset(packages);
  hub.provide("project.repository-provider", "1.0.0", { repositoryForPath() {} });
  assert.equal(rescan.mock.callCount(), 1);
  assert.equal(hub.consumers.size, 2);
  assert.deepEqual(project.directoryProviders, [directory]);
  const replacement = new ServiceHub();
  project.reset({ serviceHub: replacement });
  assert.equal(hub.consumers.size, 0);
  assert.equal(replacement.consumers.size, 2);
  assert.deepEqual(project.directoryProviders, []);
});

function provider(name) {
  const directory = { name };
  const repository = { name };
  return {
    directoryForURISync: () => directory,
    repositoryForPath: async () => repository,
    getRepositoryForPath: () => repository,
  };
}

for (const order of [
  [0, 2, 1],
  [2, 1, 0],
  [1, 0, 2],
]) {
  test(`directory and repository precedence follows surviving A, B, A registrations removed in order ${order}`, async (t) => {
    const { hub, registry, project } = setup(t);
    t.mock.method(registry, "rescan", async () => {});
    const discovery = project.repositoryDiscovery;
    const [builtin] = discovery.repositoryProviders;
    const fallback = provider("default");
    t.mock.method(
      project.defaultDirectoryProvider,
      "directoryForURISync",
      fallback.directoryForURISync,
    );
    t.mock.method(builtin, "repositoryForPath", fallback.repositoryForPath);
    t.mock.method(builtin, "getRepositoryForPath", fallback.getRepositoryForPath);
    const a = provider("a");
    const b = provider("b");
    const registrations = [a, b, a].map((value) => ({
      value,
      directory: hub.provide("project.directory-provider", "1.0.0", value),
      repository: hub.provide("project.repository-provider", "1.0.0", value),
    }));

    async function check() {
      const live = registrations
        .filter((entry) => !entry.directory.disposed)
        .map((entry) => entry.value)
        .reverse();
      const first = live[0] ?? fallback;
      assert.deepEqual(project.directoryProviders, live);
      assert.deepEqual(discovery.repositoryProviders, [...live, builtin]);
      assert.equal(project.getDirectoryForProjectPath(__dirname), first.directoryForURISync());
      assert.equal(
        discovery.repositoryForPathFromProvidersCached(__filename),
        first.getRepositoryForPath(),
      );
      const found = discovery.repositoryForPathFromProviders(__filename);
      assert.equal(await found, first.getRepositoryForPath());
      assert.equal(discovery.repositoryForPathFromProviders(__filename), found);
    }

    await check();
    for (const index of order) {
      const { directory, repository } = registrations[index];
      directory.dispose();
      repository.dispose();
      const generation = discovery.repositoryProviderGeneration;
      directory.dispose();
      repository.dispose();
      assert.equal(discovery.repositoryProviderGeneration, generation);
      await check();
    }
  });
}

test("withdrawing one shared repository registration rejects its pending generation", async (t) => {
  const { hub, registry, project } = setup(t);
  t.mock.method(registry, "rescan", async () => {});
  const discovery = project.repositoryDiscovery;
  t.mock.method(discovery.repositoryProviders[0], "repositoryForPath", async () => null);
  const shared = provider("shared");
  const pending = Promise.withResolvers();
  const start = t.mock.method(shared, "repositoryForPath", () => pending.promise);
  const oldest = hub.provide("project.repository-provider", "1.0.0", shared);
  hub.provide("project.repository-provider", "1.0.0", provider("other"));
  hub.provide("project.repository-provider", "1.0.0", shared);
  const stale = discovery.repositoryForPathFromProviders(__filename);
  oldest.dispose();
  start.mock.restore();
  const current = discovery.repositoryForPathFromProviders(__filename);
  assert.equal(await current, shared.getRepositoryForPath());
  pending.resolve({ name: "stale" });
  assert.equal(await stale, null);
  assert.equal(discovery.repositoryForPathFromProviders(__filename), current);
});

test("a stale lookup cannot replace the cache entry created during its own provider's withdrawal", async (t) => {
  const { hub, registry, project } = setup(t);
  t.mock.method(registry, "rescan", async () => {});
  const discovery = project.repositoryDiscovery;
  t.mock.method(discovery.repositoryProviders[0], "repositoryForPath", async () => null);
  const first = provider("first");
  hub.provide("project.repository-provider", "1.0.0", first);
  let replacement;
  const latest = hub.provide("project.repository-provider", "1.0.0", {
    repositoryForPath() {
      latest.dispose();
      replacement = discovery.repositoryForPathFromProviders(__filename);
      return Promise.resolve({ name: "stale" });
    },
  });
  const stale = discovery.repositoryForPathFromProviders(__filename);
  assert.equal(await stale, null);
  assert.equal(await replacement, first.getRepositoryForPath());
  assert.equal(discovery.repositoryForPathFromProviders(__filename), replacement);
});

test("a repository lookup does not start work on a provider withdrawn by another provider", async (t) => {
  const { hub, registry, project } = setup(t);
  t.mock.method(registry, "rescan", async () => {});
  const discovery = project.repositoryDiscovery;
  t.mock.method(discovery.repositoryProviders[0], "repositoryForPath", async () => null);
  const search = t.mock.fn(async () => null);
  const retiring = hub.provide("project.repository-provider", "1.0.0", {
    repositoryForPath: search,
  });
  hub.provide("project.repository-provider", "1.0.0", {
    repositoryForPath() {
      retiring.dispose();
      return null;
    },
  });
  assert.equal(await discovery.repositoryForPathFromProviders(__filename), null);
  assert.equal(search.mock.callCount(), 0);
});

test("a provider withdrawing during a synchronous lookup cannot claim its result", (t) => {
  const { hub, registry, project } = setup(t);
  t.mock.method(registry, "rescan", async () => {});
  const first = provider("first");
  hub.provide("project.directory-provider", "1.0.0", first);
  hub.provide("project.repository-provider", "1.0.0", first);
  const directory = hub.provide("project.directory-provider", "1.0.0", {
    directoryForURISync() {
      directory.dispose();
      return { name: "stale" };
    },
  });
  const repository = hub.provide("project.repository-provider", "1.0.0", {
    repositoryForPath: async () => null,
    getRepositoryForPath() {
      repository.dispose();
      return { name: "stale" };
    },
  });
  assert.equal(project.getDirectoryForProjectPath(__dirname), first.directoryForURISync());
  assert.equal(
    project.repositoryDiscovery.repositoryForPathFromProvidersCached(__filename),
    first.getRepositoryForPath(),
  );
});

test("only the final withdrawal sweeps a shared repository provider, including a hub clear", (t) => {
  const { hub, registry } = setup(t);
  t.mock.method(registry, "rescan", async () => {});
  const sweep = t.mock.fn();
  const shared = { ...provider("shared"), sweepUnregisteredRepositories: sweep };
  const oldest = hub.provide("project.repository-provider", "1.0.0", shared);
  hub.provide("project.repository-provider", "1.0.0", shared);
  hub.provide("project.repository-provider", "1.0.0", shared);
  oldest.dispose();
  assert.equal(sweep.mock.callCount(), 0);
  hub.clear();
  assert.equal(sweep.mock.callCount(), 1);
});

test("project lookups skip retired deliveries before an earlier consumer finishes cleanup", (t) => {
  const hub = new ServiceHub();
  const first = provider("first");
  const current = provider("current");
  const observed = [];
  for (const name of ["project.directory-provider", "project.repository-provider"]) {
    hub.consume(
      name,
      "^1",
      (service) =>
        new Disposable(() => {
          if (service !== current) return;
          observed.push(
            name === "project.directory-provider"
              ? project.getDirectoryForProjectPath(__dirname)
              : project.repositoryDiscovery.repositoryForPathFromProvidersCached(__filename),
          );
        }),
    );
  }
  const { registry, project } = setup(t, hub);
  t.mock.method(registry, "rescan", async () => {});
  for (const name of ["project.directory-provider", "project.repository-provider"]) {
    hub.provide(name, "1.0.0", first);
    hub.provide(name, "1.0.0", current).dispose();
  }
  assert.equal(observed[0], first.directoryForURISync());
  assert.equal(observed[1], first.getRepositoryForPath());
});

for (const action of ["destroy", "reset"]) {
  test(`${action} finishes cleanup after a buffer and a watch fail`, (t) => {
    const { registry, project, packages, hub } = setup(t);
    const first = new TextBuffer("one");
    const bufferError = new Error("buffer");
    const watchError = new Error("watch");
    first.onDidDestroy(() => {
      throw bufferError;
    });
    project.addBuffer(first);
    const second = project.addBuffer(new TextBuffer("two"));
    const release = t.mock.fn();
    project.watchersByPath.set("first", {
      handle: {
        dispose() {
          throw watchError;
        },
      },
    });
    project.watchersByPath.set("second", { handle: { dispose: release } });
    const index = project.fileIndexOrBuild();
    assert.throws(
      () => project[action](packages),
      (error) => {
        assert.equal(error.cause, bufferError);
        assert.deepEqual(error.errors, [bufferError, watchError]);
        return true;
      },
    );
    assert.equal(release.mock.callCount(), 1);
    assert.equal(project.watchersByPath.size, 0);
    assert.ok(first.isDestroyed() && second.isDestroyed());
    assert.deepEqual(project.getBuffers(), []);
    assert.equal(index.destroyed, true);
    assert.equal(project.fileIndex, null);
    assert.equal(first.projectWrites, null);
    assert.equal(first.prepareSaveRecovery, null);
    if (action === "destroy") {
      assert.equal(registry.project, null);
      assert.equal(hub.consumers.size, 0);
      assert.doesNotThrow(() => project.destroy());
    } else {
      assert.equal(registry.project, project);
      assert.equal(hub.consumers.size, 2);
      const incoming = project.addBuffer(new TextBuffer());
      assert.deepEqual(project.getBuffers(), [incoming]);
    }
  });
}

test("a save held by a hook retains its original recovery lease across project destruction", async (t) => {
  const { project, registry } = setup(t);
  // The source is in memory. Do not start a shared Git host for this path.
  t.mock.method(registry, "discoverForPath", async () => null);
  const operations = [];
  project.applicationDelegate = {
    async emitWillSavePath(path) {
      operations.push(["prepare", path]);
      return 7;
    },
    async emitDidSavePath(path, lease) {
      operations.push(["release", path, lease]);
    },
  };
  const buffer = new TextBuffer("last revision");
  buffer.setFile({
    getPath: () => "memory.txt",
    existsSync: () => true,
    onDidChange: () => new Disposable(),
    createWriteStream: () =>
      new Writable({
        write(chunk, encoding, done) {
          operations.push(["write", chunk.toString()]);
          done();
        },
      }),
  });
  project.addBuffer(buffer);
  const gate = Promise.withResolvers();
  buffer.onWillSave(() => gate.promise);
  const saving = buffer.save();
  try {
    project.destroy();
    assert.equal(buffer.prepareSaveRecovery, null);
    assert.equal(project.writes.pending, true);
  } finally {
    gate.resolve();
    await saving;
  }
  assert.deepEqual(operations, [
    ["prepare", "memory.txt"],
    ["write", "last revision"],
    ["release", "memory.txt", 7],
  ]);
  assert.equal(buffer.getText(), "");
  assert.equal(project.writes.pending, false);
});

test("a failed provider replay releases earlier subscriptions and the registry", (t) => {
  const serviceHub = new ServiceHub();
  const registry = new RepositoryRegistry({});
  t.after(() => {
    registry.destroy();
    serviceHub.clear();
  });
  serviceHub.provide("project.directory-provider", "1.0.0", {});
  serviceHub.provide("project.repository-provider", "1.0.0", {});
  assert.throws(
    () => new Project({ packageManager: { serviceHub }, repositoryRegistry: registry }),
    /repositoryForPath/,
  );
  assert.equal(serviceHub.consumers.size, 0);
  assert.equal(registry.project, null);
});
