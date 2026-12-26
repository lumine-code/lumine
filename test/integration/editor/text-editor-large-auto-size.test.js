const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("Bounded large automatic editor sizing", () => {
  let editor;
  afterEach(() => {
    return editor?.destroy();
  });
  function giantLine() {
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    return source;
  }
  it("switches a mini editor before a giant source edit reaches wrapped layout", () => {
    editor = new TextEditor({ mini: true, autoHeight: true, softWrapped: true });
    const source = giantLine();
    editor.getBuffer().setTextInRange(editor.getBuffer().getRange(), source);
    assert.equal(editor.getBuffer().getLength(), source.length);
    assert.equal(editor.getSoftWrapColumn(), Infinity);
    assert.equal(editor.displayLayer.softWrapColumn, Infinity);
    assert.equal(editor.getScreenLineCount(), 1);
    assert.equal(editor.isSoftWrapped(), false);
  });
  it("forces a safe projection for an unrepresentable line even after an explicit wrap request", () => {
    editor = new TextEditor({
      autoHeight: false,
      editorWidthInChars: 80,
      softWrapped: true,
      largeFileOptimizations: false,
    });
    editor.setSoftWrapped(true);
    const source = giantLine();
    editor.getBuffer().setTextInRange(editor.getBuffer().getRange(), source);
    assert.equal(editor.getScreenLineCount(), 1);
    assert.equal(editor.isSoftWrapped(), false);
    editor.setSoftWrapped(true);
    assert.equal(editor.getSoftWrapColumn(), Infinity);
    editor.setText("small");
    assert.equal(editor.isSoftWrapped(), true);
  });
  it("limits mounted rows in auto-sized views and restores ordinary sizing after shrinking", () => {
    const source = TextBuffer.createTextSnapshot("x\n".repeat(400000));
    editor = new TextEditor({
      buffer: new TextBuffer({ text: source }),
      autoHeight: true,
      autoWidth: true,
      softWrapped: true,
    });
    const element = editor.getElement();
    globalThis.attachToDOM(element);
    const component = element.getComponent();
    component.updateSync();
    assert.ok(component.getScrollContainerClientHeight() > 0);
    assert.ok(component.getScrollContainerClientHeight() <= 400);
    assert.ok(element.querySelectorAll(".line:not(.dummy)").length < 150);
    assert.equal(component.canScrollVertically(), true);
    component.setScrollTop(component.getMaxScrollTop());
    component.updateSync();
    assert.ok(component.getLastVisibleRow() > 399900);
    editor.setText("small");
    component.updateSync();
    assert.equal(editor.usesBoundedAutoSize(), false);
    assert.equal(component.canScrollVertically(), false);
    assert.ok(
      Math.abs(component.getScrollContainerClientHeight() - component.getLineHeight()) <
        0.5 * 10 ** -0,
    );
  });
});
