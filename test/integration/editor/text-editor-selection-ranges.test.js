const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  openSampleEditor,
  enableJavaScript,
  settleEditor,
  recordBulkRemovals,
} = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });
  afterEach(() => settleEditor(editor));

  describe("selection", () => {
    let selection;

    beforeEach(() => {
      selection = editor.getLastSelection();
    });
    describe(".selectWordsContainingCursors()", () => {
      describe("when the cursor is inside a word", () => {
        it("selects the entire word", () => {
          editor.setCursorScreenPosition([0, 8]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "quicksort");
        });
      });

      describe("when the cursor is between two words", () => {
        it("selects the word the cursor is on", () => {
          editor.setCursorBufferPosition([0, 4]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "quicksort");

          editor.setCursorBufferPosition([0, 3]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "var");

          editor.setCursorBufferPosition([1, 22]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "items");
        });
      });

      describe("when the cursor is inside a region of whitespace", () => {
        it("selects the whitespace region", () => {
          editor.setCursorScreenPosition([5, 2]);
          editor.selectWordsContainingCursors();
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [5, 0],
            [5, 6],
          ]);

          editor.setCursorScreenPosition([5, 0]);
          editor.selectWordsContainingCursors();
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [5, 0],
            [5, 6],
          ]);
        });
      });

      describe("when the cursor is at the end of the text", () => {
        it("select the previous word", () => {
          editor.buffer.append("word");
          editor.moveToBottom();
          editor.selectWordsContainingCursors();
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [12, 2],
            [12, 6],
          ]);
        });
      });

      it("selects words based on the non-word characters configured at the cursor's current scope", async (t) => {
        await enableJavaScript(editor);
        editor.setText("one-one; 'two-two'; three-three");

        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([0, 12]);

        const scopeDescriptors = editor.getCursors().map((c) => c.getScopeDescriptor());
        assert.deepEqual(scopeDescriptors[0].getScopesArray(), ["source.js"]);
        assert.deepEqual(scopeDescriptors[1].getScopesArray(), [
          "source.js",
          "string.quoted.single.js",
        ]);

        t.mock.method(
          editor.getBuffer().getLanguageMode(),
          "getNonWordCharacters",
          function (position) {
            const result = "/()\"':,.;<>~!@#$%^&*|+=[]{}`?";
            const scopes = this.scopeDescriptorForPosition(position).getScopesArray();
            if (scopes.some((scope) => scope.startsWith("string"))) {
              return result;
            } else {
              return result + "-";
            }
          },
        );

        editor.selectWordsContainingCursors();

        assert.equal(editor.getSelections()[0].getText(), "one");
        assert.equal(editor.getSelections()[1].getText(), "two-two");
      });
    });

    describe(".setSelectedBufferRanges(ranges)", () => {
      it("accounts for every selection it discards", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [2, 4],
          ],
          [
            [3, 2],
            [3, 4],
          ],
          [
            [4, 2],
            [4, 4],
          ],
          [
            [5, 2],
            [5, 4],
          ],
        ]);
        const discarded = editor.getSelections().slice(1);
        const { removedSelections, removedCursors } = recordBulkRemovals(editor);

        editor.setSelectedBufferRanges([
          [
            [1, 1],
            [1, 3],
          ],
        ]);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      it("clears existing selections and creates selections for each of the given ranges", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 2],
              [3, 3],
            ],
            [
              [4, 4],
              [5, 5],
            ],
          ],
        );

        editor.setSelectedBufferRanges([
          [
            [5, 5],
            [6, 6],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [5, 5],
              [6, 6],
            ],
          ],
        );
      });

      it("merges intersecting selections", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 0],
            [5, 5],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 2],
              [5, 5],
            ],
          ],
        );
      });

      it("does not merge non-empty adjacent selections", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 3],
            [5, 5],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 2],
              [3, 3],
            ],
            [
              [3, 3],
              [5, 5],
            ],
          ],
        );
      });

      it("recycles existing selection instances", () => {
        selection = editor.getLastSelection();
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);

        const [selection1] = editor.getSelections();
        assert.equal(selection1, selection);
        assert.deepEqual(selection1.getBufferRange().serialize(), [
          [2, 2],
          [3, 3],
        ]);
      });

      describe("when the 'preserveFolds' option is false (the default)", () => {
        it("removes folds that contain one or both of the selection's end points", () => {
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 0],
          ]);
          editor.foldBufferRowRange(1, 4);
          editor.foldBufferRowRange(2, 3);
          editor.foldBufferRowRange(6, 8);
          editor.foldBufferRowRange(10, 11);

          editor.setSelectedBufferRanges([
            [
              [2, 2],
              [3, 3],
            ],
            [
              [6, 6],
              [7, 7],
            ],
          ]);
          assert.ok(!editor.isFoldedAtScreenRow(1));
          assert.ok(!editor.isFoldedAtScreenRow(2));
          assert.ok(!editor.isFoldedAtScreenRow(6));
          assert.ok(editor.isFoldedAtScreenRow(10));

          editor.setSelectedBufferRange([
            [10, 0],
            [12, 0],
          ]);
          assert.ok(editor.isFoldedAtScreenRow(10));
        });
      });

      describe("when the 'preserveFolds' option is true", () => {
        it("does not remove folds that contain the selections", () => {
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 0],
          ]);
          editor.foldBufferRowRange(1, 4);
          editor.foldBufferRowRange(6, 8);
          editor.setSelectedBufferRanges(
            [
              [
                [2, 2],
                [3, 3],
              ],
              [
                [6, 0],
                [6, 1],
              ],
            ],
            {
              preserveFolds: true,
            },
          );
          assert.ok(editor.isFoldedAtBufferRow(1));
          assert.ok(editor.isFoldedAtBufferRow(6));
        });
      });
    });

    describe(".setSelectedScreenRanges(ranges)", () => {
      it("accounts for every selection it discards", () => {
        editor.setSelectedScreenRanges([
          [
            [2, 2],
            [2, 4],
          ],
          [
            [3, 2],
            [3, 4],
          ],
          [
            [4, 2],
            [4, 4],
          ],
        ]);
        const discarded = editor.getSelections().slice(1);
        const { removedSelections, removedCursors } = recordBulkRemovals(editor);

        editor.setSelectedScreenRanges([
          [
            [1, 1],
            [1, 3],
          ],
        ]);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      beforeEach(async () => {
        await enableJavaScript(editor);
        return editor.foldBufferRow(4);
      });

      it("clears existing selections and creates selections for each of the given ranges", () => {
        editor.setSelectedScreenRanges([
          [
            [3, 4],
            [3, 7],
          ],
          [
            [5, 4],
            [5, 7],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [3, 4],
              [3, 7],
            ],
            [
              [8, 4],
              [8, 7],
            ],
          ],
        );

        editor.setSelectedScreenRanges([
          [
            [6, 2],
            [6, 4],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedScreenRanges().map((range) => range.serialize()),
          [
            [
              [6, 2],
              [6, 4],
            ],
          ],
        );
      });

      it("merges intersecting selections and unfolds the fold which contain them", async () => {
        await enableJavaScript(editor);
        editor.foldBufferRow(0);

        // Use buffer ranges because only the first line is on screen
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 0],
            [5, 5],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [2, 2],
              [5, 5],
            ],
          ],
        );
      });

      it("recycles existing selection instances", () => {
        selection = editor.getLastSelection();
        editor.setSelectedScreenRanges([
          [
            [2, 2],
            [3, 4],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);

        const [selection1] = editor.getSelections();
        assert.equal(selection1, selection);
        assert.deepEqual(selection1.getScreenRange().serialize(), [
          [2, 2],
          [3, 4],
        ]);
      });
    });

    describe(".selectMarker(marker)", () => {
      describe("if the marker is valid", () => {
        it("selects the marker's range and returns the selected range", () => {
          const marker = editor.markBufferRange([
            [0, 1],
            [3, 3],
          ]);
          assert.deepEqual(editor.selectMarker(marker).serialize(), [
            [0, 1],
            [3, 3],
          ]);
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [0, 1],
            [3, 3],
          ]);
        });
      });

      describe("if the marker is invalid", () => {
        it("does not change the selection and returns a falsy value", () => {
          const marker = editor.markBufferRange([
            [0, 1],
            [3, 3],
          ]);
          marker.destroy();
          assert.ok(!editor.selectMarker(marker));
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [0, 0],
            [0, 0],
          ]);
        });
      });
    });

    describe(".addSelectionForBufferRange(bufferRange)", () => {
      it("adds a selection for the specified buffer range", () => {
        editor.addSelectionForBufferRange([
          [3, 4],
          [5, 6],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 4],
              [5, 6],
            ],
          ],
        );
      });
    });
  });
});
