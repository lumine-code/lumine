"use strict";

const { describe, run } = require("node:test");
const path = require("node:path");

// Electron keeps the event loop alive after the last test. Node's in-process
// runner finalizes the stream on beforeExit. Invoke just its own finalizer
// once the outer suite has settled, without emitting a process-wide event.
module.exports = async function runInElectron(files, { setup, report, timeout = 30000 } = {}) {
  if (!files.length) throw new Error("No test files found.");
  const existing = new Set(process.listeners("beforeExit"));
  const events = run({
    isolation: "none",
    files: [],
    setup() {
      describe("Lumine", () => {
        setup?.();
        // A file's top-level hooks belong only to the tests it declares.
        for (const file of files) {
          describe(path.basename(file), () => {
            require(path.resolve(file));
          });
        }
      });
    },
    timeout,
  });
  const listeners = process.listeners("beforeExit").filter((fn) => !existing.has(fn));
  if (listeners.length !== 1) throw new Error("Cannot identify the Node test finalizer.");
  let summary;
  for await (const { type, data } of events) {
    if (type === "test:complete" && data.nesting === 0) await listeners[0]();
    if (type === "test:summary") summary = data;
    if (report) report(type, data);
    else if (type === "test:fail") {
      const error = data.details.error;
      console.error(data.name, error.cause?.stack || error.stack);
    }
  }
  if (!summary?.counts.tests) throw new Error("The test suite did not report any tests.");
  return summary;
};
