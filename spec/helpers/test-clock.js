"use strict";

const { beforeEach, afterEach } = require("node:test");
const { useFakeTimers } = require("sinon");

// Scope the clock to the declaring suite. Leave animation frames, native
// timers, and the test runner's own deadlines on real time.
module.exports = function useTestClock({ observeTimeouts = false } = {}) {
  let clock;

  function useRealClock() {
    clock?.restore();
    clock = undefined;
  }

  beforeEach((t) => {
    clock = useFakeTimers({
      global: window,
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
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
