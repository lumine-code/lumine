const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const dedent = require("dedent");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe(".moveLineUp", () => {
      it("moves the line under the cursor up", () => {
        editor.setCursorBufferPosition([1, 0]);
        editor.moveLineUp();
        assert.equal(
          editor.getTextInBufferRange([
            [0, 0],
            [0, 30],
          ]),
          "  var sort = function(items) {",
        );
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      it("updates the line's indentation when the the autoIndent setting is true", async () => {
        await enableJavaScript(editor);
        editor.update({ autoIndent: true });
        editor.setCursorBufferPosition([1, 0]);
        editor.moveLineUp();
        assert.equal(await editor.whenGrammarSettled(), true);
        assert.equal(editor.indentationForBufferRow(0), 0);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      describe("when there is a single selection", () => {
        describe("when the selection spans a single line", () => {
          describe("when there is no fold in the preceding row", () => {
            it("moves the line to the preceding row", () => {
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              editor.setSelectedBufferRange([
                [3, 2],
                [3, 9],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [2, 2],
                  [2, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is at the beginning of a fold", () => {
            it("moves the line to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );
              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [4, 2],
                  [4, 9],
                ]),
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [3, 9],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
            });
          });

          describe("when the preceding row consists of folded code", () => {
            it("moves the line above the folded row and perseveres the correct folds", () => {
              assert.equal(
                editor.lineTextForBufferRow(8),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(9), "  };");

              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRange([
                [8, 0],
                [8, 4],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [4, 0],
                  [4, 4],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when the selection spans multiple lines", () => {
          it("moves the lines spanned by the selection to the preceding row", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [3, 2],
              [4, 9],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [2, 2],
                [3, 9],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    if (items.length <= 1) return items;",
            );
          });

          describe("when the selection's end intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [3, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(!editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [2, 2],
                  [3, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    if (items.length <= 1) return items;",
              );

              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
            });
          });

          describe("when the selection's start intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [8, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [7, 9],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(
                editor.lineTextForBufferRow(8),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
            });
          });
        });

        describe("when the selection spans multiple lines, but ends at column 0", () => {
          it("does not move the last line of the selection", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [3, 2],
              [4, 0],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [2, 2],
                [3, 0],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
          });
        });

        describe("when the preceding row is a folded row", () => {
          it("moves the lines spanned by the selection to the preceding row, but preserves the folded code", () => {
            assert.equal(
              editor.lineTextForBufferRow(8),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(editor.lineTextForBufferRow(9), "  };");

            editor.foldBufferRowRange(4, 7);
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.setSelectedBufferRange([
              [8, 0],
              [9, 2],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [4, 0],
                [5, 2],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(editor.lineTextForBufferRow(5), "  };");
            assert.equal(editor.lineTextForBufferRow(6), "    while(items.length > 0) {");
            assert.ok(!editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(editor.isFoldedAtBufferRow(9));
            assert.ok(!editor.isFoldedAtBufferRow(10));
          });
        });
      });

      describe("when there are multiple selections", () => {
        describe("when all the selections span different lines", () => {
          describe("when there is no folds", () => {
            it("moves all lines that are spanned by a selection to the preceding row", () => {
              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
                [
                  [5, 2],
                  [5, 9],
                ],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [0, 2],
                    [0, 9],
                  ],
                  [
                    [2, 2],
                    [2, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(0), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(1), "var quicksort = function () {");
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(4), "      current = items.shift();");
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            });
          });

          describe("when one selection intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRanges(
                [
                  [
                    [2, 2],
                    [2, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                ],
                { preserveFolds: true },
              );

              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(!editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [1, 2],
                    [1, 9],
                  ],
                  [
                    [3, 2],
                    [3, 9],
                  ],
                ]),
              );

              assert.equal(
                editor.lineTextForBufferRow(1),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(!editor.isFoldedAtBufferRow(1));
              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
            });
          });

          describe("when there is a fold", () => {
            it("moves all lines that spanned by a selection to preceding row, preserving all folds", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [8, 0],
                  [8, 3],
                ],
                [
                  [11, 0],
                  [11, 5],
                ],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [4, 0],
                    [4, 3],
                  ],
                  [
                    [10, 0],
                    [10, 5],
                  ],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(
                editor.lineTextForBufferRow(10),
                "  return sort(Array.apply(this, arguments));",
              );
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when there are many folds", () => {
          beforeEach(async () => {
            editor = await lumine.workspace.open("sample-with-many-folds.js", {
              autoIndent: false,
            });
          });

          describe("and many selections intersects folded rows", () => {
            it("moves and preserves all the folds", () => {
              editor.foldBufferRowRange(2, 4);
              editor.foldBufferRowRange(7, 9);

              editor.setSelectedBufferRanges(
                [
                  [
                    [1, 0],
                    [5, 4],
                  ],
                  [
                    [7, 0],
                    [7, 4],
                  ],
                ],
                { preserveFolds: true },
              );

              editor.moveLineUp();

              assert.deepEqual(editor.lineTextForBufferRow(1), "function f3() {");
              assert.deepEqual(editor.lineTextForBufferRow(4), "6;");
              assert.deepEqual(editor.lineTextForBufferRow(5), "1;");
              assert.deepEqual(editor.lineTextForBufferRow(6), "function f8() {");
              assert.deepEqual(editor.lineTextForBufferRow(9), "7;");

              assert.ok(editor.isFoldedAtBufferRow(1));
              assert.ok(editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(!editor.isFoldedAtBufferRow(4));

              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when some of the selections span the same lines", () => {
          it("moves lines that contain multiple selections correctly", () => {
            editor.setSelectedBufferRanges([
              [
                [3, 2],
                [3, 9],
              ],
              [
                [3, 12],
                [3, 13],
              ],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [2, 12],
                  [2, 13],
                ],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
          });
        });

        describe("when one of the selections spans line 0", () => {
          it("doesn't move any lines, since line 0 can't move", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 2],
                [1, 9],
              ],
              [
                [2, 2],
                [2, 9],
              ],
              [
                [4, 2],
                [4, 9],
              ],
            ]);

            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [0, 2],
                  [1, 9],
                ],
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ]),
            );
            assert.equal(buffer.getFileState(), "unmodified");
          });
        });

        describe("when one of the selections spans the last line, and it is empty", () => {
          it("doesn't move any lines, since the last line can't move", () => {
            buffer.append("\n");
            editor.setSelectedBufferRanges([
              [
                [0, 2],
                [1, 9],
              ],
              [
                [2, 2],
                [2, 9],
              ],
              [
                [13, 0],
                [13, 0],
              ],
            ]);

            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [0, 2],
                  [1, 9],
                ],
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [13, 0],
                  [13, 0],
                ],
              ]),
            );
          });
        });
      });
    });

    describe(".moveLineDown", () => {
      it("moves the line under the cursor down", () => {
        editor.setCursorBufferPosition([0, 0]);
        editor.moveLineDown();
        assert.equal(
          editor.getTextInBufferRange([
            [1, 0],
            [1, 31],
          ]),
          "var quicksort = function () {",
        );
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      it("updates the line's indentation when the editor.autoIndent setting is true", async () => {
        await enableJavaScript(editor);
        editor.update({ autoIndent: true });
        editor.setCursorBufferPosition([0, 0]);
        editor.moveLineDown();
        assert.equal(await editor.whenGrammarSettled(), true);
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 2);
      });

      describe("when there is a single selection", () => {
        describe("when the selection spans a single line", () => {
          describe("when there is no fold in the following row", () => {
            it("moves the line to the following row", () => {
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              editor.setSelectedBufferRange([
                [2, 2],
                [2, 9],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [3, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is at the beginning of a fold", () => {
            it("moves the line to the following row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [5, 2],
                  [5, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");

              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });

          describe("when the following row is a folded row", () => {
            it("moves the line below the folded row and preserves the fold", () => {
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRange([
                [3, 0],
                [3, 4],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [7, 0],
                  [7, 4],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));

              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
            });
          });
        });

        describe("when the selection spans multiple lines", () => {
          it("moves the lines spanned by the selection to the following row", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [2, 2],
              [3, 9],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [3, 2],
                [4, 9],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
          });
        });

        describe("when the selection spans multiple lines, but ends at column 0", () => {
          it("does not move the last line of the selection", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [2, 2],
              [3, 0],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [3, 2],
                [4, 0],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
          });
        });

        describe("when the selection's end intersects a fold", () => {
          it("moves the lines to the following row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRange(
              [
                [3, 2],
                [4, 9],
              ],
              {
                preserveFolds: true,
              },
            );

            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [4, 2],
                [5, 9],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");

            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
          });
        });

        describe("when the selection's start intersects a fold", () => {
          it("moves the lines to the following row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRange(
              [
                [4, 2],
                [8, 9],
              ],
              {
                preserveFolds: true,
              },
            );

            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [5, 2],
                [9, 9],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(4), "  };");
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(9),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );

            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
            assert.ok(!editor.isFoldedAtBufferRow(10));
          });
        });

        describe("when the following row is a folded row", () => {
          it("moves the lines spanned by the selection to the following row, but preserves the folded code", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );

            editor.foldBufferRowRange(4, 7);
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.setSelectedBufferRange([
              [2, 0],
              [3, 2],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [6, 0],
                [7, 2],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
            assert.ok(!editor.isFoldedAtBufferRow(1));
            assert.ok(editor.isFoldedAtBufferRow(2));
            assert.ok(editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(!editor.isFoldedAtBufferRow(6));
            assert.equal(
              editor.lineTextForBufferRow(6),
              "    if (items.length <= 1) return items;",
            );
          });
        });

        describe("when the last line of selection does not end with a valid line ending", () => {
          it("appends line ending to last line and moves the lines spanned by the selection to the preceding row", () => {
            assert.equal(editor.lineTextForBufferRow(9), "  };");
            assert.equal(editor.lineTextForBufferRow(10), "");
            assert.equal(
              editor.lineTextForBufferRow(11),
              "  return sort(Array.apply(this, arguments));",
            );
            assert.equal(editor.lineTextForBufferRow(12), "};");

            editor.setSelectedBufferRange([
              [10, 0],
              [12, 2],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 0],
                [11, 2],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(9), "");
            assert.equal(
              editor.lineTextForBufferRow(10),
              "  return sort(Array.apply(this, arguments));",
            );
            assert.equal(editor.lineTextForBufferRow(11), "};");
            assert.equal(editor.lineTextForBufferRow(12), "  };");
          });
        });
      });

      describe("when there are multiple selections", () => {
        describe("when all the selections span different lines", () => {
          describe("when there is no folds", () => {
            it("moves all lines that are spanned by a selection to the following row", () => {
              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
                [
                  [5, 2],
                  [5, 9],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [6, 2],
                    [6, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                  [
                    [2, 2],
                    [2, 9],
                  ],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(1),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(5),
                "      current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(6), "      current = items.shift();");
            });
          });

          describe("when there are many folds", () => {
            beforeEach(async () => {
              editor = await lumine.workspace.open("sample-with-many-folds.js", {
                autoIndent: false,
              });
            });

            describe("and many selections intersects folded rows", () => {
              it("moves and preserves all the folds", () => {
                editor.foldBufferRowRange(2, 4);
                editor.foldBufferRowRange(7, 9);

                editor.setSelectedBufferRanges(
                  [
                    [
                      [2, 0],
                      [2, 4],
                    ],
                    [
                      [6, 0],
                      [10, 4],
                    ],
                  ],
                  { preserveFolds: true },
                );

                editor.moveLineDown();

                assert.deepEqual(editor.lineTextForBufferRow(2), "6;");
                assert.deepEqual(editor.lineTextForBufferRow(3), "function f3() {");
                assert.deepEqual(editor.lineTextForBufferRow(6), "12;");
                assert.deepEqual(editor.lineTextForBufferRow(7), "7;");
                assert.deepEqual(editor.lineTextForBufferRow(8), "function f8() {");
                assert.deepEqual(editor.lineTextForBufferRow(11), "11;");

                assert.ok(!editor.isFoldedAtBufferRow(2));
                assert.ok(editor.isFoldedAtBufferRow(3));
                assert.ok(editor.isFoldedAtBufferRow(4));
                assert.ok(editor.isFoldedAtBufferRow(5));
                assert.ok(!editor.isFoldedAtBufferRow(6));
                assert.ok(!editor.isFoldedAtBufferRow(7));
                assert.ok(editor.isFoldedAtBufferRow(8));
                assert.ok(editor.isFoldedAtBufferRow(9));
                assert.ok(editor.isFoldedAtBufferRow(10));
                assert.ok(!editor.isFoldedAtBufferRow(11));
              });
            });
          });

          describe("when there is a fold below one of the selected row", () => {
            it("moves all lines spanned by a selection to the following row, preserving the fold", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 6],
                ],
                [
                  [3, 0],
                  [3, 4],
                ],
                [
                  [8, 0],
                  [8, 3],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [9, 0],
                    [9, 3],
                  ],
                  [
                    [7, 0],
                    [7, 4],
                  ],
                  [
                    [2, 2],
                    [2, 6],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(9),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
            });
          });

          describe("when there is a fold below a group of multiple selections without any lines with no selection in-between", () => {
            it("moves all the lines below the fold, preserving the fold", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [2, 2],
                  [2, 6],
                ],
                [
                  [3, 0],
                  [3, 4],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [7, 0],
                    [7, 4],
                  ],
                  [
                    [6, 2],
                    [6, 6],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(!editor.isFoldedAtBufferRow(6));
              assert.equal(
                editor.lineTextForBufferRow(6),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
            });
          });
        });

        describe("when one selection intersects a fold", () => {
          it("moves the lines to the previous row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRanges(
              [
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ],
              { preserveFolds: true },
            );

            assert.ok(!editor.isFoldedAtBufferRow(2));
            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [5, 2],
                  [5, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
              ]),
            );

            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );

            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(editor.lineTextForBufferRow(9), "  };");

            assert.ok(!editor.isFoldedAtBufferRow(2));
            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
          });
        });

        describe("when some of the selections span the same lines", () => {
          it("moves lines that contain multiple selections correctly", () => {
            editor.setSelectedBufferRanges([
              [
                [3, 2],
                [3, 9],
              ],
              [
                [3, 12],
                [3, 13],
              ],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [4, 12],
                  [4, 13],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
          });
        });

        describe("when the selections are above a wrapped line", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setEditorWidthInChars(80);
            editor.setText(dedent`
              1
              2
              Lorem ipsum dolor sit amet, consectetuer adipiscing elit, sed diam nonummy nibh euismod tincidunt ut laoreet dolore magna aliquam erat volutpat. Ut wisi enim ad minim veniam, quis nostrud exerci tation ullamcorper suscipit lobortis nisl ut aliquip ex ea commodo consequat.
              3
              4
            `);
          });

          it("moves the lines past the soft wrapped line", () => {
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

            editor.moveLineDown();

            assert.notEqual(editor.lineTextForBufferRow(0), "2");
            assert.equal(editor.lineTextForBufferRow(1), "1");
            assert.equal(editor.lineTextForBufferRow(2), "2");
          });
        });
      });

      describe("when the line is the last buffer row", () => {
        it("doesn't move it", () => {
          editor.setText("abc\ndef");
          editor.setCursorBufferPosition([1, 0]);
          editor.moveLineDown();
          assert.equal(editor.getText(), "abc\ndef");
        });
      });
    });
  });
});
