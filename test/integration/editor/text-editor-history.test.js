const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const TextEditor = require("../../../src/editor/text-editor");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe(".undo() and .redo()", () => {
      it("undoes/redoes the last change", () => {
        editor.insertText("foo");
        editor.undo();
        assert.ok(!buffer.lineForRow(0).includes("foo"));

        editor.redo();
        assert.ok(buffer.lineForRow(0).includes("foo"));
      });

      it("batches the undo / redo of changes caused by multiple cursors", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([1, 0]);

        editor.insertText("foo");
        editor.backspace();

        assert.ok(buffer.lineForRow(0).includes("fovar"));
        assert.ok(buffer.lineForRow(1).includes("fo "));

        editor.undo();

        assert.ok(buffer.lineForRow(0).includes("foo"));
        assert.ok(buffer.lineForRow(1).includes("foo"));

        editor.redo();

        assert.ok(!buffer.lineForRow(0).includes("foo"));
        assert.ok(buffer.lineForRow(0).includes("fovar"));
      });

      it("restores cursors and selections to their states before and after undone and redone changes", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 0],
            [0, 0],
          ],
          [
            [1, 0],
            [1, 3],
          ],
        ]);
        editor.insertText("abc");

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 3],
            ],
            [
              [1, 3],
              [1, 3],
            ],
          ],
        );

        editor.setCursorBufferPosition([0, 0]);
        editor.setSelectedBufferRanges([
          [
            [2, 0],
            [2, 0],
          ],
          [
            [3, 0],
            [3, 0],
          ],
          [
            [4, 0],
            [4, 3],
          ],
        ]);
        editor.insertText("def");

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 3],
              [2, 3],
            ],
            [
              [3, 3],
              [3, 3],
            ],
            [
              [4, 3],
              [4, 3],
            ],
          ],
        );

        editor.setCursorBufferPosition([0, 0]);
        editor.undo();

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 0],
              [2, 0],
            ],
            [
              [3, 0],
              [3, 0],
            ],
            [
              [4, 0],
              [4, 3],
            ],
          ],
        );

        editor.undo();

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [1, 0],
              [1, 3],
            ],
          ],
        );

        editor.redo();

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 3],
            ],
            [
              [1, 3],
              [1, 3],
            ],
          ],
        );

        editor.redo();

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 3],
              [2, 3],
            ],
            [
              [3, 3],
              [3, 3],
            ],
            [
              [4, 3],
              [4, 3],
            ],
          ],
        );
      });

      it("restores the selected ranges after undo and redo", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 6],
            [1, 10],
          ],
          [
            [1, 22],
            [1, 27],
          ],
        ]);
        editor.delete();
        editor.delete();

        assert.equal(buffer.lineForRow(1), "  var = function( {");

        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 17],
              [1, 17],
            ],
          ],
        );

        editor.undo();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 18],
              [1, 18],
            ],
          ],
        );

        editor.undo();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 6],
              [1, 10],
            ],
            [
              [1, 22],
              [1, 27],
            ],
          ],
        );

        editor.redo();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 18],
              [1, 18],
            ],
          ],
        );
      });

      // Folds ride the undo history now: the buffer snapshots their markers
      // with every transaction, and the display layer is told when it puts
      // them back. Undo and redo therefore restore the folds as they stood at
      // the transaction boundary — a fold made after the edit is not carried
      // across the redo, because the recorded post-transaction state does not
      // contain it.
      it("restores a fold that an edit destroyed when the edit is undone", async () => {
        await enableJavaScript(editor);
        editor.foldBufferRow(1);
        editor.setSelectedBufferRange(
          [
            [1, 0],
            [10, Infinity],
          ],
          {
            preserveFolds: true,
          },
        );
        assert.ok(editor.isFoldedAtBufferRow(1));

        editor.insertText(dedent`          // testing
          function foo() {
            return 1 + 2;
          }        `);
        assert.ok(!editor.isFoldedAtBufferRow(1));

        editor.undo();
        assert.ok(editor.isFoldedAtBufferRow(1));

        editor.redo();
        assert.ok(!editor.isFoldedAtBufferRow(1));
      });

      it("folds the restored text as well as restoring the marker", async () => {
        await enableJavaScript(editor);
        editor.foldBufferRow(1);
        const foldedText = editor.getText();

        editor.setSelectedBufferRange([
          [1, 0],
          [10, Infinity],
        ]);
        editor.insertText("gone\n");
        assert.ok(!editor.isFoldedAtBufferRow(1));

        editor.undo();

        // The marker coming back is not enough on its own: the display layer
        // has to rebuild its spatial index, or the text renders unfolded while
        // the marker says otherwise.
        assert.ok(editor.isFoldedAtBufferRow(1));
        assert.equal(editor.getText(), foldedText);
      });

      it("keeps a fold that the undone edit never touched", async () => {
        await enableJavaScript(editor);
        editor.setCursorBufferPosition([0, 0]);
        editor.foldBufferRow(4);
        assert.ok(editor.isFoldedAtBufferRow(4));

        editor.insertText("// a comment\n");
        editor.undo();

        assert.ok(editor.isFoldedAtBufferRow(4));
      });
    });

    describe("::transact", () => {
      it("restores the selection when the transaction is undone/redone", () => {
        buffer.setText("1234");
        editor.setSelectedBufferRange([
          [0, 1],
          [0, 3],
        ]);

        editor.transact(() => {
          editor.delete();
          editor.moveToEndOfLine();
          editor.insertText("5");
          assert.equal(buffer.getText(), "145");
        });

        editor.undo();
        assert.equal(buffer.getText(), "1234");
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 1],
          [0, 3],
        ]);

        editor.redo();
        assert.equal(buffer.getText(), "145");
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 3],
          [0, 3],
        ]);
      });
    });

    describe("undo/redo restore selections of editor which initiated original change", () => {
      let editor1, editor2;

      beforeEach(async () => {
        editor1 = editor;
        editor2 = new TextEditor({ buffer: editor1.buffer });

        editor1.setText(dedent`
          aaaaaa
          bbbbbb
          cccccc
          dddddd
          eeeeee
        `);
      });

      it("[editor.transact] restore selection of change-initiated-editor", () => {
        editor1.setCursorBufferPosition([0, 0]);
        editor1.transact(() => editor1.insertText("1"));
        editor2.setCursorBufferPosition([1, 0]);
        editor2.transact(() => editor2.insertText("2"));
        editor1.setCursorBufferPosition([2, 0]);
        editor1.transact(() => editor1.insertText("3"));
        editor2.setCursorBufferPosition([3, 0]);
        editor2.transact(() => editor2.insertText("4"));

        assert.equal(
          editor1.getText(),
          dedent`
          1aaaaaa
          2bbbbbb
          3cccccc
          4dddddd
          eeeeee
        `,
        );

        editor2.setCursorBufferPosition([4, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [3, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [2, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [1, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [0, 0]);
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [0, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [1, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [2, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [3, 1]);
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor1.setCursorBufferPosition([4, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [3, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [2, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [1, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [0, 0]);
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [0, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [1, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [2, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [3, 1]);
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged
      });

      it("[manually group checkpoint] restore selection of change-initiated-editor", () => {
        const transact = (editor, fn) => {
          const checkpoint = editor.createCheckpoint();
          fn();
          editor.groupChangesSinceCheckpoint(checkpoint);
        };

        editor1.setCursorBufferPosition([0, 0]);
        transact(editor1, () => editor1.insertText("1"));
        editor2.setCursorBufferPosition([1, 0]);
        transact(editor2, () => editor2.insertText("2"));
        editor1.setCursorBufferPosition([2, 0]);
        transact(editor1, () => editor1.insertText("3"));
        editor2.setCursorBufferPosition([3, 0]);
        transact(editor2, () => editor2.insertText("4"));

        assert.equal(
          editor1.getText(),
          dedent`
          1aaaaaa
          2bbbbbb
          3cccccc
          4dddddd
          eeeeee
        `,
        );

        editor2.setCursorBufferPosition([4, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [3, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [2, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [1, 0]);
        editor1.undo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [0, 0]);
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [0, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [1, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [2, 1]);
        editor1.redo();
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [3, 1]);
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor1.setCursorBufferPosition([4, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [3, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [2, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [1, 0]);
        editor2.undo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [0, 0]);
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged

        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [0, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [1, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [2, 1]);
        editor2.redo();
        assert.deepEqual(editor2.getCursorBufferPosition().serialize(), [3, 1]);
        assert.deepEqual(editor1.getCursorBufferPosition().serialize(), [4, 0]); // remain unchanged
      });
    });

    describe("when the buffer is changed (via its direct api, rather than via than edit session)", () => {
      it("moves the cursor so it is in the same relative position of the buffer", () => {
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
        editor.addCursorAtScreenPosition([0, 5]);
        editor.addCursorAtScreenPosition([1, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        buffer.insert([0, 1], "abc");

        assert.deepEqual(cursor1.getScreenPosition().serialize(), [0, 0]);
        assert.deepEqual(cursor2.getScreenPosition().serialize(), [0, 8]);
        assert.deepEqual(cursor3.getScreenPosition().serialize(), [1, 0]);
      });

      it("does not destroy cursors or selections when a change encompasses them", () => {
        const cursor = editor.getLastCursor();
        cursor.setBufferPosition([3, 3]);
        editor.buffer.delete([
          [3, 1],
          [3, 5],
        ]);
        assert.deepEqual(cursor.getBufferPosition().serialize(), [3, 1]);
        assert.notEqual(editor.getCursors().indexOf(cursor), -1);

        const selection = editor.getLastSelection();
        selection.setBufferRange([
          [3, 5],
          [3, 10],
        ]);
        editor.buffer.delete([
          [3, 3],
          [3, 8],
        ]);
        assert.deepEqual(selection.getBufferRange().serialize(), [
          [3, 3],
          [3, 5],
        ]);
        assert.notEqual(editor.getSelections().indexOf(selection), -1);
      });

      it("merges cursors when the change causes them to overlap", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 2]);
        editor.addCursorAtScreenPosition([1, 2]);

        const [cursor1, , cursor3] = editor.getCursors();
        assert.equal(editor.getCursors().length, 3);

        buffer.delete([
          [0, 0],
          [0, 2],
        ]);

        assert.equal(editor.getCursors().length, 2);
        const remainingCursors = editor.getCursors();
        assert.equal(remainingCursors[0], cursor1);
        assert.equal(remainingCursors[1], cursor3);
        assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
        assert.deepEqual(cursor3.getBufferPosition().serialize(), [1, 2]);
      });
    });
  });
});
