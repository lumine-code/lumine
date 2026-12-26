const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createBuffer } = require("../helpers/text-buffer");
const Point = require("../../src/text/point");
const Range = require("../../src/text/range");
const SAMPLE_TEXT = require("../../spec/text-buffer-helpers/sample-text");
const TestLanguageMode = require("../../spec/text-buffer-helpers/test-language-mode");

describe("DisplayLayer", () => {
  describe(".onDidChange", () => {
    it("calls the given callback when the display layer's content changes", (t) => {
      const buffer = createBuffer(t, {
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      const events = [];
      displayLayer.onDidChange((changes) => events.push(...changes));

      displayLayer.foldBufferRange(Range(Point(1, 1), Point(2, 2)));
      assert.ok(
        isEqual(events, [
          {
            oldRange: Range(Point(1, 0), Point(3, 0)),
            newRange: Range(Point(1, 0), Point(2, 0)),
            origin: "edit",
          },
        ]),
      );

      events.length = 0;
      displayLayer.foldBufferRange(Range(Point(3, 1), Point(4, 2)));
      assert.ok(
        isEqual(events, [
          {
            oldRange: Range(Point(2, 0), Point(4, 0)),
            newRange: Range(Point(2, 0), Point(3, 0)),
            origin: "edit",
          },
        ]),
      );

      events.length = 0;
      displayLayer.destroyAllFolds();
      assert.ok(
        isEqual(events, [
          {
            oldRange: Range(Point(1, 0), Point(3, 0)),
            newRange: Range(Point(1, 0), Point(5, 0)),
            origin: "edit",
          },
        ]),
      );

      // When multiple changes occur in a transaction, the changes are combined.
      events.length = 0;
      buffer.transact(() => {
        displayLayer.foldBufferRange(Range(Point(1, 1), Point(2, 2)));
        displayLayer.foldBufferRange(Range(Point(3, 1), Point(4, 2)));
      });
      assert.ok(
        isEqual(events, [
          {
            oldRange: Range(Point(1, 0), Point(5, 0)),
            newRange: Range(Point(1, 0), Point(3, 0)),
            origin: "edit",
          },
        ]),
      );
    });

    it("calls the callback only one time per text buffer transaction", (t) => {
      const buffer = createBuffer(t, {
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      const events = [];
      displayLayer.onDidChange((changes) => events.push(changes));

      const checkpoint = buffer.createCheckpoint();

      buffer.transact(() => {
        buffer.setTextInRange(
          [
            [0, 1],
            [0, 1],
          ],
          "\n",
        );
        buffer.setTextInRange(
          [
            [4, 2],
            [4, 2],
          ],
          "\n",
        );
        buffer.setTextInRange(
          [
            [4, 2],
            [4, 2],
          ],
          ".",
        );
        buffer.setTextInRange(
          [
            [4, 3],
            [4, 3],
          ],
          ".",
        );
        buffer.setTextInRange(
          [
            [4, 4],
            [4, 4],
          ],
          ".",
        );
      });
      assert.ok(
        isEqual(events, [
          [
            {
              oldRange: Range(Point(0, 0), Point(1, 0)),
              newRange: Range(Point(0, 0), Point(2, 0)),
              origin: "edit",
            },
            {
              oldRange: Range(Point(3, 0), Point(4, 0)),
              newRange: Range(Point(4, 0), Point(6, 0)),
              origin: "edit",
            },
          ],
        ]),
      );

      events.length = 0;
      buffer.undo();
      assert.ok(
        isEqual(events, [
          [
            {
              oldRange: Range(Point(0, 0), Point(2, 0)),
              newRange: Range(Point(0, 0), Point(1, 0)),
              origin: "undo",
            },
            {
              oldRange: Range(Point(4, 0), Point(6, 0)),
              newRange: Range(Point(3, 0), Point(4, 0)),
              origin: "undo",
            },
          ],
        ]),
      );

      events.length = 0;
      buffer.redo();
      assert.ok(
        isEqual(events, [
          [
            {
              oldRange: Range(Point(0, 0), Point(1, 0)),
              newRange: Range(Point(0, 0), Point(2, 0)),
              origin: "redo",
            },
            {
              oldRange: Range(Point(3, 0), Point(4, 0)),
              newRange: Range(Point(4, 0), Point(6, 0)),
              origin: "redo",
            },
          ],
        ]),
      );

      events.length = 0;
      buffer.revertToCheckpoint(checkpoint);
      assert.ok(
        isEqual(events, [
          [
            {
              oldRange: Range(Point(0, 0), Point(2, 0)),
              newRange: Range(Point(0, 0), Point(1, 0)),
              origin: "edit",
            },
            {
              oldRange: Range(Point(4, 0), Point(6, 0)),
              newRange: Range(Point(3, 0), Point(4, 0)),
              origin: "edit",
            },
          ],
        ]),
      );
    });
  });

  describe(".getApproximateScreenLineCount()", () => {
    it("estimates the screen line count based on the currently-indexed portion of the buffer", (t) => {
      const buffer = createBuffer(t, {
        text: "111 111\n222 222\n3\n4\n5\n6\n7\n8",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 4,
      });

      assert.ok(isEqual(displayLayer.getApproximateScreenLineCount(), buffer.getLineCount()));
      assert.ok(isEqual(displayLayer.translateBufferPosition(Point(1, Infinity)), Point(3, 3)));
      assert.equal(displayLayer.indexedBufferRowCount, 2);
      assert.ok(isEqual(displayLayer.getApproximateScreenLineCount(), 16));
      assert.ok(isEqual(displayLayer.translateBufferPosition(Point(3, 1)), Point(5, 1)));
      assert.equal(displayLayer.indexedBufferRowCount, 4);
      assert.ok(isEqual(displayLayer.getApproximateScreenLineCount(), 12));

      assert.ok(isEqual(displayLayer.translateBufferPosition(Point(3, 1)), Point(5, 1)));
      assert.equal(displayLayer.indexedBufferRowCount, 4);
      assert.ok(isEqual(displayLayer.getApproximateScreenLineCount(), 12));

      assert.ok(isEqual(displayLayer.translateBufferPosition(Point(4, 1)), Point(6, 1)));
      assert.equal(displayLayer.indexedBufferRowCount, 5);
      assert.ok(isEqual(displayLayer.getApproximateScreenLineCount(), 11));

      assert.equal(displayLayer.getScreenLineCount(), 10);
      assert.equal(displayLayer.getApproximateScreenLineCount(), 10);
    });
  });

  describe(".getApproximateRightmostScreenPosition()", () => {
    it("returns the rightmost screen position that has been indexed so far", (t) => {
      const buffer = createBuffer(t, {
        text: "111\n222 222\n333 333 333\n444 444",
      });

      const displayLayer = buffer.addDisplayLayer({});
      assert.ok(isEqual(displayLayer.getApproximateRightmostScreenPosition(), Point.ZERO));
      displayLayer.translateBufferPosition(Point(1, 0));
      assert.equal(displayLayer.indexedBufferRowCount, 4);
      assert.ok(isEqual(displayLayer.getApproximateRightmostScreenPosition(), Point(1, 7)));
      displayLayer.translateBufferPosition(Point(2, 0));
      assert.equal(displayLayer.indexedBufferRowCount, 4);
      assert.ok(isEqual(displayLayer.getApproximateRightmostScreenPosition(), Point(2, 11)));
      displayLayer.translateBufferPosition(Point(3, 0));
      assert.equal(displayLayer.indexedBufferRowCount, 4);
      assert.ok(isEqual(displayLayer.getApproximateRightmostScreenPosition(), Point(2, 11)));
    });
  });

  describe(".doBackgroundWork(deadline)", () => {
    const fakeDeadline = function (timeRemaining) {
      return {
        timeRemaining: () => {
          return timeRemaining--;
        },
      };
    };

    it("computes additional screen lines, returning true or false", (t) => {
      const buffer = createBuffer(t, {
        text: "yo\n".repeat(100),
      });

      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 80 });
      assert.equal(displayLayer.doBackgroundWork(fakeDeadline(11)), true);
      assert.ok(displayLayer.indexedBufferRowCount > 0);
      assert.ok(displayLayer.indexedBufferRowCount < buffer.getLineCount());
      assert.equal(displayLayer.doBackgroundWork(fakeDeadline(1000)), false);
      assert.equal(displayLayer.indexedBufferRowCount, buffer.getLineCount());
    });
  });

  describe(".populateSpatialIndexIfNeeded(endBufferRow, endScreenRow, deadline)", () => {
    it("updates the spatial index correctly when the endBufferRow exceets the buffer row count", (t) => {
      const buffer = createBuffer(t, {
        text: SAMPLE_TEXT,
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [4, 29],
        [7, 4],
      ]);
      const expectedText = displayLayer.getText();
      displayLayer.clearSpatialIndex();

      displayLayer.populateSpatialIndexIfNeeded(Infinity, Infinity);
      assert.equal(displayLayer.getText(), expectedText);
    });
  });

  describe(".bufferRowsForScreenRows(startRow, endRow)", () => {
    it("returns an array containing the buffer rows for the given screen row range", (t) => {
      const buffer = createBuffer(t, { text: "abcde\nfghij\nklmno\npqrst\nuvwxyz" });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 4 });
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 1],
      ]);
      const fold2 = displayLayer.foldBufferRange([
        [2, 2],
        [3, 2],
      ]);
      displayLayer.foldBufferRange([
        [3, 3],
        [3, 4],
      ]);

      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(2, 5), [2, 3, 4]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(3, 5), [3, 4]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(4, 6), [4, 4]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(0, 7), [0, 1, 2, 3, 4, 4, 5]));

      displayLayer.destroyFold(fold2);
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(2, 5), [2, 2, 3]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(3, 5), [2, 3]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(4, 6), [3, 3]));
      assert.ok(isEqual(displayLayer.bufferRowsForScreenRows(0, 8), [0, 1, 2, 2, 3, 3, 4, 4]));
    });
  });

  describe(".translateScreenColumnBlock(startRow, endRow, startColumn, endColumn)", () => {
    // The contract: per row, exactly what the per-position methods say. Every
    // spec here compares against this reference, so the fast path can never
    // drift from translateScreenPosition and translateBufferPosition.
    function referenceBlock(displayLayer, startRow, endRow, startColumn, endColumn) {
      const entries = [];
      for (let row = startRow; row <= endRow; row++) {
        const bufferRange = Range(
          displayLayer.translateScreenPosition(Point(row, startColumn)),
          displayLayer.translateScreenPosition(Point(row, endColumn)),
        );
        entries.push({
          bufferRange,
          screenColumn: bufferRange.isEmpty()
            ? displayLayer.translateBufferPosition(bufferRange.start).column
            : null,
        });
      }
      return entries;
    }

    function expectBlockMatchesReference(displayLayer, startRow, endRow, startColumn, endColumn) {
      assert.ok(
        isEqual(
          displayLayer.translateScreenColumnBlock(startRow, endRow, startColumn, endColumn),
          referenceBlock(displayLayer, startRow, endRow, startColumn, endColumn),
        ),
        `block [${startRow}..${endRow}] x [${startColumn}, ${endColumn}]`,
      );
    }

    it("reports a range per row, and the clip column for the empty ones", (t) => {
      const buffer = createBuffer(t, { text: "0123456789\n01\n\n0123456789\n" });
      const displayLayer = buffer.addDisplayLayer({});

      assert.ok(
        isEqual(displayLayer.translateScreenColumnBlock(0, 4, 2, 6), [
          { bufferRange: Range(Point(0, 2), Point(0, 6)), screenColumn: null },
          { bufferRange: Range(Point(1, 2), Point(1, 2)), screenColumn: 2 },
          { bufferRange: Range(Point(2, 0), Point(2, 0)), screenColumn: 0 },
          { bufferRange: Range(Point(3, 2), Point(3, 6)), screenColumn: null },
          { bufferRange: Range(Point(4, 0), Point(4, 0)), screenColumn: 0 },
        ]),
      );
    });

    it("translates the columns in the order given", (t) => {
      const buffer = createBuffer(t, { text: "0123456789\n01\n0123456789\n" });
      const displayLayer = buffer.addDisplayLayer({});
      expectBlockMatchesReference(displayLayer, 0, 3, 6, 2);
    });

    it("matches the per-position path on rows with hard tabs", (t) => {
      const buffer = createBuffer(t, { text: "0123456789\n\tab\tcd\n01\n\t\t\n0123456789" });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
      for (const [c1, c2] of [
        [2, 6],
        [0, 9],
        [3, 12],
        [5, 1],
      ]) {
        expectBlockMatchesReference(displayLayer, 0, 4, c1, c2);
      }
    });

    it("matches the per-position path across folds", (t) => {
      const buffer = createBuffer(t, { text: "abcde\nfghij\nklmno\npqrst\nuvwxyz" });
      const displayLayer = buffer.addDisplayLayer({});
      displayLayer.foldBufferRange(Range(Point(0, 1), Point(1, 1)));
      displayLayer.foldBufferRange(Range(Point(2, 2), Point(3, 2)));

      for (const [c1, c2] of [
        [0, 4],
        [2, 8],
        [7, 3],
      ]) {
        expectBlockMatchesReference(displayLayer, 0, displayLayer.getScreenLineCount() - 1, c1, c2);
      }
    });

    it("matches the per-position path across soft wraps", (t) => {
      const buffer = createBuffer(t, {
        text: "abcdefghijklmnop\n  qrstuvwxyzabcdef\nghij\nklmnopqrstuvwxyz",
      });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 8 });

      for (const [c1, c2] of [
        [2, 6],
        [0, 10],
        [7, 1],
      ]) {
        expectBlockMatchesReference(displayLayer, 0, displayLayer.getScreenLineCount() - 1, c1, c2);
      }
    });

    it("stays exact when the block starts on a zero-indent wrap continuation", (t) => {
      // The wrap hunk ends exactly at [1, 0], which the span query excludes:
      // the one row whose columns it still offsets is the block's first, and
      // that row deliberately takes the per-position path.
      const buffer = createBuffer(t, { text: "abcdefghijklmnop\nqrstu" });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 8 });
      assert.ok(displayLayer.getScreenLineCount() > 2);

      expectBlockMatchesReference(displayLayer, 1, 2, 2, 6);
    });

    it("matches the per-position path on paired characters and atomic soft tabs", (t) => {
      const buffer = createBuffer(t, { text: "ab\uD83D\uDE00cd\n        x\n012345" });
      for (const atomicSoftTabs of [true, false]) {
        const displayLayer = buffer.addDisplayLayer({ tabLength: 4, atomicSoftTabs });
        for (const [c1, c2] of [
          [3, 5],
          [1, 3],
          [2, 6],
          [6, 2],
        ]) {
          expectBlockMatchesReference(displayLayer, 0, 2, c1, c2);
        }
      }
    });

    it("clips rows past the end of the buffer", (t) => {
      const buffer = createBuffer(t, { text: "0123456789\n01" });
      const displayLayer = buffer.addDisplayLayer({});
      expectBlockMatchesReference(displayLayer, 0, 5, 2, 6);
    });
  });

  describe(".getScreenLines(startRow, endRow)", () => {
    it("returns an empty array when the given start row is greater than the screen line count", (t) => {
      const buffer = createBuffer(t, {
        text: "hello",
      });

      const displayLayer = buffer.addDisplayLayer({});
      assert.ok(isEqual(displayLayer.getScreenLines(1, 2), []));
    });

    it("queries only the uncached tile when scrolling down or up", (t) => {
      const buffer = createBuffer(t, {
        text: buildNumberedLines(30),
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode();
      buffer.setLanguageMode(languageMode);

      const downwardDisplayLayer = buffer.addDisplayLayer();
      downwardDisplayLayer.getScreenLines(0, 12);
      seekCalls.length = 0;
      downwardDisplayLayer.getScreenLines(6, 18);
      assert.ok(isEqual(seekCalls, [{ start: Point(12, 0), endRow: 17 }]));

      seekCalls.length = 0;
      const upwardDisplayLayer = buffer.addDisplayLayer();
      upwardDisplayLayer.getScreenLines(6, 18);
      seekCalls.length = 0;
      upwardDisplayLayer.getScreenLines(0, 12);
      assert.ok(isEqual(seekCalls, [{ start: Point(0, 0), endRow: 5 }]));
    });

    it("performs one bounded query for each maximal uncached range", (t) => {
      const buffer = createBuffer(t, {
        text: buildNumberedLines(18),
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode();
      buffer.setLanguageMode(languageMode);
      const displayLayer = buffer.addDisplayLayer();
      const initialLines = displayLayer.getScreenLines(0, 15);

      for (const row of [3, 4, 5, 9, 10, 11]) {
        displayLayer.cachedScreenLines.set(row, undefined);
      }
      seekCalls.length = 0;

      const rebuiltLines = displayLayer.getScreenLines(0, 15);
      assert.ok(
        isEqual(seekCalls, [
          { start: Point(3, 0), endRow: 5 },
          { start: Point(9, 0), endRow: 11 },
        ]),
      );
      for (const row of [0, 1, 2, 6, 7, 8, 12, 13, 14]) {
        assert.equal(rebuiltLines[row].id, initialLines[row].id);
      }

      seekCalls.length = 0;
      displayLayer.getScreenLines(0, 15);
      assert.ok(isEqual(seekCalls, []));
    });

    it("bounds a query to uncached soft-wrapped screen lines", (t) => {
      const buffer = createBuffer(t, {
        text: "abcdefghijkl\nmnopqrstuvwx",
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode();
      buffer.setLanguageMode(languageMode);
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 4 });
      const initialText = displayLayer.getText();
      const cachedSuffixId = displayLayer.cachedScreenLines.get(2).id;

      displayLayer.cachedScreenLines.set(1, undefined);
      seekCalls.length = 0;

      assert.equal(displayLayer.getText(), initialText);
      assert.ok(isEqual(seekCalls, [{ start: Point(0, 4), endRow: 0 }]));
      assert.equal(displayLayer.cachedScreenLines.get(2).id, cachedSuffixId);
    });

    it("uses the uncached range's buffer end for queries that cross a fold", (t) => {
      const buffer = createBuffer(t, {
        text: "zero\none two\nthree\nfour five\nsix",
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode([
        [
          "surrounding-fold",
          [
            [1, 0],
            [3, 9],
          ],
        ],
      ]);
      buffer.setLanguageMode(languageMode);
      const displayLayer = buffer.addDisplayLayer({ foldCharacter: "…" });
      displayLayer.foldBufferRange([
        [1, 4],
        [3, 4],
      ]);

      const screenLines = displayLayer.getScreenLines(1, 2);
      assert.ok(
        isEqual(
          screenLines.map((line) => line.lineText),
          ["one … five"],
        ),
      );
      assert.ok(seekCalls.length > 0);
      assert.equal(
        seekCalls.every((call) => call.endRow === 3),
        true,
      );
    });

    it("re-seeks when an external iterator remains behind the rendered position", (t) => {
      const buffer = createBuffer(t, { text: buildNumberedLines(3) });
      const seekCalls = [];
      let position = Point.INFINITY;
      buffer.setLanguageMode({
        buildHighlightIterator() {
          return {
            seek(start, endRow) {
              seekCalls.push({ start: Point(start.row, start.column), endRow });
              position = Point(start.row, buffer.lineLengthForRow(start.row) + 1);
              return [];
            },
            getPosition() {
              return position;
            },
            getOpenScopeIds() {
              return [];
            },
            getCloseScopeIds() {
              return [];
            },
            moveToSuccessor() {
              position = Point.INFINITY;
            },
          };
        },
        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      });

      buffer.addDisplayLayer().getScreenLines(0, 3);
      assert.ok(
        isEqual(seekCalls, [
          { start: Point(0, 0), endRow: 2 },
          { start: Point(1, 0), endRow: 2 },
          { start: Point(2, 0), endRow: 2 },
        ]),
      );
    });
  });
});
function buildNumberedLines(count) {
  return Array.from({ length: count }, (_, row) => `line ${row}`).join("\n");
}

function buildCountingLanguageMode(decorations = []) {
  const languageMode = new TestLanguageMode(decorations);
  const buildHighlightIterator = languageMode.buildHighlightIterator.bind(languageMode);
  const seekCalls = [];

  languageMode.buildHighlightIterator = () => {
    const iterator = buildHighlightIterator();
    const seek = iterator.seek.bind(iterator);
    iterator.seek = (position, endRow) => {
      seekCalls.push({
        start: Point(position.row, position.column),
        endRow,
      });
      return seek(position, endRow);
    };
    return iterator;
  };

  return { languageMode, seekCalls };
}
