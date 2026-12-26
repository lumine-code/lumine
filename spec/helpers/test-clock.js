"use strict";

const { beforeEach, afterEach } = require("node:test");
const timers = require("node:timers");
const timerPromises = require("node:timers/promises");

// Scope the clock to the declaring suite. Leave animation frames, native
// timers, and the test runner's own deadlines on real time.
module.exports = function useTestClock({ observeTimeouts = false } = {}) {
  let clock;

  function useRealClock() {
    clock?.reset();
    clock = undefined;
  }

  beforeEach((t) => {
    // Node's mock clock replaces both window timers and the Node modules.
    // Restore the modules immediately so native deadlines keep running and
    // a test spying on them can never restore an expired fake on teardown.
    const { setTimeout, clearTimeout, setInterval, clearInterval } = timers;
    const { setTimeout: delay, setInterval: interval } = timerPromises;
    clock = t.mock.timers;
    clock.enable({ apis: ["Date", "setTimeout", "setInterval"] });
    Object.assign(timers, { setTimeout, clearTimeout, setInterval, clearInterval });
    Object.assign(timerPromises, { setTimeout: delay, setInterval: interval });

    // A module can still hold a timeout from an earlier test. Node's mock
    // handles retain a queue position after reset, so clearing an old handle
    // on a new clock can cancel an unrelated timer or corrupt its queue.
    const owned = new WeakSet();
    const schedule =
      (start, minimum) =>
      (fn, delay, ...args) => {
        // Zero-length intervals cannot advance a synchronous mock clock.
        const handle = start(fn, Math.max(minimum, Number(delay) || 0), ...args);
        owned.add(handle);
        return handle;
      };
    const cancel = window.clearTimeout;
    window.setTimeout = schedule(window.setTimeout, 0);
    window.setInterval = schedule(window.setInterval, 1);
    window.clearTimeout = window.clearInterval = (handle) => {
      if (owned.delete(handle)) cancel(handle);
    };
    if (observeTimeouts) window.setTimeout = t.mock.fn(window.setTimeout);
  });
  afterEach(useRealClock);

  return {
    tick(ms = 1) {
      return clock.tick(ms);
    },
    useRealClock,
  };
};
