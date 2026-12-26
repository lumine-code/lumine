const { beforeEach, describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const {
  snapshotDeprecations,
  restoreDeprecationsSnapshot,
} = require("../../spec/helpers/deprecation-snapshots");
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});

const ChildProcess = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const { setImmediate } = require("node:timers/promises");
const Task = require("../../src/task");
const Grim = require("@lumine-code/grim");

describe("Task", function () {
  it("loads a native ESM handler and awaits its asynchronous dependency through the task callback", async function () {
    const result = await new Promise((resolve) => {
      Task.once(require.resolve("../../spec/fixtures/native-esm-task-handler.mjs"), resolve);
    });

    assert.deepEqual(result, { name: "task", position: [2, 3] });
  });

  describe("@once(taskPath, args..., callback)", () => {
    it("terminates the process after it completes", async function (t) {
      let handlerResult = null;
      let task;
      let processErroredCallbak = t.mock.fn();
      const taskFailed = t.mock.fn();
      let childProcess;

      await new Promise((resolve) => {
        task = Task.once(require.resolve("../../spec/fixtures/task-spec-handler"), (result) => {
          handlerResult = result;
          resolve();
        });

        childProcess = task.childProcess;
        t.mock.method(childProcess, "kill");
        task.childProcess.on("error", processErroredCallbak);
        task.on("task:failed", taskFailed);
      });

      assert.equal(handlerResult, "hello");
      assert.notEqual(childProcess.kill.mock.callCount(), 0);
      assert.equal(processErroredCallbak.mock.callCount(), 0);
      assert.equal(taskFailed.mock.callCount(), 0);
    });

    it("stops the worker when the initial IPC payload cannot be serialized", async (t) => {
      const fork = ChildProcess.fork;
      let child, exited;
      t.mock.method(ChildProcess, "fork", (...args) => {
        child = fork(...args);
        exited = once(child, "exit");
        return child;
      });
      const argument = {};
      argument.self = argument;

      assert.throws(
        () => Task.once(require.resolve("../../spec/fixtures/task-spec-handler"), argument),
        (error) => error instanceof TypeError && /circular structure/i.test(error.message),
      );
      assert.equal(child?.killed, true);
      if (child && !child.killed) child.kill("SIGKILL");
      const [, signal] = await exited;
      assert.equal(signal, "SIGKILL");
    });

    it("preserves the start error when retiring the unreturned child throws", (t) => {
      const startError = new Error("Unable to send the request");
      const child = new EventEmitter();
      child.send = () => {
        throw startError;
      };
      child.kill = () => {
        throw new Error("Cleanup failed");
      };
      t.mock.method(ChildProcess, "fork", () => child);

      assert.throws(
        () => Task.once(require.resolve("../../spec/fixtures/task-spec-handler")),
        (thrown) => thrown === startError,
      );
    });
  });

  it("calls listeners registered with ::on when events are emitted in the task", async function (t) {
    const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));

    const eventSpy = t.mock.fn();
    task.on("some-event", eventSpy);

    await new Promise((resolve) => task.start(resolve));

    assert.ok(eventSpy.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [1, 2, 3])));
  });

  it("unregisters listeners when the Disposable returned by ::on is disposed", async function (t) {
    const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));

    const eventSpy = t.mock.fn();
    const disposable = task.on("some-event", eventSpy);
    disposable.dispose();

    await new Promise((resolve) => task.start(resolve));

    assert.equal(eventSpy.mock.callCount(), 0);
  });

  it("reports deprecations in tasks", async function () {
    snapshotDeprecations();
    const handlerPath = require.resolve("../../spec/fixtures/task-handler-with-deprecations");
    const task = new Task(handlerPath);
    await new Promise((resolve) => task.start(resolve));

    const deprecations = Grim.getDeprecations();
    assert.equal(deprecations.length, 1);
    assert.equal(deprecations[0].getStacks()[0][1].fileName, handlerPath);
    restoreDeprecationsSnapshot();
  });

  it("adds data listeners to standard out and error to report output", function () {
    const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
    const { stdout, stderr } = task.childProcess;

    task.start();
    task.start();
    assert.equal(stdout.listeners("data").length, 1);
    assert.equal(stderr.listeners("data").length, 1);

    task.terminate();
    assert.equal(stdout.listeners("data").length, 0);
    assert.equal(stderr.listeners("data").length, 0);
  });

  it("does not throw an error for forked processes missing stdout/stderr", function (t) {
    t.mock.method(require("child_process"), "fork", function () {
      const Events = require("events");
      const fakeProcess = new Events();
      fakeProcess.send = function () {};
      fakeProcess.kill = function () {};
      return fakeProcess;
    });

    const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
    assert.doesNotThrow(() => task.start());
    assert.doesNotThrow(() => task.terminate());
  });

  describe("when IPC closes during a send", function () {
    function disconnectAtSend(child) {
      const send = child.send.bind(child);
      testMocks.method(child, "send", (...args) => {
        child.disconnect();
        return send(...args);
      });
    }

    it("keeps native error observers informed while the task still owns the child", async function (t) {
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const child = task.childProcess;
      const failed = once(child, "error");
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskFailed = new Promise((resolve) => task.on("task:failed", resolve));
      const kill = t.mock.method(child, "kill");
      disconnectAtSend(child);

      task.send("message");

      const [[error], terminalFailure] = await Promise.all([failed, taskFailed, exited]);
      assert.equal(error.code, "ERR_IPC_CHANNEL_CLOSED");
      assert.equal(terminalFailure, error);
      assert.equal(task.childProcess, null);
      assert.equal(kill.mock.callCount(), 1);
    });

    it("absorbs a native send error that arrives after explicit termination", async function (t) {
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const child = task.childProcess;
      const kill = t.mock.method(child, "kill");
      const failed = t.mock.fn();
      task.on("task:failed", failed);
      disconnectAtSend(child);

      task.send("message");
      assert.equal(task.terminate(), true);
      await new Promise((resolve) => process.nextTick(resolve));

      assert.equal(task.childProcess, null);
      assert.equal(kill.mock.callCount(), 1);
      assert.equal(failed.mock.callCount(), 0);
    });
  });

  describe("when the task handler is invalid at startup", function () {
    async function expectStartupFailure(handlerPath, message) {
      const task = new Task(handlerPath);
      const diagnostic = mock.fn();
      const completed = mock.fn();
      const reported = new Promise((resolve) => {
        task.on("task:error", (...args) => {
          diagnostic(...args);
          resolve();
        });
      });
      try {
        task.start(completed);
        const [[code, signal]] = await Promise.all([once(task.childProcess, "exit"), reported]);
        assert.equal(code, 1);
        assert.equal(signal, null);
        assert.equal(diagnostic.mock.callCount(), 1);
        const [diagnosticMessage, stack] = diagnostic.mock.calls[0].arguments;
        assert.match(diagnosticMessage, message);
        assert.equal(typeof stack, "string");
        assert.equal(completed.mock.callCount(), 0);
      } finally {
        task.terminate();
      }
    }

    it("reports an import failure and exits even though the parent resolved a module", async function (t) {
      const fork = ChildProcess.fork;
      t.mock.method(ChildProcess, "fork", (entry, [cachePath, handlerPath], options) =>
        fork(entry, [cachePath, handlerPath + ".missing"], options),
      );
      await expectStartupFailure(
        require.resolve("../../spec/fixtures/task-spec-handler"),
        /Cannot find module/,
      );
    });

    it("reports a non-function export and exits without completing the task", async function () {
      await expectStartupFailure(require.resolve("../../package.json"), /must export a function/);
    });
  });

  describe("when the child process dies without terminate()", function () {
    function fakeChildProcess() {
      const child = new EventEmitter();
      child.connected = true;
      child.send = mock.fn();
      child.kill = mock.fn();
      testMocks.method(ChildProcess, "fork", () => child);
      return child;
    }

    it("reports native failure once even when stopping the child throws", (t) => {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const nativeError = Object.assign(new Error("Task IPC failed"), { code: "EPIPE" });
      const cleanupError = new Error("Stopping the child failed");
      child.kill.mock.mockImplementation(() => {
        throw cleanupError;
      });
      const failed = t.mock.fn();
      const observed = t.mock.fn();
      task.on("task:failed", failed);
      child.on("error", observed);

      assert.doesNotThrow(() => child.emit("error", nativeError));
      child.emit("exit", 1, null);

      assert.equal(task.childProcess, null);
      assert.deepEqual(
        observed.mock.calls.map((call) => call.arguments),
        [[nativeError]],
      );
      assert.equal(failed.mock.callCount(), 1);
      const [failure] = failed.mock.calls[0].arguments;
      assert.equal(failure.cause, nativeError);
      assert.equal(failure.code, "EPIPE");
      assert.deepEqual(failure.errors, [nativeError, cleanupError]);
    });

    it("reports an exit after disconnect exactly once and retires before notifying", async function (t) {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const failed = t.mock.fn(() => {
        assert.equal(task.childProcess, null);
      });
      const rawExit = t.mock.fn();
      const completed = t.mock.fn();
      task.on("task:failed", failed);
      child.on("exit", rawExit);
      task.start(completed);

      child.emit("message", { event: "task:failed", args: [new Error("worker message")] });
      assert.equal(task.childProcess, child);
      assert.equal(failed.mock.callCount(), 0);
      child.connected = false;
      child.emit("disconnect");
      child.emit("exit", 23, null);
      child.emit("error", new Error("late native failure"));
      child.emit("message", { event: "task:completed" });
      await setImmediate();

      assert.equal(failed.mock.callCount(), 1);
      const [failure] = failed.mock.calls[0].arguments;
      assert.equal(failure instanceof Error, true);
      assert.equal(failure.code, "ERR_TASK_EXIT");
      assert.equal(failure.exitCode, 23);
      assert.deepEqual(
        rawExit.mock.calls.map((call) => call.arguments),
        [[23, null]],
      );
      assert.equal(child.kill.mock.callCount(), 0);
      assert.equal(completed.mock.callCount(), 0);
    });

    it("stops a disconnected child that remains alive and preserves its raw exit observer", async function (t) {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const failed = t.mock.fn();
      const rawExit = t.mock.fn();
      task.on("task:failed", failed);
      const report = new Promise((resolve) => task.on("task:failed", resolve));
      child.on("exit", rawExit);
      child.connected = false;
      child.emit("disconnect");
      await report;

      assert.equal(task.childProcess, null);
      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
      assert.equal(failed.mock.callCount(), 1);
      assert.equal(failed.mock.calls[0].arguments[0].code, "ERR_IPC_CHANNEL_CLOSED");
      child.emit("exit", null, "SIGKILL");
      assert.deepEqual(
        rawExit.mock.calls.map((call) => call.arguments),
        [[null, "SIGKILL"]],
      );
      assert.equal(failed.mock.callCount(), 1);
    });

    it("cleans up and throws the documented error on send instead of emitting an uncaught error", async function (t) {
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const failed = t.mock.fn();
      task.on("task:failed", failed);
      const exited = new Promise((resolve) => task.childProcess.on("exit", resolve));
      task.childProcess.kill("SIGKILL");
      await exited;

      assert.throws(() => task.send("hi"), {
        message: "Cannot send message to terminated process",
      });
      assert.equal(task.childProcess, null);
      assert.equal(failed.mock.callCount(), 1);
    });

    it("does not wait for the IPC channel to notice, which outlives the process on Linux", function (t) {
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const failed = t.mock.fn();
      task.on("task:failed", failed);
      // The stdio streams of a killed child close after its `exit` event, so
      // `connected` still reads true in that window.
      task.childProcess.signalCode = "SIGKILL";
      assert.equal(task.childProcess.connected, true);

      assert.throws(() => task.send("hi"), {
        message: "Cannot send message to terminated process",
      });
      assert.equal(task.childProcess, null);
      assert.equal(failed.mock.callCount(), 0);
    });
  });

  describe("::cancel()", function () {
    it("dispatches 'task:cancelled' when invoked on an active task", function (t) {
      const task = new Task(require.resolve("../../spec/fixtures/task-spec-handler"));
      const cancelledEventSpy = t.mock.fn();
      task.on("task:cancelled", cancelledEventSpy);
      const completedEventSpy = t.mock.fn();
      task.on("task:completed", completedEventSpy);
      const failed = t.mock.fn();
      task.on("task:failed", failed);

      assert.equal(task.cancel(), true);
      assert.notEqual(cancelledEventSpy.mock.callCount(), 0);
      assert.equal(completedEventSpy.mock.callCount(), 0);
      assert.equal(failed.mock.callCount(), 0);
    });

    it("does not dispatch 'task:cancelled' when invoked on an inactive task", async function (t) {
      let task = null;

      await new Promise((resolve) => {
        task = Task.once(require.resolve("../../spec/fixtures/task-spec-handler"), resolve);
      });

      const cancelledEventSpy = t.mock.fn();
      task.on("task:cancelled", cancelledEventSpy);
      assert.equal(task.cancel(), false);
      assert.equal(cancelledEventSpy.mock.callCount(), 0);
    });
  });
});
