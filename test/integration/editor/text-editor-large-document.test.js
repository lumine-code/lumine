const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { MAX_DOM_EXTENT } = require("../../../src/editor/view/scrolling/scroll-coordinate-space");

describe("Large document viewport", () => {
  let editor;
  afterEach(() => {
    return editor?.destroy();
  });

  it(
    "renders the final rows, gutter, selection and input beyond Chromium's CSS extent",
    { timeout: 60000 },
    () => {
      const rows = 2000000;
      editor = new TextEditor({
        buffer: new TextBuffer("x\n".repeat(rows)),
        softWrapped: true,
        autoHeight: false,
      });
      assert.equal(editor.isSoftWrapped(), false);
      assert.equal(editor.getSoftWrapColumn(), Infinity);
      const element = editor.getElement();
      element.style.width = "700px";
      element.style.height = "500px";
      globalThis.attachToDOM(element);
      const component = element.getComponent();
      component.updateSync();
      editor.setSelectedBufferRange([
        [rows - 2, 0],
        [rows, 0],
      ]);
      component.setScrollTop(component.getMaxScrollTop());
      component.updateSync();

      const viewport = component.refs.scrollContainer.getBoundingClientRect();
      const visible = (node) => {
        const rect = node.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
      };
      assert.ok(component.getScrollHeight() > 33554432);
      assert.ok(component.refs.content.getBoundingClientRect().height <= MAX_DOM_EXTENT);
      assert.equal([...element.querySelectorAll(".line")].some(visible), true);
      assert.equal(
        [...element.querySelectorAll(".line-number")].some(
          (node) => visible(node) && node.dataset.bufferRow === String(rows),
        ),
        true,
      );
      assert.equal([...element.querySelectorAll(".highlight .region")].some(visible), true);
      assert.equal(visible(component.refs.cursorsAndInput.refs.hiddenInput), true);
      const scrollbar = component.refs.verticalScrollbar;
      scrollbar.flushScrollPosition();
      const rail = scrollbar.element.getBoundingClientRect();
      const thumb = scrollbar.element.querySelector(".scrollbar-thumb").getBoundingClientRect();
      assert.ok(rail.height <= viewport.height);
      assert.equal(scrollbar.props.scrollTop, component.getMaxScrollTop());
      assert.ok(Math.abs(thumb.bottom - rail.bottom) < 0.5 * 10 ** -0);
      assert.equal(scrollbar.element.scrollTop, 0);

      const line = element.querySelector(`.line[data-screen-row="${rows - 1}"]`);
      const rect = line.getBoundingClientRect();
      const logical = component.pixelPositionForMouseEvent({
        clientX: rect.left + 2,
        clientY: rect.top + rect.height / 2,
      });
      assert.equal(component.screenPositionForPixelPosition(logical).row, rows - 1);
    },
  );

  it("allows an explicit wrapping choice and preserves it in serialized editor state", () => {
    editor = new TextEditor({
      buffer: new TextBuffer("x\n".repeat(300000)),
      softWrapped: true,
      autoHeight: false,
    });
    assert.equal(editor.isSoftWrapped(), false);
    editor.setSoftWrapped(true);
    assert.equal(editor.isSoftWrapped(), true);
    assert.equal(editor.serialize().largeDocumentWrapEnabled, true);
    editor.setSoftWrapped(false);
    assert.equal(editor.getSoftWrapColumn(), Infinity);
  });
});
