const { Worker } = require("node:worker_threads");

function abortError() {
  return Object.assign(new Error("Search was cancelled"), { name: "AbortError" });
}

module.exports = class SearchWorker {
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
      const source = require("node:fs").readFileSync(
        require.resolve("./document-search-worker"),
        "utf8",
      );
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium Worker in the renderer.
        this.worker = new globalThis.Worker(url);
      } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
      }
      this.url = url;
    } else {
      this.worker = new Worker(require.resolve("./document-search-worker"));
      this.worker.unref();
    }
    const onMessage = (message) => {
      if (!this.pending) return;
      const { resolve, reject, timer } = this.pending;
      this.pending = null;
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error));
      else resolve(message);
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

  request(message) {
    if (this.signal?.aborted) return Promise.reject(abortError());
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.pending)
      return Promise.reject(new Error("Document search worker has a pending request"));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          this.dispose(
            Object.assign(
              new Error(
                "The regular expression exceeded its execution budget. Simplify the expression or narrow the selection.",
              ),
              { code: "ERR_SEARCH_TIMEOUT" },
            ),
          ),
        1000,
      );
      this.pending = { resolve, reject, timer };
      try {
        this.worker.postMessage(message);
      } catch (error) {
        this.dispose(error);
      }
    });
  }

  dispose(reason = new Error("Document search worker is closed")) {
    if (this.terminalError) return;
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
