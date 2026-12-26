"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../src/editor/text-editor");
const TextEditorComponent = require("../src/editor/view/text-editor-component");

const frame = () => new Promise(requestAnimationFrame);

function distribution(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const percentile = (q) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
}

// Keep the real animation clock, layout and syntax publication. The samples
// describe renderer scheduling, not presentation timestamps from the display.
test(
  "wheel scrolling keeps the visible rows mounted through direction changes",
  { timeout: 60000 },
  async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const editor = new TextEditor({
      autoHeight: false,
      autoWidth: false,
      softWrapped: false,
      lineNumberGutterVisible: true,
      showLineNumbers: true,
      smoothScrolling: true,
      wheelScrollMultiplier: 1,
      wheelScrollDuration: 120,
    });
    t.after(() => editor.destroy());
    editor.setText(
      Array.from(
        { length: 18000 },
        (_, row) =>
          `const row_${row} = { name: "example", line: ${row}, values: [1,2,3,4,5,6,7,8] };`,
      ).join("\n"),
    );
    const buffer = editor.getBuffer();
    assert.ok(lumine.grammars.assignLanguageMode(buffer, "source.js"));
    assert.equal(await editor.whenGrammarSettled(), true);
    const component = new TextEditorComponent({ model: editor, updatedSynchronously: false });
    const element = component.element;
    element.style.width = "960px";
    element.style.height = "720px";
    globalThis.attachToDOM(element);
    t.after(() => element.remove());
    component.updateSync();
    await frame();
    await frame();
    const initial = component.getScrollTop();
    const intervals = [];
    const dispatch = [];
    let previous = await frame();
    let high = initial;
    let lowAfterReversal = Infinity;
    let steps = 0;
    let gaps = 0;
    for (let index = 0; index < 150; index++) {
      const top = component.getScrollTop();
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: index < 90 ? 144 : -110,
      });
      const start = performance.now();
      element.dispatchEvent(event);
      dispatch.push(performance.now() - start);
      const now = await frame();
      intervals.push(now - previous);
      previous = now;
      const next = component.getScrollTop();
      if (top !== next) steps++;
      high = Math.max(high, next);
      if (index >= 105) lowAfterReversal = Math.min(lowAfterReversal, next);
      if (
        component.mountedTileStartRow == null ||
        component.mountedTileEndRow == null ||
        component.getFirstVisibleRow() < component.mountedTileStartRow ||
        component.getLastVisibleRow() >= component.mountedTileEndRow
      )
        gaps++;
    }
    const result = {
      worker: Boolean(buffer.getLanguageMode().asynchronousSyntax),
      frameIntervalMs: distribution(intervals),
      wheelDispatchMs: distribution(dispatch),
      framesOver20ms: intervals.filter((ms) => ms > 20).length,
      steps,
      gaps,
      initial,
      high,
      lowAfterReversal,
    };
    console.log("EDITOR_SCROLL_FRAMES=" + JSON.stringify(result));
    assert.ok(high > initial && lowAfterReversal < high);
    assert.equal(gaps, 0);
  },
);
