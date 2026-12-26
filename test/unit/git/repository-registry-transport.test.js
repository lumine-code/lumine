const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const temporaryDirectory = require("../../helpers/temp-directory");

const { createRegistry } = require("../../helpers/repository-registry");

describe("RepositoryRegistry transport", () => {
  let registry;
  beforeEach(() => {
    ({ registry } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("executes raw Git commands through the preferred transport provider", async (t) => {
    const calls = [];
    registry.addOperationProvider(
      {
        executeGit() {
          throw new Error("fallback provider should not be used");
        },
      },
      { fallback: true },
    );
    registry.addOperationProvider({
      executeGit(args, workingDirectory, options) {
        calls.push({ args, workingDirectory, options });
        return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
      },
    });
    const workingDirectory = temporaryDirectory(t, "raw-git-transport");

    assert.equal(registry.canExecuteGitCommands(), true);
    assert.deepEqual(await registry.executeGit(["status"], workingDirectory, { stdin: "input" }), {
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    });
    assert.deepEqual(calls, [
      {
        args: ["status"],
        workingDirectory,
        options: { stdin: "input" },
      },
    ]);
  });

  for (const asynchronous of [false, true]) {
    it(`returns a rejected Promise with the original raw Git ${asynchronous ? "Promise rejection" : "synchronous exception"}`, async (t) => {
      const original = Object.freeze(new Error("Raw Git execution failed"));
      const execute = t.mock.fn(() => {
        if (asynchronous) return Promise.reject(original);
        throw original;
      });
      registry.addOperationProvider({ executeGit: execute });
      let execution;

      assert.doesNotThrow(() => {
        execution = registry.executeGit(["status"], os.tmpdir());
      });
      assert.equal(typeof execution?.then, "function");
      assert.equal(await Promise.resolve(execution).catch((error) => error), original);
      assert.equal(execute.mock.callCount(), 1);
      assert.deepEqual(registry.getPendingOperations(), []);
    });
  }

  it("queues a synchronous raw Git provider and preserves its context and result", async (t) => {
    const args = ["status", "--short"];
    const workingDirectory = temporaryDirectory(t, "synchronous-raw-git-result");
    const options = { stdin: "input", customOption: true };
    const result = { exitCode: 0, stdout: "ok", stderr: "" };
    let receiver, forwarded;
    const execute = t.mock.fn(function (...values) {
      receiver = this;
      forwarded = values;
      return result;
    });
    const provider = { executeGit: execute };
    registry.addOperationProvider(provider);

    const execution = registry.executeGit(args, workingDirectory, options);

    assert.equal(typeof execution?.then, "function");
    assert.equal(await execution, result);
    assert.equal(execute.mock.callCount(), 1);
    assert.equal(receiver, provider);
    assert.equal(forwarded[0], args);
    assert.equal(forwarded[1], workingDirectory);
    assert.equal(forwarded[2], options);
  });

  it("keeps raw Git unavailable, argument validation, and destroyed-registry failures as Promise rejections", async (t) => {
    const unavailable = await registry.executeGit(["status"], os.tmpdir()).catch((error) => error);
    assert.equal(unavailable.code, "ERR_GIT_EXECUTION_UNAVAILABLE");
    const execute = t.mock.fn(async () => "must not run");
    registry.addOperationProvider({ executeGit: execute });
    let invalid;
    assert.doesNotThrow(() => {
      invalid = registry.executeGit("status", os.tmpdir());
    });
    assert.equal(typeof invalid?.then, "function");
    const invalidFailure = await invalid.catch((error) => error);
    assert.equal(invalidFailure.message, "Git arguments must be an array");
    assert.equal(execute.mock.callCount(), 0);
    registry.destroy();
    const destroyed = await registry.executeGit(["status"], os.tmpdir()).catch((error) => error);
    assert.ok(destroyed.message.includes("destroyed RepositoryRegistry"));
    assert.equal(execute.mock.callCount(), 0);
    assert.deepEqual(registry.getPendingOperations(), []);
  });
});
