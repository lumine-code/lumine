// Capture real timers before an individual test installs a controlled clock.
const realGlobal = typeof window !== "undefined" ? window : global;
const realSetTimeout = realGlobal.setTimeout.bind(realGlobal);
const realClearTimeout = realGlobal.clearTimeout.bind(realGlobal);

const now = () => performance.now();

// Filesystem-watcher and other event-driven conditions are markedly slower to
// settle on loaded CI runners (especially Windows), so allow more headroom there.
const DEFAULT_CONDITION_TIMEOUT = process.env.CI ? 30000 : 5000;

function timeoutPromise(timeout) {
  return new Promise((resolve) => {
    realSetTimeout(resolve, timeout);
  });
}

// Return the first truthy observation. Reading the value a second time can race
// another event or consume another item from a queue.
async function conditionPromise(
  condition,
  description = "anonymous condition",
  timeout = DEFAULT_CONDITION_TIMEOUT,
  interval = 100,
) {
  const startTime = now();

  // Checked before the first sleep on purpose: a condition that is already
  // satisfied must not cost a poll interval, and some are only briefly true —
  // an async round trip landing during that first sleep can undo them.
  while (true) {
    const value = await condition();
    if (value) return value;

    if (now() - startTime > timeout) {
      const detail = typeof description === "function" ? description() : description;
      throw new Error(`Timed out waiting on ${detail}`);
    }

    await timeoutPromise(interval);
  }
}

// Yields the microtask queue `count` times, letting promise chains that contain
// no timer run to completion. Safe under the fake clock, and it can never hang.
async function flushMicrotasks(count = 40) {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

// Polls `condition` once per animation frame, up to `frames` times, for the
// rendering cases where a microtask flush is not enough because the browser has
// to paint in between. `requestAnimationFrame` is not faked by the harness.
//
// Budget in frames rather than milliseconds on purpose: an unfocused or
// offscreen renderer throttles animation frames hard (a headless CI host can
// drop to roughly one a second), so a wall-clock budget that is generous on a
// developer's machine is far too tight there.
function waitForFrames(condition, { frames = 600, description = "anonymous condition" } = {}) {
  if (typeof requestAnimationFrame !== "function") {
    return Promise.reject(
      new Error("waitForFrames is only available in the renderer; use conditionPromise instead"),
    );
  }

  return new Promise((resolve, reject) => {
    let remaining = frames;

    const check = async () => {
      let satisfied;
      try {
        satisfied = await condition();
      } catch (error) {
        reject(error);
        return;
      }

      if (satisfied) {
        resolve();
      } else if (--remaining > 0) {
        requestAnimationFrame(check);
      } else {
        reject(new Error(`Timed out waiting on ${description} after ${frames} frames`));
      }
    };

    requestAnimationFrame(check);
  });
}

// Resolves when `emitter` next emits `event`. Rejects on the real clock, so a
// missed event fails with this message rather than hanging until the runner's
// timeout reports an anonymous one.
function emitterEventPromise(emitter, event, timeout = 15000) {
  return new Promise((resolve, reject) => {
    function onEvent(value) {
      realClearTimeout(timeoutHandle);
      resolve(value);
    }
    const timeoutHandle = realSetTimeout(() => {
      emitter.removeListener?.(event, onEvent);
      reject(new Error(`Timed out waiting for '${event}' event`));
    }, timeout);
    try {
      emitter.once(event, onEvent);
    } catch (error) {
      realClearTimeout(timeoutHandle);
      reject(error);
    }
  });
}

// The main-process suite runs in Node with no `window`, and requires this file
// directly; the renderer suite reads these off the global instead.
exports.conditionPromise = conditionPromise;
exports.emitterEventPromise = emitterEventPromise;
exports.flushMicrotasks = flushMicrotasks;
exports.timeoutPromise = timeoutPromise;
exports.waitForFrames = waitForFrames;

for (const target of new Set([realGlobal, global])) {
  target.conditionPromise = conditionPromise;
  target.emitterEventPromise = emitterEventPromise;
  target.flushMicrotasks = flushMicrotasks;
  target.timeoutPromise = timeoutPromise;
  target.waitForFrames = waitForFrames;
}
