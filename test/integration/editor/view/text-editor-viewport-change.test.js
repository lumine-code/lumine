const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Viewport position through buffer changes", () => {
  let editor, buffer, component, element;

  function build(text, options = {}) {
    buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, scrollPastEnd: false, ...options });
    element = editor.getElement();
    element.style.height = "300px";
    element.style.width = "600px";
    globalThis.attachToDOM(element);
    component = element.getComponent();
    component.updateSync();
  }

  function scrollToRow(row) {
    const screenRow = editor.screenPositionForBufferPosition([row, 0]).row;
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(screenRow) + 1.25);
    component.updateSync();
  }

  function expectViewportAtRow(row) {
    component.updateSync();
    const screenRow = component.getFirstVisibleRow();
    assert.deepEqual(editor.bufferPositionForScreenPosition([screenRow, 0]).serialize(), [row, 0]);
    assert.ok(
      Math.abs(
        element.getScrollTop() - component.pixelPositionAfterBlocksForRow(screenRow) - 1.25,
      ) <
        0.5 * 10 ** -5,
    );
  }

  function makeLines(count) {
    return Array.from({ length: count }, (_, row) =>
      row < 1000 ? `row-${row}:${" word".repeat(30)}` : `row-${row}`,
    ).join("\n");
  }

  function makeBlockItem() {
    const item = document.createElement("div");
    item.style.height = "80px";
    return item;
  }

  afterEach(() => {
    editor?.destroy();
    element?.remove();
  });

  it("keeps the top row when a text observer reads the reduced scroll extent", () => {
    build(makeLines(300));
    scrollToRow(275);
    const originalTop = element.getScrollTop();
    let observedTop;
    buffer.onDidChangeText(() => {
      observedTop = element.getScrollTop();
    });

    buffer.delete([
      [20, 0],
      [60, 0],
    ]);

    assert.ok(observedTop < originalTop);
    expectViewportAtRow(235);
  });

  it("keeps the text edge when an edit moves a block from above it to below it", () => {
    const lines = Array.from({ length: 150 }, (_, row) => `row-${row}`);
    lines.fill("", 11, 13);
    build(lines.join("\n"));
    const item = document.createElement("div");
    item.style.height = "80px";
    const marker = editor.markBufferPosition([12, 0], { invalidate: "never" });
    editor.decorateMarker(marker, { type: "block", position: "after", item });
    component.updateSync();
    scrollToRow(13);

    buffer.delete([
      [12, 0],
      [13, 0],
    ]);

    assert.deepEqual(marker.getStartBufferPosition().serialize(), [12, 0]);
    assert.equal(editor.lineTextForBufferRow(12), "row-13");
    expectViewportAtRow(12);
  });

  it("keeps a passive split on its text when another editor inserts lines at its top", () => {
    build(makeLines(500), { softWrapped: true });
    scrollToRow(200);
    const copy = editor.copy();
    try {
      copy.setCursorBufferPosition([200, 0], { autoscroll: false });
      copy.insertText("prefix\n".repeat(8));
      expectViewportAtRow(208);
    } finally {
      copy.destroy();
    }
  });

  it("keeps a hidden wrapped view's index cold during a split's distant line insertion", () => {
    const readingRow = 9000;
    build(makeLines(12000), { softWrapped: true });
    scrollToRow(readingRow);
    const foreground = editor.copy();
    const foregroundView = foreground.getElement();
    try {
      foregroundView.style.height = "300px";
      foregroundView.style.width = "600px";
      globalThis.attachToDOM(foregroundView);
      foregroundView.getComponent().updateSync();
      foreground.setScrollTopRow(0);
      foreground.setCursorBufferPosition([5, 0], { autoscroll: false });

      element.remove();
      const previousWrapColumn = editor.getSoftWrapColumn();
      editor.update({ softWrapMaxColumn: 40 });
      assert.ok(editor.getSoftWrapColumn() < previousWrapColumn);
      assert.equal(component.visible, false);
      assert.ok(editor.displayLayer.indexedBufferRowCount < 64);
      const { bufferPosition } = component.pendingReflowScrollAnchor;

      foreground.insertText("inserted\n");
      // Publication may index the edit's surrounding rows, but must not walk
      // to the hidden viewport to check whether the insertion was at its top.
      assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

      const state = editor.serializeViewState();
      assert.deepEqual(state.scrollAnchor.bufferPosition, [
        bufferPosition.row + 1,
        bufferPosition.column,
      ]);
      assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

      globalThis.attachToDOM(element);
      expectViewportAtRow(readingRow + 1);
      assert.equal(editor.lineTextForBufferRow(readingRow + 1), `row-${readingRow}`);
    } finally {
      foreground.destroy();
      foregroundView.remove();
    }
  });

  it("defers remapping a distant block when a hidden editor rewraps", () => {
    const readingRow = 9000;
    const blockRow = readingRow + 5;
    build(makeLines(12000), { softWrapped: true });
    const item = makeBlockItem();
    const marker = editor.markBufferPosition([blockRow, 0], { invalidate: "never" });
    editor.decorateMarker(marker, { type: "block", position: "before", item });
    scrollToRow(readingRow);
    assert.equal(item.isConnected, true);

    element.remove();
    const previousWrapColumn = editor.getSoftWrapColumn();
    editor.update({ softWrapMaxColumn: 40 });
    assert.ok(editor.getSoftWrapColumn() < previousWrapColumn);
    assert.equal(component.visible, false);
    assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

    globalThis.attachToDOM(element);
    expectViewportAtRow(readingRow);
    const screenRow = editor.screenPositionForBufferPosition([blockRow, 0]).row;
    assert.ok(
      Math.abs(component.heightForBlockDecorationsBeforeRow(screenRow) - 80) < 0.5 * 10 ** -5,
    );
    assert.equal(component.heightForBlockDecorationsBeforeRow(screenRow - 1), 0);
    assert.equal(item.isConnected, true);
  });

  it("shows a block added at an unadorned viewport boundary while the editor is hidden", () => {
    build(makeLines(150));
    element.remove();
    const item = makeBlockItem();
    editor.decorateMarker(editor.markBufferPosition([0, 0]), {
      type: "block",
      position: "before",
      item,
    });

    globalThis.attachToDOM(element);
    component.updateSync();

    assert.equal(element.getScrollTop(), 0);
    assert.equal(item.isConnected, true);
    assert.ok(Math.abs(component.heightForBlockDecorationsBeforeRow(0) - 80) < 0.5 * 10 ** -5);
  });

  it("keeps the viewport origin when a block before the caret is first measured during reflow", () => {
    build(makeLines(150), { softWrapped: true });
    element.setUpdatedSynchronously(false);
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.decorateMarker(editor.markBufferPosition([0, 0]), {
      type: "block",
      position: "before",
      item: makeBlockItem(),
    });

    editor.update({ softWrapMaxColumn: 40 });
    component.updateSync();

    assert.equal(element.getScrollTop(), 0);
    assert.ok(Math.abs(component.heightForBlockDecorationsBeforeRow(0) - 80) < 0.5 * 10 ** -5);
  });

  for (const action of ["adding", "moving", "removing"]) {
    it(`keeps a pending hidden reflow cold when ${action} a block near the start`, () => {
      const readingRow = 9000;
      const originalBlockRow = 1;
      const movedBlockRow = 5;
      build(makeLines(12000), { softWrapped: true });
      const item = makeBlockItem();
      const marker = editor.markBufferPosition([originalBlockRow, 0], { invalidate: "never" });
      const addBlock = () =>
        editor.decorateMarker(marker, { type: "block", position: "before", item });
      const decoration = action === "adding" ? null : addBlock();
      scrollToRow(readingRow);

      element.remove();
      editor.update({ softWrapMaxColumn: 40 });
      assert.ok(component.pendingReflowScrollAnchor);
      assert.ok(editor.displayLayer.indexedBufferRowCount < 64);
      if (action === "adding") addBlock();
      else if (action === "moving") marker.setHeadBufferPosition([movedBlockRow, 0]);
      else decoration.destroy();
      assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

      globalThis.attachToDOM(element);
      expectViewportAtRow(readingRow);
      const blockHeightAt = (bufferRow) =>
        component.heightForBlockDecorationsBeforeRow(
          editor.screenPositionForBufferPosition([bufferRow, 0]).row,
        );
      assert.ok(
        Math.abs(blockHeightAt(originalBlockRow) - (action === "adding" ? 80 : 0)) < 0.5 * 10 ** -5,
      );
      assert.ok(
        Math.abs(blockHeightAt(movedBlockRow) - (action === "moving" ? 80 : 0)) < 0.5 * 10 ** -5,
      );
    });
  }

  it("preserves a hidden split's exact top through a boundary insertion and a reverted edit", () => {
    build(makeLines(500), { softWrapped: true });
    scrollToRow(200);
    element.remove();

    buffer.insert([200, 0], "prefix\n");
    buffer.transact(() => {
      buffer.delete([
        [180, 0],
        [220, 0],
      ]);
      buffer.abortTransaction();
    });
    buffer.insert([20, 0], "earlier\n");

    globalThis.attachToDOM(element);
    expectViewportAtRow(202);
    assert.match(editor.lineTextForBufferRow(202), /^row-200:/);
  });

  it("lets a hidden view's queued reveal take priority over a line insertion at its top", () => {
    build(makeLines(500), { softWrapped: true });
    scrollToRow(200);
    element.remove();

    editor.scrollToBufferPosition([280, 0], { mode: "center" });
    buffer.insert([200, 0], "prefix\n");

    globalThis.attachToDOM(element);
    component.updateSync();
    const target = editor.screenPositionForBufferPosition([281, 0]).row;
    assert.ok(target >= component.getFirstVisibleRow());
    assert.ok(target <= component.getLastVisibleRow());
  });

  it("preserves a hidden view's pending reflow when a deletion restores wrapping", () => {
    build(makeLines(300010), { softWrapped: true });
    assert.equal(editor.isSoftWrapped(), false);
    scrollToRow(1500);
    element.remove();
    editor.update({ tabLength: 8 });
    assert.ok(component.pendingReflowScrollAnchor);

    buffer.delete([[2000, 0], buffer.getEndPosition()]);

    assert.equal(editor.isSoftWrapped(), true);
    globalThis.attachToDOM(element);
    expectViewportAtRow(1500);
  });

  it("releases reflow position trackers after a no-op reset and on editor destruction", () => {
    build(makeLines(500), { softWrapped: true });
    scrollToRow(200);
    const peer = new TextEditor({ buffer });
    const trackerCount = () => buffer.transactionPositions?.size ?? 0;
    try {
      element.remove();
      editor.finishUpdate({ tabLength: editor.getTabLength() });
      assert.equal(component.pendingReflowScrollAnchor, null);
      assert.equal(trackerCount(), 0);

      editor.update({ softWrapMaxColumn: 40 });
      assert.equal(trackerCount(), 1);
      editor.destroy();
      assert.equal(trackerCount(), 0);
    } finally {
      peer.destroy();
    }
  });

  it("keeps the top row when an append enables the large-document view", () => {
    build(makeLines(2000), { softWrapped: true });
    assert.equal(editor.isSoftWrapped(), true);
    scrollToRow(500);

    buffer.append("\nmore".repeat(300010));

    assert.equal(editor.isSoftWrapped(), false);
    expectViewportAtRow(500);
  });

  it("maps the top row across edits around a large-document projection change", () => {
    build(makeLines(300010), { softWrapped: true });
    assert.equal(editor.isSoftWrapped(), false);
    scrollToRow(500);

    editor.transact(() => {
      buffer.insert([15, 0], "inserted\n".repeat(10));
      buffer.delete([[2000, 0], buffer.getEndPosition()]);
      buffer.insert([100, 0], "inserted\n".repeat(10));
    });

    assert.equal(editor.isSoftWrapped(), true);
    expectViewportAtRow(520);
  });

  it("maps the top row through disjoint prepared edits that restore wrapping", async () => {
    build(makeLines(300010), { softWrapped: true });
    assert.equal(editor.isSoftWrapped(), false);
    scrollToRow(500);

    await buffer.applyTextEdits([
      {
        range: [
          [15, 0],
          [15, 0],
        ],
        text: "inserted\n".repeat(10),
      },
      { range: [[2000, 0], buffer.getEndPosition()], text: "" },
    ]);

    assert.equal(editor.isSoftWrapped(), true);
    expectViewportAtRow(510);
  });

  it("preserves each split's viewport when wrapping returns", () => {
    build(makeLines(300010), { softWrapped: true });
    scrollToRow(500);
    const copy = editor.copy();
    const view = copy.getElement();
    try {
      view.style.height = "300px";
      view.style.width = "600px";
      globalThis.attachToDOM(view);
      const copyComponent = view.getComponent();
      copyComponent.updateSync();
      copyComponent.setScrollTop(copyComponent.pixelPositionAfterBlocksForRow(700) + 1.25);
      copyComponent.updateSync();

      buffer.delete([[2000, 0], buffer.getEndPosition()]);

      expectViewportAtRow(500);
      copyComponent.updateSync();
      assert.equal(copy.isSoftWrapped(), true);
      const screenRow = copyComponent.getFirstVisibleRow();
      assert.deepEqual(copy.bufferPositionForScreenPosition([screenRow, 0]).serialize(), [700, 0]);
      assert.ok(
        Math.abs(
          view.getScrollTop() - copyComponent.pixelPositionAfterBlocksForRow(screenRow) - 1.25,
        ) <
          0.5 * 10 ** -5,
      );
    } finally {
      copy.destroy();
      view.remove();
    }
  });
});
