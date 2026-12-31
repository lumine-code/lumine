const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const SearchWorker = require("../../../src/buffer/search/search-worker-client");

describe("Document search worker in the renderer", () => {
  it("uses a prepared worker for the first scan and keeps it alive when the field closes", async (t) => {
    SearchWorker.clearIdle();
    t.after(() => SearchWorker.clearIdle());
    const create = t.mock.method(URL, "createObjectURL");
    const preparation = SearchWorker.prepare();
    const worker = SearchWorker.acquire();
    preparation.dispose();
    const request = { text: "aa bb", source: "a+", flags: "g", lastIndex: 0 };
    assert.equal((await worker.request(request)).matches[0][0], "aa");
    worker.release();
    assert.equal(create.mock.callCount(), 1);
    SearchWorker.clearIdle();
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const unused = SearchWorker.prepare();
    unused.dispose();
    unused.dispose();
    assert.equal(revoke.mock.callCount(), 1);
  });

  it("reuses a completed renderer scan and revokes its URL on retirement", async (t) => {
    SearchWorker.clearIdle();
    t.after(() => SearchWorker.clearIdle());
    const cold = SearchWorker.acquire();
    const { worker, url } = cold;
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const query = { text: "one", source: "o.e", flags: "g", lastIndex: 0 };
    assert.equal((await cold.request(query)).matches.length, 1);
    cold.release();
    const warm = SearchWorker.acquire();
    assert.ok(warm.worker === worker, "a completed request keeps the renderer worker warm");
    assert.equal((await warm.request({ ...query, text: "two" })).matches.length, 0);
    warm.release();
    SearchWorker.clearIdle();
    assert.ok(globalThis.callArgs(revoke).some(([value]) => value === url));
  });

  it("keeps startup separate and ignores readiness from an aborted renderer", async (t) => {
    SearchWorker.clearIdle();
    t.after(() => SearchWorker.clearIdle());
    t.mock.method(globalThis, "Worker", function () {
      return { postMessage() {}, addEventListener() {}, terminate() {} };
    });
    const controller = new AbortController();
    const first = SearchWorker.acquire(controller.signal);
    const retired = first.worker;
    const pending = first.request({});
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    const current = SearchWorker.acquire();
    const next = current.request({});
    const startup = current.pending.timer;
    retired.onmessage({ data: { ready: true } });
    assert.ok(current.pending.timer === startup, "late readiness cannot start the next budget");
    current.worker.onmessage({ data: { ready: true } });
    assert.ok(current.pending.timer !== startup, "execution gets its own deadline");
    current.worker.onmessage({ data: { done: true, matches: [] } });
    assert.equal((await next).done, true);
    current.dispose();
  });

  it("releases the Blob URL when the worker constructor throws", (t) => {
    const failure = new Error("Worker launch refused");
    const create = t.mock.method(URL, "createObjectURL");
    const revoke = t.mock.method(URL, "revokeObjectURL");
    t.mock.method(globalThis, "Worker", function () {
      throw failure;
    });

    assert.throws(
      () => new SearchWorker(),
      (error) => error === failure,
    );
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(revoke), [[create.mock.calls.at(-1).result]]);
  });

  it("rejects a pending request and retires the transport on messageerror", async (t) => {
    const search = new SearchWorker();
    const { worker, url } = search;
    const terminate = t.mock.method(worker, "terminate");
    const revoke = t.mock.method(URL, "revokeObjectURL");
    const message = "Unable to decode the document search worker result";
    try {
      const pending = assert.rejects(
        search.request({ text: "a".repeat(10000), source: "(a+)+b", flags: "g", lastIndex: 0 }),
        { message },
      );
      worker.dispatchEvent(new MessageEvent("messageerror"));
      await pending;

      search.dispose();
      worker.dispatchEvent(new MessageEvent("message", { data: { matches: [], done: true } }));
      assert.equal(search.pending, null);
      assert.equal(terminate.mock.callCount(), 1);
      assert.deepEqual(globalThis.callArgs(revoke), [[url]]);
      await assert.rejects(search.request({ next: true }), { message });
    } finally {
      search.dispose();
    }
  });
});
