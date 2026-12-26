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

  describe("buffer manipulation", () => {
    describe("overtype mode", () => {
      describe(".isOvertypeMode()/.setOvertypeMode()/.toggleOvertypeMode()", () => {
        it("is disabled by default", () => {
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("enables, disables and toggles the mode", () => {
          assert.equal(editor.setOvertypeMode(true), true);
          assert.equal(editor.isOvertypeMode(), true);
          assert.equal(editor.toggleOvertypeMode(), false);
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("coerces the argument to a boolean", () => {
          editor.setOvertypeMode(1);
          assert.equal(editor.isOvertypeMode(), true);
          editor.setOvertypeMode(0);
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("emits did-change-overtype-mode only when the value actually changes", () => {
          const changes = [];
          editor.onDidChangeOvertypeMode((value) => changes.push(value));
          editor.setOvertypeMode(false);
          assert.ok(isEqual(changes, []));
          editor.setOvertypeMode(true);
          editor.setOvertypeMode(true);
          editor.setOvertypeMode(false);
          assert.ok(isEqual(changes, [true, false]));
        });
      });

      describe(".applyOvertype()", () => {
        it("does nothing when overtype mode is disabled", () => {
          editor.setCursorBufferPosition([0, 0]);
          editor.applyOvertype();
          assert.equal(editor.getLastSelection().isEmpty(), true);
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xvar quicksort = function () {");
        });

        it("expands an empty selection so the typed text overwrites the next character", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xar quicksort = function () {");
        });

        it("inserts rather than overwriting at the end of a line", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.moveToEndOfLine();
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {X");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
        });

        it("leaves non-empty selections untouched and replaces them as usual", () => {
          editor.setOvertypeMode(true);
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 3],
          ]);
          editor.applyOvertype();
          assert.ok(
            isEqual(editor.getLastSelection().getBufferRange(), [
              [0, 0],
              [0, 3],
            ]),
          );
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "X quicksort = function () {");
        });

        it("overwrites at every empty cursor when there are multiple selections", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.addCursorAtBufferPosition([1, 2]);
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xar quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  Xar sort = function(items) {");
        });
      });
    });

    describe(".insertText(text)", () => {
      describe("when there is a single selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [1, 0],
            [1, 2],
          ]);
        });

        it("replaces the selection with the given text", () => {
          const range = editor.insertText("xxx");
          assert.ok(
            isEqual(range, [
              [
                [1, 0],
                [1, 3],
              ],
            ]),
          );
          assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");
        });
      });

      describe("when there are multiple empty selections", () => {
        describe("when the cursors are on the same line", () => {
          it("inserts the given text at the location of each cursor and moves the cursors to the end of each cursor's inserted text", () => {
            editor.setCursorScreenPosition([1, 2]);
            editor.addCursorAtScreenPosition([1, 5]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "  xxxvarxxx sort = function(items) {");
            const [cursor1, cursor2] = editor.getCursors();

            assert.ok(isEqual(cursor1.getBufferPosition(), [1, 5]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [1, 11]));
          });
        });

        describe("when the cursors are on different lines", () => {
          it("inserts the given text at the location of each cursor and moves the cursors to the end of each cursor's inserted text", () => {
            editor.setCursorScreenPosition([1, 2]);
            editor.addCursorAtScreenPosition([2, 4]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "  xxxvar sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "    xxxif (items.length <= 1) return items;");
            const [cursor1, cursor2] = editor.getCursors();

            assert.ok(isEqual(cursor1.getBufferPosition(), [1, 5]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [2, 7]));
          });
        });
      });

      describe("when there are multiple non-empty selections", () => {
        describe("when the selections are on the same line", () => {
          it("replaces each selection range with the inserted characters", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [0, 22],
                [0, 24],
              ],
            ]);
            editor.insertText("x");

            const [cursor1, cursor2] = editor.getCursors();
            const [selection1, selection2] = editor.getSelections();

            assert.ok(isEqual(cursor1.getScreenPosition(), [0, 5]));
            assert.ok(isEqual(cursor2.getScreenPosition(), [0, 15]));
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());

            assert.equal(editor.lineTextForBufferRow(0), "var x = functix () {");
          });
        });

        describe("when the selections are on different lines", () => {
          it("replaces each selection with the given text, clears the selections, and places the cursor at the end of each selection's inserted text", () => {
            editor.setSelectedBufferRanges([
              [
                [1, 0],
                [1, 2],
              ],
              [
                [2, 0],
                [2, 4],
              ],
            ]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "xxxif (items.length <= 1) return items;");
            const [selection1, selection2] = editor.getSelections();

            assert.ok(selection1.isEmpty());
            assert.ok(isEqual(selection1.cursor.getBufferPosition(), [1, 3]));
            assert.ok(selection2.isEmpty());
            assert.ok(isEqual(selection2.cursor.getBufferPosition(), [2, 3]));
          });
        });
      });

      describe("when there is a selection that ends on a folded line", () => {
        it("destroys the selection", () => {
          editor.foldBufferRowRange(2, 4);
          editor.setSelectedBufferRange([
            [1, 0],
            [2, 0],
          ]);
          editor.insertText("holy cow");
          assert.ok(!editor.isFoldedAtScreenRow(2));
        });
      });

      describe("when there are ::onWillInsertText and ::onDidInsertText observers", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [1, 0],
            [1, 2],
          ]);
        });

        it("notifies the observers when inserting text", (t) => {
          const willInsertSpy = t.mock.fn(() =>
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {"),
          );

          const didInsertSpy = t.mock.fn(() =>
            assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {"),
          );

          editor.onWillInsertText(willInsertSpy);
          editor.onDidInsertText(didInsertSpy);

          assert.ok(editor.insertText("xxx"));
          assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");

          assert.notEqual(willInsertSpy.mock.callCount(), 0);
          assert.notEqual(didInsertSpy.mock.callCount(), 0);

          let options = willInsertSpy.mock.calls.at(-1).arguments[0];
          assert.equal(options.text, "xxx");
          assert.notEqual(options.cancel, undefined);

          options = didInsertSpy.mock.calls.at(-1).arguments[0];
          assert.equal(options.text, "xxx");
        });

        it("cancels text insertion when an ::onWillInsertText observer calls cancel on an event", (t) => {
          const willInsertSpy = t.mock.fn(({ cancel }) => cancel());

          const didInsertSpy = t.mock.fn();

          editor.onWillInsertText(willInsertSpy);
          editor.onDidInsertText(didInsertSpy);

          assert.equal(editor.insertText("xxx"), false);
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

          assert.notEqual(willInsertSpy.mock.callCount(), 0);
          assert.equal(didInsertSpy.mock.callCount(), 0);
        });
      });

      describe("when the undo option is set to 'skip'", () => {
        it("groups the change with the previous change for purposes of undo and redo", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 0],
              [0, 0],
            ],
            [
              [1, 0],
              [1, 0],
            ],
          ]);
          editor.insertText("x");
          editor.insertText("y", { undo: "skip" });
          editor.undo();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
        });
      });
    });

    describe(".insertNewline()", () => {
      describe("when there is a single cursor", () => {
        describe("when the cursor is at the beginning of a line", () => {
          it("inserts an empty line before it", () => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });

            editor.insertNewline();

            assert.equal(buffer.lineForRow(1), "");
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });

        describe("when the cursor is in the middle of a line", () => {
          it("splits the current line to form a new line", () => {
            editor.setCursorScreenPosition({ row: 1, column: 6 });
            const originalLine = buffer.lineForRow(1);
            const lineBelowOriginalLine = buffer.lineForRow(2);

            editor.insertNewline();

            assert.equal(buffer.lineForRow(1), originalLine.slice(0, 6));
            assert.equal(buffer.lineForRow(2), originalLine.slice(6));
            assert.equal(buffer.lineForRow(3), lineBelowOriginalLine);
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });

        describe("when the cursor is on the end of a line", () => {
          it("inserts an empty line after it", () => {
            editor.setCursorScreenPosition({
              row: 1,
              column: buffer.lineForRow(1).length,
            });

            editor.insertNewline();

            assert.equal(buffer.lineForRow(2), "");
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when the cursors are on the same line", () => {
          it("breaks the line at the cursor locations", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.insertNewline();

            assert.equal(editor.lineTextForBufferRow(3), "    var pivot");
            assert.equal(editor.lineTextForBufferRow(4), " = items.shift(), current");
            assert.equal(editor.lineTextForBufferRow(5), ", left = [], right = [];");
            assert.equal(editor.lineTextForBufferRow(6), "    while(items.length > 0) {");

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [4, 0]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [5, 0]));
          });
        });

        describe("when the cursors are on different lines", () => {
          it("inserts newlines at each cursor location", () => {
            editor.setCursorScreenPosition([3, 0]);
            editor.addCursorAtScreenPosition([6, 0]);

            editor.insertText("\n");
            assert.equal(editor.lineTextForBufferRow(3), "");
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(editor.lineTextForBufferRow(6), "      current = items.shift();");
            assert.equal(editor.lineTextForBufferRow(7), "");
            assert.equal(
              editor.lineTextForBufferRow(8),
              "      current < pivot ? left.push(current) : right.push(current);",
            );
            assert.equal(editor.lineTextForBufferRow(9), "    }");

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [4, 0]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [8, 0]));
          });
        });
      });
    });
  });
});
