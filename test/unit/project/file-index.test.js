const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const FileIndex = require("../../../src/project/index/file-index");
const FileIndexDirectoryTree = require("../../../src/project/index/file-index-directory-tree");

const root = path.resolve("index-fixture");
const under = (...parts) => path.join(root, ...parts);

function fixture(t, roots = [root], aliases = new Map()) {
  const handles = new Map();
  const project = {
    getDirectories: () =>
      roots.map((name) => ({
        getPath: () => name,
        getRealPathSync: () => aliases.get(name) ?? name,
      })),
    onDidChangePaths: () => new Disposable(),
    onDidChangeFiles: () => new Disposable(),
    crawl({ directoryPaths: [name], didFindPaths, linkScan }) {
      const { promise, resolve, reject } = Promise.withResolvers();
      promise.cancel = resolve;
      handles.set(name, { didFindPaths, linkScan, resolve, reject, promise });
      return promise;
    },
  };
  const index = new FileIndex();
  t.after(() => index.destroy());
  index.attachProject(project);
  const finish = async () => {
    for (const handle of handles.values()) handle.resolve();
    await Promise.resolve();
    await index.whenIdle();
    assert.equal(index.isIndexing(), false);
  };
  return { index, handles, finish };
}

// As on watcher readiness, replace the first listing before it has delivered
// any paths. The link-aware worker publishes its policy flag at completion.
function linkedFixture(t) {
  const { index, handles } = fixture(t);
  const { project } = index;
  index.config = { get: (key) => (key === "core.followSymlinks" ? true : undefined) };
  project.fileWatchClient = {};
  project.repositoryForPath = async () => null;
  const file = { isFile: () => true, isSymbolicLink: () => false };
  const stat = t.mock.method(fs.promises, "lstat", async () => file);
  t.mock.method(index, "hasNonVcsIgnoreFileAsync", async () => false);
  const scopes = [];
  const crawl = project.crawl.bind(project);
  t.mock.method(project, "crawl", (options) => {
    const names = options.linkScan?.scopes;
    if (!names) return crawl(options);
    scopes.push(names);
    // The worker honors *.{js,py} and !ok.js, which Git alone cannot decide.
    if (names.includes("ok.js")) options.didFindPaths([under("ok.js")]);
    return Promise.resolve();
  });
  const start = () => {
    const done = index.refresh();
    return { ...handles.get(root), done };
  };
  const create = (...names) =>
    index.handleFileEvents(names.map((name) => ({ action: "created", path: under(name) })));
  return { index, start, create, file, stat, scopes };
}

test("holds ordinary creates until the full listing has identified brace rules", async (t) => {
  const { index, start, create, scopes } = linkedFixture(t);
  const initial = start();
  const seen = [];
  index.observe(({ added }) => seen.push(...added));
  create("existing.py", "ok.js");
  await index.whenIdle();
  assert.ok(!index.has(under("existing.py")));
  assert.equal(scopes.length, 0);
  initial.linkScan.needsPolicyCheck = true;
  initial.didFindPaths([under("ordinary.txt")]);
  initial.resolve();
  await initial.done;
  await index.whenIdle();
  assert.equal(scopes.length, 1);
  assert.deepEqual(scopes[0].sort(), ["existing.py", "ok.js"]);
  assert.equal(index.project.crawl.mock.callCount(), 2);
  assert.deepEqual(index.getPaths(), [under("ordinary.txt"), under("ok.js")]);
  assert.ok(!seen.includes(under("existing.py")));
});

for (const result of ["ordinary", "brace", "failed"]) {
  test("a delayed stat uses the result of the current listing: " + result, async (t) => {
    const { index, start, create, file, stat, scopes } = linkedFixture(t);
    const scan = start();
    const pending = Promise.withResolvers();
    stat.mock.mockImplementationOnce(() => pending.promise);
    create("existing.py");
    assert.equal(stat.mock.callCount(), 1);
    scan.linkScan.needsPolicyCheck = result === "brace";
    if (result === "failed") scan.reject(new Error("Listing failed"));
    else scan.resolve();
    await scan.done;
    pending.resolve(file);
    await index.whenIdle();
    assert.equal(index.has(under("existing.py")), result === "ordinary");
    assert.deepEqual(scopes, result === "ordinary" ? [] : [["existing.py"]]);
  });
}

