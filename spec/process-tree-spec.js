const childProcess = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const net = require("node:net");
const { terminateOwnedProcess, terminateWindowsProcessTree } = require("../src/process-tree");

const windows = process.platform === "win32";

function standIn(pid = 4321) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: jasmine.createSpy("kill").and.returnValue(true),
  });
}

describe("Owned process termination", () => {
  it("joins the same request and allows urgent shutdown to end its grace period", async () => {
    const child = standIn();
    child.kill.and.callFake((signal) => {
      child.signalCode = signal;
      child.emit("exit", null, signal);
      return true;
    });

    const graceful = terminateOwnedProcess(child, { graceMs: 2000 });
    expect(child.kill).not.toHaveBeenCalled();
    expect(terminateOwnedProcess(child)).toBe(graceful);
    expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
    expect(await graceful).toEqual({ exited: true, verified: true, error: null });
    expect(terminateOwnedProcess(child)).toBe(graceful);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it("does not reuse child-only evidence for a request about its descendants", async () => {
    const child = standIn();
    child.exitCode = 0;
    expect((await terminateOwnedProcess(child)).verified).toBeTrue();

    const result = await terminateOwnedProcess(child, { scope: windows ? "tree" : "group" });
    expect(result.exited).toBeTrue();
    expect(result.verified).toBeFalse();
    expect(result.error.message).toMatch(/uses 'child' scope/);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("can use later evidence of exit after an earlier deadline", async () => {
    const child = standIn();
    const pending = terminateOwnedProcess(child, { timeoutMs: 25 });
    const timedOut = await pending;
    expect(timedOut.exited).toBeFalse();
    expect(timedOut.verified).toBeFalse();

    child.signalCode = "SIGKILL";
    const confirmed = terminateOwnedProcess(child);
    expect(await confirmed).toEqual({ exited: true, verified: true, error: null });
    expect(terminateOwnedProcess(child)).toBe(confirmed);
    expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
  });

  it("settles with the original spawn error if no child was created", async () => {
    const child = standIn();
    child.pid = undefined;
    child.kill.and.returnValue(false);
    const stopped = terminateOwnedProcess(child);
    const error = Object.assign(new Error("Missing executable"), { code: "ENOENT" });
    child.emit("error", error);
    child.emit("close", -2, null);
    expect(await stopped).toEqual({ exited: false, verified: true, error });
  });

  it("checks an explicitly owned group after the leader's exit", async () => {
    const child = standIn();
    child.exitCode = 0;
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...original, value: "linux" });
    const kill = spyOn(process, "kill").and.callFake((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("Group has exited"), { code: "ESRCH" });
      return true;
    });
    try {
      expect(await terminateOwnedProcess(child, { scope: "group" })).toEqual({
        exited: true,
        verified: true,
        error: null,
      });
      expect(kill.calls.allArgs()).toEqual([
        [-4321, "SIGKILL"],
        [-4321, 0],
      ]);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  for (const disappears of [true, false]) {
    it(`treats a Darwin group EPERM as ${disappears ? "transient only after ESRCH" : "unconfirmed at the deadline"}`, async () => {
      const child = standIn();
      child.exitCode = 0;
      const originalError = Object.assign(new Error("Group could not be signaled"), {
        code: "EPERM",
      });
      let probes = 0;
      const kill = spyOn(process, "kill").and.callFake((_pid, signal) => {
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
      expect(result.exited).toBeTrue();
      expect(result.verified).toBe(disappears);
      expect(result.error).toBe(disappears ? null : originalError);
      expect(kill.calls.first().args).toEqual([-4321, "SIGKILL"]);
      const probesAfterKill = kill.calls.allArgs().slice(1);
      expect(probesAfterKill.length).toBeGreaterThan(0);
      expect(probesAfterKill.every(([pid, signal]) => pid === -4321 && signal === 0)).toBeTrue();
      expect(child.kill).not.toHaveBeenCalled();
    });
  }

  it("retires an actual child tree and frees its descendant's socket", async () => {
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
      expect(port).toBeGreaterThan(0);
      const stopped = terminateOwnedProcess(child, options);
      expect(terminateOwnedProcess(child, options)).toBe(stopped);
      expect(await stopped).toEqual({ exited: true, verified: true, error: null });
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
  }, 15000);
});

if (windows) {
  describe("Windows process tree termination", () => {
    it("declines to signal the tree leader ahead of taskkill", async () => {
      const child = standIn();
      const spawn = spyOn(childProcess, "spawn");
      const result = await terminateOwnedProcess(child, {
        scope: "tree",
        initialSignal: "SIGTERM",
      });
      expect(result.verified).toBeFalse();
      expect(result.error).toEqual(jasmine.any(TypeError));
      expect(child.kill).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("bounds the owned taskkill helper and reports its timeout once", async () => {
      const helper = standIn();
      helper.kill.and.callFake(() => {
        helper.signalCode = "SIGKILL";
        helper.emit("close", null, "SIGKILL");
        return true;
      });
      spyOn(childProcess, "spawn").and.returnValue(helper);
      const done = Promise.withResolvers();
      const complete = jasmine.createSpy("complete").and.callFake(done.resolve);
      expect(terminateWindowsProcessTree(4321, complete, { timeoutMs: 25 })).toBe(helper);

      const result = await done.promise;
      expect(result.error.code).toBe("ETIMEDOUT");
      expect(helper.kill).toHaveBeenCalledOnceWith("SIGKILL");
      expect(complete).toHaveBeenCalledTimes(1);
    });

    it("reports leader exit without claiming a tree sweep that never started", async () => {
      const child = standIn();
      const spawn = spyOn(childProcess, "spawn");
      const stop = terminateOwnedProcess(child, { scope: "tree", graceMs: 1000 });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      expect(await stop).toEqual({ exited: true, verified: false, error: null });
      expect(spawn).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("lets a successful sweep close the leader before using the fallback handle", async () => {
      const helper = standIn();
      const child = standIn();
      spyOn(childProcess, "spawn").and.returnValue(helper);
      child.kill.and.callFake(() => {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, child.signalCode);
        return true;
      });

      const stopped = terminateOwnedProcess(child, { scope: "tree", timeoutMs: 25 });
      helper.emit("close", 0, null);
      await Promise.resolve();
      expect(child.kill).not.toHaveBeenCalled();
      expect(await stopped).toEqual({ exited: true, verified: true, error: null });
      expect(child.kill).toHaveBeenCalledOnceWith("SIGKILL");
    });
  });
}
