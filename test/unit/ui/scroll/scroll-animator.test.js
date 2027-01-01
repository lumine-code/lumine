"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const ScrollAnimator = require("../../../../src/ui/scroll/scroll-animator");

function viewport() {
  const position = { x: 0, y: 0 };
  const limit = { x: 500, y: 500 };
  const set = (axis, value) => {
    const changed = position[axis] !== value;
    position[axis] = value;
    return changed;
  };
  const component = {
    element: { ownerDocument: { defaultView: {} } },
    getScrollTop: () => position.y,
    getScrollLeft: () => position.x,
    getMaxScrollTop: () => limit.y,
    getMaxScrollLeft: () => limit.x,
    setScrollTop: (value) => set("y", value),
    setScrollLeft: (value) => set("x", value),
    updateScrollAnimationFrame() {},
  };
  let pending;
  const animator = new ScrollAnimator(component, {
    requestAnimationFrame(callback) {
      assert.equal(pending, undefined);
      pending = callback;
      return 1;
    },
    cancelAnimationFrame() {
      pending = undefined;
    },
    onStart() {},
    onEnd() {},
  });
  const frame = (timestamp) => {
    const callback = pending;
    pending = undefined;
    callback(timestamp);
  };
  return { animator, position, limit, frame, pending: () => pending };
}

// With a shared 120 ms wheel setting the short-step fade gives a 24 px
// detent 40 ms, while a 120 px detent receives the full duration.
for (const [first, second, duration, other] of [
  ["x", "y", 40, 120],
  ["y", "x", 120, 40],
]) {
  test("a new wheel step on " + second + " keeps the original " + first + " deadline", () => {
    const current = viewport();
    const reference = viewport();
    const distance = duration === 40 ? 24 : 120;
    const otherDistance = distance === 24 ? 120 : 24;
    for (const { animator } of [current, reference])
      animator.scrollBy({ [first]: distance, duration, timestamp: 0 });
    current.animator.scrollBy({ [second]: otherDistance, duration: other, timestamp: 8 });
    for (const time of [24, duration]) {
      reference.frame(time);
      current.frame(time);
      assert.equal(current.position[first], reference.position[first]);
    }
    if (current.animator.isAnimating()) current.frame(8 + other);
    assert.equal(current.position[first], distance);
    assert.equal(current.position[second], otherDistance);
    assert.equal(current.animator.isAnimating(), false);
  });
}

test("a recovered detent on a different axis does not retime the interrupted gesture", () => {
  const current = viewport();
  const reference = viewport();
  for (const { animator } of [current, reference])
    animator.scrollBy({ y: 120, duration: 120, timestamp: 0 });
  current.animator.scrollBy({ x: 24, duration: 40, timestamp: 8, keepTarget: true });
  current.frame(48);
  reference.frame(48);
  assert.equal(current.position.x, 24);
  assert.equal(current.position.y, reference.position.y);
  current.frame(120);
  assert.equal(current.position.y, 120);
});

test("consumes recovered pulses that cancel before the first frame", () => {
  const { animator, position, frame } = viewport();
  position.y = 100;
  assert.ok(animator.scrollBy({ y: 60, duration: 120, timestamp: 0 }));
  assert.ok(animator.scrollBy({ y: -60, duration: 120, timestamp: 0, keepTarget: true }));
  frame(8);
  assert.equal(position.y, 100);
  assert.equal(animator.isAnimating(), false);
});

test("a range shrink uses the shrinking axis's duration after a shorter wheel pulse", () => {
  const current = viewport();
  const reference = viewport();
  for (const { animator, frame } of [current, reference]) {
    animator.scrollBy({ y: 120, duration: 120, timestamp: 0 });
    frame(8);
  }
  current.animator.scrollBy({ x: 24, duration: 40, timestamp: 8 });
  for (const { limit, frame } of [current, reference]) {
    limit.y = 90;
    frame(48);
  }
  assert.equal(current.position.y, reference.position.y);
  assert.ok(current.position.y < 90);
  assert.equal(current.position.x, 24);
  current.frame(128);
  assert.equal(current.position.y, 90);
});

