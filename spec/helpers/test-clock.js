"use strict";

const { beforeEach, afterEach } = require("node:test");
const { useFakeTimers } = require("sinon");

// Scope the clock to the declaring suite. Leave animation frames, native
// timers, and the test runner's own deadlines on real time.
module.exports = function useTestClock({ observeTimeouts = false } = {}) {
  let clock, original;

  function useRealClock() {
    if (!clock) return;
    Object.assign(window, original);
    clock.restore();
    clock = undefined;
  }

  beforeEach((t) => {
    // Installing directly on the global object also patches node:timers.
    // A test mocking one of those methods would restore the stale fake
    // after our afterEach hook, freezing timers for every following suite.
    const { Date, setTimeout, clearTimeout, setInterval, clearInterval } = window;
    original = { Date, setTimeout, clearTimeout, setInterval, clearInterval };
    // The feature probe calls the native timers on this private object.
    // Chromium requires their receiver to remain the actual window.
    const browser = {
      Date,
      setTimeout: setTimeout.bind(window),
      clearTimeout: clearTimeout.bind(window),
      setInterval: setInterval.bind(window),
      clearInterval: clearInterval.bind(window),
    };
    clock = useFakeTimers({ global: browser, toFake: Object.keys(browser) });
    if (observeTimeouts) browser.setTimeout = t.mock.fn(browser.setTimeout);
    Object.assign(window, browser);
  });
  afterEach(useRealClock);

  return {
    tick(ms = 1) {
      return clock.tick(ms);
    },
    useRealClock,
  };
};
