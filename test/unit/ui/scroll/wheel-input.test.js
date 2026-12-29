const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const WheelInput = require("../../../../src/ui/scroll/wheel-input");

describe("Wheel input", () => {
  let input, owner;
  beforeEach(() => {
    input = new WheelInput();
    owner = { devicePixelRatio: 1 };
  });
  function classify(deltaY, timeStamp, extra = {}) {
    return input.isDirect({ deltaY, timeStamp, ...extra }, owner);
  }

  it("brings in the glide gradually at the boundary with precise input", () => {
    assert.equal(classify(16, 0), true);
    assert.equal(classify(32, 8), true);
    assert.equal(classify(17, 300), false);
    for (const [pixels, duration] of [
      [15, 0],
      [16, 0],
      [17, 5],
      [24, 40],
      [40, 120],
      [100, 120],
    ]) {
      assert.equal(WheelInput.durationFor(120, 0, pixels, 1), duration);
      assert.equal(WheelInput.durationFor(120, -pixels * 8, 0, 8), duration);
      assert.equal(WheelInput.durationFor(60, pixels, 0, 1), duration / 2);
      assert.equal(WheelInput.durationFor(0, pixels, 0, 1), 0);
    }
  });

  it("keeps a detented wheel smooth as pulses accelerate and coalesce", () => {
    for (const [i, delta] of [100, 100, 200, 300, 400, 200, -100].entries())
      assert.equal(classify(delta, i * 4), false);
    owner.devicePixelRatio = 1.5;
    assert.equal(classify(100 / 1.5, 400), false);
    assert.equal(classify(2, 410, { deltaMode: 1 }), false);
    assert.equal(classify(1, 420, { deltaMode: 2 }), false);
  });

  it("recognizes coalesced detents before a single step has arrived", () => {
    for (const [i, y] of [200, 300, 100, -400, 300].entries())
      assert.equal(classify(y, i * 8), false);
    owner.devicePixelRatio = 1.5;
    for (const [i, y] of [300, 200, 100].entries())
      assert.equal(classify(y / 1.5, 500 + i * 8), false);
  });

  it("keeps precise motion direct through larger integer deltas and resets after a pause", () => {
    assert.equal(classify(3, 0), true);
    assert.equal(classify(48, 10), true);
    assert.equal(classify(100, 300), false);
    assert.equal(classify(47, 307), true);
    assert.equal(classify(80, 320), true);
    assert.equal(classify(21.75, 600), true);
    assert.equal(classify(32, 800, { deltaX: 20 }), true);
    assert.equal(classify(100, 1000, { momentum: true }), true);
    assert.equal(classify(100, 1001), false);
  });

  it("restarts device classification when the pixel ratio changes during a gesture", () => {
    assert.equal(classify(100, 0), false);
    owner.devicePixelRatio = 1.1;
    assert.equal(classify(100 / 1.1, 8), false);
    assert.equal(classify(4, 16), true);
    owner.devicePixelRatio = 1.25;
    assert.equal(classify(80, 24), false);
  });

  it("does not inherit a gesture after adoption or a time origin change", () => {
    assert.equal(classify(1, 100), true);
    owner = { ...owner };
    assert.equal(classify(80, 101), false);
    assert.equal(classify(2, 102), true);
    assert.equal(classify(80, 0), false);
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`only redirects pure vertical Shift input when appropriate on ${platform}`, () => {
      const port = { ownerDocument: { defaultView: owner } };
      const axes = (deltaX, deltaY) => {
        const { x, y } = input.read(
          { deltaX, deltaY, shiftKey: true, timeStamp: 10 },
          port,
          18,
          8,
          platform,
        );
        return [x, y];
      };
      assert.deepEqual(axes(0, 120), platform === "darwin" ? [0, 120] : [120, 0]);
      assert.deepEqual(axes(-120, 0), [-120, 0]);
      assert.deepEqual(axes(80, 100), [80, 100]);
    });
  }

  it("classifies before applying gain and normalizes both axes against the source viewport", () => {
    const port = { ownerDocument: { defaultView: owner }, offsetWidth: 300, offsetHeight: 500 };
    const deltas = { deltaX: 1, deltaY: -2, altKey: true, shiftKey: true, timeStamp: 50 };
    assert.deepEqual(input.read(deltas, port, 18, 8, "win32"), {
      x: 8,
      y: -16,
      distanceScale: 8,
      direct: true,
    });
    assert.deepEqual(input.read({ ...deltas, deltaMode: 1 }, port, 18, 8, "darwin"), {
      x: 144,
      y: -288,
      distanceScale: 8,
      direct: false,
    });
    assert.deepEqual(input.read({ ...deltas, deltaMode: 2 }, port, 18, 8, "linux"), {
      x: 2400,
      y: -8000,
      distanceScale: 8,
      direct: false,
    });
  });
});
