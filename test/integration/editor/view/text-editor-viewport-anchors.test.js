const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Text editor viewport anchors", () => {
  let editor, element, component;

  function build(lines) {
    editor = new TextEditor({ autoHeight: false, softWrapped: false });
    editor.setText(lines.join("\n"));
    element = editor.getElement();
    element.style.height = "340px";
    element.style.width = "600px";
    globalThis.attachToDOM(element);
    component = element.getComponent();
    component.updateSync();
  }

  function addBlock(row, position, height) {
    const item = document.createElement("div");
    item.style.height = `${height}px`;
    editor.decorateMarker(editor.markBufferPosition([row, 0]), {
      type: "block",
      position,
      item,
    });
    component.updateSync();
  }

  function scrollTo(top) {
    component.setScrollTop(top);
    component.updateSync();
  }

  function blockTop(row, position) {
    return position === "before"
      ? component.pixelPositionBeforeBlocksForRow(row)
      : component.pixelPositionAfterBlocksForRow(row) + component.getLineHeight();
  }

  afterEach(() => {
    editor?.destroy();
    element?.remove();
  });

  for (const position of ["before", "after"]) {
    it(`keeps the viewport at the same offset inside a block ${position} a line on remeasurement`, () => {
      build(Array.from({ length: 240 }, (_, row) => `row-${row}`));
      addBlock(100, position, 400);
      scrollTo(blockTop(100, position) + 150.25);
      const previousLineHeight = component.getLineHeight();

      element.style.lineHeight = `${previousLineHeight + 6}px`;
      component.didUpdateStyles();
      component.updateSync();

      assert.ok(component.getLineHeight() > previousLineHeight);
      assert.ok(
        Math.abs(component.getScrollTop() - blockTop(100, position) - 150.25) < 0.5 * 10 ** -5,
      );
    });
  }

  it("keeps the offset within a partially visible text row on line-height changes", () => {
    build(Array.from({ length: 240 }, (_, row) => `row-${row}`));
    scrollTo(component.pixelPositionAfterBlocksForRow(100) + 5.25);
    element.style.lineHeight = `${component.getLineHeight() + 6}px`;
    component.didUpdateStyles();
    component.updateSync();

    assert.equal(component.getFirstVisibleRow(), 100);
    assert.ok(
      Math.abs(component.getScrollTop() - component.pixelPositionAfterBlocksForRow(100) - 5.25) <
        0.5 * 10 ** -5,
    );
  });

  it("anchors the visible text at the cursor when wrapping moves it away from a preceding block", () => {
    const lines = Array.from({ length: 240 }, (_, row) => `row-${row}`);
    lines[100] = "alpha beta gamma delta ".repeat(20);
    build(lines);
    addBlock(100, "before", 120);
    editor.setCursorBufferPosition([100, 192], { autoscroll: false });
    scrollTo(component.pixelPositionAfterBlocksForRow(100) - 43.25);

    editor.update({ softWrapped: true });
    component.updateSync();

    const row = editor.getCursorScreenPosition().row;
    assert.ok(row > 100);
    assert.ok(
      Math.abs(component.pixelPositionAfterBlocksForRow(row) - component.getScrollTop() - 43.25) <
        0.5 * 10 ** -5,
    );
  });

  for (const command of ["core:undo", "core:redo", "editor:unfold-current-row"]) {
    it(`leaves the reading position alone when ${command} has no work`, async () => {
      build(Array.from({ length: 240 }, (_, row) => `row-${row}`));
      editor.getBuffer().clearUndoStack();
      editor.setCursorBufferPosition([10, 0], { autoscroll: false });
      scrollTo(component.pixelPositionAfterBlocksForRow(150) + 1.25);
      const previousTop = component.getScrollTop();

      const dispatch = lumine.commands.dispatch(element, command);
      assert.notEqual(dispatch, null);
      await dispatch;
      component.updateSync();

      assert.equal(component.getFirstVisibleRow(), 150);
      assert.equal(component.getScrollTop(), previousTop);
    });
  }
});
