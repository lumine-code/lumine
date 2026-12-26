const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Range = require("../../../src/text/range");
const TextEditor = require("../../../src/editor/text-editor");

describe("Fold range replacement", () => {
  let editor, copy, buffer, mode;

  function foldAt(block) {
    return new Range([block * 3, 7], [block * 3 + 2, 0]);
  }

  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("block {\n  value;\n}\n".repeat(42));
    buffer = editor.getBuffer();
    mode = buffer.getLanguageMode();
  });

  afterEach(() => {
    copy?.destroy();
    copy = null;
    editor.destroy();
  });

  for (const command of ["foldAll", "foldAllAtIndentLevel"]) {
    it(`publishes ${command} once, retaining matching markers and independent split folds`, async (t) => {
      editor.displayLayer.reset({ softWrapColumn: command === "foldAll" ? Infinity : 80 });
      const first = foldAt(0);
      const keptId = editor.foldBufferRange(first);
      const obsolete = foldAt(41);
      editor.foldBufferRange(obsolete);
      copy = editor.copy();
      const oldCount = editor.getScreenLineCount();
      const ranges = Array.from({ length: 40 }, (_, index) => foldAt(index));
      ranges.push(first);
      mode.getFoldableRanges = mode.getFoldableRangesAtIndentLevel = () => Promise.resolve(ranges);
      const geometry = t.mock.method(editor.displayLayer, "updateSpatialIndex");
      const layerUpdates = t.mock.fn();
      editor.displayLayer.foldsMarkerLayer.onDidUpdate(layerUpdates);
      const observed = [];
      editor.onDidChange(() => {
        observed.push({
          count: editor.getScreenLineCount(),
          folds: editor.displayLayer.foldRangesSnapshot().length,
        });
      });

      await editor[command](1);

      assert.equal(geometry.mock.callCount(), 1);
      assert.equal(layerUpdates.mock.callCount(), 1);
      assert.deepEqual(observed, [{ count: buffer.getLineCount() - 80, folds: ranges.length }]);
      assert.deepEqual(editor.displayLayer.bufferRangeForFold(keptId), first);
      assert.equal(editor.isFoldedAtBufferRow(obsolete.start.row), false);
      assert.equal(copy.isFoldedAtBufferRow(obsolete.start.row), true);
      assert.equal(copy.getScreenLineCount(), oldCount);

      await editor[command](1);
      assert.equal(geometry.mock.callCount(), 1);
      assert.equal(layerUpdates.mock.callCount(), 1);
      assert.equal(observed.length, 1);
    });
  }

  it("retains fold snapshots for text undo without adding a fold-only history entry", async () => {
    const range = foldAt(0);
    buffer.clearUndoStack();
    mode.getFoldableRanges = () => Promise.resolve([range]);
    await editor.foldAll();

    assert.equal(buffer.undo(), false);
    assert.deepEqual(editor.displayLayer.foldRangesSnapshot(), [range]);
    buffer.delete(range);
    assert.deepEqual(editor.displayLayer.foldRangesSnapshot(), []);
    buffer.undo();
    assert.deepEqual(editor.displayLayer.foldRangesSnapshot(), [range]);
  });

  it("reconciles committed folds before propagating a failing marker callback", async () => {
    const range = foldAt(0);
    const id = editor.foldBufferRange(range);
    const failure = new Error("fold observer failed");
    editor.displayLayer.foldsMarkerLayer.getMarker(id).onDidDestroy(() => {
      throw failure;
    });
    mode.getFoldableRanges = () => Promise.resolve([foldAt(2)]);

    await assert.rejects(editor.foldAll(), (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.deepEqual(editor.displayLayer.foldRangesSnapshot(), []);
    assert.equal(editor.getScreenLineCount(), buffer.getLineCount());
  });
});
