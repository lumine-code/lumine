const childProcess = require("node:child_process");

/**
 * @public
 * @status extended
 *
 * Run the Windows tree termination command for a process the caller started.
 * The callback receives the result once, including a failure to start the
 * termination helper. Callers own the process lifetime and any timeout or
 * fallback after the helper reports its result.
 *
 * @param {Number} pid - The positive ID of the root process.
 * @param {Function} onComplete - Receives an object with `code`, `signal`, and `error`.
 * @returns {Object|null} The helper child process when launched.
 */
function terminateWindowsProcessTree(pid, onComplete) {
  let completed = false;
  const finish = (code, signal, error) => {
    if (completed) return;
    completed = true;
    onComplete({ code, signal, error });
  };

  if (process.platform !== "win32") {
    finish(null, null, new Error("Process tree termination with taskkill requires Windows."));
    return null;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    finish(null, null, new TypeError("Expected a positive process ID."));
    return null;
  }

  let helper;
  try {
    helper = childProcess.spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch (error) {
    finish(null, null, error);
    return null;
  }
  helper.once("close", (code, signal) => finish(code, signal, null));
  helper.once("error", (error) => finish(null, null, error));
  return helper;
}

module.exports = { terminateWindowsProcessTree };
