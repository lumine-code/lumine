const childProcess = require("node:child_process");

const REQUEST_TIMEOUT_MS = 60_000;

// The renderer hashes immutable nodes in bounded slices; blocking filesystem
// transactions run here, with one acknowledged batch in flight at a time.
module.exports = class TextSnapshotWriter {
  constructor(databasePath) {
    this.sequence = 0;
    this.requests = new Map();
    this.child = childProcess.fork(require.resolve("./text-snapshot-writer-bootstrap"), [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
      execArgv: [],
      serialization: "advanced",
      silent: true,
      windowsHide: true,
    });
    this.child.on("message", ({ id, error }) => {
      if (!this.requests.has(id)) return;
      if (!error && id === this.closeId) {
        // The close deadline also covers exit after the final acknowledgement.
        this.closeAcknowledged = true;
        if (!this.exited) return;
      }
      this.complete(id, error ? new Error(error) : null);
    });
    this.child.on("error", (error) => this.abort(error));
    this.child.once("disconnect", () => {
      if (!this.closeAcknowledged) this.abort(new Error("Text snapshot writer disconnected"));
    });
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      if (this.closeAcknowledged) this.complete(this.closeId);
      else if (!this.closeId)
        this.fail(new Error(`Text snapshot writer exited (${signal || code})`));
    });
    this.child.stdout?.resume();
    this.child.stderr?.resume();
    this.ready = this.request({ type: "open", databasePath });
  }

  complete(id, error) {
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve();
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
      const timer = setTimeout(
        () => this.abort(new Error("Text snapshot writer exceeded its time limit")),
        REQUEST_TIMEOUT_MS,
      );
      timer.unref?.();
      this.requests.set(id, { resolve, reject, timer });
      try {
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
    if (this.exited || !this.child.pid) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // The worker can exit during termination; keep the original failure.
    }
  }
};
