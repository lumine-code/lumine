"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

// A zero process status alone can also mean the test window closed before
// jasmineDone. Require one complete stderr record and preserve native failures.
function run(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "inherit", "pipe"] });
  const statuses = [];
  child.stderr.pipe(process.stderr, { end: false });
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const match = /^LUMINE_TEST_EXIT_STATUS=(\d{1,3})$/.exec(line);
    if (match) statuses.push(Number(match[1]));
  });
  child.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  child.on("exit", () => {
    // An orphaned helper can inherit the pipe after Electron exits.
    const drain = setTimeout(() => child.stderr.destroy(), 5000);
    child.stderr.once("close", () => clearTimeout(drain));
    drain.unref();
  });
  child.on("close", (code, signal) => {
    const valid = statuses.length === 1 && statuses[0] <= 255;
    const status = code === 0 ? (valid ? statuses[0] : 125) : (code ?? 1);
    if (status !== 0) {
      console.error("Renderer specs failed", { pid: child.pid, code, signal, statuses });
      process.exitCode = status;
    }
  });
}

if (require.main === module) {
  run(require("electron"), [
    "--no-sandbox",
    "--enable-logging",
    ".",
    "-f",
    "--dev",
    "--test",
    ...process.argv.slice(2),
  ]);
}

module.exports = { run };
