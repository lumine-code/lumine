const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createSampleEditor, recordBulkRemovals } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach((t) => {
    editor = createSampleEditor(t);
  });

  describe("selection", () => {
    let selection;

    beforeEach(() => {
      selection = editor.getLastSelection();
    });
    it("edits a single selection without sorting and rechecks overlaps created by a listener", async (t) => {
      const sorted = t.mock.method(editor, "getSelectionsOrderedByBufferPosition");
      const before = editor.getText();
      await editor.insertText("x");
      assert.equal(sorted.mock.callCount(), 0);
      assert.equal(editor.getText(), "x" + before);
      await editor.undo();
      assert.equal(editor.getText(), before);
      const inserted = t.mock.fn(() => {
        editor.addSelectionForBufferRange([
          [0, 0],
          [0, 2],
        ]);
      });
      const subscription = editor.onDidInsertText(inserted);
      try {
        await editor.insertText("y");
      } finally {
        subscription.dispose();
      }
      assert.equal(inserted.mock.callCount(), 1);
      assert.equal(editor.getText(), "y" + before);
      assert.equal(editor.getCursorCount(), 1);
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [0, 0],
        [0, 2],
      ]);
    });

    describe(".splitSelectionsIntoLines()", () => {
      it("splits all multi-line selections into one selection per line", () => {
        editor.setSelectedBufferRange([
          [0, 3],
          [2, 4],
        ]);
        editor.splitSelectionsIntoLines();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 29],
            ],
            [
              [1, 0],
              [1, 30],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ],
        );

        editor.setSelectedBufferRange([
          [0, 3],
          [1, 10],
        ]);
        editor.splitSelectionsIntoLines();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 3],
              [0, 29],
            ],
            [
              [1, 0],
              [1, 10],
            ],
          ],
        );

        editor.setSelectedBufferRange([
          [0, 0],
          [0, 3],
        ]);
        editor.splitSelectionsIntoLines();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 3],
            ],
          ],
        );
      });
    });

    describe("::getSelectionsOrderedByBufferPosition()", () => {
      beforeEach(() => {
        editor.setText("abc\r\n".repeat(256));
        editor.setSelectedBufferRanges(
          Array.from({ length: 192 }, (_, index) => {
            const point = [192 - index, 1];
            return [point, point];
          }),
        );
      });

      const markerIndex = () => editor.selectionsMarkerLayer.bufferMarkerLayer.index;
      const sorted = () => editor.getSelections().sort((a, b) => a.compare(b));

      it("follows the index order through an edit, undo and redo", (t) => {
        const order = t.mock.method(markerIndex(), "snapshotUniqueStartOrder");
        const creationOrder = editor.getSelections().map(({ marker }) => marker.id);
        for (const edit of [
          () => {},
          () => editor.getBuffer().insert([0, 0], "🦉\r\n"),
          () => editor.undo(),
          () => editor.redo(),
        ]) {
          edit();
          const ordered = editor.getSelectionsOrderedByBufferPosition();
          const expected = sorted();
          assert.equal(ordered.length, expected.length);
          for (let i = 0; i < expected.length; i++) assert.equal(ordered[i], expected[i]);
          assert.deepEqual(
            editor.getSelections().map(({ marker }) => marker.id),
            creationOrder,
          );
        }
        assert.notEqual(order.mock.callCount(), 0);
      });

      it("keeps the original comparison when selections share a start", (t) => {
        const shorter = editor.getSelections()[0];
        const longer = editor.getSelections()[1];
        editor.avoidMergingSelections(() => {
          shorter.setBufferRange([
            [0, 0],
            [0, 1],
          ]);
          longer.setBufferRange([
            [0, 0],
            [0, 2],
          ]);
        });
        const order = t.mock.method(markerIndex(), "snapshotUniqueStartOrder");
        const selections = editor.getSelectionsOrderedByBufferPosition();
        assert.notEqual(order.mock.callCount(), 0);
        const firstTwo = selections.slice(0, 2);
        assert.equal(firstTwo.length, 2);
        assert.equal(firstTwo[0], longer);
        assert.equal(firstTwo[1], shorter);
        assert.deepEqual(selections, sorted());
      });

      it("sorts the current ranges if the index snapshot changes before use", (t) => {
        const index = markerIndex();
        const read = index.snapshotUniqueStartOrder.bind(index);
        const selection = editor.getSelections()[0];
        t.mock.method(index, "snapshotUniqueStartOrder", () => {
          const snapshot = read();
          editor.avoidMergingSelections(() =>
            selection.setBufferRange([
              [0, 0],
              [0, 0],
            ]),
          );
          assert.equal(snapshot.isCurrent(), false);
          return snapshot;
        });
        const selections = editor.getSelectionsOrderedByBufferPosition();
        assert.equal(selections[0], selection);
        assert.deepEqual(selections, sorted());
      });
    });

    describe("::avoidMergingSelections(fn)", () => {
      it("suppresses merging for the callback and never sorts the selections", (t) => {
        const sorts = t.mock.method(editor, "getSelectionsOrderedByBufferPosition");
        let suppressedInside = null;

        editor.avoidMergingSelections(() => {
          suppressedInside = editor.suppressSelectionMerging;
          editor.setSelectedBufferRanges([
            [
              [1, 2],
              [1, 6],
            ],
            [
              [1, 4],
              [1, 8],
            ],
          ]);
        });

        assert.equal(suppressedInside, true);
        assert.equal(editor.suppressSelectionMerging, false);
        assert.equal(sorts.mock.callCount(), 0);
        // The overlap survives: nothing merged during, nothing merged after.
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 2],
              [1, 6],
            ],
            [
              [1, 4],
              [1, 8],
            ],
          ],
        );
      });

      it("still leaves one selection when the callback destroys them all", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [2, 2],
            [2, 6],
          ],
        ]);

        editor.avoidMergingSelections(() => {
          for (const selection of editor.getSelections()) selection.destroy();
        });

        // The raw list, not getSelections(): the getter resurrects on read,
        // which is exactly what this spec must not lean on.
        assert.equal(editor.selections.length, 1);
      });

      it("short-circuits when merging is already suppressed", () => {
        let innerRan = false;
        editor.avoidMergingSelections(() => {
          editor.avoidMergingSelections(() => {
            innerRan = true;
          });
          // The inner call must not have cleared the outer suppression.
          assert.equal(editor.suppressSelectionMerging, true);
        });
        assert.equal(innerRan, true);
        assert.equal(editor.suppressSelectionMerging, false);
      });

      it("restores merging when the callback throws, without resurrecting", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [2, 2],
            [2, 6],
          ],
        ]);

        assert.throws(() => {
          editor.avoidMergingSelections(() => {
            for (const selection of editor.getSelections()) selection.destroy();
            throw new Error("from the callback");
          });
        });

        assert.equal(editor.suppressSelectionMerging, false);
        assert.equal(editor.selections.length, 0);
      });
    });

    describe("::mergeIntersectingSelections(fn)", () => {
      it("restores merging when the suppressed callback throws", () => {
        assert.throws(() => {
          editor.mergeIntersectingSelections(() => {
            throw new Error("from the callback");
          });
        });

        assert.equal(editor.suppressSelectionMerging, false);

        // And merging still works afterwards rather than being dead for the
        // rest of this editor's life.
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [1, 4],
            [1, 8],
          ],
        ]);
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 2],
              [1, 8],
            ],
          ],
        );
      });
    });

    describe(".bufferRangesForScreenColumnBlock(startRow, endRow, startColumn, endColumn)", () => {
      it("matches per-row bufferRangeForScreenRange with the empty rows' round trip", () => {
        editor.setSoftWrapped(true);
        editor.setEditorWidthInChars(20);
        editor.foldBufferRowRange(4, 6);

        const startRow = 0;
        const endRow = editor.getScreenLineCount() - 1;
        const entries = editor.bufferRangesForScreenColumnBlock(startRow, endRow, 2, 9);

        assert.equal(entries.length, endRow - startRow + 1);
        for (let row = startRow; row <= endRow; row++) {
          const bufferRange = editor.bufferRangeForScreenRange([
            [row, 2],
            [row, 9],
          ]);
          assert.deepEqual(entries[row - startRow].bufferRange, bufferRange, `row ${row}`);
          assert.equal(
            entries[row - startRow].screenColumn,
            bufferRange.isEmpty()
              ? editor.screenPositionForBufferPosition(bufferRange.start).column
              : null,
            `row ${row}`,
          );
        }
      });
    });

    describe(".destroySelections(selections)", () => {
      // None of these attaches a component, so the harness's synchronous-update
      // setting does not reach them. Anything added here that counts renders
      // would be measuring the harness rather than the editor.
      const addSelections = (count) => {
        const selections = [editor.getLastSelection()];
        selections[0].setBufferRange([
          [0, 0],
          [0, 1],
        ]);
        for (let row = 1; row < count; row++) {
          selections.push(
            editor.addSelectionForBufferRange([
              [row, 0],
              [row, 1],
            ]),
          );
        }
        assert.deepEqual(editor.getSelections(), selections);
        return selections;
      };

      const recordRemovals = (selections) => {
        const events = [];
        editor.onDidRemoveCursor((cursor) =>
          events.push(["cursor", selections.indexOf(cursor.selection)]),
        );
        editor.onDidRemoveSelection((selection) =>
          events.push(["selection", selections.indexOf(selection)]),
        );
        return events;
      };

      it("emits one cursor and one selection event per removal, in order", () => {
        const selections = addSelections(4);
        const events = recordRemovals(selections);

        editor.destroySelections([selections[1], selections[2]]);

        assert.deepEqual(events, [
          ["cursor", 1],
          ["selection", 1],
          ["cursor", 2],
          ["selection", 2],
        ]);
        const currentSelections = editor.getSelections();
        assert.equal(currentSelections.length, 2);
        assert.equal(currentSelections[0], selections[0]);
        assert.equal(currentSelections[1], selections[3]);
      });

      it("compacts the lists in place rather than replacing them", () => {
        const selections = addSelections(4);
        // Packages cache these arrays and go on indexing them.
        const selectionList = editor.selections;
        const cursorList = editor.cursors;

        editor.destroySelections([selections[1], selections[2]]);

        assert.equal(editor.selections, selectionList);
        assert.equal(editor.cursors, cursorList);
        assert.equal(selectionList.length, 2);
        assert.equal(selectionList[0], selections[0]);
        assert.equal(selectionList[1], selections[3]);
        assert.equal(cursorList.length, 2);
        assert.equal(cursorList[0], selections[0].cursor);
        assert.equal(cursorList[1], selections[3].cursor);
      });

      it("shows only live survivors to a removal subscriber", () => {
        const selections = addSelections(5);
        const survivors = [selections[0], selections[4]];
        const seen = [];
        const capture = () => {
          seen.push({
            selections: editor.selections.slice(),
            cursors: editor.cursors.slice(),
            fromGetter: editor.getSelections(),
          });
        };
        editor.onDidRemoveCursor(capture);
        editor.onDidRemoveSelection(capture);

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.equal(seen.length, 6);
        for (const snapshot of seen) {
          assert.deepEqual(snapshot.selections, survivors);
          assert.deepEqual(
            snapshot.cursors,
            survivors.map((each) => each.cursor),
          );
          assert.deepEqual(snapshot.fromGetter, survivors);
          for (const selection of snapshot.selections) {
            assert.ok(!selection.destroyed);
            assert.equal(selection.marker.isDestroyed(), false);
          }
        }
      });

      it("leaves a lone removal to the ordinary path", () => {
        const selections = addSelections(3);
        const events = recordRemovals(selections);

        editor.destroySelections([selections[1]]);

        assert.deepEqual(events, [
          ["cursor", 1],
          ["selection", 1],
        ]);
        const currentSelections = editor.getSelections();
        assert.equal(currentSelections.length, 2);
        assert.equal(currentSelections[0], selections[0]);
        assert.equal(currentSelections[1], selections[2]);
      });

      it("still removes a selection destroyed from inside a removal event", () => {
        const selections = addSelections(5);
        let once = false;
        editor.onDidRemoveSelection(() => {
          if (once) return;
          once = true;
          selections[0].destroy();
        });

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.equal(editor.getSelections().length, 1);
        assert.equal(editor.getSelections()[0], selections[4]);
        assert.equal(editor.selections.length, 1);
        assert.equal(editor.selections[0], selections[4]);
      });

      it("ignores selections that are already destroyed", () => {
        const selections = addSelections(4);
        selections[1].destroy();
        const events = recordRemovals(selections);

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.deepEqual(events, [
          ["cursor", 2],
          ["selection", 2],
          ["cursor", 3],
          ["selection", 3],
        ]);
        assert.equal(editor.getSelections().length, 1);
        assert.equal(editor.getSelections()[0], selections[0]);
      });

      it("rescans the lists once for the batch and once per lone removal", (t) => {
        const selections = addSelections(4);
        // MockTracker.method rejects arrays. Observe only these two live lists.
        function trackSearch(list) {
          const search = t.mock.fn(list.indexOf);
          Object.defineProperty(list, "indexOf", { configurable: true, value: search });
          t.after(() => delete list.indexOf);
          return search;
        }
        const searchSelections = trackSearch(editor.selections);
        const searchCursors = trackSearch(editor.cursors);

        editor.destroySelections([selections[1], selections[2]]);
        assert.equal(searchSelections.mock.callCount(), 0);
        assert.equal(searchCursors.mock.callCount(), 0);

        selections[3].destroy();
        assert.equal(searchSelections.mock.callCount(), 1);
        assert.equal(searchCursors.mock.callCount(), 1);
        assert.equal(searchSelections.mock.calls[0].arguments[0], selections[3]);
        assert.equal(searchCursors.mock.calls[0].arguments[0], selections[3].cursor);
      });
    });

    describe("::consolidateSelections()", () => {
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
        ]);
        const discarded = editor.getSelections().slice(0, -1);
        const { removedSelections, removedCursors } = recordBulkRemovals(editor);

        assert.equal(editor.consolidateSelections(), true);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      const makeMultipleSelections = () => {
        selection.setBufferRange([
          [3, 16],
          [3, 21],
        ]);
        const selection2 = editor.addSelectionForBufferRange([
          [3, 25],
          [3, 34],
        ]);
        const selection3 = editor.addSelectionForBufferRange([
          [8, 4],
          [8, 10],
        ]);
        const selection4 = editor.addSelectionForBufferRange([
          [1, 6],
          [1, 10],
        ]);
        const currentSelections = editor.getSelections();
        assert.equal(currentSelections.length, 4);
        assert.equal(currentSelections[0], selection);
        assert.equal(currentSelections[1], selection2);
        assert.equal(currentSelections[2], selection3);
        assert.equal(currentSelections[3], selection4);
        return [selection, selection2, selection3, selection4];
      };

      it("destroys all selections but the most recent selection and autoscrolls to it, returning true if any selections were destroyed", () => {
        const selections = makeMultipleSelections();
        const lastSelection = selections[selections.length - 1];

        const autoscrollEvents = [];
        editor.onDidRequestAutoscroll((event) => autoscrollEvents.push(event));

        assert.ok(editor.consolidateSelections());
        assert.equal(editor.getSelections().length, 1);
        assert.equal(editor.getSelections()[0], lastSelection);
        assert.ok(!lastSelection.isEmpty());
        assert.ok(!editor.consolidateSelections());
        assert.equal(editor.getSelections().length, 1);
        assert.equal(editor.getSelections()[0], lastSelection);

        assert.deepEqual(autoscrollEvents, [
          {
            screenRange: lastSelection.getScreenRange(),
            options: { mode: [0, 100], reversed: false },
          },
        ]);
      });
    });

    describe("when the cursor is moved while there is a selection", () => {
      const makeSelection = () =>
        selection.setBufferRange([
          [1, 2],
          [1, 5],
        ]);

      it("clears the selection", () => {
        makeSelection();
        editor.moveDown();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveUp();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveLeft();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveRight();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.setCursorScreenPosition([3, 3]);
        assert.ok(selection.isEmpty());
      });
    });
  });
});
