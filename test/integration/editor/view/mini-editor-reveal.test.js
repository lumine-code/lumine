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

  it("publishes the focused input state once per typing burst and releases it on hide or detach", (t) => {
    const first = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    const second = buildComponent({ text: "line", cursorBlinkResumeDelay: 10000 });
    const body = first.element.ownerDocument.body;
    const name = "data-lumine-input-active";
    const active = () => body.hasAttribute(name);
    first.element.focus();
    assert.ok(active());
    const observer = new MutationObserver(() => {});
    observer.observe(body, { attributeFilter: [name] });
    t.after(() => observer.disconnect());
    first.editor.insertText("a");
    first.editor.insertText("b");
    assert.equal(observer.takeRecords().length, 0);
    first.component.resumeCursorBlinking();
    assert.ok(!active());
    first.editor.insertText("c");
    assert.ok(active());
    assert.equal(observer.takeRecords().length, 2);
    second.element.focus();
    assert.ok(active());
    first.component.didHide();
    assert.ok(active(), "the old field must not clear the new editor's state");
    second.component.didHide();
    assert.ok(!active());
    second.component.didShow();
    assert.ok(active());
    second.element.remove();
    assert.ok(!active());
  });

  it("keeps a steady input state while the host forwards focus back to its own input", (t) => {
    const { component, element } = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    const body = element.ownerDocument.body;
    const name = "data-lumine-input-active";
    element.focus();
    assert.ok(body.hasAttribute(name));
    const observer = new MutationObserver(() => {});
    observer.observe(body, { attributeFilter: [name] });
    t.after(() => observer.disconnect());
    element.focus();
    assert.ok(document.activeElement === component.getHiddenInput(), "host forwarded focus");
    assert.equal(observer.takeRecords().length, 0, "avoid restarting status animations");
    component.resumeCursorBlinking();
    assert.ok(!body.hasAttribute(name));
  });

  it("releases a paused indicator if the hidden input cannot take focus back", (t) => {
    const { component, element } = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    element.focus();
    assert.ok(document.body.hasAttribute("data-lumine-input-active"));
    t.mock.method(component.getHiddenInput(), "focus", () => {});
    element.focus();
    assert.ok(document.activeElement === element, "focus stayed on the host");
    assert.ok(!document.body.hasAttribute("data-lumine-input-active"));
  });

  it("releases the input state when focus moves to another control inside the editor", (t) => {
    const { component, element } = field({ text: "term", cursorBlinkResumeDelay: 10000 });
    const button = element.appendChild(document.createElement("button"));
    t.after(() => button.remove());
    const active = () => element.ownerDocument.body.hasAttribute("data-lumine-input-active");
    element.focus();
    assert.ok(active());
    button.focus();
    assert.ok(!active());
    component.getHiddenInput().focus();
    assert.ok(active());
  });
});
