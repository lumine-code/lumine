const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { getHeapStatistics } = require("node:v8");
const { ListViewport } = require("lumine");
const WheelInput = require("../src/ui/scroll/wheel-input");
const ScrollAnimator = require("../src/ui/scroll/scroll-animator");

function percentile(samples, p) {
  const values = samples.slice().sort((a, b) => a - b);
  return values[Math.ceil(values.length * p) - 1];
}

function run(port, viewport, hz, precise) {
  const frame = 1000 / hz;
  let time = 0;
  let top = port.scrollTop;
  const samples = [];
  let wrongMode = 0;
  let gaps = 0,
    steps = 0,
    maxStep = 0;
  const input = new WheelInput();
  const client = {
    element: port,
    getScrollTop: () => top,
    getScrollLeft: () => 0,
    getMaxScrollTop: () => viewport.geometry.height - port.clientHeight,
    getMaxScrollLeft: () => 0,
    setScrollTop(value) {
      maxStep = Math.max(maxStep, Math.abs(value - top));
      if (top === value) return false;
      top = value;
      return true;
    },
    setScrollLeft: () => false,
    updateScrollAnimationFrame() {
      port.scrollTop = top;
      viewport.update();
      // Force layout here so all runs include the same rendering fence.
      port.getBoundingClientRect();
      steps++;
    },
  };
  const animator = new ScrollAnimator(client, {
    now: () => time,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    onStart: () => {},
    onEnd: () => {},
  });
  const sequence = precise
    ? [1.5, 4.25, 8, 16, 24, 32.25, 28.5, 14, 7, 3]
    : [200, 300, 100, 100, 400, 200, 100, 300];
  let next = 0,
    pulse = 0,
    predicted = top;
  for (let i = 0; i < 200 && (pulse < 60 || animator.isAnimating()); i++) {
    // The animation clock advances while the simulated renderer is stalled.
    time += frame + (i === 15 ? 48 : 0);
    const start = performance.now();
    while (next < time && pulse < 60) {
      const deltaY = sequence[pulse % sequence.length] * (pulse < 36 ? 1 : -1);
      const direct = input.isDirect({ deltaY, timeStamp: next }, window);
      if (direct !== precise) wrongMode++;
      animator.scrollBy({ y: deltaY, duration: 120, timestamp: next, direct });
      if (precise) predicted = Math.max(0, Math.min(client.getMaxScrollTop(), predicted + deltaY));
      pulse++;
      next += 8;
    }
    animator.step(time);
    samples.push(performance.now() - start);
    const { start: first, end } = viewport.geometry.range(port.scrollTop, port.clientHeight);
    for (let j = first; j < end; j++) if (!viewport.elementAt(j)?.isConnected) gaps++;
  }
  assert.equal(wrongMode, 0);
  assert.equal(animator.isAnimating(), false);
  assert.equal(gaps, 0);
  assert.ok(steps > 0);
  // Five decimal places, with the half-unit boundary rounded to six places.
  if (precise) assert.ok(Number.isFinite(top) && Math.round(Math.abs(top - predicted) * 1e6) <= 5);
  return {
    hz,
    precise,
    steps,
    gaps,
    maxStep,
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
  };
}

// Separately exercise real renderer frames and mixed row heights. A busy
// input task is deliberately injected once. These intervals include the
// stall and do not measure compositor presentation or monitor refresh.
async function frameProbe(port, viewport) {
  const next = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const motion = lumine.scrollbars.createPageScroller(port, {
    wheel: true,
    onScroll: viewport.refresh,
  });
  const intervals = [];
  let misses = 0;
  try {
    port.scrollTop = 0;
    viewport.update();
    await next();
    let time = await next();
    const rect = port.getBoundingClientRect();
    for (let i = 0; i < 120 || motion.active; i++) {
      if (i >= 240) throw new Error("Wheel gesture did not settle");
      if (i < 120) {
        const deltaY = (i < 75 ? 1 : -1) * [200, 300, 100, 100][i % 4];
        port.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      }
      if (i === 40) {
        const until = performance.now() + 48;
        while (performance.now() < until) {
          /* deliberate main-thread stall */
        }
      }
      const now = await next();
      intervals.push(now - time);
      time = now;
      for (const y of [rect.top + 2, rect.top + 210, rect.bottom - 2]) {
        const row = document.elementFromPoint(rect.left + 20, y);
        if (row?.parentElement !== port || !row.textContent.startsWith("Result ")) misses++;
      }
    }
    assert.equal(misses, 0);
    assert.ok(port.scrollTop > 0);
    console.log(
      "LIST_FRAMES=" +
        JSON.stringify({
          frames: intervals.length,
          misses,
          p95: percentile(intervals, 0.95),
          p99: percentile(intervals, 0.99),
          max: Math.max(...intervals),
        }),
    );
  } finally {
    motion.dispose();
  }
}

describe("Virtual list renderer benchmark", () => {
  it(
    "reports bounded DOM and renderer work across sizes and input clocks",
    { timeout: 60000 },
    async () => {
      for (const count of [100, 1000, 10000, 100000]) {
        const port = document.createElement("div");
        port.style.cssText =
          "position:fixed;left:40px;top:40px;width:320px;height:420px;overflow:auto;z-index:10000";
        globalThis.attachToDOM(port);
        const items = Array.from({ length: count }, (_, index) => index);
        const heap = getHeapStatistics().used_heap_size;
        const start = performance.now();
        let variable = false;
        const viewport = new ListViewport(port, port, {
          estimate: 24,
          mount(index) {
            const row = document.createElement("div");
            row.textContent = "Result " + index;
            row.style.height = variable && index % 5 === 0 ? "48px" : "24px";
            return row;
          },
        });
        try {
          viewport.setItems(items);
          port.getBoundingClientRect();
          const mountMs = performance.now() - start;
          const heapDelta = getHeapStatistics().used_heap_size - heap;
          const results = [];
          for (const hz of [60, 120, 144]) {
            for (const precise of [false, true]) {
              port.scrollTop = viewport.geometry.height / 2;
              viewport.update();
              results.push(run(port, viewport, hz, precise));
            }
          }
          let missing = 0;
          for (const fraction of [0, 0.9, 0.03, 0.7, 1, 0.5]) {
            port.scrollTop = viewport.geometry.height * fraction;
            viewport.update();
            const rect = port.getBoundingClientRect();
            for (const y of [rect.top + 2, rect.top + 210, rect.bottom - 2]) {
              const hit = document.elementFromPoint(rect.left + 10, y);
              if (hit?.parentElement !== port || !hit.textContent.startsWith("Result ")) missing++;
            }
          }
          assert.equal(missing, 0);
          const nodes = port.querySelectorAll("*").length;
          if (count > 200) assert.ok(nodes < 60);
          console.log(
            "LIST_VIEWPORT=" +
              JSON.stringify({ count, mountMs, nodes, heapDelta, missing, results }),
          );
          if (count === 100000) {
            variable = true;
            viewport.setItems(items, { preserve: false });
            await frameProbe(port, viewport);
          }
        } finally {
          viewport.dispose();
          port.remove();
        }
      }
    },
  );
});
