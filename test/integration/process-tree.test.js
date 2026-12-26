const { mock, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const net = require("node:net");
const { terminateOwnedProcess, terminateWindowsProcessTree } = require("../../src/process-tree");

const windows = process.platform === "win32";

function standIn(pid = 4321) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: mock.fn(() => true),
  });
}

describe("Owned process termination", () => {
  it("joins the same request and allows urgent shutdown to end its grace period", async () => {
    const child = standIn();
    child.kill.mock.mockImplementation((signal) => {
      child.signalCode = signal;
      child.emit("exit", null, signal);
      return true;
    });

    const graceful = terminateOwnedProcess(child, { graceMs: 2000 });
    assert.equal(child.kill.mock.callCount(), 0);
    assert.equal(terminateOwnedProcess(child), graceful);
    assert.deepEqual(
      child.kill.mock.calls.map((call) => call.arguments),
      [["SIGKILL"]],
    );
    assert.deepEqual(await graceful, { exited: true, verified: true, error: null });
    assert.equal(terminateOwnedProcess(child), graceful);
    assert.equal(child.listenerCount("exit"), 0);
    assert.equal(child.listenerCount("close"), 0);
    assert.equal(child.listenerCount("error"), 0);
  });

  it("does not reuse child-only evidence for a request about its descendants", async () => {
    const child = standIn();
    child.exitCode = 0;
    assert.equal((await terminateOwnedProcess(child)).verified, true);

    const result = await terminateOwnedProcess(child, { scope: windows ? "tree" : "group" });
    assert.equal(result.exited, true);
    assert.equal(result.verified, false);
    assert.match(result.error.message, /uses 'child' scope/);
    assert.equal(child.kill.mock.callCount(), 0);
  });

  it("can use later evidence of exit after an earlier deadline", async () => {
    const child = standIn();
    const pending = terminateOwnedProcess(child, { timeoutMs: 25 });
    const timedOut = await pending;
    assert.equal(timedOut.exited, false);
    assert.equal(timedOut.verified, false);

    child.signalCode = "SIGKILL";
    const confirmed = terminateOwnedProcess(child);
    assert.deepEqual(await confirmed, { exited: true, verified: true, error: null });
    assert.equal(terminateOwnedProcess(child), confirmed);
    assert.deepEqual(
      child.kill.mock.calls.map((call) => call.arguments),
      [["SIGKILL"]],
    );
  });

  it("settles with the original spawn error if no child was created", async () => {
    const child = standIn();
    child.pid = undefined;
    child.kill.mock.mockImplementation(() => false);
    const stopped = terminateOwnedProcess(child);
    const error = Object.assign(new Error("Missing executable"), { code: "ENOENT" });
    child.emit("error", error);
    child.emit("close", -2, null);
    assert.deepEqual(await stopped, { exited: false, verified: true, error });
  });

  it("checks an explicitly owned group after the leader's exit", async (t) => {
    const child = standIn();
    child.exitCode = 0;
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...original, value: "linux" });
    const kill = t.mock.method(process, "kill", (_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("Group has exited"), { code: "ESRCH" });
      return true;
    });
    try {
      assert.deepEqual(await terminateOwnedProcess(child, { scope: "group" }), {
        exited: true,
        verified: true,
        error: null,
      });
      assert.deepEqual(
        kill.mock.calls.map((call) => call.arguments),
        [
          [-4321, "SIGKILL"],
          [-4321, 0],
        ],
      );
      assert.equal(child.kill.mock.callCount(), 0);
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  for (const disappears of [true, false]) {
    it(`treats a Darwin group EPERM as ${disappears ? "transient only after ESRCH" : "unconfirmed at the deadline"}`, async (t) => {
      const child = standIn();
      child.exitCode = 0;
      const originalError = Object.assign(new Error("Group could not be signaled"), {
        code: "EPERM",
      });
      let probes = 0;
      const kill = t.mock.method(process, "kill", (_pid, signal) => {
        if (signal === "SIGKILL") throw originalError;
        if (disappears && ++probes === 2)
          throw Object.assign(new Error("Group has exited"), { code: "ESRCH" });
        throw Object.assign(new Error("Group status could not be read"), { code: "EPERM" });
      });

      const original = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { ...original, value: "darwin" });
      let pending;
      try {
        pending = terminateOwnedProcess(child, {
          scope: "group",
          timeoutMs: disappears ? 1000 : 25,
        });
      } finally {
        Object.defineProperty(process, "platform", original);
      }

      const result = await pending;
      assert.equal(result.exited, true);
      assert.equal(result.verified, disappears);
      assert.equal(result.error, disappears ? null : originalError);
      assert.deepEqual(kill.mock.calls[0].arguments, [-4321, "SIGKILL"]);
      const probesAfterKill = kill.mock.calls.map((call) => call.arguments).slice(1);
      assert.ok(probesAfterKill.length > 0);
      assert.equal(
        probesAfterKill.every(([pid, signal]) => pid === -4321 && signal === 0),
        true,
      );
      assert.equal(child.kill.mock.callCount(), 0);
    });
  }

  it(
    "retires an actual child tree and frees its descendant's socket",
    { timeout: 15000 },
    async () => {
      const descendant = `
      const { createServer } = require('node:net');
      const server = createServer((socket) => {
        socket.end();
        server.close();
      });
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));
      setTimeout(() => server.close(), 12000).unref();
    `;
      const leader = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
        stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
      });
      process.on('SIGTERM', () => {
        if (child.exitCode != null || child.signalCode != null) process.exit(0);
        else child.once('exit', () => process.exit(0));
      });
      setTimeout(() => process.exit(0), 12000).unref();
    `;
      const child = childProcess.spawn(process.execPath, ["-e", leader], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        detached: !windows,
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
      });
      const closed = once(child, "close");
      const options = windows
        ? { scope: "tree" }
        : { scope: "group", initialSignal: "SIGTERM", graceMs: 1500 };
      let port;
      let portReleased = false;
      try {
        // The descendant publishes a single line after its socket is bound.
        child.stdout.setEncoding("utf8");
        const [address] = await once(child.stdout, "data");
        port = Number(address.trim());
        assert.ok(port > 0);
        const stopped = terminateOwnedProcess(child, options);
        assert.equal(terminateOwnedProcess(child, options), stopped);
        assert.deepEqual(await stopped, { exited: true, verified: true, error: null });
        await closed;

        const server = net.createServer();
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
        await new Promise((resolve) => server.close(resolve));
        portReleased = true;
      } finally {
        if (port && !portReleased) {
          // If a regression leaves the descendant alive, retire the test socket.
          const socket = net.createConnection(port, "127.0.0.1");
          socket.on("error", () => {});
          socket.on("connect", () => socket.end());
        }
        await terminateOwnedProcess(child, options);
      }
    },
  );
});

if (windows) {
  describe("Windows process tree termination", () => {
    it("declines to signal the tree leader ahead of taskkill", async (t) => {
      const child = standIn();
      const spawn = t.mock.method(childProcess, "spawn", () => {});
      const result = await terminateOwnedProcess(child, {
        scope: "tree",
        initialSignal: "SIGTERM",
      });
      assert.equal(result.verified, false);
      assert.ok(result.error instanceof TypeError);
      assert.equal(child.kill.mock.callCount(), 0);
      assert.equal(spawn.mock.callCount(), 0);
    });

    it("bounds the owned taskkill helper and reports its timeout once", async (t) => {
      const helper = standIn();
      helper.kill.mock.mockImplementation(() => {
        helper.signalCode = "SIGKILL";
        helper.emit("close", null, "SIGKILL");
        return true;
      });
      t.mock.method(childProcess, "spawn", () => helper);
      const done = Promise.withResolvers();
      const complete = t.mock.fn(done.resolve);
      assert.equal(terminateWindowsProcessTree(4321, complete, { timeoutMs: 25 }), helper);

      const result = await done.promise;
      assert.equal(result.error.code, "ETIMEDOUT");
      assert.deepEqual(
        helper.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
      assert.equal(complete.mock.callCount(), 1);
    });

    it("reports leader exit without claiming a tree sweep that never started", async (t) => {
      const child = standIn();
      const spawn = t.mock.method(childProcess, "spawn", () => {});
      const stop = terminateOwnedProcess(child, { scope: "tree", graceMs: 1000 });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      assert.deepEqual(await stop, { exited: true, verified: false, error: null });
      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(child.kill.mock.callCount(), 0);
    });

    it("lets a successful sweep close the leader before using the fallback handle", async (t) => {
      const helper = standIn();
      const child = standIn();
      t.mock.method(childProcess, "spawn", () => helper);
      child.kill.mock.mockImplementation(() => {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        return true;
      });

      const stopped = terminateOwnedProcess(child, { scope: "tree", timeoutMs: 25 });
      helper.emit("close", 0, null);
      await Promise.resolve();
      assert.equal(child.kill.mock.callCount(), 0);
      assert.deepEqual(await stopped, { exited: true, verified: true, error: null });
      assert.deepEqual(
        child.kill.mock.calls.map((call) => call.arguments),
        [["SIGKILL"]],
      );
    });
  });
}
