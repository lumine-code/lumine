"use strict";

// From the editor checkout: node --expose-gc benchmark/git-status-index.js
// Run several times on an idle machine. Parsing is timed separately. The
// index measurements start after cloning, as if IPC had already completed.
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const GitRepository = require("../src/git-repository");
const { parseStatusSnapshot } = require("../src/repository-status-snapshot");

function fixture(count, filesPerDirectory) {
  const oid = "a".repeat(40);
  const modified = `1 .M N... 100644 100644 100644 ${oid} ${oid} `;
  const prefix = "projects/team/feature/sources/resources/generated/client/docs/imports/views";
  const rows = Array.from({ length: count }, (_, index) => {
    const directory = String(Math.floor(index / filesPerDirectory)).padStart(6, "0");
    const file = String(index).padStart(6, "0");
    const status = index % 30;
    const record = status === 0 ? "! " : status <= 5 ? "? " : modified;
    return record + prefix + "/dir" + directory + "/ITEM" + file + ".txt";
  });
  return rows.join("\0") + "\0! node_modules/\0";
}

async function apply(repos, snapshots) {
  global.gc?.();
  let largestGap = 0;
  let previous = performance.now();
  function sample() {
    const now = performance.now();
    largestGap = Math.max(largestGap, now - previous);
    previous = now;
  }
  let complete = false;
  function pulse() {
    if (complete) return;
    sample();
    setImmediate(pulse);
  }
  const start = previous;
  setImmediate(pulse);
  try {
    await Promise.all(
      repos.map((repo, i) =>
        repo.applyStatusSnapshotSection({
          fingerprint: String(snapshots[i].generation),
          value: snapshots[i],
        }),
      ),
    );
  } finally {
    complete = true;
    sample();
    await nextTurn();
  }
  return { elapsedMs: previous - start, largestGapMs: largestGap };
}

async function run(repoCount, filesPerDirectory) {
  const count = 100000 / repoCount;
  const raw = fixture(count, filesPerDirectory);
  const started = performance.now();
  const snapshot = parseStatusSnapshot(raw, { includesIgnored: true });
  const parseOneMs = performance.now() - started;
  const changes = [];
  const repos = Array.from({ length: repoCount }, (_, index) => {
    const root = path.resolve("checkout-" + index);
    const repo = new GitRepository(
      { getPath: () => path.join(root, ".git"), getWorkingDirectory: () => root },
      { gitHostClient: {}, statusSnapshotDebounceMs: 60000 },
    );
    repo.onDidChangeStatusPaths((change) => changes.push(change));
    return repo;
  });
  try {
    const initial = await apply(
      repos,
      repos.map(() => structuredClone(snapshot)),
    );
    assert.equal(changes.length, repoCount);
    assert.ok(changes.every((change) => change.reset));
    changes.length = 0;
    const refresh = await apply(
      repos,
      repos.map(() => {
        const next = structuredClone(snapshot);
        next.generation++;
        next.files[7].path += ".moved";
        return next;
      }),
    );
    assert.equal(changes.length, repoCount);
    assert.ok(changes.every((change) => change.files.length === 2 && !change.directories.length));

    const start = performance.now();
    let hits = 0;
    let ignored = 0;
    for (const repo of repos) {
      for (const entry of snapshot.files) {
        if (repo.getStatusEntry(entry.path)) hits++;
        if (repo.isPathIgnoredCached(entry.path)) ignored++;
      }
    }
    const lookupMs = performance.now() - start;
    assert.equal(hits, repoCount * (snapshot.files.length - 1));
    assert.equal(ignored, repoCount * snapshot.counts.ignored);
    console.log(
      JSON.stringify({
        repoCount,
        count,
        filesPerDirectory,
        parseOneMs,
        initial,
        refresh,
        lookupMs,
      }),
    );
  } finally {
    for (const repo of repos) repo.destroy();
  }
}

async function main() {
  await run(1, 100);
  await run(1, 1);
  await run(100, 100);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
