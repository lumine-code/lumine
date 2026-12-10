const { resolveGitPath, which } = require("../src/git-binary");
const { createGitExec } = require("../src/git-executor");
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

  if (process.platform !== "win32") {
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
