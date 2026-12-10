const path = require("path");
const childProcess = require("child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { updateProcessEnv, shouldGetEnvFromShell } = require("../src/update-process-env");
const temp = require("@lumine-code/fs-temp").track();

function spawnLoginShell() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.destroy();
  child.stdout.once("end", () => child.emit("close", 0, null));
  queueMicrotask(() => {
    child.stdout.end(
      "FOO=BAR=BAZ=QUUX\0MULTILINE\nNAME=multiline\nvalue\0TERM=xterm-something\0PATH=/usr/bin:/bin:/usr/sbin:/sbin:/crazy/path",
    );
  });
  return child;
}

function spawnHeldLoginShell() {
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = new PassThrough();
  child.kill = jasmine.createSpy("kill login shell");
  child.unref = jasmine.createSpy("unref login shell");
  return child;
}

describe("updateProcessEnv(launchEnv)", function () {
  let originalProcessEnv, originalProcessPlatform, spawn;

  beforeEach(function () {
    spawn = spyOn(childProcess, "spawn").and.throwError("Unexpected shell spawn");
    originalProcessEnv = process.env;
    originalProcessPlatform = process.platform;
    process.env = {};
  });

  afterEach(function () {
    process.env = originalProcessEnv;
    process.platform = originalProcessPlatform;
    try {
      temp.cleanupSync();
    } catch {
      // Do nothing
    }
  });

  describe("when the launch environment appears to come from a shell", function () {
    it("updates process.env to match the launch environment because PWD is set", async function () {
      process.env = {
        WILL_BE_DELETED: "hi",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      const initialProcessEnv = process.env;

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        TERM: "xterm-something",
        KEY1: "value1",
        KEY2: "value2",
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        TERM: "xterm-something",
        KEY1: "value1",
        KEY2: "value2",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      // See #11302. On Windows, `process.env` is a magic object that offers
      // case-insensitive environment variable matching, so we cannot replace it
      // with another object.
      expect(process.env).toBe(initialProcessEnv);
    });

    it("updates process.env to match the launch environment because PROMPT is set", async function () {
      process.env = {
        WILL_BE_DELETED: "hi",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      const initialProcessEnv = process.env;

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PROMPT: "$P$G",
        KEY1: "value1",
        KEY2: "value2",
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PROMPT: "$P$G",
        KEY1: "value1",
        KEY2: "value2",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      // See #11302. On Windows, `process.env` is a magic object that offers
      // case-insensitive environment variable matching, so we cannot replace it
      // with another object.
      expect(process.env).toBe(initialProcessEnv);
    });

    it("updates process.env to match the launch environment because PSModulePath is set", async function () {
      process.env = {
        WILL_BE_DELETED: "hi",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      const initialProcessEnv = process.env;

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PSModulePath:
          "C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules\\",
        KEY1: "value1",
        KEY2: "value2",
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PSModulePath:
          "C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules\\",
        KEY1: "value1",
        KEY2: "value2",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      // See #11302. On Windows, `process.env` is a magic object that offers
      // case-insensitive environment variable matching, so we cannot replace it
      // with another object.
      expect(process.env).toBe(initialProcessEnv);
    });

    it("preserves the selected profile when the incoming LUMINE_HOME exists", async function () {
      let newLumineHomePath = temp.mkdirSync("lumine-home");

      process.env = {
        WILL_BE_DELETED: "hi",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
      });
      expect(process.env).toEqual({
        PWD: "/the/dir",
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        LUMINE_HOME: path.join(newLumineHomePath, "non-existent"),
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        LUMINE_HOME: newLumineHomePath,
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });
    });

    it("preserves the selected profile when a Windows launcher spells it in lowercase", async function () {
      process.env.LUMINE_HOME = "C:\\portable\\.lumine";
      await updateProcessEnv({ PROMPT: "$P$G", lumine_home: "C:\\normal\\.lumine" }, "win32");
      expect(process.env).toEqual({ PROMPT: "$P$G", LUMINE_HOME: "C:\\portable\\.lumine" });
    });

    it("allows LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT to be preserved if set", async function () {
      process.env = {
        WILL_BE_DELETED: "hi",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      await updateProcessEnv({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });

      await updateProcessEnv({
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });
      expect(process.env).toEqual({
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        PWD: "/the/dir",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      });
    });

    it("preserves the renderer's Crashpad pipe instead of copying one from another process", async function () {
      process.env = {
        CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_current",
      };

      await updateProcessEnv({
        PROMPT: "$P$G",
        CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_terminated_launcher",
      });

      expect(process.env).toEqual({
        PROMPT: "$P$G",
        CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_current",
      });
    });

    it("allows an existing env variable to be updated", async function () {
      process.env = {
        WILL_BE_UPDATED: "old-value",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };

      await updateProcessEnv(process.env);
      expect(process.env).toEqual(process.env);

      let updatedEnv = {
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        WILL_BE_UPDATED: "new-value",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
        PWD: "/the/dir",
      };

      await updateProcessEnv(updatedEnv);
      expect(process.env).toEqual(updatedEnv);
    });
  });

  describe("when the launch environment does not come from a shell", function () {
    describe("on macOS", function () {
      it("updates process.env to match the environment in the user's login shell", async function () {
        process.env.SHELL = "/my/custom/bash";
        spawn.and.callFake(spawnLoginShell);
        await updateProcessEnv(process.env, "darwin");
        expect(spawn.calls.count()).toBe(1);
        const [command, args] = spawn.calls.mostRecent().args;
        expect(command).toBe("/my/custom/bash");
        expect(args).toEqual([
          "-ilc",
          "command awk 'BEGIN{for(v in ENVIRON) printf(\"%s=%s%c\", v, ENVIRON[v], 0)}'",
        ]);
        expect(process.env).toEqual({
          FOO: "BAR=BAZ=QUUX",
          "MULTILINE\nNAME": "multiline\nvalue",
          TERM: "xterm-something",
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/crazy/path",
        });

        // Doesn't error
        await updateProcessEnv(null, "darwin");
      });
    });

    describe("on linux", function () {
      it("updates process.env to match the environment in the user's login shell", async function () {
        process.env.SHELL = "/my/custom/bash";
        spawn.and.callFake(spawnLoginShell);
        await updateProcessEnv(process.env, "linux");
        expect(spawn.calls.count()).toBe(1);
        const [command, args] = spawn.calls.mostRecent().args;
        expect(command).toBe("/my/custom/bash");
        expect(args).toEqual([
          "-ilc",
          "command awk 'BEGIN{for(v in ENVIRON) printf(\"%s=%s%c\", v, ENVIRON[v], 0)}'",
        ]);
        expect(process.env).toEqual({
          FOO: "BAR=BAZ=QUUX",
          "MULTILINE\nNAME": "multiline\nvalue",
          TERM: "xterm-something",
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/crazy/path",
        });

        // Doesn't error
        await updateProcessEnv(null, "linux");
      });

      it("stops the detached group and finishes if a descendant holds stdout open", async function () {
        const child = spawnHeldLoginShell();
        spawn.and.returnValue(child);
        const signal = spyOn(process, "kill").and.returnValue(true);
        process.env = { LUMINE_HOME: "/kept", REPLACED: "old" };
        const exitListeners = process.listenerCount("exit");
        const reading = updateProcessEnv({ SHELL: "/my/custom/bash" }, "linux");
        child.stdout.write("FOO=complete\0INCOMPLETE=truncated");
        child.exitCode = 0;
        child.emit("exit", 0, null);

        window.advanceClock(4999);
        expect(signal).not.toHaveBeenCalled();
        window.advanceClock(1);
        expect(signal).toHaveBeenCalledOnceWith(-child.pid, "SIGKILL");
        expect(child.kill).not.toHaveBeenCalled();
        expect(child.stdout.destroyed).toBe(false);

        window.advanceClock(250);
        await reading;
        expect(child.stdout.destroyed).toBe(true);
        expect(child.unref).toHaveBeenCalledTimes(1);
        expect(process.listenerCount("exit")).toBe(exitListeners);
        expect(process.env).toEqual({ LUMINE_HOME: "/kept", FOO: "complete" });
      });

      it("falls back to the shell handle and retains existing environment without complete records", async function () {
        const child = spawnHeldLoginShell();
        spawn.and.returnValue(child);
        spyOn(process, "kill").and.throwError(
          Object.assign(new Error("denied"), { code: "EPERM" }),
        );
        child.kill.and.callFake(() => child.emit("close", null, "SIGKILL"));
        process.env = { KEEP: "old" };
        const reading = updateProcessEnv({ SHELL: "/my/custom/bash" }, "linux");
        child.stdout.write("INCOMPLETE=truncated");

        window.advanceClock(5000);
        await reading;
        expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
        expect(process.env).toEqual({ KEEP: "old" });
        window.advanceClock(250);
        expect(child.unref).not.toHaveBeenCalled();
      });
    });

    describe("on windows", function () {
      it("does not update process.env", async function () {
        process.platform = "win32";
        process.env = { FOO: "bar" };

        await updateProcessEnv(process.env);
        expect(spawn.calls.count()).toBe(0);
        expect(process.env).toEqual({ FOO: "bar" });
      });
    });

    describe("shouldGetEnvFromShell()", function () {
      it("indicates when the environment should be fetched from the shell", function () {
        for (const platform of ["darwin", "linux"]) {
          expect(shouldGetEnvFromShell({ SHELL: "/bin/sh" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/sh" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/bin/bash" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/bash" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/bin/zsh" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/zsh" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/bin/fish" }, platform)).toBe(true);
          expect(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/fish" }, platform)).toBe(true);
        }
      });

      it("returns false when the environment indicates that Lumine was launched from a shell", function () {
        process.platform = "darwin";
        expect(
          shouldGetEnvFromShell({
            LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
            SHELL: "/bin/sh",
          }),
        ).toBe(false);
        process.platform = "linux";
        expect(
          shouldGetEnvFromShell({
            LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
            SHELL: "/bin/sh",
          }),
        ).toBe(false);
      });

      it("returns false when the shell is undefined or empty", function () {
        process.platform = "darwin";
        expect(shouldGetEnvFromShell(undefined)).toBe(false);
        expect(shouldGetEnvFromShell({})).toBe(false);

        process.platform = "linux";
        expect(shouldGetEnvFromShell(undefined)).toBe(false);
        expect(shouldGetEnvFromShell({})).toBe(false);
      });
    });
  });
});
