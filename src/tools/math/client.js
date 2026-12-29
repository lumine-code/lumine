"use strict";

const { randomUUID } = require("node:crypto");

function createWorker() {
  const entry = require.resolve("./worker");
  if (process.type !== "renderer") {
    const { Worker } = require("node:worker_threads");
    return { worker: new Worker(entry) };
  }

  const source = `require(${JSON.stringify(entry)}).connect(self);`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium worker in Electron.
    return { worker: new globalThis.Worker(url), release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

// One conversion in flight. Keeping the rest on this side of the transport
// lets an edited document withdraw queued work before it is even cloned.
class MathWorkerClient {
  constructor({ start = createWorker, startupMs = 30000, timeoutMs = 30000 } = {}) {
    this.start = start;
    this.startupMs = startupMs;
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.queue = new Set();
    this.active = null;
    this.record = null;
    this.closed = false;
  }

  request(type, payload, { signal, sessionId, inlineBreaks = false } = {}) {
    if (this.closed) return Promise.reject(new Error("Math renderer was disposed"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (type === "warm" && this.record?.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const job = {
        message: { id: ++this.nextId, type, payload, sessionId, inlineBreaks },
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener("abort", cancel),
      };
      const cancel = () => this.cancel(job, signal.reason);
      this.queue.add(job);
      signal?.addEventListener("abort", cancel, { once: true });
      this.pump();
    });
  }

  cancel(job, reason) {
    if (job.cancelled) return;
    if (!this.queue.delete(job) && job !== this.active) return;
    job.cancelled = true;
    job.cleanup();
    job.reject(reason);
    // Keep an active slot until acknowledgement. Killing the worker here
    // would drop other sessions' macros and reject unrelated conversions.
    if (job === this.active) this.send({ type: "cancel", id: job.message.id });
  }

  disposeSession(sessionId) {
    const reason = new Error("Math session was disposed");
    for (const job of this.queue) {
      if (job.message.sessionId === sessionId) this.cancel(job, reason);
    }
    if (this.active?.message.sessionId === sessionId) this.cancel(this.active, reason);
    if (this.record?.ready) this.send({ type: "dispose", sessionId });
  }

  send(message) {
    try {
      this.record.worker.postMessage(message);
    } catch (error) {
      this.fail(error);
    }
  }

  launch() {
    try {
      const record = (this.record = this.start());
      const { worker } = record;
      const fail = (error) => {
        if (record === this.record) this.fail(error);
      };
      const receive = (data) => {
        if (record === this.record) this.receive(data);
      };
      const unreadable = () => fail(new Error("Cannot read math worker reply"));
      if (worker.on) {
        worker.on("message", receive);
        worker.on("error", fail);
        worker.on("messageerror", unreadable);
        worker.on("exit", () => fail(new Error("Math worker exited")));
      } else {
        worker.onmessage = ({ data }) => receive(data);
        worker.onerror = (event) => {
          event.preventDefault?.();
          fail(new Error(event.message || "Math worker failed"));
        };
        worker.addEventListener("messageerror", unreadable);
      }
      this.timer = setTimeout(
        () => fail(new Error("Math worker startup timed out")),
        this.startupMs,
      );
      this.send({ type: "init", prefix: randomUUID() });
    } catch (error) {
      this.fail(error);
    }
  }

  pump() {
    if (this.closed || this.active || !this.queue.size) return;
    if (!this.record) return this.launch();
    if (!this.record.ready) return;
    for (const job of this.queue) {
      this.queue.delete(job);
      if (job.message.type === "warm") {
        job.cleanup();
        job.resolve();
        continue;
      }
      this.active = job;
      this.record.worker.ref?.();
      this.timer = setTimeout(() => {
        if (this.active === job) this.fail(new Error("Math conversion timed out"));
      }, this.timeoutMs);
      this.send(job.message);
      break;
    }
  }

  receive(reply) {
    if (!this.record.ready) {
      if (reply?.error) return this.fail(new Error(reply.error.message));
      if (reply?.type !== "ready") return this.fail(new Error("Invalid math worker startup"));
      clearTimeout(this.timer);
      this.record.ready = true;
      this.record.worker.unref?.();
      this.pump();
      return;
    }
    const job = this.active;
    if (!job || job.message.id !== reply?.id) return;
    if (!job.cancelled && !reply.error && !Array.isArray(reply.runs))
      return this.fail(new Error("Invalid math worker result"));
    clearTimeout(this.timer);
    this.active = null;
    this.record.worker.unref?.();
    job.cleanup();
    if (!job.cancelled) {
      if (reply.error) {
        const { message, code } = reply.error;
        job.reject(Object.assign(new Error(message), { code }));
      } else job.resolve(reply.runs);
    }
    this.pump();
  }

  fail(error) {
    clearTimeout(this.timer);
    const record = this.record;
    this.record = null;
    if (this.active) this.queue.add(this.active);
    this.active = null;
    for (const job of this.queue) {
      job.cleanup();
      job.reject(error);
    }
    this.queue.clear();
    if (record) {
      try {
        record.worker.terminate();
      } finally {
        record.release?.();
      }
    }
  }

  dispose() {
    this.closed = true;
    this.fail(new Error("Math renderer was disposed"));
  }
}

module.exports = { MathWorkerClient };
