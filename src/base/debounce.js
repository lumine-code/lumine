"use strict";

// Coalesce a stream of changes without replacing the timer on every edit.
// A callback may schedule another update or cancel while it is running.
function debounce(callback, delay) {
  let timer;
  let lastCall;
  let latest;

  function run() {
    const elapsed = Date.now() - lastCall;
    if (elapsed >= 0 && elapsed < delay) {
      timer = setTimeout(run, delay - elapsed);
      return;
    }
    const value = latest;
    timer = latest = undefined;
    callback(value);
  }

  function schedule(value) {
    lastCall = Date.now();
    latest = value;
    if (timer === undefined) timer = setTimeout(run, delay);
  }

  schedule.cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = latest = undefined;
  };
  return schedule;
}

module.exports = debounce;
