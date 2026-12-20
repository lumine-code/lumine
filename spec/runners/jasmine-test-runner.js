const Grim = require("@lumine-code/grim");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp");
const path = require("path");
const { ConsoleReporter } = require("@jasminejs/reporters");
const ListReporter = require("../helpers/jasmine-list-reporter");
const { setTimeout: nativeTimeout, clearTimeout: clearNativeTimeout } = require("node:timers");
const focusTestWindow = require("../../src/focus-test-window");

temp.track();

const specMetadataById = new Map();

const jasmineRunFailed = ({
  overallStatus,
  failedSpecs = [],
  globalFailures = [],
  hasDeprecations = false,
}) =>
  overallStatus !== "passed" ||
  failedSpecs.length > 0 ||
  globalFailures.length > 0 ||
  hasDeprecations;

// A body that declares no parameter is handed to Jasmine as a promise-returning
// function and awaited; one that declares a parameter is given Jasmine's `done`
// and left to call it, its return value deliberately dropped.
const specBody = (originalFn) =>
  originalFn.length > 0
    ? function (done) {
        originalFn.call(this, done);
      }
    : function () {
        return originalFn.call(this);
      };

module.exports = function ({ logFile, headless, testPaths, buildEnvironment }) {
  // Load Jasmine
  require("../helpers/jasmine-singleton");
  defineJasmineHelpersOnWindow(jasmine.getEnv());

  // Build the Lumine environment.
  const { lumineHome, applicationDelegate } = require("../helpers/build-environment");
  const cleanupSpecHome = () => {
    try {
      fs.removeSync(lumineHome);
    } catch (error) {
      console.warn("Unable to remove the spec window's temporary home", error);
    }
  };
  window.addEventListener("unload", cleanupSpecHome, { once: true });
  window.lumine = buildEnvironment({
    applicationDelegate,
    window,
    document,
    configDirPath: lumineHome,
    enablePersistence: false,
    syntaxExecution: process.env.LUMINE_SYNTAX_EXECUTION || "inline",
  });

  // Load general helpers
  require("../../src/window");
  require("../helpers/async-spec-helpers");
  require("../helpers/normalize-comments");
  require("../helpers/document-title");
  require("../helpers/load-jasmine-stylesheet");
  require("../helpers/fixture-packages");
  require("../helpers/set-prototype-extensions");
  require("../helpers/default-timeout");
  require("../helpers/attach-to-dom");
  require("../helpers/deprecation-snapshots");
  require("../helpers/document-focus");
  const errorReporting = require("../helpers/spec-error-reporting")(lumine, { headless });

  const jasmineContent = document.createElement("div");
  jasmineContent.setAttribute("id", "jasmine-content");
  document.body.appendChild(jasmineContent);

  if (process.env.CI) {
    disableFocusMethods();
    // Xvfb and Windows CI hosts may take focus away from the renderer between
    // specs. Restore the declared precondition before each spec instead of
    // allowing focus-sensitive groups to inherit ambient host state.
    window.beforeEach(focusTestWindow);
  }

  return loadSpecsAndRunThem(logFile, headless, testPaths, cleanupSpecHome)
    .then((result) => {
      reportDocumentFocusSkips();

      if (result.hasDeprecations) Grim.logDeprecations();

      // Failures are deliberately not retried - a flaky spec must be fixed at
      // its source, not masked by re-running it until it happens to pass.
      return jasmineRunFailed(result) ? 1 : 0;
    })
    .finally(() => errorReporting.dispose());
};

const defineJasmineHelpersOnWindow = (jasmineEnv) => {
  for (let key in jasmineEnv) {
    window[key] = jasmineEnv[key];
  }

  installRespyTolerance();

  ["describe", "fdescribe", "xdescribe"].forEach((key) => {
    window[key] = (name, originalFn) => {
      if (typeof originalFn !== "function") {
        return jasmineEnv[key](name, originalFn);
      }

      return jasmineEnv[key](name, function () {
        Promise.resolve(originalFn.call(this)).catch((error) => {
          setTimeout(() => {
            throw error;
          });
        });
      });
    };
  });

  // Never mix the two body forms: an `async (done)` body is not awaited and a
  // rejection in it hangs the spec instead of failing it. Neither half
  // interprets what the body threw. Jasmine already fails on an
  // exception and pends on the one `pending()` throws to mark itself, and a
  // wrapper that caught the second and called `done()` reported a spec that
  // never ran as a passing one — and, from a `beforeEach`, let the body it was
  // meant to skip run anyway against the state it never set up.
  ["it", "fit", "xit"].forEach((key) => {
    window[key] = (name, originalFn, timeout) => {
      if (typeof originalFn !== "function") {
        return jasmineEnv[key](name, originalFn, timeout);
      }

      jasmineEnv[key](name, specBody(originalFn), timeout);
    };
  });

  ["beforeEach", "afterEach"].forEach((key) => {
    window[key] = (originalFn, timeout) => {
      jasmineEnv[key](specBody(originalFn), timeout);
    };
  });
};

