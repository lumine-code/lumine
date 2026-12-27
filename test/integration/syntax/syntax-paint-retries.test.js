const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const SyntaxPaintRetries = require("../../../src/syntax/painting/paint-retries");
const Point = require("../../../src/text/point");

describe("Syntax paint retries with renderer timers", () => {
  let retries;
  const stamp = { revision: 1, generation: 0, presentation: 0 };
  const tile = {
    start: new Point(0, 0),
    end: new Point(10, 0),
    quality: "limited",
    reason: "timeout",
  };

  afterEach(() => retries?.clear());

  it("wakes a timed-out paint request using the native renderer timer", async (t) => {
    const ready = t.mock.fn();
    retries = new SyntaxPaintRetries({
      ready,
      wanted: () => true,
      now: () => 0,
      delays: [0],
    });

    retries.observe(tile, stamp);
    await conditionPromise(() => ready.mock.callCount() === 1);
    assert.notEqual(retries.next(), null);
    assert.equal(retries.timer, null);
  });

  it("reschedules and clears pending retries using native renderer cancellation", async (t) => {
    const ready = t.mock.fn();
    const fired = t.mock.fn();
    retries = new SyntaxPaintRetries({
      ready,
      wanted: () => true,
      now: () => 0,
      delays: [0],
      // Exercise default cancellation independently of default scheduling.
      schedule: (callback, delay) =>
        setTimeout(() => {
          fired();
          callback();
        }, delay),
    });

    retries.observe(tile, stamp);
    retries.update();
    retries.clear();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fired.mock.callCount(), 0);
    assert.equal(ready.mock.callCount(), 0);
    assert.equal(retries.timer, null);
    assert.equal(retries.next(), null);
  });
});
