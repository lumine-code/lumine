const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createSampleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer, lineLengths;
  beforeEach((t) => {
    editor = createSampleEditor(t);
    buffer = editor.getBuffer();
    lineLengths = buffer.getLines().map((line) => line.length);
  });

  describe("cursor", () => {
    describe(".getLastCursor()", () => {
      it("returns the most recently created cursor", () => {
        editor.addCursorAtScreenPosition([1, 0]);
        const lastCursor = editor.addCursorAtScreenPosition([2, 0]);
        assert.equal(editor.getLastCursor(), lastCursor);
      });

      it("creates a new cursor at (0, 0) if the last cursor has been destroyed", () => {
        editor.getLastCursor().destroy();
        assert.deepEqual(editor.getLastCursor().getBufferPosition().serialize(), [0, 0]);
      });
    });

    describe(".getCursors()", () => {
      it("creates a new cursor at (0, 0) if the last cursor has been destroyed", () => {
        editor.getLastCursor().destroy();
        assert.deepEqual(editor.getCursors()[0].getBufferPosition().serialize(), [0, 0]);
      });
    });

    describe("when the cursor moves", () => {
      it("clears a goal column established by vertical movement", () => {
        editor.setText("b");
        editor.setCursorBufferPosition([0, 0]);
        editor.insertNewline();
        editor.moveUp();
        editor.insertText("a");
        editor.moveDown();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 1]);
      });

      it("emits an event with the old position, new position, and the cursor that moved", (t) => {
        const cursorCallback = t.mock.fn();
        const editorCallback = t.mock.fn();

        editor.getLastCursor().onDidChangePosition(cursorCallback);
        editor.onDidChangeCursorPosition(editorCallback);

        editor.setCursorBufferPosition([2, 4]);

        assert.notEqual(editorCallback.mock.callCount(), 0);
        assert.notEqual(cursorCallback.mock.callCount(), 0);
        const eventObject = editorCallback.mock.calls.at(-1).arguments[0];
        assert.deepEqual(cursorCallback.mock.calls.at(-1).arguments[0], eventObject);

        assert.deepEqual(eventObject.oldBufferPosition.serialize(), [0, 0]);
        assert.deepEqual(eventObject.oldScreenPosition.serialize(), [0, 0]);
        assert.deepEqual(eventObject.newBufferPosition.serialize(), [2, 4]);
        assert.deepEqual(eventObject.newScreenPosition.serialize(), [2, 4]);
        assert.equal(eventObject.cursor, editor.getLastCursor());
      });
    });

    describe(".setCursorScreenPosition(screenPosition)", () => {
      it("clears a goal column established by vertical movement", () => {
        // set a goal column by moving down
        editor.setCursorScreenPosition({ row: 3, column: lineLengths[3] });
        editor.moveDown();
        assert.notEqual(editor.getCursorScreenPosition().column, 6);

        // clear the goal column by explicitly setting the cursor position
        editor.setCursorScreenPosition([4, 6]);
        assert.equal(editor.getCursorScreenPosition().column, 6);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, 6);
      });

      it("merges multiple cursors", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 1]);
        const [cursor1] = editor.getCursors();
        editor.setCursorScreenPosition([4, 7]);
        assert.equal(editor.getCursors().length, 1);
        assert.equal(editor.getCursors()[0], cursor1);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [4, 7]);
      });

      describe("when soft-wrap is enabled and code is folded", () => {
        beforeEach(() => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);
          editor.foldBufferRowRange(2, 3);
        });

        it("positions the cursor at the buffer position that corresponds to the given screen position", () => {
          editor.setCursorScreenPosition([9, 0]);
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [8, 11]);
        });
      });
    });

    describe(".moveUp()", () => {
      it("moves the cursor up", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveUp();
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 2]);
      });

      it("retains the goal column across lines of differing length", () => {
        assert.ok(lineLengths[6] > 32);
        editor.setCursorScreenPosition({ row: 6, column: 32 });

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[5]);

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[4]);

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, 32);
      });

      describe("when the cursor is on the first line", () => {
        it("moves the cursor to the beginning of the line, but retains the goal column", () => {
          editor.setCursorScreenPosition([0, 4]);
          editor.moveUp();
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);

          editor.moveDown();
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 4]);
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [4, 9],
            [5, 10],
          ]);
        });

        it("moves above the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveUp();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [3, 9]);
        });
      });

      it("merges cursors when they overlap", () => {
        editor.addCursorAtScreenPosition([1, 0]);
        const [cursor1] = editor.getCursors();

        editor.moveUp();
        assert.equal(editor.getCursors().length, 1);
        assert.equal(editor.getCursors()[0], cursor1);
        assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
      });

      describe("when the cursor was moved down from the beginning of an indented soft-wrapped line", () => {
        it("moves to the beginning of the previous line", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);

          editor.setCursorScreenPosition([3, 0]);
          editor.moveDown();
          editor.moveDown();
          editor.moveUp();
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [4, 4]);
        });
      });
    });

    describe(".moveDown()", () => {
      it("moves the cursor down", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveDown();
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 2]);
      });

      it("retains the goal column across lines of differing length", () => {
        editor.setCursorScreenPosition({ row: 3, column: lineLengths[3] });

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[4]);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[5]);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[3]);
      });

      describe("when the cursor is on the last line", () => {
        it("moves the cursor to the end of line, but retains the goal column when moving back up", () => {
          const lastLineIndex = buffer.getLines().length - 1;
          const lastLine = buffer.lineForRow(lastLineIndex);
          assert.ok(lastLine.length > 0);

          editor.setCursorScreenPosition({
            row: lastLineIndex,
            column: editor.getTabLength(),
          });
          editor.moveDown();
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
            lastLineIndex,
            lastLine.length,
          ]);

          editor.moveUp();
          assert.equal(editor.getCursorScreenPosition().column, editor.getTabLength());
        });

        it("retains a goal column of 0 when moving back up", () => {
          const lastLineIndex = buffer.getLines().length - 1;
          const lastLine = buffer.lineForRow(lastLineIndex);
          assert.ok(lastLine.length > 0);

          editor.setCursorScreenPosition({ row: lastLineIndex, column: 0 });
          editor.moveDown();
          editor.moveUp();
          assert.equal(editor.getCursorScreenPosition().column, 0);
        });
      });

      describe("when the cursor is at the beginning of an indented soft-wrapped line", () => {
        it("moves to the beginning of the line's continuation on the next screen row", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);

          editor.setCursorScreenPosition([3, 0]);
          editor.moveDown();
          assert.deepEqual(editor.getCursorScreenPosition().serialize(), [4, 4]);
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [4, 9],
            [5, 10],
          ]);
        });

        it("moves below the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveDown();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [6, 10]);
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([11, 2]);
        const [cursor1] = editor.getCursors();

        editor.moveDown();
        assert.equal(editor.getCursors().length, 1);
        assert.equal(editor.getCursors()[0], cursor1);
        assert.deepEqual(cursor1.getBufferPosition().serialize(), [12, 2]);
      });
    });

    describe(".moveLeft()", () => {
      it("moves the cursor by one column to the left", () => {
        editor.setCursorScreenPosition([1, 8]);
        editor.moveLeft();
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 7]);
      });

      it("moves the cursor by n columns to the left", () => {
        editor.setCursorScreenPosition([1, 8]);
        editor.moveLeft(4);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 4]);
      });

      it("moves the cursor by two rows up when the columnCount is longer than an entire line", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveLeft(34);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 29]);
      });

      it("moves the cursor to the beginning columnCount is longer than the position in the buffer", () => {
        editor.setCursorScreenPosition([1, 0]);
        editor.moveLeft(100);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
      });

      describe("when the cursor is in the first column", () => {
        describe("when there is a previous line", () => {
          it("wraps to the end of the previous line", () => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.moveLeft();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
              0,
              buffer.lineForRow(0).length,
            ]);
          });

          it("moves the cursor by one row up and n columns to the left", () => {
            editor.setCursorScreenPosition([1, 0]);
            editor.moveLeft(4);
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 26]);
          });
        });

        describe("when the next line is empty", () => {
          it("wraps to the beginning of the previous line", () => {
            editor.setCursorScreenPosition([11, 0]);
            editor.moveLeft();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [10, 0]);
          });
        });

        describe("when line is wrapped and follow previous line indentation", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(50);
          });

          it("wraps to the end of the previous line", () => {
            editor.setCursorScreenPosition([4, 4]);
            editor.moveLeft();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 46]);
          });
        });

        describe("when the cursor is on the first line", () => {
          it("remains in the same position (0,0)", () => {
            editor.setCursorScreenPosition({ row: 0, column: 0 });
            editor.moveLeft();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
          });

          it("remains in the same position (0,0) when columnCount is specified", () => {
            editor.setCursorScreenPosition([0, 0]);
            editor.moveLeft(4);
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
          });
        });
      });

      describe("when softTabs is enabled and the cursor is preceded by leading whitespace", () => {
        it("skips tabLength worth of whitespace at a time", () => {
          editor.setCursorBufferPosition([5, 6]);

          editor.moveLeft();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [5, 4]);
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [5, 22],
            [5, 27],
          ]);
        });

        it("moves to the left of the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveLeft();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [5, 22]);

          editor.moveLeft();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [5, 21]);
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 1]);

        const [cursor1] = editor.getCursors();
        editor.moveLeft();
        assert.equal(editor.getCursors().length, 1);
        assert.equal(editor.getCursors()[0], cursor1);
        assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
      });
    });

    describe(".moveRight()", () => {
      it("moves the cursor by one column to the right", () => {
        editor.setCursorScreenPosition([3, 3]);
        editor.moveRight();
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 4]);
      });

      it("moves the cursor by n columns to the right", () => {
        editor.setCursorScreenPosition([3, 7]);
        editor.moveRight(4);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 11]);
      });

      it("moves the cursor by two rows down when the columnCount is longer than an entire line", () => {
        editor.setCursorScreenPosition([0, 29]);
        editor.moveRight(34);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [2, 2]);
      });

      it("moves the cursor to the end of the buffer when columnCount is longer than the number of characters following the cursor position", () => {
        editor.setCursorScreenPosition([11, 5]);
        editor.moveRight(100);
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [12, 2]);
      });

      describe("when the cursor is on the last column of a line", () => {
        describe("when there is a subsequent line", () => {
          it("wraps to the beginning of the next line", () => {
            editor.setCursorScreenPosition([0, buffer.lineForRow(0).length]);
            editor.moveRight();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 0]);
          });

          it("moves the cursor by one row down and n columns to the right", () => {
            editor.setCursorScreenPosition([0, buffer.lineForRow(0).length]);
            editor.moveRight(4);
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 3]);
          });
        });

        describe("when the next line is empty", () => {
          it("wraps to the beginning of the next line", () => {
            editor.setCursorScreenPosition([9, 4]);
            editor.moveRight();
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [10, 0]);
          });
        });

        describe("when the cursor is on the last line", () => {
          it("remains in the same position", () => {
            const lastLineIndex = buffer.getLines().length - 1;
            const lastLine = buffer.lineForRow(lastLineIndex);
            assert.ok(lastLine.length > 0);

            const lastPosition = {
              row: lastLineIndex,
              column: lastLine.length,
            };
            editor.setCursorScreenPosition(lastPosition);
            editor.moveRight();

            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
              lastPosition.row,
              lastPosition.column,
            ]);
          });
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [5, 22],
            [5, 27],
          ]);
        });

        it("moves to the left of the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveRight();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [5, 27]);

          editor.moveRight();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [5, 28]);
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([12, 1]);
        const [cursor1] = editor.getCursors();

        editor.moveRight();
        assert.equal(editor.getCursors().length, 1);
        assert.equal(editor.getCursors()[0], cursor1);
        assert.deepEqual(cursor1.getBufferPosition().serialize(), [12, 2]);
      });
    });

    describe(".moveToTop()", () => {
      it("moves the cursor to the top of the buffer", () => {
        editor.setCursorScreenPosition([11, 1]);
        editor.addCursorAtScreenPosition([12, 0]);
        editor.moveToTop();
        assert.equal(editor.getCursors().length, 1);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
      });
    });

    describe(".moveToBottom()", () => {
      it("moves the cursor to the bottom of the buffer", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([1, 0]);
        editor.moveToBottom();
        assert.equal(editor.getCursors().length, 1);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [12, 2]);
      });
    });

    describe(".moveToBeginningOfScreenLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves cursor to the beginning of the screen line", () => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToBeginningOfScreenLine();
          const cursor = editor.getLastCursor();
          assert.deepEqual(cursor.getScreenPosition().serialize(), [1, 0]);
        });
      });

      describe("when soft wrap is off", () => {
        it("moves cursor to the beginning of the line", () => {
          editor.setCursorScreenPosition([0, 5]);
          editor.addCursorAtScreenPosition([1, 7]);
          editor.moveToBeginningOfScreenLine();
          assert.equal(editor.getCursors().length, 2);
          const [cursor1, cursor2] = editor.getCursors();
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 0]);
        });
      });
    });

    describe(".moveToEndOfScreenLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves cursor to the beginning of the screen line", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToEndOfScreenLine();
          const cursor = editor.getLastCursor();
          assert.deepEqual(cursor.getScreenPosition().serialize(), [1, 9]);
        });
      });

      describe("when soft wrap is off", () => {
        it("moves cursor to the end of line", () => {
          editor.setCursorScreenPosition([0, 0]);
          editor.addCursorAtScreenPosition([1, 0]);
          editor.moveToEndOfScreenLine();
          assert.equal(editor.getCursors().length, 2);
          const [cursor1, cursor2] = editor.getCursors();
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 29]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 30]);
        });
      });
    });

    describe(".moveToBeginningOfLine()", () => {
      it("moves cursor to the beginning of the buffer line", () => {
        editor.setSoftWrapped(true);
        editor.setDefaultCharWidth(1);
        editor.setEditorWidthInChars(10);
        editor.setCursorScreenPosition([1, 2]);
        editor.moveToBeginningOfLine();
        const cursor = editor.getLastCursor();
        assert.deepEqual(cursor.getScreenPosition().serialize(), [0, 0]);
      });
    });

    describe(".moveToEndOfLine()", () => {
      it("moves cursor to the end of the buffer line", () => {
        editor.setSoftWrapped(true);
        editor.setDefaultCharWidth(1);
        editor.setEditorWidthInChars(10);
        editor.setCursorScreenPosition([0, 2]);
        editor.moveToEndOfLine();
        const cursor = editor.getLastCursor();
        assert.deepEqual(cursor.getScreenPosition().serialize(), [4, 4]);
      });
    });

    describe(".moveToFirstCharacterOfLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves to the first character of the current screen line or the beginning of the screen line if it's already on the first character", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([2, 5]);
          editor.addCursorAtScreenPosition([8, 7]);

          editor.moveToFirstCharacterOfLine();
          const [cursor1, cursor2] = editor.getCursors();
          assert.deepEqual(cursor1.getScreenPosition().serialize(), [2, 0]);
          assert.deepEqual(cursor2.getScreenPosition().serialize(), [8, 2]);

          editor.moveToFirstCharacterOfLine();
          assert.deepEqual(cursor1.getScreenPosition().serialize(), [2, 0]);
          assert.deepEqual(cursor2.getScreenPosition().serialize(), [8, 2]);
        });
      });

      describe("when soft wrap is off", () => {
        it("moves to the first character of the current line or the beginning of the line if it's already on the first character", () => {
          editor.setCursorScreenPosition([0, 5]);
          editor.addCursorAtScreenPosition([1, 7]);

          editor.moveToFirstCharacterOfLine();
          const [cursor1, cursor2] = editor.getCursors();
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 2]);

          editor.moveToFirstCharacterOfLine();
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 0]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 0]);
        });

        it("moves to the beginning of the line if it only contains whitespace ", () => {
          editor.setText("first\n    \nthird");
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToFirstCharacterOfLine();
          const cursor = editor.getLastCursor();
          assert.deepEqual(cursor.getBufferPosition().serialize(), [1, 0]);
        });

        describe("when invisible characters are enabled with soft tabs", () => {
          it("moves to the first character of the current line without being confused by the invisible characters", () => {
            editor.update({ showInvisibles: true });
            editor.setCursorScreenPosition([1, 7]);
            editor.moveToFirstCharacterOfLine();
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
            editor.moveToFirstCharacterOfLine();
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
          });
        });

        describe("when invisible characters are enabled with hard tabs", () => {
          it("moves to the first character of the current line without being confused by the invisible characters", () => {
            editor.update({ showInvisibles: true });
            buffer.setTextInRange(
              [
                [1, 0],
                [1, Infinity],
              ],
              "\t\t\ta",
              {
                normalizeLineEndings: false,
              },
            );

            editor.setCursorScreenPosition([1, 7]);
            editor.moveToFirstCharacterOfLine();
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 3]);
            editor.moveToFirstCharacterOfLine();
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
          });
        });
      });

      it("clears the goal column", () => {
        editor.setText("first\n\nthird");
        editor.setCursorScreenPosition([0, 3]);
        editor.moveDown();
        editor.moveToFirstCharacterOfLine();
        editor.moveDown();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 0]);
      });
    });

    describe("getCursorAtScreenPosition(screenPosition)", () => {
      it("returns the cursor at the given screenPosition", () => {
        const cursor1 = editor.addCursorAtScreenPosition([0, 2]);
        const cursor2 = editor.getCursorAtScreenPosition(cursor1.getScreenPosition());
        assert.equal(cursor2, cursor1);
      });
    });

    describe("::getCursorsOrderedByBufferPosition()", () => {
      it("returns all cursors ordered by buffer positions", () => {
        const originalCursor = editor.getLastCursor();
        const cursor1 = editor.addCursorAtBufferPosition([8, 5]);
        const cursor2 = editor.addCursorAtBufferPosition([4, 5]);
        const orderedCursors = editor.getCursorsOrderedByBufferPosition();
        assert.equal(orderedCursors.length, 3);
        assert.equal(orderedCursors[0], originalCursor);
        assert.equal(orderedCursors[1], cursor2);
        assert.equal(orderedCursors[2], cursor1);
      });
    });

    describe("addCursorAtScreenPosition(screenPosition)", () => {
      describe("when a cursor already exists at the position", () => {
        it("returns the existing cursor", () => {
          const cursor1 = editor.addCursorAtScreenPosition([0, 2]);
          const cursor2 = editor.addCursorAtScreenPosition([0, 2]);
          assert.equal(cursor2, cursor1);
        });
      });
    });

    describe("addCursorAtBufferPosition(bufferPosition)", () => {
      describe("when a cursor already exists at the position", () => {
        it("returns the existing cursor", () => {
          const cursor1 = editor.addCursorAtBufferPosition([1, 4]);
          const cursor2 = editor.addCursorAtBufferPosition([1, 4]);
          assert.equal(cursor2.marker, cursor1.marker);
        });
      });
    });
  });
});