// `jasmine-spies.js` and `jasmine-time.js` both spy on globals in a `beforeEach`,
// so a spec that spies the same method again would otherwise be told it has
// "already been spied upon". Hand back the existing spy instead.
const installRespyTolerance = () => {
  const originalSpyOn = window.spyOn;
  window.spyOn = (target, methodName) => {
    const existing = target?.[methodName];
    if (isSpy(existing)) return existing;
    try {
      return originalSpyOn(target, methodName);
    } catch (error) {
      if (/already been spied upon/.test(error.message) && isSpy(existing)) return existing;
      throw error;
    }
  };
};

const isSpy = (value) =>
  window.jasmine.isSpy?.(value) ||
  (typeof value === "function" && value.and != null && value.calls != null);

const configureJasmineEnv = (config) => {
  jasmine.getEnv().configure(config);
};

// Jasmine reports the skipped groups as pending, but only as a count buried in
// the summary. Name the reason so a green local run is never mistaken for a run
// that covered everything.
function reportDocumentFocusSkips() {
  const skipped = jasmine.getDocumentFocusSkips();
  if (skipped.length === 0) return;

  console.log(
    `\nSkipped ${skipped.length} focus-dependent spec group(s): the spec window is not focused.\n` +
      skipped.map((description) => `  - ${description}`).join("\n") +
      "\nFocus-dependent specs are covered by remote CI; leave CI unset for local runs.\n",
  );
}

function disableFocusMethods() {
  for (let methodName of ["fdescribe", "fit"]) {
    let focusMethod = window[methodName];
    window[methodName] = function (description) {
      const error = new Error("Focused spec is running on CI");
      return focusMethod(description, () => {
        throw error;
      });
    };
  }
}

const loadSpecsAndRunThem = (logFile, headless, testPaths, cleanupSpecHome) => {
  return new Promise((resolve) => {
    const jasmineEnv = jasmine.getEnv();
    // jasmine 3+ randomizes spec order by default; these specs assume the
    // deterministic order they had under jasmine 2, so keep it sequential.
    configureJasmineEnv({ random: false });

    // Load before and after hooks, custom matchers
    require("../helpers/jasmine-custom-matchers").register(jasmineEnv);
    require("../helpers/jasmine-spies").register(jasmineEnv);
    require("../helpers/jasmine-time").register(jasmineEnv);
    const warningsReporter = require("../helpers/jasmine-warnings").register(jasmineEnv);

    // Load specs and set spec type
    for (let testPath of Array.from(testPaths)) {
      requireSpecs(testPath);
    }
    setSpecType("user");

    // The reporters below own the editor's test output.
    jasmineEnv.clearReporters();

    // Add the reporter and register the promise resolve as a callback
    jasmineEnv.addReporter(warningsReporter);
    jasmineEnv.addReporter(buildMetadataReporter());
    if (headless && process.env.CI) jasmineEnv.addReporter(buildDiagnosticReporter());
    jasmineEnv.addReporter(buildReporter({ logFile, headless }));
    // A headless run owns a command-line process. Exit only after the output
    // reporter has printed its final summary, but do it synchronously: a
    // renderer retaining native handles can prevent the main event loop from
    // ever reaching a scheduled exit on macOS.
    if (headless) jasmineEnv.addReporter(buildHeadlessExitReporter(cleanupSpecHome));
    jasmineEnv.addReporter(buildCompletionReporter(resolve));

    // And finally execute the tests
    jasmineEnv.execute();
  });
};

// This is a helper function to remove a file from the require cache, forcing a
// fresh evaluation of the spec file when the runner is invoked more than once in
// the same process.
const unrequire = (requiredPath) => {
  for (const path in require.cache) {
    if (path === requiredPath) {
      delete require.cache[path];
    }
  }
};

const requireSpecs = (testPath) => {
  if (fs.isDirectorySync(testPath)) {
    for (let testFilePath of fs.listTreeSync(testPath)) {
      if (/-spec\.jsx?$/.test(testFilePath)) {
        // The harness lives across package unloads. Its later require()/import()
        // calls must discover the active generation, just like core's loader.
        require("../../src/module-loader").registerTestModule(testFilePath);
        unrequire(testFilePath);
        require(testFilePath);
        // Set spec directory on spec for setting up the project in spec-helper
        setSpecDirectory(testPath);
      }
    }
  } else {
    require("../../src/module-loader").registerTestModule(testPath);
    unrequire(testPath);
    require(testPath);
    setSpecDirectory(path.dirname(testPath));
  }
};

const setSpecField = (name, value) => {
  const specs = getRegisteredSpecs();
  if (specs.length === 0) {
    return;
  }

  for (let index = specs.length - 1; index >= 0; index--) {
    const spec = specs[index];
    if (spec[name] != null || spec.result?.[name] != null) {
      break;
    }
    spec[name] = value;
    if (spec.result != null) {
      spec.result[name] = value;
    }

    const metadata = specMetadataById.get(spec.id) ?? {};
    metadata[name] = value;
    specMetadataById.set(spec.id, metadata);
  }
};

