const path = require("path");
const fs = require("@lumine-code/fs-plus");
const assert = require("./assert");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { parse } = require("@babel/parser");

// Spawning windows and waiting for the application to settle takes seconds, so
// jasmine's default 5s ceiling is too low for these specs.
const DEFAULT_TIMEOUT = 30 * 1000;

function partitionSpecFiles(files) {
  const nodeFiles = [];
  const jasmineFiles = [];
  for (const file of files) {
    const pending = [parse(fs.readFileSync(file, "utf8"), { sourceType: "unambiguous" })];
    let nodeTest = false;
    while (pending.length && !nodeTest) {
      const node = pending.pop();
      nodeTest =
        ((node.type === "ImportDeclaration" || node.type === "ImportExpression") &&
          node.source?.value === "node:test") ||
        (node.type === "CallExpression" &&
          node.callee?.name === "require" &&
          node.arguments[0]?.value === "node:test");
      for (const value of Object.values(node)) {
        if (Array.isArray(value))
          pending.push(...value.filter((item) => item && typeof item === "object"));
        else if (value && typeof value === "object") pending.push(value);
      }
    }
    (nodeTest ? nodeFiles : jasmineFiles).push(file);
  }
  return { nodeFiles, jasmineFiles };
}

function runNodeSpecs(files, { stdio = "inherit" } = {}) {
  if (files.length === 0) return Promise.resolve(0);
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    // A runner started from a Node test must not inherit that test child's
    // reporting protocol and silently bypass its own command-line test run.
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...files], {
      env,
      stdio,
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function loadJasmineSpec(file) {
  if (path.extname(file) === ".json") {
    require(path.resolve(file));
    return;
  }
  try {
    await import(pathToFileURL(file).href);
  } catch (error) {
    if (error.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw error;
    require(path.resolve(file));
  }
}

// Runs the main-process specs.
//
// The renderer has its own runner under `spec/runners/`; this one is far
// simpler because there is no editor environment to build, only Node.
module.exports = async function (testPaths) {
  global.assert = assert;

  const specFiles = [];
  for (const testPath of testPaths) {
    if (fs.isDirectorySync(testPath)) {
      for (const testFilePath of fs.listTreeSync(testPath)) {
        if (/\.test\.js$/.test(testFilePath)) {
          specFiles.push(testFilePath);
        }
      }
    } else {
      specFiles.push(testPath);
    }
  }

  try {
    if (specFiles.length === 0) throw new Error("No main-process spec files found.");
    const { nodeFiles, jasmineFiles } = partitionSpecFiles(specFiles);
    // node:test registers its own asynchronous runner when a file is imported.
    // Importing those files into Jasmine used to overlap both runners, race their
    // process-wide environment changes, and mask Node failures with Jasmine's exit.
    const nodeStatus = await runNodeSpecs(nodeFiles);
    if (nodeStatus !== 0) return process.exit(nodeStatus);
    if (jasmineFiles.length === 0) return process.exit(0);
    const { installGlobals, jasmine } = require("jasmine-core");
    const { ConsoleReporter } = require("@jasminejs/reporters");
    installGlobals();
    const env = jasmine.getEnv({ suppressLoadErrors: true });
    env.configure({ random: false, stopSpecOnExpectationFailure: false });
    env.addReporter(new ConsoleReporter());
    jasmine.DEFAULT_TIMEOUT_INTERVAL = DEFAULT_TIMEOUT;

    const prematureExit = () => process.exit(4);
    process.once("exit", prematureExit);
    let result;
    try {
      for (const specFile of new Set(jasmineFiles)) await loadJasmineSpec(specFile);
      result = await env.execute();
    } finally {
      // Flush the console reporter before exiting, including when output is piped.
      await Promise.all(
        [process.stdout, process.stderr].map(
          (stream) => new Promise((resolve) => stream.write("", resolve)),
        ),
      );
      process.removeListener("exit", prematureExit);
    }

    process.exit(result.overallStatus === "passed" ? 0 : 1);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
};

module.exports.partitionSpecFiles = partitionSpecFiles;
module.exports.runNodeSpecs = runNodeSpecs;
