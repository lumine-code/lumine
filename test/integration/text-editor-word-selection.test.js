const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { createSampleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach((t) => {
    editor = createSampleEditor(t);
    buffer = editor.getBuffer();
  });

  describe("selection", () => {
    describe(".selectToBeginningOfWord()", () => {
      it("selects text from cursor position to beginning of word", () => {
        editor.setCursorScreenPosition([0, 13]);
        editor.addCursorAtScreenPosition([3, 49]);

        editor.selectToBeginningOfWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 47]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 13],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 47],
            [3, 49],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });

    describe(".selectToEndOfWord()", () => {
      it("selects text from cursor position to end of word", () => {
        editor.setCursorScreenPosition([0, 4]);
        editor.addCursorAtScreenPosition([3, 48]);

        editor.selectToEndOfWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 50]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 13],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 48],
            [3, 50],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectToBeginningOfNextWord()", () => {
      it("selects text from cursor position to beginning of next word", () => {
        editor.setCursorScreenPosition([0, 4]);
        editor.addCursorAtScreenPosition([3, 48]);

        editor.selectToBeginningOfNextWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 14]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 51]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 14],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 48],
            [3, 51],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectToPreviousWordBoundary()", () => {
      it("select to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 0]);
        editor.addCursorAtBufferPosition([3, 4]);
        editor.addCursorAtBufferPosition([3, 14]);

        editor.selectToPreviousWordBoundary();

        assert.equal(editor.getSelections().length, 4);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 8],
            [0, 4],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [2, 0],
            [1, 30],
          ]),
        );
        assert.ok(selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [3, 4],
            [3, 0],
          ]),
        );
        assert.ok(selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 14],
            [3, 13],
          ]),
        );
        assert.ok(selection4.isReversed());
      });
    });

    describe(".selectToNextWordBoundary()", () => {
      it("select to the next word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 40]);
        editor.addCursorAtBufferPosition([4, 0]);
        editor.addCursorAtBufferPosition([3, 30]);

        editor.selectToNextWordBoundary();

        assert.equal(editor.getSelections().length, 4);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 8],
            [0, 13],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [2, 40],
            [3, 0],
          ]),
        );
        assert.ok(!selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [4, 0],
            [4, 4],
          ]),
        );
        assert.ok(!selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 30],
            [3, 31],
          ]),
        );
        assert.ok(!selection4.isReversed());
      });
    });

    describe(".selectToPreviousSubwordBoundary", () => {
      it("selects subwords", () => {
        editor.setText("");
        editor.insertText("_word\n");
        editor.insertText(" getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 5]);
        editor.addCursorAtBufferPosition([3, 3]);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();

        editor.selectToPreviousSubwordBoundary();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 1],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 4],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [2, 3],
            [2, 5],
          ]),
        );
        assert.ok(selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 1],
            [3, 3],
          ]),
        );
        assert.ok(selection4.isReversed());
      });
    });

    describe(".selectToNextSubwordBoundary", () => {
      it("selects subwords", () => {
        editor.setText("");
        editor.insertText("word_\n");
        editor.insertText("getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 2]);
        editor.addCursorAtBufferPosition([3, 1]);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();

        editor.selectToNextSubwordBoundary();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 1],
            [0, 4],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 7],
            [1, 11],
          ]),
        );
        assert.ok(!selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [2, 2],
            [2, 5],
          ]),
        );
        assert.ok(!selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 1],
            [3, 3],
          ]),
        );
        assert.ok(!selection4.isReversed());
      });
    });

    describe(".deleteToBeginningOfSubword", () => {
      it("deletes subwords", () => {
        editor.setText("");
        editor.insertText("_word\n");
        editor.insertText(" getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 5]);
        editor.addCursorAtBufferPosition([3, 3]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "_");
        assert.equal(buffer.lineForRow(1), " getviousWord");
        assert.equal(buffer.lineForRow(2), "e,  ");
        assert.equal(buffer.lineForRow(3), "  ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 1]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 4]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 3]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 1]));

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), " viousWord");
        assert.equal(buffer.lineForRow(2), "e ");
        assert.equal(buffer.lineForRow(3), " ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 1]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 1]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), "viousWord");
        assert.equal(buffer.lineForRow(2), "  ");
        assert.equal(buffer.lineForRow(3), "");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 0]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [2, 1]));
      });
    });

    describe(".deleteToEndOfSubword", () => {
      it("deletes subwords", () => {
        editor.setText("");
        editor.insertText("word_\n");
        editor.insertText("getPreviousWord \n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.addCursorAtBufferPosition([1, 0]);
        editor.addCursorAtBufferPosition([2, 2]);
        editor.addCursorAtBufferPosition([3, 0]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.deleteToEndOfSubword();
        assert.equal(buffer.lineForRow(0), "_");
        assert.equal(buffer.lineForRow(1), "PreviousWord ");
        assert.equal(buffer.lineForRow(2), "e, ");
        assert.equal(buffer.lineForRow(3), "88 ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 2]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));

        editor.deleteToEndOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), "Word ");
        assert.equal(buffer.lineForRow(2), "e,");
        assert.equal(buffer.lineForRow(3), " ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 2]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));
      });
    });

    describe(".selectSubwordsContainingCursors()", () => {
      it("selects the subword under the cursor in a camelCase identifier", () => {
        editor.setText("getPreviousWord\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "get");

        editor.setCursorBufferPosition([0, 5]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "Previous");

        editor.setCursorBufferPosition([0, 12]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "Word");
      });

      it("selects the subword under the cursor in a snake_case identifier", () => {
        editor.setText("get_previous_word\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "get");

        editor.setCursorBufferPosition([0, 6]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "_previous");

        editor.setCursorBufferPosition([0, 14]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "_word");
      });

      it("selects the digit sequence under the cursor", () => {
        editor.setText("version123end\n");
        editor.setCursorBufferPosition([0, 8]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "123");
      });

      it("handles multiple cursors across different subwords", () => {
        editor.setText("getPreviousWord\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([0, 12]);
        editor.selectSubwordsContainingCursors();
        const texts = editor.getSelections().map((s) => s.getText());
        assert.ok(isEqual(texts, ["get", "Previous", "Word"]));
      });
    });

    describe(".selectToFirstCharacterOfLine()", () => {
      it("moves to the first character of the current line or the beginning of the line if it's already on the first character", () => {
        editor.setCursorScreenPosition([0, 5]);
        editor.addCursorAtScreenPosition([1, 7]);

        editor.selectToFirstCharacterOfLine();

        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 2]));

        assert.equal(editor.getSelections().length, 2);
        let [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 0],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 2],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());

        editor.selectToFirstCharacterOfLine();
        [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 0],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 0],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });
  });
});
