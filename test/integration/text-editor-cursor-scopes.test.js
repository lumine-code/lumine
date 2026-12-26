const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const dedent = require("dedent");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    await enableJavaScript(editor);
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("cursor", () => {
    describe(".moveToBeginningOfNextParagraph()", () => {
      it("moves the cursor before the first line of the next paragraph", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("moves the cursor before the first line of the next paragraph (CRLF line endings)", () => {
        editor.setText(editor.getText().replace(/\n/g, "\r\n"));

        editor.setCursorBufferPosition([0, 6]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });
    });

    describe(".moveToBeginningOfPreviousParagraph()", () => {
      it("moves the cursor before the first line of the previous paragraph", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("moves the cursor before the first line of the previous paragraph (CRLF line endings)", () => {
        editor.setText(editor.getText().replace(/\n/g, "\r\n"));

        editor.setCursorBufferPosition([10, 0]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });
    });

    describe(".getCurrentParagraphBufferRange()", () => {
      it("returns the buffer range of the current paragraph, delimited by blank lines or the beginning / end of the file", () => {
        buffer.setText(
          "  " +
            dedent`
          I am the first paragraph,
          bordered by the beginning of
          the file
          ${"   "}

            I am the second paragraph
          with blank lines above and below
          me.

          I am the last paragraph,
          bordered by the end of the file.\
        `,
        );

        // in a paragraph
        editor.setCursorBufferPosition([1, 7]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [0, 0],
            [2, 8],
          ]),
        );

        editor.setCursorBufferPosition([7, 1]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [5, 0],
            [7, 3],
          ]),
        );

        editor.setCursorBufferPosition([9, 10]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [9, 0],
            [10, 32],
          ]),
        );

        // between paragraphs
        editor.setCursorBufferPosition([3, 1]);
        assert.equal(editor.getCurrentParagraphBufferRange(), undefined);
      });

      it("will limit paragraph range to comments", () => {
        lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.js");
        editor.setText(dedent`
          var quicksort = function () {
            /* Single line comment block */
            var sort = function(items) {};

            /*
            A multiline
            comment is here
            */
            var sort = function(items) {};

            // A comment
            //
            // Multiple comment
            // lines
            var sort = function(items) {};
            // comment line after fn

            var nosort = function(items) {
              item;
            }

          };\
        `);

        function paragraphBufferRangeForRow(row) {
          editor.setCursorBufferPosition([row, 0]);
          return editor.getLastCursor().getCurrentParagraphBufferRange();
        }

        assert.ok(
          isEqual(paragraphBufferRangeForRow(0), [
            [0, 0],
            [0, 29],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(1), [
            [1, 0],
            [1, 33],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(2), [
            [2, 0],
            [2, 32],
          ]),
        );
        assert.ok(!paragraphBufferRangeForRow(3));
        assert.ok(
          isEqual(paragraphBufferRangeForRow(4), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(5), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(6), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(7), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(8), [
            [8, 0],
            [8, 32],
          ]),
        );
        assert.ok(!paragraphBufferRangeForRow(9));
        assert.ok(
          isEqual(paragraphBufferRangeForRow(10), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(11), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(12), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(14), [
            [14, 0],
            [14, 32],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(15), [
            [15, 0],
            [15, 26],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(18), [
            [17, 0],
            [19, 3],
          ]),
        );
      });
    });

    describe("::getCursorScreenPositions()", () => {
      it("returns the cursor positions in the order they were added", () => {
        editor.foldBufferRow(4);
        editor.addCursorAtBufferPosition([8, 5]);
        editor.addCursorAtBufferPosition([3, 5]);

        assert.ok(
          isEqual(editor.getCursorScreenPositions(), [
            [0, 0],
            [5, 5],
            [3, 5],
          ]),
        );
      });
    });

    describe(".getCursorScope()", () => {
      it("returns the current scope", () => {
        const descriptor = editor.getCursorScope();
        assert.ok(descriptor.scopes.includes("source.js"));
      });
    });
  });
});
