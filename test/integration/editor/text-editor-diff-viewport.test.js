const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents, assertPixels } = require("../../helpers/editor-component");

describe("Text editor viewport during diff batches", () => {
  const { buildComponent } = useEditorComponents();

  function exercise(editor, component, versions, check) {
    const buffer = editor.getBuffer();
    const [before, after] = versions;
    for (const [edit, expected] of [
      [() => buffer.setTextViaDiff(after), after],
      [() => buffer.undo(), before],
      [() => buffer.redo(), after],
      [() => buffer.setTextViaDiff(before), before],
      [() => buffer.setTextViaDiff(after), after],
    ]) {
      edit();
      component.updateSync();
      assert.equal(buffer.getText(), expected);
      check();
    }
  }

  it("keeps the first visible line and its offset when rows wrap above and below it", () => {
    const text = (value) =>
      Array.from({ length: 80 }, (_, i) => `item ${i} ${value}\ncontext ${i}`).join("\n");
    const before = text("x");
    const after = text("012345678901234567890123456789");
    const { editor, component } = buildComponent({
      text: before,
      width: 260,
      height: 150,
      softWrapped: true,
      softWrapMinColumn: 19,
      softWrapMaxColumn: 19,
    });
    const row = 33;
    const top = () => component.pixelPositionAfterBlocksForRow(editor.screenRowForBufferRow(row));
    component.setScrollTop(top() + 3);
    component.updateSync();
    const check = () => {
      assert.equal(editor.bufferRowForScreenRow(component.getFirstVisibleRow()), row);
      assertPixels(component.getScrollTop(), top() + 3);
    };
    check();
    exercise(editor, component, [before, after], check);
  });

  it("does not advance to the following row when whole lines replace the top row", () => {
    const { editor, component } = buildComponent({
      text: "short\ncontext\n".repeat(80),
      width: 260,
      height: 150,
      softWrapped: true,
      softWrapMinColumn: 19,
      softWrapMaxColumn: 19,
    });
    const row = 32;
    const top = () => component.pixelPositionAfterBlocksForRow(editor.screenRowForBufferRow(row));
    component.setScrollTop(top() + 2.5);
    component.updateSync();
    editor.getBuffer().setTextInIndependentRanges(
      Array.from({ length: 80 }, (_, i) => ({
        range: [
          [2 * i, 0],
          [2 * i + 1, 0],
        ],
        text: "a replacement long enough to wrap\n",
      })),
    );
    component.updateSync();
    assert.equal(editor.bufferRowForScreenRow(component.getFirstVisibleRow()), row);
    assertPixels(component.getScrollTop(), top() + 2.5);
  });

  it("retains horizontal access to the longest visible line in a narrow unwrapped view", () => {
    const text = (value) =>
      Array.from(
        { length: 80 },
        (_, i) => `item ${i} ${value}\n${i === 17 ? "W".repeat(150) : "short"}`,
      ).join("\n");
    const before = text("x");
    const after = text("YY");
    const { editor, component } = buildComponent({
      text: before,
      width: 140,
      height: 180,
      softWrapped: false,
      unwrappedLineLengthLimit: Infinity,
    });
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(33));
    assert.equal(editor.lineLengthForScreenRow(35), 150);
    component.updateSync();
    const right = component.getMaxScrollLeft();
    assert.ok(right > component.getScrollContainerClientWidth());
    component.setScrollLeft(right);
    component.updateSync();
    exercise(editor, component, [before, after], () => {
      assertPixels(component.getMaxScrollLeft(), right);
      assertPixels(component.getScrollLeft(), right);
    });
  });
});
