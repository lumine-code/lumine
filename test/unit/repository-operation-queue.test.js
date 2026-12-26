const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const RepositoryOperationQueue = require("../../src/git/operations/repository-queue");
const { flushMicrotasks } = require("../../spec/helpers/async-spec-helpers");

describe("RepositoryOperationQueue", () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((callback) => (resolve = callback));
    return { promise, resolve };
  };

  function buildQueue() {
    const retention = { held: 0 };
    const events = [];
    const observer = { callback: null };
    let nextId = 1;
    const release = mock.fn(() => retention.held--);
    const acquire = mock.fn(() => {
      retention.held++;
      return release;
    });
    const execute = mock.fn(async (name) => name);
    const emit = mock.fn((event, snapshot) => {
      events.push({ event, snapshot });
      observer.callback?.(event, snapshot);
    });
    const report = mock.fn();
    const queue = new RepositoryOperationQueue({
      report,
      repository: { getWorkingDirectory: () => "repository" },
      nextId: () => nextId++,
      acquire,
      execute,
      emit,
      snapshot: (operation) => ({ ...operation }),
    });
    return { queue, acquire, execute, emit, release, retention, events, observer, report };
  }

  for (const stage of ["queue", "start"]) {
    it(`finishes and releases a throwing ${stage} observer without executing the write, then recovers`, async () => {
      const fixture = buildQueue();
      const failure = Object.freeze(new Error(`${stage} observer failed`));
      const completions = [];
      fixture.observer.callback = (event, operation) => {
        if (event === "did-finish-operation") {
          completions.push({
            operation,
            pending: fixture.queue.getPendingOperations(),
            retained: fixture.retention.held,
          });
        }
        if (event === `did-${stage}-operation` && operation.name === "fault") throw failure;
      };

      assert.equal(await fixture.queue.enqueue("fault").catch((error) => error), failure);

      assert.equal(fixture.execute.mock.callCount(), 0);
      assert.equal(fixture.release.mock.callCount(), 1);
      assert.equal(fixture.retention.held, 0);
      assert.deepEqual(fixture.queue.getPendingOperations(), []);
      assert.equal(completions.length, 1);
      assert.equal(completions[0].operation.status, "failed");
      assert.equal(completions[0].operation.error, failure);
      assert.deepEqual(completions[0].pending, []);
      assert.equal(completions[0].retained, 1);
      assert.equal(await fixture.queue.enqueue("recovery", ["argument"]), "recovery");
      assert.deepEqual(fixture.execute.mock.calls.at(-1).arguments.slice(0, 2), [
        "recovery",
        ["argument"],
      ]);
      assert.equal(fixture.release.mock.callCount(), 2);
    });
  }

  it("reserves FIFO order before a queue observer synchronously enqueues another write", async () => {
    const fixture = buildQueue();
    const firstWrite = deferred();
    let reentrant;
    fixture.execute.mock.mockImplementation(async (name) => {
      if (name === "first") await firstWrite.promise;
      return name;
    });
    fixture.observer.callback = (event, operation) => {
      if (event === "did-queue-operation" && operation.name === "first") {
        reentrant = fixture.queue.enqueue("second");
      }
    };
    const first = fixture.queue.enqueue("first");
    await flushMicrotasks();

    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first"],
    );
    assert.deepEqual(
      fixture.queue.getPendingOperations().map(({ status }) => status),
      ["running", "queued"],
    );
    firstWrite.resolve();
    assert.equal(await first, "first");
    assert.equal(await reentrant, "second");
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first", "second"],
    );
  });

  it("rejects a queued observer promptly while keeping successors behind an older running write", async () => {
    const fixture = buildQueue();
    const firstWrite = deferred();
    const failure = new Error("Queued observer failed");
    fixture.execute.mock.mockImplementation(async (name) => {
      if (name === "first") await firstWrite.promise;
      return name;
    });
    fixture.observer.callback = (event, operation) => {
      if (event === "did-queue-operation" && operation.name === "failed-slot") throw failure;
    };
    const first = fixture.queue.enqueue("first");
    await flushMicrotasks();
    let rejected = false;
    const failed = fixture.queue.enqueue("failed-slot").catch((error) => {
      rejected = true;
      return error;
    });
    const successor = fixture.queue.enqueue("successor");
    await flushMicrotasks();

    assert.equal(rejected, true);
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first"],
    );
    assert.deepEqual(
      fixture.queue.getPendingOperations().map(({ name }) => name),
      ["first", "successor"],
    );
    firstWrite.resolve();
    assert.equal(await failed, failure);
    assert.equal(await first, "first");
    assert.equal(await successor, "successor");
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first", "successor"],
    );
    assert.equal(fixture.release.mock.callCount(), 3);
    assert.equal(fixture.retention.held, 0);
  });

  it("reports a finish observer failure while preserving the completed write", async () => {
    const fixture = buildQueue();
    const failure = Object.freeze(new Error("Finish observer failed"));
    let retainedAtFinish;
    let pendingAtFinish;
    fixture.observer.callback = (event, operation) => {
      if (event !== "did-finish-operation" || operation.name !== "fault") return;
      retainedAtFinish = fixture.retention.held;
      pendingAtFinish = fixture.queue.getPendingOperations();
      throw failure;
    };

    assert.equal(await fixture.queue.enqueue("fault"), "fault");
    assert.equal(fixture.report.mock.callCount(), 1);
    assert.equal(fixture.report.mock.calls.at(-1).arguments[0], failure);
    assert.equal(fixture.report.mock.calls.at(-1).arguments[1].phase, "completion");

    assert.equal(retainedAtFinish, 1);
    assert.deepEqual(pendingAtFinish, []);
    assert.equal(fixture.release.mock.callCount(), 1);
    assert.equal(fixture.retention.held, 0);
    const finished = fixture.events.filter(({ event }) => event === "did-finish-operation");
    assert.equal(finished.length, 1);
    assert.equal(finished[0].snapshot.status, "succeeded");
    assert.equal(finished[0].snapshot.error, null);
    assert.equal(await fixture.queue.enqueue("recovery"), "recovery");
  });

  it("keeps write, finish, and release failures in order with the original write as cause", async () => {
    const fixture = buildQueue();
    const writeFailure = Object.freeze(new Error("Provider write failed"));
    const finishFailure = new Error("Finish observer failed");
    const releaseFailure = new Error("Retention release failed");
    fixture.execute.mock.mockImplementation(async () => {
      throw writeFailure;
    });
    fixture.observer.callback = (event) => {
      if (event === "did-finish-operation") throw finishFailure;
    };
    fixture.release.mock.mockImplementation(() => {
      fixture.retention.held--;
      throw releaseFailure;
    });

    const failure = await fixture.queue.enqueue("fault").catch((error) => error);

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [writeFailure, finishFailure, releaseFailure]);
    assert.equal(failure.errors[0], writeFailure);
    assert.equal(failure.cause, writeFailure);
    assert.equal(fixture.release.mock.callCount(), 1);
    assert.equal(fixture.retention.held, 0);
    assert.deepEqual(fixture.queue.getPendingOperations(), []);
  });

  it("reports a release failure after a successful write without changing its result", async () => {
    const fixture = buildQueue();
    const failure = new Error("Retention release failed");
    fixture.release.mock.mockImplementationOnce(() => {
      fixture.retention.held--;
      throw failure;
    });

    assert.equal(await fixture.queue.enqueue("first"), "first");
    assert.equal(fixture.report.mock.callCount(), 1);
    assert.equal(fixture.report.mock.calls.at(-1).arguments[0], failure);
    assert.equal(fixture.report.mock.calls.at(-1).arguments[1].phase, "completion");
    assert.equal(await fixture.queue.enqueue("second"), "second");
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first", "second"],
    );
    assert.equal(fixture.release.mock.callCount(), 2);
    assert.equal(fixture.retention.held, 0);
    assert.deepEqual(fixture.queue.getPendingOperations(), []);
  });

  it("is not idle while a finishing predecessor's release is pending even if a later queued slot fails", async () => {
    const fixture = buildQueue();
    const releaseStarted = deferred();
    const release = deferred();
    fixture.release.mock.mockImplementationOnce(() => {
      fixture.retention.held--;
      releaseStarted.resolve();
      return release.promise;
    });
    const failure = new Error("Queued observer failed");
    fixture.observer.callback = (event, operation) => {
      if (event === "did-queue-operation" && operation.name === "failed-slot") throw failure;
    };
    const first = fixture.queue.enqueue("first");
    await releaseStarted.promise;
    const failed = fixture.queue.enqueue("failed-slot").catch((error) => error);
    assert.equal(await failed, failure);

    assert.deepEqual(fixture.queue.getPendingOperations(), []);
    assert.equal(fixture.queue.isIdle(), false);
    const successor = fixture.queue.enqueue("successor");
    await flushMicrotasks();
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["first"],
    );
    release.resolve();
    assert.equal(await first, "first");
    assert.equal(await successor, "successor");
    assert.equal(fixture.queue.isIdle(), true);
  });
});