test("a clamped relative pulse cannot change the duration of either axis", () => {
  const { animator, frame, limit, position } = viewport();
  limit.x = 120;
  animator.scrollBy({ x: 120, y: 120, duration: 120, timestamp: 0 });
  animator.scrollBy({ x: 24, duration: 40, timestamp: 8 });
  frame(48);
  assert.ok(position.x > 0 && position.x < 120);
  assert.equal(position.y, position.x);
  frame(120);
  assert.deepEqual(position, { x: 120, y: 120 });
  assert.equal(animator.isAnimating(), false);
});

test("an explicit absolute duration still applies to both destinations", () => {
  const { animator, frame, position } = viewport();
  animator.scrollBy({ y: 120, duration: 120, timestamp: 0 });
  animator.scrollBy({ x: 24, duration: 40, timestamp: 8 });
  animator.scrollTo({ left: 60, duration: 40, timestamp: 16 });
  frame(56);
  assert.deepEqual(position, { x: 60, y: 120 });
  assert.equal(animator.isAnimating(), false);
});

test("cancelling both curves leaves no old frame or timing in the next gesture", () => {
  const { animator, frame, position, pending } = viewport();
  animator.scrollBy({ y: 120, duration: 120, timestamp: 0 });
  animator.scrollBy({ x: 24, duration: 40, timestamp: 8 });
  frame(16);
  const last = { ...position };
  const stale = pending();
  animator.cancel();
  assert.equal(pending(), undefined);
  animator.scrollBy({ y: 24, duration: 40, timestamp: 32 });
  stale(1000);
  assert.deepEqual(position, last);
  frame(72);
  assert.deepEqual(position, { x: last.x, y: last.y + 24 });
  assert.equal(animator.isAnimating(), false);
});

for (const axis of ["x", "y"]) {
  test("consumes a direct " + axis + " reversal before the first frame", (t) => {
    const { animator, position, pending, frame } = viewport();
    const publish = t.mock.method(animator.component, "updateScrollAnimationFrame");
    const pulse = (delta) => animator.scrollBy({ [axis]: delta, direct: true, timestamp: 0 });
    position[axis] = 100;
    assert.equal(pulse(8), true);
    const queued = pending();
    assert.equal(pulse(-8), true);
    assert.equal(pending(), queued);
    frame(16);
    assert.equal(position[axis], 100);
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(animator.isAnimating(), false);
  });

  test("hands off a blocked " + axis + " pulse while the move to the edge awaits paint", () => {
    const { animator, position, limit, frame } = viewport();
    const pulse = (delta) => animator.scrollBy({ [axis]: delta, direct: true, timestamp: 0 });
    assert.equal(pulse(-8), false);
    position[axis] = limit[axis] - 8;
    assert.equal(pulse(8), true);
    assert.equal(pulse(8), false);
    frame(16);
    assert.equal(position[axis], limit[axis]);
    assert.equal(pulse(8), false);
    assert.equal(animator.isAnimating(), false);
  });
}

test("cancels the queued frame after a direct reversal on both axes", () => {
  const { animator, position, pending } = viewport();
  position.x = position.y = 100;
  assert.equal(animator.scrollBy({ x: -8, y: 8, direct: true, timestamp: 0 }), true);
  const stale = pending();
  assert.equal(animator.scrollBy({ x: 8, y: -8, direct: true, timestamp: 2 }), true);
  animator.cancel();
  assert.equal(pending(), undefined);
  stale(16);
  assert.deepEqual(position, { x: 100, y: 100 });
  assert.equal(animator.isAnimating(), false);
});

test("only the axis still gliding to an edge accepts further momentum there", () => {
  const { animator, position, limit, frame } = viewport();
  limit.y = 120;
  animator.scrollBy({ y: 120, duration: 120, timestamp: 0 });
  frame(8);
  assert.equal(animator.scrollBy({ x: -8, momentum: true, timestamp: 8 }), false);
  assert.equal(animator.scrollBy({ y: 8, momentum: true, timestamp: 8 }), true);
  frame(120);
  assert.deepEqual(position, { x: 0, y: 120 });
  assert.equal(animator.scrollBy({ y: 8, momentum: true, timestamp: 121 }), false);
});
