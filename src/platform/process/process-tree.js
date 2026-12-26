const childProcess = require("node:child_process");
const { performance } = require("node:perf_hooks");
const timers = require("node:timers");

const terminations = new WeakMap();
const MAX_TIMEOUT_MS = 2147483647;

const validPid = (value) => Number.isSafeInteger(value) && value > 0;
const validDelay = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMEOUT_MS;
const hasExited = (child) => child.exitCode != null || child.signalCode != null;

/**
 * @public
 * @status extended
 *
 * Run the Windows tree termination command for a process the caller started.
 * The callback receives the result once, including a failure to start the
 * termination helper. With a timeout, Core also retires the helper when the
 * deadline expires. The caller owns any fallback for the target process.
 *
 * @param {Number} pid - The positive ID of the root process.
 * @param {Function} onComplete - Receives an object with `code`, `signal`, and `error`.
 * @param {Object} [options] - Optional `timeoutMs` for the helper process.
 * @returns {Object|null} The helper child process when launched.
 */
function terminateWindowsProcessTree(pid, onComplete, { timeoutMs } = {}) {
  let completed = false;
  let helper;
  let timer;
  const finish = (code, signal, error, timedOut = false) => {
    if (completed) return;
    completed = true;
    timers.clearTimeout(timer);
    if (timedOut && !hasExited(helper)) {
      try {
        helper.kill("SIGKILL");
      } catch (killError) {
        error.cause = killError;
      }
    }
    onComplete({ code, signal, error });
  };

  if (process.platform !== "win32") {
    finish(null, null, new Error("Process tree termination with taskkill requires Windows."));
    return null;
  }
  if (!validPid(pid)) {
    finish(null, null, new TypeError("Expected a positive process ID."));
    return null;
  }
  if (timeoutMs !== undefined && (!validDelay(timeoutMs) || timeoutMs === 0)) {
    finish(null, null, new TypeError("Expected a finite positive process tree timeout."));
    return null;
  }

  try {
    helper = childProcess.spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch (error) {
    finish(null, null, error);
    return null;
  }
  const onError = (error) => finish(null, null, error);
  helper.once("close", (code, signal) => {
    helper.removeListener("error", onError);
    finish(code, signal, null);
  });
  helper.once("error", onError);
  if (timeoutMs !== undefined) {
    timer = timers.setTimeout(() => {
      const error = new Error(`taskkill did not finish within ${timeoutMs}ms for PID ${pid}.`);
      error.code = "ETIMEDOUT";
      finish(null, null, error, true);
    }, timeoutMs);
    timer.unref?.();
  }
  return helper;
}

/**
 * @public
 * @status extended
 *
 * Stop a child started by the caller. `scope` selects the child handle,
 * a Windows process tree, or a POSIX group created by spawning the child
 * detached. The caller still owns any protocol shutdown and stream draining.
 *
 * Calls share one attempt per child. A zero-grace call can shorten the same
 * pending graceful wait. An unverified attempt can be retried while the child
 * is alive and its previous Windows termination helper has stopped.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {Object} [options]
 * @param {"child"|"tree"|"group"} [options.scope="child"]
 * @param {NodeJS.Signals|null} [options.initialSignal=null] - Sent before the graceful wait for a child or POSIX group.
 * @param {Number} [options.graceMs=0] - Time for the leader to exit on its own.
 * @param {Number} [options.timeoutMs=5000] - Time to verify exit after forced termination.
 * @param {Number} [options.sweepTimeoutMs=timeoutMs] - Limit for the Windows helper.
 * @returns {Promise<{exited: boolean, verified: boolean, error: Error|null}>}
 *   `exited` reflects the leader. `verified` also covers the requested tree or
 *   group. A Windows leader that exits before a sweep can start has no tree
 *   proof even though no error was raised.
 */
function terminateOwnedProcess(
  child,
  {
    scope = "child",
    initialSignal = null,
    graceMs = 0,
    timeoutMs = 5000,
    sweepTimeoutMs = timeoutMs,
  } = {},
) {
  const previous = terminations.get(child);
  if (previous) {
    if (previous.scope !== scope) {
      return previous.promise.then(({ exited }) => ({
        exited,
        verified: false,
        error: new Error(`Process termination already uses '${previous.scope}' scope.`),
      }));
    }
    if (previous.result && !previous.result.exited && hasExited(child)) {
      // The waiter can time out before Node publishes the exit. A later caller
      // can use the fresh leader status without signaling a dead PID again.
      previous.result = {
        exited: true,
        verified: previous.scopeConfirmed === true,
        error: previous.sweepError ?? null,
      };
      previous.promise = Promise.resolve(previous.result);
      previous.retry = null;
    }
    if (!previous.retry?.()) {
      if (graceMs === 0) previous.force?.();
      return previous.promise;
    }
  }

  if (
    !child ||
    typeof child.kill !== "function" ||
    typeof child.once !== "function" ||
    !["child", process.platform === "win32" ? "tree" : "group"].includes(scope) ||
    (scope === "tree" && initialSignal != null) ||
    !validDelay(graceMs) ||
    !validDelay(timeoutMs) ||
    timeoutMs === 0 ||
    !validDelay(sweepTimeoutMs) ||
    sweepTimeoutMs === 0
  ) {
    return Promise.resolve({
      exited: Boolean(child && hasExited(child)),
      verified: false,
      error: new TypeError("Invalid owned process or termination options."),
    });
  }

  const { promise, resolve } = Promise.withResolvers();
  const operation = { scope, promise };
  const finish = (result) => {
    operation.result = result;
    resolve(result);
  };
  terminations.set(child, operation);
  stopProcess(child, operation, { initialSignal, graceMs, timeoutMs, sweepTimeoutMs }).then(
    finish,
    (error) => finish({ exited: hasExited(child), verified: false, error }),
  );
  return promise;
}

function observeExit(child) {
  const { promise: done, resolve: settle } = Promise.withResolvers();
  const exit = { exited: hasExited(child), closed: false, error: null, done };
  const onExit = () => {
    exit.exited = true;
    settle();
  };
  const onError = (error) => {
    exit.error ||= error;
    if (!validPid(child.pid)) settle();
  };
  const onClose = () => {
    exit.closed = true;
    if (validPid(child.pid) || !exit.error) onExit();
    else settle();
  };
  child.once("exit", onExit);
  child.once("close", onClose);
  child.on("error", onError);
  if (exit.exited) settle();
  exit.dispose = () => {
    child.removeListener("exit", onExit);
    child.removeListener("close", onClose);
    child.removeListener("error", onError);
  };
  return exit;
}

function waitUntil(promise, deadline) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = timers.setTimeout(resolve, Math.max(0, deadline - performance.now()));
      timer.unref?.();
    }),
  ]).finally(() => timers.clearTimeout(timer));
}

