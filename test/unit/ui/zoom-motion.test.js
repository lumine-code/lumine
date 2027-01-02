"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const ZoomMotion = require("../../../src/ui/zoom-motion");

function close(actual, expected, tolerance = 1e-10) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} ≈ ${expected}`);
}

test("a notch, fractional trackpad pulses and a line step have the same target", () => {
  for (const delta of [0, NaN, Infinity, -Infinity]) assert.equal(ZoomMotion.factor(delta), 1);
  close(ZoomMotion.factor(-100), 1.2);
  close(ZoomMotion.factor(-1000), 1.2);
  close(ZoomMotion.factor(-2.5) ** 40, 1.2);
  close(ZoomMotion.factor(3, 1) * ZoomMotion.factor(-1, 2), 1);
});

test("zoom is reversible in log scale and settles exactly on its deadline", () => {
  const a = new ZoomMotion({ from: 1, to: 4, now: 50 });
  const b = new ZoomMotion({ from: 1, to: 0.25, now: 50 });
  assert.deepEqual(a.sample(48), { scale: 1, progress: 0, done: false });
  for (let t = 51; t < a.endTime; t++) {
    const { scale, progress } = a.sample(t);
    close(scale * b.sample(t).scale, 1);
    // Offset interpolation keeps the same document point under the cursor.
    close((100 - (10 + (-260 - 10) * progress)) / scale, 90);
  }
  assert.deepEqual(a.sample(a.endTime), { scale: 4, progress: 1, done: true });
  assert.deepEqual(b.sample(1000), { scale: 0.25, progress: 1, done: true });
});

test("same-direction pulses keep the displayed speed and never overshoot", () => {
  const first = new ZoomMotion({ from: 1, to: 1.2, now: 0 });
  const before = first.sample(39.999).scale;
  const from = first.sample(40).scale;
  const next = new ZoomMotion({ from, to: 1.44, now: 45, previous: first });
  assert.equal(next.sample(40).scale, from);
  close(next.sample(40.001).scale - from, from - before, 1e-9);
  const reverse = new ZoomMotion({ from, to: 0.99, now: 45, previous: first });
  assert.ok(reverse.sample(49).scale < from);
  const tiny = new ZoomMotion({ from, to: from + 0.0001, now: 45, previous: first });
  let last = from;
  for (let t = 41; t <= tiny.endTime; t++) {
    const { scale } = tiny.sample(t);
    assert.ok(scale >= last && scale <= from + 0.0001);
    last = scale;
  }
});

test("retargeting just after each frame cannot starve the animation", () => {
  for (const hz of [60, 120, 165]) {
    let motion;
    let scale = 1;
    let target = 1;
    for (let i = 0; i < 32; i++) {
      const now = i * (1000 / hz);
      target *= ZoomMotion.factor(-5);
      motion = new ZoomMotion({ from: scale, to: target, now: now + 1, previous: motion });
      const next = motion.sample(now).scale;
      if (i) assert.ok(next > scale && next < target);
      scale = next;
    }
    assert.equal(motion.sample(motion.endTime).scale, target);
  }
});

test("an anchor-only update keeps the existing deadline, including an expired one", () => {
  const motion = new ZoomMotion({ from: 3, to: 3, now: 40, deadline: 100 });
  const { scale, progress } = motion.sample(70);
  assert.equal(scale, 3);
  assert.ok(progress > 0 && progress < 1);
  assert.equal(motion.sample(66).progress, progress);
  const late = new ZoomMotion({ from: 2, to: 3, now: 120, deadline: 100 });
  assert.deepEqual(late.sample(120), { scale: 3, progress: 1, done: true });
});
