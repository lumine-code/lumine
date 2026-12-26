const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const dedent = require("dedent");
const clipboardBridge = require("../../src/platform/os/clipboard-bridge");
const os = require("os");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe("clipboard operations", () => {
      describe(".cutSelectedText()", () => {
        it("removes the selected text from the buffer and places it on the clipboard", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
          ]);
          editor.cutSelectedText();
          assert.equal(buffer.lineForRow(0), "var  = function () {");
          assert.equal(buffer.lineForRow(1), "  var  = function(items) {");
          assert.equal(clipboardBridge.readText(), ["quicksort", "sort"].join(os.EOL));
        });

        describe("when no text is selected", () => {
          beforeEach(() => {
            return editor.setSelectedBufferRanges([
              [
                [0, 0],
                [0, 0],
              ],
              [
                [5, 0],
                [5, 0],
              ],
            ]);
          });

          it("cuts the lines on which there are cursors", () => {
            editor.cutSelectedText();
            assert.equal(buffer.getLineCount(), 11);
            assert.equal(buffer.lineForRow(1), "    if (items.length <= 1) return items;");
            assert.equal(
              buffer.lineForRow(4),
              "      current < pivot ? left.push(current) : right.push(current);",
            );

            assert.ok(
              isEqual(
                lumine.clipboard.read(),
                ["var quicksort = function () {", "", "      current = items.shift();", ""].join(
                  os.EOL,
                ),
              ),
            );
          });
        });

        describe("when many selections get added in shuffle order", () => {
          it("cuts them in order", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 8],
                [2, 13],
              ],
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.cutSelectedText();
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });
      });

      describe(".cutToEndOfLine()", () => {
        describe("when soft wrap is on", () => {
          it("cuts up to the end of the line", () => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(25);
            editor.setCursorScreenPosition([2, 6]);
            editor.cutToEndOfLine();
            assert.equal(editor.lineTextForScreenRow(2), "  var  function(items) {");
          });
        });

        describe("when soft wrap is off", () => {
          describe("when nothing is selected", () => {
            it("cuts up to the end of the line", () => {
              editor.setCursorBufferPosition([2, 20]);
              editor.addCursorAtBufferPosition([3, 20]);
              editor.cutToEndOfLine();
              assert.equal(buffer.lineForRow(2), "    if (items.length");
              assert.equal(buffer.lineForRow(3), "    var pivot = item");
              assert.equal(
                lumine.clipboard.read(),
                ` <= 1) return items;${os.EOL}s.shift(), current, left = [], right = [];`,
              );
            });
          });

          describe("when text is selected", () => {
            it("only cuts the selected text, not to the end of the line", () => {
              editor.setSelectedBufferRanges([
                [
                  [2, 20],
                  [2, 30],
                ],
                [
                  [3, 20],
                  [3, 20],
                ],
              ]);
              editor.cutToEndOfLine();
              assert.equal(buffer.lineForRow(2), "    if (items.lengthurn items;");
              assert.equal(buffer.lineForRow(3), "    var pivot = item");
              assert.equal(
                lumine.clipboard.read(),
                ` <= 1) ret${os.EOL}s.shift(), current, left = [], right = [];`,
              );
            });
          });
        });
      });

      describe(".cutToEndOfBufferLine()", () => {
        beforeEach(() => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(10);
        });

        describe("when nothing is selected", () => {
          it("cuts up to the end of the buffer line", () => {
            editor.setCursorBufferPosition([2, 20]);
            editor.addCursorAtBufferPosition([3, 20]);
            editor.cutToEndOfBufferLine();
            assert.equal(buffer.lineForRow(2), "    if (items.length");
            assert.equal(buffer.lineForRow(3), "    var pivot = item");
            assert.equal(
              lumine.clipboard.read(),
              ` <= 1) return items;${os.EOL}s.shift(), current, left = [], right = [];`,
            );
          });
        });

        describe("when text is selected", () => {
          it("only cuts the selected text, not to the end of the buffer line", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 20],
                [2, 30],
              ],
              [
                [3, 20],
                [3, 20],
              ],
            ]);
            editor.cutToEndOfBufferLine();
            assert.equal(buffer.lineForRow(2), "    if (items.lengthurn items;");
            assert.equal(buffer.lineForRow(3), "    var pivot = item");
            assert.equal(
              lumine.clipboard.read(),
              ` <= 1) ret${os.EOL}s.shift(), current, left = [], right = [];`,
            );
          });
        });
      });

      describe(".copySelectedText()", () => {
        it("copies selected text onto the clipboard", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
            [
              [2, 8],
              [2, 13],
            ],
          ]);
          editor.copySelectedText();

          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(clipboardBridge.readText(), ["quicksort", "sort", "items"].join(os.EOL));
          assert.ok(isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)));
        });

        describe("when no text is selected", () => {
          beforeEach(() => {
            editor.setSelectedBufferRanges([
              [
                [1, 5],
                [1, 5],
              ],
              [
                [5, 8],
                [5, 8],
              ],
            ]);
          });

          it("copies the lines on which there are cursors", () => {
            editor.copySelectedText();
            assert.ok(
              isEqual(
                lumine.clipboard.read(),
                [
                  `  var sort = function(items) {${os.EOL}`,
                  `      current = items.shift();${os.EOL}`,
                ].join(os.EOL),
              ),
            );
            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [1, 5],
                  [1, 5],
                ],
                [
                  [5, 8],
                  [5, 8],
                ],
              ]),
            );
          });
        });

        describe("when many selections get added in shuffle order", () => {
          it("copies them in order", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 8],
                [2, 13],
              ],
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.copySelectedText();
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });
      });

      describe(".copyOnlySelectedText()", () => {
        describe("when thee are multiple selections", () => {
          it("copies selected text onto the clipboard", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
              [
                [2, 8],
                [2, 13],
              ],
            ]);

            editor.copyOnlySelectedText();
            assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
            assert.equal(clipboardBridge.readText(), ["quicksort", "sort", "items"].join(os.EOL));
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });

        describe("when no text is selected", () => {
          it("does not copy anything", () => {
            editor.setCursorBufferPosition([1, 5]);
            editor.copyOnlySelectedText();
            assert.deepEqual(lumine.clipboard.read(), "initial clipboard content");
          });
        });
      });

      describe(".pasteText()", () => {
        it("pastes text into the buffer", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
          ]);
          lumine.clipboard.write("first");
          editor.pasteText();
          assert.equal(editor.lineTextForBufferRow(0), "var first = function () {");
          assert.equal(editor.lineTextForBufferRow(1), "  var first = function(items) {");
        });

        it("notifies ::onWillInsertText observers", () => {
          const insertedStrings = [];
          editor.onWillInsertText(function ({ text, cancel }) {
            insertedStrings.push(text);
            cancel();
          });

          lumine.clipboard.write("hello");
          editor.pasteText();

          assert.ok(isEqual(insertedStrings, ["hello"]));
        });

        it("notifies ::onDidInsertText observers", () => {
          const insertedStrings = [];
          editor.onDidInsertText(({ text, range: _range }) => insertedStrings.push(text));

          lumine.clipboard.write("hello");
          editor.pasteText();

          assert.ok(isEqual(insertedStrings, ["hello"]));
        });

        describe("when `autoIndentOnPaste` is true", () => {
          beforeEach(async () => {
            await enableJavaScript(editor);
            return editor.update({ autoIndentOnPaste: true });
          });

          describe("when pasting multiple lines before any non-whitespace characters", () => {
            it("auto-indents the lines spanned by the pasted text, based on the first pasted line", () => {
              lumine.clipboard.write("a(x);\n  b(x);\n    c(x);\n", {
                indentBasis: 0,
              });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              // Adjust the indentation of the pasted lines while preserving
              // their indentation relative to each other. Also preserve the
              // indentation of the following line.
              assert.equal(editor.lineTextForBufferRow(5), "      a(x);");
              assert.equal(editor.lineTextForBufferRow(6), "        b(x);");
              assert.equal(editor.lineTextForBufferRow(7), "          c(x);");
              assert.equal(editor.lineTextForBufferRow(8), "      current = items.shift();");
            });

            it("auto-indents lines with a mix of hard tabs and spaces without removing spaces", () => {
              editor.setSoftTabs(false);
              assert.equal(editor.indentationForBufferRow(5), 3);

              lumine.clipboard.write("/**\n\t * testing\n\t * indent\n\t **/\n", {
                indentBasis: 1,
              });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              // Do not lose the alignment spaces
              assert.equal(editor.lineTextForBufferRow(5), "\t\t\t/**");
              assert.equal(editor.lineTextForBufferRow(6), "\t\t\t * testing");
              assert.equal(editor.lineTextForBufferRow(7), "\t\t\t * indent");
              assert.equal(editor.lineTextForBufferRow(8), "\t\t\t **/");
            });
          });

          describe("when pasting line(s) above a closing brace", () => {
            it("auto-indents based on the pasted line(s) only", async () => {
              lumine.clipboard.write("a(x);\n  b(x);\n    c(x);\n", {
                indentBasis: 0,
              });
              editor.setCursorBufferPosition([7, 0]);
              editor.pasteText();
              await editor.getBuffer().getLanguageMode().atTransactionEnd();

              assert.equal(editor.lineTextForBufferRow(7), "      a(x);");
              assert.equal(editor.lineTextForBufferRow(8), "        b(x);");
              assert.equal(editor.lineTextForBufferRow(9), "          c(x);");
              assert.equal(editor.lineTextForBufferRow(10), "    }");
            });
          });

          describe("when pasting a line of text without line ending", () => {
            it("does not auto-indent the text", () => {
              lumine.clipboard.write("a(x);", { indentBasis: 0 });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(5), "a(x);      current = items.shift();");
              assert.equal(
                editor.lineTextForBufferRow(6),
                "      current < pivot ? left.push(current) : right.push(current);",
              );
            });
          });

          describe("when pasting on a line after non-whitespace characters", () => {
            it("does not auto-indent the affected line", () => {
              // Before the paste, the indentation is non-standard.
              editor.setText(dedent`\
                if (x) {
                    y();
                }\
              `);

              lumine.clipboard.write(" z();\n h();");
              editor.setCursorBufferPosition([1, Infinity]);

              // The indentation of the non-standard line is unchanged.
              editor.pasteText();
              assert.equal(editor.lineTextForBufferRow(1), "    y(); z();");
              assert.equal(editor.lineTextForBufferRow(2), " h();");
            });
          });
        });

        describe("when `autoIndentOnPaste` is false", () => {
          beforeEach(() => {
            return editor.update({ autoIndentOnPaste: false });
          });

          describe("when the cursor is indented further than the original copied text", () => {
            it("increases the indentation of the copied lines to match", () => {
              editor.setSelectedBufferRange([
                [1, 2],
                [3, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([5, 6]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(5), "      var sort = function(items) {");
              assert.equal(
                editor.lineTextForBufferRow(6),
                "        if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is indented less far than the original copied text", () => {
            it("decreases the indentation of the copied lines to match", () => {
              editor.setSelectedBufferRange([
                [6, 6],
                [8, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([1, 2]);
              editor.pasteText();

              assert.equal(
                editor.lineTextForBufferRow(1),
                "  current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(2), "}");
            });
          });

          describe("when the first copied line has leading whitespace", () => {
            it("preserves the line's leading whitespace", () => {
              editor.setSelectedBufferRange([
                [4, 0],
                [6, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([0, 0]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(0), "    while(items.length > 0) {");
              assert.equal(editor.lineTextForBufferRow(1), "      current = items.shift();");
            });
          });
        });

        describe("when the clipboard has many selections", () => {
          beforeEach(() => {
            editor.update({ autoIndentOnPaste: false });
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.copySelectedText();
          });

          it("pastes each selection in order separately into the buffer", () => {
            editor.setSelectedBufferRanges([
              [
                [1, 6],
                [1, 10],
              ],
              [
                [0, 4],
                [0, 13],
              ],
            ]);

            editor.moveRight();
            editor.insertText("_");
            editor.pasteText();
            assert.equal(editor.lineTextForBufferRow(0), "var quicksort_quicksort = function () {");
            assert.equal(editor.lineTextForBufferRow(1), "  var sort_sort = function(items) {");
          });

          describe("and the selections count does not match", () => {
            beforeEach(() => {
              return editor.setSelectedBufferRanges([
                [
                  [0, 4],
                  [0, 13],
                ],
              ]);
            });

            it("pastes the whole text into the buffer", () => {
              editor.pasteText();
              assert.equal(editor.lineTextForBufferRow(0), "var quicksort");
              assert.equal(editor.lineTextForBufferRow(1), "sort = function () {");
            });
          });
        });

        describe("when a full line was cut", () => {
          beforeEach(() => {
            editor.setCursorBufferPosition([2, 13]);
            editor.cutSelectedText();
            editor.setCursorBufferPosition([2, 13]);
          });

          it("pastes the line above the cursor and retains the cursor's column", () => {
            editor.pasteText();
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 13]));
          });
        });

        describe("when a full line was copied", () => {
          beforeEach(() => {
            editor.setCursorBufferPosition([2, 13]);
            editor.copySelectedText();
          });

          describe("when there is a selection", () => {
            it("overwrites the selection as with any copied text", async () => {
              await enableJavaScript(editor);
              editor.setSelectedBufferRange([
                [1, 2],
                [1, Infinity],
              ]);
              editor.pasteText();
              assert.equal(
                editor.lineTextForBufferRow(1),
                "  if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "");
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.ok(isEqual(editor.getCursorBufferPosition(), [2, 0]));
            });
          });

          describe("when there is no selection", () => {
            it("pastes the line above the cursor and retains the cursor's column", () => {
              editor.pasteText();
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 13]));
            });
          });
        });

        it("respects options that preserve the formatting of the pasted text", () => {
          editor.update({ autoIndentOnPaste: true });
          lumine.clipboard.write("a(x);\n  b(x);\r\nc(x);\n", { indentBasis: 0 });
          editor.setCursorBufferPosition([5, 0]);
          editor.insertText("  ");
          editor.pasteText({
            autoIndent: false,
            preserveTrailingLineIndentation: true,
            normalizeLineEndings: false,
          });

          assert.equal(editor.lineTextForBufferRow(5), "  a(x);");
          assert.equal(editor.lineTextForBufferRow(6), "  b(x);");
          assert.equal(editor.buffer.lineEndingForRow(6), os.EOL);
          assert.equal(editor.lineTextForBufferRow(7), "c(x);");
          assert.equal(editor.lineTextForBufferRow(8), "      current = items.shift();");
        });
      });
    });
  });
});
