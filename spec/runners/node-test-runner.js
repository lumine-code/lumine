"use strict";

const { describe, run } = require("node:test");
const path = require("node:path");
const { inspect } = require("node:util");
const { setTimeout: arm, clearTimeout: disarm } = require("node:timers");
const { setImmediate: nextTurn } = require("node:timers/promises");

// Electron keeps the event loop alive after the last test. Node's in-process
// runner finalizes the stream on beforeExit. Invoke just its own finalizer
// once the outer suite has settled, without emitting a process-wide event.
module.exports = async function runInElectron(
  files,
  { setup, report, timings, timeout = 120000 } = {},
) {
  if (!files.length) throw new Error("No test files found.");
  const randomSeed = process.env.LUMINE_TEST_SEED;
  const profile = process.env.LUMINE_TEST_PROFILE;
  const cases = [];
  const resources = profile && process.getActiveResourcesInfo();
  const existing = new Set(process.listeners("beforeExit"));
  const events = run({
    isolation: "none",
    randomSeed: randomSeed === undefined ? undefined : Number(randomSeed),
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
  });
  const listeners = process.listeners("beforeExit").filter((fn) => !existing.has(fn));
  if (listeners.length !== 1) throw new Error("Cannot identify the Node test finalizer.");
  let summary;
  let declared = false;
  const emptyFiles = [];
  // Node's run({timeout}) does not bound tests inside nested describe()
  // blocks with isolation disabled. Give explicit test timeouts priority
  // and stop a stalled window if no case finishes within the outer budget.
  let watchdog, stalled;
  try {
    for await (const { type, data } of events) {
      if (type === "test:dequeue" && !stalled) {
        disarm(watchdog);
        watchdog = arm(() => {
          stalled = new Error(
            "No test progress for " + timeout + " ms in " + data.name + " (" + data.file + ")",
          );
          listeners[0](true);
        }, timeout);
      }
      // Results are emitted in declaration order. A skipped suite also counts
      // as a declaration, but an empty file cannot hide behind passing siblings.
      if (type === "test:pass" || type === "test:fail") {
        if (profile && data.details.type !== "suite" && !data.skip && !data.todo) {
          cases.push({
            name: data.name,
            file: data.file,
            line: data.line,
            column: data.column,
            ms: data.details.duration_ms,
            failed: type === "test:fail",
          });
        }
        if (data.nesting >= 2 && (data.details.type !== "suite" || data.skip)) declared = true;
        if (data.nesting === 1) {
          if (!declared && type === "test:pass") emptyFiles.push(data.name);
          declared = false;
        }
      }
      if (type === "test:complete" && data.nesting === 0 && !stalled) {
        disarm(watchdog);
        // The last test can finish before Node reports a forgotten promise.
        // Leave the runner's error handlers installed through that turn.
        await nextTurn();
        await listeners[0]();
      }
      if (type === "test:summary") summary = data;
      if (type === "test:diagnostic" && data.message.startsWith("Error:"))
        console.error(data.message);
      if (report) report(type, data);
      else if (type === "test:fail") {
        const error = data.details.error;
        console.error(data.name, inspect(error.cause ?? error, { depth: 4 }));
      }
    }
  } finally {
    disarm(watchdog);
  }
  if (stalled) throw stalled;
  if (!summary?.counts.tests) throw new Error("The test suite did not report any tests.");
  if (emptyFiles.length) throw new Error("No tests registered by " + emptyFiles.join(", "));
  if (profile) {
    const remaining = process.getActiveResourcesInfo();
    for (const resource of resources) {
      const index = remaining.indexOf(resource);
      if (index >= 0) remaining.splice(index, 1);
    }
    require("node:fs").writeFileSync(profile, JSON.stringify({ cases, timings, remaining }));
  }
  return summary;
};
