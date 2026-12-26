const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("reading text", () => {
    it(".lineTextForScreenRow(row)", async () => {
      await enableJavaScript(editor);
      editor.foldBufferRow(4);
      assert.deepEqual(
        editor.lineTextForScreenRow(5),
        "    return sort(left).concat(pivot).concat(sort(right));",
      );
      assert.deepEqual(editor.lineTextForScreenRow(9), "};");
      assert.equal(editor.lineTextForScreenRow(10), undefined);
    });
  });

  describe(".deleteLine()", () => {
    it("deletes the first line when the cursor is there", () => {
      editor.getLastCursor().moveToTop();
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line1);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("deletes the last line when the cursor is there", () => {
      const count = buffer.getLineCount();
      const secondToLastLine = buffer.lineForRow(count - 2);
      assert.notEqual(buffer.lineForRow(count - 1), secondToLastLine);
      editor.getLastCursor().moveToBottom();
      editor.deleteLine();
      const newCount = buffer.getLineCount();
      assert.equal(buffer.lineForRow(newCount - 1), secondToLastLine);
      assert.equal(newCount, count - 1);
    });

    it("deletes whole lines when partial lines are selected", () => {
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 2],
      ]);
      const line2 = buffer.lineForRow(2);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line2);
      assert.notEqual(buffer.lineForRow(1), line2);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line2);
      assert.equal(buffer.getLineCount(), count - 2);
    });

    it("restores cursor position for multiple cursors", () => {
      const line = "0123456789".repeat(8);
      editor.setText((line + "\n").repeat(5));
      editor.setCursorScreenPosition([0, 5]);
      editor.addCursorAtScreenPosition([2, 8]);
      editor.deleteLine();

      const cursors = editor.getCursors();
      assert.equal(cursors.length, 2);
      assert.ok(isEqual(cursors[0].getScreenPosition(), [0, 5]));
      assert.ok(isEqual(cursors[1].getScreenPosition(), [1, 8]));
    });

    it("restores cursor position for multiple selections", () => {
      const line = "0123456789".repeat(8);
      editor.setText((line + "\n").repeat(5));
      editor.setSelectedBufferRanges([
        [
          [0, 5],
          [0, 8],
        ],
        [
          [2, 4],
          [2, 15],
        ],
      ]);
      editor.deleteLine();

      const cursors = editor.getCursors();
      assert.equal(cursors.length, 2);
      assert.ok(isEqual(cursors[0].getScreenPosition(), [0, 5]));
      assert.ok(isEqual(cursors[1].getScreenPosition(), [1, 4]));
    });

    it("deletes a line only once when multiple selections are on the same line", () => {
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 2],
        ],
        [
          [0, 4],
          [0, 5],
        ],
      ]);
      assert.notEqual(buffer.lineForRow(0), line1);

      editor.deleteLine();

      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("only deletes first line if only newline is selected on second line", () => {
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 0],
      ]);
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line1);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("deletes the entire region when invoke on a folded region", async () => {
      await enableJavaScript(editor);
      editor.foldBufferRow(1);
      editor.getLastCursor().moveToTop();
      editor.getLastCursor().moveDown();
      assert.equal(buffer.getLineCount(), 13);
      editor.deleteLine();
      assert.equal(buffer.getLineCount(), 4);
    });

    it("deletes the entire file from the bottom up", () => {
      const count = buffer.getLineCount();
      assert.ok(count > 0);
      for (let i = 0; i < count; i++) {
        editor.getLastCursor().moveToBottom();
        editor.deleteLine();
      }
      assert.equal(buffer.getLineCount(), 1);
      assert.equal(buffer.getText(), "");
    });

    it("deletes the entire file from the top down", () => {
      const count = buffer.getLineCount();
      assert.ok(count > 0);
      for (let i = 0; i < count; i++) {
        editor.getLastCursor().moveToTop();
        editor.deleteLine();
      }
      assert.equal(buffer.getLineCount(), 1);
      assert.equal(buffer.getText(), "");
    });

    describe("when soft wrap is enabled", () => {
      it("deletes the entire line that the cursor is on", () => {
        editor.setSoftWrapped(true);
        editor.setEditorWidthInChars(10);
        editor.setCursorBufferPosition([6]);

        const line7 = buffer.lineForRow(7);
        const count = buffer.getLineCount();
        assert.notEqual(buffer.lineForRow(6), line7);
        editor.deleteLine();
        assert.equal(buffer.lineForRow(6), line7);
        assert.equal(buffer.getLineCount(), count - 1);
      });
    });

    describe("when the line being deleted precedes a fold, and the command is undone", () => {
      it("restores the line and preserves the fold", async () => {
        await enableJavaScript(editor);
        editor.setCursorBufferPosition([4]);
        editor.foldCurrentRow();
        assert.ok(editor.isFoldedAtScreenRow(4));
        editor.setCursorBufferPosition([3]);
        editor.deleteLine();
        assert.ok(editor.isFoldedAtScreenRow(3));
        assert.equal(buffer.lineForRow(3), "    while(items.length > 0) {");
        editor.undo();
        assert.ok(editor.isFoldedAtScreenRow(4));
        assert.equal(
          buffer.lineForRow(3),
          "    var pivot = items.shift(), current, left = [], right = [];",
        );
      });
    });
  });
});
