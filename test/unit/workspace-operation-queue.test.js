const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const WorkspaceOperationQueue = require("../../src/git/operations/workspace-queue");
const { flushMicrotasks } = require("../../spec/helpers/async-spec-helpers");

describe("WorkspaceOperationQueue", () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((callback) => (resolve = callback));
    return { promise, resolve };
  };

  function buildQueue() {
    let nextId = 1;
    const events = [];
    const observer = { callback: null };
    const execute = mock.fn(async (name) => name);
    const queue = new WorkspaceOperationQueue({
      keyForPath: (directory) => {
        if (typeof directory !== "string" || !directory.length) throw new TypeError("Invalid path");
        return path.resolve(directory);
      },
      nextId: () => nextId++,
      execute,
      emit: (event, operation) => {
        events.push({ event, operation });
        observer.callback?.(event, operation);
      },
      snapshot: (operation) => ({ ...operation }),
    });
    return { queue, execute, events, observer };
  }

  for (const stage of ["queue", "start", "finish"]) {
    it(`cleans up a throwing ${stage} observer and allows another operation on that path`, async (t) => {
      const report = t.mock.method(console, "error", () => {});
      const fixture = buildQueue();
      const failure = Object.freeze(new Error(`${stage} observer failed`));
      fixture.observer.callback = (event, operation) => {
        if (event === `did-${stage}-operation` && operation.name === "initialize") throw failure;
      };

      const result = await fixture.queue
        .enqueue("initialize", "destination")
        .catch((error) => error);

      assert.equal(result, stage === "finish" ? "initialize" : failure);
      if (stage === "finish") {
        assert.equal(report.mock.callCount(), 1);
        assert.equal(report.mock.calls.at(-1).arguments[0], failure);
        assert.equal(report.mock.calls.at(-1).arguments[1].phase, "completion");
      } else assert.equal(report.mock.callCount(), 0);
      assert.deepEqual(fixture.queue.getPendingOperations(), []);
      assert.equal(fixture.execute.mock.callCount(), stage === "finish" ? 1 : 0);
      const finished = fixture.events.filter(({ event }) => event === "did-finish-operation");
      assert.equal(finished.length, 1);
      assert.equal(finished[0].operation.repository, null);
      assert.equal(finished[0].operation.status, stage === "finish" ? "succeeded" : "failed");
      assert.equal(await fixture.queue.enqueue("clone", "destination", ["remote"]), "clone");
      assert.deepEqual(fixture.execute.mock.calls.at(-1).arguments.slice(0, 2), [
        "clone",
        ["remote"],
      ]);
    });
  }

  it("publishes the normalized path queue before its observer re-enters through an alias", async () => {
    const fixture = buildQueue();
    const initial = deferred();
    const destination = path.resolve("destination");
    const alias = `${destination}${path.sep}child${path.sep}..`;
    let clone;
    fixture.execute.mock.mockImplementation(async (name) => {
      if (name === "initialize") await initial.promise;
      return name;
    });
    fixture.observer.callback = (event, operation) => {
      if (event === "did-queue-operation" && operation.name === "initialize") {
        clone = fixture.queue.enqueue("clone", alias);
      }
    };
    const initialize = fixture.queue.enqueue("initialize", destination);
    await flushMicrotasks();

    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["initialize"],
    );
    initial.resolve();
    assert.equal(await initialize, "initialize");
    assert.equal(await clone, "clone");
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["initialize", "clone"],
    );
    assert.equal(fixture.execute.mock.calls.at(-1).arguments[2].workingDirectory, alias);
  });

  it("keeps a failed queued slot's path barrier until its running predecessor completes", async () => {
    const fixture = buildQueue();
    const initial = deferred();
    const failure = new Error("Queued observer failed");
    fixture.execute.mock.mockImplementation(async (name) => {
      if (name === "initialize") await initial.promise;
      return name;
    });
    fixture.observer.callback = (event, operation) => {
      if (event === "did-queue-operation" && operation.name === "failed-slot") throw failure;
    };
    const initialize = fixture.queue.enqueue("initialize", "destination");
    await flushMicrotasks();
    let rejected = false;
    const failed = fixture.queue.enqueue("failed-slot", "destination").catch((error) => {
      rejected = true;
      return error;
    });
    await flushMicrotasks();
    const clone = fixture.queue.enqueue("clone", "destination");
    await flushMicrotasks();

    assert.equal(rejected, true);
    assert.deepEqual(
      fixture.execute.mock.calls.map((call) => call.arguments).map(([name]) => name),
      ["initialize"],
    );
    initial.resolve();
    assert.equal(await failed, failure);
    assert.equal(await initialize, "initialize");
    assert.equal(await clone, "clone");
    assert.deepEqual(fixture.queue.getPendingOperations(), []);
  });

  it("runs different destination queues in parallel", async () => {
    const fixture = buildQueue();
    const writes = deferred();
    fixture.execute.mock.mockImplementation(async (name) => {
      await writes.promise;
      return name;
    });
    const first = fixture.queue.enqueue("initialize", "destination-a");
    const second = fixture.queue.enqueue("clone", "destination-b");
    await flushMicrotasks();

    assert.equal(fixture.execute.mock.callCount(), 2);
    assert.deepEqual(
      fixture.queue.getPendingOperations().map(({ status }) => status),
      ["running", "running"],
    );
    writes.resolve();
    assert.deepEqual(await Promise.all([first, second]), ["initialize", "clone"]);
  });

  it("orders pending snapshots by shared ids across keys while preserving each caller's path", async () => {
    const fixture = buildQueue();
    const writes = deferred();
    fixture.execute.mock.mockImplementation(async () => writes.promise);
    const firstPath = path.resolve("destination-a");
    const alias = `${firstPath}${path.sep}child${path.sep}..`;
    const first = fixture.queue.enqueue("initialize", firstPath);
    const second = fixture.queue.enqueue("clone", "destination-b");
    const third = fixture.queue.enqueue("clone", alias);
    await flushMicrotasks();
    const pending = fixture.queue.getPendingOperations();

    assert.deepEqual(
      pending.map(({ id }) => id),
      [1, 2, 3],
    );
    assert.deepEqual(
      pending.map(({ workingDirectory }) => workingDirectory),
      [firstPath, "destination-b", alias],
    );
    assert.deepEqual(
      pending.map(({ repository }) => repository),
      [null, null, null],
    );
    assert.deepEqual(
      pending.map(({ status }) => status),
      ["running", "running", "queued"],
    );
    assert.equal(Object.isFrozen(pending), true);
    writes.resolve();
    await Promise.all([first, second, third]);
    for (const { operation } of fixture.events) {
      assert.equal(operation.repository, null);
      assert.equal(
        operation.workingDirectory,
        [firstPath, "destination-b", alias][operation.id - 1],
      );
    }
  });

  it("rejects a path normalization failure as a Promise without pending operations", async () => {
    const fixture = buildQueue();
    let operation;
    assert.doesNotThrow(() => {
      operation = fixture.queue.enqueue("initialize", null);
    });
    await assert.rejects(operation);
    assert.equal(fixture.execute.mock.callCount(), 0);
    assert.deepEqual(fixture.events, []);
    assert.deepEqual(fixture.queue.getPendingOperations(), []);
  });

  it("preserves the execution failure when its finish observer also throws", async () => {
    const fixture = buildQueue();
    const original = Object.freeze(new Error("Repository creation failed"));
    const finish = new Error("Completion observer failed");
    fixture.execute.mock.mockImplementation(async () => {
      throw original;
    });
    fixture.observer.callback = (event) => {
      if (event === "did-finish-operation") throw finish;
    };

    const failure = await fixture.queue
      .enqueue("initialize", "destination")
      .catch((error) => error);

    assert.deepEqual(failure.errors, [original, finish]);
    assert.equal(failure.errors[0], original);
    assert.equal(failure.cause, original);
    assert.deepEqual(fixture.queue.getPendingOperations(), []);
  });
});