test("a replacement listing retires queued policy checks and late stats", async (t) => {
  const { index, start, create, file, stat, scopes } = linkedFixture(t);
  const initial = start();
  initial.resolve();
  await initial.done;
  const previous = start();
  create("ok.js");
  await index.whenIdle();
  assert.ok(!index.has(under("ok.js")));
  const late = Promise.withResolvers();
  stat.mock.mockImplementationOnce(() => late.promise);
  create("late.js");
  const replacement = start();
  replacement.didFindPaths([under("ordinary.txt")]);
  replacement.resolve();
  await Promise.all([previous.done, replacement.done]);
  late.resolve(file);
  await index.whenIdle();
  assert.deepEqual(scopes, []);
  assert.deepEqual(index.getPaths(), [under("ordinary.txt")]);
});

test("an ignore-file change invalidates a normal admission during the final stat", async (t) => {
  const { index, start, create, file, stat, scopes } = linkedFixture(t);
  const initial = start();
  initial.resolve();
  await initial.done;
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  stat.mock.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  }, 1);
  create("existing.py");
  await started.promise;
  index.handleFileEvents([{ action: "updated", path: under(".gitignore") }]);
  pending.resolve(file);
  await index.whenIdle();
  assert.ok(!index.has(under("existing.py")));
  assert.deepEqual(scopes, [["existing.py"]]);
});

test("a listing cannot overwrite a newer policy change before the next refresh", async (t) => {
  const { index, start, create, scopes } = linkedFixture(t);
  const initial = start();
  index.handleFileEvents([
    { action: "renamed", oldPath: under(".gitignore"), path: under("rules") },
  ]);
  await index.whenIdle();
  initial.resolve();
  await initial.done;
  await index.whenIdle();
  create("existing.py");
  await index.whenIdle();
  assert.ok(!index.has(under("existing.py")));
  assert.deepEqual(scopes, [["rules"], ["existing.py"]]);
  const fresh = start();
  fresh.resolve();
  await fresh.done;
  create("existing.py");
  await index.whenIdle();
  assert.ok(index.has(under("existing.py")));
  assert.equal(scopes.length, 2);
});

test("a bulk reconciliation alone does not require scoped checks for ordinary creates", async (t) => {
  const { index, start, create, scopes } = linkedFixture(t);
  const initial = start();
  initial.resolve();
  await initial.done;
  create(...Array.from({ length: 101 }, (_, i) => "bulk-" + i));
  await index.whenIdle();
  assert.equal(index.entries.get(root).dirty, true);
  create("ordinary.txt");
  await index.whenIdle();
  assert.ok(index.has(under("ordinary.txt")));
  assert.deepEqual(scopes, []);
});

test("destroy cancels every crawl even when a subscription and a link disposer fail", (t) => {
  const { index, handles } = fixture(t, [root, root + "-other"]);
  const first = new Error("project listener");
  const second = new Error("watch");
  index.projectSubscriptions.add(
    new Disposable(() => {
      throw first;
    }),
  );
  index.entries.get(root).links = {
    dispose() {
      throw second;
    },
  };
  const cancels = [...handles.values()].map(({ promise }) => t.mock.method(promise, "cancel"));
  assert.throws(
    () => index.destroy(),
    (error) => {
      assert.deepEqual(error.errors, [first, second]);
      return true;
    },
  );
  assert.equal(cancels.length, 2);
  assert.ok(cancels.every((cancel) => cancel.mock.callCount() === 1));
  assert.equal(index.entries.size, 0);
  assert.equal(index.project, null);
  assert.equal(index.emitter.disposed, true);
});

test("loads, enumerates and prunes a deep tree without recursion", () => {
  const tree = new FileIndexDirectoryTree(root);
  const deepest = under("d/".repeat(9000));
  const inside = path.join(deepest, "first.txt");
  const sibling = under("sibling", "next.txt");
  const direct = under("readme.txt");
  tree.add(inside);
  tree.add(sibling);
  tree.add(direct);
  assert.deepEqual([...tree.pathsUnder(root)], [direct, inside, sibling]);
  assert.deepEqual([...tree.pathsUnder(under("d", "d"))], [inside]);
  for (const file of tree.pathsUnder(root)) tree.delete(file);
  assert.equal(tree.directories.size, 1);
  assert.deepEqual([...tree.pathsUnder(root)], []);
});

