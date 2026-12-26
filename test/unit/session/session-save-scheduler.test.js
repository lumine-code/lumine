const { test } = require("node:test");
const assert = require("node:assert/strict");
const SessionSaveScheduler = require("../../../src/session/save-scheduler");

function fakeWindow() {
  const idle = [];
  const cancelled = [];
  return {
    idle,
    cancelled,
    requestIdleCallback(callback) {
      idle.push(callback);
      return idle.length;
    },
    cancelIdleCallback(handle) {
      cancelled.push(handle);
    },
  };
}

function schedulerFor(t, window, save) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scheduler = new SessionSaveScheduler(window, save);
  t.after(() => scheduler.dispose());
  return scheduler;
}

test("only the latest request can save even if the retired idle callback is delivered", (t) => {
  const window = fakeWindow();
  const save = t.mock.fn();
  const scheduler = schedulerFor(t, window, save);
  scheduler.request(window, 10);
  t.mock.timers.tick(10);
  scheduler.request(window, 10);
  t.mock.timers.tick(10);
  assert.deepEqual(window.cancelled, [1]);
  window.idle[0]();
  assert.equal(save.mock.callCount(), 0);
  window.idle[1]();
  assert.equal(save.mock.callCount(), 1);
});

test("a closing auxiliary window transfers its outstanding checkpoint to the main clock", (t) => {
  const main = fakeWindow();
  const other = fakeWindow();
  const save = t.mock.fn();
  const scheduler = schedulerFor(t, main, save);
  scheduler.request(other, 10);
  t.mock.timers.tick(10);
  scheduler.releaseWindow(other);
  other.idle[0]();
  main.idle[0]();
  assert.deepEqual(other.cancelled, [1]);
  assert.equal(save.mock.callCount(), 1);
});

test("a busy idle queue cannot postpone checkpoints indefinitely", (t) => {
  const window = fakeWindow();
  const save = t.mock.fn();
  const scheduler = schedulerFor(t, window, save);
  for (let i = 0; i < 10; i++) {
    scheduler.request(window, 1000);
    t.mock.timers.tick(1500);
  }
  assert.equal(save.mock.callCount(), 1);
  for (const deliver of window.idle) deliver();
  assert.equal(save.mock.callCount(), 1);
});

test("a slow checkpoint retains one follow-up write for a burst of later edits", async (t) => {
  const window = fakeWindow();
  const pending = Promise.withResolvers();
  const save = t.mock.fn(() => pending.promise);
  const scheduler = schedulerFor(t, window, save);
  scheduler.request(window, 10);
  t.mock.timers.tick(10);
  window.idle[0]();
  for (let i = 0; i < 100; i++) {
    scheduler.request(window, 10);
    t.mock.timers.tick(10);
  }
  assert.equal(window.idle.length, 1);
  pending.resolve();
  await pending.promise;
  assert.equal(window.idle.length, 2);
  window.idle[1]();
  assert.equal(save.mock.callCount(), 2);
});

test("declining unload resumes pending work, but disposal retires both timers and idle callbacks", (t) => {
  const window = fakeWindow();
  const save = t.mock.fn();
  const scheduler = schedulerFor(t, window, save);
  scheduler.request(window, 10);
  scheduler.pause();
  t.mock.timers.tick(10);
  assert.equal(window.idle.length, 0);
  scheduler.resume();
  assert.equal(window.idle.length, 1);
  scheduler.dispose();
  window.idle[0]();
  scheduler.request(window, 10);
  t.mock.timers.tick(10);
  assert.equal(window.idle.length, 1);
  assert.equal(save.mock.callCount(), 0);
});
