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
