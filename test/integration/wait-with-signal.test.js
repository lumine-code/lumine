const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../spec/helpers/mock-results");
const { isDeepStrictEqual } = require("node:util");
const { waitWithSignal } = require("lumine");

describe("waitWithSignal", () => {
  it("reuses the original promise when no signal was supplied", () => {
    const operation = Promise.resolve(1);
    assert.equal(waitWithSignal(operation), operation);
  });

  it("cancels only the caller that left a shared operation", async () => {
    const operation = Promise.withResolvers();
    const first = new AbortController();
    const second = new AbortController();
    const stopped = waitWithSignal(operation.promise, first.signal);
    const live = waitWithSignal(operation.promise, second.signal);
    const reason = new Error("superseded");
    first.abort(reason);
    await assert.rejects(
      stopped,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(reason),
    );
    operation.resolve(42);
    assert.equal(await live, 42);
  });

  it("releases the listener on success or failure before a later cancellation", async (t) => {
    const controller = new AbortController();
    const remove = t.mock.method(controller.signal, "removeEventListener");
    const cancel = t.mock.fn();
    assert.equal(await waitWithSignal(42, controller.signal, cancel), 42);
    const error = new Error("provider failed");
    await assert.rejects(
      waitWithSignal(Promise.reject(error), controller.signal, cancel),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.equal(remove.mock.callCount(), 2);
    controller.abort();
    assert.equal(cancel.mock.callCount(), 0);
  });

  it("observes a rejected result returned after synchronous cancellation", async (t) => {
    const controller = new AbortController();
    const error = new Error("late rejection");
    const cancel = t.mock.fn(() => null);
    controller.abort("retired");
    const rejected = Promise.reject(error);
    const observe = t.mock.method(rejected, "then");
    const pending = waitWithSignal(rejected, controller.signal, cancel);
    assert.deepEqual(
      cancel.mock.calls.map((call) => call.arguments),
      [["retired"]],
    );
    assert.equal(typeof observe.mock.calls.at(0).arguments[1], "function");
    assert.equal(await pending, null);
  });

  it("runs cancellation synchronously and adopts its result even when the provider settles", async (t) => {
    const controller = new AbortController();
    const cleanup = Promise.withResolvers();
    const cancel = t.mock.fn(mockResults.returns(cleanup.promise));
    const pending = waitWithSignal(Promise.resolve("obsolete"), controller.signal, cancel);
    controller.abort("superseded");
    assert.deepEqual(
      cancel.mock.calls.map((call) => call.arguments),
      [["superseded"]],
    );
    cleanup.resolve("released");
    assert.equal(await pending, "released");
  });

  it("rejects with a domain-specific error thrown by the cancellation callback", async () => {
    const controller = new AbortController();
    const error = new Error("no longer available");
    const operation = Promise.withResolvers();
    const pending = waitWithSignal(operation.promise, controller.signal, () => {
      throw error;
    });
    controller.abort();
    operation.reject(new Error("late"));
    await assert.rejects(
      pending,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });
});
