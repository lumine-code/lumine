const { describe, beforeEach, afterEach, it } = require("node:test");
const useTestClock = require("../../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const path = require("path");
const CoreGitRepository = require("../../../src/git/git-repository");
const { parseStatusSnapshot } = require("../../../src/git/snapshots/status");

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function snapshotResponse(request, suffix = "current") {
  const result = {};
  if (request.status) {
    result.status = {
      fingerprint: `status-${suffix}`,
      unchanged: false,
      value: parseStatusSnapshot(`# branch.oid abc123\0# branch.head main\0? ${suffix}.txt\0`, {
        generation: request.generations.status,
        includesIgnored: request.includeIgnored,
      }),
    };
  }
  if (request.refs) {
    result.refs = {
      fingerprint: `refs-${suffix}`,
      unchanged: false,
      value: {
        schemaVersion: 1,
        generation: request.generations.refs,
        initialized: true,
        head: { oid: "abc123", name: "main", detached: false, unborn: false },
        branches: [],
        remoteBranches: [],
        tags: [],
        remotes: [],
        worktrees: [],
      },
    };
  }
  return result;
}

describe("debounced repository snapshot requests", () => {
  let repository, getSnapshot;

  beforeEach((t) => {
    const workingDirectory = path.resolve("debounced-snapshot-working-directory");
    getSnapshot = t.mock.fn(async (_descriptor, request) => snapshotResponse(request));
    repository = new CoreGitRepository(
      {
        getPath: () => path.join(workingDirectory, ".git"),
        getWorkingDirectory: () => workingDirectory,
      },
      {
        gitHostClient: { getSnapshot },
        statusSnapshotDebounceMs: 150,
        refsSnapshotDebounceMs: 150,
      },
    );
  });

  afterEach(() => repository.destroy());

  it("combines a burst of awaited status and refs requests with subscriber refreshes", async () => {
    repository.onDidChangeStatusSnapshot(() => {});
    repository.onDidChangeRefsSnapshot(() => {});
    const pending = [];
    for (let index = 0; index < 20; index++) {
      pending.push(repository.refreshStatusSnapshot({ debounce: true }));
      pending.push(repository.refreshRefsSnapshot({ debounce: true }));
      repository.scheduleStatusSnapshotRefresh();
      repository.scheduleRefsSnapshotRefresh();
    }
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 0);
    clock.tick(149);
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 0);

    clock.tick(1);
    const snapshots = await Promise.all(pending);
    assert.equal(getSnapshot.mock.callCount(), 1);
    const request = getSnapshot.mock.calls.at(-1).arguments[1];
    assert.equal(request.status, true);
    assert.equal(request.refs, true);
    assert.equal(snapshots[0], repository.getStatusSnapshot());
    assert.equal(snapshots[1], repository.getRefsSnapshot());
    assert.equal(snapshots[38], snapshots[0]);
    assert.equal(snapshots[39], snapshots[1]);
  });

  for (const kind of ["Status", "Refs"]) {
    const refresh = `refresh${kind}Snapshot`;
    const observe = `onDidChange${kind}Snapshot`;
    const get = `get${kind}Snapshot`;

    it(`awaits a debounced ${kind.toLowerCase()} refresh without subscribers`, async () => {
      const pending = repository[refresh]({ debounce: true });
      await nextTurn();
      assert.equal(getSnapshot.mock.callCount(), 0);
      clock.tick(150);

      const snapshot = await pending;
      assert.equal(snapshot.initialized, true);
      assert.equal(snapshot, repository[get]());
      assert.equal(getSnapshot.mock.callCount(), 1);
    });

    it(`lets an immediate ${kind.toLowerCase()} refresh fulfill deferred callers`, async () => {
      const deferred = repository[refresh]({ debounce: true });
      const immediate = repository[refresh]();
      const [deferredSnapshot, immediateSnapshot] = await Promise.all([deferred, immediate]);
      assert.equal(deferredSnapshot, immediateSnapshot);
      assert.equal(getSnapshot.mock.callCount(), 1);
      clock.tick(300);
      await nextTurn();
      assert.equal(getSnapshot.mock.callCount(), 1);
    });

    it(`does not cancel an awaited ${kind.toLowerCase()} request when the last subscriber leaves`, async () => {
      const subscription = repository[observe](() => {});
      const pending = repository[refresh]({ debounce: true });
      subscription.dispose();
      clock.tick(150);

      assert.equal((await pending).initialized, true);
      assert.equal(getSnapshot.mock.callCount(), 1);
    });
  }

  it("aborts one deferred waiter while preserving another caller's refresh", async () => {
    const controller = new AbortController();
    const aborted = repository.refreshStatusSnapshot({
      debounce: true,
      signal: controller.signal,
    });
    const rejected = assert.rejects(
      aborted,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    const kept = repository.refreshStatusSnapshot({ debounce: true });
    controller.abort();
    await rejected;
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 0);
    clock.tick(150);

    assert.equal((await kept).initialized, true);
    assert.equal(getSnapshot.mock.callCount(), 1);
  });

  it("preserves background interest when the only deferred caller aborts", async (t) => {
    // Publishing a large index yields to the renderer even if the host
    // returns immediately. The observer still owns that work after abort.
    const files = Array.from({ length: 3000 }, (_, i) => `? item-${i}.txt\0`).join("");
    getSnapshot.mock.mockImplementation((_descriptor, request) => {
      const result = snapshotResponse(request);
      result.status.value = parseStatusSnapshot(files, {
        generation: request.generations.status,
        includesIgnored: request.includeIgnored,
      });
      return result;
    });
    const delivered = Promise.withResolvers();
    const changed = t.mock.fn(delivered.resolve);
    repository.onDidChangeStatusSnapshot(changed);
    const controller = new AbortController();
    const pending = repository.refreshStatusSnapshot({ debounce: true, signal: controller.signal });
    const rejected = assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    controller.abort();
    await rejected;
    clock.tick(150);
    await nextTurn();

    assert.equal(getSnapshot.mock.callCount(), 1);
    await delivered.promise;
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(repository.getStatusSnapshot().files.length, 3000);
  });

  it("does not start work after its only deferred caller aborts", async () => {
    const controller = new AbortController();
    const pending = repository.refreshStatusSnapshot({ debounce: true, signal: controller.signal });
    const rejected = assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    controller.abort();
    await rejected;
    clock.tick(300);
    await nextTurn();

    assert.equal(getSnapshot.mock.callCount(), 0);
  });

  it("merges ignored-file and priority options from deferred callers", async () => {
    const first = repository.refreshStatusSnapshot({ debounce: true, includeIgnored: false });
    const second = repository.refreshStatusSnapshot({
      debounce: true,
      includeIgnored: true,
      priority: "interactive",
    });
    clock.tick(150);
    const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);

    assert.equal(getSnapshot.mock.callCount(), 1);
    const [_descriptor, request, options] = getSnapshot.mock.calls.at(-1).arguments;
    assert.equal(request.includeIgnored, true);
    assert.equal(options.priority, "interactive");
    assert.equal(firstSnapshot.includesIgnored, true);
    assert.equal(secondSnapshot, firstSnapshot);
  });

  it("keeps the original deadline while filesystem events continue arriving", async () => {
    const pending = [repository.refreshStatusSnapshot({ debounce: true })];
    for (let index = 0; index < 4; index++) {
      clock.tick(30);
      pending.push(repository.refreshStatusSnapshot({ debounce: true }));
    }
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 0);
    clock.tick(30);
    await Promise.all(pending);

    assert.equal(getSnapshot.mock.callCount(), 1);
  });

  it("cancels worker work when its only deferred caller aborts after dispatch", async () => {
    let ownedSignal;
    getSnapshot.mock.mockImplementation(
      (_descriptor, _request, options) =>
        new Promise((_resolve, reject) => {
          ownedSignal = options.signal;
          ownedSignal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("worker aborted"), { name: "AbortError" })),
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const pending = repository.refreshStatusSnapshot({ debounce: true, signal: controller.signal });
    const rejected = assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    clock.tick(150);
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 1);
    controller.abort();
    await rejected;

    assert.equal(ownedSignal.aborted, true);
  });

  it("keeps an absorbed deferred caller when the immediate requester aborts", async () => {
    let finish, ownedSignal, request;
    getSnapshot.mock.mockImplementation(
      (_descriptor, snapshotRequest, options) =>
        new Promise((resolve) => {
          finish = resolve;
          ownedSignal = options.signal;
          request = snapshotRequest;
        }),
    );
    const deferred = repository.refreshStatusSnapshot({ debounce: true });
    const controller = new AbortController();
    const immediate = repository.refreshStatusSnapshot({ signal: controller.signal });
    const rejected = assert.rejects(
      immediate,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    await nextTurn();
    controller.abort();
    await rejected;
    assert.equal(ownedSignal.aborted, false);
    finish(snapshotResponse(request));

    assert.equal((await deferred).initialized, true);
    clock.tick(300);
    await nextTurn();
    assert.equal(getSnapshot.mock.callCount(), 1);
  });

  it("rejects deferred callers when destroyed before the debounce expires", async () => {
    const status = repository.refreshStatusSnapshot({ debounce: true });
    const refs = repository.refreshRefsSnapshot({ debounce: true });
    const rejectedStatus = assert.rejects(
      status,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    const rejectedRefs = assert.rejects(
      refs,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    repository.destroy();
    await Promise.all([rejectedStatus, rejectedRefs]);
    clock.tick(300);
    await nextTurn();

    assert.equal(getSnapshot.mock.callCount(), 0);
  });

  it("queues a fresh trailing read for events arriving while a snapshot is in flight", async () => {
    const reads = [];
    getSnapshot.mock.mockImplementation(
      (_descriptor, request) =>
        new Promise((resolve) => {
          reads.push({ request, resolve });
        }),
    );
    const first = repository.refreshStatusSnapshot();
    await nextTurn();
    assert.equal(reads.length, 1);
    const deferredA = repository.refreshStatusSnapshot({ debounce: true });
    const deferredB = repository.refreshStatusSnapshot({ debounce: true });
    clock.tick(150);
    await nextTurn();
    assert.equal(reads.length, 1);

    reads[0].resolve(snapshotResponse(reads[0].request, "older"));
    assert.equal((await first).files[0].path, "older.txt");
    await nextTurn();
    assert.equal(reads.length, 2);
    reads[1].resolve(snapshotResponse(reads[1].request, "newer"));
    const [snapshotA, snapshotB] = await Promise.all([deferredA, deferredB]);

    assert.equal(snapshotA.files[0].path, "newer.txt");
    assert.equal(snapshotB, snapshotA);
    assert.equal(repository.getStatusSnapshot(), snapshotA);
    assert.equal(getSnapshot.mock.callCount(), 2);
  });
});
