"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

// Benchmarks need to retain their Electron PID and control their own logging.
// Require the same completion record even when the caller owns the child.
function rendererStatus(child) {
  if (!child.stderr) throw new Error("Renderer checks require a separate stderr pipe.");
  const statuses = [];
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const match = /^LUMINE_TEST_EXIT_STATUS=(\d{1,3})$/.exec(line);
    if (match) statuses.push(Number(match[1]));
  });
  child.on("exit", () => {
    // An orphaned helper can inherit the pipe after Electron exits.
    const drain = setTimeout(() => child.stderr.destroy(), 5000);
    child.stderr.once("close", () => clearTimeout(drain));
    drain.unref();
  });
  return new Promise((resolve) => {
    child.once("error", (error) => {
      console.error(error);
      resolve(1);
    });
    child.once("close", (code, signal) => {
      const valid = statuses.length === 1 && statuses[0] <= 255;
      const status = code === 0 ? (valid ? statuses[0] : 125) : (code ?? 1);
      if (status !== 0) {
        console.error("Renderer specs failed", { pid: child.pid, code, signal, statuses });
      }
      resolve(status);
    });
  });
}

async function run(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "inherit", "pipe"] });
  child.stderr.pipe(process.stderr, { end: false });
  const status = await rendererStatus(child);
  if (status !== 0) process.exitCode = status;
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

module.exports = { run, rendererStatus };
