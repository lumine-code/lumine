const { describe, beforeEach, afterEach, it } = require("node:test");
const useTestClock = require("../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const DialogSource = require("../../src/dialog-source");

describe("DialogSource", () => {
  let applied, errors, loading, query, source;

  function deferred() {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  function build(sourceDefinition, overrides = {}) {
    source = new DialogSource({
      source: sourceDefinition,
      getQuery: () => query,
      getParsedQuery: (value) => ({ value, length: value.length }),
      apply: (publication) => applied.push(publication),
      setLoading: (value) => loading.push(value),
      setError: (error) => errors.push(error),
      ...overrides,
    });
    return source;
  }

  beforeEach(() => {
    applied = [];
    errors = [];
    loading = [];
    query = "initial";
  });

  afterEach(() => {
    source?.destroy();
    source = null;
  });

  it("validates its hooks and source descriptors", () => {
    assert.throws(
      () => new DialogSource(),
      (error) => error instanceof TypeError && /apply callback/.test(error.message),
    );
    assert.throws(
      () => new DialogSource({ apply: () => {}, getQuery: true }),
      (error) => error instanceof TypeError && /getQuery must be a function/.test(error.message),
    );
    assert.throws(
      () => build([]),
      (error) => error instanceof TypeError && /object or null/.test(error.message),
    );
    assert.throws(
      () => build({ mode: "live", load() {} }),
      (error) => error instanceof TypeError && /source mode/.test(error.message),
    );
    assert.throws(
      () => build({ mode: "snapshot", load: true }),
      (error) => error instanceof TypeError && /source load/.test(error.message),
    );
    assert.throws(
      () => build({ mode: "query", debounceMs: -1, load() {} }),
      (error) => error instanceof RangeError && /non-negative finite number/.test(error.message),
    );
  });

  it("loads an initial snapshot immediately with raw and parsed queries", async (t) => {
    const load = t.mock.fn(
      ((value) => () => {
        return value;
      })(["one", "two"]),
    );
    build({ mode: "snapshot", load });

    const completion = source.open();

    assert.equal(load.mock.callCount(), 1);
    assert.equal(source.isLoading(), true);
    const request = load.mock.calls.at(-1).arguments[0];
    assert.equal(request.query, "initial");
    assert.deepEqual(request.parsedQuery, { value: "initial", length: 7 });
    assert.equal(request.signal instanceof AbortSignal, true);

    await completion;
    assert.deepEqual(applied, [["one", "two"]]);
    assert.deepEqual(loading, [true, false]);
    assert.equal(source.isLoading(), false);
  });

  it("owns a failed progressive publication while its loader is still pending", async () => {
    clock.useRealClock();
    const loadingGate = deferred();
    const failure = new Error("progressive items failed");
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    let publication;
    window.addEventListener("unhandledrejection", onRejection);
    try {
      build(
        {
          mode: "snapshot",
          load({ publish }) {
            publication = publish(["items"]);
            return loadingGate.promise;
          },
        },
        {
          apply: () => {
            throw failure;
          },
        },
      );
      const completion = source.open();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
      // Awaiting callers still receive the same rejection.
      await assert.rejects(
        publication,
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(failure),
      );
      loadingGate.resolve();
      await completion;
      assert.deepEqual(errors, [failure]);
      assert.equal(source.isLoading(), false);
    } finally {
      loadingGate.resolve();
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });

  it("accepts progressive publications followed by a final return value", async () => {
    build({
      mode: "snapshot",
      async load({ publish }) {
        assert.equal(await publish("first"), true);
        assert.equal(await publish("second"), true);
        return "final";
      },
    });

    await source.open();

    assert.deepEqual(applied, ["first", "second", "final"]);
  });

  it("waits for asynchronous publications before settling the load", async () => {
    const appliedPublication = deferred();
    build(
      { mode: "snapshot", load: () => "final" },
      {
        apply: async (publication) => {
          applied.push(publication);
          await appliedPublication.promise;
        },
      },
    );

    let settled = false;
    const completion = source.open().then(() => (settled = true));
    await flushMicrotasks();
    assert.deepEqual(applied, ["final"]);
    assert.equal(settled, false);
    assert.equal(source.isLoading(), true);

    appliedPublication.resolve();
    await completion;
    assert.equal(settled, true);
    assert.equal(source.isLoading(), false);
  });

  it("treats an undefined return as no final publication", async () => {
    build({
      mode: "snapshot",
      load({ publish }) {
        publish(null);
      },
    });

    await source.open();

    assert.deepEqual(applied, [null]);
  });

  it("does not react to query changes in snapshot mode", async (t) => {
    const pending = deferred();
    let request;
    const load = t.mock.fn((value) => {
      request = value;
      return pending.promise;
    });
    build({ mode: "snapshot", load });
    const completion = source.open();

    query = "changed";
    assert.equal(source.queryChanged(), false);
    clock.tick(1000);

    assert.equal(load.mock.callCount(), 1);
    assert.equal(request.signal.aborted, false);
    pending.resolve("snapshot");
    await completion;
    assert.deepEqual(applied, ["snapshot"]);
  });

  it("loads query mode immediately on open and debounces later query changes by 100ms", async () => {
    const seen = [];
    build({
      mode: "query",
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
        return requestedQuery;
      },
    });
    await source.open();
    applied.length = 0;
    loading.length = 0;

    query = "first";
    assert.equal(source.queryChanged(), true);
    assert.equal(source.isLoading(), true);
    clock.tick(99);
    assert.deepEqual(seen, ["initial"]);

    query = "latest";
    source.queryChanged();
    clock.tick(99);
    assert.deepEqual(seen, ["initial"]);
    clock.tick(1);
    await flushMicrotasks();

    assert.deepEqual(seen, ["initial", "latest"]);
    assert.deepEqual(applied, ["latest"]);
    assert.deepEqual(loading, [true, false]);
    assert.equal(source.isLoading(), false);
  });

  it("honors a custom debounce and lets zero start synchronously", async (t) => {
    const load = t.mock.fn(({ query }) => query);
    build({ mode: "query", debounceMs: 25, load });
    await source.open();

    query = "delayed";
    source.queryChanged();
    clock.tick(24);
    assert.equal(load.mock.callCount(), 1);
    clock.tick(1);
    assert.equal(load.mock.callCount(), 2);
    await flushMicrotasks();

    await source.setSource({ mode: "query", debounceMs: 0, load });
    query = "now";
    source.queryChanged();
    assert.equal(load.mock.callCount(), 4);
    await flushMicrotasks();
    assert.equal(applied.at(-1), "now");
  });

  it("aborts an in-flight query as soon as a new query is scheduled", async () => {
    const requests = [];
    build({
      mode: "query",
      load(request) {
        requests.push(request);
        return new Promise(() => {});
      },
    });
    void source.open();

    query = "replacement";
    source.queryChanged();

    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[0].signal.reason, "query-changed");
    assert.equal(source.isLoading(), true);
  });

  it("ignores stale progressive publications and return values", async () => {
    const first = deferred();
    const second = deferred();
    const requests = [];
    build({
      mode: "snapshot",
      load(request) {
        requests.push(request);
        return requests.length === 1 ? first.promise : second.promise;
      },
    });

    const firstCompletion = source.open();
    const secondCompletion = source.reload();
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(await requests[0].publish("stale-progress"), false);

    second.resolve("current");
    await secondCompletion;
    first.resolve("stale-final");
    await firstCompletion;

    assert.deepEqual(applied, ["current"]);
    assert.deepEqual(loading, [true, false]);
  });

  it("reloads immediately in either mode and uses the latest query", async () => {
    const seen = [];
    build({
      mode: "query",
      debounceMs: 500,
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
      },
    });
    await source.open();

    query = "changed";
    await source.reload();

    assert.deepEqual(seen, ["initial", "changed"]);
  });

  it("performs one explicit load while detached and remains closed afterwards", async () => {
    const seen = [];
    build({
      mode: "query",
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
        return requestedQuery;
      },
    });

    assert.equal(source.queryChanged(), false);
    await source.reload();
    assert.deepEqual(seen, ["initial"]);
    assert.deepEqual(applied, ["initial"]);

    query = "ignored while detached";
    assert.equal(source.queryChanged(), false);
    clock.tick(1000);
    assert.deepEqual(seen, ["initial"]);

    query = "explicit reload";
    await source.reload();
    assert.deepEqual(seen, ["initial", "explicit reload"]);
  });

  it("does not turn a detached reload into an automatic query session", async () => {
    const load = deferred();
    const seen = [];
    build({
      mode: "query",
      debounceMs: 0,
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
        return load.promise;
      },
    });

    const reloading = source.reload();
    query = "changed during reload";

    assert.equal(source.queryChanged(), false);
    assert.deepEqual(seen, ["initial"]);
    load.resolve("done");
    await reloading;
    assert.deepEqual(seen, ["initial"]);
  });

  it("coalesces query changes while suspended into one load on resume", async () => {
    const seen = [];
    build({
      mode: "query",
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
        return requestedQuery;
      },
    });
    await source.open();
    applied.length = 0;
    loading.length = 0;

    assert.equal(source.suspend(), true);
    assert.equal(source.suspend(), false);
    query = "first";
    assert.equal(source.queryChanged(), true);
    query = "latest";
    assert.equal(source.queryChanged(), true);
    clock.tick(1000);

    assert.deepEqual(seen, ["initial"]);
    assert.equal(source.isLoading(), false);
    await source.resume();
    assert.deepEqual(seen, ["initial", "latest"]);
    assert.deepEqual(applied, ["latest"]);
    assert.deepEqual(loading, [true, false]);

    await source.resume();
    assert.deepEqual(seen, ["initial", "latest"]);
  });

  it("moves a pending query debounce into the suspended resume load", async () => {
    const seen = [];
    build({
      mode: "query",
      load({ query: requestedQuery }) {
        seen.push(requestedQuery);
        return requestedQuery;
      },
    });
    await source.open();
    loading.length = 0;

    query = "pending";
    source.queryChanged();
    assert.equal(source.isLoading(), true);
    source.suspend();
    assert.equal(source.isLoading(), false);
    clock.tick(1000);
    assert.deepEqual(seen, ["initial"]);

    await source.resume();
    assert.deepEqual(seen, ["initial", "pending"]);
    assert.deepEqual(loading, [true, false, true, false]);
  });

  it("defers a source replacement while suspended until resume", async (t) => {
    const initial = t.mock.fn(() => "old");
    const replacement = t.mock.fn(() => "new");
    build({ mode: "snapshot", load: initial });
    await source.open();

    source.suspend();
    await source.setSource({ mode: "snapshot", load: replacement });
    assert.ok(!(replacement.mock.callCount() > 0));

    await source.resume();
    assert.equal(replacement.mock.callCount(), 1);
    assert.deepEqual(applied, ["old", "new"]);
  });

  it("replaces an open source immediately and leaves a closed replacement idle", async (t) => {
    const old = deferred();
    let oldRequest;
    build({
      mode: "snapshot",
      load(request) {
        oldRequest = request;
        return old.promise;
      },
    });
    const oldCompletion = source.open();
    const replacement = t.mock.fn(() => "new");

    await source.setSource({ mode: "snapshot", load: replacement });
    assert.equal(oldRequest.signal.aborted, true);
    assert.equal(replacement.mock.callCount(), 1);
    assert.deepEqual(applied, ["new"]);

    old.resolve("old");
    await oldCompletion;
    source.cancel();
    await source.setSource({ mode: "snapshot", load: replacement });
    assert.equal(replacement.mock.callCount(), 1);
  });

  it("cancels a pending debounce and aborts with the supplied reason", async (t) => {
    const pending = deferred();
    let request;
    const load = t.mock.fn((value) => {
      request = value;
      return pending.promise;
    });
    build({ mode: "query", load });
    const completion = source.open();
    query = "queued";
    source.queryChanged();

    assert.equal(source.cancel("dialog-hidden"), true);
    assert.equal(source.cancel("again"), false);
    assert.equal(request.signal.aborted, true);
    assert.equal(request.signal.reason, "query-changed");
    assert.equal(source.isLoading(), false);
    clock.tick(100);
    assert.equal(load.mock.callCount(), 1);

    pending.resolve("late");
    await completion;
    assert.deepEqual(applied, []);
    assert.deepEqual(errors, []);
  });

  it("passes the cancellation reason and releases callers when the loader ignores it", async () => {
    let signal;
    build({
      mode: "snapshot",
      load(request) {
        signal = request.signal;
        return new Promise(() => {});
      },
    });
    const completion = source.open();

    source.cancel("user-cancelled");

    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, "user-cancelled");
    assert.deepEqual(loading, [true, false]);
    await assert.deepEqual(await completion, undefined);
  });

  it("silences AbortError and reports a regular current error", async (t) => {
    const abortError = new Error("stopped");
    abortError.name = "AbortError";
    build({
      mode: "snapshot",
      load: t.mock.fn(
        ((value) => () => {
          return Promise.reject(value);
        })(abortError),
      ),
    });
    await source.open();
    assert.deepEqual(errors, []);

    const failure = new Error("network failed");
    await source.setSource({
      mode: "snapshot",
      load: t.mock.fn(
        ((value) => () => {
          return Promise.reject(value);
        })(failure),
      ),
    });
    assert.deepEqual(errors, [failure]);
    assert.equal(source.isLoading(), false);
  });

  it("ignores a stale regular error from a superseded load", async () => {
    const stale = deferred();
    build({ mode: "snapshot", load: () => stale.promise });
    const staleCompletion = source.open();
    await source.setSource({ mode: "snapshot", load: () => "current" });

    stale.reject(new Error("stale failure"));
    await staleCompletion;

    assert.deepEqual(applied, ["current"]);
    assert.deepEqual(errors, []);
  });

  it("destroys idempotently, aborts work, and rejects later operations", async () => {
    const pending = deferred();
    let signal,
      aborts = 0;
    build({
      mode: "snapshot",
      load(request) {
        signal = request.signal;
        signal.addEventListener("abort", () => aborts++);
        return pending.promise;
      },
    });
    const completion = source.open();

    source.destroy();
    source.destroy();

    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, "destroyed");
    assert.equal(aborts, 1);
    assert.equal(source.isLoading(), false);
    assert.throws(
      () => source.open(),
      (error) => error instanceof Error && /destroyed/.test(error.message),
    );
    assert.throws(
      () => source.queryChanged(),
      (error) => error instanceof Error && /destroyed/.test(error.message),
    );
    assert.throws(
      () => source.reload(),
      (error) => error instanceof Error && /destroyed/.test(error.message),
    );
    assert.throws(
      () => source.setSource(null),
      (error) => error instanceof Error && /destroyed/.test(error.message),
    );

    pending.resolve("late");
    await completion;
    assert.deepEqual(applied, []);
  });
});
