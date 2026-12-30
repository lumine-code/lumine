const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const Point = require("../../../src/text/point");
const Range = require("../../../src/text/range");
const DisplayLayer = require("../../../src/buffer/display/display-layer");
const NullLanguageMode = require("../../../src/syntax/null-language-mode");
const { createBuffer, assertChangesEqual } = require("../../helpers/text-buffer");

describe("TextBuffer", () => {
  let buffer;
  describe("construction", function () {
    for (const [name, text, rows] of [
      ["can be constructed empty", undefined, [["", ""]]],
      [
        "can be constructed with initial text containing no trailing newline",
        "hello\nworld\r\nhow are you doing?\r\nlast",
        [
          ["hello", "\n"],
          ["world", "\r\n"],
          ["how are you doing?", "\r\n"],
          ["last", ""],
        ],
      ],
      [
        "can be constructed with initial text containing a trailing newline",
        "first\n",
        [
          ["first", "\n"],
          ["", ""],
        ],
      ],
    ]) {
      it(name, (t) => {
        const model = createBuffer(t, text);
        assert.equal(model.getLineCount(), rows.length);
        assert.equal(model.getText(), text ?? "");
        for (const [row, [line, ending]] of rows.entries()) {
          assert.equal(model.lineForRow(row), line);
          assert.equal(model.lineEndingForRow(row), ending);
        }
      });
    }
    it("automatically assigns a unique identifier to new buffers", function (t) {
      const bufferIds = Array.from({ length: 17 }, () => createBuffer(t).getId());
      const uniqueBufferIds = new Set(bufferIds);

      assert.equal(uniqueBufferIds.size, bufferIds.length);
    });
  });

  describe("::setTextInRange(range, text)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, "hello\nworld\r\nhow are you doing?");
    });

    it("does not look up surrounding line endings for ordinary input", (t) => {
      const ending = t.mock.method(buffer, "lineEndingForRow");
      buffer.insert([1, 2], "ł");
      buffer.setTextInIndependentRanges(
        [
          {
            range: [
              [2, 0],
              [2, 3],
            ],
            text: "Why",
          },
        ],
        { normalizeLineEndings: true },
      );
      assert.equal(ending.mock.callCount(), 0);
      assert.equal(buffer.getText(), "hello\nwołrld\r\nWhy are you doing?");
      buffer.insert([2, 3], "\r");
      assert.equal(buffer.getText(), "hello\nwołrld\r\nWhy\r\n are you doing?");
      buffer.undo();
      buffer.undo();
      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
    });

    for (const [name, start, end, replacement, expected, options] of [
      [
        "can replace text on a single line with a standard newline",
        [0, 2],
        [0, 4],
        "y y",
        "hey yo\nworld\r\nhow are you doing?",
      ],
      [
        "can replace text on a single line with a carriage-return/newline",
        [1, 3],
        [1, 5],
        "ms",
        "hello\nworms\r\nhow are you doing?",
      ],
      [
        "can replace text in a region spanning multiple lines, ending on the last line",
        [0, 2],
        [2, 3],
        "y there\r\ncat\nwhat",
        "hey there\r\ncat\nwhat are you doing?",
        { normalizeLineEndings: false },
      ],
      [
        "can replace text in a region spanning multiple lines, ending with a carriage-return/newline",
        [0, 2],
        [1, 3],
        "y\nyou're o",
        "hey\nyou're old\r\nhow are you doing?",
        { normalizeLineEndings: false },
      ],
    ]) {
      it(name, () => {
        buffer.setTextInRange([start, end], replacement, options);
        assert.equal(buffer.getText(), expected);
      });
    }

    describe("after a change", () => {
      it("notifies, in order: the language mode, display layers, and display layer ::onDidChange observers with the relevant details", function (t) {
        const events = [];
        const languageMode = {
          bufferDidChange(e) {
            events.push({ source: "language-mode", event: e });
          },
          bufferDidFinishTransaction() {},
          onDidChangeHighlighting() {
            return { dispose() {} };
          },
        };
        const displayLayer1 = buffer.addDisplayLayer();
        const displayLayer2 = buffer.addDisplayLayer();
        t.mock.method(displayLayer1, "bufferDidChange", function (e) {
          events.push({ source: "display-layer-1", event: e });
          return DisplayLayer.prototype.bufferDidChange.call(displayLayer1, e);
        });
        t.mock.method(displayLayer2, "bufferDidChange", function (e) {
          events.push({ source: "display-layer-2", event: e });
          return DisplayLayer.prototype.bufferDidChange.call(displayLayer2, e);
        });
        buffer.setLanguageMode(languageMode);
        buffer.onDidChange((e) =>
          events.push({ source: "buffer", event: JSON.parse(JSON.stringify(e)) }),
        );
        displayLayer1.onDidChange((e) => events.push({ source: "display-layer-event", event: e }));

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [2, 3],
            ],
            "y there\r\ncat\nwhat",
            { normalizeLineEndings: false },
          );
          buffer.setTextInRange(
            [
              [1, 1],
              [1, 2],
            ],
            "abc",
            { normalizeLineEndings: false },
          );
        });

        const changeEvent1 = {
          origin: "edit",
          startIndex: 2,
          oldEndIndex: 16,
          newEndIndex: 19,
          oldRange: Range(Point(0, 2), Point(2, 3)),
          newRange: Range(Point(0, 2), Point(2, 4)),
          oldText: "llo\nworld\r\nhow",
          newText: "y there\r\ncat\nwhat",
        };
        const changeEvent2 = {
          origin: "edit",
          startIndex: 12,
          oldEndIndex: 13,
          newEndIndex: 15,
          oldRange: Range(Point(1, 1), Point(1, 2)),
          newRange: Range(Point(1, 1), Point(1, 4)),
          oldText: "a",
          newText: "abc",
        };
        assert.deepEqual(events, [
          { source: "language-mode", event: changeEvent1 },
          { source: "display-layer-1", event: changeEvent1 },
          { source: "display-layer-2", event: changeEvent1 },

          { source: "language-mode", event: changeEvent2 },
          { source: "display-layer-1", event: changeEvent2 },
          { source: "display-layer-2", event: changeEvent2 },

          {
            source: "buffer",
            event: {
              origin: "edit",
              oldRange: { start: { row: 0, column: 2 }, end: { row: 2, column: 3 } },
              newRange: { start: { row: 0, column: 2 }, end: { row: 2, column: 4 } },
              changes: [
                {
                  oldRange: { start: { row: 0, column: 2 }, end: { row: 2, column: 3 } },
                  newRange: { start: { row: 0, column: 2 }, end: { row: 2, column: 4 } },
                  oldText: "llo\nworld\r\nhow",
                  newText: "y there\r\ncabct\nwhat",
                },
              ],
            },
          },
          {
            source: "display-layer-event",
            event: [
              {
                oldRange: Range(Point(0, 0), Point(3, 0)),
                newRange: Range(Point(0, 0), Point(3, 0)),
                origin: "edit",
              },
            ],
          },
        ]);
      });
    });

    it("returns the newRange of the change", () => {
      return assert.deepEqual(
        buffer
          .setTextInRange(
            [
              [0, 2],
              [2, 3],
            ],
            "y there\r\ncat\nwhat",
          )
          .serialize(),
        [
          [0, 2],
          [2, 4],
        ],
      );
    });

    it("clips the given range", function () {
      buffer.setTextInRange(
        [
          [-1, -1],
          [0, 1],
        ],
        "y",
      );
      buffer.setTextInRange(
        [
          [0, 10],
          [0, 100],
        ],
        "w",
      );
      assert.equal(buffer.lineForRow(0), "yellow");
    });

    it("preserves the line endings of existing lines", function () {
      buffer.setTextInRange(
        [
          [0, 1],
          [0, 2],
        ],
        "o",
      );
      assert.equal(buffer.lineEndingForRow(0), "\n");
      buffer.setTextInRange(
        [
          [1, 1],
          [1, 3],
        ],
        "i",
      );
      assert.equal(buffer.lineEndingForRow(1), "\r\n");
    });

    it("freezes change event ranges", function () {
      let changedOldRange = null;
      let changedNewRange = null;
      buffer.onDidChange(function ({ oldRange, newRange }) {
        oldRange.start = Point(0, 3);
        oldRange.start.row = 1;
        newRange.start = Point(4, 4);
        newRange.end.row = 2;
        changedOldRange = oldRange;
        changedNewRange = newRange;
      });

      buffer.setTextInRange(Range(Point(0, 2), Point(0, 4)), "y y");

      assert.deepEqual(changedOldRange.serialize(), [
        [0, 2],
        [0, 4],
      ]);
      assert.deepEqual(changedNewRange.serialize(), [
        [0, 2],
        [0, 5],
      ]);
    });

    describe("when the undo option is 'skip'", function () {
      // The `undo` option is deprecated; suppress the deprecation so lumine's
      // no-deprecated-calls spec guard doesn't fail these regression tests.
      beforeEach((t) => {
        return t.mock.method(require("@lumine-code/grim"), "deprecate", () => {});
      });

      it("replaces the contents of the buffer with the given text", function () {
        buffer.setTextInRange(
          [
            [0, 0],
            [0, 1],
          ],
          "y",
        );
        buffer.setTextInRange(
          [
            [0, 10],
            [0, 100],
          ],
          "w",
          { undo: "skip" },
        );
        assert.equal(buffer.lineForRow(0), "yellow");

        assert.equal(buffer.undo(), true);
        assert.equal(buffer.lineForRow(0), "hello");
      });

      it("still emits marker change events (regression)", function () {
        const markerLayer = buffer.addMarkerLayer();
        const marker = markerLayer.markRange([
          [0, 0],
          [0, 3],
        ]);

        let markerLayerUpdateEventsCount = 0;
        const markerChangeEvents = [];
        markerLayer.onDidUpdate(() => markerLayerUpdateEventsCount++);
        marker.onDidChange((event) => markerChangeEvents.push(event));

        buffer.setTextInRange(
          [
            [0, 0],
            [0, 1],
          ],
          "",
          { undo: "skip" },
        );
        assert.equal(markerLayerUpdateEventsCount, 1);
        assert.deepEqual(markerChangeEvents, [
          {
            wasValid: true,
            isValid: true,
            hadTail: true,
            hasTail: true,
            oldProperties: {},
            newProperties: {},
            oldHeadPosition: Point(0, 3),
            newHeadPosition: Point(0, 2),
            oldTailPosition: Point(0, 0),
            newTailPosition: Point(0, 0),
            textChanged: true,
            origin: "edit",
          },
        ]);
        markerChangeEvents.length = 0;

        buffer.transact(() =>
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 1],
            ],
            "",
            { undo: "skip" },
          ),
        );
        assert.equal(markerLayerUpdateEventsCount, 2);
        assert.deepEqual(markerChangeEvents, [
          {
            wasValid: true,
            isValid: true,
            hadTail: true,
            hasTail: true,
            oldProperties: {},
            newProperties: {},
            oldHeadPosition: Point(0, 2),
            newHeadPosition: Point(0, 1),
            oldTailPosition: Point(0, 0),
            newTailPosition: Point(0, 0),
            textChanged: true,
            origin: "edit",
          },
        ]);
      });

      it("still emits text change events (regression)", async () => {
        const finished = Promise.withResolvers();

        const didChangeEvents = [];
        buffer.onDidChange((event) => didChangeEvents.push(event));

        buffer.onDidStopChanging(function ({ changes }) {
          assertChangesEqual(changes, [
            {
              oldRange: [
                [0, 0],
                [0, 1],
              ],
              newRange: [
                [0, 0],
                [0, 1],
              ],
              oldText: "h",
              newText: "z",
            },
          ]);
          finished.resolve();
        });

        buffer.setTextInRange(
          [
            [0, 0],
            [0, 1],
          ],
          "y",
          { undo: "skip" },
        );
        assert.equal(didChangeEvents.length, 1);
        assertChangesEqual(didChangeEvents[0].changes, [
          {
            oldRange: [
              [0, 0],
              [0, 1],
            ],
            newRange: [
              [0, 0],
              [0, 1],
            ],
            oldText: "h",
            newText: "y",
          },
        ]);

        buffer.transact(() =>
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 1],
            ],
            "z",
            { undo: "skip" },
          ),
        );
        assert.equal(didChangeEvents.length, 2);
        assertChangesEqual(didChangeEvents[1].changes, [
          {
            oldRange: [
              [0, 0],
              [0, 1],
            ],
            newRange: [
              [0, 0],
              [0, 1],
            ],
            oldText: "y",
            newText: "z",
          },
        ]);

        await finished.promise;
      });
    });

    describe("when the normalizeLineEndings argument is true (the default)", function () {
      describe("when the range's start row has a line ending", () => {
        it("normalizes inserted line endings to match the line ending of the range's start row", function () {
          const changeEvents = [];
          buffer.onDidChange((e) => changeEvents.push(e));

          assert.equal(buffer.lineEndingForRow(0), "\n");
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y\r\nthere\r\ncrazy",
          );
          assert.equal(buffer.lineEndingForRow(0), "\n");
          assert.equal(buffer.lineEndingForRow(1), "\n");
          assert.equal(buffer.lineEndingForRow(2), "\n");
          assert.equal(changeEvents[0].newText, "y\nthere\ncrazy");

          assert.equal(buffer.lineEndingForRow(3), "\r\n");
          buffer.setTextInRange(
            [
              [3, 3],
              [4, Infinity],
            ],
            "ms\ndo you\r\nlike\ndirt",
          );
          assert.equal(buffer.lineEndingForRow(3), "\r\n");
          assert.equal(buffer.lineEndingForRow(4), "\r\n");
          assert.equal(buffer.lineEndingForRow(5), "\r\n");
          assert.equal(buffer.lineEndingForRow(6), "");
          assert.equal(changeEvents[1].newText, "ms\r\ndo you\r\nlike\r\ndirt");

          buffer.setTextInRange(
            [
              [5, 1],
              [5, 3],
            ],
            "\r",
          );
          assertChangesEqual(changeEvents[2].changes, [
            {
              oldRange: [
                [5, 1],
                [5, 3],
              ],
              newRange: [
                [5, 1],
                [6, 0],
              ],
              oldText: "ik",
              newText: "\r\n",
            },
          ]);

          buffer.undo();
          assertChangesEqual(changeEvents[3].changes, [
            {
              oldRange: [
                [5, 1],
                [6, 0],
              ],
              newRange: [
                [5, 1],
                [5, 3],
              ],
              oldText: "\r\n",
              newText: "ik",
            },
          ]);

          buffer.redo();
          assertChangesEqual(changeEvents[4].changes, [
            {
              oldRange: [
                [5, 1],
                [5, 3],
              ],
              newRange: [
                [5, 1],
                [6, 0],
              ],
              oldText: "ik",
              newText: "\r\n",
            },
          ]);
        });
      });

      describe("when the range's start row has no line ending (because it's the last line of the buffer)", function () {
        describe("when the buffer contains no newlines", () => {
          it("honors the newlines in the inserted text", function (t) {
            buffer = createBuffer(t, "hello");
            buffer.setTextInRange(
              [
                [0, 2],
                [0, Infinity],
              ],
              "hey\r\nthere\nworld",
            );
            assert.equal(buffer.lineEndingForRow(0), "\r\n");
            assert.equal(buffer.lineEndingForRow(1), "\n");
            assert.equal(buffer.lineEndingForRow(2), "");
          });
        });

        describe("when the buffer contains newlines", () => {
          it("normalizes inserted line endings to match the line ending of the penultimate row", function () {
            assert.equal(buffer.lineEndingForRow(1), "\r\n");
            buffer.setTextInRange(
              [
                [2, 0],
                [2, Infinity],
              ],
              "what\ndo\r\nyou\nwant?",
            );
            assert.equal(buffer.lineEndingForRow(2), "\r\n");
            assert.equal(buffer.lineEndingForRow(3), "\r\n");
            assert.equal(buffer.lineEndingForRow(4), "\r\n");
            assert.equal(buffer.lineEndingForRow(5), "");
          });
        });
      });
    });

    describe("when the normalizeLineEndings argument is false", () => {
      it("honors the newlines in the inserted text", function () {
        buffer.setTextInRange(
          [
            [1, 0],
            [1, 5],
          ],
          "moon\norbiting\r\nhappily\nthere",
          { normalizeLineEndings: false },
        );
        assert.equal(buffer.lineEndingForRow(1), "\n");
        assert.equal(buffer.lineEndingForRow(2), "\r\n");
        assert.equal(buffer.lineEndingForRow(3), "\n");
        assert.equal(buffer.lineEndingForRow(4), "\r\n");
        assert.equal(buffer.lineEndingForRow(5), "");
      });
    });
  });

  describe("::setText(text)", () => {
    it("replaces the contents of the buffer with the given text", function (t) {
      buffer = createBuffer(t, "hello\nworld\r\nyou are cool");
      buffer.setText("goodnight\r\nmoon\nit's been good");
      assert.equal(buffer.getText(), "goodnight\r\nmoon\nit's been good");
      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nyou are cool");
    });
  });

  describe("::insert(position, text, normalizeNewlinesn)", function () {
    it("inserts text at the given position", function (t) {
      buffer = createBuffer(t, "hello world");
      buffer.insert([0, 5], " there");
      assert.equal(buffer.getText(), "hello there world");
    });

    it("honors the normalizeNewlines option", function (t) {
      buffer = createBuffer(t, "hello\nworld");
      buffer.insert([0, 5], "\r\nthere\r\nlittle", { normalizeLineEndings: false });
      assert.equal(buffer.getText(), "hello\r\nthere\r\nlittle\nworld");
    });
  });

  describe("::append(text, normalizeNewlines)", function () {
    it("appends text to the end of the buffer", function (t) {
      buffer = createBuffer(t, "hello world");
      buffer.append(", how are you?");
      assert.equal(buffer.getText(), "hello world, how are you?");
    });

    it("honors the normalizeNewlines option", function (t) {
      buffer = createBuffer(t, "hello\nworld");
      buffer.append("\r\nhow\r\nare\nyou?", { normalizeLineEndings: false });
      assert.equal(buffer.getText(), "hello\nworld\r\nhow\r\nare\nyou?");
    });
  });

  describe("::delete(range)", () => {
    it("deletes text in the given range", function (t) {
      buffer = createBuffer(t, "hello world");
      buffer.delete([
        [0, 5],
        [0, 11],
      ]);
      assert.equal(buffer.getText(), "hello");
    });
  });

  describe("::deleteRows(startRow, endRow)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, "first\nsecond\nthird\nlast");
    });

    describe("when the endRow is less than the last row of the buffer", () => {
      it("deletes the specified rows", function () {
        buffer.deleteRows(1, 2);
        assert.equal(buffer.getText(), "first\nlast");
        buffer.deleteRows(0, 0);
        assert.equal(buffer.getText(), "last");
      });
    });

    describe("when the endRow is the last row of the buffer", () => {
      it("deletes the specified rows", function () {
        buffer.deleteRows(2, 3);
        assert.equal(buffer.getText(), "first\nsecond");
        buffer.deleteRows(0, 1);
        assert.equal(buffer.getText(), "");
      });
    });

    it("clips the given row range", function () {
      buffer.deleteRows(-1, 0);
      assert.equal(buffer.getText(), "second\nthird\nlast");
      buffer.deleteRows(1, 5);
      assert.equal(buffer.getText(), "second");

      buffer.deleteRows(-2, -1);
      assert.equal(buffer.getText(), "second");
      buffer.deleteRows(1, 2);
      assert.equal(buffer.getText(), "second");
    });

    it("handles out of order row ranges", function () {
      buffer.deleteRows(2, 1);
      assert.equal(buffer.getText(), "first\nlast");
    });
  });

  describe("::getText()", () => {
    it("returns the contents of the buffer as a single string", function (t) {
      buffer = createBuffer(t, "hello\nworld\r\nhow are you?");
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you?");
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 5],
        ],
        "mom",
      );
      assert.equal(buffer.getText(), "hello\nmom\r\nhow are you?");
    });
  });

  describe("::getTextInRange(range)", function () {
    it("returns the text in a given range", function (t) {
      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
      assert.equal(
        buffer.getTextInRange([
          [1, 1],
          [1, 4],
        ]),
        "orl",
      );
      assert.equal(
        buffer.getTextInRange([
          [0, 3],
          [2, 3],
        ]),
        "lo\nworld\r\nhow",
      );
      assert.equal(
        buffer.getTextInRange([
          [0, 0],
          [2, 18],
        ]),
        buffer.getText(),
      );
    });

    it("clips the given range", function (t) {
      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
      assert.equal(
        buffer.getTextInRange([
          [-100, -100],
          [100, 100],
        ]),
        buffer.getText(),
      );
    });
  });

  describe("::clipPosition(position)", function () {
    it("returns a valid position closest to the given position", function (t) {
      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
      assert.deepEqual(buffer.clipPosition([-1, -1]).serialize(), [0, 0]);
      assert.deepEqual(buffer.clipPosition([-1, 2]).serialize(), [0, 0]);
      assert.deepEqual(buffer.clipPosition([0, -1]).serialize(), [0, 0]);
      assert.deepEqual(buffer.clipPosition([0, 20]).serialize(), [0, 5]);
      assert.deepEqual(buffer.clipPosition([1, -1]).serialize(), [1, 0]);
      assert.deepEqual(buffer.clipPosition([1, 20]).serialize(), [1, 5]);
      assert.deepEqual(buffer.clipPosition([10, 0]).serialize(), [2, 18]);
      assert.deepEqual(buffer.clipPosition([Infinity, 0]).serialize(), [2, 18]);
    });

    it("throws an error when given an invalid point", function (t) {
      buffer = createBuffer(t, { text: "hello\nworld\r\nhow are you doing?" });
      assert.throws(() => buffer.clipPosition([NaN, 1]), { message: "Invalid Point: (NaN, 1)" });
      assert.throws(() => buffer.clipPosition([0, NaN]), { message: "Invalid Point: (0, NaN)" });
      assert.throws(() => buffer.clipPosition([0, {}]), {
        message: "Invalid Point: (0, [object Object])",
      });
    });
  });

  describe("::characterIndexForPosition(position)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, { text: "zero\none\r\ntwo\nthree" });
    });

    it("returns the absolute character offset for the given position", function () {
      assert.equal(buffer.characterIndexForPosition([0, 0]), 0);
      assert.equal(buffer.characterIndexForPosition([0, 1]), 1);
      assert.equal(buffer.characterIndexForPosition([0, 4]), 4);
      assert.equal(buffer.characterIndexForPosition([1, 0]), 5);
      assert.equal(buffer.characterIndexForPosition([1, 1]), 6);
      assert.equal(buffer.characterIndexForPosition([1, 3]), 8);
      assert.equal(buffer.characterIndexForPosition([2, 0]), 10);
      assert.equal(buffer.characterIndexForPosition([2, 1]), 11);
      assert.equal(buffer.characterIndexForPosition([3, 0]), 14);
      assert.equal(buffer.characterIndexForPosition([3, 5]), 19);
    });

    it("clips the given position before translating", function () {
      assert.equal(buffer.characterIndexForPosition([-1, -1]), 0);
      assert.equal(buffer.characterIndexForPosition([1, 100]), 8);
      assert.equal(buffer.characterIndexForPosition([100, 100]), 19);
    });
  });

  describe("::positionForCharacterIndex(offset)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, { text: "zero\none\r\ntwo\nthree" });
    });

    it("returns the position for the given absolute character offset", function () {
      assert.deepEqual(buffer.positionForCharacterIndex(0).serialize(), [0, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(1).serialize(), [0, 1]);
      assert.deepEqual(buffer.positionForCharacterIndex(4).serialize(), [0, 4]);
      assert.deepEqual(buffer.positionForCharacterIndex(5).serialize(), [1, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(6).serialize(), [1, 1]);
      assert.deepEqual(buffer.positionForCharacterIndex(8).serialize(), [1, 3]);
      assert.deepEqual(buffer.positionForCharacterIndex(10).serialize(), [2, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(11).serialize(), [2, 1]);
      assert.deepEqual(buffer.positionForCharacterIndex(14).serialize(), [3, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(19).serialize(), [3, 5]);
    });

    it("clips the given offset before translating", function () {
      assert.deepEqual(buffer.positionForCharacterIndex(-1).serialize(), [0, 0]);
      assert.deepEqual(buffer.positionForCharacterIndex(20).serialize(), [3, 5]);
    });
  });

  describe("::getRange()", () => {
    it("returns the range of the entire buffer text", function (t) {
      buffer = createBuffer(t, "abc\ndef\nghi");
      assert.deepEqual(buffer.getRange().serialize(), [
        [0, 0],
        [2, 3],
      ]);
    });
  });

  describe("::getLength()", () => {
    it("returns the lenght of the entire buffer text", function (t) {
      buffer = createBuffer(t, "abc\ndef\nghi");
      assert.equal(buffer.getLength(), "abc\ndef\nghi".length);
    });
  });

  describe("::rangeForRow(row, includeNewline)", function () {
    beforeEach((t) => {
      buffer = createBuffer(t, "this\nis a test\r\ntesting");
    });

    describe("if includeNewline is false (the default)", () => {
      it("returns a range from the beginning of the line to the end of the line", function () {
        assert.deepEqual(buffer.rangeForRow(0).serialize(), [
          [0, 0],
          [0, 4],
        ]);
        assert.deepEqual(buffer.rangeForRow(1).serialize(), [
          [1, 0],
          [1, 9],
        ]);
        assert.deepEqual(buffer.rangeForRow(2).serialize(), [
          [2, 0],
          [2, 7],
        ]);
      });
    });

    describe("if includeNewline is true", () => {
      it("returns a range from the beginning of the line to the beginning of the next (if it exists)", function () {
        assert.deepEqual(buffer.rangeForRow(0, true).serialize(), [
          [0, 0],
          [1, 0],
        ]);
        assert.deepEqual(buffer.rangeForRow(1, true).serialize(), [
          [1, 0],
          [2, 0],
        ]);
        assert.deepEqual(buffer.rangeForRow(2, true).serialize(), [
          [2, 0],
          [2, 7],
        ]);
      });
    });

    describe("if the given row is out of range", () => {
      it("returns the range of the nearest valid row", function () {
        assert.deepEqual(buffer.rangeForRow(-1).serialize(), [
          [0, 0],
          [0, 4],
        ]);
        assert.deepEqual(buffer.rangeForRow(10).serialize(), [
          [2, 0],
          [2, 7],
        ]);
      });
    });
  });

  describe("::hasAstral()", function () {
    it("returns true for buffers containing surrogate pairs", (t) => {
      return assert.ok(createBuffer(t, "hooray 😄").hasAstral());
    });

    it("returns false for buffers that do not contain surrogate pairs", (t) => {
      return assert.ok(!createBuffer(t, "nope").hasAstral());
    });
  });

  describe("::setLanguageMode", function () {
    it("destroys the previous language mode", function (t) {
      buffer = createBuffer(t);

      const languageMode1 = {
        alive: true,
        destroy() {
          this.alive = false;
        },
        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      };

      const languageMode2 = {
        alive: true,
        destroy() {
          this.alive = false;
        },
        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      };

      buffer.setLanguageMode(languageMode1);
      assert.equal(languageMode1.alive, true);
      assert.equal(languageMode2.alive, true);

      buffer.setLanguageMode(languageMode2);
      assert.equal(languageMode1.alive, false);
      assert.equal(languageMode2.alive, true);

      buffer.destroy();
      assert.equal(languageMode1.alive, false);
      assert.equal(languageMode2.alive, false);
    });

    it("notifies ::onDidChangeLanguageMode observers when the language mode changes", function (t) {
      buffer = createBuffer(t);
      assert.equal(buffer.getLanguageMode() instanceof NullLanguageMode, true);

      const events = [];
      buffer.onDidChangeLanguageMode((newMode, oldMode) => events.push({ newMode, oldMode }));

      const languageMode = {
        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      };

      buffer.setLanguageMode(languageMode);
      assert.equal(buffer.getLanguageMode(), languageMode);
      assert.equal(events.length, 1);
      assert.equal(events[0].newMode, languageMode);
      assert.equal(events[0].oldMode instanceof NullLanguageMode, true);

      buffer.setLanguageMode(null);
      assert.equal(buffer.getLanguageMode() instanceof NullLanguageMode, true);
      assert.equal(events.length, 2);
      assert.equal(events[1].newMode, buffer.getLanguageMode());
      assert.equal(events[1].oldMode, languageMode);
    });
  });
});
