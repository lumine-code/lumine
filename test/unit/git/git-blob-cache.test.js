const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const GitBlobCache = require("../../../src/git/host/git-blob-cache");
const { flushMicrotasks } = require("../../../spec/helpers/async-spec-helpers");

describe("GitBlobCache", () => {
  const blob = (text) => ({ type: "blob", content: Buffer.from(text) });

  it("evicts least-recently-used blobs by byte budget", () => {
    const cache = new GitBlobCache({ maxBytes: 6, maxEntries: 10 });
    cache.set("a", blob("aaa"));
    cache.set("b", blob("bb"));
    assert.equal(cache.get("a").content.toString(), "aaa");

    cache.set("c", blob("cc"));
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a").content.toString(), "aaa");
    assert.equal(cache.get("c").content.toString(), "cc");
    assert.equal(cache.bytes, 5);
  });

  it("does not retain one blob larger than the cache budget", () => {
    const cache = new GitBlobCache({ maxBytes: 2 });
    const value = blob("oversized");
    assert.equal(cache.set("large", value), value);
    assert.equal(cache.get("large"), undefined);
    assert.equal(cache.bytes, 0);
  });

  it("coalesces concurrent loads and never caches failures", async (t) => {
    const cache = new GitBlobCache();
    const load = t.mock.fn(async () => blob("shared"));
    const [first, second] = await Promise.all([
      cache.getOrLoad("same", load),
      cache.getOrLoad("same", load),
    ]);
    assert.equal(first, second);
    assert.equal(load.mock.callCount(), 1);

    const failure = new Error("read failed");
    await assert.rejects(
      cache.getOrLoad("failed", () => Promise.reject(failure)),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.deepEqual(await cache.getOrLoad("failed", async () => blob("retry")), blob("retry"));
  });

  it("keeps shared work alive for independent waiters and isolates their aborts", async () => {
    const cache = new GitBlobCache();
    const firstController = new AbortController();
    const secondController = new AbortController();
    let resolveLoad;
    let sharedSignal;
    const load = ({ signal }) => {
      sharedSignal = signal;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    };
    const first = cache.getOrLoad("shared", load, { signal: firstController.signal });
    const second = cache.getOrLoad("shared", load, { signal: secondController.signal });
    await Promise.resolve();

    firstController.abort();
    await assert.rejects(first, /aborted/);
    assert.equal(sharedSignal.aborted, false);
    resolveLoad(blob("value"));
    assert.equal((await second).content.toString(), "value");
    assert.equal(cache.get("shared").content.toString(), "value");
  });

  it("lets a retry inside the last waiter's abort handler replace an uncooperative load", async () => {
    const cache = new GitBlobCache();
    const controller = new AbortController();
    const stale = Promise.withResolvers();
    let retry;
    const pending = cache.getOrLoad(
      "same",
      ({ signal }) => {
        signal.addEventListener("abort", () => {
          retry = cache.getOrLoad("same", async () => blob("fresh"));
        });
        return stale.promise;
      },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort(new Error("caller stopped"));
    assert.notEqual(retry, undefined);
    await assert.rejects(pending, { name: "AbortError", code: "ABORT_ERR" });
    const fresh = await retry;
    stale.resolve(blob("old"));
    await flushMicrotasks();
    assert.equal(cache.get("same"), fresh);
  });

  it("does not repopulate the cache from a load cleared in flight", async () => {
    const cache = new GitBlobCache();
    let resolveLoad;
    let sharedSignal;
    const pending = cache.getOrLoad("stale", ({ signal }) => {
      sharedSignal = signal;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    });
    await Promise.resolve();

    cache.clear();
    assert.equal(sharedSignal.aborted, true);
    resolveLoad(blob("stale"));
    await pending;
    assert.equal(cache.get("stale"), undefined);
  });

  it("does not let an old cleared flight remove a newer load of the same key", async () => {
    const cache = new GitBlobCache();
    let resolveOld;
    const old = cache.getOrLoad(
      "same",
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    await Promise.resolve();
    cache.clear();

    const fresh = await cache.getOrLoad("same", async () => blob("fresh"));
    assert.equal(fresh.content.toString(), "fresh");
    resolveOld(blob("old"));
    await old;
    assert.equal(cache.get("same").content.toString(), "fresh");
  });
});
