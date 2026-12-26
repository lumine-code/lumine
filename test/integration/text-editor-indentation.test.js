const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const {
  openSampleEditor,
  enableJavaScript,
  settleEditor,
  convertToHardTabs,
} = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe(".indent()", () => {
      describe("when the selection is empty", () => {
        describe("when autoIndent is disabled", () => {
          describe("if 'softTabs' is true (the default)", () => {
            it("inserts 'tabLength' spaces into the buffer", () => {
              const tabRegex = new RegExp(`^[ ]{${editor.getTabLength()}}`);
              assert.doesNotMatch(buffer.lineForRow(0), tabRegex);
              editor.indent();
              assert.match(buffer.lineForRow(0), tabRegex);
            });

            it("respects the tab stops when cursor is in the middle of a tab", () => {
              editor.setTabLength(4);
              buffer.insert([12, 2], "\n ");
              editor.setCursorBufferPosition([13, 1]);
              editor.indent();
              assert.match(buffer.lineForRow(13), /^\s+$/);
              assert.equal(buffer.lineForRow(13).length, 4);
              assert.ok(isEqual(editor.getCursorBufferPosition(), [13, 4]));

              buffer.insert([13, 0], "  ");
              editor.setCursorBufferPosition([13, 6]);
              editor.indent();
              assert.equal(buffer.lineForRow(13).length, 8);
            });
          });

          describe("if 'softTabs' is false", () => {
            it("insert a \t into the buffer", () => {
              editor.setSoftTabs(false);
              assert.doesNotMatch(buffer.lineForRow(0), /^\t/);
              editor.indent();
              assert.match(buffer.lineForRow(0), /^\t/);
            });
          });
        });

        describe("when autoIndent is enabled", () => {
          beforeEach(() => enableJavaScript(editor));
          describe("when the cursor's column is less than the suggested level of indentation", () => {
            describe("when 'softTabs' is true (the default)", () => {
              it("moves the cursor to the end of the leading whitespace and inserts enough whitespace to bring the line to the suggested level of indentation", () => {
                buffer.insert([5, 0], "  \n");
                editor.setCursorBufferPosition([5, 0]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(5), /^\s+$/);
                assert.equal(buffer.lineForRow(5).length, 6);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 6]));
              });

              it("respects the tab stops when cursor is in the middle of a tab", () => {
                editor.setTabLength(4);
                buffer.insert([12, 2], "\n ");
                editor.setCursorBufferPosition([13, 1]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(13), /^\s+$/);
                assert.equal(buffer.lineForRow(13).length, 4);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [13, 4]));

                buffer.insert([13, 0], "  ");
                editor.setCursorBufferPosition([13, 6]);
                editor.indent({ autoIndent: true });
                assert.equal(buffer.lineForRow(13).length, 8);
              });
            });

            describe("when 'softTabs' is false", () => {
              it("moves the cursor to the end of the leading whitespace and inserts enough tabs to bring the line to the suggested level of indentation", () => {
                convertToHardTabs(buffer);
                editor.setSoftTabs(false);
                buffer.insert([5, 0], "\t\n");
                editor.setCursorBufferPosition([5, 0]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(5), /^\t\t\t$/);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 3]));
              });

              describe("when the difference between the suggested level of indentation and the current level of indentation is greater than 0 but less than 1", () => {
                it("inserts one tab", () => {
                  editor.setSoftTabs(false);
                  buffer.setText(" \ntest");
                  editor.setCursorBufferPosition([1, 0]);

                  editor.indent({ autoIndent: true });
                  assert.equal(buffer.lineForRow(1), "\ttest");
                  assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 1]));
                });
              });
            });
          });

          describe("when the line's indent level is greater than the suggested level of indentation", () => {
            describe("when 'softTabs' is true (the default)", () => {
              it("moves the cursor to the end of the leading whitespace and inserts 'tabLength' spaces into the buffer", () => {
                buffer.insert([7, 0], "      \n");
                editor.setCursorBufferPosition([7, 2]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(7), /^\s+$/);
                assert.equal(buffer.lineForRow(7).length, 8);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [7, 8]));
              });
            });

            describe("when 'softTabs' is false", () => {
              it("moves the cursor to the end of the leading whitespace and inserts \t into the buffer", () => {
                convertToHardTabs(buffer);
                editor.setSoftTabs(false);
                buffer.insert([7, 0], "\t\t\t\n");
                editor.setCursorBufferPosition([7, 1]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(7), /^\t\t\t\t$/);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [7, 4]));
              });
            });
          });
        });
      });

      describe("when the selection is not empty", () => {
        it("indents the selected lines", (t) => {
          editor.setSelectedBufferRange([
            [0, 0],
            [10, 0],
          ]);
          const selection = editor.getLastSelection();
          t.mock.method(selection, "indentSelectedRows", () => {});
          editor.indent();
          assert.notEqual(selection.indentSelectedRows.mock.callCount(), 0);
        });
      });

      describe("if editor.softTabs is false", () => {
        it("inserts a tab character into the buffer", () => {
          editor.setSoftTabs(false);
          assert.doesNotMatch(buffer.lineForRow(0), /^\t/);
          editor.indent();
          assert.match(buffer.lineForRow(0), /^\t/);
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, editor.getTabLength()]));

          editor.indent();
          assert.match(buffer.lineForRow(0), /^\t\t/);
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, editor.getTabLength() * 2]));
        });
      });
    });

    describe(".indentSelectedRows()", () => {
      describe("when nothing is selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents line and retains selection", () => {
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "  var quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 3 + editor.getTabLength()],
                [0, 3 + editor.getTabLength()],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents line and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 3 + 1],
                [0, 3 + 1],
              ]),
            );
          });
        });
      });

      describe("when one line is selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents line and retains selection", () => {
            editor.setSelectedBufferRange([
              [0, 4],
              [0, 14],
            ]);
            editor.indentSelectedRows();
            assert.equal(
              buffer.lineForRow(0),
              `${editor.getTabText()}var quicksort = function () {`,
            );
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 4 + editor.getTabLength()],
                [0, 14 + editor.getTabLength()],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents line and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [0, 4],
              [0, 14],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 4 + 1],
                [0, 14 + 1],
              ]),
            );
          });
        });
      });

      describe("when multiple lines are selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents selected lines (that are not empty) and retains selection", () => {
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 15],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "    };");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "    return sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + editor.getTabLength()],
                [11, 15 + editor.getTabLength()],
              ]),
            );
          });

          it("does not indent the last row if the selection ends at column 0", () => {
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 0],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "    };");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "  return sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + editor.getTabLength()],
                [11, 0],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents selected lines (that are not empty) and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 15],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "\t\t};");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "\t\treturn sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + 1],
                [11, 15 + 1],
              ]),
            );
          });
        });
      });
    });

    describe(".outdentSelectedRows()", () => {
      describe("when nothing is selected", () => {
        it("outdents line and retains selection", () => {
          editor.setSelectedBufferRange([
            [1, 3],
            [1, 3],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 3 - editor.getTabLength()],
              [1, 3 - editor.getTabLength()],
            ]),
          );
        });

        it("outdents when indent is less than a tab length", () => {
          editor.insertText(" ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents a single hard tab when indent is multiple hard tabs and and the session is using soft tabs", () => {
          editor.insertText("\t\t");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents when a mix of hard tabs and soft tabs are used", () => {
          editor.insertText("\t   ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "   var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), " var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents only up to the first non-space non-tab character", () => {
          editor.insertText(" \tfoo\t ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "\tfoo\t var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "foo\t var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "foo\t var quicksort = function () {");
        });
      });

      describe("when one line is selected", () => {
        it("outdents line and retains editor", () => {
          editor.setSelectedBufferRange([
            [1, 4],
            [1, 14],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 4 - editor.getTabLength()],
              [1, 14 - editor.getTabLength()],
            ]),
          );
        });
      });

      describe("when multiple lines are selected", () => {
        it("outdents selected lines and retains editor", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [3, 15],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "  if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "  var pivot = items.shift(), current, left = [], right = [];",
          );
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [3, 15 - editor.getTabLength()],
            ]),
          );
        });

        it("does not outdent the last line of the selection if it ends at column 0", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [3, 0],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "  if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "    var pivot = items.shift(), current, left = [], right = [];",
          );

          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [3, 0],
            ]),
          );
        });
      });
    });

    describe(".autoIndentSelectedRows", () => {
      it("auto-indents the selection", async () => {
        await enableJavaScript(editor);
        editor.setCursorBufferPosition([2, 0]);
        editor.insertText("function() {\ninside=true\n}\n  i=1\n");
        editor.getLastSelection().setBufferRange([
          [2, 0],
          [6, 0],
        ]);
        editor.autoIndentSelectedRows();

        assert.equal(editor.lineTextForBufferRow(2), "    function() {");
        assert.equal(editor.lineTextForBufferRow(3), "      inside=true");
        assert.equal(editor.lineTextForBufferRow(4), "    }");
        assert.equal(editor.lineTextForBufferRow(5), "    i=1");
      });
    });
  });
});
