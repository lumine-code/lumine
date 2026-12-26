const { describe, it, beforeEach, afterEach } = require("node:test");
const useTestClock = require("../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const ChildProcess = require("child_process");
const timers = require("node:timers");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const BufferedProcess = require("../../src/buffered-process");
const { EventEmitter } = require("events");
const { terminateWindowsProcessTree } = require("lumine");

if (process.platform === "win32") {
  describe("terminateWindowsProcessTree", () => {
    it("reports an asynchronous launch error once even when close follows", (testContext) => {
      const helper = new EventEmitter();
      const spawn = testContext.mock.method(ChildProcess, "spawn", () => helper);
      const complete = testContext.mock.fn();
      const error = new Error("taskkill could not start");

      assert.equal(terminateWindowsProcessTree(321, complete), helper);
      assert.deepEqual(spawn.mock.calls[0].arguments, [
        "taskkill",
        ["/PID", "321", "/T", "/F"],
        { windowsHide: true, stdio: "ignore" },
      ]);
      assert.ok(!(complete.mock.callCount() > 0));
      helper.emit("error", error);
      helper.emit("close", 0, null);
      assert.equal(complete.mock.callCount(), 1);
      assert.equal(complete.mock.calls[0].arguments[0].error, error);
    });

    it("reports synchronous spawn failures and rejects invalid root IDs before spawning", (testContext) => {
      const error = new Error("spawn failed");
      const spawn = testContext.mock.method(ChildProcess, "spawn", () => {
        throw error;
      });
      const complete = testContext.mock.fn();

      assert.equal(terminateWindowsProcessTree(321, complete), null);
      assert.equal(complete.mock.calls[0].arguments[0].error, error);
      assert.equal(terminateWindowsProcessTree(-1, complete), null);
      assert.equal(
        complete.mock.calls[1].arguments[0].error.message,
        "Expected a positive process ID.",
      );
      assert.equal(spawn.mock.callCount(), 1);
    });
  });
}

describe("BufferedProcess", function () {
  it("does not spawn a deferred command after cancellation", (testContext) => {
    const spawn = testContext.mock.method(ChildProcess, "spawn", () => {});
    const command = new BufferedProcess({ command: "cancelled", autoStart: false });
    command.kill();
    command.start();
    assert.ok(!(spawn.mock.callCount() > 0));
  });

  describe("when a bad command is specified", function () {
    beforeEach(function (testContext) {
      const original = window.onerror;
      window.onerror = testContext.mock.fn();
      testContext.after(() => {
        window.onerror = original;
      });
    });

    describe("when there is an error handler specified", function () {
      describe("when an error event is emitted by the process", () =>
        it("calls the error handler and does not throw an exception", async function (testContext) {
          const bufferedProcess = new BufferedProcess({
            command: "bad-command-nope1",
            args: ["nothing"],
            options: { shell: false },
          });

          const errorSpy = testContext.mock.fn();

          await new Promise((resolve) => {
            errorSpy.mock.mockImplementation((error) => {
              error.handle();
              resolve();
            });
            bufferedProcess.onWillThrowError(errorSpy);
          });

          assert.ok(!(window.onerror.mock.callCount() > 0));
          assert.ok(errorSpy.mock.callCount() > 0);
          assert.ok(
            errorSpy.mock.calls
              .at(-1)
              .arguments[0].error.message.includes("spawn bad-command-nope1 ENOENT"),
          );
        }));

      describe("when an error is thrown spawning the process", () =>
        it("calls the error handler and does not throw an exception", async function (testContext) {
          // BufferedProcess defers reporting the failure to the next tick.
          // Restore spawn at the call so a lazy module loaded while we wait
          // cannot keep a reference to the throwing implementation.
          testContext.mock.method(
            ChildProcess,
            "spawn",
            function () {
              const error = new Error("Something is really wrong");
              error.code = "EAGAIN";
              throw error;
            },
            { times: 1 },
          );

          const bufferedProcess = new BufferedProcess({
            command: "ls",
            args: [],
            options: {},
          });

          const errorSpy = testContext.mock.fn();

          await new Promise((resolve) => {
            errorSpy.mock.mockImplementation((error) => {
              error.handle();
              resolve();
            });
            bufferedProcess.onWillThrowError(errorSpy);
          });

          assert.ok(!(window.onerror.mock.callCount() > 0));
          assert.ok(errorSpy.mock.callCount() > 0);
          assert.ok(
            errorSpy.mock.calls
              .at(-1)
              .arguments[0].error.message.includes("Something is really wrong"),
          );
        }));
    });

    describe("when there is not an error handler specified", () =>
      it("throws the normalized exception from an unhandled child error", function (testContext) {
        // Electron platforms route uncaught Node errors to different global
        // channels. Exercise the child error listener directly; the handled
        // case above separately covers an actual failed operating-system spawn.
        const child = new EventEmitter();
        testContext.mock.method(ChildProcess, "spawn", () => child);
        new BufferedProcess({ command: "bad-command-nope2", options: { shell: false } });
        const error = Object.assign(new Error("missing command"), {
          code: "ENOENT",
          syscall: "spawn bad-command-nope2",
          path: "bad-command-nope2",
        });
        let caught;
        try {
          child.emit("error", error);
        } catch (failure) {
          caught = failure;
        }
        assert.equal(caught?.name, "BufferedProcessError");
        assert.ok(caught.message.includes("Failed to spawn command `bad-command-nope2`"));
      }));
  });

  it("calls the specified stdout callback with whole lines", async function (testContext) {
    const exitCallback = testContext.mock.fn();
    const loremPath = require.resolve("../../spec/fixtures/lorem.txt");
    const content = fs.readFileSync(loremPath).toString();
    let stdout = "";
    let allLinesEndWithNewline = true;

    await new Promise((resolve) => {
      exitCallback.mock.mockImplementation(resolve);

      new BufferedProcess({
        command: process.platform === "win32" ? "type" : "cat",
        args: [loremPath],
        options: {},
        stdout(lines) {
          const endsWithNewline = lines.charAt(lines.length - 1) === "\n";
          if (!endsWithNewline) {
            allLinesEndWithNewline = false;
          }
          stdout += lines;
        },
        exit: exitCallback,
      });
    });

    assert.equal(allLinesEndWithNewline, true);
    assert.equal(stdout, content);
  });

  describe("on Windows", function () {
    let originalPlatform = null;

    beforeEach(function (testContext) {
      // Prevent any commands from actually running and affecting the host
      testContext.mock.method(ChildProcess, "spawn", () => {});
      originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });
    });

    afterEach(() => Object.defineProperty(process, "platform", { value: originalPlatform }));

    describe("when the explorer command is spawned on Windows", () =>
      it("doesn't quote arguments of the form /root,C...", function () {
        new BufferedProcess({
          command: "explorer.exe",
          args: ["/root,C:\\foo"],
        });
        assert.equal(
          ChildProcess.spawn.mock.calls[0].arguments[1][3],
          '"explorer.exe /root,C:\\foo"',
        );
      }));

    it("spawns the command using a cmd.exe wrapper when options.shell is undefined", function () {
      new BufferedProcess({ command: "dir" });
      assert.equal(path.basename(ChildProcess.spawn.mock.calls[0].arguments[0]), "cmd.exe");
      assert.equal(ChildProcess.spawn.mock.calls[0].arguments[1][0], "/s");
      assert.equal(ChildProcess.spawn.mock.calls[0].arguments[1][1], "/d");
      assert.equal(ChildProcess.spawn.mock.calls[0].arguments[1][2], "/c");
      assert.equal(ChildProcess.spawn.mock.calls[0].arguments[1][3], '"dir"');
    });

    // Killing the cmd.exe wrapper leaves its children running, so the kill has
    // to reach the tree itself.
    describe("when the process is killed", function () {
      let bufferedProcess, child;

      beforeEach(function (testContext) {
        bufferedProcess = new BufferedProcess({ command: "dir", autoStart: false });
        child = Object.assign(new EventEmitter(), {
          pid: 1234,
          exitCode: null,
          signalCode: null,
          kill: testContext.mock.fn(() => true),
        });
        bufferedProcess.process = child;
      });

      it("sweeps once and allows the wrapper time to exit before forcing it", async function (testContext) {
        testContext.mock.method(timers, "setTimeout", window.setTimeout.bind(window));
        testContext.mock.method(timers, "clearTimeout", window.clearTimeout.bind(window));
        const sweep = new EventEmitter();
        ChildProcess.spawn.mock.mockImplementation(() => sweep);

        bufferedProcess.kill();
        bufferedProcess.kill();

        assert.equal(ChildProcess.spawn.mock.callCount(), 1);
        const [command, args] = ChildProcess.spawn.mock.calls.at(-1).arguments;
        assert.equal(command, "taskkill");
        assert.ok(args.includes("/T"));
        assert.ok(args.includes("1234"));

        // `taskkill` reads the tree as it runs, so the process itself outlives
        // the sweep — killing it first would reparent its children out of
        // reach.
        assert.ok(!(child.kill.mock.callCount() > 0));
        sweep.emit("close", 0, null);
        await flushMicrotasks();
        assert.ok(!(child.kill.mock.callCount() > 0));
        clock.tick(5000);
        await flushMicrotasks();
        assert.deepEqual(
          child.kill.mock.calls.map((call) => call.arguments),
          [["SIGKILL"]],
        );
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        await flushMicrotasks();
        assert.ok(child.listenerCount("exit") === 0);
      });

      it("avoids signalling an already exited wrapper when the sweep finishes", async function () {
        const sweep = new EventEmitter();
        ChildProcess.spawn.mock.mockImplementation(() => sweep);
        bufferedProcess.kill();
        child.exitCode = 1;
        child.emit("exit", 1, null);
        sweep.emit("close", 0, null);
        await Promise.resolve();
        assert.ok(!(child.kill.mock.callCount() > 0));
        assert.equal(bufferedProcess.process, null);
      });

      it("kills the process anyway when the sweep cannot be spawned", async function () {
        ChildProcess.spawn.mock.mockImplementation(() => {
          throw new Error("ENOENT");
        });

        bufferedProcess.kill();
        await Promise.resolve();
        assert.equal(child.kill.mock.callCount(), 1);
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
      });
    });
  });
});
