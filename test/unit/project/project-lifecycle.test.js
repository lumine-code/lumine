"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Writable } = require("node:stream");
const { Disposable } = require("@lumine-code/event-kit");
const Project = require("../../../src/project/project");
const TextBuffer = require("../../../src/buffer/text-buffer");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const ServiceHub = require("../../../src/packages/service-hub");

function setup(t) {
  const hub = new ServiceHub();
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
