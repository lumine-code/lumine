"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { TextBuffer } = require("lumine");

const frame = () => new Promise(requestAnimationFrame);
const rowCount = 524288;
const rowBytes = 128;

function makeText() {
  // Cap temporary strings while giving every row its own identity.
  const chunks = [];
  for (let first = 0; first < rowCount; first += 4096) {
    chunks.push(
      Array.from(
        { length: 4096 },
        (_, index) => ("line " + (first + index) + " ").padEnd(rowBytes - 1, "x") + "\n",
      ).join(""),
    );
  }
  return chunks.join("");
}

function checkViewport(editor, element, target) {
  assert.ok(Math.abs(target - element.getScrollTop()) <= 1, "The scroll position changed");
  const first = editor.getFirstVisibleScreenRow();
  const last = editor.getLastVisibleScreenRow();
  assert.ok(last > first, "Empty viewport");
  const visible = new Set();
  for (const line of element.querySelectorAll(".line[data-screen-row]")) {
    const row = Number(line.dataset.screenRow);
    if (row < first || row > last) continue;
    assert.ok(line.textContent.startsWith("line " + row + " "), "Stale row " + row);
    visible.add(row);
  }
  assert.equal(visible.size, last - first + 1, "Missing visible rows");
}

// Consecutive animation callbacks include scheduling, layout and the previous
// frame's assertions. The interval is not physical display latency.
test(
  "keep the viewport populated during scrolling and long jumps in 64 MiB",
  { timeout: 120000 },
  async (t) => {
    const view = lumine.workspace.getElement();
    view.style.cssText = "position:fixed;inset:0;width:990px;height:610px";
    globalThis.attachToDOM(view);
    const buffer = new TextBuffer({ text: makeText() });
    t.after(() => {
      if (!buffer.isDestroyed()) buffer.destroy();
    });
    assert.equal(buffer.getLength(), rowBytes * rowCount);
    const editor = lumine.workspace.buildTextEditor({
      buffer,
      autoHeight: false,
      softWrapped: false,
      largeFileOptimizations: true,
    });
    t.after(() => editor.destroy());
    const element = editor.getElement();
    element.setUpdatedSynchronously(false);
    lumine.workspace.getActivePane().activateItem(editor, { activatePane: true });
    await frame();
    await frame();
    checkViewport(editor, element, 0);
    const max = element.getMaxScrollTop();
    assert.ok(max > rowCount);
    const intervals = [];
    let previous = await frame();
    for (const fraction of [0.02, 0.94, 0.47, 0.16]) {
      const start = Math.round(max * fraction);
      for (let i = 0; i < 30; i++) {
        const target = start + (i <= 15 ? i : 30 - i) * 107;
        element.setScrollTop(target);
        const now = await frame();
        intervals.push(now - previous);
        previous = now;
        checkViewport(editor, element, target);
      }
    }
    intervals.sort((a, b) => a - b);
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "large-scroll",
          parameters: { fileBytes: rowBytes * rowCount, rowCount, samples: intervals.length },
          metrics: {
            frameP95Ms: intervals[Math.ceil(intervals.length * 0.95) - 1],
            maxFrameGapMs: intervals.at(-1),
            over33msCount: intervals.filter((ms) => ms > 1000 / 30).length,
          },
        }),
    );
  },
);
