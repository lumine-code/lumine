"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ipcRenderer } = require("electron");
const TextEditor = require("../src/editor/text-editor");

const frame = () => new Promise(requestAnimationFrame);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Run separately from functional CI. A mouseWheel sent by Electron exercises
// Chromium's discrete scrolling curve. CDP can apply the full step at once.
test("typing takes over a wheel selection before the last compositor frame", async (t) => {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    t.skip("A discrete wheel animation requires motion to be enabled");
    return;
  }
  const editor = new TextEditor({
    autoHeight: false,
    autoWidth: false,
    softWrapped: false,
    scrollPastEnd: false,
    nativeScrolling: true,
    smoothScrolling: true,
    wheelScrollMultiplier: 1,
    wheelScrollDuration: 120,
  });
  const element = editor.getElement();
  element.style.cssText = "width:550px;height:360px;line-height:20px;font-size:16px";
  const host = document.createElement("div");
  host.className = "item-views";
  host.append(element);
  globalThis.attachToDOM(host);
  t.after(() => {
    editor.destroy();
    host.remove();
  });
  element.setUpdatedSynchronously(false);
  const view = element.getComponent();
  const original = Array.from({ length: 1600 }, (_, i) => "Line " + i + " abcdefghijklmnop").join(
    "\n",
  );
  editor.setText(original);
  const buffer = editor.getBuffer();

  for (const delta of [300, -300]) {
    editor.setCursorBufferPosition([250, 1], { autoscroll: false });
    element.focus();
    element.setScrollTop(5000);
    view.updateSync();
    await frame();
    await frame();
    assert.ok(view.nativeScroll);
    const rect = view.nativeScroll.port.getBoundingClientRect();
    const x = Math.round(rect.left + 130);
    const y = Math.round(rect.top + 55);
    const send = (type, options = {}) =>
      ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, x, y, ...options });
    const button = { button: "left", clickCount: 1 };
    const held = { modifiers: ["leftButtonDown"] };
    const pulses = [];
    const record = (event) => pulses.push([event.isTrusted, event.cancelable]);
    element.addEventListener("wheel", record, { passive: true });
    await send("mouseMove");
    await send("mouseDown", { ...button, ...held });
    let travelled;
    try {
      await send("mouseWheel", { deltaX: 0, deltaY: -delta, canScroll: true, ...held });
      for (let i = 0; i < 60; i++) {
        await frame();
        travelled = (view.getScrollTop() - 5000) * Math.sign(delta);
        if (travelled >= 35) break;
      }
    } finally {
      // No intervening mousemove. The release can also precede scroll.
      await send("mouseUp", { ...button, y: y + 20 });
      element.removeEventListener("wheel", record);
    }
    assert.ok(
      travelled >= 35 && travelled < Math.abs(delta),
      "An intermediate discrete frame was not sampled",
    );
    assert.equal(pulses.length, 1);
    assert.equal(pulses[0][0], true);
    const selection = editor.getLastSelection();
    const range = selection.getBufferRange();
    const reversed = selection.isReversed();
    assert.ok(!range.isEmpty());
    const from = buffer.characterIndexForPosition(range.start);
    const to = buffer.characterIndexForPosition(range.end);
    await send("char", { keyCode: "X" });
    await wait(420);
    assert.equal(editor.getText(), original.slice(0, from) + "X" + original.slice(to));
    const row = editor.getCursorScreenPosition().row;
    const first = view.getFirstVisibleRow(),
      last = view.getLastVisibleRow();
    console.log(JSON.stringify({ delta, travelled, pulses, row, first, last }));
    assert.ok(first <= row && row <= last, "Late scroll displaced the caret");
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(editor.getSelectedBufferRange(), range);
    assert.equal(editor.getLastSelection().isReversed(), reversed);
    await wait(360);
  }
});
