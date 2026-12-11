const SearchWorker = require("../src/document-search-worker-client");

describe("Document search worker in the renderer", () => {
  it("releases the Blob URL when the worker constructor throws", () => {
    const failure = new Error("Worker launch refused");
    const create = spyOn(URL, "createObjectURL").and.callThrough();
    const revoke = spyOn(URL, "revokeObjectURL").and.callThrough();
    spyOn(globalThis, "Worker").and.throwError(failure);

    expect(() => new SearchWorker()).toThrow(failure);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledOnceWith(create.calls.mostRecent().returnValue);
  });

  it("rejects a pending request and retires the transport on messageerror", async () => {
    jasmine.useRealClock();
    const search = new SearchWorker();
    const { worker, url } = search;
    const terminate = spyOn(worker, "terminate").and.callThrough();
    const revoke = spyOn(URL, "revokeObjectURL").and.callThrough();
    const message = "Unable to decode the document search worker result";
    try {
      const pending = expectAsync(
        search.request({ text: "a".repeat(10000), source: "(a+)+b", flags: "g", lastIndex: 0 }),
      ).toBeRejectedWithError(message);
      worker.dispatchEvent(new MessageEvent("messageerror"));
      await pending;

      search.dispose();
      worker.dispatchEvent(new MessageEvent("message", { data: { matches: [], done: true } }));
      expect(search.pending).toBeNull();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledOnceWith(url);
      await expectAsync(search.request({ next: true })).toBeRejectedWithError(message);
    } finally {
      search.dispose();
    }
  });
});
