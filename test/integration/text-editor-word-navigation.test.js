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

  describe("cursor", () => {
    describe(".moveToBeginningOfWord()", () => {
      it("moves the cursor to the beginning of the word", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([1, 12]);
        editor.addCursorAtBufferPosition([3, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToBeginningOfWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 11]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 39]));
      });

      it("does not fail at position [0, 0]", () => {
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfWord();
        assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 0]);
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([11, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("treats lines with only whitespace as a word (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([11, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [9, 2]));
      });

      it("works when the current line is blank (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [9, 2]));
        editor.buffer.setText(buffer.getText().replace(/\r\n/g, "\n"));
      });
    });

    describe(".moveToPreviousWordBoundary()", () => {
      it("moves the cursor to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 0]);
        editor.addCursorAtBufferPosition([2, 4]);
        editor.addCursorAtBufferPosition([3, 14]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.moveToPreviousWordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 30]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 0]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 13]));
      });
    });

    describe(".moveToNextWordBoundary()", () => {
      it("moves the cursor to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 40]);
        editor.addCursorAtBufferPosition([3, 0]);
        editor.addCursorAtBufferPosition([3, 30]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.moveToNextWordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [3, 4]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 31]));
      });
    });

    describe(".moveToEndOfWord()", () => {
      it("moves the cursor to the end of the word", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.addCursorAtBufferPosition([1, 10]);
        editor.addCursorAtBufferPosition([2, 40]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToEndOfWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 12]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [3, 7]));
      });

      it("does not blow up when there is no next word", () => {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        const endPosition = editor.getCursorBufferPosition();
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), endPosition));
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("treats lines with only whitespace as a word (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 8]));
      });

      it("works when the current line is blank (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 8]));
      });
    });

    describe(".moveToBeginningOfNextWord()", () => {
      it("moves the cursor before the first character of the next word", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.addCursorAtBufferPosition([1, 11]);
        editor.addCursorAtBufferPosition([2, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToBeginningOfNextWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 14]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 13]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 4]));

        // When the cursor is on whitespace
        editor.setText("ab cde- ");
        editor.setCursorBufferPosition([0, 2]);
        const cursor = editor.getLastCursor();
        editor.moveToBeginningOfNextWord();

        assert.ok(isEqual(cursor.getBufferPosition(), [0, 3]));
      });

      it("does not blow up when there is no next word", () => {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        const endPosition = editor.getCursorBufferPosition();
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), endPosition));
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 9]));
      });
    });

    describe(".moveToPreviousSubwordBoundary", () => {
      it("does not move the cursor when there is no previous subword boundary", () => {
        editor.setText("");
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("stops at word and underscore boundaries", () => {
        editor.setText("sub_word \n");
        editor.setCursorBufferPosition([0, 9]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 8]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText(" word\n");
        editor.setCursorBufferPosition([0, 3]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("stops at camelCase boundaries", () => {
        editor.setText(" getPreviousWord\n");
        editor.setCursorBufferPosition([0, 16]);

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 12]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("stops at camelCase boundaries with non-ascii characters", () => {
        editor.setText(" gétÁrevìôüsWord\n");
        editor.setCursorBufferPosition([0, 16]);

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 12]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("skips consecutive non-word characters", () => {
        editor.setText("e, => \n");
        editor.setCursorBufferPosition([0, 6]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("skips consecutive uppercase characters", () => {
        editor.setText(" AAADF \n");
        editor.setCursorBufferPosition([0, 7]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive uppercase non-ascii letters", () => {
        editor.setText(" ÀÁÅDF \n");
        editor.setCursorBufferPosition([0, 7]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive numbers", () => {
        editor.setText(" 88 \n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("works with multiple cursors", () => {
        editor.setText("curOp\ncursorOptions\n");
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([1, 13]);
        const [cursor1, cursor2] = editor.getCursors();

        editor.moveToPreviousSubwordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 3]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 6]));
      });

      it("works with non-English characters", () => {
        editor.setText("supåTøåst \n");
        editor.setCursorBufferPosition([0, 9]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.setText("supaÖast \n");
        editor.setCursorBufferPosition([0, 8]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });
    });

    describe(".moveToNextSubwordBoundary", () => {
      it("does not move the cursor when there is no next subword boundary", () => {
        editor.setText("");
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("stops at word and underscore boundaries", () => {
        editor.setText(" sub_word \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 9]));

        editor.setText("word \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });

      it("stops at camelCase boundaries", () => {
        editor.setText("getPreviousWord \n");
        editor.setCursorBufferPosition([0, 0]);

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 11]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 15]));
      });

      it("skips consecutive non-word characters", () => {
        editor.setText(", => \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });

      it("skips consecutive uppercase characters", () => {
        editor.setText(" AAADF \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive numbers", () => {
        editor.setText(" 88 \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));
      });

      it("works with multiple cursors", () => {
        editor.setText("curOp\ncursorOptions\n");
        editor.setCursorBufferPosition([0, 0]);
        editor.addCursorAtBufferPosition([1, 0]);
        const [cursor1, cursor2] = editor.getCursors();

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 3]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 6]));
      });

      it("works with non-English characters", () => {
        editor.setText("supåTøåst \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.setText("supaÖast \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });
    });
  });
});
