const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const completeCleanup = require("../../../src/base/complete-cleanup");
const {
  appendLifecycleError,
  awaitLifecycleCleanup,
  captureLifecycleError,
  combineLifecycleErrors,
  throwLifecycleErrors,
} = require("../../../src/base/lifecycle-errors");

describe("package lifecycle cleanup errors", () => {
  it("preserves failure order across cleanup actions and lifecycle phases", () => {
    const cause = new Error("Failed to start");
    const cleanup = new Error("Subscription failed");
    const external = new AggregateError([new Error("Package")], "Package cleanup");
    const later = new Error("Late cleanup");
    const failures = [];
    captureLifecycleError(failures, () =>
      completeCleanup(
        [
          (report) => report(cleanup),
          () => {
            throw external;
          },
          () => {
            throw later;
          },
        ],
        "Dispose resources",
        [cause],
      ),
    );
    assert.deepEqual(failures, [cause, cleanup, external, later]);
    assert.equal(combineLifecycleErrors(failures, "Shutdown").cause, cause);
  });

  it("keeps a single external aggregate intact during synchronous cleanup", () => {
    const failure = new AggregateError([new Error("One"), new Error("Two")]);
    assert.throws(
      () =>
        completeCleanup(
          [
            () => {
              throw failure;
            },
          ],
          "Cleanup",
        ),
      (error) => error === failure,
    );
  });

  it("retains the exact frozen primary error when cleanup succeeds", async () => {
    const primary = Object.freeze(new Error("Initialization failed"));
    const failures = [];
    appendLifecycleError(failures, primary);
    await awaitLifecycleCleanup(failures, () => Promise.resolve());
    let failure;
    try {
      throwLifecycleErrors(failures, "Lifecycle failed");
    } catch (error) {
      failure = error;
    }
    assert.equal(failure, primary);
  });

  it("flattens its own nested cleanup collections and keeps the primary as cause", async () => {
    const primary = new Error("Activation failed");
    const synchronous = new Error("Resource cleanup failed");
    const asynchronous = new Error("Main cleanup failed");
    const inner = [];
    appendLifecycleError(inner, primary);
    captureLifecycleError(inner, () => {
      throw synchronous;
    });
    const failures = [];
    appendLifecycleError(failures, combineLifecycleErrors(inner, "Inner lifecycle failed"));
    await awaitLifecycleCleanup(failures, () => Promise.reject(asynchronous));
    const failure = combineLifecycleErrors(failures, "Lifecycle failed");
    assert.deepEqual(failure.errors, [primary, synchronous, asynchronous]);
    assert.equal(failure.cause, primary);
  });

  it("preserves a package-owned AggregateError rather than treating it as its own collection", () => {
    const primary = new AggregateError([new Error("Feature failed")], "Package activation failed");
    const cleanup = new Error("Subscription cleanup failed");
    const failures = [];
    appendLifecycleError(failures, primary);
    appendLifecycleError(failures, cleanup);
    const failure = combineLifecycleErrors(failures, "Lifecycle failed");
    assert.deepEqual(failure.errors, [primary, cleanup]);
    assert.equal(failure.errors[0], primary);
    assert.equal(failure.cause, primary);
  });
});
