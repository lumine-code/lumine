const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe(".backspace()", () => {
      describe("when there is a single cursor", () => {
        let changeScreenRangeHandler = null;

        beforeEach((t) => {
          const selection = editor.getLastSelection();
          changeScreenRangeHandler = t.mock.fn();
          selection.onDidChangeRange(changeScreenRangeHandler);
        });

        describe("when the cursor is on the middle of the line", () => {
          it("removes the character before the cursor", () => {
            editor.setCursorScreenPosition({ row: 1, column: 7 });
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

            editor.backspace();

            const line = buffer.lineForRow(1);
            assert.equal(line, "  var ort = function(items) {");
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 6]);
            assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
          });
        });

        describe("when the cursor is at the beginning of a line", () => {
          it("joins it with the line above", () => {
            const originalLine0 = buffer.lineForRow(0);
            assert.equal(originalLine0, "var quicksort = function () {");
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.backspace();

            const line0 = buffer.lineForRow(0);
            const line1 = buffer.lineForRow(1);
            assert.equal(line0, "var quicksort = function () {  var sort = function(items) {");
            assert.equal(line1, "    if (items.length <= 1) return items;");
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [
              0,
              originalLine0.length,
            ]);

            assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
          });
        });

        describe("when the cursor is at the first column of the first line", () => {
          it("does nothing, but doesn't raise an error", () => {
            editor.setCursorScreenPosition({ row: 0, column: 0 });
            const text = editor.getText();
            editor.backspace();
            assert.equal(editor.getText(), text);
            assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 0]);
          });
        });

        describe("when the cursor is after a fold", () => {
          it("deletes the folded range", () => {
            editor.foldBufferRange([
              [4, 7],
              [5, 8],
            ]);
            editor.setCursorBufferPosition([5, 8]);
            editor.backspace();

            assert.equal(buffer.lineForRow(4), "    whirrent = items.shift();");
            assert.equal(editor.isFoldedAtBufferRow(4), false);
          });
        });

        describe("when the cursor is in the middle of a line below a fold", () => {
          it("backspaces as normal", async () => {
            await enableJavaScript(editor);
            editor.setCursorScreenPosition([4, 0]);
            editor.foldCurrentRow();
            editor.setCursorScreenPosition([5, 5]);
            editor.backspace();

            assert.equal(buffer.lineForRow(7), "    }");
            assert.equal(
              buffer.lineForRow(8),
              "    eturn sort(left).concat(pivot).concat(sort(right));",
            );
          });
        });

        describe("when the cursor is on a folded screen line", () => {
          it("deletes the contents of the fold before the cursor", async () => {
            await enableJavaScript(editor);
            editor.setCursorBufferPosition([3, 0]);
            editor.foldCurrentRow();
            editor.backspace();

            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items)     var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 29]);
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when cursors are on the same line", () => {
          it("removes the characters preceding each cursor", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.backspace();

            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivo = items.shift(), curren, left = [], right = [];",
            );

            const [cursor1, cursor2] = editor.getCursors();
            assert.deepEqual(cursor1.getBufferPosition().serialize(), [3, 12]);
            assert.deepEqual(cursor2.getBufferPosition().serialize(), [3, 36]);

            const [selection1, selection2] = editor.getSelections();
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());
          });
        });

        describe("when cursors are on different lines", () => {
          describe("when the cursors are in the middle of their lines", () => {
            it("removes the characters preceding each cursor", () => {
              editor.setCursorScreenPosition([3, 13]);
              editor.addCursorAtScreenPosition([4, 10]);

              editor.backspace();

              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivo = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    whileitems.length > 0) {");

              const [cursor1, cursor2] = editor.getCursors();
              assert.deepEqual(cursor1.getBufferPosition().serialize(), [3, 12]);
              assert.deepEqual(cursor2.getBufferPosition().serialize(), [4, 9]);

              const [selection1, selection2] = editor.getSelections();
              assert.ok(selection1.isEmpty());
              assert.ok(selection2.isEmpty());
            });
          });

          describe("when the cursors are on the first column of their lines", () => {
            it("removes the newlines preceding each cursor", () => {
              editor.setCursorScreenPosition([3, 0]);
              editor.addCursorAtScreenPosition([6, 0]);

              editor.backspace();
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(4),
                "      current = items.shift();      current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    }");

              const [cursor1, cursor2] = editor.getCursors();
              assert.deepEqual(cursor1.getBufferPosition().serialize(), [2, 40]);
              assert.deepEqual(cursor2.getBufferPosition().serialize(), [4, 30]);
            });
          });
        });
      });

      describe("when there is a single selection", () => {
        it("deletes the selection, but not the character before it", () => {
          editor.setSelectedBufferRange([
            [0, 5],
            [0, 9],
          ]);
          editor.backspace();
          assert.equal(editor.buffer.lineForRow(0), "var qsort = function () {");
        });

        describe("when the selection ends on a folded line", () => {
          it("preserves the fold", async () => {
            await enableJavaScript(editor);
            editor.setSelectedBufferRange([
              [3, 0],
              [4, 0],
            ]);
            editor.foldBufferRow(4);
            editor.backspace();

            assert.equal(buffer.lineForRow(3), "    while(items.length > 0) {");
            assert.equal(editor.isFoldedAtScreenRow(3), true);
          });
        });
      });

      describe("when there are multiple selections", () => {
        it("removes all selected text", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [0, 16],
              [0, 24],
            ],
          ]);
          editor.backspace();
          assert.equal(editor.lineTextForBufferRow(0), "var  =  () {");
        });
      });
    });

    describe(".deleteToPreviousWordBoundary()", () => {
      describe("when no text is selected", () => {
        it("deletes to the previous word boundary", () => {
          editor.setCursorBufferPosition([0, 16]);
          editor.addCursorAtBufferPosition([1, 21]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = (items) {");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 15]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 13]);

          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort function () {");
          assert.equal(buffer.lineForRow(1), "  var sort =(items) {");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 14]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 12]);
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });

    describe(".deleteToNextWordBoundary()", () => {
      describe("when no text is selected", () => {
        it("deletes to the next word boundary", () => {
          editor.setCursorBufferPosition([0, 15]);
          editor.addCursorAtBufferPosition([1, 24]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 15]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 24]);

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort = () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it {");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 15]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 24]);

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =() {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it{");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 15]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [1, 24]);
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });

    describe(".deleteToBeginningOfWord()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the beginning of the word", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([3, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(ems) {");
          assert.equal(
            buffer.lineForRow(3),
            "    ar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 22]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [3, 4]);

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = functionems) {");
          assert.equal(
            buffer.lineForRow(2),
            "    if (items.length <= 1) return itemsar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 21]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 39]);

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = ems) {");
          assert.equal(
            buffer.lineForRow(2),
            "    if (items.length <= 1) return ar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 13]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 34]);

          editor.setText("  var sort");
          editor.setCursorBufferPosition([0, 2]);
          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(0), "var sort");
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
        });
      });
    });

    describe(".deleteToEndOfLine()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the end of the line", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToEndOfLine();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it");
          assert.equal(buffer.lineForRow(2), "    i");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 24]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 5]);
        });

        describe("when at the end of the line", () => {
          it("deletes the next newline", () => {
            editor.setCursorBufferPosition([1, 30]);
            editor.deleteToEndOfLine();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });
      });

      describe("when text is selected", () => {
        it("deletes only the text in the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToEndOfLine();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
        });
      });
    });

    describe(".deleteToBeginningOfLine()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the beginning of the line", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToBeginningOfLine();
          assert.equal(buffer.lineForRow(1), "ems) {");
          assert.equal(buffer.lineForRow(2), "f (items.length <= 1) return items;");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 0]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 0]);
        });

        describe("when at the beginning of the line", () => {
          it("deletes the newline", () => {
            editor.setCursorBufferPosition([2]);
            editor.deleteToBeginningOfLine();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });
      });

      describe("when text is selected", () => {
        it("still deletes all text to beginning of the line", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToBeginningOfLine();
          assert.equal(buffer.lineForRow(1), "ems) {");
          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
        });
      });
    });

    describe(".delete()", () => {
      describe("when there is a single cursor", () => {
        describe("when the cursor is on the middle of a line", () => {
          it("deletes the character following the cursor", () => {
            editor.setCursorScreenPosition([1, 6]);
            editor.delete();
            assert.equal(buffer.lineForRow(1), "  var ort = function(items) {");
          });
        });

        describe("when the cursor is on the end of a line", () => {
          it("joins the line with the following line", () => {
            editor.setCursorScreenPosition([1, buffer.lineForRow(1).length]);
            editor.delete();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });

        describe("when the cursor is on the last column of the last line", () => {
          it("does nothing, but doesn't raise an error", () => {
            editor.setCursorScreenPosition([12, buffer.lineForRow(12).length]);
            editor.delete();
            assert.equal(buffer.lineForRow(12), "};");
          });
        });

        describe("when the cursor is before a fold", () => {
          it("only deletes the lines inside the fold", () => {
            editor.foldBufferRange([
              [3, 6],
              [4, 8],
            ]);
            editor.setCursorScreenPosition([3, 6]);
            const cursorPositionBefore = editor.getCursorScreenPosition();

            editor.delete();

            assert.equal(buffer.lineForRow(3), "    vae(items.length > 0) {");
            assert.equal(buffer.lineForRow(4), "      current = items.shift();");
            assert.deepEqual(editor.getCursorScreenPosition(), cursorPositionBefore);
          });
        });

        describe("when the cursor is in the middle a line above a fold", () => {
          it("deletes as normal", async () => {
            await enableJavaScript(editor);
            editor.foldBufferRow(4);
            editor.setCursorScreenPosition([3, 4]);
            editor.delete();

            assert.equal(
              buffer.lineForRow(3),
              "    ar pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.isFoldedAtScreenRow(4), true);
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [3, 4]);
          });
        });

        describe("when the cursor is inside a fold", () => {
          it("removes the folded content after the cursor", () => {
            editor.foldBufferRange([
              [2, 6],
              [6, 21],
            ]);
            editor.setCursorBufferPosition([4, 9]);

            editor.delete();

            assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
            assert.equal(
              buffer.lineForRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              buffer.lineForRow(4),
              "    while ? left.push(current) : right.push(current);",
            );
            assert.equal(buffer.lineForRow(5), "    }");
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [4, 9]);
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when cursors are on the same line", () => {
          it("removes the characters following each cursor", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.delete();

            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot= items.shift(), current left = [], right = [];",
            );

            const [cursor1, cursor2] = editor.getCursors();
            assert.deepEqual(cursor1.getBufferPosition().serialize(), [3, 13]);
            assert.deepEqual(cursor2.getBufferPosition().serialize(), [3, 37]);

            const [selection1, selection2] = editor.getSelections();
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());
          });
        });

        describe("when cursors are on different lines", () => {
          describe("when the cursors are in the middle of the lines", () => {
            it("removes the characters following each cursor", () => {
              editor.setCursorScreenPosition([3, 13]);
              editor.addCursorAtScreenPosition([4, 10]);

              editor.delete();

              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot= items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    while(tems.length > 0) {");

              const [cursor1, cursor2] = editor.getCursors();
              assert.deepEqual(cursor1.getBufferPosition().serialize(), [3, 13]);
              assert.deepEqual(cursor2.getBufferPosition().serialize(), [4, 10]);

              const [selection1, selection2] = editor.getSelections();
              assert.ok(selection1.isEmpty());
              assert.ok(selection2.isEmpty());
            });
          });

          describe("when the cursors are at the end of their lines", () => {
            it("removes the newlines following each cursor", () => {
              editor.setCursorScreenPosition([0, 29]);
              editor.addCursorAtScreenPosition([1, 30]);

              editor.delete();

              assert.equal(
                editor.lineTextForBufferRow(0),
                "var quicksort = function () {  var sort = function(items) {    if (items.length <= 1) return items;",
              );

              const [cursor1, cursor2] = editor.getCursors();
              assert.deepEqual(cursor1.getBufferPosition().serialize(), [0, 29]);
              assert.deepEqual(cursor2.getBufferPosition().serialize(), [0, 59]);
            });
          });
        });
      });

      describe("when there is a single selection", () => {
        it("deletes the selection, but not the character following it", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.delete();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
          assert.ok(editor.getLastSelection().isEmpty());
        });
      });

      describe("when there are multiple selections", () => {
        describe("when selections are on the same line", () => {
          it("removes all selected text", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [0, 16],
                [0, 24],
              ],
            ]);
            editor.delete();
            assert.equal(editor.lineTextForBufferRow(0), "var  =  () {");
          });
        });
      });
    });

    describe(".deleteToEndOfWord()", () => {
      describe("when no text is selected", () => {
        it("deletes to the end of the word", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "    i (items.length <= 1) return items;");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 24]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 5]);

          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it {");
          assert.equal(buffer.lineForRow(2), "    iitems.length <= 1) return items;");
          assert.deepEqual(cursor1.getBufferPosition().serialize(), [1, 24]);
          assert.deepEqual(cursor2.getBufferPosition().serialize(), [2, 5]);
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });
  });
});
