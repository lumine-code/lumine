const path = require("path");
const v8 = require("v8");
const ChildProcess = require("child_process");
const crypto = require("crypto");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const GitHost = require("../src/git-host");
const { discoverRepositoryDescriptorAsync } = require("../src/git-repository-descriptor");
const {
  GIT_HOST_STREAM_MAX_BYTES,
  GIT_HOST_STREAM_MAX_RECORDS,
} = require("../src/git-host-stream");

function waitForChildMessage(child, predicate) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => finish(new Error("Timed out waiting for git-host worker")),
      5000,
    );
    const onMessage = (message) => {
      if (predicate(message)) finish(null, message);
    };
    const onExit = () => finish(new Error("git-host worker exited during protocol test"));
    const finish = (error, message) => {
      clearTimeout(timeout);
      child.removeListener("message", onMessage);
      child.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve(message);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function hostDescriptorForPath(filePath) {
  const descriptor = await discoverRepositoryDescriptorAsync(filePath);
  return {
    gitDirectory: descriptor.getPath(),
    workingDirectory: descriptor.getWorkingDirectory(),
    worktreeGitMarker: descriptor.getWorktreeGitMarker(),
    gitDirectoryIdentity: descriptor.getGitDirectoryIdentity(),
    workingDirectoryIdentity: descriptor.getWorkingDirectoryIdentity(),
    commonDirectory: descriptor.getCommonDirectory(),
    commonDirectoryIdentity: descriptor.getCommonDirectoryIdentity(),
  };
}

async function copyRepository() {
  const workingDirectory = temp.mkdirSync("git-host-real-process-");
  fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir"), workingDirectory);
  fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
  return await hostDescriptorForPath(workingDirectory);
}

async function copyGitfileRepository() {
  const rootDirectory = temp.mkdirSync("git-host-real-gitfile-");
  const workingDirectory = path.join(rootDirectory, "worktree");
  const gitDirectory = path.join(rootDirectory, "metadata.git");
  const otherGitDirectory = path.join(rootDirectory, "other.git");
  fs.mkdirSync(workingDirectory);
  fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir", "git.git"), gitDirectory);
  fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir", "git.git"), otherGitDirectory);
  const markerPath = path.join(workingDirectory, ".git");
  fs.writeFileSync(markerPath, `gitdir: ${gitDirectory}\n`);
  return {
    descriptor: await hostDescriptorForPath(workingDirectory),
    markerPath,
    otherGitDirectory,
  };
}

function pidIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function installHeldCommitHook(descriptor) {
  const directory = temp.mkdirSync("held-git-hook");
  const marker = path.join(directory, "started.json");
  const release = path.join(directory, "release");
  const hookScript = path.join(directory, "hook.js");
  fs.writeFileSync(
    hookScript,
    `const fs = require("fs");
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, gitPid: process.ppid }));
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(0); }
}, 10);
`,
  );
  const quote = (value) => `'${value.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
  const hookPath = path.join(descriptor.gitDirectory, "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(
    hookPath,
    `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ATTACH_CONSOLE=1 exec ${quote(process.execPath)} ${quote(hookScript)}\n`,
  );
  fs.chmodSync(hookPath, 0o700);
  fs.writeFileSync(path.join(descriptor.workingDirectory, "a.txt"), "held commit\n");
  for (const args of [
    ["config", "user.name", "Lumine Specs"],
    ["config", "user.email", "specs@lumine.invalid"],
    ["add", "a.txt"],
  ]) {
    ChildProcess.execFileSync("git", ["-C", descriptor.workingDirectory, ...args], {
      windowsHide: true,
    });
  }
  return { marker, release };
}

describe("git-host real process", () => {
  let host;

  beforeEach(() => {
    host = new GitHost({ fork: ChildProcess.fork });
  });

  afterEach(async () => {
    const child = host.child;
    host.terminate();
    if (child && child.exitCode == null && child.signalCode == null) {
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });

  it("compares two independent multi-chunk strings in the real host without a repository", async () => {
    const shared = "treść 😀\n".repeat(40000);
    const hunks = await host.request("compareText", {
      descriptor: null,
      algorithm: "patience",
      oldText: "before\n" + shared + "end\n",
      newText: "after\n" + shared + "added\nend\n",
    });
    expect(hunks).toEqual([
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
      { oldStart: 40002, oldLines: 0, newStart: 40002, newLines: 1 },
    ]);
  });

  it("boots the worker and transports CLI results, buffers, and errors", async () => {
    const descriptor = await copyRepository();

    const execution = await host.request("exec", {
      workingDirectory: descriptor.workingDirectory,
      args: ["rev-parse", "--is-inside-work-tree"],
      options: {},
      raw: false,
    });
    expect(execution.exitCode).toBe(0);
    expect(execution.stdout.trim()).toBe("true");

    const [object] = await host.request("readObjects", {
      descriptor,
      requests: [{ revision: "HEAD", path: "a.txt" }],
    });
    expect(Buffer.isBuffer(object.content)).toBe(true);
    expect(object.type).toBe("blob");

    const destinationPath = path.join(descriptor.workingDirectory, "copied.txt");
    const writeResult = await host.request("writeRepositoryCommandOutput", {
      descriptor,
      args: ["cat-file", "blob", "HEAD:file.txt"],
      destinationPath,
      options: {},
    });
    expect(writeResult.stdout).toBeUndefined();
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("undefined");

    expect(
      await host.request("readConfig", {
        descriptor,
        keys: ["core.repositoryformatversion"],
      }),
    ).toEqual({ "core.repositoryformatversion": "0" });
    const history = await host.request("history", {
      descriptor,
      request: { revision: "HEAD", limit: 10, skip: 0 },
    });
    expect(history).toEqual(jasmine.any(Array));
    expect(
      await host.request("lineDiff", {
        descriptor,
        relativePosixPath: "a.txt",
        headOid: history[0].sha,
        text: "changed\n",
      }),
    ).toEqual([{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 }]);

    let error;
    try {
      await host.request("diff", {
        descriptor,
        request: {
          from: { type: "commit", revision: "missing-ref" },
          to: { type: "commit", revision: "HEAD" },
          format: "structured",
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error.code).toBe("ERR_GIT_DIFF");
    expect(error.gitCode).toBe("ERR_GIT_COMMAND_FAILED");
  });

  it("rejects malformed request stream manifests and sequences in the worker", async () => {
    const child = ChildProcess.fork(
      require.resolve("../src/git-host-bootstrap"),
      ["--no-deprecation"],
      {
        env: host.childEnv(),
        silent: true,
        windowsHide: true,
        serialization: "advanced",
      },
    );
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      await waitForChildMessage(child, ({ event }) => event === "git:ready");

      const invalidManifestReply = waitForChildMessage(
        child,
        ({ event, id }) => event === "git:reply" && id === "invalid-manifest",
      );
      child.send({
        event: "git:request-start",
        id: "invalid-manifest",
        op: "lineDiff",
        payload: { text: "" },
        streams: [
          {
            name: "lineDiff.text",
            path: ["options", "stdin"],
            kind: "string",
            length: 4,
          },
        ],
      });
      expect((await invalidManifestReply).error).toEqual(
        jasmine.objectContaining({ code: "ERR_GIT_HOST_PROTOCOL", retriable: false }),
      );

      const invalidSequenceReply = waitForChildMessage(
        child,
        ({ event, id }) => event === "git:reply" && id === "invalid-sequence",
      );
      child.send({
        event: "git:request-start",
        id: "invalid-sequence",
        op: "lineDiff",
        payload: { text: "" },
        streams: [
          {
            name: "lineDiff.text",
            path: ["text"],
            kind: "string",
            length: 4,
          },
        ],
      });
      child.send({
        event: "git:request-chunk",
        id: "invalid-sequence",
        sequence: 1,
        stream: "lineDiff.text",
        offset: 0,
        items: "text",
      });
      expect((await invalidSequenceReply).error).toEqual(
        jasmine.objectContaining({ code: "ERR_GIT_HOST_PROTOCOL", retriable: false }),
      );
    } finally {
      if (child.connected) child.disconnect();
      child.kill();
      await exited;
    }
  });

  it("identifies a repository working directory that moved after discovery", async () => {
    const descriptor = await copyRepository();
    const movedDirectory = `${descriptor.workingDirectory}-moved`;
    let error;

    fs.renameSync(descriptor.workingDirectory, movedDirectory);
    try {
      await host.request("snapshot", {
        descriptor,
        request: { status: true, refs: false, generations: { status: 1 } },
        options: {},
      });
    } catch (caught) {
      error = caught;
    } finally {
      fs.renameSync(movedDirectory, descriptor.workingDirectory);
    }

    expect(error.code).toBe("ERR_GIT_REPOSITORY_UNAVAILABLE");
    expect(error.operation).toBe("snapshot");
    expect(error.reason).toBe("working-directory-missing");
    expect(error.gitDirectory).toBe(descriptor.gitDirectory.replace(/\\/g, "/"));
    expect(error.workingDirectory).toBe(descriptor.workingDirectory.replace(/\\/g, "/"));
  });

  it("never reads a parent repository when a nested repository marker disappears", async () => {
    const parent = await copyRepository();
    const workingDirectory = path.join(parent.workingDirectory, "nested-repository");
    fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir"), workingDirectory);
    fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
    const descriptor = await hostDescriptorForPath(workingDirectory);
    fs.removeSync(descriptor.gitDirectory);
    fs.writeFileSync(path.join(workingDirectory, "now-owned-by-parent.txt"), "parent data\n");
    await expectAsync(
      host.request("snapshot", {
        descriptor,
        request: { status: true, refs: true, generations: { status: 1, refs: 1 } },
        options: {},
      }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "snapshot",
        reason: "git-directory-missing",
      }),
    );
  });

  it("streams a large real status snapshot and preserves the public result", async () => {
    const descriptor = await copyRepository();

    const hashResult = await host.request("exec", {
      workingDirectory: descriptor.workingDirectory,
      args: ["hash-object", "-w", "--stdin"],
      options: { stdin: "" },
      raw: false,
    });
    const oid = hashResult.stdout.trim();
    const indexInfo = Array.from(
      { length: 1200 },
      (_, index) => `100644 ${oid}\tbulk/file-${index}.txt\n`,
    ).join("");
    await host.request("exec", {
      workingDirectory: descriptor.workingDirectory,
      args: ["update-index", "--index-info"],
      options: { stdin: indexInfo },
      raw: false,
    });

    const trace = [];
    const generationsById = new Map();
    const controller = new AbortController();
    const child = host.child;
    const send = child.send;
    const handleMessage = host.handleMessage;
    child.send = function (message, ...args) {
      const generation = message?.payload?.request?.generations?.status;
      if (
        message?.event === "git:request" &&
        message.op === "snapshot" &&
        message.payload?.descriptor?.gitDirectory === descriptor.gitDirectory &&
        message.payload.descriptor.workingDirectory === descriptor.workingDirectory &&
        generation != null
      ) {
        generationsById.set(message.id, generation);
      }
      if (message?.event === "git:chunk-ack" && generationsById.has(message.id)) {
        trace.push({
          event: message.event,
          generation: generationsById.get(message.id),
          sequence: message.sequence,
        });
      }
      return send.call(this, message, ...args);
    };
    host.handleMessage = function (message, sourceChild) {
      if (message?.event?.startsWith("git:reply") && generationsById.has(message.id)) {
        const generation = generationsById.get(message.id);
        trace.push({
          event: message.event,
          generation,
          sequence: message.sequence,
          itemCount: message.items?.length ?? 0,
          itemBytes: message.items ? v8.serialize(message.items).byteLength : 0,
        });
        if (generation === 3 && message.event === "git:reply-chunk") controller.abort();
      }
      return handleMessage.call(this, message, sourceChild);
    };
    const repliesFor = (generation) =>
      trace.filter(
        (entry) => entry.generation === generation && entry.event.startsWith("git:reply"),
      );

    const result = await host.request("snapshot", {
      descriptor,
      request: { status: true, refs: false, generations: { status: 1 } },
      options: {},
    });
    expect(result.status.value.generation).toBe(1);
    expect(result.status.value.files.filter(({ path: filePath }) => filePath.startsWith("bulk/")))
      .withContext("all streamed status records reach the public result")
      .toHaveSize(1200);

    const streamMessages = repliesFor(1);
    const chunks = streamMessages.filter(({ event }) => event === "git:reply-chunk");
    expect(chunks.length).toBeGreaterThan(1);
    expect(streamMessages.map(({ event }) => event)).toEqual([
      "git:reply-start",
      ...chunks.map(({ event }) => event),
      "git:reply-end",
    ]);
    for (const chunk of chunks) {
      expect(chunk.itemCount).toBeLessThanOrEqual(GIT_HOST_STREAM_MAX_RECORDS);
      if (chunk.itemCount > 1) {
        expect(chunk.itemBytes).toBeLessThanOrEqual(GIT_HOST_STREAM_MAX_BYTES);
      }
    }

    const [discovery, unchanged] = await Promise.all([
      host.request("discoverRepository", { startPath: descriptor.workingDirectory }),
      host.request("snapshot", {
        descriptor,
        request: {
          status: true,
          refs: false,
          generations: { status: 2 },
          knownFingerprints: { status: result.status.fingerprint },
        },
        options: {},
      }),
    ]);
    expect(discovery.status).toBe("present");
    expect(unchanged.status.unchanged).toBe(true);
    expect(repliesFor(2).map(({ event }) => event)).toEqual(["git:reply"]);

    const cancelledSnapshot = host.request(
      "snapshot",
      {
        descriptor,
        request: { status: true, refs: false, generations: { status: 3 } },
        options: {},
      },
      { signal: controller.signal },
    );
    await expectAsync(cancelledSnapshot).toBeRejectedWithError(Error, /aborted/);
    const followingSnapshot = await host.request("snapshot", {
      descriptor,
      request: { status: true, refs: false, generations: { status: 4 } },
      options: {},
    });
    expect(followingSnapshot.status.value.generation).toBe(4);
    expect(followingSnapshot.status.value.files.length).toBeGreaterThanOrEqual(1200);

    const firstChunk = trace.findIndex(
      ({ event, generation }) => event === "git:reply-chunk" && generation === 3,
    );
    const discardedSequence = trace[firstChunk]?.sequence;
    const discardAck = trace.findIndex(
      ({ event, generation, sequence }) =>
        event === "git:chunk-ack" && generation === 3 && sequence === discardedSequence,
    );
    const nextChunk = trace.findIndex(
      ({ event, generation }) => event === "git:reply-chunk" && generation === 4,
    );
    expect(firstChunk).toBeGreaterThanOrEqual(0);
    expect(discardAck).toBeGreaterThan(firstChunk);
    expect(nextChunk).toBeGreaterThan(discardAck);
  });

  it("streams large blob buffers and decoded strings through the real worker", async () => {
    const descriptor = await copyRepository();
    const content = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 3 + 137, 0x78);
    const hashResult = await host.request("exec", {
      workingDirectory: descriptor.workingDirectory,
      args: ["hash-object", "-w", "--stdin"],
      options: { stdin: content },
      raw: false,
    });
    const oid = hashResult.stdout.trim();

    const manifests = [];
    const chunks = [];
    const handleMessage = host.handleMessage.bind(host);
    host.handleMessage = (message, child) => {
      if (message?.event === "git:reply-start") manifests.push(...message.streams);
      if (message?.event === "git:reply-chunk") chunks.push(message);
      return handleMessage(message, child);
    };

    const [binary] = await host.request("readObjects", {
      descriptor,
      requests: [{ oid }],
      encoding: "buffer",
    });
    expect(Buffer.isBuffer(binary.content)).toBe(true);
    expect(binary.content).toEqual(content);
    expect(manifests.map(({ kind }) => kind)).toContain("buffer");
    expect(chunks.filter(({ items }) => Buffer.isBuffer(items)).length).toBeGreaterThan(1);

    manifests.length = 0;
    chunks.length = 0;
    const [decoded] = await host.request("readObjects", {
      descriptor,
      requests: [{ oid }],
      encoding: "utf8",
    });
    expect(decoded.content).toBe(content.toString("utf8"));
    expect(manifests.map(({ kind }) => kind)).toContain("string");
    expect(chunks.filter(({ items }) => typeof items === "string").length).toBeGreaterThan(1);
  });

  it("rejects a partial real read on worker crash and recovers with a fresh worker", async () => {
    const descriptor = await copyRepository();
    const content = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 4 + 137, 0x63);
    const { stdout } = await host.request("execRepository", {
      descriptor,
      args: ["hash-object", "-w", "--stdin"],
      options: { stdin: content },
    });
    const crashedChild = host.child;
    const handleMessage = host.handleMessage.bind(host);
    let interrupted = false;
    host.handleMessage = (message, child) => {
      if (!interrupted && message?.event === "git:reply-chunk") {
        interrupted = true;
        child.kill();
      }
      return handleMessage(message, child);
    };

    await expectAsync(
      host.request("readObjects", {
        descriptor,
        requests: [{ oid: stdout.trim() }],
        encoding: "buffer",
      }),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_HOST_RESTART", retriable: true }));
    expect(interrupted).toBe(true);
    expect(host.pending.size).toBe(0);

    const [recovered] = await host.request("readObjects", {
      descriptor,
      requests: [{ oid: stdout.trim() }],
      encoding: "buffer",
    });
    expect(host.child).not.toBe(crashedChild);
    expect(recovered.content).toEqual(content);
  });

  it("cancels a partial real read without blocking a second large reply", async () => {
    const descriptor = await copyRepository();
    const content = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 4 + 137, 0x61);
    const { stdout } = await host.request("execRepository", {
      descriptor,
      args: ["hash-object", "-w", "--stdin"],
      options: { stdin: content },
    });
    const originalChild = host.child;
    const controller = new AbortController();
    const handleMessage = host.handleMessage.bind(host);
    let cancelled = false;
    host.handleMessage = (message, child) => {
      const result = handleMessage(message, child);
      if (!cancelled && message?.event === "git:reply-chunk") {
        cancelled = true;
        controller.abort();
      }
      return result;
    };
    const payload = {
      descriptor,
      requests: [{ oid: stdout.trim() }],
      encoding: "buffer",
    };

    await expectAsync(
      host.request("readObjects", payload, { signal: controller.signal }),
    ).toBeRejectedWith(jasmine.objectContaining({ name: "AbortError", code: "ABORT_ERR" }));
    const [completed] = await host.request("readObjects", payload);

    expect(cancelled).toBe(true);
    expect(host.child).toBe(originalChild);
    expect(completed.content).toEqual(content);
    expect(host.pending.size).toBe(0);
  });

  it("cancels a real Git child before a disconnected worker exits", async () => {
    const descriptor = await copyRepository();
    const hook = installHeldCommitHook(descriptor);
    const child = ChildProcess.fork(
      require.resolve("../src/git-host-bootstrap"),
      ["--no-deprecation"],
      {
        env: host.childEnv(),
        silent: true,
        windowsHide: true,
        serialization: "advanced",
      },
    );
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      await waitForChildMessage(child, ({ event }) => event === "git:ready");
      child.send({
        event: "git:request",
        id: "held-commit",
        op: "operation",
        payload: { descriptor, name: "commit", args: ["Held commit", {}] },
      });
      await conditionPromise(() => fs.existsSync(hook.marker), "the held commit hook");
      const { gitPid } = JSON.parse(fs.readFileSync(hook.marker, "utf8"));
      expect(pidIsRunning(gitPid)).toBe(true);
      child.disconnect();
      await conditionPromise(() => !pidIsRunning(gitPid), "the cancelled Git child");
      fs.writeFileSync(hook.release, "complete");
      expect(await exited).toBe(0);
    } finally {
      fs.writeFileSync(hook.release, "complete");
      if (child.connected) child.disconnect();
      await exited;
    }
  });

  it("does not overlap a successor mutation with surviving work from a cancelled commit", async () => {
    const descriptor = await copyRepository();
    const hook = installHeldCommitHook(descriptor);
    const controller = new AbortController();
    const first = host
      .request(
        "operation",
        { descriptor, name: "commit", args: ["Held commit", {}] },
        { signal: controller.signal },
      )
      .catch((error) => error);
    let successor;
    try {
      await conditionPromise(() => fs.existsSync(hook.marker), "the held commit hook");
      const { pid, gitPid } = JSON.parse(fs.readFileSync(hook.marker, "utf8"));
      controller.abort();
      expect(await first).toEqual(
        jasmine.objectContaining({ outcome: "unknown", retriable: false }),
      );
      const marker = path.join(path.dirname(hook.marker), "successor");
      const quoted = marker.replace(/\\/g, "/").replace(/'/g, "'\\''");
      const mark = () =>
        host.request("operation", {
          descriptor,
          name: "executeGit",
          args: [["-c", `alias.mark=!printf successor > '${quoted}'`, "mark"], {}],
        });
      successor = mark().catch((error) => error);
      // An independent read witnesses another worker turn. Keep the hook
      // blocked so only cancellation can stop it before the successor runs.
      await host.request("readConfig", { descriptor, keys: ["core.repositoryformatversion"] });
      await conditionPromise(() => {
        const started = fs.existsSync(marker);
        const stopped = !pidIsRunning(pid) && !pidIsRunning(gitPid);
        if (started) expect(stopped).toBeTrue();
        return stopped;
      }, "the cancelled commit hook and its parent to exit");

      let result = await successor;
      // On Windows Git can exit while taskkill is still walking its children.
      // An unverified sweep must prevent the queued write. Only now, with
      // both fixture processes gone, can a new request safely run.
      if (process.platform === "win32" && result.code === "ERR_GIT_HOST_UNVERIFIED_TERMINATION") {
        expect(result.outcome).toBe("not-started");
        expect(result.retriable).toBeFalse();
        expect(result.cause.code).toBe("ABORT_ERR");
        expect(fs.existsSync(marker)).toBeFalse();
        result = await mark();
      }
      if (result instanceof Error) throw result;
      expect(result.exitCode).toBe(0);
      expect(fs.readFileSync(marker, "utf8")).toBe("successor");
    } finally {
      fs.writeFileSync(hook.release, "complete");
      controller.abort();
      await Promise.allSettled([first, successor]);
    }
  });

  it("reads through an index lock, reports a blocked write and recovers after removal", async () => {
    const descriptor = await copyRepository();
    const lockPath = path.join(descriptor.gitDirectory, "index.lock");
    const lockContents = "external Git operation owns this lock\n";
    fs.writeFileSync(path.join(descriptor.workingDirectory, "a.txt"), "changed\n");
    fs.writeFileSync(lockPath, lockContents);
    try {
      const snapshot = await host.request("snapshot", {
        descriptor,
        request: { status: true, refs: true, generations: { status: 1, refs: 1 } },
        options: {},
      });
      expect(snapshot.status.value.files.some(({ path: filePath }) => filePath === "a.txt")).toBe(
        true,
      );
      await expectAsync(
        host.request("execRepository", {
          descriptor,
          args: ["add", "--", "a.txt"],
          options: { priority: "interactive" },
        }),
      ).toBeRejectedWith(
        jasmine.objectContaining({
          code: "ERR_GIT_COMMAND_FAILED",
          stderr: jasmine.stringContaining("index.lock"),
        }),
      );
      expect(fs.readFileSync(lockPath, "utf8")).toBe(lockContents);
    } finally {
      fs.unlinkSync(lockPath);
    }

    const staged = await host.request("execRepository", {
      descriptor,
      args: ["add", "--", "a.txt"],
      options: { priority: "interactive" },
    });
    expect(staged.exitCode).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("streams 32 MiB command stdin out of the renderer in bounded messages", async () => {
    const descriptor = await copyRepository();
    await host.ensureStarted();
    const args = ["hash-object", "-w", "--stdin"];
    const content = Buffer.alloc(32 * 1024 * 1024 + 137, 0x5a);
    const expectedOid = crypto
      .createHash("sha1")
      .update(`blob ${content.length}\0`)
      .update(content)
      .digest("hex");
    const send = spyOn(host.child, "send").and.callThrough();
    // Discovery and a streamed command use the same worker channel.
    const [, result] = await Promise.all([
      host.request("discoverRepository", { startPath: descriptor.workingDirectory }),
      host.request("execRepository", { descriptor, args, options: { stdin: content } }),
    ]);

    expect(result.stdout.trim()).toBe(expectedOid);
    const messages = send.calls.allArgs().map(([message]) => message);
    const commandEnvelopes = messages.filter(
      ({ op, payload }) =>
        op === "execRepository" &&
        payload?.descriptor?.gitDirectory === descriptor.gitDirectory &&
        payload?.args?.length === args.length &&
        args.every((arg, index) => payload.args[index] === arg),
    );
    // Match either form of the command envelope so an inline send fails even
    // if it received a different request ID.
    expect(commandEnvelopes.map(({ event }) => event)).toEqual(["git:request-start"]);
    const [start] = commandEnvelopes;
    if (!start) return;
    const frames = messages.filter(({ id }) => id === start.id);
    expect(frames[0]).toBe(start);
    expect(start).toEqual(
      jasmine.objectContaining({
        id: jasmine.any(String),
        payload: jasmine.objectContaining({
          options: jasmine.objectContaining({ stdin: null }),
        }),
        streams: [
          {
            name: "execRepository.options.stdin",
            path: ["options", "stdin"],
            kind: "buffer",
            length: content.length,
          },
        ],
      }),
    );
    const chunks = frames.slice(1, -1);
    expect(chunks.length).toBeGreaterThan(100);
    expect(frames.at(-1).event).toBe("git:request-end");
    for (const chunk of chunks) {
      expect(chunk.event).toBe("git:request-chunk");
      expect(v8.serialize(chunk.items).byteLength).toBeLessThanOrEqual(GIT_HOST_STREAM_MAX_BYTES);
    }
  });

  it("rejects a streamed read when its descriptor changes before reply-end", async () => {
    const { descriptor, markerPath, otherGitDirectory } = await copyGitfileRepository();
    const content = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 4 + 137, 0x78);
    const sourcePath = path.join(descriptor.workingDirectory, "large.bin");
    fs.writeFileSync(sourcePath, content);
    const hashResult = await host.request("execRepository", {
      descriptor,
      args: ["hash-object", "-w", "--", "large.bin"],
      options: {},
    });
    const oid = hashResult.stdout.trim();
    const handleMessage = host.handleMessage.bind(host);
    let retargeted = false;
    host.handleMessage = (message, child) => {
      if (!retargeted && message?.event === "git:reply-chunk") {
        retargeted = true;
        fs.writeFileSync(markerPath, `gitdir: ${otherGitDirectory}\n`);
      }
      return handleMessage(message, child);
    };

    await expectAsync(
      host.request("readObjects", {
        descriptor,
        requests: [{ oid }],
        encoding: "buffer",
      }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "readObjects",
        reason: "worktree-marker-mismatch",
      }),
    );
    expect(retargeted).toBe(true);
  });

  it("postvalidates a streamed execRepository read with its stable operation", async () => {
    const { descriptor, markerPath, otherGitDirectory } = await copyGitfileRepository();
    const content = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 2 + 137, 0x79);
    const hashResult = await host.request("execRepository", {
      descriptor,
      args: ["hash-object", "-w", "--stdin"],
      options: { stdin: content },
    });
    const handleMessage = host.handleMessage.bind(host);
    let retargeted = false;
    host.handleMessage = (message, child) => {
      if (!retargeted && message?.event === "git:reply-chunk") {
        retargeted = true;
        fs.writeFileSync(markerPath, `gitdir: ${otherGitDirectory}\n`);
      }
      return handleMessage(message, child);
    };

    await expectAsync(
      host.request("execRepository", {
        descriptor,
        args: ["cat-file", "blob", hashResult.stdout.trim()],
        options: { repositoryRead: true },
      }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "execRepository",
        reason: "worktree-marker-mismatch",
      }),
    );
    expect(retargeted).toBe(true);
  });

  it("streams a real minified diff line larger than one object chunk", async () => {
    const descriptor = await copyRepository();
    const lineText = `const sourceMap = "${"x".repeat(GIT_HOST_STREAM_MAX_BYTES * 2)}";`;
    fs.writeFileSync(path.join(descriptor.workingDirectory, "a.txt"), `${lineText}\n`);

    const manifests = [];
    const handleMessage = host.handleMessage.bind(host);
    host.handleMessage = (message, child) => {
      if (message?.event === "git:reply-start") manifests.push(...message.streams);
      return handleMessage(message, child);
    };

    const result = await host.request("diff", {
      descriptor,
      request: {
        from: { type: "index" },
        to: { type: "worktree" },
        format: "both",
        paths: ["a.txt"],
      },
      maxBytes: 10 * 1024 * 1024,
    });

    expect(result.files).toHaveSize(1);
    expect(result.files[0].hunks).toHaveSize(1);
    const addedLines = result.files[0].hunks[0].lines.filter(({ kind }) => kind === "added");
    expect(addedLines).toEqual([{ kind: "added", text: lineText }]);
    expect(Buffer.byteLength(result.rawPatch)).toBeGreaterThan(GIT_HOST_STREAM_MAX_BYTES);
    const streamNames = manifests.map(({ name }) => name);
    expect(streamNames).toContain("diff.files");
    expect(streamNames).toContain("diff.files.0.hunks");
    expect(streamNames).toContain("diff.files.0.hunks.0.lines");
    expect(streamNames).toContain("diff.files.0.hunks.0.lines.0.text");
    expect(streamNames).toContain("diff.rawPatch");
    expect(manifests.find(({ name }) => name === "diff.files.0.hunks.0.lines.0.text").length).toBe(
      lineText.length,
    );
  });
});