test("streams each file into one tree and avoids replaying unchanged paths on refresh", async (t) => {
  const { index, handles, finish } = fixture(t);
  const paths = Array.from({ length: 200 }, (_, i) => under("pkg", "dir" + (i % 4), "file-" + i));
  const insert = t.mock.method(FileIndexDirectoryTree.prototype, "add");
  const add = t.mock.method(index, "addToRoot");
  const lookup = t.mock.method(index, "deletionSequence");
  handles.get(root).didFindPaths(paths);
  const snapshot = index.getPaths();
  assert.deepEqual(snapshot, paths);
  await finish();
  index.refresh();
  handles.get(root).didFindPaths(paths.toReversed());
  await finish();
  assert.equal(index.getPaths(), snapshot);
  assert.deepEqual(index.getPathsForRoot(root), paths);
  assert.equal(insert.mock.callCount(), paths.length);
  assert.equal(add.mock.callCount(), paths.length);
  assert.equal(lookup.mock.callCount(), 0);
});

test("replacing a partial first crawl retires stale paths and ignores synchronous and late callbacks", async (t) => {
  const { index, handles, finish } = fixture(t);
  const old = handles.get(root);
  const retired = under("retired"),
    kept = under("kept"),
    fresh = under("fresh");
  old.didFindPaths([retired, kept]);
  old.promise.cancel = () => {
    old.didFindPaths([under("during-cancel")]);
    old.resolve();
  };
  const replacement = index.refresh();
  old.didFindPaths([under("late")]);
  assert.deepEqual(index.getPaths(), [retired, kept]);
  handles.get(root).didFindPaths([fresh, kept]);
  assert.deepEqual(index.getPaths(), [retired, kept, fresh]);
  await finish();
  await replacement;
  assert.deepEqual(index.getPaths(), [kept, fresh]);
});

test("a directory deletion removes both live and newly staged descendants without reordering additions", async (t) => {
  const { index, handles, finish } = fixture(t);
  const stable = under("stable"),
    retired = under("tree", "retired"),
    staged = under("tree", "staged");
  handles.get(root).didFindPaths([retired, stable]);
  await finish();
  const deltas = [];
  index.observe((change) => deltas.push(change));
  const additions = [under("a", "first"), under("b", "next"), under("a", "last")];
  const refresh = index.refresh();
  const { didFindPaths } = handles.get(root);
  didFindPaths([retired, staged, ...additions, stable]);
  assert.deepEqual(index.getPaths(), [retired, stable]);
  index.handleFileEvents([{ action: "deleted", path: under("tree") }]);
  await index.whenIdle();
  didFindPaths([staged, retired]);
  await finish();
  await refresh;
  assert.deepEqual(index.getPaths(), [stable, ...additions]);
  assert.deepEqual(
    deltas.flatMap((d) => d.removed),
    [retired],
  );
  assert.deepEqual(
    deltas.flatMap((d) => d.added),
    [retired, stable, ...additions],
  );
  assert.equal(deltas.at(-1).indexing, false);
});

test("a root deletion reaches every alias, including a real directory below a registered parent", async (t) => {
  const shared = under("shared"),
    a = path.resolve("alias-a"),
    b = path.resolve("alias-b");
  const { index, handles, finish } = fixture(
    t,
    [root, shared, a, b],
    new Map([
      [a, shared],
      [b, shared],
    ]),
  );
  handles.get(root).didFindPaths([under("unrelated"), under("shared", "file")]);
  for (const name of [shared, a, b]) handles.get(name).didFindPaths([path.join(name, "file")]);
  await finish();
  index.handleFileEvents([{ action: "deleted", path: shared }]);
  await index.whenIdle();
  assert.deepEqual(index.getPaths(), [under("unrelated")]);
  for (const name of [shared, a, b]) assert.deepEqual(index.getPathsForRoot(name), []);
});

