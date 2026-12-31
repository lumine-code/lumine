const { Worker } = require("node:worker_threads");

const STARTUP_MS = 5000;
const EXECUTION_MS = 1000;
const IDLE_MS = 5000;
let idle;
let rendererSource;

function abortError() {
  return Object.assign(new Error("Search was cancelled"), { name: "AbortError" });
}

module.exports = class SearchWorker {
  // A visible regex field can pay startup while the user is still composing
  // the pattern. No text is sent and no work waits behind another scan.
  static prepare() {
    if (idle) return;
    let client;
    try {
      client = new SearchWorker();
    } catch {
      // Speculative startup is optional. A real request retries and reports
      // any launch failure through the usual search error path.
      return;
    }
    const token = Symbol();
    client.preparation = token;
    client.park();
    return {
      dispose() {
        if (idle?.preparation === token) idle.dispose();
      },
    };
  }

  // Only clean workers may be reused. A second search
  // never waits behind a running expression or borrows its continuation.
  static acquire(signal) {
    if (!idle || signal?.aborted) return new SearchWorker(signal);
    const client = idle;
    idle = null;
    clearTimeout(client.idleTimer);
    client.preparation = null;
    client.signal = signal;
    signal?.addEventListener("abort", client.abort, { once: true });
    return client;
  }

  static clearIdle() {
    idle?.dispose();
  }

  constructor(signal) {
    this.signal = signal;
    this.pending = null;
    this.terminalError = null;
    this.abort = () => this.dispose(abortError());
    if (signal?.aborted) {
      this.abort();
      return;
    }

    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Detect Chromium's Worker, not Node's experimental global.
    if (process.type === "renderer" && typeof globalThis.Worker === "function") {
      rendererSource ??= require("node:fs").readFileSync(
        require.resolve("./search-worker"),
        "utf8",
      );
      const url = URL.createObjectURL(new Blob([rendererSource], { type: "text/javascript" }));
      try {
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium Worker in the renderer.
        this.worker = new globalThis.Worker(url);
      } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
      }
      this.url = url;
    } else {
      this.worker = new Worker(require.resolve("./search-worker"));
      this.worker.unref();
    }
    const onMessage = (message) => {
      if (this.terminalError) return;
      if (message.ready) {
        if (this.ready) return;
        this.ready = true;
        if (this.pending) {
          clearTimeout(this.pending.timer);
          this.pending.timer = this.startDeadline();
        }
        return;
      }
      if (!this.pending) return;
      const { resolve, reject, timer } = this.pending;
      this.pending = null;
      clearTimeout(timer);
      this.complete = message.done === true && !message.error;
      if (message.error) {
        const error = new Error(message.error);
        this.dispose(error);
        reject(error);
      } else resolve(message);
    };
    if (this.url) {
      this.worker.onmessage = ({ data }) => onMessage(data);
      this.worker.onerror = (event) => {
        event.preventDefault();
        this.dispose(new Error(event.message || "Document search worker failed"));
      };
      // Chromium dispatches this event even without an onmessageerror property.
      this.worker.addEventListener(
        "messageerror",
        () => this.dispose(new Error("Unable to decode the document search worker result")),
        { once: true },
      );
    } else {
      this.worker.on("message", onMessage);
      this.worker.on("error", (error) => this.dispose(error));
      this.worker.on("messageerror", (error) => this.dispose(error));
      this.worker.once("exit", (code) => {
        this.worker = null;
        this.dispose(new Error(`Document search worker exited with code ${code}`));
      });
    }
    signal?.addEventListener("abort", this.abort, { once: true });
  }

  startDeadline() {
    const startup = !this.ready;
    return setTimeout(
      () => {
        const error = startup
          ? new Error("The document search worker did not start in time.")
          : new Error(
              "The regular expression exceeded its execution budget. Simplify the expression or narrow the selection.",
            );
        error.code = startup ? "ERR_SEARCH_STARTUP_TIMEOUT" : "ERR_SEARCH_TIMEOUT";
        this.dispose(error);
      },
      startup ? STARTUP_MS : EXECUTION_MS,
    );
  }

  request(message) {
    if (this.signal?.aborted) return Promise.reject(abortError());
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.pending)
      return Promise.reject(new Error("Document search worker has a pending request"));

    return new Promise((resolve, reject) => {
      this.complete = false;
      this.pending = { resolve, reject, timer: this.startDeadline() };
      try {
        this.worker.postMessage(message);
      } catch (error) {
        this.dispose(error);
      }
    });
  }

  release() {
    if (this.terminalError || idle === this) return;
    if (idle || this.pending || !this.ready) return this.dispose();
    if (!this.complete) {
      // An iterator may stop after one screen's worth of matches. Do not
      // lend out its worker until the continuation has been discarded.
      return this.request({ reset: true }).then(
        () => this.release(),
        (error) => this.dispose(error),
      );
    }
    this.signal?.removeEventListener("abort", this.abort);
    this.signal = null;
    this.park();
  }

  park() {
    idle = this;
    this.worker.unref?.();
    this.idleTimer = setTimeout(() => this.dispose(), IDLE_MS);
    this.idleTimer.unref?.();
  }

  dispose(reason = new Error("Document search worker is closed")) {
    if (this.terminalError) return;
    if (idle === this) idle = null;
    clearTimeout(this.idleTimer);
    this.terminalError = reason;
    this.signal?.removeEventListener("abort", this.abort);
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    const worker = this.worker;
    this.worker = null;
    if (this.url) {
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
    // Node's terminate is asynchronous. All pending work has already settled.
    void worker?.terminate()?.catch(() => {});
  }
};
