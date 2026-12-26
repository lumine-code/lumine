const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const TextEditor = require("../../../src/editor/text-editor");
const TextEditorComponent = require("../../../src/editor/view/text-editor-component");

describe("Collapsing whitespace preserves the reading position", () => {
  let editor, component;
  afterEach(() => {
    editor?.destroy();
    component?.element.remove();
  });

  function build(text, options = {}) {
    editor = new TextEditor({ softWrapped: false, autoHeight: false, ...options });
    editor.setText(text);
    component = new TextEditorComponent({ model: editor });
    component.element.style.height = "300px";
    component.element.style.width = "600px";
    globalThis.attachToDOM(component.element);
    component.updateSync();
  }

  it("keeps the same content and cursor offset when blank runs change on both sides of the viewport", () => {
    build(Array.from({ length: 150 }, (_, row) => `line-${row}\n\n\n\n`).join(""));
    editor.setCursorBufferPosition([400, 3]);
    component.updateSync();
    const lineHeight = component.getLineHeight();
    component.setScrollTop(component.pixelPositionBeforeBlocksForRow(400) + 0.25 * lineHeight);
    component.updateSync();
    const offset =
      component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
      component.getScrollTop();
    editor.collapseBlankLines();
    component.updateSync();
    assert.equal(editor.lineTextForBufferRow(editor.getCursorBufferPosition().row), "line-100");
    assert.equal(editor.getCursorBufferPosition().column, 3);
    const after =
      component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
      component.getScrollTop();

    assert.ok(Math.abs(after - offset) < 1);
  });

  it("keeps the top of a wrapped viewport when dispatched as an undo-grouped command", async () => {
    const lines = Array.from({ length: 160 }, (_, row) => `line-${row}`);
    lines[70] += " wrapped text".repeat(20);
    lines.fill("", 20, 40);
    lines.fill("", 85, 95);
    const text = lines.join("\n");
    const undoGroupingInterval = 10_000;
    build(text, { softWrapped: true, undoGroupingInterval });
    const buffer = editor.getBuffer();
    buffer.clearUndoStack();
    editor.transact(undoGroupingInterval, () => buffer.insert([0, 0], "# "));
    editor.setCursorBufferPosition([81, 3], { autoscroll: false });
    component.updateSync();

    const topScreenRow = editor.screenPositionForBufferPosition([80, 0]).row;
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(topScreenRow) + offset);
    component.updateSync();

    await lumine.commands.dispatch(component.element, "editor:collapse-blank-lines");
    component.updateSync();

    const firstVisible = editor.bufferPositionForScreenPosition([
      component.getFirstVisibleRow(),
      0,
    ]);
    assert.equal(editor.lineTextForBufferRow(firstVisible.row), "line-80");
    const newTopRow = editor.screenPositionForBufferPosition([61, 0]).row;
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(newTopRow),
        offset,
        5,
      ),
    );
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [62, 3]);
    editor.undo();
    assert.equal(editor.getText(), text);
  });

  it("restores the original anchor after a caller's enclosing transaction publishes", () => {
    const lines = Array.from({ length: 300 }, (_, row) => `row-${row}`);
    lines.fill("", 30, 60);
    lines.fill("", 165, 190);
    build(lines.join("\n"));
    const markerCount = editor.getMarkerCount();
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(150) + offset);
    component.updateSync();

    editor.transact(() => {
      editor.collapseBlankLines();
      editor.collapseBlankLines();
    });

    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "row-150");
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(121),
        offset,
        5,
      ),
    );
    assert.equal(editor.getMarkerCount(), markerCount);
  });

  it("keeps the original anchor when the caller edits above it before collapsing blank lines", () => {
    const lines = Array.from({ length: 300 }, (_, row) => `row-${row}`);
    lines.fill("", 30, 60);
    lines.fill("", 165, 190);
    build(lines.join("\n"));
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(150) + offset);
    component.updateSync();

    editor.transact(() => {
      editor.getBuffer().insert([0, 0], "prefix\n".repeat(12));
      editor.collapseBlankLines();
    });

    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "row-150");
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(133),
        offset,
        5,
      ),
    );
  });

  it("releases a pending anchor when a nested transaction rolls back inside a committed one", () => {
    const text = Array.from({ length: 150 }, (_, row) => `row-${row}\n\n\n\n`).join("");
    build(text);
    const buffer = editor.getBuffer();
    const markerCount = editor.getMarkerCount();
    const top = component.pixelPositionAfterBlocksForRow(203) + 1;
    component.setScrollTop(top);
    component.updateSync();

    editor.transact(() => {
      editor.transact(() => {
        editor.collapseBlankLines();
        buffer.abortTransaction();
      });
    });

    assert.equal(buffer.getText(), text);
    assert.equal(editor.getMarkerCount(), markerCount);
    assert.equal(component.getScrollTop(), top);
  });

  it("restores an outer anchor when an inner rollback restores its deleted text", () => {
    const lines = Array.from({ length: 300 }, (_, row) => `row-${row}`);
    lines.fill("", 10, 25);
    build(lines.join("\n"));
    const buffer = editor.getBuffer();
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(150) + offset);
    component.updateSync();

    editor.transact(() => {
      editor.collapseBlankLines();
      editor.transact(() => {
        buffer.delete([
          [125, 0],
          [160, 0],
        ]);
        buffer.abortTransaction();
      });
    });

    component.updateSync();
    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "row-150");
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(136),
        offset,
        5,
      ),
    );
  });

  it("keeps the top through an observer's edit during prepared collapse publication", async () => {
    const lines = Array.from({ length: 4600 }, (_, row) => `row-${row}`);
    lines.fill("", 10, 25);
    build(lines.join("\n"));
    const buffer = editor.getBuffer();
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(200) + offset);
    component.updateSync();
    const subscription = buffer.onDidChangeText(() => {
      subscription.dispose();
      buffer.insert([0, 0], "prefix\n".repeat(20));
    });

    await editor.collapseBlankLines();

    component.updateSync();
    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "row-200");
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(206),
        offset,
        5,
      ),
    );
  });

  for (const rowCount of [240, 4200]) {
    it(`keeps the top of a wrapped viewport when collapsing content spaces in ${rowCount} rows`, async () => {
      build(
        Array.from(
          { length: rowCount },
          (_, row) =>
            `row-${row}: ${"alpha          beta          gamma          ".repeat(3)}omega`,
        ).join("\n"),
        { softWrapped: true },
      );
      const topRow = editor.screenPositionForBufferPosition([90, 0]).row;
      const offset = 0.25 * component.getLineHeight();
      assert.ok(topRow > 90);
      component.setScrollTop(component.pixelPositionAfterBlocksForRow(topRow) + offset);
      component.updateSync();

      await lumine.commands.dispatch(component.element, "editor:collapse-content-spaces");
      component.updateSync();

      const newTopRow = editor.screenPositionForBufferPosition([90, 0]).row;
      assert.ok(newTopRow < topRow);
      assert.equal(component.getFirstVisibleRow(), newTopRow);
      assert.ok(
        isCloseTo(
          component.getScrollTop() - component.pixelPositionAfterBlocksForRow(newTopRow),
          offset,
          5,
        ),
      );
    });
  }

  for (const scrollPastEnd of [false, true]) {
    for (const topOffset of [0, 0.25]) {
      it(`keeps the top content near EOF with scrollPastEnd=${scrollPastEnd} and offset=${topOffset}, even when text observers read the viewport`, () => {
        const lines = Array.from({ length: 100 }, (_, row) => `line-${row}`);
        lines.fill("", 10, 17);
        lines.fill("", 85, 97);
        build(lines.join("\n"), { scrollPastEnd });
        const lineHeight = component.getLineHeight();
        component.element.style.height = `${20.5 * lineHeight}px`;
        component.updateSync();
        editor.setCursorBufferPosition([80, 3], { autoscroll: false });
        component.setScrollTop((79 + topOffset) * lineHeight);
        component.updateSync();
        const offset = component.pixelPositionAfterBlocksForRow(79) - component.getScrollTop();
        editor.getBuffer().onDidChangeText(() => component.getScrollTop());

        editor.collapseBlankLines();
        for (let update = 0; update < 3; update++) component.updateSync();

        assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "line-79");
        assert.ok(
          isCloseTo(
            component.pixelPositionAfterBlocksForRow(73) - component.getScrollTop(),
            offset,
            5,
          ),
        );
        assert.equal(editor.getScrollPastEnd(), scrollPastEnd);

        const scrollTop = component.getScrollTop();
        editor.collapseBlankLines();
        component.updateSync();
        assert.ok(isCloseTo(component.getScrollTop(), scrollTop, 5));

        if (!scrollPastEnd) {
          const naturalMaximum = Math.round(
            component.getContentHeight() - component.getScrollContainerClientHeight(),
          );
          assert.ok(scrollTop > naturalMaximum);
          component.setScrollTop(scrollTop - lineHeight);
          component.updateSync();
          assert.ok(Math.abs(component.getMaxScrollTop() - (scrollTop - lineHeight)) <= 1);
          component.setScrollTop(0);
          component.updateSync();
          component.setScrollTop(scrollTop);
          assert.equal(component.getScrollTop(), naturalMaximum);
        }
      });
    }
  }

  it("keeps the top text when a surviving block moves from a deleted blank line to after it", () => {
    const lines = Array.from({ length: 150 }, (_, row) => `line-${row}`);
    lines.fill("", 11, 13);
    build(lines.join("\n"));
    const item = document.createElement("div");
    item.style.height = "80px";
    editor.decorateMarker(editor.markBufferPosition([12, 0], { invalidate: "never" }), {
      type: "block",
      position: "after",
      item,
    });
    component.updateSync();
    const lineHeight = component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(13) + 0.25 * lineHeight);
    component.updateSync();
    const offset = component.pixelPositionAfterBlocksForRow(13) - component.getScrollTop();

    editor.collapseBlankLines();
    component.updateSync();

    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "line-13");
    assert.ok(
      isCloseTo(component.pixelPositionAfterBlocksForRow(12) - component.getScrollTop(), offset, 5),
    );
  });

  it("does not carry the temporary EOF space to a replacement editor", () => {
    const lines = Array.from({ length: 100 }, (_, row) => `line-${row}`);
    lines.fill("", 85, 97);
    build(lines.join("\n"));
    const lineHeight = component.getLineHeight();
    component.element.style.height = `${20.5 * lineHeight}px`;
    component.updateSync();
    component.setScrollTop(79.25 * lineHeight);
    editor.collapseBlankLines();
    component.updateSync();
    assert.ok(
      component.getScrollTop() >
        component.getContentHeight() - component.getScrollContainerClientHeight(),
    );

    const previousEditor = editor;
    editor = new TextEditor({ autoHeight: false });
    editor.setText("short document");
    component.update({ ...component.props, model: editor });
    previousEditor.destroy();
    component.updateSync();

    assert.equal(component.getScrollTop(), 0);
    assert.equal(component.getMaxScrollTop(), 0);
  });

  for (const ending of ["\n", "\r\n"]) {
    it(`collapses a visible large document with ${JSON.stringify(ending)} endings and preserves its markers, viewport and undo`, async () => {
      const lines = Array.from({ length: 2400 }, (_, row) => `line-${row}`);
      const text = lines.map((line) => line + ending.repeat(4)).join("");
      build(text);
      const buffer = editor.getBuffer();
      const marker = buffer.markPosition([1, 0], { invalidate: "touch" });
      editor.setSelectedBufferRange(
        [
          [8000, 1],
          [8000, 4],
        ],
        { reversed: true, autoscroll: false },
      );
      component.updateSync();
      const lineHeight = component.getLineHeight();
      component.setScrollTop(component.pixelPositionAfterBlocksForRow(8000) + 0.25 * lineHeight);
      component.updateSync();
      const offset = component.pixelPositionAfterBlocksForRow(8000) - component.getScrollTop();
      const markers = editor.getMarkerCount();
      const selection = editor.getSelectedBufferRange();
      buffer.onDidChangeText(() => component.getScrollTop());
      buffer.clearUndoStack();

      await editor.collapseBlankLines();
      component.updateSync();

      assert.equal(buffer.getText(), lines.map((line) => line + ending.repeat(2)).join(""));
      assert.equal(marker.isValid(), true);
      assert.deepEqual(marker.getStartPosition().serialize(), [1, 0]);
      assert.equal(editor.getMarkerCount(), markers);
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [4000, 1],
        [4000, 4],
      ]);
      assert.equal(editor.getLastSelection().isReversed(), true);
      assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "line-2000");
      assert.ok(
        isCloseTo(
          component.pixelPositionAfterBlocksForRow(4000) - component.getScrollTop(),
          offset,
          5,
        ),
      );
      editor.undo();
      assert.equal(buffer.getText(), text);
      assert.deepEqual(editor.getSelectedBufferRange(), selection);
      editor.redo();
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [4000, 1],
        [4000, 4],
      ]);
    });
  }

  it("preserves a viewport change made while a large collapse is preparing", async () => {
    const text = Array.from({ length: 2400 }, (_, row) => `row-${row}\n\n\n\n`).join("");
    build(text);
    const offset = 0.25 * component.getLineHeight();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(300) + offset);
    component.updateSync();

    const pending = editor.collapseBlankLines();
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(900) + offset);
    component.updateSync();
    await pending;
    component.updateSync();

    assert.equal(editor.lineTextForBufferRow(component.getFirstVisibleRow()), "row-225");
    assert.ok(
      isCloseTo(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(450),
        offset,
        5,
      ),
    );
  });

  it("preserves newer scroll when a large collapse makes no changes or is cancelled", async () => {
    const text = "line\r\n\r\n".repeat(2400);
    build(text);
    const buffer = editor.getBuffer();
    const markers = editor.getMarkerCount();
    buffer.clearUndoStack();

    const setTopRow = (row) => {
      component.setScrollTop(component.pixelPositionAfterBlocksForRow(row) + 1);
      component.updateSync();
      return component.getScrollTop();
    };
    setTopRow(300);
    const noEdits = editor.collapseBlankLines();
    const scrollAfterNoEdits = setTopRow(900);
    await noEdits;

    assert.equal(buffer.getText(), text);
    assert.equal(editor.getMarkerCount(), markers);
    assert.equal(component.getScrollTop(), scrollAfterNoEdits);
    assert.equal(buffer.undo(), false);

    editor.setText("line\r\n\r\n\r\n".repeat(2400));
    const original = buffer.getText();
    buffer.clearUndoStack();
    setTopRow(300);
    const pending = editor.collapseBlankLines();
    const scrollBeforeCancellation = setTopRow(900);
    editor.setCursorBufferPosition([900, 0], { autoscroll: false });
    await assert.rejects(pending, { code: "ERR_STALE_EDIT" });
    assert.equal(buffer.getText(), original);
    assert.equal(editor.getMarkerCount(), markers);
    assert.equal(component.getScrollTop(), scrollBeforeCancellation);
    assert.equal(buffer.undo(), false);

    setTopRow(300);
    const controller = new AbortController();
    const aborted = editor.collapseBlankLines({ signal: controller.signal });
    const scrollBeforeAbort = setTopRow(900);
    controller.abort();
    await assert.rejects(aborted, { name: "AbortError" });

    assert.equal(buffer.getText(), original);
    assert.equal(editor.getMarkerCount(), markers);
    assert.equal(component.getScrollTop(), scrollBeforeAbort);
    assert.equal(buffer.undo(), false);
  });

  it("keeps a cursor on the first blank line that survives the collapse", () => {
    build("one\n\n\n\ntwo\n");
    editor.setCursorBufferPosition([1, 0]);
    editor.collapseBlankLines();
    assert.equal(editor.getText(), "one\n\ntwo\n");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
  });

  for (const ending of ["\n", "\r\n", "\r"]) {
    it(`preserves ${JSON.stringify(ending)} endings and restores selections on undo`, () => {
      const text = `one${ending.repeat(4)}two${ending}`;
      build(text);
      const buffer = editor.getBuffer();
      const position = buffer.positionForCharacterIndex(3 + ending.length);
      editor.setCursorBufferPosition(position);
      buffer.clearUndoStack();
      editor.collapseBlankLines();
      assert.equal(editor.getText(), `one${ending.repeat(2)}two${ending}`);
      assert.deepEqual(editor.getCursorBufferPosition(), position);
      editor.undo();
      assert.equal(editor.getText(), text);
      assert.deepEqual(editor.getCursorBufferPosition(), position);
      editor.redo();
      assert.equal(editor.getText(), `one${ending.repeat(2)}two${ending}`);
    });
  }

  it("does not move the viewport for deletions below it or overshoot a deleted top row", () => {
    build(Array.from({ length: 100 }, (_, row) => `line-${row}\n`).join(""));
    const buffer = editor.getBuffer();
    const lineHeight = component.getLineHeight();
    component.setScrollTop(20.25 * lineHeight);
    buffer.delete([
      [40, 0],
      [50, 0],
    ]);
    component.updateSync();
    assert.equal(component.getScrollTop(), 20.25 * lineHeight);
    buffer.delete([
      [10, 0],
      [30, 0],
    ]);
    component.updateSync();
    assert.equal(component.getScrollTop(), 10.25 * lineHeight);
  });
});
