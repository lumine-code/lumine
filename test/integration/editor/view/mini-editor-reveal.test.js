"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("Mini editors in a newly opened panel", () => {
  const { buildComponent } = useEditorComponents();

  function field(options = {}) {
    const result = buildComponent({
      mini: true,
      autoHeight: true,
      autoWidth: false,
      placeholderText: "Replace in project",
      text: "",
      updatedSynchronously: true,
      ...options,
    });
    if (options.attach === false) {
      result.element.style.display = "none";
      globalThis.attachToDOM(result.element);
      result.element.style.removeProperty("display");
    }
    return result;
  }

  it("sizes an empty placeholder on resize and accepts input before intersection", (t) => {
    const { editor, element, component } = field({ attach: false });
    const placeholder = element.querySelector(".placeholder-text");
    const reads = t.mock.method(component, "measureLongestLineWidth");
    component.didResize();
    assert.equal(component.visible, false);
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(placeholder.textContent, "Replace in project");
    assert.ok(placeholder.checkVisibility() && placeholder.offsetHeight > 0);
    const before = element.getBoundingClientRect();
    assert.ok(before.height >= component.getLineHeight() && before.width > 0);
    element.focus();
    assert.ok(
      document.activeElement === component.getHiddenInput(),
      "The field should accept input immediately",
    );
    editor.insertText("replacement");
    assert.equal(element.querySelector(".line[data-screen-row='0']").textContent, "replacement");
    assert.equal(element.querySelector(".placeholder-text"), null);
    assert.equal(element.getBoundingClientRect().height, before.height);
    assert.equal(editor.getCursorBufferPosition().column, 11);
  });

  it("renders existing content and changed placeholders during resize", () => {
    const { element, component } = field({ attach: false, text: "initial" });
    component.didResize();
    assert.equal(element.querySelector(".line[data-screen-row='0']").textContent, "initial");
    const empty = field({ attach: false });
    empty.editor.setPlaceholderText("Current");
    empty.component.didResize();
    assert.equal(empty.element.querySelector(".placeholder-text").textContent, "Current");
  });

  it("publishes a single layout per focus, cursor pause and blur", (t) => {
    const { component, element } = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    const outside = document.createElement("button");
    globalThis.attachToDOM(outside);
    outside.focus();
    const layouts = [];
    const sub = element.onDidLayoutVisibleLines(() => layouts.push(component.focused));
    t.after(() => sub.dispose());
    element.focus();
    assert.deepEqual(layouts, [true]);
    component.didUpdateSelections();
    assert.deepEqual(layouts, [true, true]);
    assert.equal(component.cursorsBlinking, false);
    component.resumeCursorBlinking();
    assert.equal(component.cursorsBlinking, true);
    assert.ok(element.querySelector(".cursors.is-blinking.blink-off"));
    layouts.length = 0;
    outside.focus();
    assert.deepEqual(layouts, [false]);
    assert.equal(component.cursorsBlinking, false);
    assert.ok(!element.querySelector(".cursors:is(.is-blinking, .blink-off)"));
    component.resumeCursorBlinking();
    assert.equal(component.cursorsBlinking, false);
    assert.ok(document.activeElement === outside, "A late blink must not refocus the field");
  });

  it("keeps the blink-only render and a full render in sync through typing and hiding", () => {
    const { editor, component, element } = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    element.focus();
    const layer = element.querySelector(".cursors");
    const render = () => component.constructor.getScheduler().performDocumentUpdate();
    element.setUpdatedSynchronously(false);
    component.resumeCursorBlinking();
    render();
    assert.ok(layer.matches(".is-blinking.blink-off"));
    component.updateSync();
    assert.ok(layer.matches(".is-blinking.blink-off"));
    editor.insertText("x");
    render();
    assert.ok(!layer.matches(".is-blinking, .blink-off"));
    component.resumeCursorBlinking();
    render();
    assert.ok(layer.matches(".is-blinking.blink-off"));
    component.didHide();
    component.resumeCursorBlinking();
    assert.equal(component.cursorsBlinking, false);
    component.didShow();
    assert.ok(!layer.matches(".is-blinking, .blink-off"));
  });
});
