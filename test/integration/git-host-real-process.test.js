const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const v8 = require("v8");
const ChildProcess = require("child_process");
const crypto = require("crypto");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const GitHost = require("../../src/git-host");
const { discoverRepositoryDescriptorAsync } = require("../../src/git-repository-descriptor");
const {
  GIT_HOST_STREAM_MAX_BYTES,
  GIT_HOST_STREAM_MAX_RECORDS,
} = require("../../src/git-host-stream");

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
  fs.copySync(
    path.join(__dirname, "../../spec", "fixtures", "git", "working-dir"),
    workingDirectory,
  );
  fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
  return await hostDescriptorForPath(workingDirectory);
}

async function copyGitfileRepository() {
  const rootDirectory = temp.mkdirSync("git-host-real-gitfile-");
  const workingDirectory = path.join(rootDirectory, "worktree");
  const gitDirectory = path.join(rootDirectory, "metadata.git");
  const otherGitDirectory = path.join(rootDirectory, "other.git");
  fs.mkdirSync(workingDirectory);
  fs.copySync(
    path.join(__dirname, "../../spec", "fixtures", "git", "working-dir", "git.git"),
    gitDirectory,
  );
  fs.copySync(
    path.join(__dirname, "../../spec", "fixtures", "git", "working-dir", "git.git"),
    otherGitDirectory,
  );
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
    assert.deepEqual(hunks, [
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
    assert.ok(execution.exitCode === 0);
    assert.equal(execution.stdout.trim(), "true");

    const [object] = await host.request("readObjects", {
      descriptor,
      requests: [{ revision: "HEAD", path: "a.txt" }],
    });
    assert.equal(Buffer.isBuffer(object.content), true);
    assert.equal(object.type, "blob");

    const destinationPath = path.join(descriptor.workingDirectory, "copied.txt");
    const writeResult = await host.request("writeRepositoryCommandOutput", {
      descriptor,
      args: ["cat-file", "blob", "HEAD:file.txt"],
      destinationPath,
      options: {},
    });
    assert.equal(writeResult.stdout, undefined);
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "undefined");

    assert.deepEqual(
      await host.request("readConfig", {
        descriptor,
        keys: ["core.repositoryformatversion"],
      }),
      { "core.repositoryformatversion": "0" },
    );
    const history = await host.request("history", {
      descriptor,
      request: { revision: "HEAD", limit: 10, skip: 0 },
    });
    assert.equal(Array.isArray(history), true);
    assert.deepEqual(
      await host.request("lineDiff", {
        descriptor,
        relativePosixPath: "a.txt",
        headOid: history[0].sha,
        text: "changed\n",
      }),
      [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 }],
    );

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
    assert.equal(error.code, "ERR_GIT_DIFF");
    assert.equal(error.gitCode, "ERR_GIT_COMMAND_FAILED");
  });

  it("rejects malformed request stream manifests and sequences in the worker", async () => {
    const child = ChildProcess.fork(
      require.resolve("../../src/git-host-bootstrap"),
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
      assert.partialDeepStrictEqual((await invalidManifestReply).error, {
        code: "ERR_GIT_HOST_PROTOCOL",
        retriable: false,
      });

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
      assert.partialDeepStrictEqual((await invalidSequenceReply).error, {
        code: "ERR_GIT_HOST_PROTOCOL",
        retriable: false,
      });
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

    assert.equal(error.code, "ERR_GIT_REPOSITORY_UNAVAILABLE");
    assert.equal(error.operation, "snapshot");
    assert.equal(error.reason, "working-directory-missing");
    assert.equal(error.gitDirectory, descriptor.gitDirectory.replace(/\\/g, "/"));
    assert.equal(error.workingDirectory, descriptor.workingDirectory.replace(/\\/g, "/"));
  });

  it("never reads a parent repository when a nested repository marker disappears", async () => {
    const parent = await copyRepository();
    const workingDirectory = path.join(parent.workingDirectory, "nested-repository");
    fs.copySync(
      path.join(__dirname, "../../spec", "fixtures", "git", "working-dir"),
      workingDirectory,
    );
    fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
    const descriptor = await hostDescriptorForPath(workingDirectory);
    fs.removeSync(descriptor.gitDirectory);
    fs.writeFileSync(path.join(workingDirectory, "now-owned-by-parent.txt"), "parent data\n");
    await assert.rejects(
      host.request("snapshot", {
        descriptor,
        request: { status: true, refs: true, generations: { status: 1, refs: 1 } },
        options: {},
      }),
      {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "snapshot",
        reason: "git-directory-missing",
      },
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
    assert.equal(result.status.value.generation, 1);
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(
        result.status.value.files.filter(({ path: filePath }) => filePath.startsWith("bulk/")),
      ),
      1200,
      "all streamed status records reach the public result",
    );

    const streamMessages = repliesFor(1);
    const chunks = streamMessages.filter(({ event }) => event === "git:reply-chunk");
    assert.ok(chunks.length > 1);
    assert.deepEqual(
      streamMessages.map(({ event }) => event),
      ["git:reply-start", ...chunks.map(({ event }) => event), "git:reply-end"],
    );
    for (const chunk of chunks) {
      assert.ok(chunk.itemCount <= GIT_HOST_STREAM_MAX_RECORDS);
      if (chunk.itemCount > 1) {
        assert.ok(chunk.itemBytes <= GIT_HOST_STREAM_MAX_BYTES);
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
    assert.equal(discovery.status, "present");
    assert.equal(unchanged.status.unchanged, true);
    assert.deepEqual(
      repliesFor(2).map(({ event }) => event),
      ["git:reply"],
    );

    const cancelledSnapshot = host.request(
      "snapshot",
      {
        descriptor,
        request: { status: true, refs: false, generations: { status: 3 } },
        options: {},
      },
      { signal: controller.signal },
    );
    await assert.rejects(
      cancelledSnapshot,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    const followingSnapshot = await host.request("snapshot", {
      descriptor,
      request: { status: true, refs: false, generations: { status: 4 } },
      options: {},
    });
    assert.equal(followingSnapshot.status.value.generation, 4);
    assert.ok(followingSnapshot.status.value.files.length >= 1200);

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
    assert.ok(firstChunk >= 0);
    assert.ok(discardAck > firstChunk);
    assert.ok(nextChunk > discardAck);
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
    assert.equal(Buffer.isBuffer(binary.content), true);
    assert.deepEqual(binary.content, content);
    assert.ok(manifests.map(({ kind }) => kind).includes("buffer"));
    assert.ok(chunks.filter(({ items }) => Buffer.isBuffer(items)).length > 1);

    manifests.length = 0;
    chunks.length = 0;
    const [decoded] = await host.request("readObjects", {
      descriptor,
      requests: [{ oid }],
      encoding: "utf8",
    });
    assert.equal(decoded.content, content.toString("utf8"));
    assert.ok(manifests.map(({ kind }) => kind).includes("string"));
    assert.ok(chunks.filter(({ items }) => typeof items === "string").length > 1);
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

    await assert.rejects(
      host.request("readObjects", {
        descriptor,
        requests: [{ oid: stdout.trim() }],
        encoding: "buffer",
      }),
      { code: "ERR_GIT_HOST_RESTART", retriable: true },
    );
    assert.equal(interrupted, true);
    assert.ok(host.pending.size === 0);

    const [recovered] = await host.request("readObjects", {
      descriptor,
      requests: [{ oid: stdout.trim() }],
      encoding: "buffer",
    });
    assert.notEqual(host.child, crashedChild);
    assert.deepEqual(recovered.content, content);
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

    await assert.rejects(host.request("readObjects", payload, { signal: controller.signal }), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    const [completed] = await host.request("readObjects", payload);

    assert.equal(cancelled, true);
    assert.equal(host.child, originalChild);
    assert.deepEqual(completed.content, content);
    assert.ok(host.pending.size === 0);
  });

  it("cancels a real Git child before a disconnected worker exits", async () => {
    const descriptor = await copyRepository();
    const hook = installHeldCommitHook(descriptor);
    const child = ChildProcess.fork(
      require.resolve("../../src/git-host-bootstrap"),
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
      assert.equal(pidIsRunning(gitPid), true);
      child.disconnect();
      await conditionPromise(() => !pidIsRunning(gitPid), "the cancelled Git child");
      fs.writeFileSync(hook.release, "complete");
      assert.ok((await exited) === 0);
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
      assert.partialDeepStrictEqual({ ...(await first) }, { outcome: "unknown", retriable: false });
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
        if (started) assert.equal(stopped, true);
        return stopped;
      }, "the cancelled commit hook and its parent to exit");

      let result = await successor;
      // On Windows Git can exit while taskkill is still walking its children.
      // An unverified sweep must prevent the queued write. Only now, with
      // both fixture processes gone, can a new request safely run.
      if (process.platform === "win32" && result.code === "ERR_GIT_HOST_UNVERIFIED_TERMINATION") {
        assert.equal(result.outcome, "not-started");
        assert.equal(result.retriable, false);
        assert.equal(result.cause.code, "ABORT_ERR");
        assert.equal(fs.existsSync(marker), false);
        result = await mark();
      }
      if (result instanceof Error) throw result;
      assert.ok(result.exitCode === 0);
      assert.equal(fs.readFileSync(marker, "utf8"), "successor");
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
      assert.equal(
        snapshot.status.value.files.some(({ path: filePath }) => filePath === "a.txt"),
        true,
      );
      await assert.rejects(
        host.request("execRepository", {
          descriptor,
          args: ["add", "--", "a.txt"],
          options: { priority: "interactive" },
        }),
        {
          code: "ERR_GIT_COMMAND_FAILED",
          stderr: /index\.lock/,
        },
      );
      assert.equal(fs.readFileSync(lockPath, "utf8"), lockContents);
    } finally {
      fs.unlinkSync(lockPath);
    }

    const staged = await host.request("execRepository", {
      descriptor,
      args: ["add", "--", "a.txt"],
      options: { priority: "interactive" },
    });
    assert.ok(staged.exitCode === 0);
    assert.equal(fs.existsSync(lockPath), false);
  });

  it("streams 32 MiB command stdin out of the renderer in bounded messages", async (t) => {
    const descriptor = await copyRepository();
    await host.ensureStarted();
    const args = ["hash-object", "-w", "--stdin"];
    const content = Buffer.alloc(32 * 1024 * 1024 + 137, 0x5a);
    const expectedOid = crypto
      .createHash("sha1")
      .update(`blob ${content.length}\0`)
      .update(content)
      .digest("hex");
    const send = t.mock.method(host.child, "send");
    // Discovery and a streamed command use the same worker channel.
    const [, result] = await Promise.all([
      host.request("discoverRepository", { startPath: descriptor.workingDirectory }),
      host.request("execRepository", { descriptor, args, options: { stdin: content } }),
    ]);

    assert.equal(result.stdout.trim(), expectedOid);
    const messages = send.mock.calls.map((call) => call.arguments).map(([message]) => message);
    const commandEnvelopes = messages.filter(
      ({ op, payload }) =>
        op === "execRepository" &&
        payload?.descriptor?.gitDirectory === descriptor.gitDirectory &&
        payload?.args?.length === args.length &&
        args.every((arg, index) => payload.args[index] === arg),
    );
    // Match either form of the command envelope so an inline send fails even
    // if it received a different request ID.
    assert.deepEqual(
      commandEnvelopes.map(({ event }) => event),
      ["git:request-start"],
    );
    const [start] = commandEnvelopes;
    if (!start) return;
    const frames = messages.filter(({ id }) => id === start.id);
    assert.equal(frames[0], start);
    assert.equal(typeof start.id, "string");
    assert.partialDeepStrictEqual(start, {
      payload: { options: { stdin: null } },
      streams: [
        {
          name: "execRepository.options.stdin",
          path: ["options", "stdin"],
          kind: "buffer",
          length: content.length,
        },
      ],
    });
    const chunks = frames.slice(1, -1);
    assert.ok(chunks.length > 100);
    assert.equal(frames.at(-1).event, "git:request-end");
    for (const chunk of chunks) {
      assert.equal(chunk.event, "git:request-chunk");
      assert.ok(v8.serialize(chunk.items).byteLength <= GIT_HOST_STREAM_MAX_BYTES);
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

    await assert.rejects(
      host.request("readObjects", {
        descriptor,
        requests: [{ oid }],
        encoding: "buffer",
      }),
      {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "readObjects",
        reason: "worktree-marker-mismatch",
      },
    );
    assert.equal(retargeted, true);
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

    await assert.rejects(
      host.request("execRepository", {
        descriptor,
        args: ["cat-file", "blob", hashResult.stdout.trim()],
        options: { repositoryRead: true },
      }),
      {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "execRepository",
        reason: "worktree-marker-mismatch",
      },
    );
    assert.equal(retargeted, true);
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

    assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(result.files), 1);
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(result.files[0].hunks),
      1,
    );
    const addedLines = result.files[0].hunks[0].lines.filter(({ kind }) => kind === "added");
    assert.deepEqual(addedLines, [{ kind: "added", text: lineText }]);
    assert.ok(Buffer.byteLength(result.rawPatch) > GIT_HOST_STREAM_MAX_BYTES);
    const streamNames = manifests.map(({ name }) => name);
    assert.ok(streamNames.includes("diff.files"));
    assert.ok(streamNames.includes("diff.files.0.hunks"));
    assert.ok(streamNames.includes("diff.files.0.hunks.0.lines"));
    assert.ok(streamNames.includes("diff.files.0.hunks.0.lines.0.text"));
    assert.ok(streamNames.includes("diff.rawPatch"));
    assert.equal(
      manifests.find(({ name }) => name === "diff.files.0.hunks.0.lines.0.text").length,
      lineText.length,
    );
  });
});
