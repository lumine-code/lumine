const { describe, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const GitLineDiffWorker = require("../../../src/git/diff/line-diff-worker-client");

describe("Git line diff worker", () => {
  let client;

  afterEach(() => client?.dispose());

  it("returns unambiguous inserted and deleted rows before preparing a Git process", async () => {
    client = new GitLineDiffWorker();
    const before = "one\r\nthree\r\n";
    const after = "one\ntwo\nthree\n";
    assert.deepEqual(await client.request(Buffer.from(before), after, { ignoreCrAtEol: true }), [
      { oldStart: 2, oldLines: 0, newStart: 2, newLines: 1 },
    ]);
    assert.deepEqual(await client.request(after, before, { ignoreCrAtEol: true }), [
      { oldStart: 2, oldLines: 1, newStart: 1, newLines: 0 },
    ]);
    assert.equal(await client.request("one\nthree\n", "one\none\nthree\n"), false);
  });

  it("converts blobs off the host thread and defers ambiguous ranges to Git", async () => {
    client = new GitLineDiffWorker();
    assert.equal(
      await client.request(Buffer.from("gone\r\nsame\r\n"), "same\nadded\n", {
        ignoreCrAtEol: true,
      }),
      false,
    );
    assert.deepEqual(
      await client.request(Buffer.from("gone\r\nsame\r\n"), "", { ignoreCrAtEol: true }),
      [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 }],
    );
  });

  it("retires the Chromium transport on messageerror and finishes queued work in a new worker", async (t) => {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium Worker in the renderer.
    const NativeWorker = globalThis.Worker;
    const workers = [];
    const revoke = t.mock.method(URL, "revokeObjectURL");
    t.mock.method(globalThis, "Worker", function (url) {
      const worker = new NativeWorker(url);
      const send = worker.postMessage.bind(worker);
      const postMessage = t.mock.method(worker, "postMessage", () => {});
      const terminate = t.mock.method(worker, "terminate");
      workers.push({ worker, send, postMessage, terminate, url });
      return worker;
    });

    client = new GitLineDiffWorker();
    const failed = assert.rejects(
      client.request("old\n", "new\n"),
      (error) =>
        error instanceof Error && error.message === "Unable to decode the Git line diff result",
    );
    const queued = client
      .request("before\n", "after\n")
      .then((value) =>
        assert.deepEqual(value, [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]),
      );
    const first = workers[0];
    assert.equal(first.postMessage.mock.callCount(), 1);
    first.worker.dispatchEvent(new MessageEvent("messageerror"));
    first.worker.dispatchEvent(new MessageEvent("messageerror"));
    assert.equal(first.terminate.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(revoke), [[first.url]]);
    await failed;

    await conditionPromise(
      () => workers[1]?.postMessage.mock.callCount() > 0,
      "replacement diff worker",
    );
    first.worker.dispatchEvent(new MessageEvent("message", { data: [] }));
    workers[1].send(workers[1].postMessage.mock.calls.at(-1).arguments[0]);
    await queued;
    assert.equal(first.terminate.mock.callCount(), 1);
  });

  function createFakeWorker() {
    const worker = new EventEmitter();
    worker.postMessage = mock.fn();
    worker.terminate = mock.fn(() => Promise.resolve(0));
    worker.unref = () => {};
    return worker;
  }

  it("retires cancelled active work and skips cancelled queued work", async () => {
    const workers = [];
    client = new GitLineDiffWorker({
      createWorker: () => {
        const worker = createFakeWorker();
        workers.push(worker);
        return worker;
      },
    });
    const active = new AbortController();
    const queued = new AbortController();
    const running = assert.rejects(client.request("a", "b", { signal: active.signal }), {
      name: "AbortError",
    });
    const waiting = assert.rejects(client.request("b", "c", { signal: queued.signal }), {
      name: "AbortError",
    });
    const survivor = client.request("a", "a");

    assert.equal(workers[0].postMessage.mock.callCount(), 1);
    queued.abort();
    active.abort();
    workers[0].emit("message", [{ obsolete: true }]);
    await Promise.all([running, waiting]);

    assert.equal(workers[0].terminate.mock.callCount(), 1);
    assert.equal(workers[1].postMessage.mock.callCount(), 1);
    assert.partialDeepStrictEqual(workers[1].postMessage.mock.calls[0].arguments[0], {
      oldSource: "a",
      newSource: "a",
    });
    workers[1].emit("message", []);
    assert.deepEqual(await survivor, []);
  });

  it("encodes repeated indented rows consistently across both inputs", async () => {
    client = new GitLineDiffWorker();
    const before = "header\n  item\n\titem\n \t\n  item\nend\n";
    const after = "new\n\titem\n  item\n    \nheader\nlast";
    assert.deepEqual(await client.request(before, after, { encodeLines: true }), {
      before: "0\n  1\n\t2\n \t\n  1\n3\n",
      after: "4\n\t2\n  1\n    \n0\n5",
    });
  });

  it("gives a cold worker its full comparison budget only after startup", async () => {
    const worker = createFakeWorker();
    client = new GitLineDiffWorker({ createWorker: () => worker, watchdogMs: 5 });
    const first = client.request("a", "b").catch((error) => error);
    await new Promise((resolve) => setTimeout(resolve, 25));
    worker.emit("message", "ready");
    worker.emit("message", []);
    assert.deepEqual(await first, []);
    assert.equal(worker.terminate.mock.callCount(), 0);

    const next = client.request("b", "c");
    worker.emit("message", "ready");
    await assert.rejects(next, { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" });
    assert.equal(worker.terminate.mock.callCount(), 1);
  });

  it("bounds startup and ignores late readiness from a retired worker", async () => {
    const workers = [];
    client = new GitLineDiffWorker({
      createWorker: () => {
        const worker = createFakeWorker();
        workers.push(worker);
        return worker;
      },
      startupTimeoutMs: 10,
      watchdogMs: 100,
    });
    const first = assert.rejects(client.request("a", "b"), {
      code: "ERR_GIT_LINE_DIFF_WORKER_STARTUP_TIMEOUT",
    });
    const next = client.request("a", "a").catch((error) => error);
    await first;
    assert.equal(workers[0].terminate.mock.callCount(), 1);
    workers[0].emit("message", "ready");
    workers[0].emit("message", false);
    workers[1].emit("message", "ready");
    workers[1].emit("message", []);
    assert.deepEqual(await next, []);
  });

  it("bounds work that cannot finish by the watchdog deadline", async () => {
    const worker = createFakeWorker();
    client = new GitLineDiffWorker({ createWorker: () => worker, watchdogMs: 5 });
    const request = client.request("a", "b");
    worker.emit("message", "ready");
    await assert.rejects(request, { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" });
    assert.equal(worker.terminate.mock.callCount(), 1);
  });
});