function signalChild(child, signal) {
  try {
    if (child.kill(signal)) return null;
    return new Error(`Process ${child.pid} could not be signaled with ${signal}.`);
  } catch (error) {
    return error;
  }
}

async function stopProcess(
  child,
  operation,
  { initialSignal, graceMs, timeoutMs, sweepTimeoutMs },
) {
  const exit = observeExit(child);
  try {
    if (operation.scope !== "child" && !validPid(child.pid)) {
      await waitUntil(exit.done, performance.now() + timeoutMs);
      const verified = Boolean(exit.error || exit.exited || exit.closed);
      return {
        exited: exit.exited,
        verified,
        error:
          exit.error ??
          (verified ? null : new Error("Unable to observe the child process spawn outcome.")),
      };
    }

    if (initialSignal && !exit.exited) {
      if (operation.scope === "group") {
        try {
          process.kill(-child.pid, initialSignal);
        } catch {
          signalChild(child, initialSignal);
        }
      } else signalChild(child, initialSignal);
    }

    const force = () => forceStop(child, exit, operation, timeoutMs, sweepTimeoutMs);
    if (graceMs === 0 || exit.exited) return await force();
    return await new Promise((resolve) => {
      const begin = () => {
        if (operation.force !== begin) return;
        operation.force = null;
        timers.clearTimeout(timer);
        resolve(force());
      };
      const timer = timers.setTimeout(begin, graceMs);
      timer.unref?.();
      operation.force = begin;
      void exit.done.then(begin);
    });
  } finally {
    exit.dispose();
  }
}

async function forceStop(child, exit, operation, timeoutMs, sweepTimeoutMs) {
  const { scope } = operation;
  const pid = child.pid;
  let sweepError;
  let helper;
  let helperTimedOut = false;
  if (scope === "tree") {
    if (exit.exited || hasExited(child)) return { exited: true, verified: false, error: null };

    const { code, signal, error } = await new Promise((resolve) => {
      helper = terminateWindowsProcessTree(pid, resolve, { timeoutMs: sweepTimeoutMs });
    });
    helperTimedOut = helper != null && error?.code === "ETIMEDOUT";
    if (error || code !== 0) {
      const detail = error?.message ?? `taskkill ${signal || code}`;
      sweepError = new Error(`Unable to verify termination of process tree ${pid}: ${detail}.`, {
        cause: error ?? undefined,
      });
      sweepError.helperExitCode = code;
      sweepError.helperSignal = signal;
      sweepError.exitedBeforeFallback = exit.exited || hasExited(child);
    } else if (!exit.exited && !hasExited(child)) {
      // A successful sweep has already requested termination. Give Node time
      // to publish the leader's exit before falling back to the exact handle.
      await waitUntil(exit.done, performance.now() + timeoutMs);
    }
  }

  const deadline = performance.now() + timeoutMs;
  if (scope === "group") sweepError = await drainOwnedGroup(pid, deadline);
  operation.sweepError = sweepError;
  operation.scopeConfirmed = !sweepError;
  const running = !exit.exited && !hasExited(child);
  // The Windows helper has finished walking the descendants. The root handle
  // is now safe to use as a fallback if it is still running.
  const killError =
    running && (scope !== "group" || sweepError) ? signalChild(child, "SIGKILL") : null;
  if (!exit.exited && !hasExited(child)) await waitUntil(exit.done, deadline);
  const exited = exit.exited || hasExited(child);
  const failedSpawn = validPid(pid) ? null : exit.error;
  const verified = Boolean(failedSpawn) || (exited && !sweepError);
  const error =
    sweepError ??
    failedSpawn ??
    (exited
      ? null
      : (killError ??
        exit.error ??
        new Error(`Process ${pid} did not exit within ${timeoutMs}ms after termination.`)));
  if (!exited) operation.retry = () => !hasExited(child) && (!helperTimedOut || hasExited(helper));
  return { exited, verified, error };
}

async function drainOwnedGroup(pid, deadline) {
  const darwin = process.platform === "darwin";
  let ambiguous;
  for (let signal = "SIGKILL"; ; signal = 0) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (error.code === "ESRCH") return null;
      if (!darwin || error.code !== "EPERM") return error;
      // Darwin can return EPERM for a group whose remaining members are
      // zombies. Keep the error until a read-only probe proves it is gone.
      ambiguous ??= error;
    }
    if (signal) continue;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return ambiguous ?? new Error(`Process group ${pid} did not exit after cancellation.`);
    }
    await new Promise((resolve) => timers.setTimeout(resolve, Math.min(25, remaining)).unref?.());
  }
}

module.exports = { terminateOwnedProcess, terminateWindowsProcessTree };
