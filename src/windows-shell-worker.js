const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const WORKER_FLAG = "LUMINE_WINDOWS_SHELL_WORKER";
// An isolated handoff runs a full Electron main process. Keep at most two of
// those processes live alongside the native request when opening many paths.
const MAX_ACTIVE_OPENS = 3;

async function openPathInWorker(app, target, signal) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-shell-"));
  try {
    signal.throwIfAborted();
    const args = process.defaultApp ? [app.getAppPath()] : [];
    args.push(
      `--resource-path=${path.dirname(__dirname)}`,
      `--user-data-dir=${profile}`,
      "--disable-gpu",
    );
    const env = { ...process.env, [WORKER_FLAG]: "1" };
    delete env.ELECTRON_RUN_AS_NODE;

    return await new Promise((resolve, reject) => {
      let response, failure;
      const child = spawn(process.execPath, args, {
        env,
        signal,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      child.on("error", (error) => {
        failure ??= error;
      });
      child.once("message", (value) => {
        if (typeof value === "string") response = value;
      });
      child.once("close", (code) => {
        if (failure) return reject(failure);
        if (code !== 0 || response === undefined) {
          return reject(new Error("The Windows shell worker exited without a result."));
        }
        resolve(response);
      });
      child.send(target, (error) => {
        if (error) {
          failure ??= error;
          child.kill();
        }
      });
    });
  } finally {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
      console.warn("Could not clean up the Windows shell worker profile.", error);
    });
  }
}

function createWindowsPathOpener(app, shell, openIsolatedPath = openPathInWorker) {
  const active = new Set();
  let nativeOpenPending = false;
  return async (target, signal) => {
    signal?.throwIfAborted();
    while (active.size >= MAX_ACTIVE_OPENS) {
      await Promise.race(active);
      signal?.throwIfAborted();
    }
    // Electron puts Windows shell work on a shared COM thread. Keep the fast
    // path for an idle thread and isolate calls that would queue behind it.
    const isolated = nativeOpenPending;
    if (!isolated) nativeOpenPending = true;
    const done = Promise.withResolvers();
    active.add(done.promise);
    try {
      return await (isolated ? openIsolatedPath(app, target, signal) : shell.openPath(target));
    } finally {
      active.delete(done.promise);
      if (!isolated) nativeOpenPending = false;
      done.resolve();
    }
  };
}

function runWindowsShellWorker(app) {
  delete process.env[WORKER_FLAG];
  app.setPath("userData", app.commandLine.getSwitchValue("user-data-dir"));
  process.once("disconnect", () => app.exit());
  process.once("message", async (target) => {
    let response;
    try {
      await app.whenReady();
      if (typeof target !== "string" || !target || target.includes("\0")) {
        throw new TypeError("The Windows shell worker requires a file path.");
      }
      const { shell } = require("electron");
      response = await shell.openPath(target);
    } catch (error) {
      response = error?.message || String(error);
    }
    if (process.connected) process.send(response, () => app.exit());
  });
}

module.exports = { createWindowsPathOpener, runWindowsShellWorker };
