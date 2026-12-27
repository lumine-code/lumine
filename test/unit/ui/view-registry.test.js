const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const ViewRegistry = require("../../../src/ui/view-registry");

function presentation(visibilityState = "visible") {
  const window = new EventTarget();
  const document = new EventTarget();
  const frames = [];
  const cancelled = [];
  document.visibilityState = visibilityState;
  window.document = document;
  window.requestAnimationFrame = (callback) => frames.push(callback);
  window.cancelAnimationFrame = (request) => cancelled.push(request);
  return { window, frames, cancelled };
}

function registryFor(t, ...windows) {
  const presentations = windows.map(({ window }) => ({ getDOMWindow: () => window }));
  const registry = new ViewRegistry({
    workspace: { getWindows: () => presentations, getFocusedWindow: () => presentations[0] },
  });
  t.after(() => registry.clearDocumentRequests());
  return registry;
}

test("a retired presentation cannot consume its replacement's frame", async (t) => {
  const first = presentation();
  const second = presentation();
  const registry = registryFor(t, first, second);
  let writes = 0;
  registry.updateDocument(() => writes++);
  const updated = registry.getNextUpdatePromise();

  first.window.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(first.cancelled, [1]);
  first.frames[0]();
  assert.equal(writes, 0);
  registry.setAnimationFrameWindow(first.window);
  assert.equal(first.frames.length, 1);
  assert.equal(second.frames.length, 1);

  second.frames[0]();
  await updated;
  assert.equal(writes, 1);
});

test("switching to a visible presentation cancels the queued background timer", async (t) => {
  const hidden = presentation("hidden");
  const visible = presentation();
  const registry = registryFor(t, hidden);
  let writes = 0;
  registry.updateDocument(() => writes++);
  const updated = registry.getNextUpdatePromise();

  registry.setAnimationFrameWindow(visible.window);
  await delay(35);
  assert.equal(writes, 0);
  assert.equal(hidden.frames.length, 0);
  assert.equal(visible.frames.length, 1);

  visible.frames[0]();
  await updated;
  assert.equal(writes, 1);
});

test("a manual flush cancels its original frame and keeps later work on its own frame", (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const calls = [];
  registry.updateDocument(() => calls.push("manual"));
  registry.performDocumentUpdate();
  registry.updateDocument(() => calls.push("scheduled"));

  assert.deepEqual(owner.cancelled, [1]);
  owner.frames[0]();
  assert.deepEqual(calls, ["manual"]);
  owner.frames[1]();
  assert.deepEqual(calls, ["manual", "scheduled"]);
});

test("a failed native frame request leaves no unowned work in the next cycle", async (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const native = owner.window.requestAnimationFrame;
  const error = new Error("presentation closed");
  owner.window.requestAnimationFrame = () => {
    throw error;
  };
  const calls = [];
  for (const method of ["readDocument", "updateDocument", "afterNextPaint"]) {
    assert.throws(() => registry[method](() => calls.push(method)), error);
  }
  owner.window.requestAnimationFrame = native;
  registry.updateDocument(() => calls.push("next"));
  owner.frames[0]();
  await Promise.resolve();
  assert.deepEqual(calls, ["next"]);
  assert.equal(owner.frames.length, 1);
});

test("reentrant scheduling drains writes and reads without requesting an empty frame", (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const calls = [];
  registry.updateDocument(() => {
    calls.push("write");
    registry.readDocument(() => calls.push("nested read"));
    registry.updateDocument(() => calls.push("nested write"));
    registry.performDocumentUpdate();
    calls.push("write finished");
  });
  registry.readDocument(() => {
    calls.push("read");
    registry.updateDocument(() => calls.push("final write"));
  });

  owner.frames[0]();
  assert.deepEqual(calls, [
    "write",
    "write finished",
    "nested write",
    "read",
    "nested read",
    "final write",
  ]);
  assert.equal(owner.frames.length, 1);
});

test("reads requested by the final writes wait for the next update", async (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const calls = [];
  let nextUpdate;
  registry.readDocument(() =>
    registry.updateDocument(() => {
      calls.push("final write");
      registry.readDocument(() => calls.push("next read"));
      nextUpdate = registry.getNextUpdatePromise();
    }),
  );

  owner.frames[0]();
  assert.deepEqual(calls, ["final write"]);
  assert.equal(owner.frames.length, 2);
  owner.frames[1]();
  await nextUpdate;
  assert.deepEqual(calls, ["final write", "next read"]);
  assert.equal(owner.frames.length, 2);
});

test("a failed reader does not strand later writes or the current update waiter", async (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const error = new Error("reader failed");
  const calls = [];
  registry.readDocument(() => {
    registry.updateDocument(() => calls.push("recovered write"));
    throw error;
  });
  const firstUpdate = registry.getNextUpdatePromise();

  assert.throws(owner.frames[0], error);
  assert.equal(owner.frames.length, 1);
  await firstUpdate;
  assert.deepEqual(calls, ["recovered write"]);
});

test("the frame completes independent work before reporting failures in phase order", async (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const calls = [];
  const errors = [new Error("write"), new Error("read"), new Error("final write")];
  registry.updateDocument(() => {
    throw errors[0];
  });
  registry.updateDocument(() => calls.push("write"));
  registry.readDocument(() => {
    registry.updateDocument(() => {
      throw errors[2];
    });
    throw errors[1];
  });
  registry.readDocument(() => {
    calls.push("read");
    registry.updateDocument(() => calls.push("final write"));
  });
  const frame = registry.getNextUpdatePromise().then(() => calls.push("settled"));
  assert.throws(owner.frames[0], (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, errors);
    return true;
  });
  await frame;
  assert.deepEqual(calls, ["write", "read", "final write", "settled"]);
  assert.equal(owner.frames.length, 1);
});

test("clearing queued work releases its waiter and isolates old requests", async (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  let processed = 0;
  const write = () => processed++;
  const old = registry.updateDocument(write);
  const cleared = registry.getNextUpdatePromise();
  let released = false;
  cleared.then(() => (released = true));

  registry.clearDocumentRequests();
  registry.updateDocument(write);
  const updated = registry.getNextUpdatePromise();
  old.dispose();
  owner.frames[0]();
  assert.equal(processed, 0);
  assert.notEqual(updated, cleared);
  await Promise.resolve();
  assert.equal(released, true);

  owner.frames[1]();
  await updated;
  assert.equal(processed, 1);
});

test("clearing from a writer leaves newly queued work for a new cycle", (t) => {
  const owner = presentation();
  const registry = registryFor(t, owner);
  const calls = [];
  registry.updateDocument(() => {
    calls.push("reset");
    registry.clearDocumentRequests();
    registry.readDocument(() => calls.push("new read"));
  });
  registry.readDocument(() => calls.push("old read"));

  owner.frames[0]();
  assert.deepEqual(calls, ["reset"]);
  assert.equal(owner.frames.length, 2);
  owner.frames[1]();
  assert.deepEqual(calls, ["reset", "new read"]);
});
