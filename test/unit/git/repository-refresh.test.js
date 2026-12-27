"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const path = require("node:path");
const GitRepository = require("../../../src/git/git-repository");

function repository(t, execute) {
  const root = path.resolve("checkout");
  const repo = new GitRepository(
    { getPath: () => path.join(root, ".git"), getWorkingDirectory: () => root },
    { gitHostClient: {}, statusSnapshotDebounceMs: 60000, refsSnapshotDebounceMs: 60000 },
  );
  t.after(() => repo.destroy());
  if (execute) t.mock.method(repo, "executeSnapshotRefresh", execute);
  return repo;
}

for (const kind of ["status", "refs"]) {
  const title = kind === "status" ? "Status" : "Refs";
  test(`an immediate ensure after a failed ${kind} refresh starts a new read`, async (t) => {
    const failure = new Error("read failed");
    let calls = 0;
    const snapshot = { initialized: true };
    const repo = repository(t, async () => {
      if (++calls === 1) throw failure;
      repo[kind + "Snapshot"] = snapshot;
    });
    const retry = repo["refresh" + title + "Snapshot"]().catch((error) => {
      assert.equal(error, failure);
      return repo["ensure" + title + "Snapshot"]();
    });
    // Both reads are synchronous mocks. A waiter attached after settlement
    // would otherwise hang forever without another event to wake it.
    assert.equal(await Promise.race([retry, nextTurn()]), snapshot);
    assert.equal(calls, 2);
  });
}

test("a failed refresh hands an immediate retry to the queued read", async (t) => {
  const first = Promise.withResolvers();
  const snapshot = { initialized: true };
  let calls = 0;
  const repo = repository(t, async () => {
    if (++calls === 1) return first.promise;
    repo.statusSnapshot = snapshot;
  });
  const retry = repo.refreshStatusSnapshot().catch(() => repo.ensureStatusSnapshot());
  await Promise.resolve();
  const queued = repo.refreshStatusSnapshot();
  first.reject(new Error("first failed"));
  assert.equal(await queued, snapshot);
  assert.equal(await Promise.race([retry, nextTurn()]), snapshot);
  assert.equal(calls, 2);
});

for (const trailing of [false, true]) {
  test(`only live callers contribute sections and priority before ${trailing ? "trailing" : "initial"} dispatch`, async (t) => {
    const first = Promise.withResolvers();
    const calls = [];
    const repo = repository(t, async (mask, options) => {
      calls.push({ mask: [...mask], priority: options.priority, ignored: options.includeIgnored });
      if (trailing && calls.length === 1) await first.promise;
    });
    const pending = trailing && repo.refreshRefsSnapshot();
    if (pending) await Promise.resolve();
    const controller = new AbortController();
    const options = { signal: controller.signal, priority: "interactive" };
    const refs = repo.refreshRefsSnapshot(options);
    const ignored = repo.refreshStatusSnapshot(options);
    const kept = repo.refreshStatusSnapshot({ includeIgnored: false });
    controller.abort();
    first.resolve();
    await Promise.all([
      assert.rejects(refs, { code: "ABORT_ERR" }),
      assert.rejects(ignored, { code: "ABORT_ERR" }),
      pending,
      kept,
    ]);
    assert.equal(calls.length, trailing ? 2 : 1);
    assert.deepEqual(calls.at(-1), { mask: ["status"], priority: undefined, ignored: false });
  });
}

test("a scheduled status update survives cancellation of its explicit caller", async (t) => {
  const calls = [];
  const repo = repository(t, async (mask, options) => {
    calls.push({ mask: [...mask], ignored: options.includeIgnored });
  });
  const subscription = repo.onDidChangeStatusSnapshot(() => {});
  const caller = new AbortController();
  const pending = repo.refreshStatusSnapshot({ signal: caller.signal, includeIgnored: false });
  caller.abort();
  await assert.rejects(pending, { code: "ABORT_ERR" });
  await nextTurn();
  assert.deepEqual(calls, [{ mask: ["status"], ignored: true }]);
  assert.equal(repo.snapshotRefreshTimer, null);
  subscription.dispose();
});

test("debounced callers keep their cancellation after a direct request absorbs their timer", async (t) => {
  const started = Promise.withResolvers();
  const work = Promise.withResolvers();
  const repo = repository(t, async (_mask, options) => {
    started.resolve(options);
    await work.promise;
  });
  const queued = new AbortController();
  const explicit = new AbortController();
  const delayed = repo.refreshStatusSnapshot({
    signal: queued.signal,
    debounce: true,
    priority: "interactive",
  });
  const direct = repo.refreshStatusSnapshot({ signal: explicit.signal, includeIgnored: false });
  const options = await started.promise;
  assert.equal(options.priority, "interactive");
  assert.equal(options.includeIgnored, true);
  assert.equal(repo.snapshotRefreshTimer, null);
  explicit.abort();
  await assert.rejects(direct, { code: "ABORT_ERR" });
  assert.equal(options.signal.aborted, false);
  queued.abort();
  await assert.rejects(delayed, { code: "ABORT_ERR" });
  assert.equal(options.signal.aborted, true);
  work.resolve();
});

test("destroy rejects queued and debounced reads without running a late host job", async (t) => {
  const work = Promise.withResolvers();
  let calls = 0;
  const repo = repository(t, async () => {
    calls++;
    return work.promise;
  });
  const active = repo.refreshStatusSnapshot();
  await Promise.resolve();
  const queued = repo.refreshStatusSnapshot();
  const deferred = repo.refreshRefsSnapshot({ debounce: true });
  repo.destroy();
  work.resolve();
  await Promise.all(
    [active, queued, deferred].map((p) => assert.rejects(p, { code: "ABORT_ERR" })),
  );
  await nextTurn();
  assert.equal(repo.snapshotRefreshTimer, null);
  assert.equal(calls, 1);
  repo.executeSnapshotRefresh.mock.restore();
  await assert.rejects(repo.refreshRefsSnapshot(), { code: "ERR_GIT_REPOSITORY_DESTROYED" });
});