test("deletion attribution checks roots per directory rather than per sibling", async (t) => {
  const roots = Array.from({ length: 16 }, (_, i) => under("project-" + i));
  const { index, handles, finish } = fixture(t, roots);
  const paths = Array.from({ length: 300 }, (_, i) => path.join(roots[0], "dir", "child-" + i));
  handles.get(roots[0]).didFindPaths(paths);
  await finish();
  const check = t.mock.method(index, "toIndexPath");
  index.handleFileEvents(paths.map((file) => ({ action: "deleted", path: file })));
  await index.whenIdle();
  assert.equal(index.getPathCount(), 0);
  assert.ok(check.mock.callCount() <= roots.length);
});

test("a bulk create bounds pending work and supersedes an earlier admission outside the retained prefix", async (t) => {
  const { index, finish } = fixture(t);
  await finish();
  const candidate = under("later.js");
  const delayed = Promise.withResolvers();
  const stat = t.mock.method(fs.promises, "lstat", () => delayed.promise);
  const events = Array.from({ length: 1000 }, (_, i) => ({
    action: "created",
    path: under("file-" + i),
  }));
  const entry = index.entries.get(root);
  const insert = t.mock.method(entry.pendingTree, "add");
  index.handleFileEvents([{ action: "created", path: candidate }]);
  index.handleFileEvents([...events, { action: "created", path: candidate }]);
  await index.eventWork;
  delayed.resolve({ isFile: () => true });
  await index.whenIdle();
  assert.equal(index.has(candidate), false);
  assert.equal(stat.mock.callCount(), 1);
  assert.ok(insert.mock.callCount() <= 102);
  assert.equal(entry.pendingAdmissions.size, 0);
  assert.equal(entry.dirty, true);
});

test("an interrupted event batch does not dirty the replacement generation", async (t) => {
  const { index, handles, finish } = fixture(t);
  await finish();
  const last = under("last");
  let replacement;
  const collect = index.collectCreated.bind(index);
  t.mock.method(index, "collectCreated", (file, ...args) => {
    collect(file, ...args);
    if (file === last) replacement = index.refresh();
  });
  const events = Array.from({ length: 120 }, (_, i) => ({
    action: "created",
    path: under(String(i)),
  }));
  index.handleFileEvents([
    ...events,
    { action: "created", path: last },
    { action: "updated", path: under(".gitignore") },
  ]);
  await index.eventWork;
  handles.get(root).didFindPaths([last]);
  await finish();
  await replacement;
  assert.deepEqual(index.getPaths(), [last]);
  assert.equal(index.entries.get(root).dirty, false);
});

test("a rejected obsolete crawl cannot settle the next generation", async (t) => {
  const { index, handles, finish } = fixture(t);
  const old = handles.get(root);
  const warning = t.mock.fn();
  index.project.notificationManager = { addWarning: warning };
  old.promise.cancel = () => {};
  const retry = index.refresh();
  old.reject(new Error("Obsolete"));
  await Promise.resolve();
  assert.equal(warning.mock.callCount(), 0);
  assert.equal(index.isIndexing(), true);
  handles.get(root).didFindPaths([under("current")]);
  await finish();
  await retry;
  assert.deepEqual(index.getPaths(), [under("current")]);
});

test("a failed refresh leaves the previous complete listing and allows a retry", async (t) => {
  const { index, handles, finish } = fixture(t);
  const original = under("accepted.txt");
  const pending = under("pending.txt");
  const warning = t.mock.fn();
  index.project.notificationManager = { addWarning: warning };
  handles.get(root).didFindPaths([original]);
  await finish();
  const observed = [];
  const sub = index.observe((state) => observed.push(state));
  t.after(() => sub.dispose());
  const first = index.refresh();
  const failure = handles.get(root);
  failure.didFindPaths([pending]);
  failure.reject(new Error("Cannot read directory"));
  await first;
  assert.equal(index.isIndexing(), false);
  assert.equal(observed.at(-1).indexing, false);
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments[1].detail, /Cannot read directory/);
  failure.didFindPaths([under("obsolete.txt")]);
  assert.deepEqual(index.getPaths(), [original]);
  const retry = index.refresh();
  handles.get(root).didFindPaths([pending]);
  await finish();
  await retry;
  assert.deepEqual(index.getPaths(), [pending]);
});
