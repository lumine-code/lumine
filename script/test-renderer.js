"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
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
    let failed = false;
    child.once("error", (error) => {
      console.error(error);
      failed = true;
    });
    child.once("close", (code, signal) => {
      const valid = statuses.length === 1 && statuses[0] <= 255;
      let status = code ?? 1;
      if (status === 0) status = failed ? 1 : valid ? statuses[0] : 125;
      if (status !== 0) {
        console.error("Renderer specs failed", { pid: child.pid, code, signal, statuses });
      }
      resolve(status);
    });
  });
}

// Chromium can hold locks until Electron exits. Only the parent that created
// a temporary profile may remove it, after the child's streams have closed.
function spawnRenderer(command, args, options) {
  const index = args.indexOf("--test");
  const supplied = args.some(
    (arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="),
  );
  const profile =
    index >= 0 && !supplied ? fs.mkdtempSync(path.join(os.tmpdir(), "lumine-test-data-")) : null;
  const cleanup = () => {
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 6 });
  };
  let child;
  try {
    const argv = profile ? args.toSpliced(index, 0, "--user-data-dir", profile) : args;
    child = spawn(command, argv, options);
  } catch (error) {
    cleanup();
    throw error;
  }
  return { child, status: rendererStatus(child).finally(cleanup) };
}

async function run(command, args) {
  const { child, status } = spawnRenderer(command, args, { stdio: ["ignore", "inherit", "pipe"] });
  child.stderr.pipe(process.stderr, { end: false });
  const code = await status;
  if (code !== 0) process.exitCode = code;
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

module.exports = { run, rendererStatus, spawnRenderer };
