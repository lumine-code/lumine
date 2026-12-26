const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const SearchWorker = require("../../src/document-search-worker-client");

describe("Document search worker in the renderer", () => {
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
    assert.deepEqual(
      revoke.mock.calls.map((call) => call.arguments),
      [[create.mock.calls.at(-1).result]],
    );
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
      assert.deepEqual(
        revoke.mock.calls.map((call) => call.arguments),
        [[url]],
      );
      await assert.rejects(search.request({ next: true }), { message });
    } finally {
      search.dispose();
    }
  });
});