const setSpecType = (specType) => setSpecField("specType", specType);

const setSpecDirectory = (specDirectory) => setSpecField("specDirectory", specDirectory);

const getRegisteredSpecs = () => {
  const specs = [];
  const visit = (suite) => {
    for (const child of suite.children ?? []) {
      if (child.children != null) {
        visit(child);
      } else {
        specs.push(child);
      }
    }
  };

  visit(jasmine.getEnv().topSuite());
  return specs;
};

// Use real timers even when the spec installs a fake clock. A stalled spec
// may never reach the list reporter's specDone callback.
function buildDiagnosticReporter() {
  let timer;
  const report = (spec, phase) => {
    process.stderr.write(
      "Spec diagnostic " +
        JSON.stringify({
          phase,
          spec: spec.fullName,
          pid: process.pid,
          platform: process.platform,
          arch: process.arch,
          focused: document.hasFocus(),
          visibility: document.visibilityState,
          activeElement: document.activeElement?.localName,
          width: window.innerWidth,
          height: window.innerHeight,
          scale: window.devicePixelRatio,
        }) +
        "\n",
    );
  };
  return {
    specStarted(spec) {
      timer = nativeTimeout(() => report(spec, "still running after 30s"), 30000);
    },
    specDone(spec) {
      clearNativeTimeout(timer);
      if (spec.status === "failed") report(spec, "failed");
    },
    jasmineDone() {
      clearNativeTimeout(timer);
    },
  };
}

const buildMetadataReporter = () => {
  return {
    specDone: (spec) => {
      Object.assign(spec, specMetadataById.get(spec.id));
    },
  };
};

const buildReporter = ({ logFile, headless }) => {
  if (headless) {
    return buildConsoleReporter(logFile);
  } else {
    const LumineReporter = require("../helpers/jasmine-lumine-reporter.js");
    return new LumineReporter();
  }
};

const buildHeadlessExitReporter = (cleanupSpecHome) => {
  const failedSpecs = [];

  return {
    specDone: (spec) => {
      if (spec.status === "failed") failedSpecs.push(spec);
    },

    jasmineDone: (result) => {
      const status = jasmineRunFailed({
        overallStatus: result.overallStatus,
        failedSpecs,
        globalFailures: result.failedExpectations,
        hasDeprecations: Grim.getDeprecationsLength() > 0,
      })
        ? 1
        : 0;
      // The immediate headless exit can bypass the window's unload event.
      cleanupSpecHome();
      process.stderr.write(`LUMINE_TEST_EXIT_STATUS=${status}\n`);
      require("electron").ipcRenderer.sendSync("lumine:test-exit", "exit", status);
    },
  };
};

const buildCompletionReporter = (onCompleteCallback) => {
  const failedSpecs = [];

  return {
    jasmineStarted: () => {},
    suiteStarted: () => {},
    specStarted: () => {},
    suiteDone: () => {},

    specDone: (spec) => {
      if (spec.status === "failed") {
        failedSpecs.push(spec);
      }
    },

    jasmineDone: (result) => {
      onCompleteCallback({
        failedSpecs,
        globalFailures: result.failedExpectations ?? [],
        overallStatus: result.overallStatus,
        hasDeprecations: Grim.getDeprecationsLength() > 0,
      });
    },
  };
};

class Timer {
  constructor() {
    this.startTime = -1;
  }

  start() {
    this.startTime = performance.now();
  }

  elapsed() {
    return (performance.now() - this.startTime).toFixed(0);
  }
}

const buildConsoleReporter = (logFile) => {
  let logStream;
  if (logFile != null) {
    logStream = fs.openSync(logFile, "w");
  }

  const log = (str) => {
    if (logStream != null) {
      fs.writeSync(logStream, str);
    } else {
      // `initialize-test-window` replaces `process.stderr` in a headless run
      // with a stream that forwards to the main process, which is the only
      // route out of the renderer. Writing to it is what makes this reporter
      // visible at all.
      process.stderr.write(str);
    }
  };

  const options = {
    print(str) {
      log(str);
    },
    onComplete() {
      if (logStream != null) {
        fs.closeSync(logStream);
      }
    },
    printDeprecation: (msg) => {
      console.log(msg);
    },
    // Same rule the console reporter below follows: a CI log is not a terminal,
    // and escape sequences in it only make a failure harder to read.
    showColors: Boolean(process.stderr.isTTY),
    timer: new Timer(),
  };

  if (process.env.LUMINE_JASMINE_REPORTER === "list") {
    return new ListReporter(options);
  } else {
    const reporter = new ConsoleReporter();
    reporter.configure({
      print: log,
      color: process.stderr.isTTY,
    });

    const jasmineDone = reporter.jasmineDone.bind(reporter);
    reporter.jasmineDone = (result) => {
      jasmineDone(result);
      options.onComplete();
    };

    return reporter;
  }
};

module.exports.jasmineRunFailed = jasmineRunFailed;
module.exports.specBody = specBody;
