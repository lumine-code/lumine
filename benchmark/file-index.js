"use strict";

// Run with node --expose-gc benchmark/file-index.js [rounds]. Feed deterministic
// ripgrep-sized batches so the measurement covers the index, independent of disk
// cache state and the order in which the crawler happens to walk the tree.
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { Disposable } = require("@lumine-code/event-kit");
const FileIndex = require("../src/project/index/file-index");

const files = 120000;
const burst = 32000;
const rounds = Number(process.argv[2] ?? 5);
if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error("Expected a positive round count.");
if (!global.gc) throw Error("Use node --expose-gc to measure retained memory.");

function fixture(roots) {
  const handles = new Map();
  const project = {
    getDirectories: () => roots.map((root) => ({ getPath: () => root })),
    onDidChangePaths: () => new Disposable(),
    onDidChangeFiles: () => new Disposable(),
    crawl({ directoryPaths: [root], didFindPaths }) {
      const { promise, resolve } = Promise.withResolvers();
      promise.cancel = resolve;
      handles.set(root, { didFindPaths, resolve });
      return promise;
    },
  };
  const index = new FileIndex();
  index.attachProject(project);
  return { index, handles };
}

function heap() {
  global.gc();
  return process.memoryUsage().heapUsed;
}

async function feed(handles, paths) {
  for (const [root, names] of paths) {
    const crawl = handles.get(root);
    for (let i = 0; i < names.length; i += 100) {
      crawl.didFindPaths(names.slice(i, i + 100));
      if ((i + 100) % 1000 === 0) await nextTurn();
    }
  }
}

async function finish(index, handles) {
  for (const crawl of handles.values()) crawl.resolve();
  await Promise.resolve();
  await index.whenIdle();
  assert.equal(index.isIndexing(), false);
}

// Sample the longest turn including work scheduled by earlier slices.
async function processEvents(index, events) {
  let max = 0;
  let previous = performance.now();
  const start = previous;
  let tick;
  const sample = () => {
    const now = performance.now();
    max = Math.max(max, now - previous);
    previous = now;
  };
  const pulse = () => {
    sample();
    tick = setImmediate(pulse);
  };
  tick = setImmediate(pulse);
  try {
    index.handleFileEvents(events);
    await index.whenIdle();
    sample();
    return { elapsed: previous - start, max };
  } finally {
    clearImmediate(tick);
  }
}

async function measure(rootCount) {
  const roots = Array.from({ length: rootCount }, (_, i) => path.resolve("project-" + i));
  const paths = new Map(roots.map((root) => [root, []]));
  const created = [];
  const deleted = [];
  for (let i = 0; i < files; i++) {
    const root = roots[i % rootCount];
    const dir = path.join(root, "packages", "sources", "dir-" + Math.floor(i / 1000));
    // Materialize the input strings up front. Otherwise V8 can flatten
    // path.join ropes during indexing and count discarded input as savings.
    const file = Buffer.from(path.join(dir, "file-" + i + ".js")).toString();
    paths.get(root).push(file);
    if (i < burst) {
      created.push({
        action: "created",
        path: Buffer.from(path.join(dir, "new-" + i + ".js")).toString(),
      });
      deleted.push({ action: "deleted", path: file });
    }
  }
  const { index, handles } = fixture(roots);
  try {
    const initial = heap();
    let start = performance.now();
    await feed(handles, paths);
    const streamingMs = performance.now() - start;
    index.flushEmit();
    const streamingMiB = (heap() - initial) / 1024 ** 2;
    start = performance.now();
    await finish(index, handles);
    const finishMs = performance.now() - start;
    assert.equal(index.getPathCount(), files);

    const previous = index.getPaths();
    // A real refresh re-decodes every path. Do not benchmark repeated lookups
    // of the exact string objects already held in the live index.
    const refreshed = new Map(
      Array.from(paths, ([root, names]) => [
        root,
        names.map((name) => Buffer.from(name).toString()),
      ]),
    );
    const retained = heap();
    start = performance.now();
    const refresh = index.refresh();
    await feed(handles, refreshed);
    const stagingMs = performance.now() - start;
    const stagingMiB = (heap() - retained) / 1024 ** 2;
    start = performance.now();
    await finish(index, handles);
    await refresh;
    const reconcileMs = performance.now() - start;
    assert.equal(index.getPaths(), previous);
    for (const [root, names] of paths) assert.deepEqual(index.getPathsForRoot(root), names);

    const obsolete = index.refresh();
    const stale = handles.get(roots[0]);
    for (const [root, names] of paths)
      handles.get(root).didFindPaths(names.slice(0, Math.floor(names.length / 2)));
    stale.didFindPaths([path.join(roots[0], "retired")]);
    start = performance.now();
    const latest = index.refresh();
    stale.didFindPaths([path.join(roots[0], "late")]);
    await obsolete;
    const cancellationMs = performance.now() - start;
    await feed(handles, paths);
    await finish(index, handles);
    await latest;
    assert.equal(index.getPaths(), previous);

    const removal = await processEvents(index, deleted);
    assert.equal(index.getPathCount(), files - burst);
    for (const event of deleted) assert.equal(index.has(event.path), false);
    const creation = await processEvents(index, created);
    assert.equal(index.getPathCount(), files - burst);
    for (const entry of index.entries.values()) {
      assert.equal(entry.pendingAdmissions.size, 0);
      assert.equal(entry.dirty, true);
    }
    return {
      streamingMs,
      finishMs,
      streamingMiB,
      stagingMs,
      reconcileMs,
      stagingMiB,
      cancellationMs,
      deleteMs: removal.elapsed,
      deleteLongestTurnMs: removal.max,
      createMs: creation.elapsed,
      createLongestTurnMs: creation.max,
    };
  } finally {
    index.destroy();
  }
}

async function main() {
  for (const rootCount of [1, 64]) {
    const samples = [];
    for (let i = 0; i < rounds; i++) samples.push(await measure(rootCount));
    const median = {};
    for (const key of Object.keys(samples[0])) {
      const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
      median[key] = Number(values[Math.floor(values.length / 2)].toFixed(2));
    }
    console.log(JSON.stringify({ rootCount, files, burst, rounds, median, samples }));
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
