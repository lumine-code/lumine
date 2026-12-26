const { isDeepStrictEqual } = require("node:util");
const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("events");
const Timers = require("timers");
const v8 = require("v8");
const GitHost = require("../../src/git-host");
const { GIT_HOST_PROTOCOL_VERSION } = require("../../src/git-host-protocol");
const { GIT_HOST_STREAM_MAX_BYTES } = require("../../src/git-host-stream");

// A stand-in for the forked child process so the transport (id correlation,
// crash-restart, cancellation, error revival) can be driven deterministically
// without spawning a worker or running real git.
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.killed = false;
    this.stdout = null;
    this.stderr = null;
  }
  send(message) {
    this.sent.push(message);
  }
  kill() {
    this.killed = true;
  }
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function nextImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitForSent(child, predicate) {
  for (let turn = 0; turn < 20; turn++) {
    const message = child.sent.find(predicate);
    if (message) return message;
    await nextImmediate();
  }
  throw new Error("Timed out waiting for a git-host test message");
}

describe("GitHost transport", () => {
  let host;
  let children;
  let fork;
  const current = () => children[children.length - 1];
  const ready = async () => {
    await conditionPromise(
      () => children.some((child) => !child.ready && !child.killed),
      "the Git worker to start",
    );
    const child = children.find((candidate) => !candidate.ready && !candidate.killed);
    child.ready = true;
    child.emit("message", {
      event: "git:ready",
      protocolVersion: GIT_HOST_PROTOCOL_VERSION,
    });
  };

  beforeEach(() => {
    children = [];
    fork = () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    };
    host = new GitHost({ fork: (...args) => fork(...args) });
  });

  afterEach(() => {
    host.terminate();
  });

  it("forks lazily, awaits git:ready, and correlates a reply to its request", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await conditionPromise(() => children.length === 1, "the initial Git worker");
    assert.equal(children.length, 1);

    await ready();
    await flush();

    assert.equal(current().sent.length, 1);
    const sent = current().sent[0];
    assert.equal(sent.event, "git:request");
    assert.equal(sent.op, "snapshot");
    assert.deepEqual(sent.payload, { descriptor: { gitDirectory: "/repo/.git" } });

    current().emit("message", { event: "git:reply", id: sent.id, result: "PORCELAIN" });
    assert.equal(await pending, "PORCELAIN");
  });

  it("streams large renderer requests with bounded chunks and worker backpressure", async () => {
    const text = `header\n${"x".repeat(GIT_HOST_STREAM_MAX_BYTES * 2 + 137)}`;
    const payload = {
      descriptor: { gitDirectory: "/repo/.git", workingDirectory: "/repo" },
      relativePosixPath: "large.txt",
      headOid: "a".repeat(40),
      text,
    };
    const pending = host.request("lineDiff", payload);
    await ready();
    await flush();

    const start = await waitForSent(current(), ({ event }) => event === "git:request-start");
    assert.equal(start.op, "lineDiff");
    assert.equal(start.payload.text, "");
    assert.equal(start.streams.length, 1);
    assert.partialDeepStrictEqual(start.streams[0], {
      name: "lineDiff.text",
      path: ["text"],
      kind: "string",
      length: text.length,
    });
    assert.equal(
      current().sent.some(({ event }) => event === "git:request"),
      false,
    );
    assert.equal(payload.text, text);

    let received = 0;
    let sequence = 0;
    while (received < text.length) {
      const chunk = await waitForSent(
        current(),
        (message) => message.event === "git:request-chunk" && message.sequence === sequence,
      );
      assert.equal(chunk.offset, received);
      assert.ok(v8.serialize(chunk.items).byteLength <= GIT_HOST_STREAM_MAX_BYTES);
      assert.equal(
        current().sent.some(
          (message) => message.event === "git:request-chunk" && message.sequence === sequence + 1,
        ),
        false,
      );
      received += chunk.items.length;
      current().emit("message", {
        event: "git:request-chunk-ack",
        id: start.id,
        sequence,
      });
      sequence++;
    }
    await waitForSent(current(), ({ event }) => event === "git:request-end");
    assert.ok(sequence > 1);

    current().emit("message", { event: "git:reply", id: start.id, result: ["complete"] });
    assert.deepEqual(await pending, ["complete"]);
  });

  it("cancels and cleans up a partially streamed renderer request", async () => {
    const controller = new AbortController();
    const pending = host.request(
      "exec",
      {
        workingDirectory: "/repo",
        args: ["hash-object", "--stdin"],
        options: { stdin: Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 2, 0xab) },
      },
      { signal: controller.signal },
    );
    await ready();
    await flush();
    const start = await waitForSent(current(), ({ event }) => event === "git:request-start");
    await waitForSent(current(), ({ event }) => event === "git:request-chunk");

    controller.abort();
    await assert.rejects(
      pending,
      (error) => error instanceof Error && /aborted/.test(error.message),
    );
    assert.ok(
      current().sent.some((message) =>
        isDeepStrictEqual(message, { event: "git:cancel", id: start.id }),
      ),
    );
    await nextImmediate();
    assert.equal(
      current().sent.some(({ event }) => event === "git:request-end"),
      false,
    );
    assert.equal(host.pending.size, 0);
  });

  it("retires a worker that acknowledges an outbound request out of order", async () => {
    const pending = host.request("lineDiff", {
      text: "x".repeat(GIT_HOST_STREAM_MAX_BYTES),
    });
    await ready();
    await flush();
    const start = await waitForSent(current(), ({ event }) => event === "git:request-start");
    await waitForSent(current(), ({ event }) => event === "git:request-chunk");

    current().emit("message", {
      event: "git:request-chunk-ack",
      id: start.id,
      sequence: 99,
    });

    await assert.rejects(pending, { code: "ERR_GIT_HOST_PROTOCOL", retriable: false });
    assert.equal(current().killed, true);
  });

  it("rejects instead of hanging when request-end fails asynchronously", async () => {
    const pending = host.request("lineDiff", {
      text: "x".repeat(Math.floor(GIT_HOST_STREAM_MAX_BYTES / 4)),
    });
    await ready();
    await flush();
    const child = current();
    const start = await waitForSent(child, ({ event }) => event === "git:request-start");
    const chunk = await waitForSent(child, ({ event }) => event === "git:request-chunk");
    const send = child.send.bind(child);
    child.send = (message, callback) => {
      send(message);
      if (message.event === "git:request-end") {
        setImmediate(() => callback?.(new Error("request-end IPC failed")));
      }
    };
    child.emit("message", {
      event: "git:request-chunk-ack",
      id: start.id,
      sequence: chunk.sequence,
    });

    await assert.rejects(pending, /exited before the request completed/);
    assert.equal(child.killed, true);
  });

  it("rejects reply-start received before request streaming completes", async () => {
    const pending = host.request("lineDiff", {
      text: "x".repeat(GIT_HOST_STREAM_MAX_BYTES),
    });
    await ready();
    await flush();
    const start = await waitForSent(current(), ({ event }) => event === "git:request-start");

    current().emit("message", {
      event: "git:reply-start",
      id: start.id,
      result: [],
      streams: [{ name: "result", path: [], kind: "array", length: 1 }],
    });

    await assert.rejects(pending, { code: "ERR_GIT_HOST_PROTOCOL", retriable: false });
    assert.equal(current().killed, true);
  });

  it("revives a reply error with its code/exitCode/stderr", async () => {
    const pending = host.request("diff", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply",
      id,
      error: { message: "boom", code: "ERR_X", exitCode: 1, stderr: "bad" },
    });

    let error;
    try {
      await pending;
    } catch (e) {
      error = e;
    }
    assert.equal(error.message, "boom");
    assert.equal(error.code, "ERR_X");
    assert.equal(error.exitCode, 1);
    assert.equal(error.stderr, "bad");
  });

  it("assembles chunked snapshots and applies backpressure between renderer turns", async (t) => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    const result = {
      status: { fingerprint: "status", unchanged: false, value: { files: [] } },
      refs: {
        fingerprint: "refs",
        unchanged: false,
        value: { branches: [], remoteBranches: [], tags: [], remotes: [], worktrees: [] },
      },
    };

    current().emit("message", {
      event: "git:reply-start",
      id,
      result,
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 2,
        },
        {
          name: "refs.branches",
          path: ["refs", "value", "branches"],
          kind: "array",
          length: 1,
        },
      ],
    });
    current().emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 0,
      stream: "status.files",
      offset: 0,
      items: [{ path: "a.txt" }, { path: "b.txt" }],
    });

    assert.deepEqual(
      current().sent.filter(({ event }) => event === "git:chunk-ack"),
      [],
    );
    await nextImmediate();
    assert.deepEqual(
      current().sent.filter(({ event }) => event === "git:chunk-ack"),
      [{ event: "git:chunk-ack", id, sequence: 0 }],
    );

    current().emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 1,
      stream: "refs.branches",
      offset: 0,
      items: [{ name: "main" }],
    });
    await nextImmediate();

    const settled = t.mock.fn();
    pending.then(settled);
    current().emit("message", { event: "git:reply-end", id });
    await flush();
    assert.equal(settled.mock.callCount(), 0);
    await nextImmediate();

    assert.equal(await pending, result);
    assert.deepEqual(result.status.value.files, [{ path: "a.txt" }, { path: "b.txt" }]);
    assert.deepEqual(result.refs.value.branches, [{ name: "main" }]);
    assert.ok(
      settled.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [result]),
      ),
    );
  });

  it("drops a streamed accumulator but ACKs its in-pipe chunk after cancellation", async () => {
    const controller = new AbortController();
    const pending = host.request(
      "snapshot",
      { descriptor: { gitDirectory: "/repo/.git" } },
      { signal: controller.signal },
    );
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply-start",
      id,
      result: {
        status: { fingerprint: "status", unchanged: false, value: { files: [] } },
      },
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 1,
        },
      ],
    });
    current().emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 0,
      stream: "status.files",
      offset: 0,
      items: [{ path: "late.txt" }],
    });

    controller.abort();
    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.name, "AbortError");
    assert.ok(
      current().sent.some((message) => isDeepStrictEqual(message, { event: "git:cancel", id })),
    );

    await nextImmediate();
    assert.ok(
      current().sent.some((message) =>
        isDeepStrictEqual(message, { event: "git:chunk-ack", id, sequence: 0 }),
      ),
    );
    current().emit("message", { event: "git:reply-end", id });
    assert.equal(host.pending.size, 0);
  });

  it("does not send a delayed stream ACK to a replacement worker after termination", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const retiredChild = current();
    const { id } = retiredChild.sent[0];
    retiredChild.emit("message", {
      event: "git:reply-start",
      id,
      result: {
        status: { fingerprint: "status", unchanged: false, value: { files: [] } },
      },
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 1,
        },
      ],
    });
    retiredChild.emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 0,
      stream: "status.files",
      offset: 0,
      items: [{ path: "retired.txt" }],
    });

    host.terminate();
    await assert.rejects(pending);
    const replacement = host.request("snapshot", {
      descriptor: { gitDirectory: "/replacement/.git" },
    });
    await ready();
    await flush();
    await nextImmediate();
    assert.deepEqual(
      current().sent.filter(({ event }) => event === "git:chunk-ack"),
      [],
    );

    const replacementRequest = current().sent.find(({ event }) => event === "git:request");
    current().emit("message", {
      event: "git:reply",
      id: replacementRequest.id,
      result: "replacement",
    });
    assert.equal(await replacement, "replacement");
  });

  it("rejects an incomplete streamed reply as a protocol error", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply-start",
      id,
      result: {
        status: { fingerprint: "status", unchanged: false, value: { files: [] } },
      },
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 2,
        },
      ],
    });
    current().emit("message", { event: "git:reply-end", id });

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_PROTOCOL");
    assert.equal(error.retriable, false);
    assert.ok(
      current().sent.some((message) => isDeepStrictEqual(message, { event: "git:cancel", id })),
    );
  });

  it("rejects a nonempty stream skeleton", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply-start",
      id,
      result: {
        status: {
          fingerprint: "status",
          unchanged: false,
          value: { files: [{ path: "already-present.txt" }] },
        },
      },
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 1,
        },
      ],
    });

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_PROTOCOL");
  });

  it("retires the worker after a malformed stream chunk", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply-start",
      id,
      result: {
        status: { fingerprint: "status", unchanged: false, value: { files: [] } },
      },
      streams: [
        {
          name: "status.files",
          path: ["status", "value", "files"],
          kind: "array",
          length: 1,
        },
      ],
    });
    current().emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 0,
      stream: "status.files",
      offset: 1,
      items: [{ path: "wrong-offset.txt" }],
    });

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_PROTOCOL");
    await nextImmediate();
    assert.ok(
      children[0].sent.some((message) => isDeepStrictEqual(message, { event: "git:cancel", id })),
    );
    assert.equal(children[0].killed, true);
    assert.ok(
      !children[0].sent.some((message) =>
        isDeepStrictEqual(message, { event: "git:chunk-ack", id, sequence: 0 }),
      ),
    );
  });

  it("revives an exec GitOperationError with its command and stdout", async () => {
    const pending = host.request("exec", {
      workingDirectory: "/repo",
      args: ["checkout", "missing"],
    });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", {
      event: "git:reply",
      id,
      error: {
        message: "Git checkout failed",
        name: "GitOperationError",
        code: "ERR_GIT_COMMAND_FAILED",
        command: "checkout",
        exitCode: 1,
        stdout: "partial",
        stderr: "bad ref",
      },
    });

    let error;
    try {
      await pending;
    } catch (e) {
      error = e;
    }
    assert.equal(error.name, "GitOperationError");
    assert.equal(error.command, "checkout");
    assert.equal(error.stdout, "partial");
    assert.equal(error.exitCode, 1);
    assert.equal(error.stderr, "bad ref");
  });

  it("rejects pending requests with a retriable error on crash and re-forks on the next request", async () => {
    const first = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();

    current().emit("exit");
    let error;
    try {
      await first;
    } catch (e) {
      error = e;
    }
    assert.equal(error.code, "ERR_GIT_HOST_RESTART");
    assert.equal(error.retriable, true);

    const second = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    assert.equal(children.length, 2);
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "OK" });
    assert.equal(await second, "OK");
  });

  for (const [operation, payload] of [
    [
      "operation",
      { name: "commit", args: ["Subject"], descriptor: { gitDirectory: "/repo/.git" } },
    ],
    [
      "execRepository",
      { args: ["commit", "-m", "Subject"], descriptor: { gitDirectory: "/repo/.git" } },
    ],
    ["exec", { args: ["push", "origin", "main"] }],
    ["initialize", { directoryPath: "/repo" }],
    ["clone", { remoteUrl: "https://example.com/repo.git", destinationPath: "/repo" }],
  ]) {
    it(`reports an unknown ${operation} write outcome after a dispatched request loses its worker`, async () => {
      const pending = host.request(operation, payload).catch((error) => error);
      await ready();
      await waitForSent(current(), (message) => message.event === "git:request");
      current().emit("exit");
      assert.partialDeepStrictEqual(
        { ...(await pending) },
        {
          code: "ERR_GIT_HOST_RESTART",
          outcome: "unknown",
          retriable: false,
          operation,
        },
      );
    });
  }

  it("allows retrying a write whose worker never became ready", async () => {
    const pending = host
      .request("operation", { name: "commit", args: ["Subject"] })
      .catch((error) => error);
    current().emit("exit");
    assert.partialDeepStrictEqual(
      { ...(await pending) },
      {
        code: "ERR_GIT_HOST_RESTART",
        outcome: "not-started",
        retriable: true,
      },
    );
  });

  it("keeps explicitly read-only raw requests retriable after a worker crash", async () => {
    const pending = host
      .request("operation", {
        name: "executeGit",
        args: [["status"], { readOnly: true }],
      })
      .catch((error) => error);
    await ready();
    await waitForSent(current(), (message) => message.event === "git:request");
    current().emit("exit");
    assert.partialDeepStrictEqual(
      { ...(await pending) },
      { code: "ERR_GIT_HOST_RESTART", retriable: true },
    );
  });

  it("kills a still-live worker after an IPC error", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();
    const failedChild = current();

    failedChild.emit("error", new Error("IPC failed"));

    await assert.rejects(pending, /exited/);
    assert.equal(failedChild.killed, true);
    const replacement = host.request("snapshot", {
      descriptor: { gitDirectory: "/replacement/.git" },
    });
    assert.equal(children.length, 2);
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "OK" });
    assert.equal(await replacement, "OK");
  });

  it("settles pending reads when a live worker disconnects without exiting", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    const failure = pending.catch((error) => error);
    await ready();
    await flush();
    const disconnectedChild = current();

    disconnectedChild.connected = false;
    disconnectedChild.emit("disconnect");
    await flush();

    assert.equal(host.pending.size, 0);
    assert.equal(disconnectedChild.killed, true);
    assert.equal(host.child, null);
    host.terminate();
    assert.partialDeepStrictEqual(
      { ...(await failure) },
      { code: "ERR_GIT_HOST_RESTART", retriable: true },
    );

    const replacement = host.request("exec", { args: ["--version"], options: { readOnly: true } });
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "recovered" });
    assert.equal(await replacement, "recovered");
  });

  it("retires the worker when a plain request send fails asynchronously", async () => {
    const started = host.ensureStarted();
    await ready();
    await started;
    const failedChild = current();
    failedChild.send = (message, callback) => {
      failedChild.sent.push(message);
      setImmediate(() => callback?.(new Error("IPC write failed")));
    };
    const failure = host
      .request("exec", { args: ["--version"], options: { readOnly: true } })
      .catch((error) => error);
    await nextImmediate();
    await nextImmediate();

    assert.equal(host.pending.size, 0);
    assert.equal(failedChild.killed, true);
    host.terminate();
    assert.partialDeepStrictEqual(
      { ...(await failure) },
      { code: "ERR_GIT_HOST_RESTART", retriable: true },
    );
  });

  it("rejects other pending reads when a cancellation send fails asynchronously", async () => {
    const controller = new AbortController();
    const cancelled = host
      .request("snapshot", {}, { signal: controller.signal })
      .catch((error) => error);
    const other = host
      .request("exec", { args: ["--version"], options: { readOnly: true } })
      .catch((error) => error);
    await ready();
    await flush();
    const failedChild = current();
    const send = failedChild.send.bind(failedChild);
    failedChild.send = (message, callback) => {
      send(message);
      if (message.event === "git:cancel") {
        setImmediate(() => callback?.(new Error("cancel IPC write failed")));
      }
    };

    controller.abort();
    await nextImmediate();
    await nextImmediate();

    assert.equal((await cancelled).name, "AbortError");
    assert.equal(host.pending.size, 0);
    assert.equal(failedChild.killed, true);
    host.terminate();
    assert.equal((await other).code, "ERR_GIT_HOST_RESTART");
  });

  it("retires the worker when a streamed reply ACK fails asynchronously", async () => {
    const failure = host.request("readObjects", {}).catch((error) => error);
    await ready();
    await flush();
    const failedChild = current();
    const { id } = failedChild.sent[0];
    const send = failedChild.send.bind(failedChild);
    failedChild.send = (message, callback) => {
      send(message);
      if (message.event === "git:chunk-ack") {
        setImmediate(() => callback?.(new Error("chunk ACK IPC write failed")));
      }
    };
    failedChild.emit("message", {
      event: "git:reply-start",
      id,
      result: [{ content: null }],
      streams: [
        {
          name: "readObjects.0.content",
          path: [0, "content"],
          kind: "buffer",
          length: 1,
        },
      ],
    });
    failedChild.emit("message", {
      event: "git:reply-chunk",
      id,
      sequence: 0,
      stream: "readObjects.0.content",
      offset: 0,
      items: Buffer.from("x"),
    });
    await nextImmediate();
    await nextImmediate();

    assert.equal(host.pending.size, 0);
    assert.equal(failedChild.killed, true);
    host.terminate();
    assert.equal((await failure).code, "ERR_GIT_HOST_RESTART");
  });

  it("ignores a retired child's delayed send error after a replacement starts", async () => {
    const first = host
      .request("exec", { args: ["--version"], options: { readOnly: true } })
      .catch((error) => error);
    const retiredChild = current();
    let finishSend;
    retiredChild.send = (message, callback) => {
      retiredChild.sent.push(message);
      finishSend = callback;
    };
    await ready();
    await flush();
    retiredChild.emit("exit");
    assert.equal((await first).code, "ERR_GIT_HOST_RESTART");

    const replacement = host.request("exec", { args: ["--version"], options: { readOnly: true } });
    await ready();
    await flush();
    finishSend?.(new Error("late IPC write failure"));

    assert.equal(host.child, current());
    assert.equal(current().killed, false);
    assert.equal(host.pending.size, 1);
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "still running" });
    assert.equal(await replacement, "still running");
  });

  it("retries startup after a synchronous fork failure", async () => {
    const forkFailure = Object.assign(new Error("temporary process limit"), { code: "EAGAIN" });
    fork = () => {
      throw forkFailure;
    };
    await assert.rejects(
      host.request("exec", { args: ["--version"], options: { readOnly: true } }),
      { code: "ERR_GIT_HOST_RESTART", retriable: true },
    );
    assert.equal(host.readyPromise, null);

    fork = () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    };
    const recovered = host.request("exec", { args: ["--version"], options: { readOnly: true } });
    await flush();
    assert.equal(children.length, 1);
    if (children.length === 0) {
      await recovered.catch(() => {});
      return;
    }
    await ready();
    await flush();
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "recovered" });
    assert.equal(await recovered, "recovered");
  });

  it("rejects a request when reset interrupts the ready handshake", async () => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    assert.equal(children.length, 1);

    host.terminate();

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_RESTART");
    assert.equal(error.retriable, true);
    assert.equal(current().killed, true);
  });

  it("never sends a resumed old request to a replacement worker before readiness", async () => {
    const failure = host.request("exec", { args: ["old"] }).catch((error) => error);
    await ready();
    host.terminate();
    const replacement = host.request("exec", { args: ["new"] });
    await flush();

    assert.equal(children.length, 2);
    assert.deepEqual(current().sent, []);
    assert.equal(host.pending.size, 0);
    await ready();
    await flush();
    // Reply to anything the broken transport sent so a failed regression can
    // finish without leaving either request or the Jasmine harness hanging.
    for (const { id, payload } of current().sent) {
      current().emit("message", { event: "git:reply", id, result: payload.args[0] });
    }
    assert.equal((await failure).code, "ERR_GIT_HOST_RESTART");
    assert.equal(await replacement, "new");
  });

  it("bounds a never-ready worker and allows the next request to recover", async (t) => {
    const timers = [];
    t.mock.method(Timers, "setTimeout", (callback, delay) => {
      const timer = { callback, delay };
      timers.push(timer);
      return timer;
    });
    const clearTimeout = t.mock.method(Timers, "clearTimeout", () => {});
    const failure = host.request("exec", { args: ["old"] }).catch((error) => error);
    const stalledChild = current();

    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 30_000);
    timers[0].callback();
    const error = await failure;
    assert.equal(error.code, "ERR_GIT_HOST_RESTART");
    assert.equal(error.retriable, true);
    assert.equal(stalledChild.killed, true);
    assert.equal(host.readyPromise, null);
    assert.equal(host.startupTimeout, null);
    assert.ok(
      clearTimeout.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [timers[0]]),
      ),
    );

    const replacement = host.request("exec", { args: ["new"] });
    await ready();
    await flush();
    // Even a previously queued timeout callback belongs to its old worker.
    timers[0].callback();
    assert.equal(current().killed, false);
    const { id } = current().sent[0];
    current().emit("message", { event: "git:reply", id, result: "recovered" });
    assert.equal(await replacement, "recovered");
  });

  it("clears the startup deadline on readiness, exit and reset", async (t) => {
    const timers = [];
    t.mock.method(Timers, "setTimeout", (callback) => {
      const timer = { callback };
      timers.push(timer);
      return timer;
    });
    const clearTimeout = t.mock.method(Timers, "clearTimeout", () => {});
    let started = host.ensureStarted();
    await ready();
    await started;
    assert.ok(
      clearTimeout.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [timers[0]]),
      ),
    );
    assert.equal(host.startupTimeout, null);

    host.terminate();
    started = host.ensureStarted().catch((error) => error);
    current().emit("exit");
    assert.equal((await started).code, "ERR_GIT_HOST_RESTART");
    assert.ok(
      clearTimeout.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [timers[1]]),
      ),
    );
    assert.equal(host.startupTimeout, null);

    started = host.ensureStarted().catch((error) => error);
    host.terminate();
    assert.equal((await started).code, "ERR_GIT_HOST_RESTART");
    assert.ok(
      clearTimeout.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [timers[2]]),
      ),
    );
    assert.equal(host.startupTimeout, null);
  });

  it("abandons requests instead of rejecting them while the window is unloading", async (t) => {
    // A reload tears the environment down without deactivating packages first,
    // so requests are still in flight when `unloadEditorWindow` resets the
    // host. Rejecting them there only lands as "Uncaught (in promise)" noise in
    // a context that is already gone.
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();

    const settled = t.mock.fn();
    pending.then(settled, settled);

    lumine.unloading = true;
    try {
      host.terminate();
      await flush();
      assert.equal(settled.mock.callCount(), 0);

      // A request started during unload is abandoned too, without forking.
      host
        .request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } })
        .then(settled, settled);
      await flush();
      assert.equal(settled.mock.callCount(), 0);
      assert.equal(children.length, 1);
    } finally {
      lumine.unloading = false;
    }
  });

  it("abandons pending requests when the worker exits while the window is unloading", async (t) => {
    const pending = host.request("snapshot", { descriptor: { gitDirectory: "/repo/.git" } });
    await ready();
    await flush();

    const settled = t.mock.fn();
    pending.then(settled, settled);

    lumine.unloading = true;
    try {
      current().emit("exit");
      await flush();
      assert.equal(settled.mock.callCount(), 0);
    } finally {
      lumine.unloading = false;
    }
  });

  it("translates an AbortSignal into a cancel and rejects locally with AbortError", async () => {
    const controller = new AbortController();
    const pending = host.request(
      "blame",
      { workingDirectory: "/repo" },
      { signal: controller.signal },
    );
    await ready();
    await flush();
    const request = current().sent[0];

    controller.abort();

    const cancel = current().sent.find((message) => message.event === "git:cancel");
    assert.ok(cancel);
    assert.equal(cancel.id, request.id);

    let error;
    try {
      await pending;
    } catch (e) {
      error = e;
    }
    assert.equal(error.name, "AbortError");
  });

  it("does not dispatch a request aborted while the worker is starting", async () => {
    const controller = new AbortController();
    const pending = host.request(
      "blame",
      { descriptor: { gitDirectory: "/repo/.git" } },
      { signal: controller.signal },
    );

    controller.abort();
    await ready();

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.name, "AbortError");
    assert.deepEqual(current().sent, []);
  });

  it("cancels a read while the ready handshake remains stalled", async (t) => {
    const controller = new AbortController();
    const failure = host
      .request("snapshot", {}, { signal: controller.signal })
      .catch((error) => error);
    const settled = t.mock.fn();
    failure.then(settled);

    controller.abort();
    await flush();

    assert.notEqual(settled.mock.callCount(), 0);
    assert.equal(host.pending.size, 0);
    assert.deepEqual(current().sent, []);
    await ready();
    const error = await failure;
    assert.equal(error.name, "AbortError");
    assert.equal(error.code, "ABORT_ERR");
  });

  it("cancels just one caller while the previous worker is still retiring", async (t) => {
    const startup = host.ensureStarted();
    await ready();
    await startup;
    const retiring = current();
    retiring.disconnect = t.mock.fn();
    host.terminate();
    const controller = new AbortController();
    const failure = t.mock.fn();
    const cancelled = host.request("snapshot", {}, { signal: controller.signal }).catch(failure);
    const surviving = host.request("snapshot", {});
    try {
      controller.abort(new Error("caller stopped"));
      await flush();
      assert.equal(failure.mock.callCount(), 1);
      assert.equal(failure.mock.calls.at(0).arguments[0].code, "ABORT_ERR");
      assert.equal(children.length, 1);
      assert.equal(retiring.killed, false);
    } finally {
      retiring.emit("exit", 0);
    }

    await ready();
    await flush();
    assert.equal(children.length, 2);
    assert.equal(current().sent.length, 1);
    const [{ id }] = current().sent;
    current().emit("message", { event: "git:reply", id, result: "snapshot" });
    assert.equal(await surviving, "snapshot");
    await cancelled;
  });

  it("rejects a mismatched worker protocol before dispatching", async () => {
    const pending = host.request("exec", { workingDirectory: "/repo", args: ["status"] });
    current().emit("message", { event: "git:ready", protocolVersion: 999 });

    let error;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_PROTOCOL");
    assert.equal(error.retriable, false);
    assert.deepEqual(current().sent, []);
    assert.equal(current().killed, true);
  });

  it("rejects unknown protocol operations without starting a worker", async () => {
    await assert.rejects(
      host.request("obsolete", {}),
      (error) => error instanceof Error && error.message === "Unknown git-host op: obsolete",
    );
    assert.equal(children.length, 0);
  });

  it("rejects immediately for an already-aborted signal without forking", async () => {
    const controller = new AbortController();
    controller.abort();
    let error;
    try {
      await host.request(
        "snapshot",
        { descriptor: { gitDirectory: "/repo/.git" } },
        { signal: controller.signal },
      );
    } catch (e) {
      error = e;
    }
    assert.equal(error.name, "AbortError");
    assert.equal(children.length, 0);
  });
});
