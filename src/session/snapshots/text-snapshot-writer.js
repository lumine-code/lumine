"use strict";

const childProcess = require("node:child_process");
const STARTUP_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;

function startThread() {
  if (
    process.platform !== "win32" ||
    process.type !== "renderer" ||
    typeof globalThis.window?.Worker !== "function"
  )
    return null;
  // CreateProcess can stall input on Windows even for an async fork.
  // Use the renderer's Node-enabled worker with its own SQLite connection.
  const path = require.resolve("./text-snapshot-writer-bootstrap");
  const script = "require(" + JSON.stringify(path) + ").connect(self);";
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
  try {
    const worker = new globalThis.window.Worker(url);
    return { worker, release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

// Node batches keep a dedicated connection until the snapshot is complete.
// Small, independent JSON transactions share this transport and release
// their connection before acknowledging each request.
module.exports = class TextSnapshotWriter {
  static forRecords(databasePath) {
    return new this(databasePath, startThread(), "records");
  }

  constructor(databasePath, thread = startThread(), operation = "open") {
    this.sequence = 0;
    this.requests = new Map();
    if (thread) {
      this.thread = thread;
      thread.worker.onmessage = ({ data }) => {
        if (this.thread === thread) this.receive(data);
      };
      thread.worker.onerror = (event) => {
        event.preventDefault?.();
        if (this.thread === thread)
          this.abort(new Error(event.message || "Text snapshot worker failed"));
      };
      thread.worker.onmessageerror = () => {
        if (this.thread === thread)
          this.abort(new Error("Cannot read the text snapshot worker reply"));
      };
    } else this.startProcess();
    this.ready = this.request({ type: operation, databasePath });
  }

  startProcess() {
    this.child = childProcess.fork(require.resolve("./text-snapshot-writer-bootstrap"), [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
      execArgv: [],
      serialization: "advanced",
      silent: true,
      windowsHide: true,
    });
    this.child.on("message", (data) => this.receive(data));
    this.child.on("error", (error) => this.abort(error));
    this.child.once("disconnect", () => {
      if (!this.closeAcknowledged) this.abort(new Error("Text snapshot writer disconnected"));
    });
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      if (this.closeAcknowledged) this.complete(this.closeId);
      else if (!this.closeId)
        this.fail(new Error("Text snapshot writer exited (" + (signal || code) + ")"));
    });
    this.child.stdout?.resume();
    this.child.stderr?.resume();
  }

  receive({ id, error, result, code, errcode, errstr }) {
    if (!this.requests.has(id)) return;
    const failure = error ? new Error(error) : null;
    if (failure) {
      if (code != null) failure.code = code;
      if (errcode != null) failure.errcode = errcode;
      if (errstr != null) failure.errstr = errstr;
      if (this.thread) return this.abort(failure);
    }
    if (id === this.closeId && !error) {
      this.closeAcknowledged = true;
      // The reply follows database.close(). The process transport must
      // also confirm exit before the caller can release its lease.
      if (this.thread) this.stopThread();
      else if (!this.exited) return;
    }
    this.complete(id, failure, result);
  }

  stopThread() {
    const thread = this.thread;
    this.thread = null;
    this.exited = true;
    const { worker } = thread;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    try {
      worker.terminate();
    } finally {
      thread.release();
    }
  }

  complete(id, error, result) {
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const id of this.requests.keys()) this.complete(id, error);
  }

  request(message) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.exited || this.closeId)
      return Promise.reject(new Error("Text snapshot writer is closed"));
    const id = ++this.sequence;
    if (message.type === "close") this.closeId = id;
    return new Promise((resolve, reject) => {
      const startup = message.type === "open" || message.type === "records";
      const timer = setTimeout(
        () =>
          this.abort(
            new Error(
              startup
                ? "Text snapshot worker failed to start"
                : "Text snapshot writer exceeded its time limit",
            ),
          ),
        startup ? STARTUP_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      );
      timer.unref?.();
      this.requests.set(id, { resolve, reject, timer });
      try {
        if (this.thread) this.thread.worker.postMessage({ ...message, id });
        else
          this.child.send({ ...message, id }, (error) => {
            if (error && this.requests.has(id) && !(id === this.closeId && this.closeAcknowledged))
              this.abort(error);
          });
      } catch (error) {
        this.abort(error);
      }
    });
  }

  async write(rows) {
    await this.ready;
    await this.request({ type: "write", rows });
  }

  close() {
    return (this.closing ??= this.ready.then(() => this.request({ type: "close" })));
  }

  abort(error = new Error("Text snapshot writer is closed")) {
    if (this.failure) return;
    this.fail(error);
    if (this.thread) return this.stopThread();
    if (this.exited || !this.child.pid) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // The worker can exit during termination; keep the original failure.
    }
  }
};
