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

  describe("selection", () => {
    let selection;

    beforeEach(() => {
      selection = editor.getLastSelection();
    });
    describe(".getLastSelection()", () => {
      it("creates a new selection at (0, 0) if the last selection has been destroyed", () => {
        editor.getLastSelection().destroy();
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
      });

      it("doesn't get stuck in a infinite loop when called from ::onDidAddCursor after the last selection has been destroyed (regression)", () => {
        let callCount = 0;
        editor.getLastSelection().destroy();
        editor.onDidAddCursor(function (_cursor) {
          callCount++;
          editor.getLastSelection();
        });
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
        assert.equal(callCount, 1);
      });
    });

    describe(".getSelections()", () => {
      it("creates a new selection at (0, 0) if the last selection has been destroyed", () => {
        editor.getLastSelection().destroy();
        assert.ok(
          isEqual(editor.getSelections()[0].getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
      });
    });

    describe("when the selection range changes", () => {
      it("emits an event with the old range, new range, and the selection that moved", (t) => {
        let rangeChangedHandler;
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);

        editor.onDidChangeSelectionRange((rangeChangedHandler = t.mock.fn()));
        editor.selectToBufferPosition([6, 2]);

        assert.notEqual(rangeChangedHandler.mock.callCount(), 0);
        const eventObject = rangeChangedHandler.mock.calls.at(-1).arguments[0];

        assert.ok(
          isEqual(eventObject.oldBufferRange, [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(eventObject.oldScreenRange, [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(eventObject.newBufferRange, [
            [3, 0],
            [6, 2],
          ]),
        );
        assert.ok(
          isEqual(eventObject.newScreenRange, [
            [3, 0],
            [6, 2],
          ]),
        );
        assert.equal(eventObject.selection, selection);
      });
    });

    describe(".selectUp/Down/Left/Right()", () => {
      it("expands each selection to its cursor's new location", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 13],
          ],
          [
            [3, 16],
            [3, 21],
          ],
        ]);
        const [selection1, selection2] = editor.getSelections();

        editor.selectRight();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 14],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 22],
          ]),
        );

        editor.selectLeft();
        editor.selectLeft();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 20],
          ]),
        );

        editor.selectDown();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [1, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [4, 20],
          ]),
        );

        editor.selectUp();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 20],
          ]),
        );
      });

      it("merges selections when they intersect when moving down", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 13],
          ],
          [
            [1, 10],
            [1, 20],
          ],
          [
            [2, 15],
            [3, 25],
          ],
        ]);
        const [selection1] = editor.getSelections();

        editor.selectDown();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 9],
            [4, 25],
          ]),
        );
        assert.ok(!selection1.isReversed());
      });

      it("merges selections when they intersect when moving up", () => {
        editor.setSelectedBufferRanges(
          [
            [
              [0, 9],
              [0, 13],
            ],
            [
              [1, 10],
              [1, 20],
            ],
          ],
          { reversed: true },
        );
        const [selection1] = editor.getSelections();

        editor.selectUp();
        assert.equal(editor.getSelections().length, 1);
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 0],
            [1, 20],
          ]),
        );
        assert.ok(selection1.isReversed());
      });

      it("merges selections when they intersect when moving left", () => {
        editor.setSelectedBufferRanges(
          [
            [
              [0, 9],
              [0, 13],
            ],
            [
              [0, 13],
              [1, 20],
            ],
          ],
          { reversed: true },
        );
        const [selection1] = editor.getSelections();

        editor.selectLeft();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 8],
            [1, 20],
          ]),
        );
        assert.ok(selection1.isReversed());
      });

      it("merges selections when they intersect when moving right", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 14],
          ],
          [
            [0, 14],
            [1, 20],
          ],
        ]);
        const [selection1] = editor.getSelections();

        editor.selectRight();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 9],
            [1, 21],
          ]),
        );
        assert.ok(!selection1.isReversed());
      });

      it("selects right without indexing the rest of the buffer", (t) => {
        editor.setCursorScreenPosition([0, 1]);
        const screenLineCount = t.mock.method(editor, "getScreenLineCount");

        editor.selectRight();

        assert.ok(
          isEqual(editor.getSelectedScreenRange(), [
            [0, 1],
            [0, 2],
          ]),
        );
        assert.equal(screenLineCount.mock.callCount(), 0);
      });

      it("emits one marker-layer update when every selection moves", (t) => {
        editor.setSelectedBufferRanges([
          [
            [0, 1],
            [0, 1],
          ],
          [
            [1, 1],
            [1, 1],
          ],
          [
            [2, 1],
            [2, 1],
          ],
        ]);
        const didUpdate = t.mock.fn();
        editor.selectionsMarkerLayer.onDidUpdate(didUpdate);

        editor.selectRight();

        assert.equal(didUpdate.mock.callCount(), 1);
      });

      describe("when counts are passed into the selection functions", () => {
        it("expands each selection to its cursor's new location", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 9],
              [0, 13],
            ],
            [
              [3, 16],
              [3, 21],
            ],
          ]);
          const [selection1, selection2] = editor.getSelections();

          editor.selectRight(2);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [0, 15],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [3, 23],
            ]),
          );

          editor.selectLeft(3);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [0, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [3, 20],
            ]),
          );

          editor.selectDown(3);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [3, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [6, 20],
            ]),
          );

          editor.selectUp(2);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [1, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [4, 20],
            ]),
          );
        });
      });
    });

    describe(".selectToBufferPosition(bufferPosition)", () => {
      it("expands the last selection to the given position", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtBufferPosition([5, 6]);
        editor.selectToBufferPosition([6, 2]);

        const selections = editor.getSelections();
        assert.equal(selections.length, 2);
        const [selection1, selection2] = selections;
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [5, 6],
            [6, 2],
          ]),
        );
      });
    });

    describe(".selectToScreenPosition(screenPosition)", () => {
      it("expands the last selection to the given position", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        const selections = editor.getSelections();
        assert.equal(selections.length, 2);
        const [selection1, selection2] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(selection2.getScreenRange(), [
            [5, 6],
            [6, 2],
          ]),
        );
      });

      describe("when selecting with an initial screen range", () => {
        it("switches the direction of the selection when selecting to positions before/after the start of the initial range", () => {
          editor.setCursorScreenPosition([5, 10]);
          editor.selectWordsContainingCursors();
          editor.selectToScreenPosition([3, 0]);
          assert.equal(editor.getLastSelection().isReversed(), true);
          editor.selectToScreenPosition([9, 0]);
          assert.equal(editor.getLastSelection().isReversed(), false);
        });
      });
    });

    describe(".selectToBeginningOfNextParagraph()", () => {
      it("selects from the cursor to first line of the next paragraph", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        editor.selectToBeginningOfNextParagraph();

        const selections = editor.getSelections();
        assert.equal(selections.length, 1);
        assert.ok(
          isEqual(selections[0].getScreenRange(), [
            [3, 0],
            [10, 0],
          ]),
        );
      });
    });

    describe(".selectToBeginningOfPreviousParagraph()", () => {
      it("selects from the cursor to the first line of the previous paragraph", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        editor.selectToBeginningOfPreviousParagraph();

        const selections = editor.getSelections();
        assert.equal(selections.length, 1);
        assert.ok(
          isEqual(selections[0].getScreenRange(), [
            [0, 0],
            [5, 6],
          ]),
        );
      });

      it("merges selections if they intersect, maintaining the directionality of the last selection", () => {
        editor.setCursorScreenPosition([4, 10]);
        editor.selectToScreenPosition([5, 27]);
        editor.addCursorAtScreenPosition([3, 10]);
        editor.selectToScreenPosition([6, 27]);

        let selections = editor.getSelections();
        assert.equal(selections.length, 1);
        let [selection1] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 10],
            [6, 27],
          ]),
        );
        assert.ok(!selection1.isReversed());

        editor.addCursorAtScreenPosition([7, 4]);
        editor.selectToScreenPosition([4, 11]);

        selections = editor.getSelections();
        assert.equal(selections.length, 1);
        [selection1] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 10],
            [7, 4],
          ]),
        );
        assert.ok(selection1.isReversed());
      });
    });

    describe(".selectToTop()", () => {
      it("selects text from cursor position to the top of the buffer", () => {
        editor.setCursorScreenPosition([11, 2]);
        editor.addCursorAtScreenPosition([10, 0]);
        editor.selectToTop();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [11, 2],
          ]),
        );
        assert.ok(editor.getLastSelection().isReversed());
      });
    });

    describe(".selectToBottom()", () => {
      it("selects text from cursor position to the bottom of the buffer", () => {
        editor.setCursorScreenPosition([10, 0]);
        editor.addCursorAtScreenPosition([9, 3]);
        editor.selectToBottom();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [12, 2]));
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [9, 3],
            [12, 2],
          ]),
        );
        assert.ok(!editor.getLastSelection().isReversed());
      });
    });

    describe(".selectAll()", () => {
      it("selects the entire buffer", () => {
        editor.selectAll();
        assert.ok(isEqual(editor.getLastSelection().getBufferRange(), buffer.getRange()));
      });
    });

    describe(".selectToBeginningOfLine()", () => {
      it("selects text from cursor position to beginning of line", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([11, 3]);

        editor.selectToBeginningOfLine();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [11, 0]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [11, 0],
            [11, 3],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });

    describe(".selectToEndOfLine()", () => {
      it("selects text from cursor position to end of line", () => {
        editor.setCursorScreenPosition([12, 0]);
        editor.addCursorAtScreenPosition([11, 3]);

        editor.selectToEndOfLine();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 2]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [11, 44]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [11, 3],
            [11, 44],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectLinesContainingCursors()", () => {
      it("selects to the entire line (including newlines) at given row", () => {
        editor.setCursorScreenPosition([1, 2]);
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [1, 0],
            [2, 0],
          ]),
        );
        assert.equal(editor.getSelectedText(), "  var sort = function(items) {\n");

        editor.setCursorScreenPosition([12, 2]);
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );

        editor.setCursorBufferPosition([0, 2]);
        editor.selectLinesContainingCursors();
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [2, 0],
          ]),
        );
      });

      describe("when the selection spans multiple row", () => {
        it("selects from the beginning of the first line to the last line", () => {
          selection = editor.getLastSelection();
          selection.setBufferRange([
            [1, 10],
            [3, 20],
          ]);
          editor.selectLinesContainingCursors();
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 0],
              [4, 0],
            ]),
          );
        });
      });
    });
  });
});
