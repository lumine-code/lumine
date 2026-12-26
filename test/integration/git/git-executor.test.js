const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { resolveGitPath, which } = require("../../../src/git/host/git-binary");
const { createGitExec } = require("../../../src/git/host/git-executor");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const path = require("path");
const fs = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

describe("git binary resolution", () => {
  it("finds git on PATH", () => {
    const gitPath = resolveGitPath("");
    assert.equal(typeof gitPath, "string");
    assert.ok(gitPath.length > 0);
  });

  it("prefers a configured path that exists", () => {
    const real = which("git");
    if (!real) return; // system without git on PATH; covered by the fallback case
    assert.equal(resolveGitPath(real), real);
  });

  it("ignores a configured path that does not exist and falls back to PATH", () => {
    const resolved = resolveGitPath("/definitely/not/a/real/git/binary");
    assert.notEqual(resolved, "/definitely/not/a/real/git/binary");
  });
});

describe("git executor", () => {
  const exec = createGitExec(resolveGitPath(""));

  it("runs a git command and returns exit code and stdout", async () => {
    const result = await exec(["--version"], process.cwd());
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("git version"));
    assert.equal(result.stderr, "");
  });

  it("feeds stdin to git", async () => {
    const result = await exec(["hash-object", "--stdin"], process.cwd(), { stdin: "hello\n" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim().length, 40);
  });

  it("returns a Buffer stdout when encoding is 'buffer'", async () => {
    const result = await exec(["--version"], process.cwd(), { encoding: "buffer" });
    assert.equal(Buffer.isBuffer(result.stdout), true);
  });

  it("rejects with ERR_CHILD_PROCESS_STDIO_MAXBUFFER when stdout exceeds maxBuffer", async () => {
    let error;
    try {
      await exec(["--version"], process.cwd(), { maxBuffer: 4 });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.equal(error.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  it("also bounds stderr", async () => {
    let error;
    try {
      await exec(["--definitely-invalid"], process.cwd(), { maxBuffer: 4 });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.equal(error.code, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  it("surfaces a non-zero exit code without throwing", async () => {
    const result = await exec(["rev-parse", "--verify", "definitely-not-a-ref"], process.cwd());
    assert.notEqual(result.exitCode, 0);
  });

  it("can remove inherited variables from the child environment", async () => {
    const name = "LUMINE_GIT_EXECUTOR_TEST";
    const original = process.env[name];
    process.env[name] = "inherited";
    try {
      const printEnvironment = `alias.print-environment=!printf '%s' "$${name}"`;
      const inherited = await exec(["-c", printEnvironment, "print-environment"], process.cwd());
      const removed = await exec(["-c", printEnvironment, "print-environment"], process.cwd(), {
        unsetEnv: [name],
      });
      const overridden = await exec(["-c", printEnvironment, "print-environment"], process.cwd(), {
        unsetEnv: [name],
        env: { [name]: "explicit" },
      });

      assert.equal(inherited.stdout, "inherited");
      assert.equal(removed.stdout, "");
      assert.equal(overridden.stdout, "explicit");
    } finally {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  });

  it("distinguishes a missing working directory from a missing Git executable", async () => {
    const missingDirectory = path.join(
      globalThis.createTempDirectory("git-executor-"),
      "moved-repository",
    );
    let error;
    try {
      await exec(["--version"], missingDirectory);
    } catch (caught) {
      error = caught;
    }

    assert.equal(error.code, "ERR_GIT_WORKING_DIRECTORY_NOT_FOUND");
    assert.equal(error.workingDirectory, missingDirectory);
    assert.ok(error.message.includes(missingDirectory));
  });

  it("reports a missing Git executable when the working directory exists", async () => {
    const missingGit = path.join(
      globalThis.createTempDirectory("git-executor-"),
      "missing-git-executable",
    );
    const missingGitExec = createGitExec(missingGit);
    let error;
    try {
      await missingGitExec(["--version"], process.cwd());
    } catch (caught) {
      error = caught;
    }

    assert.equal(error.code, "ERR_GIT_EXECUTABLE_NOT_FOUND");
    assert.equal(error.gitPath, missingGit);
    assert.ok(error.message.includes(missingGit));
  });

  it("rejects an already-aborted request before attempting to spawn", async () => {
    const controller = new AbortController();
    controller.abort();
    const missingGitExec = createGitExec(
      path.join(globalThis.createTempDirectory("git-executor-"), "missing-aborted-git"),
    );
    await assert.rejects(
      missingGitExec(["--version"], process.cwd(), { signal: controller.signal }),
      { name: "AbortError", code: "ABORT_ERR" },
    );
  });

  it("rejects a running command with AbortError when the abort signal fires", async () => {
    const controller = new AbortController();
    const pending = exec(["hash-object", "--stdin"], process.cwd(), {
      stdin: "",
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError", code: "ABORT_ERR" });
    // A cancelled process must release its resources for later commands.
    assert.equal((await exec(["--version"], process.cwd())).exitCode, 0);
  });

  if (process.platform === "win32") {
    function gitProcess() {
      const child = Object.assign(new EventEmitter(), {
        pid: 1234,
        exitCode: null,
        signalCode: null,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: mock.fn(),
        unref: mock.fn(),
      });
      return { child, run: createGitExec("git", () => child) };
    }

    it("waits for one tree sweep when Git closes during overflow and cancellation", async (t) => {
      const { child, run } = gitProcess();
      const sweep = new EventEmitter();
      const spawn = t.mock.method(childProcess, "spawn", () => sweep);
      const controller = new AbortController();
      const completed = t.mock.fn();
      const pending = run(["status"], process.cwd(), {
        signal: controller.signal,
        maxBuffer: 1,
      });
      pending.then(completed, completed);
      child.stdout.emit("data", Buffer.from("overflow"));
      child.stderr.emit("data", Buffer.from("more output"));
      controller.abort();
      assert.equal(spawn.mock.callCount(), 1);
      assert.equal(spawn.mock.calls[0].arguments[0], "taskkill");
      child.exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
      await Promise.resolve();
      assert.equal(completed.mock.callCount(), 0);
      sweep.emit("close", 0, null);
      await assert.rejects(pending, { name: "AbortError", code: "ABORT_ERR" });
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("releases inherited pipes after a failed sweep even if close never arrives", async (t) => {
      const { child, run } = gitProcess();
      const sweep = new EventEmitter();
      t.mock.method(childProcess, "spawn", () => sweep);
      child.kill.mock.mockImplementation(() => {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        return true;
      });
      const controller = new AbortController();
      const pending = run(["commit"], process.cwd(), { signal: controller.signal });
      controller.abort();
      sweep.emit("error", new Error("taskkill unavailable"));
      const error = await pending.catch((failure) => failure);
      assert.equal(error.code, "ABORT_ERR");
      assert.equal(error.terminationUnverified, true);
      assert.ok(error.cause.message.includes("taskkill unavailable"));
      assert.equal(child.stdin.destroyed, true);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
      assert.equal(child.unref.mock.callCount(), 1);
      child.emit("close", 1, null);
    });

    it("does not flag an ordinary exit before the sweep as a failed termination", async (t) => {
      const { child, run } = gitProcess();
      const spawn = t.mock.method(childProcess, "spawn", () => {});
      const controller = new AbortController();
      const pending = run(["commit"], process.cwd(), { signal: controller.signal });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      controller.abort();
      child.emit("close", 0, null);
      const error = await pending.catch((failure) => failure);
      assert.equal(error.code, "ABORT_ERR");
      assert.equal(error.terminationUnverified, undefined);
      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(child.kill.mock.callCount(), 0);
      assert.equal(child.unref.mock.callCount(), 0);
    });

    for (const [status, closed, uncertain] of [
      [128, true, false],
      [128, false, true],
      [1, true, true],
    ]) {
      it(`handles taskkill code ${status} after Git exits with ${closed ? "closed" : "open"} pipes`, async (t) => {
        const { child, run } = gitProcess();
        const sweep = new EventEmitter();
        t.mock.method(childProcess, "spawn", () => sweep);
        const controller = new AbortController();
        const pending = run(["commit"], process.cwd(), { signal: controller.signal });
        controller.abort();
        child.exitCode = 0;
        child.emit("exit", 0, null);
        if (closed) child.emit("close", 0, null);
        sweep.emit("close", status, null);
        const failure = await pending.catch((error) => error);
        assert.equal(failure.code, "ABORT_ERR");
        assert.equal(Boolean(failure.terminationUnverified), uncertain);
        assert.equal(child.kill.mock.callCount(), 0);
        assert.equal(child.unref.mock.callCount() > 0, uncertain);
      });
    }
  } else {
    it("sends the requested signal to a running command when output exceeds maxBuffer", async () => {
      const directory = globalThis.createTempDirectory("git-overflow-");
      const received = path.join(directory, "signal");
      const code = `
        process.on("SIGINT", () => {
          require("node:fs").writeFileSync(process.argv[1], "SIGINT");
          process.exit(0);
        });
        setTimeout(() => process.exit(1), 4000);
        process.stdout.write("overflow");
      `;
      const pending = createGitExec(process.execPath)(["-e", code, received], directory, {
        env: { ELECTRON_RUN_AS_NODE: "1" },
        maxBuffer: 1,
        killSignal: "SIGINT",
      });
      await assert.rejects(pending, { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      assert.equal(fs.readFileSync(received, "utf8"), "SIGINT");
    });

    it("stops a cancelled group even when a descendant does not hold Git's pipes open", async () => {
      const directory = globalThis.createTempDirectory("git-detached-descendant-");
      const ready = path.join(directory, "ready");
      const trigger = path.join(directory, "trigger");
      const leaked = path.join(directory, "leaked");
      const stop = path.join(directory, "stop");
      const descendant = `
        const fs = require("node:fs");
        const [ready, trigger, leaked, stop] = process.argv.slice(1);
        process.on("SIGTERM", () => {});
        fs.writeFileSync(ready, "ready");
        setInterval(() => {
          if (fs.existsSync(stop)) process.exit(0);
          if (fs.existsSync(trigger)) fs.writeFileSync(leaked, "still running");
        }, 10);
        setTimeout(() => process.exit(0), 4000);
      `;
      const leader = `
        const { spawn } = require("node:child_process");
        process.on("SIGTERM", () => process.exit(0));
        spawn(process.execPath, ["-e", ...process.argv.slice(1)], { stdio: "ignore" });
        setInterval(() => {}, 30);
      `;
      const controller = new AbortController();
      const pending = createGitExec(process.execPath)(
        ["-e", leader, descendant, ready, trigger, leaked, stop],
        directory,
        {
          env: { ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
          signal: controller.signal,
        },
      ).catch((error) => error);
      try {
        await conditionPromise(() => fs.existsSync(ready), "the TERM-ignoring descendant");
        controller.abort();
        assert.equal((await pending).code, "ABORT_ERR");
        fs.writeFileSync(trigger, "check");
        await delay(250);
        assert.equal(fs.existsSync(leaked), false);
      } finally {
        fs.writeFileSync(stop, "release");
        controller.abort();
        await pending;
      }
    });
  }
});
