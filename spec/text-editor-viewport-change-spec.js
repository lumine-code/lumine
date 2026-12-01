const TextBuffer = require("../src/text-buffer");
const TextEditor = require("../src/text-editor");

describe("Viewport position through buffer changes", () => {
  let editor, buffer, component, element;

  function build(text, options = {}) {
    buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, scrollPastEnd: false, ...options });
    element = editor.getElement();
    element.style.height = "300px";
    element.style.width = "600px";
    jasmine.attachToDOM(element);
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
    expect(editor.bufferPositionForScreenPosition([screenRow, 0])).toEqual([row, 0]);
    expect(
      element.getScrollTop() - component.pixelPositionAfterBlocksForRow(screenRow),
    ).toBeCloseTo(1.25, 5);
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

    expect(observedTop).toBeLessThan(originalTop);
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

    expect(marker.getStartBufferPosition()).toEqual([12, 0]);
    expect(editor.lineTextForBufferRow(12)).toBe("row-13");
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
      jasmine.attachToDOM(foregroundView);
      foregroundView.getComponent().updateSync();
      foreground.setScrollTopRow(0);
      foreground.setCursorBufferPosition([5, 0], { autoscroll: false });

      element.remove();
      const previousWrapColumn = editor.getSoftWrapColumn();
      editor.update({ softWrapMaxColumn: 40 });
      expect(editor.getSoftWrapColumn()).toBeLessThan(previousWrapColumn);
      expect(component.visible).toBe(false);
      expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);
      const { bufferPosition } = component.pendingReflowScrollAnchor;

      foreground.insertText("inserted\n");
      // Publication may index the edit's surrounding rows, but must not walk
      // to the hidden viewport to check whether the insertion was at its top.
      expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

      const state = editor.serializeViewState();
      expect(state.scrollAnchor.bufferPosition).toEqual([
        bufferPosition.row + 1,
        bufferPosition.column,
      ]);
      expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

      jasmine.attachToDOM(element);
      expectViewportAtRow(readingRow + 1);
      expect(editor.lineTextForBufferRow(readingRow + 1)).toBe(`row-${readingRow}`);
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
    expect(item.isConnected).toBe(true);

    element.remove();
    const previousWrapColumn = editor.getSoftWrapColumn();
    editor.update({ softWrapMaxColumn: 40 });
    expect(editor.getSoftWrapColumn()).toBeLessThan(previousWrapColumn);
    expect(component.visible).toBe(false);
    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

    jasmine.attachToDOM(element);
    expectViewportAtRow(readingRow);
    const screenRow = editor.screenPositionForBufferPosition([blockRow, 0]).row;
    expect(component.heightForBlockDecorationsBeforeRow(screenRow)).toBeCloseTo(80, 5);
    expect(component.heightForBlockDecorationsBeforeRow(screenRow - 1)).toBe(0);
    expect(item.isConnected).toBe(true);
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

    jasmine.attachToDOM(element);
    component.updateSync();

    expect(element.getScrollTop()).toBe(0);
    expect(item.isConnected).toBe(true);
    expect(component.heightForBlockDecorationsBeforeRow(0)).toBeCloseTo(80, 5);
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

    expect(element.getScrollTop()).toBe(0);
    expect(component.heightForBlockDecorationsBeforeRow(0)).toBeCloseTo(80, 5);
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
      expect(component.pendingReflowScrollAnchor).toBeTruthy();
      expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);
      if (action === "adding") addBlock();
      else if (action === "moving") marker.setHeadBufferPosition([movedBlockRow, 0]);
      else decoration.destroy();
      expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

      jasmine.attachToDOM(element);
      expectViewportAtRow(readingRow);
      const blockHeightAt = (bufferRow) =>
        component.heightForBlockDecorationsBeforeRow(
          editor.screenPositionForBufferPosition([bufferRow, 0]).row,
        );
      expect(blockHeightAt(originalBlockRow)).toBeCloseTo(action === "adding" ? 80 : 0, 5);
      expect(blockHeightAt(movedBlockRow)).toBeCloseTo(action === "moving" ? 80 : 0, 5);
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

    jasmine.attachToDOM(element);
    expectViewportAtRow(202);
    expect(editor.lineTextForBufferRow(202)).toMatch(/^row-200:/);
  });

  it("lets a hidden view's queued reveal take priority over a line insertion at its top", () => {
    build(makeLines(500), { softWrapped: true });
    scrollToRow(200);
    element.remove();

    editor.scrollToBufferPosition([280, 0], { mode: "center" });
    buffer.insert([200, 0], "prefix\n");

    jasmine.attachToDOM(element);
    component.updateSync();
    const target = editor.screenPositionForBufferPosition([281, 0]).row;
    expect(target).toBeGreaterThanOrEqual(component.getFirstVisibleRow());
    expect(target).toBeLessThanOrEqual(component.getLastVisibleRow());
  });

  it("preserves a hidden view's pending reflow when a deletion restores wrapping", () => {
    build(makeLines(300010), { softWrapped: true });
    expect(editor.isSoftWrapped()).toBe(false);
    scrollToRow(1500);
    element.remove();
    editor.update({ tabLength: 8 });
    expect(component.pendingReflowScrollAnchor).toBeTruthy();

    buffer.delete([[2000, 0], buffer.getEndPosition()]);

    expect(editor.isSoftWrapped()).toBe(true);
    jasmine.attachToDOM(element);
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
      expect(component.pendingReflowScrollAnchor).toBeNull();
      expect(trackerCount()).toBe(0);

      editor.update({ softWrapMaxColumn: 40 });
      expect(trackerCount()).toBe(1);
      editor.destroy();
      expect(trackerCount()).toBe(0);
    } finally {
      peer.destroy();
    }
  });

  it("keeps the top row when an append enables the large-document view", () => {
    build(makeLines(2000), { softWrapped: true });
    expect(editor.isSoftWrapped()).toBe(true);
    scrollToRow(500);

    buffer.append("\nmore".repeat(300010));

    expect(editor.isSoftWrapped()).toBe(false);
    expectViewportAtRow(500);
  });

  it("maps the top row across edits around a large-document projection change", () => {
    build(makeLines(300010), { softWrapped: true });
    expect(editor.isSoftWrapped()).toBe(false);
    scrollToRow(500);

    editor.transact(() => {
      buffer.insert([15, 0], "inserted\n".repeat(10));
      buffer.delete([[2000, 0], buffer.getEndPosition()]);
      buffer.insert([100, 0], "inserted\n".repeat(10));
    });

    expect(editor.isSoftWrapped()).toBe(true);
    expectViewportAtRow(520);
  });

  it("maps the top row through disjoint prepared edits that restore wrapping", async () => {
    build(makeLines(300010), { softWrapped: true });
    expect(editor.isSoftWrapped()).toBe(false);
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

    expect(editor.isSoftWrapped()).toBe(true);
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
      jasmine.attachToDOM(view);
      const copyComponent = view.getComponent();
      copyComponent.updateSync();
      copyComponent.setScrollTop(copyComponent.pixelPositionAfterBlocksForRow(700) + 1.25);
      copyComponent.updateSync();

      buffer.delete([[2000, 0], buffer.getEndPosition()]);

      expectViewportAtRow(500);
      copyComponent.updateSync();
      expect(copy.isSoftWrapped()).toBe(true);
      const screenRow = copyComponent.getFirstVisibleRow();
      expect(copy.bufferPositionForScreenPosition([screenRow, 0])).toEqual([700, 0]);
      expect(
        view.getScrollTop() - copyComponent.pixelPositionAfterBlocksForRow(screenRow),
      ).toBeCloseTo(1.25, 5);
    } finally {
      copy.destroy();
      view.remove();
    }
  });
});
