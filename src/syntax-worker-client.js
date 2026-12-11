const { Emitter } = require("@lumine-code/event-kit");

function abortError(message = "Syntax request was cancelled") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

// One connection per editor window. Responses are explicitly revisioned by
// the service; this layer owns request cancellation and stream backpressure.
class SyntaxWorkerClient {
  constructor({ workerFactory, source } = {}) {
    this.emitter = new Emitter();
    this.pending = new Map();
    this.nextRequest = 0;
    this.closed = false;
    if (workerFactory) {
      this.worker = workerFactory();
    } else {
      const bootstrap = require.resolve("./syntax-worker-bootstrap");
      const body = source ?? `require(${JSON.stringify(bootstrap)}).connect(self);`;
      this.url = URL.createObjectURL(new Blob([body], { type: "text/javascript" }));
      try {
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Renderer Web Worker, not Node's experimental global.
        this.worker = new globalThis.Worker(this.url);
      } catch (error) {
        URL.revokeObjectURL(this.url);
        throw error;
      }
    }
    this.worker.onmessage = ({ data }) => {
      void this.receive(data).catch((error) => this.close(error));
    };
    this.worker.onerror = (event) => {
      event.preventDefault?.();
      this.close(new Error(event.message || "Syntax worker failed"));
    };
    // Chromium dispatches this event even without an onmessageerror property.
    this.worker.addEventListener(
      "messageerror",
      () => this.close(new Error("Unable to decode a syntax worker message")),
      { once: true },
    );
  }

  onDidReceiveEvent(callback) {
    return this.emitter.on("event", callback);
  }

  onDidClose(callback) {
    return this.emitter.on("close", callback);
  }

  #takeRequest(id) {
    const request = this.pending.get(id);
    if (request) {
      this.pending.delete(id);
      request.cleanup();
    }
    return request;
  }

  async receive(message) {
    if (this.closed) return;
    if (message.type === "event") {
      this.emitter.emit("event", message);
      return;
    }
    const request = this.pending.get(message.id);
    if (!request) {
      // A cancelled stream must not retain a worker-side acknowledgement wait.
      if (message.type === "chunk") this.send({ type: "cancel", id: message.id });
      return;
    }
    if (message.type === "chunk") {
      try {
        if (message.sequence !== request.sequence || request.awaitingAck)
          throw new Error("Invalid syntax stream order");
        if (!request.onChunk) throw new Error("Syntax stream has no consumer");
        request.awaitingAck = true;
        const value = await request.onChunk(message.value);
        if (this.pending.get(message.id) !== request) return;
        request.awaitingAck = false;
        request.sequence++;
        // A consumer can return an acknowledgement value that cannot be cloned.
        this.worker.postMessage({ type: "ack", id: message.id, sequence: message.sequence, value });
      } catch (error) {
        if (this.#takeRequest(message.id)) {
          request.reject(error);
          this.send({ type: "cancel", id: message.id });
        }
      }
      return;
    }
    let error;
    if (message.type === "error") {
      const response = message.error;
      if (typeof response?.message !== "string")
        throw new Error("Invalid syntax worker error response");
      error = new Error(response.message);
      error.name = response.name;
      error.code = response.code;
      error.reason = response.reason;
      if (response.stack) error.stack = response.stack;
    } else if (message.type !== "result") error = new Error("Invalid syntax worker response");
    this.#takeRequest(message.id);
    if (error) request.reject(error);
    else request.resolve(message.value);
  }

  send(message) {
    if (this.closed) return;
    try {
      this.worker.postMessage(message);
    } catch (error) {
      // These control packets carry no caller data. The worker may still be waiting for them.
      this.close(error);
    }
  }

  request(operation, data, { signal, onChunk, transfer = [] } = {}) {
    if (this.closed) return Promise.reject(new Error("Syntax worker is closed"));
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    return new Promise((resolve, reject) => {
      const id = ++this.nextRequest;
      const abort = () => {
        if (!this.#takeRequest(id)) return;
        reject(signal.reason ?? abortError());
        this.send({ type: "cancel", id });
      };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      this.pending.set(id, { resolve, reject, cleanup, onChunk, sequence: 0, awaitingAck: false });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.worker.postMessage({ type: "request", id, operation, data }, transfer);
      } catch (error) {
        this.#takeRequest(id)?.reject(error);
      }
    });
  }

  close(error = abortError("Syntax worker was closed")) {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    if (this.url) URL.revokeObjectURL(this.url);
    for (const request of this.pending.values()) {
      request.cleanup();
      request.reject(error);
    }
    this.pending.clear();
    try {
      this.emitter.emit("close", error);
    } finally {
      this.emitter.dispose();
    }
  }
}

module.exports = SyntaxWorkerClient;
module.exports.abortError = abortError;
