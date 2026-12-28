require("../../platform/electron-rm-sync-compatibility");
const Module = require("node:module");
const Point = require("../../text/point");
const Range = require("../../text/range");
const SyntaxWorkerEndpoint = require("./endpoint");
const SyntaxWorkerHost = require("./host");
const { idleDisposals } = require("../../base/idle-disposal-queue");

exports.connect = function (port) {
  // This isolate never paints editor frames. Consecutive edits can keep
  // the renderer's quiet period open long enough to exhaust WASM memory
  // with unreachable trees. Keep disposal asynchronous and time-sliced.
  idleDisposals.quietMs = 0;
  // Syntax-only package modules share the public coordinate types. Renderer
  // objects deliberately have no counterpart in this execution environment.
  const load = Module._load;
  Module._load = function (request, ...args) {
    if (request === "lumine") return { Point, Range };
    return load.call(this, request, ...args);
  };
  const send = (message, transfer = []) => port.postMessage(message, transfer);
  const host = new SyntaxWorkerHost({ notify: (event) => send({ type: "event", ...event }) });
  const endpoint = new SyntaxWorkerEndpoint({
    send,
    dispatch: (operation, data, context) => host.dispatch(operation, data, context),
    control: (message) => host.control(message),
  });
  port.onmessage = ({ data }) => endpoint.receive(data);
  return { host, endpoint };
};
