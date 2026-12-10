const ChildProcess = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const { setImmediate } = require("node:timers/promises");
const Task = require("../src/task");
const Grim = require("@lumine-code/grim");

describe("Task", function () {
  it("loads a native ESM handler and awaits its asynchronous dependency through the task callback", async function () {
    const result = await new Promise((resolve) => {
      Task.once(require.resolve("./fixtures/native-esm-task-handler.mjs"), resolve);
    });

    expect(result).toEqual({ name: "task", position: [2, 3] });
  });

  describe("@once(taskPath, args..., callback)", () => {
    it("terminates the process after it completes", async function () {
      let handlerResult = null;
      let task;
      let processErroredCallbak = jasmine.createSpy();
      const taskFailed = jasmine.createSpy("task failed");
      let childProcess;

      await new Promise((resolve) => {
        task = Task.once(require.resolve("./fixtures/task-spec-handler"), (result) => {
          handlerResult = result;
          resolve();
        });

        childProcess = task.childProcess;
        spyOn(childProcess, "kill").and.callThrough();
        task.childProcess.on("error", processErroredCallbak);
        task.on("task:failed", taskFailed);
      });

      expect(handlerResult).toBe("hello");
      expect(childProcess.kill).toHaveBeenCalled();
      expect(processErroredCallbak).not.toHaveBeenCalled();
      expect(taskFailed).not.toHaveBeenCalled();
    });

    it("stops the worker when the initial IPC payload cannot be serialized", async () => {
      const fork = ChildProcess.fork;
      let child, exited;
      spyOn(ChildProcess, "fork").and.callFake((...args) => {
        child = fork(...args);
        exited = once(child, "exit");
        return child;
      });
      const argument = {};
      argument.self = argument;

      expect(() =>
        Task.once(require.resolve("./fixtures/task-spec-handler"), argument),
      ).toThrowError(TypeError, /circular structure/i);
      expect(child?.killed).toBeTrue();
      if (child && !child.killed) child.kill("SIGKILL");
      const [, signal] = await exited;
      expect(signal).toBe("SIGKILL");
    });

    it("preserves the start error when retiring the unreturned child throws", () => {
      const startError = new Error("Unable to send the request");
      const child = new EventEmitter();
      child.send = () => {
        throw startError;
      };
      child.kill = () => {
        throw new Error("Cleanup failed");
      };
      spyOn(ChildProcess, "fork").and.returnValue(child);

      expect(() => Task.once(require.resolve("./fixtures/task-spec-handler"))).toThrow(startError);
    });
  });

  it("calls listeners registered with ::on when events are emitted in the task", async function () {
    const task = new Task(require.resolve("./fixtures/task-spec-handler"));

    const eventSpy = jasmine.createSpy("eventSpy");
    task.on("some-event", eventSpy);

    await new Promise((resolve) => task.start(resolve));

    expect(eventSpy).toHaveBeenCalledWith(1, 2, 3);
  });

  it("unregisters listeners when the Disposable returned by ::on is disposed", async function () {
    const task = new Task(require.resolve("./fixtures/task-spec-handler"));

    const eventSpy = jasmine.createSpy("eventSpy");
    const disposable = task.on("some-event", eventSpy);
    disposable.dispose();

    await new Promise((resolve) => task.start(resolve));

    expect(eventSpy).not.toHaveBeenCalled();
  });

  it("reports deprecations in tasks", async function () {
    jasmine.snapshotDeprecations();
    const handlerPath = require.resolve("./fixtures/task-handler-with-deprecations");
    const task = new Task(handlerPath);
    await new Promise((resolve) => task.start(resolve));

    const deprecations = Grim.getDeprecations();
    expect(deprecations.length).toBe(1);
    expect(deprecations[0].getStacks()[0][1].fileName).toBe(handlerPath);
    jasmine.restoreDeprecationsSnapshot();
  });

  it("adds data listeners to standard out and error to report output", function () {
    const task = new Task(require.resolve("./fixtures/task-spec-handler"));
    const { stdout, stderr } = task.childProcess;

    task.start();
    task.start();
    expect(stdout.listeners("data").length).toBe(1);
    expect(stderr.listeners("data").length).toBe(1);

    task.terminate();
    expect(stdout.listeners("data").length).toBe(0);
    expect(stderr.listeners("data").length).toBe(0);
  });

  it("does not throw an error for forked processes missing stdout/stderr", function () {
    spyOn(require("child_process"), "fork").and.callFake(function () {
      const Events = require("events");
      const fakeProcess = new Events();
      fakeProcess.send = function () {};
      fakeProcess.kill = function () {};
      return fakeProcess;
    });

    const task = new Task(require.resolve("./fixtures/task-spec-handler"));
    expect(() => task.start()).not.toThrow();
    expect(() => task.terminate()).not.toThrow();
  });

  describe("when IPC closes during a send", function () {
    function disconnectAtSend(child) {
      const send = child.send.bind(child);
      spyOn(child, "send").and.callFake((...args) => {
        child.disconnect();
        return send(...args);
      });
    }

    it("keeps native error observers informed while the task still owns the child", async function () {
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const child = task.childProcess;
      const failed = once(child, "error");
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const taskFailed = new Promise((resolve) => task.on("task:failed", resolve));
      const kill = spyOn(child, "kill").and.callThrough();
      disconnectAtSend(child);

      task.send("message");

      const [[error], terminalFailure] = await Promise.all([failed, taskFailed, exited]);
      expect(error.code).toBe("ERR_IPC_CHANNEL_CLOSED");
      expect(terminalFailure).toBe(error);
      expect(task.childProcess).toBeNull();
      expect(kill).toHaveBeenCalledTimes(1);
    });

    it("absorbs a native send error that arrives after explicit termination", async function () {
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const child = task.childProcess;
      const kill = spyOn(child, "kill").and.callThrough();
      const failed = jasmine.createSpy("task failed");
      task.on("task:failed", failed);
      disconnectAtSend(child);

      task.send("message");
      expect(task.terminate()).toBe(true);
      await new Promise((resolve) => process.nextTick(resolve));

      expect(task.childProcess).toBeNull();
      expect(kill).toHaveBeenCalledTimes(1);
      expect(failed).not.toHaveBeenCalled();
    });
  });

  describe("when the task handler is invalid at startup", function () {
    async function expectStartupFailure(handlerPath, message) {
      const task = new Task(handlerPath);
      const diagnostic = jasmine.createSpy("startup diagnostic");
      const completed = jasmine.createSpy("completed task");
      const reported = new Promise((resolve) => {
        task.on("task:error", (...args) => {
          diagnostic(...args);
          resolve();
        });
      });
      try {
        task.start(completed);
        const [[code, signal]] = await Promise.all([once(task.childProcess, "exit"), reported]);
        expect(code).toBe(1);
        expect(signal).toBeNull();
        expect(diagnostic).toHaveBeenCalledTimes(1);
        const [diagnosticMessage, stack] = diagnostic.calls.argsFor(0);
        expect(diagnosticMessage).toMatch(message);
        expect(typeof stack).toBe("string");
        expect(completed).not.toHaveBeenCalled();
      } finally {
        task.terminate();
      }
    }

    it("reports an import failure and exits even though the parent resolved a module", async function () {
      const fork = ChildProcess.fork;
      spyOn(ChildProcess, "fork").and.callFake((entry, [cachePath, handlerPath], options) =>
        fork(entry, [cachePath, handlerPath + ".missing"], options),
      );
      await expectStartupFailure(
        require.resolve("./fixtures/task-spec-handler"),
        /Cannot find module/,
      );
    });

    it("reports a non-function export and exits without completing the task", async function () {
      await expectStartupFailure(require.resolve("../package.json"), /must export a function/);
    });
  });

  describe("when the child process dies without terminate()", function () {
    function fakeChildProcess() {
      const child = new EventEmitter();
      child.connected = true;
      child.send = jasmine.createSpy("send native IPC");
      child.kill = jasmine.createSpy("kill native process");
      spyOn(ChildProcess, "fork").and.returnValue(child);
      return child;
    }

    it("reports native failure once even when stopping the child throws", () => {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const nativeError = Object.assign(new Error("Task IPC failed"), { code: "EPIPE" });
      const cleanupError = new Error("Stopping the child failed");
      child.kill.and.callFake(() => {
        throw cleanupError;
      });
      const failed = jasmine.createSpy("task failed");
      const observed = jasmine.createSpy("raw error");
      task.on("task:failed", failed);
      child.on("error", observed);

      expect(() => child.emit("error", nativeError)).not.toThrow();
      child.emit("exit", 1, null);

      expect(task.childProcess).toBeNull();
      expect(observed).toHaveBeenCalledOnceWith(nativeError);
      expect(failed).toHaveBeenCalledTimes(1);
      const [failure] = failed.calls.argsFor(0);
      expect(failure.cause).toBe(nativeError);
      expect(failure.code).toBe("EPIPE");
      expect(failure.errors).toEqual([nativeError, cleanupError]);
    });

    it("reports an exit after disconnect exactly once and retires before notifying", async function () {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const failed = jasmine.createSpy("task failed").and.callFake(() => {
        expect(task.childProcess).toBeNull();
      });
      const rawExit = jasmine.createSpy("raw exit");
      const completed = jasmine.createSpy("completed");
      task.on("task:failed", failed);
      child.on("exit", rawExit);
      task.start(completed);

      child.emit("message", { event: "task:failed", args: [new Error("worker message")] });
      expect(task.childProcess).toBe(child);
      expect(failed).not.toHaveBeenCalled();
      child.connected = false;
      child.emit("disconnect");
      child.emit("exit", 23, null);
      child.emit("error", new Error("late native failure"));
      child.emit("message", { event: "task:completed" });
      await setImmediate();

      expect(failed).toHaveBeenCalledTimes(1);
      const [failure] = failed.calls.argsFor(0);
      expect(failure instanceof Error).toBeTrue();
      expect(failure.code).toBe("ERR_TASK_EXIT");
      expect(failure.exitCode).toBe(23);
      expect(rawExit).toHaveBeenCalledOnceWith(23, null);
      expect(child.kill).not.toHaveBeenCalled();
      expect(completed).not.toHaveBeenCalled();
    });

    it("stops a disconnected child that remains alive and preserves its raw exit observer", async function () {
      const child = fakeChildProcess();
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const failed = jasmine.createSpy("task failed");
      const rawExit = jasmine.createSpy("raw exit");
      task.on("task:failed", failed);
      const report = new Promise((resolve) => task.on("task:failed", resolve));
      child.on("exit", rawExit);
      child.connected = false;
      child.emit("disconnect");
      await report;

      expect(task.childProcess).toBeNull();
      expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.calls.argsFor(0)[0].code).toBe("ERR_IPC_CHANNEL_CLOSED");
      child.emit("exit", null, "SIGKILL");
      expect(rawExit).toHaveBeenCalledOnceWith(null, "SIGKILL");
      expect(failed).toHaveBeenCalledTimes(1);
    });

    it("cleans up and throws the documented error on send instead of emitting an uncaught error", async function () {
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const failed = jasmine.createSpy("task failed");
      task.on("task:failed", failed);
      const exited = new Promise((resolve) => task.childProcess.on("exit", resolve));
      task.childProcess.kill("SIGKILL");
      await exited;

      expect(() => task.send("hi")).toThrowError("Cannot send message to terminated process");
      expect(task.childProcess).toBe(null);
      expect(failed).toHaveBeenCalledTimes(1);
    });

    it("does not wait for the IPC channel to notice, which outlives the process on Linux", function () {
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const failed = jasmine.createSpy("task failed");
      task.on("task:failed", failed);
      // The stdio streams of a killed child close after its `exit` event, so
      // `connected` still reads true in that window.
      task.childProcess.signalCode = "SIGKILL";
      expect(task.childProcess.connected).toBe(true);

      expect(() => task.send("hi")).toThrowError("Cannot send message to terminated process");
      expect(task.childProcess).toBe(null);
      expect(failed).not.toHaveBeenCalled();
    });
  });

  describe("::cancel()", function () {
    it("dispatches 'task:cancelled' when invoked on an active task", function () {
      const task = new Task(require.resolve("./fixtures/task-spec-handler"));
      const cancelledEventSpy = jasmine.createSpy("eventSpy");
      task.on("task:cancelled", cancelledEventSpy);
      const completedEventSpy = jasmine.createSpy("eventSpy");
      task.on("task:completed", completedEventSpy);
      const failed = jasmine.createSpy("task failed");
      task.on("task:failed", failed);

      expect(task.cancel()).toBe(true);
      expect(cancelledEventSpy).toHaveBeenCalled();
      expect(completedEventSpy).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    });

    it("does not dispatch 'task:cancelled' when invoked on an inactive task", async function () {
      let task = null;

      await new Promise((resolve) => {
        task = Task.once(require.resolve("./fixtures/task-spec-handler"), resolve);
      });

      const cancelledEventSpy = jasmine.createSpy("eventSpy");
      task.on("task:cancelled", cancelledEventSpy);
      expect(task.cancel()).toBe(false);
      expect(cancelledEventSpy).not.toHaveBeenCalled();
    });
  });
});
