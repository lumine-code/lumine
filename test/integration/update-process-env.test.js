const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specClock = require("../../spec/helpers/test-clock")();
const path = require("path");
const childProcess = require("child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { updateProcessEnv, shouldGetEnvFromShell } = require("../../src/update-process-env");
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
  child.kill = mock.fn();
  child.unref = mock.fn();
  return child;
}

describe("updateProcessEnv(launchEnv)", function () {
  let originalProcessEnv, originalProcessPlatform, spawn;

  beforeEach(function (t) {
    spawn = t.mock.method(childProcess, "spawn", () => {
      throw new Error("Unexpected shell spawn");
    });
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
      assert.deepEqual(process.env, {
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
      assert.equal(process.env, initialProcessEnv);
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
      assert.deepEqual(process.env, {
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
      assert.equal(process.env, initialProcessEnv);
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
      assert.deepEqual(process.env, {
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
      assert.equal(process.env, initialProcessEnv);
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
      assert.deepEqual(process.env, {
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
      assert.deepEqual(process.env, {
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
      assert.deepEqual(process.env, {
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
      assert.deepEqual(process.env, { PROMPT: "$P$G", LUMINE_HOME: "C:\\portable\\.lumine" });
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
      assert.deepEqual(process.env, {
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
      assert.deepEqual(process.env, {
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

      assert.deepEqual(process.env, {
        PROMPT: "$P$G",
        CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_current",
      });
    });

    it("allows an existing env variable to be updated", async function () {
      const initialEnv = {
        WILL_BE_UPDATED: "old-value",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
      };
      Object.assign(process.env, initialEnv);

      await updateProcessEnv(process.env);
      assert.deepEqual(process.env, initialEnv);

      const updatedEnv = {
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
        WILL_BE_UPDATED: "new-value",
        NODE_ENV: "the-node-env",
        NODE_PATH: "/the/node/path",
        LUMINE_HOME: "/the/lumine/home",
        PWD: "/the/dir",
      };

      await updateProcessEnv(updatedEnv);
      assert.deepEqual(process.env, updatedEnv);
    });
  });

  describe("when the launch environment does not come from a shell", function () {
    describe("on macOS", function () {
      it("updates process.env to match the environment in the user's login shell", async function () {
        process.env.SHELL = "/my/custom/bash";
        spawn.mock.mockImplementation(spawnLoginShell);
        await updateProcessEnv(process.env, "darwin");
        assert.equal(spawn.mock.callCount(), 1);
        const [command, args] = spawn.mock.calls.at(-1).arguments;
        assert.equal(command, "/my/custom/bash");
        assert.deepEqual(args, [
          "-ilc",
          "command awk 'BEGIN{for(v in ENVIRON) printf(\"%s=%s%c\", v, ENVIRON[v], 0)}'",
        ]);
        assert.deepEqual(process.env, {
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
        spawn.mock.mockImplementation(spawnLoginShell);
        await updateProcessEnv(process.env, "linux");
        assert.equal(spawn.mock.callCount(), 1);
        const [command, args] = spawn.mock.calls.at(-1).arguments;
        assert.equal(command, "/my/custom/bash");
        assert.deepEqual(args, [
          "-ilc",
          "command awk 'BEGIN{for(v in ENVIRON) printf(\"%s=%s%c\", v, ENVIRON[v], 0)}'",
        ]);
        assert.deepEqual(process.env, {
          FOO: "BAR=BAZ=QUUX",
          "MULTILINE\nNAME": "multiline\nvalue",
          TERM: "xterm-something",
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/crazy/path",
        });

        // Doesn't error
        await updateProcessEnv(null, "linux");
      });

      it("stops the detached group and finishes if a descendant holds stdout open", async function (t) {
        const child = spawnHeldLoginShell();
        spawn.mock.mockImplementation(() => child);
        const signal = t.mock.method(process, "kill", () => true);
        process.env = { LUMINE_HOME: "/kept", REPLACED: "old" };
        const exitListeners = process.listenerCount("exit");
        const reading = updateProcessEnv({ SHELL: "/my/custom/bash" }, "linux");
        child.stdout.write("FOO=complete\0INCOMPLETE=truncated");
        child.exitCode = 0;
        child.emit("exit", 0, null);

        specClock.tick(4999);
        assert.equal(signal.mock.callCount(), 0);
        specClock.tick(1);
        assert.deepEqual(
          signal.mock.calls.map((call) => call.arguments),
          [[-child.pid, "SIGKILL"]],
        );
        assert.equal(child.kill.mock.callCount(), 0);
        assert.equal(child.stdout.destroyed, false);

        specClock.tick(250);
        await reading;
        assert.equal(child.stdout.destroyed, true);
        assert.equal(child.unref.mock.callCount(), 1);
        assert.equal(process.listenerCount("exit"), exitListeners);
        assert.deepEqual(process.env, { LUMINE_HOME: "/kept", FOO: "complete" });
      });

      it("falls back to the shell handle and retains existing environment without complete records", async function (t) {
        const child = spawnHeldLoginShell();
        spawn.mock.mockImplementation(() => child);
        t.mock.method(process, "kill", () => {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        });
        child.kill.mock.mockImplementation(() => child.emit("close", null, "SIGKILL"));
        process.env = { KEEP: "old" };
        const reading = updateProcessEnv({ SHELL: "/my/custom/bash" }, "linux");
        child.stdout.write("INCOMPLETE=truncated");

        specClock.tick(5000);
        await reading;
        assert.deepEqual(
          child.kill.mock.calls.map((call) => call.arguments),
          [["SIGKILL"]],
        );
        assert.deepEqual(process.env, { KEEP: "old" });
        specClock.tick(250);
        assert.equal(child.unref.mock.callCount(), 0);
      });
    });

    describe("on windows", function () {
      it("does not update process.env", async function () {
        process.platform = "win32";
        process.env = { FOO: "bar" };

        await updateProcessEnv(process.env);
        assert.equal(spawn.mock.callCount(), 0);
        assert.deepEqual(process.env, { FOO: "bar" });
      });
    });

    describe("shouldGetEnvFromShell()", function () {
      it("indicates when the environment should be fetched from the shell", function () {
        for (const platform of ["darwin", "linux"]) {
          assert.equal(shouldGetEnvFromShell({ SHELL: "/bin/sh" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/sh" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/bin/bash" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/bash" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/bin/zsh" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/zsh" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/bin/fish" }, platform), true);
          assert.equal(shouldGetEnvFromShell({ SHELL: "/usr/local/bin/fish" }, platform), true);
        }
      });

      it("returns false when the environment indicates that Lumine was launched from a shell", function () {
        process.platform = "darwin";
        assert.equal(
          shouldGetEnvFromShell({
            LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
            SHELL: "/bin/sh",
          }),
          false,
        );
        process.platform = "linux";
        assert.equal(
          shouldGetEnvFromShell({
            LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT: "true",
            SHELL: "/bin/sh",
          }),
          false,
        );
      });

      it("returns false when the shell is undefined or empty", function () {
        process.platform = "darwin";
        assert.equal(shouldGetEnvFromShell(undefined), false);
        assert.equal(shouldGetEnvFromShell({}), false);

        process.platform = "linux";
        assert.equal(shouldGetEnvFromShell(undefined), false);
        assert.equal(shouldGetEnvFromShell({}), false);
      });
    });
  });
});
