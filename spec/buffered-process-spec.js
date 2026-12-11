const ChildProcess = require("child_process");
const timers = require("node:timers");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const BufferedProcess = require("../src/buffered-process");
const { EventEmitter } = require("events");
const { terminateWindowsProcessTree } = require("lumine");

if (process.platform === "win32") {
  describe("terminateWindowsProcessTree", () => {
    it("reports an asynchronous launch error once even when close follows", () => {
      const helper = new EventEmitter();
      const spawn = spyOn(ChildProcess, "spawn").and.returnValue(helper);
      const complete = jasmine.createSpy("complete");
      const error = new Error("taskkill could not start");

      expect(terminateWindowsProcessTree(321, complete)).toBe(helper);
      expect(spawn.calls.argsFor(0)).toEqual([
        "taskkill",
        ["/PID", "321", "/T", "/F"],
        { windowsHide: true, stdio: "ignore" },
      ]);
      expect(complete).not.toHaveBeenCalled();
      helper.emit("error", error);
      helper.emit("close", 0, null);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete.calls.argsFor(0)[0].error).toBe(error);
    });

    it("reports synchronous spawn failures and rejects invalid root IDs before spawning", () => {
      const error = new Error("spawn failed");
      const spawn = spyOn(ChildProcess, "spawn").and.callFake(() => {
        throw error;
      });
      const complete = jasmine.createSpy("complete");

      expect(terminateWindowsProcessTree(321, complete)).toBeNull();
      expect(complete.calls.argsFor(0)[0].error).toBe(error);
      expect(terminateWindowsProcessTree(-1, complete)).toBeNull();
      expect(complete.calls.argsFor(1)[0].error.message).toBe("Expected a positive process ID.");
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });
}

describe("BufferedProcess", function () {
  it("does not spawn a deferred command after cancellation", () => {
    const spawn = spyOn(ChildProcess, "spawn");
    const command = new BufferedProcess({ command: "cancelled", autoStart: false });
    command.kill();
    command.start();
    expect(spawn).not.toHaveBeenCalled();
  });

  describe("when a bad command is specified", function () {
    beforeEach(function () {
      spyOn(window, "onerror");
    });

    describe("when there is an error handler specified", function () {
      describe("when an error event is emitted by the process", () =>
        it("calls the error handler and does not throw an exception", async function () {
          const bufferedProcess = new BufferedProcess({
            command: "bad-command-nope1",
            args: ["nothing"],
            options: { shell: false },
          });

          const errorSpy = jasmine.createSpy();

          await new Promise((resolve) => {
            errorSpy.and.callFake((error) => {
              error.handle();
              resolve();
            });
            bufferedProcess.onWillThrowError(errorSpy);
          });

          expect(window.onerror).not.toHaveBeenCalled();
          expect(errorSpy).toHaveBeenCalled();
          expect(errorSpy.calls.mostRecent().args[0].error.message).toContain(
            "spawn bad-command-nope1 ENOENT",
          );
        }));

      describe("when an error is thrown spawning the process", () =>
        it("calls the error handler and does not throw an exception", async function () {
          spyOn(ChildProcess, "spawn").and.callFake(function () {
            const error = new Error("Something is really wrong");
            error.code = "EAGAIN";
            throw error;
          });

          const bufferedProcess = new BufferedProcess({
            command: "ls",
            args: [],
            options: {},
          });

          const errorSpy = jasmine.createSpy();

          await new Promise((resolve) => {
            errorSpy.and.callFake((error) => {
              error.handle();
              resolve();
            });
            bufferedProcess.onWillThrowError(errorSpy);
          });

          expect(window.onerror).not.toHaveBeenCalled();
          expect(errorSpy).toHaveBeenCalled();
          expect(errorSpy.calls.mostRecent().args[0].error.message).toContain(
            "Something is really wrong",
          );
        }));
    });

    describe("when there is not an error handler specified", () =>
      it("throws the normalized exception from an unhandled child error", function () {
        // Electron platforms route uncaught Node errors to different global
        // channels. Exercise the child error listener directly; the handled
        // case above separately covers an actual failed operating-system spawn.
        const child = new EventEmitter();
        spyOn(ChildProcess, "spawn").and.returnValue(child);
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
        expect(caught?.name).toBe("BufferedProcessError");
        expect(caught?.message).toContain("Failed to spawn command `bad-command-nope2`");
      }));
  });

  it("calls the specified stdout callback with whole lines", async function () {
    const exitCallback = jasmine.createSpy("exit callback");
    const loremPath = require.resolve("./fixtures/lorem.txt");
    const content = fs.readFileSync(loremPath).toString();
    let stdout = "";
    let allLinesEndWithNewline = true;

    await new Promise((resolve) => {
      exitCallback.and.callFake(resolve);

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

    expect(allLinesEndWithNewline).toBe(true);
    expect(stdout).toBe(content);
  });

  describe("on Windows", function () {
    let originalPlatform = null;

    beforeEach(function () {
      // Prevent any commands from actually running and affecting the host
      spyOn(ChildProcess, "spawn");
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
        expect(ChildProcess.spawn.calls.argsFor(0)[1][3]).toBe('"explorer.exe /root,C:\\foo"');
      }));

    it("spawns the command using a cmd.exe wrapper when options.shell is undefined", function () {
      new BufferedProcess({ command: "dir" });
      expect(path.basename(ChildProcess.spawn.calls.argsFor(0)[0])).toBe("cmd.exe");
      expect(ChildProcess.spawn.calls.argsFor(0)[1][0]).toBe("/s");
      expect(ChildProcess.spawn.calls.argsFor(0)[1][1]).toBe("/d");
      expect(ChildProcess.spawn.calls.argsFor(0)[1][2]).toBe("/c");
      expect(ChildProcess.spawn.calls.argsFor(0)[1][3]).toBe('"dir"');
    });

    // Killing the cmd.exe wrapper leaves its children running, so the kill has
    // to reach the tree itself.
    describe("when the process is killed", function () {
      let bufferedProcess, child;

      beforeEach(function () {
        bufferedProcess = new BufferedProcess({ command: "dir", autoStart: false });
        child = Object.assign(new EventEmitter(), {
          pid: 1234,
          exitCode: null,
          signalCode: null,
          kill: jasmine.createSpy("kill").and.returnValue(true),
        });
        bufferedProcess.process = child;
      });

      it("sweeps once and allows the wrapper time to exit before forcing it", async function () {
        spyOn(timers, "setTimeout").and.callFake(window.setTimeout.bind(window));
        spyOn(timers, "clearTimeout").and.callFake(window.clearTimeout.bind(window));
        const sweep = new EventEmitter();
        ChildProcess.spawn.and.returnValue(sweep);

        bufferedProcess.kill();
        bufferedProcess.kill();

        expect(ChildProcess.spawn).toHaveBeenCalledTimes(1);
        const [command, args] = ChildProcess.spawn.calls.mostRecent().args;
        expect(command).toBe("taskkill");
        expect(args).toContain("/T");
        expect(args).toContain("1234");

        // `taskkill` reads the tree as it runs, so the process itself outlives
        // the sweep — killing it first would reparent its children out of
        // reach.
        expect(child.kill).not.toHaveBeenCalled();
        sweep.emit("close", 0, null);
        await flushMicrotasks();
        expect(child.kill).not.toHaveBeenCalled();
        advanceClock(5000);
        await flushMicrotasks();
        expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        await flushMicrotasks();
        expect(child.listenerCount("exit")).toBe(0);
      });

      it("avoids signalling an already exited wrapper when the sweep finishes", async function () {
        const sweep = new EventEmitter();
        ChildProcess.spawn.and.returnValue(sweep);
        bufferedProcess.kill();
        child.exitCode = 1;
        child.emit("exit", 1, null);
        sweep.emit("close", 0, null);
        await Promise.resolve();
        expect(child.kill).not.toHaveBeenCalled();
        expect(bufferedProcess.process).toBeNull();
      });

      it("kills the process anyway when the sweep cannot be spawned", async function () {
        ChildProcess.spawn.and.throwError("ENOENT");

        bufferedProcess.kill();
        await Promise.resolve();
        expect(child.kill).toHaveBeenCalledTimes(1);
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
      });
    });
  });
});
