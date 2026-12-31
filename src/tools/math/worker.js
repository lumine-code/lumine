"use strict";

const { createMathJaxRuntime } = require("./runtime");

function connect(port) {
  let runtime;
  let active;
  async function receive({ type, id, payload, sessionId, inlineBreaks, prefix }) {
    try {
      if (type === "init") {
        runtime = createMathJaxRuntime(prefix, require("./load-modules").forWorker);
        await runtime.warm();
        port.postMessage({ type: "ready" });
      } else if (type === "cancel") {
        if (active?.id === id) active.controller.abort();
      } else if (type === "dispose") {
        if (active && active.sessionId === sessionId) {
          active.dispose = true;
          active.controller.abort();
        } else runtime.disposeSession(sessionId);
      } else {
        const controller = new AbortController();
        active = { id, controller, sessionId };
        const options = { sessionId, inlineBreaks, signal: controller.signal };
        try {
          const runs =
            type === "batch"
              ? await runtime.renderBatch(payload, options)
              : await runtime.renderLatexRuns(payload, options);
          controller.signal.throwIfAborted();
          port.postMessage({ id, runs });
        } finally {
          if (active.dispose) runtime.disposeSession(sessionId);
          active = null;
        }
      }
    } catch (error) {
      port.postMessage({ id, error: { message: error.message, code: error.code } });
    }
  }

  if (port.on) port.on("message", receive);
  else port.onmessage = ({ data }) => receive(data);
}

if (require.main === module) connect(require("node:worker_threads").parentPort);
module.exports = { connect };
