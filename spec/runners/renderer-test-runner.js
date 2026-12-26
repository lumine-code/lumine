"use strict";

const fs = require("@lumine-code/fs-plus");
const { inspect } = require("node:util");
const { beforeEach, afterEach, describe, it, mock } = require("node:test");
const runInElectron = require("./node-test-runner");
const { registerTestModule } = require("../../src/platform/loader/module-loader");
const isBenignResizeObserverNotification = require("../../src/ui/is-benign-resize-observer-notification");
const focusTestWindow = require("../../src/app/testing/focus-test-window");
const {
  ensureNoDeprecatedFunctionCalls,
  warnIfLeakingPathSubscriptions,
} = require("../helpers/warnings");

module.exports = async function runRenderer({ headless, logFile, testPaths, buildEnvironment }) {
  const files = new Set();
  for (const entry of testPaths) {
    const matches = (fs.isDirectorySync(entry) ? fs.listTreeSync(entry) : [entry]).filter((file) =>
      /\.test\.jsx?$/.test(file),
    );
    if (!matches.length) throw new Error(`No renderer test files found in ${entry}`);
    for (const file of matches) files.add(file);
  }
  for (const file of files) registerTestModule(file);
  const cleanup = require("../helpers/open-test-environment")(buildEnvironment);
  const fixtures = require("../helpers/temporary-directories")(
    require("../helpers/build-environment").lumineHome,
  );
  window.createTempDirectory = global.createTempDirectory = fixtures.createTempDirectory;
  const errorReporting = require("../helpers/spec-error-reporting")(lumine, { headless });
  const prepareEditor = require("../helpers/prepare-editor");
  const content = document.createElement("div");
  content.id = "test-content";
  document.body.appendChild(content);
  window.attachToDOM = (element) => {
    if (!content.contains(element)) content.appendChild(element);
  };
  const focusOptions = () => ({
    skip: !process.env.CI && !document.hasFocus() && "The test window does not have focus",
  });
  window.describeWithDocumentFocus = (title, body) => {
    const options = focusOptions();
    if (options.skip) return it.skip(title, options, () => {});
    return describe(title, () => {
      beforeEach(() => focusTestWindow());
      body();
    });
  };
  window.describeWithNativeWindowFocus = (title, body) => {
    if (require("../../src/platform/get-window-load-settings")().offscreen) {
      return it.skip(title, { skip: "Native window focus unavailable offscreen" }, () => {});
    }
    return window.describeWithDocumentFocus(title, body);
  };
  window.itWithDocumentFocus = (title, body) =>
    it(title, focusOptions(), async (t) => {
      await focusTestWindow();
      return body(t);
    });
  const view = headless
    ? null
    : require("../helpers/test-report-view")(document, () => lumine.window.reload());
  if (logFile) fs.writeFileSync(logFile, "");
  const write = (line) => {
    if (logFile) fs.appendFileSync(logFile, line + "\n");
    else if (headless) process.stderr.write(line + "\n");
    view?.write(line);
  };
  let uncaught = false;
  function onError(event) {
    if (
      event.type === "error" &&
      event.error == null &&
      isBenignResizeObserverNotification(event.message)
    )
      return;
    uncaught = true;
    write(String(event.error?.stack || event.reason?.stack || event.reason || event.message));
  }
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onError);
  const timings = process.env.LUMINE_TEST_PROFILE ? { prepare: 0, reset: 0 } : null;
  try {
    const { counts, success } = await runInElectron([...files], {
      timings,
      // Long-running benchmarks set explicit per-case deadlines up to an hour.
      timeout: testPaths.some((file) => /(?:^|[\\/])benchmark(?:[\\/]|$)/.test(file))
        ? 65 * 60 * 1000
        : 3 * 60 * 1000,
      setup() {
        if (process.env.CI) beforeEach(() => focusTestWindow());
        beforeEach((t) => {
          const start = timings && performance.now();
          const result = prepareEditor((target, method, fn) => t.mock.method(target, method, fn));
          if (timings) timings.prepare += performance.now() - start;
          return result;
        });
        afterEach(async (t) => {
          try {
            ensureNoDeprecatedFunctionCalls();
          } finally {
            try {
              // reset() constructs the next workspace. Its timers must
              // outlive this test's clock, while the per-test clipboard,
              // menu and package mocks still protect teardown.
              t.mock.timers.reset();
              mock.timers.reset();
              const start = timings && performance.now();
              await lumine.reset();
              if (timings) timings.reset += performance.now() - start;
              await warnIfLeakingPathSubscriptions(t.fullName);
            } finally {
              content.replaceChildren();
              mock.reset();
              await fixtures.cleanup();
            }
          }
        });
      },
      report(type, data) {
        if (type === "test:fail") {
          const error = data.details.error;
          write("FAIL " + data.name + "\n" + inspect(error.cause ?? error, { depth: 4 }));
        } else if (type === "test:pass" && data.details.type !== "suite") {
          const reason = data.skip || data.todo;
          write(
            (data.skip ? "SKIP " : data.todo ? "TODO " : "PASS ") +
              data.name +
              (typeof reason === "string" ? " (" + reason + ")" : ""),
          );
        }
      },
    });
    const status = Number(!success || uncaught);
    if (logFile || headless) {
      const line = JSON.stringify(counts) + "\n";
      if (logFile) fs.appendFileSync(logFile, line);
      else process.stderr.write(line);
    }
    view?.finish(counts, status);
    if (headless) process.stderr.write("LUMINE_TEST_EXIT_STATUS=" + status + "\n");
    return status;
  } catch (error) {
    view?.write(error.stack ?? String(error));
    throw error;
  } finally {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onError);
    errorReporting.dispose();
    if (headless) cleanup();
  }
};
