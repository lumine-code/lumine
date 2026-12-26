"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Disposable } = require("@lumine-code/event-kit");
const Project = require("../../src/project/project");

function makeProject(t, makeDirectory, options = {}) {
  const project = new Project({
    packageManager: { serviceHub: { consume: () => new Disposable() } },
    repositoryRegistry: { attachProject() {}, detachProject() {}, setProjectRoots() {} },
    ...options,
  });
  t.after(() => project.destroy());
  project.directoryProviders.push({ directoryForURISync: makeDirectory });
  return project;
}

test("late provider subscriptions are released once and cannot publish after a root is re-added", async (t) => {
  const subscriptions = [];
  const directory = {
    getPath: () => "project://same",
    existsSync: () => true,
    onDidChangeFiles(changed) {
      const job = Promise.withResolvers();
      subscriptions.push({ ...job, changed });
      return job.promise;
    },
  };
  const project = makeProject(t, () => directory);
  const changes = [];
  project.onDidChangeFiles((events) => changes.push(...events));
  const refresh = t.mock.fn();
  project.fileIndex = { refresh, destroy() {} };
  const root = directory.getPath();
  project.addPath(root);
  const pending = project.getWatcherPromise(root);
  assert.equal(project.removePath(root), true);
  project.addPath(root);
  const current = project.getWatcherPromise(root);
  const retired = t.mock.fn();
  subscriptions[0].changed(["stale"]);
  subscriptions[0].resolve({ dispose: retired });
  await pending;
  assert.equal(retired.mock.callCount(), 1);
  assert.equal(refresh.mock.callCount(), 0);
  subscriptions[1].resolve(new Disposable());
  await current;
  subscriptions[1].changed(["live"]);
  assert.deepEqual(changes, ["live"]);
  assert.deepEqual(
    refresh.mock.calls.map((call) => call.arguments),
    [[{ rootPaths: [root] }]],
  );
});

test("old native invalidation and error callbacks cannot target a replacement watch", async (t) => {
  const root = "project://root";
  const directory = { getPath: () => root, existsSync: () => true };
  const handles = [];
  const warnings = t.mock.fn();
  const project = makeProject(t, () => directory, {
    notificationManager: { addWarning: warnings },
    fileWatchClient: {
      watchDirectory() {
        const handle = {
          ready: Promise.resolve(),
          dispose: t.mock.fn(),
          onDidChange(callback) {
            this.changed = callback;
          },
          onDidInvalidate(callback) {
            this.invalidated = callback;
          },
          onDidError(callback) {
            this.error = callback;
          },
        };
        handles.push(handle);
        return handle;
      },
    },
  });
  const invalidations = [];
  project.onDidInvalidateFiles((event) => invalidations.push(event.generation));
  project.setPaths([root]);
  project.setPaths([root, root]);
  assert.equal(await project.getWatcherPromise(root), handles[1]);
  assert.equal(handles.length, 2);
  assert.equal(handles[0].dispose.mock.callCount(), 1);
  handles[0].invalidated({ reason: "late", generation: 1 });
  handles[0].error(new Error("late"));
  handles[1].invalidated({ reason: "live", generation: 2 });
  assert.deepEqual(invalidations, [2]);
  assert.equal(warnings.mock.callCount(), 0);
});

test("a provider that removes the root during subscription cannot resurrect its watch", async (t) => {
  const root = "project://volatile";
  const dispose = t.mock.fn();
  const project = makeProject(t, () => ({
    getPath: () => root,
    existsSync: () => true,
    onDidChangeFiles() {
      project.removePath(root);
      return { dispose };
    },
  }));
  project.addPath(root);
  assert.deepEqual(project.getPaths(), []);
  await assert.rejects(project.getWatcherPromise(root), /not a project root/);
  assert.equal(dispose.mock.callCount(), 1);
});

test("failed subscription leaves no half-registered root and can be retried", async (t) => {
  const root = "project://retry";
  let attempts = 0;
  const project = makeProject(t, () => ({
    getPath: () => root,
    existsSync: () => true,
    onDidChangeFiles() {
      if (++attempts === 1) throw Error("not ready");
      return new Disposable();
    },
  }));
  assert.throws(() => project.addPath(root), /not ready/);
  assert.deepEqual(project.getPaths(), []);
  project.addPath(root);
  await project.getWatcherPromise(root);
  assert.deepEqual(project.getPaths(), [root]);
});

test("bulk root registration avoids rereading the existing directories for each addition", async (t) => {
  const paths = Array.from({ length: 512 }, (_, index) => "project://folder-" + index);
  let reads = 0;
  const project = makeProject(t, (root) => ({
    getPath() {
      reads++;
      return root;
    },
    existsSync: () => true,
    onDidChangeFiles: () => new Disposable(),
  }));
  project.setPaths([...paths, ...paths]);
  await Promise.all(paths.map((root) => project.getWatcherPromise(root)));
  assert.deepEqual(project.getPaths(), paths);
  assert.ok(reads <= 8 * paths.length, String(reads));
});
