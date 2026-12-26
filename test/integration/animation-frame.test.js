const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { AnimationFrame, CompositeDisposable } = require("lumine");

describe("AnimationFrame", () => {
  // Keep cancelled callbacks callable to simulate work already copied by
  // the browser. Different requests may share the same numeric frame ID.
  function fakeWindow() {
    const callbacks = [];
    return {
      callbacks,
      requestAnimationFrame(fn) {
        this.callbacks.push(fn);
        return 0;
      },
      cancelAnimationFrame: mock.fn(),
    };
  }

  it("uses one native request per window and runs only the latest callback", () => {
    const frame = new AnimationFrame();
    const owner = fakeWindow();
    const delivered = [];
    for (let i = 0; i < 500; i++) frame.schedule(owner, (time) => delivered.push([i, time]));
    assert.equal(frame.pending, true);
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(owner.callbacks),
      1,
    );
    owner.callbacks[0](123);
    assert.deepEqual(delivered, [[499, 123]]);
    assert.equal(frame.pending, false);
    assert.ok(!(owner.cancelAnimationFrame.mock.callCount() > 0));
  });

  it("cancels against the original owner when moving away and back", (t) => {
    const a = fakeWindow();
    const b = fakeWindow();
    const frame = new AnimationFrame();
    const old = t.mock.fn();
    const fresh = t.mock.fn();
    const cancelA = a.cancelAnimationFrame;
    frame.schedule(a, old);
    a.cancelAnimationFrame = t.mock.fn();
    frame.schedule(b, old);
    frame.schedule(a, fresh);
    assert.deepEqual(
      cancelA.mock.calls.map((call) => call.arguments),
      [[0]],
    );
    assert.deepEqual(
      b.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
      [[0]],
    );
    a.callbacks[0]();
    b.callbacks[0]();
    assert.equal(frame.pending, true);
    assert.ok(!(old.mock.callCount() > 0));
    assert.ok(!(fresh.mock.callCount() > 0));
    a.callbacks[1](2);
    assert.deepEqual(
      fresh.mock.calls.map((call) => call.arguments),
      [[2]],
    );
  });

  it("can request another frame from the callback even if that callback fails", (t) => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const next = t.mock.fn();
    frame.schedule(owner, () => {
      assert.equal(frame.pending, false);
      frame.schedule(owner, next);
      throw new Error("paint failed");
    });
    assert.throws(
      () => owner.callbacks[0](),
      (error) => error instanceof Error && error.message === "paint failed",
    );
    assert.equal(frame.pending, true);
    owner.callbacks[1](42);
    assert.deepEqual(
      next.mock.calls.map((call) => call.arguments),
      [[42]],
    );
  });

  it("releases a failed native request and can retry", (t) => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const callback = t.mock.fn();
    const native = t.mock.method(owner, "requestAnimationFrame", () => {
      throw new Error("closed");
    });
    assert.throws(
      () => frame.schedule(owner, callback),
      (error) => error instanceof Error && error.message === "closed",
    );
    assert.equal(frame.pending, false);
    native.mock.restore();
    frame.schedule(owner, callback);
    owner.callbacks[0](5);
    assert.deepEqual(
      callback.mock.calls.map((call) => call.arguments),
      [[5]],
    );
  });

  it("allows reuse after cancellation but not after disposal", (t) => {
    const owner = fakeWindow();
    const frame = new AnimationFrame();
    const callback = t.mock.fn();
    const subscriptions = new CompositeDisposable(frame);
    frame.schedule(owner, callback);
    frame.schedule(null, callback);
    frame.cancel();
    frame.schedule(owner, callback);
    subscriptions.dispose();
    frame.dispose();
    frame.schedule(owner, callback);
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(owner.callbacks),
      2,
    );
    assert.equal(owner.cancelAnimationFrame.mock.callCount(), 2);
    for (const fn of owner.callbacks) fn(27);
    assert.equal(frame.pending, false);
    assert.ok(!(callback.mock.callCount() > 0));
  });
});
