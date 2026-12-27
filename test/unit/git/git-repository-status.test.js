"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const GitRepository = require("../../../src/git/git-repository");
const { parseStatusSnapshot } = require("../../../src/git/snapshots/status");

const root = path.resolve("checkout");
const tracked = (status, file) => "1 " + status + " N... 100644 100644 100644 head index " + file;
const conflict = (file) => "u UU N... 100644 100644 100644 100644 one two three " + file;

function repository(t) {
  const repo = new GitRepository(
    { getPath: () => path.join(root, ".git"), getWorkingDirectory: () => root },
    { gitHostClient: {}, statusSnapshotDebounceMs: 60000 },
  );
  t.after(() => repo.destroy());
  return repo;
}

function section(records, generation = 1, includesIgnored = true) {
  return {
    fingerprint: String(generation),
    value: parseStatusSnapshot(records.join("\0") + "\0", { generation, includesIgnored }),
  };
}

test("later siblings propagate newly added status flags through every shared ancestor", async (t) => {
  const repo = repository(t);
  const changes = [];
  repo.onDidChangeStatusPaths((event) => changes.push(event));
  const folder = "catalog/one/two/three";
  const ancestors = [folder, "catalog/one/two", "catalog/one", "catalog", ""];
  const files = [tracked("A.", folder + "/first"), tracked("A.", folder + "/second")];
  const summary = {
    source: "snapshot",
    conflicted: false,
    modified: false,
    added: true,
    staged: true,
    unstaged: false,
  };

  let generation = 0;
  async function check(expectedChanges) {
    await repo.applyStatusSnapshotSection(section(files, ++generation));
    const event = changes.at(-1);
    assert.equal(event.generation, generation);
    assert.deepEqual(event.directories, expectedChanges);
    assert.ok(Object.isFrozen(event.directories));
    for (const dir of ancestors) {
      const current = repo.getDirectoryStatusSummary(path.join(root, dir));
      assert.ok(Object.isFrozen(current));
      assert.deepEqual(current, files.length ? summary : null, dir);
    }
  }

  await check([]);
  files.push("? " + folder + "/third");
  summary.unstaged = true;
  await check(ancestors);
  files.push(tracked(".M", folder + "/fourth"));
  summary.modified = true;
  await check(ancestors);
  files.push(conflict(folder + "/fifth"));
  summary.conflicted = true;
  await check(ancestors);
  files.reverse();
  await check([]);
  files.splice(0, 3);
  summary.conflicted = summary.modified = summary.unstaged = false;
  await check(ancestors);
  files.length = 0;
  await check(ancestors);
});

test("path deltas preserve rename sources, ignored transitions and removal order", async (t) => {
  const repo = repository(t);
  const changes = [];
  repo.onDidChangeStatusPaths((event) => changes.push(event));
  const rename = "2 R. N... 100644 100644 100644 head index R090 new/item";
  const copy = "2 C. N... 100644 100644 100644 head index C099 new/item";
  await repo.applyStatusSnapshotSection(
    section([rename, "old/source", "! log", "? removed/a", "? removed/b", "! cache/"]),
  );
  await repo.applyStatusSnapshotSection(
    section([copy, "other/source", "? old/source", "? log", "! removed/a", "! cache/"], 2),
  );
  const event = changes.at(-1);
  assert.deepEqual(event.files, [
    "new/item",
    "old/source",
    "other/source",
    "log",
    "removed/a",
    "removed/b",
  ]);
  assert.deepEqual(event.ignoredFiles, ["removed/a", "log"]);
  assert.deepEqual(event.ignoredDirectories, []);
  assert.ok(Object.isFrozen(event.files));
  assert.equal(repo.getStatusEntry("new/item").originalPath, "other/source");
  assert.equal(repo.getPathStatusSummary("new/item").renamed, true);
  assert.equal(repo.getDirectoryStatusSummary("removed"), null);
  await repo.applyStatusSnapshotSection(section(["? another"], 3, false));
  assert.equal(changes.at(-1).reset, true);
  assert.deepEqual(changes.at(-1).files, []);
});

