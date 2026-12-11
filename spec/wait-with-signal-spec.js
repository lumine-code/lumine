const { waitWithSignal } = require("lumine");

describe("waitWithSignal", () => {
  it("reuses the original promise when no signal was supplied", () => {
    const operation = Promise.resolve(1);
    expect(waitWithSignal(operation)).toBe(operation);
  });

  it("cancels only the caller that left a shared operation", async () => {
    const operation = Promise.withResolvers();
    const first = new AbortController();
    const second = new AbortController();
    const stopped = waitWithSignal(operation.promise, first.signal);
    const live = waitWithSignal(operation.promise, second.signal);
    const reason = new Error("superseded");
    first.abort(reason);
    await expectAsync(stopped).toBeRejectedWith(reason);
    operation.resolve(42);
    expect(await live).toBe(42);
  });

  it("releases the listener on success or failure before a later cancellation", async () => {
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener").and.callThrough();
    const cancel = jasmine.createSpy("cancel");
    expect(await waitWithSignal(42, controller.signal, cancel)).toBe(42);
    const error = new Error("provider failed");
    await expectAsync(
      waitWithSignal(Promise.reject(error), controller.signal, cancel),
    ).toBeRejectedWith(error);
    expect(remove).toHaveBeenCalledTimes(2);
    controller.abort();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("observes a rejected result returned after synchronous cancellation", async () => {
    const controller = new AbortController();
    const error = new Error("late rejection");
    const cancel = jasmine.createSpy("cancel").and.returnValue(null);
    controller.abort("retired");
    const rejected = Promise.reject(error);
    const observe = spyOn(rejected, "then").and.callThrough();
    const pending = waitWithSignal(rejected, controller.signal, cancel);
    expect(cancel).toHaveBeenCalledOnceWith("retired");
    expect(observe.calls.first().args[1]).toEqual(jasmine.any(Function));
    expect(await pending).toBeNull();
  });

  it("runs cancellation synchronously and adopts its result even when the provider settles", async () => {
    const controller = new AbortController();
    const cleanup = Promise.withResolvers();
    const cancel = jasmine.createSpy("cancel").and.returnValue(cleanup.promise);
    const pending = waitWithSignal(Promise.resolve("obsolete"), controller.signal, cancel);
    controller.abort("superseded");
    expect(cancel).toHaveBeenCalledOnceWith("superseded");
    cleanup.resolve("released");
    expect(await pending).toBe("released");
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
    await expectAsync(pending).toBeRejectedWith(error);
  });
});
