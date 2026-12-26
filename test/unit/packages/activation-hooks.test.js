const { test } = require("node:test");
const assert = require("node:assert/strict");
const ActivationHooks = require("../../../src/packages/activation-hooks");

test("runs a hook once and reuses its readiness promise", async (t) => {
  const hooks = new ActivationHooks();
  const callback = t.mock.fn(async () => {});
  const first = hooks.trigger("core:ready", { value: 1 });
  const second = hooks.trigger("core:ready", { value: 2 });

  assert.equal(second, first);
  await first;
  assert.equal(callback.mock.callCount(), 0);

  hooks.on("core:ready", callback);
  await Promise.resolve();
  assert.deepEqual(
    callback.mock.calls.map((call) => call.arguments),
    [[{ value: 1 }]],
  );
});

test("replays a late listener on a microtask", async (t) => {
  const hooks = new ActivationHooks();
  hooks.trigger("core:ready");
  const callback = t.mock.fn();
  const subscription = hooks.on("core:ready", callback);

  assert.equal(callback.mock.callCount(), 0);
  await Promise.resolve();
  assert.equal(callback.mock.callCount(), 1);
  subscription.dispose();
});

test("does not replay after disposal", async (t) => {
  const hooks = new ActivationHooks();
  hooks.trigger("core:ready");
  const callback = t.mock.fn();
  const subscription = hooks.on("core:ready", callback);
  subscription.dispose();

  await Promise.resolve();
  assert.equal(callback.mock.callCount(), 0);
});

test("shares when() with trigger() and retains the first payload", async () => {
  const hooks = new ActivationHooks();
  const waiting = hooks.when("core:ready");
  const trigger = hooks.trigger("core:ready", { value: 1 });
  assert.equal(hooks.trigger("core:ready", { value: 2 }), trigger);
  assert.deepEqual(await waiting, { value: 1 });
  assert.deepEqual(hooks.value("core:ready"), { value: 1 });
  assert.equal(hooks.hasOccurred("core:ready"), true);
});

test("waits for asynchronous listeners", async () => {
  const hooks = new ActivationHooks();
  let release;
  hooks.on("core:ready", () => new Promise((resolve) => (release = resolve)));
  const readiness = hooks.trigger("core:ready");
  let settled = false;
  readiness.then(() => (settled = true));
  await Promise.resolve();
  assert.equal(settled, false);
  release();
  await readiness;
  assert.equal(settled, true);
});

test("rejects pending readiness when cleared", async () => {
  const hooks = new ActivationHooks();
  const waiting = hooks.when("core:ready");
  hooks.clear();
  await assert.rejects(waiting, {
    name: "ActivationHooksResetError",
    message: "Activation hooks were cleared",
  });
  assert.equal(hooks.hasOccurred("core:ready"), false);
});

test("rejects an already-triggered hook whose listener is still pending", async () => {
  const hooks = new ActivationHooks();
  let release;
  hooks.on("core:ready", () => new Promise((resolve) => (release = resolve)));
  const readiness = hooks.trigger("core:ready");
  hooks.clear();
  await assert.rejects(readiness, {
    name: "ActivationHooksResetError",
    message: "Activation hooks were cleared",
  });
  release();
});

test("validates names and callbacks", () => {
  const hooks = new ActivationHooks();
  assert.throws(() => hooks.on("", () => {}), TypeError);
  assert.throws(() => hooks.trigger(" "), TypeError);
  assert.throws(() => hooks.on("core:ready", null), TypeError);
});
