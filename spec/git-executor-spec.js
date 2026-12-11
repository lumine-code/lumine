const { resolveGitPath, which } = require("../src/git-binary");
const { createGitExec } = require("../src/git-executor");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const path = require("path");
const fs = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const temp = require("@lumine-code/fs-temp").track();

describe("git binary resolution", () => {
  it("finds git on PATH", () => {
    const gitPath = resolveGitPath("");
    expect(typeof gitPath).toBe("string");
    expect(gitPath.length).toBeGreaterThan(0);
  });

  it("prefers a configured path that exists", () => {
    const real = which("git");
    if (!real) return; // system without git on PATH; covered by the fallback case
    expect(resolveGitPath(real)).toBe(real);
  });

  it("ignores a configured path that does not exist and falls back to PATH", () => {
    const resolved = resolveGitPath("/definitely/not/a/real/git/binary");
    expect(resolved).not.toBe("/definitely/not/a/real/git/binary");
  });
});

describe("git executor", () => {
  const exec = createGitExec(resolveGitPath(""));

  it("runs a git command and returns exit code and stdout", async () => {
    const result = await exec(["--version"], process.cwd());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("git version");
    expect(result.stderr).toBe("");
  });

  it("feeds stdin to git", async () => {
    const result = await exec(["hash-object", "--stdin"], process.cwd(), { stdin: "hello\n" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim().length).toBe(40);
  });

  it("returns a Buffer stdout when encoding is 'buffer'", async () => {
    const result = await exec(["--version"], process.cwd(), { encoding: "buffer" });
    expect(Buffer.isBuffer(result.stdout)).toBe(true);
  });

  it("rejects with ERR_CHILD_PROCESS_STDIO_MAXBUFFER when stdout exceeds maxBuffer", async () => {
    let error;
    try {
      await exec(["--version"], process.cwd(), { maxBuffer: 4 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeTruthy();
    expect(error.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  it("also bounds stderr", async () => {
    let error;
    try {
      await exec(["--definitely-invalid"], process.cwd(), { maxBuffer: 4 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeTruthy();
    expect(error.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  it("surfaces a non-zero exit code without throwing", async () => {
    const result = await exec(["rev-parse", "--verify", "definitely-not-a-ref"], process.cwd());
    expect(result.exitCode).not.toBe(0);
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

      expect(inherited.stdout).toBe("inherited");
      expect(removed.stdout).toBe("");
      expect(overridden.stdout).toBe("explicit");
    } finally {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  });

  it("distinguishes a missing working directory from a missing Git executable", async () => {
    const missingDirectory = path.join(temp.dir, "moved-repository");
    let error;
    try {
      await exec(["--version"], missingDirectory);
    } catch (caught) {
      error = caught;
    }

    expect(error.code).toBe("ERR_GIT_WORKING_DIRECTORY_NOT_FOUND");
    expect(error.workingDirectory).toBe(missingDirectory);
    expect(error.message).toContain(missingDirectory);
  });

  it("reports a missing Git executable when the working directory exists", async () => {
    const missingGit = path.join(temp.dir, "missing-git-executable");
    const missingGitExec = createGitExec(missingGit);
    let error;
    try {
      await missingGitExec(["--version"], process.cwd());
    } catch (caught) {
      error = caught;
    }

    expect(error.code).toBe("ERR_GIT_EXECUTABLE_NOT_FOUND");
    expect(error.gitPath).toBe(missingGit);
    expect(error.message).toContain(missingGit);
  });

  it("rejects an already-aborted request before attempting to spawn", async () => {
    const controller = new AbortController();
    controller.abort();
    const missingGitExec = createGitExec(path.join(temp.dir, "missing-aborted-git"));
    await expectAsync(
      missingGitExec(["--version"], process.cwd(), { signal: controller.signal }),
    ).toBeRejectedWith(jasmine.objectContaining({ name: "AbortError", code: "ABORT_ERR" }));
  });

  it("rejects a running command with AbortError when the abort signal fires", async () => {
    const controller = new AbortController();
    const pending = exec(["hash-object", "--stdin"], process.cwd(), {
      stdin: "",
      signal: controller.signal,
    });
    controller.abort();
    await expectAsync(pending).toBeRejectedWith(
      jasmine.objectContaining({ name: "AbortError", code: "ABORT_ERR" }),
    );
    // A cancelled process must release its resources for later commands.
    expect((await exec(["--version"], process.cwd())).exitCode).toBe(0);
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
        kill: jasmine.createSpy("kill"),
        unref: jasmine.createSpy("unref"),
      });
      return { child, run: createGitExec("git", () => child) };
    }

    it("waits for one tree sweep when Git closes during overflow and cancellation", async () => {
      const { child, run } = gitProcess();
      const sweep = new EventEmitter();
      const spawn = spyOn(childProcess, "spawn").and.returnValue(sweep);
      const controller = new AbortController();
      const completed = jasmine.createSpy("completed");
      const pending = run(["status"], process.cwd(), {
        signal: controller.signal,
        maxBuffer: 1,
      });
      pending.then(completed, completed);
      child.stdout.emit("data", Buffer.from("overflow"));
      child.stderr.emit("data", Buffer.from("more output"));
      controller.abort();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.calls.argsFor(0)[0]).toBe("taskkill");
      child.exitCode = 1;
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
      await Promise.resolve();
      expect(completed).not.toHaveBeenCalled();
      sweep.emit("close", 0, null);
      await expectAsync(pending).toBeRejectedWith(
        jasmine.objectContaining({ name: "AbortError", code: "ABORT_ERR" }),
      );
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("releases inherited pipes after a failed sweep even if close never arrives", async () => {
      const { child, run } = gitProcess();
      const sweep = new EventEmitter();
      spyOn(childProcess, "spawn").and.returnValue(sweep);
      child.kill.and.callFake(() => {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        return true;
      });
      const controller = new AbortController();
      const pending = run(["commit"], process.cwd(), { signal: controller.signal });
      controller.abort();
      sweep.emit("error", new Error("taskkill unavailable"));
      const error = await pending.catch((failure) => failure);
      expect(error.code).toBe("ABORT_ERR");
      expect(error.terminationUnverified).toBeTrue();
      expect(error.cause.message).toContain("taskkill unavailable");
      expect(child.stdin.destroyed).toBeTrue();
      expect(child.stdout.destroyed).toBeTrue();
      expect(child.stderr.destroyed).toBeTrue();
      expect(child.unref).toHaveBeenCalledTimes(1);
      child.emit("close", 1, null);
    });

    it("does not flag an ordinary exit before the sweep as a failed termination", async () => {
      const { child, run } = gitProcess();
      const spawn = spyOn(childProcess, "spawn");
      const controller = new AbortController();
      const pending = run(["commit"], process.cwd(), { signal: controller.signal });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      controller.abort();
      child.emit("close", 0, null);
      const error = await pending.catch((failure) => failure);
      expect(error.code).toBe("ABORT_ERR");
      expect(error.terminationUnverified).toBeUndefined();
      expect(spawn).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.unref).not.toHaveBeenCalled();
    });

    for (const [status, closed, uncertain] of [
      [128, true, false],
      [128, false, true],
      [1, true, true],
    ]) {
      it(`handles taskkill code ${status} after Git exits with ${closed ? "closed" : "open"} pipes`, async () => {
        const { child, run } = gitProcess();
        const sweep = new EventEmitter();
        spyOn(childProcess, "spawn").and.returnValue(sweep);
        const controller = new AbortController();
        const pending = run(["commit"], process.cwd(), { signal: controller.signal });
        controller.abort();
        child.exitCode = 0;
        child.emit("exit", 0, null);
        if (closed) child.emit("close", 0, null);
        sweep.emit("close", status, null);
        const failure = await pending.catch((error) => error);
        expect(failure.code).toBe("ABORT_ERR");
        expect(Boolean(failure.terminationUnverified)).toBe(uncertain);
        expect(child.kill).not.toHaveBeenCalled();
        expect(child.unref.calls.any()).toBe(uncertain);
      });
    }
  } else {
    it("sends the requested signal to a running command when output exceeds maxBuffer", async () => {
      jasmine.useRealClock();
      const directory = temp.mkdirSync("git-overflow-");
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
      await expectAsync(pending).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
      );
      expect(fs.readFileSync(received, "utf8")).toBe("SIGINT");
    });

    it("stops a cancelled group even when a descendant does not hold Git's pipes open", async () => {
      jasmine.useRealClock();
      const directory = temp.mkdirSync("git-detached-descendant-");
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
        expect((await pending).code).toBe("ABORT_ERR");
        fs.writeFileSync(trigger, "check");
        await delay(250);
        expect(fs.existsSync(leaked)).toBe(false);
      } finally {
        fs.writeFileSync(stop, "release");
        controller.abort();
        await pending;
      }
    });
  }
});
