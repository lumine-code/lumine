"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const ServiceHub = require("../../../src/packages/service-hub");
const Project = require("../../../src/project/project");
const ProjectDirectory = require("../../../src/project/directories/project-directory");

function makeProject(t, makeDirectory, options = {}) {
  const serviceHub = new ServiceHub();
  serviceHub.provide("project.directory-provider", "1.0.0", { directoryForURISync: makeDirectory });
  const project = new Project({
    packageManager: { serviceHub },
    repositoryRegistry: {
      createDiscovery: () => ({ clearRepositoryPathCache() {} }),
      attachProject() {},
      detachProject() {},
      setProjectRoots() {},
    },
    ...options,
  });
  t.after(() => {
    project.destroy();
    serviceHub.clear();
  });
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

test("reports a rejected provider disposer without leaving an unhandled rejection", async (t) => {
  const failure = new Error("failed to release provider watch");
  const report = t.mock.method(console, "error", () => {});
  const root = "project://late-watch";
  const project = makeProject(t, () => ({
    getPath: () => root,
    existsSync: () => true,
    onDidChangeFiles: () =>
      Promise.resolve({
        dispose: async () => {
          throw failure;
        },
      }),
  }));
  project.addPath(root);
  project.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(report.mock.callCount(), 1);
  assert.equal(report.mock.calls[0].arguments[1], failure);
});

test("reordering live roots preserves provider watches and publishes one complete permutation", async (t) => {
  const callbacks = new Map();
  const dispose = t.mock.fn();
  const existsSync = t.mock.fn(() => true);
  const makeDirectory = t.mock.fn((root) => ({
    getPath: () => root,
    existsSync,
    onDidChangeFiles(callback) {
      callbacks.set(root, callback);
      return new Disposable(dispose);
    },
  }));
  const project = makeProject(t, makeDirectory);
  const roots = Array.from({ length: 80 }, (_, i) => "project://workspace/" + i);
  project.setPaths(roots);
  const handles = await Promise.all(roots.map((root) => project.getWatcherPromise(root)));
  const directories = project.getDirectories().slice();
  const updateRoots = t.mock.method(project.repositoryRegistry, "setProjectRoots");
  const changes = [];
  project.onDidChangePaths((paths) => changes.push(paths));
  const events = [];
  project.onDidChangeFiles((files) => events.push(...files));
  const next = roots.toReversed();
  project.setPaths(next.values(), { reorderOnly: true });
  project.setPaths(next, { reorderOnly: true });
  assert.deepEqual(changes, [next]);
  assert.deepEqual(project.getPaths(), next);
  assert.equal(updateRoots.mock.callCount(), 1);
  assert.deepEqual(updateRoots.mock.calls[0].arguments[1], { reorderOnly: true });
  for (const [i, root] of roots.entries()) {
    assert.equal(await project.getWatcherPromise(root), handles[i]);
    assert.equal(project.getDirectories().at(-1 - i), directories[i]);
    callbacks.get(root)([root]);
  }
  assert.deepEqual(events, roots);
  assert.equal(existsSync.mock.callCount(), roots.length);
  assert.equal(makeDirectory.mock.callCount(), roots.length);
  assert.equal(dispose.mock.callCount(), 0);

  for (const invalid of [
    [],
    roots.slice(1),
    [...roots, roots[0]],
    roots.with(0, roots[1]),
    roots.with(0, "project://new"),
  ]) {
    assert.throws(() => project.setPaths(invalid, { reorderOnly: true }), TypeError);
    assert.deepEqual(project.getPaths(), next);
  }
  assert.equal(updateRoots.mock.callCount(), 1);
  assert.equal(dispose.mock.callCount(), 0);
  assert.deepEqual(changes, [next]);
  project.removePath(roots[1]);
  callbacks.get(roots[1])(["obsolete"]);
  await Promise.resolve();
  assert.equal(dispose.mock.callCount(), 1);
  assert.deepEqual(events, roots);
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

function local(root, real = root) {
  const directory = new ProjectDirectory(root);
  directory.realPath = real;
  directory.lowerCaseRealPath = real.toLowerCase();
  directory.existsSync = () => true;
  directory.onDidChangeFiles = () => new Disposable();
  return directory;
}

test("many roots keep aliases, ties, custom URI routing and exact prefix semantics", (t) => {
  const root = path.resolve("workspace");
  const linked = path.resolve("physical");
  const directories = Array.from({ length: 64 }, (_, i) =>
    local(path.join(root, "dir" + i), path.join(linked, "dir" + (i % 7))),
  );
  directories.push(local(path.join(root, "dir5", "nested")));
  const custom = {
    getPath: () => "project://remote",
    existsSync: () => true,
    contains: (file) => file.startsWith("virtual:"),
    relativize: (file) => (file.startsWith("virtual:") ? file.slice(8) : file),
    onDidChangeFiles: () => new Disposable(),
  };
  const roots = new Map([...directories, custom].map((dir) => [dir.getPath(), dir]));
  const project = makeProject(t, (key) => roots.get(key));
  project.setPaths(roots.keys());
  const candidates = [
    "virtual:name",
    path.join(root, "dir5", "nested", "file"),
    path.join(root, "dir50-other", "file"),
    path.join(linked, "dir5", "folder", "model.js"),
    path.join(linked, "dir2").toUpperCase(),
    ...directories.flatMap(({ path: folder }) => [
      folder,
      folder + path.sep,
      folder + path.sep.repeat(2) + "file",
      path.join(folder, "..parent", "file"),
      folder + path.sep + ".." + path.sep + "file",
    ]),
  ];
  for (const file of candidates) {
    const expected = [...roots.values()].reduce(
      (pair, dir) => {
        const relative = dir.relativize(file);
        return relative.length < pair[1].length ? [dir.getPath(), relative] : pair;
      },
      [null, file],
    );
    assert.deepEqual(project.relativizePath(file), expected, file);
    assert.equal(
      project.contains(file),
      [...roots.values()].some((dir) => dir.contains(file)),
      file,
    );
  }
  const aliased = path.join(linked, "dir5", "example");
  assert.equal(project.relativizePath(aliased)[0], directories[5].path);
  project.removePath(directories[5].path);
  assert.equal(project.relativizePath(aliased)[0], directories[12].path);
  project.addPath(directories[5].path);
  assert.equal(project.relativizePath(aliased)[0], directories[12].path);
  project.setPaths([...roots.keys()].reverse());
  assert.equal(project.relativizePath(aliased)[0], directories[61].path);
});

test("failed realpath reads can recover without a root change and stay indexed thereafter", (t) => {
  const roots = Array.from({ length: 48 }, (_, i) => path.resolve("dir" + i));
  const directories = new Map(roots.map((root) => [root, local(root)]));
  const last = directories.get(roots.at(-1));
  const link = path.resolve("physical");
  const file = path.join(link, "file");
  delete last.realPath;
  let ready = false;
  last.getRealPathSync = () => {
    if (!ready) return last.path;
    last.lowerCaseRealPath = link.toLowerCase();
    return (last.realPath = link);
  };
  const project = makeProject(t, (root) => directories.get(root));
  project.setPaths(roots);
  const unrelated = t.mock.method(directories.get(roots[1]), "getComparableRealPathSync");
  assert.deepEqual(project.relativizePath(file), [null, file]);
  ready = true;
  assert.equal(project.contains(file), true);
  assert.deepEqual(project.relativizePath(file), [last.path, "file"]);
  assert.equal(unrelated.mock.callCount(), 0);
  project.setPaths([]);
  assert.equal(project.contains(file), false);
  assert.deepEqual(project.relativizePath(file), [null, file]);
});
