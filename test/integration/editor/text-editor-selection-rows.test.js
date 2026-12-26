const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { openSampleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });

  describe("selection", () => {
    describe(".addSelectionBelow()", () => {
      describe("when the selection is non-empty", () => {
        it("selects the same region of the line below current selections if possible", () => {
          editor.setSelectedBufferRange([
            [3, 16],
            [3, 21],
          ]);
          editor.addSelectionForBufferRange([
            [3, 25],
            [3, 34],
          ]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 16],
                [3, 21],
              ],
              [
                [3, 25],
                [3, 34],
              ],
              [
                [4, 16],
                [4, 21],
              ],
              [
                [4, 25],
                [4, 29],
              ],
            ],
          );
        });

        it("skips lines that are too short to create a non-empty selection", () => {
          editor.setSelectedBufferRange([
            [3, 31],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 31],
                [3, 38],
              ],
              [
                [6, 31],
                [6, 38],
              ],
            ],
          );
        });

        it("honors the original selection's range (goal range) when adding across shorter lines", () => {
          editor.setSelectedBufferRange([
            [3, 22],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 22],
                [3, 38],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 30],
              ],
              [
                [6, 22],
                [6, 38],
              ],
            ],
          );
        });

        it("clears selection goal ranges when the selection changes", () => {
          editor.setSelectedBufferRange([
            [3, 22],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          editor.selectLeft();
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 22],
                [3, 37],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 28],
              ],
            ],
          );

          // goal range from previous add selection is honored next time
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 22],
                [3, 37],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 30],
              ], // select to end of line 5 because line 4's goal range was reset by line 3 previously
              [
                [6, 22],
                [6, 28],
              ],
            ],
          );
        });

        it("can add selections to soft-wrapped line segments", () => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(40);
          editor.setDefaultCharWidth(1);

          editor.setSelectedScreenRange([
            [3, 10],
            [3, 15],
          ]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [3, 10],
                [3, 15],
              ],
              [
                [4, 10],
                [4, 15],
              ],
            ],
          );
        });

        it("takes atomic tokens into account", async () => {
          editor = await lumine.workspace.open("sample-with-tabs-and-leading-comment.coffee", {
            autoIndent: false,
          });
          editor.setSelectedBufferRange([
            [2, 1],
            [2, 3],
          ]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [2, 1],
                [2, 3],
              ],
              [
                [3, 1],
                [3, 2],
              ],
            ],
          );
        });
      });

      describe("when the selection is empty", () => {
        describe("when lines are soft-wrapped", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(40);
          });

          it("skips soft-wrap indentation tokens", () => {
            editor.setCursorScreenPosition([3, 0]);
            editor.addSelectionBelow();

            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [3, 0],
                  [3, 0],
                ],
                [
                  [4, 4],
                  [4, 4],
                ],
              ],
            );
          });

          it("does not skip them if they're shorter than the current column", () => {
            editor.setCursorScreenPosition([3, 37]);
            editor.addSelectionBelow();

            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [3, 37],
                  [3, 37],
                ],
                [
                  [4, 26],
                  [4, 26],
                ],
              ],
            );
          });
        });

        it("does not skip lines that are shorter than the current column", () => {
          editor.setCursorBufferPosition([3, 36]);
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 36],
                [3, 36],
              ],
              [
                [4, 29],
                [4, 29],
              ],
              [
                [5, 30],
                [5, 30],
              ],
              [
                [6, 36],
                [6, 36],
              ],
            ],
          );
        });

        it("skips empty lines when the column is non-zero", () => {
          editor.setCursorBufferPosition([9, 4]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [9, 4],
                [9, 4],
              ],
              [
                [11, 4],
                [11, 4],
              ],
            ],
          );
        });

        it("does not skip empty lines when the column is zero", () => {
          editor.setCursorBufferPosition([9, 0]);
          editor.addSelectionBelow();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [9, 0],
                [9, 0],
              ],
              [
                [10, 0],
                [10, 0],
              ],
            ],
          );
        });
      });

      it("does not create a new selection if it would be fully contained within another selection", () => {
        editor.setText("abc\ndef\nghi\njkl\nmno");
        editor.setCursorBufferPosition([0, 1]);

        let addedSelectionCount = 0;
        editor.onDidAddSelection(() => {
          addedSelectionCount++;
        });

        editor.addSelectionBelow();
        editor.addSelectionBelow();
        editor.addSelectionBelow();
        assert.equal(addedSelectionCount, 3);
      });
    });

    describe(".addSelectionAbove()", () => {
      describe("when the selection is non-empty", () => {
        it("selects the same region of the line above current selections if possible", () => {
          editor.setSelectedBufferRange([
            [3, 16],
            [3, 21],
          ]);
          editor.addSelectionForBufferRange([
            [3, 37],
            [3, 44],
          ]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 16],
                [3, 21],
              ],
              [
                [3, 37],
                [3, 44],
              ],
              [
                [2, 16],
                [2, 21],
              ],
              [
                [2, 37],
                [2, 40],
              ],
            ],
          );
        });

        it("skips lines that are too short to create a non-empty selection", () => {
          editor.setSelectedBufferRange([
            [6, 31],
            [6, 38],
          ]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [6, 31],
                [6, 38],
              ],
              [
                [3, 31],
                [3, 38],
              ],
            ],
          );
        });

        it("honors the original selection's range (goal range) when adding across shorter lines", () => {
          editor.setSelectedBufferRange([
            [6, 22],
            [6, 38],
          ]);
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [6, 22],
                [6, 38],
              ],
              [
                [5, 22],
                [5, 30],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [3, 22],
                [3, 38],
              ],
            ],
          );
        });

        it("can add selections to soft-wrapped line segments", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(40);

          editor.setSelectedScreenRange([
            [4, 10],
            [4, 15],
          ]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedScreenRanges().map((range) => range.serialize()),
            [
              [
                [4, 10],
                [4, 15],
              ],
              [
                [3, 10],
                [3, 15],
              ],
            ],
          );
        });

        it("takes atomic tokens into account", async () => {
          editor = await lumine.workspace.open("sample-with-tabs-and-leading-comment.coffee", {
            autoIndent: false,
          });
          editor.setSelectedBufferRange([
            [3, 1],
            [3, 2],
          ]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [3, 1],
                [3, 2],
              ],
              [
                [2, 1],
                [2, 3],
              ],
            ],
          );
        });
      });

      describe("when the selection is empty", () => {
        describe("when lines are soft-wrapped", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(40);
          });

          it("skips soft-wrap indentation tokens", () => {
            editor.setCursorScreenPosition([5, 0]);
            editor.addSelectionAbove();

            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [5, 0],
                  [5, 0],
                ],
                [
                  [4, 4],
                  [4, 4],
                ],
              ],
            );
          });

          it("does not skip them if they're shorter than the current column", () => {
            editor.setCursorScreenPosition([5, 29]);
            editor.addSelectionAbove();

            assert.deepEqual(
              editor.getSelectedScreenRanges().map((range) => range.serialize()),
              [
                [
                  [5, 29],
                  [5, 29],
                ],
                [
                  [4, 26],
                  [4, 26],
                ],
              ],
            );
          });
        });

        it("does not skip lines that are shorter than the current column", () => {
          editor.setCursorBufferPosition([6, 36]);
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [6, 36],
                [6, 36],
              ],
              [
                [5, 30],
                [5, 30],
              ],
              [
                [4, 29],
                [4, 29],
              ],
              [
                [3, 36],
                [3, 36],
              ],
            ],
          );
        });

        it("skips empty lines when the column is non-zero", () => {
          editor.setCursorBufferPosition([11, 4]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [11, 4],
                [11, 4],
              ],
              [
                [9, 4],
                [9, 4],
              ],
            ],
          );
        });

        it("does not skip empty lines when the column is zero", () => {
          editor.setCursorBufferPosition([10, 0]);
          editor.addSelectionAbove();
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            [
              [
                [10, 0],
                [10, 0],
              ],
              [
                [9, 0],
                [9, 0],
              ],
            ],
          );
        });
      });

      it("does not create a new selection if it would be fully contained within another selection", () => {
        editor.setText("abc\ndef\nghi\njkl\nmno");
        editor.setCursorBufferPosition([4, 1]);

        let addedSelectionCount = 0;
        editor.onDidAddSelection(() => {
          addedSelectionCount++;
        });

        editor.addSelectionAbove();
        editor.addSelectionAbove();
        editor.addSelectionAbove();
        assert.equal(addedSelectionCount, 3);
      });
    });
  });
});
