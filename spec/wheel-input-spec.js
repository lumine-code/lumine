const WheelInput = require("../src/wheel-input");

describe("Wheel input", () => {
  let input, owner;
  beforeEach(() => {
    input = new WheelInput();
    owner = { devicePixelRatio: 1 };
  });
  function classify(deltaY, timeStamp, extra = {}) {
    return input.isDirect({ deltaY, timeStamp, ...extra }, owner);
  }

  it("keeps a detented wheel smooth as pulses accelerate and coalesce", () => {
    for (const [i, delta] of [100, 100, 200, 300, 400, 200, -100].entries())
      expect(classify(delta, i * 4)).toBeFalse();
    owner.devicePixelRatio = 1.5;
    expect(classify(100 / 1.5, 400)).toBeFalse();
    expect(classify(2, 410, { deltaMode: 1 })).toBeFalse();
    expect(classify(1, 420, { deltaMode: 2 })).toBeFalse();
  });

  it("recognizes coalesced detents before a single step has arrived", () => {
    for (const [i, y] of [200, 300, 100, -400, 300].entries())
      expect(classify(y, i * 8)).toBeFalse();
    owner.devicePixelRatio = 1.5;
    for (const [i, y] of [300, 200, 100].entries())
      expect(classify(y / 1.5, 500 + i * 8)).toBeFalse();
  });

  it("keeps precise motion direct through larger integer deltas and resets after a pause", () => {
    expect(classify(3, 0)).toBeTrue();
    expect(classify(48, 10)).toBeTrue();
    expect(classify(100, 300)).toBeFalse();
    expect(classify(47, 307)).toBeTrue();
    expect(classify(80, 320)).toBeTrue();
    expect(classify(21.75, 600)).toBeTrue();
    expect(classify(32, 800, { deltaX: 20 })).toBeTrue();
    expect(classify(100, 1000, { momentum: true })).toBeTrue();
    expect(classify(100, 1001)).toBeFalse();
  });

  it("does not inherit a gesture after adoption or a time origin change", () => {
    expect(classify(1, 100)).toBeTrue();
    owner = { ...owner };
    expect(classify(80, 101)).toBeFalse();
    expect(classify(2, 102)).toBeTrue();
    expect(classify(80, 0)).toBeFalse();
  });

  it("classifies before applying gain and normalizes both axes against the source viewport", () => {
    const port = { ownerDocument: { defaultView: owner }, offsetWidth: 300, offsetHeight: 500 };
    const deltas = { deltaX: 1, deltaY: -2, altKey: true, shiftKey: true, timeStamp: 50 };
    expect(input.read(deltas, port, 18, 8, "win32")).toEqual({
      x: -16,
      y: 8,
      distanceScale: 8,
      direct: true,
    });
    expect(input.read({ ...deltas, deltaMode: 1 }, port, 18, 8, "darwin")).toEqual({
      x: 144,
      y: -288,
      distanceScale: 8,
      direct: false,
    });
    expect(input.read({ ...deltas, deltaMode: 2 }, port, 18, 8, "linux")).toEqual({
      x: -8000,
      y: 2400,
      distanceScale: 8,
      direct: false,
    });
  });
});
