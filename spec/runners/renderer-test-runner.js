"use strict";

const fs = require("@lumine-code/fs-plus");
const { beforeEach, afterEach, describe, it } = require("node:test");
const runInElectron = require("./node-test-runner");
const { registerTestModule } = require("../../src/module-loader");
const focusTestWindow = require("../../src/focus-test-window");
const {
  ensureNoDeprecatedFunctionCalls,
  warnIfLeakingPathSubscriptions,
} = require("../helpers/warnings");

module.exports = async function runRenderer({ headless, logFile, testPaths, buildEnvironment }) {
  const files = new Set(
    testPaths.flatMap((entry) =>
      fs.isDirectorySync(entry)
        ? fs.listTreeSync(entry).filter((file) => /\.test\.jsx?$/.test(file))
        : [entry],
    ),
  );
  if ([...files].some((file) => !/\.test\.jsx?$/.test(file)))
    throw new Error("Run legacy and Node suites separately.");
  for (const file of files) registerTestModule(file);
  const cleanup = require("../helpers/open-test-environment")(buildEnvironment);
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
  window.describeWithDocumentFocus = (title, body) =>
    describe(title, focusOptions(), () => {
      beforeEach(() => focusTestWindow());
      body();
    });
  window.itWithDocumentFocus = (title, body) =>
    it(title, focusOptions(), async (t) => {
      await focusTestWindow();
      return body(t);
    });
  let output;
  if (!headless) {
    output = document.createElement("pre");
    output.className = "spec-reporter";
    document.body.appendChild(output);
  }
  if (logFile) fs.writeFileSync(logFile, "");
  const write = (line) => {
    if (logFile) fs.appendFileSync(logFile, line + "\n");
    else if (headless) process.stderr.write(line + "\n");
    if (output) output.append(line + "\n");
  };
  let uncaught = false;
  function onError(event) {
    uncaught = true;
    write(String(event.error?.stack || event.reason?.stack || event.reason || event.message));
  }
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onError);
  try {
    const { counts, success } = await runInElectron([...files], {
      timeout: process.env.CI ? 120000 : 5000,
      setup() {
        if (process.env.CI) beforeEach(() => focusTestWindow());
        beforeEach((t) => prepareEditor((target, method, fn) => t.mock.method(target, method, fn)));
        afterEach(async (t) => {
          try {
            ensureNoDeprecatedFunctionCalls();
          } finally {
            await lumine.reset();
            content.replaceChildren();
            await warnIfLeakingPathSubscriptions(t.fullName);
          }
        });
      },
      report(type, data) {
        if (type === "test:fail") {
          const error = data.details.error;
          write("FAIL " + data.name + "\n" + (error.cause?.stack || error.stack));
        } else if (type === "test:pass" && data.details.type !== "suite") {
          write((data.skip ? "SKIP " : data.todo ? "TODO " : "PASS ") + data.name);
        }
      },
    });
    write(JSON.stringify(counts));
    const status = Number(!success || uncaught);
    if (headless) process.stderr.write("LUMINE_TEST_EXIT_STATUS=" + status + "\n");
    return status;
  } finally {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onError);
    errorReporting.dispose();
    if (headless) cleanup();
  }
};
