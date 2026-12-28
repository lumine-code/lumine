const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createSampleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach((t) => {
    editor = createSampleEditor(t);
  });

  describe("buffer manipulation", () => {
    it("keeps each selection's direction when assigning ranges without an explicit direction", () => {
      editor.setText("abc\ndef");
      const ranges = [
        [
          [0, 0],
          [0, 1],
        ],
        [
          [1, 0],
          [1, 1],
        ],
      ];
      editor.setSelectedBufferRanges(ranges);
      const [first, second] = editor.getSelections();
      first.setBufferRange(ranges[0], { reversed: true });
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 2],
        ],
        [
          [1, 1],
          [1, 2],
        ],
      ]);
      assert.equal(first.isReversed(), true);
      assert.equal(second.isReversed(), false);
      const options = Object.freeze({ autoscroll: false });
      second.setBufferRange(ranges[1], options);
      first.setBufferRange(ranges[0], options);
      assert.equal(first.isReversed(), true);
      assert.equal(second.isReversed(), false);
    });

    describe(".moveSelectionLeft()", () => {
      it("moves one active selection on one line one column to the left", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 13],
        ]);
        assert.equal(editor.getSelectedText(), "quicksort");

        editor.moveSelectionLeft();

        assert.equal(editor.getSelectedText(), "quicksort");
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 3],
          [0, 12],
        ]);
      });

      it("moves multiple active selections on one line one column to the left", () => {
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
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");

        editor.moveSelectionLeft();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 12],
            ],
            [
              [0, 15],
              [0, 23],
            ],
          ],
        );
      });

      it("moves multiple active selections on multiple lines one column to the left", () => {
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
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");

        editor.moveSelectionLeft();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 12],
            ],
            [
              [1, 5],
              [1, 9],
            ],
          ],
        );
      });

      describe("when a selection is at the first column of a line", () => {
        it("does not change the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 0],
              [0, 3],
            ],
            [
              [1, 0],
              [1, 3],
            ],
          ]);
          const selections = editor.getSelections();

          assert.equal(selections[0].getText(), "var");
          assert.equal(selections[1].getText(), "  v");

          editor.moveSelectionLeft();
          editor.moveSelectionLeft();

          assert.equal(selections[0].getText(), "var");
          assert.equal(selections[1].getText(), "  v");
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [0, 0],
                [0, 3],
              ],
              [
                [1, 0],
                [1, 3],
              ],
            ],
          );
        });

        describe("when multiple selections are active on one line", () => {
          it("does not change the selection", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 0],
                [0, 3],
              ],
              [
                [0, 4],
                [0, 13],
              ],
            ]);
            const selections = editor.getSelections();

            assert.equal(selections[0].getText(), "var");
            assert.equal(selections[1].getText(), "quicksort");

            editor.moveSelectionLeft();

            assert.equal(selections[0].getText(), "var");
            assert.equal(selections[1].getText(), "quicksort");
            assert.deepEqual(
              editor.getSelectedBufferRanges().map((range) => range.serialize()),
              [
                [
                  [0, 0],
                  [0, 3],
                ],
                [
                  [0, 4],
                  [0, 13],
                ],
              ],
            );
          });
        });
      });
    });

    describe(".moveSelectionRight()", () => {
      it("moves one active selection on one line one column to the right", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 13],
        ]);
        assert.equal(editor.getSelectedText(), "quicksort");

        editor.moveSelectionRight();

        assert.equal(editor.getSelectedText(), "quicksort");
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 5],
          [0, 14],
        ]);
      });

      it("moves multiple active selections on one line one column to the right", () => {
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
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");

        editor.moveSelectionRight();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 5],
              [0, 14],
            ],
            [
              [0, 17],
              [0, 25],
            ],
          ],
        );
      });

      it("moves multiple active selections on multiple lines one column to the right", () => {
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
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");

        editor.moveSelectionRight();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 5],
              [0, 14],
            ],
            [
              [1, 7],
              [1, 11],
            ],
          ],
        );
      });

      describe("when a selection is at the last column of a line", () => {
        it("does not change the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [2, 34],
              [2, 40],
            ],
            [
              [5, 22],
              [5, 30],
            ],
          ]);
          const selections = editor.getSelections();

          assert.equal(selections[0].getText(), "items;");
          assert.equal(selections[1].getText(), "shift();");

          editor.moveSelectionRight();
          editor.moveSelectionRight();

          assert.equal(selections[0].getText(), "items;");
          assert.equal(selections[1].getText(), "shift();");
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [2, 34],
                [2, 40],
              ],
              [
                [5, 22],
                [5, 30],
              ],
            ],
          );
        });

        describe("when multiple selections are active on one line", () => {
          it("does not change the selection", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 27],
                [2, 33],
              ],
              [
                [2, 34],
                [2, 40],
              ],
            ]);
            const selections = editor.getSelections();

            assert.equal(selections[0].getText(), "return");
            assert.equal(selections[1].getText(), "items;");

            editor.moveSelectionRight();

            assert.equal(selections[0].getText(), "return");
            assert.equal(selections[1].getText(), "items;");
            assert.deepEqual(
              editor.getSelectedBufferRanges().map((range) => range.serialize()),
              [
                [
                  [2, 27],
                  [2, 33],
                ],
                [
                  [2, 34],
                  [2, 40],
                ],
              ],
            );
          });
        });
      });
    });

    describe("when readonly", () => {
      beforeEach(() => {
        editor.setReadOnly(true);
      });

      const modifications = [
        {
          name: "moveLineUp",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 0]);
            editor.moveLineUp(opts);
          },
        },
        {
          name: "moveLineDown",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 0]);
            editor.moveLineDown(opts);
          },
        },
        {
          name: "insertText",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [1, 0],
              [1, 2],
            ]);
            editor.insertText("xxx", opts);
          },
        },
        {
          name: "insertNewline",
          op: (opts = {}) => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.insertNewline(opts);
          },
        },
        {
          name: "insertNewlineBelow",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 2]);
            editor.insertNewlineBelow(opts);
          },
        },
        {
          name: "insertNewlineAbove",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0]);
            editor.insertNewlineAbove(opts);
          },
        },
        {
          name: "backspace",
          op: (opts = {}) => {
            editor.setCursorScreenPosition({ row: 1, column: 7 });
            editor.backspace(opts);
          },
        },
        {
          name: "deleteToPreviousWordBoundary",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 16]);
            editor.deleteToPreviousWordBoundary(opts);
          },
        },
        {
          name: "deleteToNextWordBoundary",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 15]);
            editor.deleteToNextWordBoundary(opts);
          },
        },
        {
          name: "deleteToBeginningOfWord",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToBeginningOfWord(opts);
          },
        },
        {
          name: "deleteToEndOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToEndOfLine(opts);
          },
        },
        {
          name: "deleteToBeginningOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToBeginningOfLine(opts);
          },
        },
        {
          name: "delete",
          op: (opts = {}) => {
            editor.setCursorScreenPosition([1, 6]);
            editor.delete(opts);
          },
        },
        {
          name: "deleteToEndOfWord",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToEndOfWord(opts);
          },
        },
        {
          name: "indent",
          op: (opts = {}) => {
            editor.indent(opts);
          },
        },
        {
          name: "cutSelectedText",
          op: (opts = {}) => {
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
            editor.cutSelectedText(opts);
          },
        },
        {
          name: "cutToEndOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 20]);
            editor.cutToEndOfLine(opts);
          },
        },
        {
          name: "cutToEndOfBufferLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 20]);
            editor.cutToEndOfBufferLine(opts);
          },
        },
        {
          name: "pasteText",
          op: (opts = {}) => {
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
            editor.pasteText(opts);
          },
        },
        {
          name: "indentSelectedRows",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows(opts);
          },
        },
        {
          name: "outdentSelectedRows",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [1, 3],
              [1, 3],
            ]);
            editor.outdentSelectedRows(opts);
          },
        },
        {
          name: "autoIndentSelectedRows",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 0]);
            editor.insertText("function() {\ninside=true\n}\n  i=1\n", opts);
            editor.getLastSelection().setBufferRange([
              [2, 0],
              [6, 0],
            ]);
            editor.autoIndentSelectedRows(opts);
          },
        },
        {
          name: "undo/redo",
          op: (opts = {}) => {
            editor.insertText("foo", opts);
            editor.undo(opts);
            editor.redo(opts);
          },
        },
      ];

      describe("without bypassReadOnly", () => {
        for (const { name, op } of modifications) {
          it(`throws an error on ${name}`, () => {
            assert.throws(op);
          });
        }
      });

      describe("with bypassReadOnly", () => {
        for (const { name, op } of modifications) {
          it(`permits ${name}`, () => {
            op({ bypassReadOnly: true });
          });
        }
      });
    });
  });
});