test("ignored paths honor complete segments and the current snapshot's longest prefix", async (t) => {
  const repo = repository(t);
  const ignored = "deps/cache/folder with spaces";
  const tail = "/child".repeat(12);
  await repo.applyStatusSnapshotSection(section(["! " + ignored + "/", "! deps/a", "! out/"]));
  for (const [file, expected] of [
    [ignored, true],
    [ignored + "/", true],
    [ignored + tail, true],
    [ignored + "-old" + tail, false],
    ["./deps/a", true],
    ["deps/a/child", false],
    ["out" + tail, true],
    ["outside" + tail, false],
    ["../out/child", false],
    [path.join(root, ignored, "x"), true],
  ])
    assert.equal(repo.isPathIgnoredCached(file), expected, file);

  await repo.applyStatusSnapshotSection(section(["! out/", "! raw\\name"]));
  assert.equal(repo.isPathIgnoredCached(ignored + tail), false);
  assert.equal(repo.isPathIgnoredCached("raw\\name"), true);
  assert.equal(repo.isPathIgnoredCached("raw/name"), process.platform === "win32");
  assert.equal(repo.isPathIgnoredCached("OUT/child"), process.platform === "win32");
  await repo.applyStatusSnapshotSection(section([]));
  assert.equal(repo.isPathIgnoredCached("out"), false);
});

test("a burst of small snapshots shares the renderer turn across repositories", async (t) => {
  await nextTurn();
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const first = repository(t);
  const second = repository(t);
  await first.applyStatusSnapshotSection(section(["? first"]));
  elapsed = 3;
  const controller = new AbortController();
  const pending = second.applyStatusSnapshotSection(section(["? second"]), controller.signal);
  controller.abort();
  await assert.rejects(pending, { code: "ABORT_ERR" });
  assert.equal(first.getStatusEntry("first").path, "first");
  assert.equal(second.getStatusSnapshot().initialized, false);
});

test("a status-only change does not rescan all previous keys to find removals", async (t) => {
  const repo = repository(t);
  const entries = Array.from({ length: 64 }, (_, i) => "? parent/d" + i + "/item");
  await repo.applyStatusSnapshotSection(section(entries));
  const changed = t.mock.fn();
  repo.onDidChangeStatusPaths(changed);
  const files = t.mock.method(repo.statusEntriesByPath, "entries");
  const directories = t.mock.method(repo.directoryStatusAggregates, "entries");
  entries[25] = tracked("A.", "parent/d25/item");
  await repo.applyStatusSnapshotSection(section(entries, 2));
  assert.equal(files.mock.callCount(), 0);
  assert.equal(directories.mock.callCount(), 0);
  const event = changed.mock.calls[0].arguments[0];
  assert.deepEqual(event.files, ["parent/d25/item"]);
  // The parents entered the index with d0, before d25.
  assert.deepEqual(event.directories, ["parent", "", "parent/d25"]);
});

test("cancelling a large removal delta keeps the accepted lookup tables and emits nothing", async (t) => {
  const repo = repository(t);
  const files = Array.from({ length: 5000 }, (_, i) => "? parent/d" + i + "/item");
  const original = await repo.applyStatusSnapshotSection(section([...files, "! cache/"]));
  const changed = t.mock.fn();
  repo.onDidChangeStatusPaths(changed);
  const controller = new AbortController();
  const pending = repo.applyStatusSnapshotSection(section([], 2), controller.signal);
  controller.abort();
  await assert.rejects(pending, { code: "ABORT_ERR" });
  assert.equal(repo.getStatusSnapshot(), original);
  assert.equal(repo.getStatusEntry("parent/d0/item"), original.files[0]);
  assert.equal(repo.getDirectoryStatusSummary("parent").added, true);
  assert.equal(repo.isPathIgnoredCached("cache/file"), true);
  assert.equal(changed.mock.callCount(), 0);
});
