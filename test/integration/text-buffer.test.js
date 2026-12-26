const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const { join } = path;
const temp = require("../../spec/text-buffer-helpers/temp");
const createRandom = require("../../spec/helpers/seeded-random");
const Point = require("../../src/point");
const Range = require("../../src/range");
const DisplayLayer = require("../../src/display-layer");
const DefaultHistoryProvider = require("../../src/default-history-provider");
const TextBuffer = require("../../src/text-buffer");
fs.readFileSync(
  join(require("node:path").resolve(__dirname, "../../spec"), "fixtures", "sample.js"),
  "utf8",
);
const { buildRandomLines, getRandomBufferRange } = require("../../spec/text-buffer-helpers/random");
const NullLanguageMode = require("../../src/null-language-mode");

describe("TextBuffer", function () {
  let buffer = null;
  const ownedBuffers = [];
  function ownBuffer(value) {
    if (value) ownedBuffers.push(value);
    return value;
  }
  function loadBufferSync(...args) {
    return ownBuffer(TextBuffer.loadSync(...args));
  }
  function loadBuffer(...args) {
    return TextBuffer.load(...args).then(ownBuffer);
  }
  function deserializeBuffer(...args) {
    return TextBuffer.deserialize(...args).then(ownBuffer);
  }

  beforeEach(function () {
    temp.track();
  });

  afterEach(function () {
    for (const owned of ownedBuffers.splice(0)) owned.destroy();
    buffer?.destroy();
    buffer = null;
  });

  describe("construction", function () {
    it("can be constructed empty", function () {
      buffer = new TextBuffer();
      assert.equal(buffer.getLineCount(), 1);
      assert.equal(buffer.getText(), "");
      assert.equal(buffer.lineForRow(0), "");
      assert.equal(buffer.lineEndingForRow(0), "");
    });

    it("can be constructed with initial text containing no trailing newline", function () {
      const text = "hello\nworld\r\nhow are you doing?\r\nlast";
      buffer = new TextBuffer(text);
      assert.equal(buffer.getLineCount(), 4);
      assert.equal(buffer.getText(), text);
      assert.equal(buffer.lineForRow(0), "hello");
      assert.equal(buffer.lineEndingForRow(0), "\n");
      assert.equal(buffer.lineForRow(1), "world");
      assert.equal(buffer.lineEndingForRow(1), "\r\n");
      assert.equal(buffer.lineForRow(2), "how are you doing?");
      assert.equal(buffer.lineEndingForRow(2), "\r\n");
      assert.equal(buffer.lineForRow(3), "last");
      assert.equal(buffer.lineEndingForRow(3), "");
    });

    it("can be constructed with initial text containing a trailing newline", function () {
      const text = "first\n";
      buffer = new TextBuffer(text);
      assert.equal(buffer.getLineCount(), 2);
      assert.equal(buffer.getText(), text);
      assert.equal(buffer.lineForRow(0), "first");
      assert.equal(buffer.lineEndingForRow(0), "\n");
      assert.equal(buffer.lineForRow(1), "");
      assert.equal(buffer.lineEndingForRow(1), "");
    });

    it("automatically assigns a unique identifier to new buffers", function () {
      const bufferIds = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map(() =>
        new TextBuffer().getId(),
      );
      const uniqueBufferIds = new Set(bufferIds);

      assert.equal(uniqueBufferIds.size, bufferIds.length);
    });
  });

  describe("::destroy()", () => {
    it("clears the buffer's state", async () => {
      const filePath = temp.openSync("lumine").path;
      buffer = new TextBuffer();
      buffer.setPath(filePath);
      buffer.append("a");
      buffer.append("b");
      buffer.destroy();

      assert.equal(buffer.getText(), "");
      buffer.undo();
      assert.equal(buffer.getText(), "");
      await assert.rejects(buffer.save(), /Can't save destroyed buffer/);
    });
  });

  describe("::setTextInRange(range, text)", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer("hello\nworld\r\nhow are you doing?"));
    });

    it("can replace text on a single line with a standard newline", function () {
      buffer.setTextInRange(
        [
          [0, 2],
          [0, 4],
        ],
        "y y",
      );
      assert.deepEqual(buffer.getText(), "hey yo\nworld\r\nhow are you doing?");
    });

    it("can replace text on a single line with a carriage-return/newline", function () {
      buffer.setTextInRange(
        [
          [1, 3],
          [1, 5],
        ],
        "ms",
      );
      assert.deepEqual(buffer.getText(), "hello\nworms\r\nhow are you doing?");
    });

    it("can replace text in a region spanning multiple lines, ending on the last line", function () {
      buffer.setTextInRange(
        [
          [0, 2],
          [2, 3],
        ],
        "y there\r\ncat\nwhat",
        { normalizeLineEndings: false },
      );
      assert.deepEqual(buffer.getText(), "hey there\r\ncat\nwhat are you doing?");
    });

    it("can replace text in a region spanning multiple lines, ending with a carriage-return/newline", function () {
      buffer.setTextInRange(
        [
          [0, 2],
          [1, 3],
        ],
        "y\nyou're o",
        { normalizeLineEndings: false },
      );
      assert.deepEqual(buffer.getText(), "hey\nyou're old\r\nhow are you doing?");
    });

    describe("after a change", () => {
      it("notifies, in order: the language mode, display layers, and display layer ::onDidChange observers with the relevant details", function (t) {
        buffer = new TextBuffer("hello\nworld\r\nhow are you doing?");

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
          oldRange: [
            [0, 2],
            [2, 3],
          ],
          newRange: [
            [0, 2],
            [2, 4],
          ],
          oldText: "llo\nworld\r\nhow",
          newText: "y there\r\ncat\nwhat",
        };
        const changeEvent2 = {
          origin: "edit",
          startIndex: 12,
          oldEndIndex: 13,
          newEndIndex: 15,
          oldRange: [
            [1, 1],
            [1, 2],
          ],
          newRange: [
            [1, 1],
            [1, 4],
          ],
          oldText: "a",
          newText: "abc",
        };
        assert.ok(
          isEqual(events, [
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
                oldRange: Range(Point(0, 2), Point(2, 3)),
                newRange: Range(Point(0, 2), Point(2, 4)),
                changes: [
                  {
                    oldRange: Range(Point(0, 2), Point(2, 3)),
                    newRange: Range(Point(0, 2), Point(2, 4)),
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
          ]),
        );
      });
    });

    it("returns the newRange of the change", () => {
      return assert.ok(
        isEqual(
          buffer.setTextInRange(
            [
              [0, 2],
              [2, 3],
            ],
            "y there\r\ncat\nwhat",
          ),
          [
            [0, 2],
            [2, 4],
          ],
        ),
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

      assert.ok(
        isEqual(changedOldRange, [
          [0, 2],
          [0, 4],
        ]),
      );
      assert.ok(
        isEqual(changedNewRange, [
          [0, 2],
          [0, 5],
        ]),
      );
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
        assert.ok(
          isEqual(markerChangeEvents, [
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
          ]),
        );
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
        assert.ok(
          isEqual(markerChangeEvents, [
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
          ]),
        );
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
          assert.ok(
            isEqual(changeEvents[2].changes, [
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
            ]),
          );

          buffer.undo();
          assert.ok(
            isEqual(changeEvents[3].changes, [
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
            ]),
          );

          buffer.redo();
          assert.ok(
            isEqual(changeEvents[4].changes, [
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
            ]),
          );
        });
      });

      describe("when the range's start row has no line ending (because it's the last line of the buffer)", function () {
        describe("when the buffer contains no newlines", () => {
          it("honors the newlines in the inserted text", function () {
            buffer = new TextBuffer("hello");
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
    it("replaces the contents of the buffer with the given text", function () {
      buffer = new TextBuffer("hello\nworld\r\nyou are cool");
      buffer.setText("goodnight\r\nmoon\nit's been good");
      assert.equal(buffer.getText(), "goodnight\r\nmoon\nit's been good");
      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nyou are cool");
    });
  });

  describe("::insert(position, text, normalizeNewlinesn)", function () {
    it("inserts text at the given position", function () {
      buffer = new TextBuffer("hello world");
      buffer.insert([0, 5], " there");
      assert.equal(buffer.getText(), "hello there world");
    });

    it("honors the normalizeNewlines option", function () {
      buffer = new TextBuffer("hello\nworld");
      buffer.insert([0, 5], "\r\nthere\r\nlittle", { normalizeLineEndings: false });
      assert.equal(buffer.getText(), "hello\r\nthere\r\nlittle\nworld");
    });
  });

  describe("::append(text, normalizeNewlines)", function () {
    it("appends text to the end of the buffer", function () {
      buffer = new TextBuffer("hello world");
      buffer.append(", how are you?");
      assert.equal(buffer.getText(), "hello world, how are you?");
    });

    it("honors the normalizeNewlines option", function () {
      buffer = new TextBuffer("hello\nworld");
      buffer.append("\r\nhow\r\nare\nyou?", { normalizeLineEndings: false });
      assert.equal(buffer.getText(), "hello\nworld\r\nhow\r\nare\nyou?");
    });
  });

  describe("::delete(range)", () => {
    it("deletes text in the given range", function () {
      buffer = new TextBuffer("hello world");
      buffer.delete([
        [0, 5],
        [0, 11],
      ]);
      assert.equal(buffer.getText(), "hello");
    });
  });

  describe("::deleteRows(startRow, endRow)", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer("first\nsecond\nthird\nlast"));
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
    it("returns the contents of the buffer as a single string", function () {
      buffer = new TextBuffer("hello\nworld\r\nhow are you?");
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

  describe("::undo() and ::redo()", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" }));
    });

    it("undoes and redoes multiple changes", function () {
      buffer.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 5],
        ],
        "friend",
      );
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

      buffer.redo();
      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");
    });

    it("clears the redo stack upon a fresh change", function () {
      buffer.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      buffer.setTextInRange(
        [
          [1, 0],
          [1, 5],
        ],
        "friend",
      );
      assert.equal(buffer.getText(), "hello there\nfriend\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.setTextInRange(
        [
          [1, 3],
          [1, 5],
        ],
        "m",
      );
      assert.equal(buffer.getText(), "hello there\nworm\r\nhow are you doing?");

      buffer.redo();
      assert.equal(buffer.getText(), "hello there\nworm\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello there\nworld\r\nhow are you doing?");

      buffer.undo();
      assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
    });

    it("does not allow the undo stack to grow without bound", function () {
      buffer = new TextBuffer({ maxUndoEntries: 12 });

      // Each transaction is treated as a single undo entry. We can undo up
      // to 12 of them.
      buffer.setText("");
      buffer.clearUndoStack();
      for (var i = 0; i < 13; i++) {
        buffer.transact(function () {
          buffer.append(String(i));
          buffer.append("\n");
        });
      }
      assert.equal(buffer.getLineCount(), 14);

      let undoCount = 0;
      while (buffer.undo()) {
        undoCount++;
      }
      assert.equal(undoCount, 12);
      assert.equal(buffer.getText(), "0\n");
    });
  });

  describe("::createMarkerSnapshot", function () {
    let markerLayers = null;

    beforeEach(function () {
      buffer = new TextBuffer();

      markerLayers = [
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true }),
      ];
    });

    describe("when selectionsMarkerLayer is not passed", () => {
      it("takes a snapshot of all markerLayers", function () {
        const snapshot = buffer.createMarkerSnapshot();
        const markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 4);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);
      });
    });

    describe("when selectionsMarkerLayer is passed", () => {
      it("skips snapshotting of other 'selection' role marker layers", function () {
        let snapshot = buffer.createMarkerSnapshot(markerLayers[0]);
        let markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 3);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), false);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);

        snapshot = buffer.createMarkerSnapshot(markerLayers[2]);
        markerLayerIdsInSnapshot = Object.keys(snapshot);
        assert.equal(markerLayerIdsInSnapshot.length, 3);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[0].id), false);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[1].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[2].id), true);
        assert.equal(markerLayerIdsInSnapshot.includes(markerLayers[3].id), true);
      });
    });
  });

  describe("selective snapshotting and restoration on transact/undo/redo for selections marker layer", function () {
    let markerLayers, marker0, marker1, marker2, textUndo, textRedo, rangesBefore, rangesAfter;
    const ensureMarkerLayer = function (markerLayer, range) {
      const markers = markerLayer.findMarkers({});
      assert.equal(markers.length, 1);
      assert.ok(isEqual(markers[0].getRange(), range));
    };

    const getFirstMarker = (markerLayer) => markerLayer.findMarkers({})[0];

    beforeEach(function () {
      buffer = new TextBuffer({ text: "00000000\n11111111\n22222222\n33333333\n" });

      markerLayers = [
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
        buffer.addMarkerLayer({ maintainHistory: true, role: "selections" }),
      ];

      textUndo = "00000000\n11111111\n22222222\n33333333\n";
      textRedo = "00000000\n11111111\n22222222\n33333333\n44444444\n";

      rangesBefore = [
        [
          [0, 1],
          [0, 1],
        ],
        [
          [0, 2],
          [0, 2],
        ],
        [
          [0, 3],
          [0, 3],
        ],
      ];
      rangesAfter = [
        [
          [2, 1],
          [2, 1],
        ],
        [
          [2, 2],
          [2, 2],
        ],
        [
          [2, 3],
          [2, 3],
        ],
      ];

      marker0 = markerLayers[0].markRange(rangesBefore[0]);
      marker1 = markerLayers[1].markRange(rangesBefore[1]);
      marker2 = markerLayers[2].markRange(rangesBefore[2]);
    });

    it("restores a snapshot from other selections marker layers on undo/redo", function () {
      // Snapshot is taken for markerLayers[0] only, markerLayer[1] and markerLayer[2] are skipped
      buffer.transact({ selectionsMarkerLayer: markerLayers[0] }, function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.undo({ selectionsMarkerLayer: markerLayers[1] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);

      buffer.redo({ selectionsMarkerLayer: markerLayers[2] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[0]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.notEqual(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), true);

      buffer.undo({ selectionsMarkerLayer: markerLayers[2] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[2], rangesBefore[0]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.notEqual(getFirstMarker(markerLayers[1]), marker1);
      assert.notEqual(getFirstMarker(markerLayers[2]), marker2);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), true);
    });

    it("can restore a snapshot taken at a destroyed selections marker layer given selectionsMarkerLayer", function () {
      buffer.transact({ selectionsMarkerLayer: markerLayers[1] }, function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      markerLayers[1].destroy();
      assert.ok(buffer.getMarkerLayer(markerLayers[0].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[1].id));
      assert.ok(buffer.getMarkerLayer(markerLayers[2].id));
      assert.equal(marker0.isDestroyed(), false);
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), false);

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(marker0.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), false);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);
      ensureMarkerLayer(markerLayers[0], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);

      markerLayers[3] = markerLayers[2].copy();
      ensureMarkerLayer(markerLayers[3], rangesAfter[2]);
      markerLayers[0].destroy();
      markerLayers[2].destroy();
      assert.ok(!buffer.getMarkerLayer(markerLayers[0].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[1].id));
      assert.ok(!buffer.getMarkerLayer(markerLayers[2].id));
      assert.ok(buffer.getMarkerLayer(markerLayers[3].id));

      buffer.undo({ selectionsMarkerLayer: markerLayers[3] });
      assert.equal(buffer.getText(), textUndo);
      ensureMarkerLayer(markerLayers[3], rangesBefore[1]);
      buffer.redo({ selectionsMarkerLayer: markerLayers[3] });
      assert.equal(buffer.getText(), textRedo);
      ensureMarkerLayer(markerLayers[3], rangesAfter[1]);
    });

    it("falls back to normal behavior when the snaphot includes multiple layerSnapshots of selections marker layers", function () {
      // Transact without selectionsMarkerLayer.
      // Taken snapshot includes layerSnapshot of markerLayer[0], markerLayer[1] and markerLayer[2]
      buffer.transact(function () {
        buffer.append("44444444\n");
        marker0.setRange(rangesAfter[0]);
        marker1.setRange(rangesAfter[1]);
        marker2.setRange(rangesAfter[2]);
      });

      buffer.undo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textUndo);

      ensureMarkerLayer(markerLayers[0], rangesBefore[0]);
      ensureMarkerLayer(markerLayers[1], rangesBefore[1]);
      ensureMarkerLayer(markerLayers[2], rangesBefore[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);

      buffer.redo({ selectionsMarkerLayer: markerLayers[0] });
      assert.equal(buffer.getText(), textRedo);

      ensureMarkerLayer(markerLayers[0], rangesAfter[0]);
      ensureMarkerLayer(markerLayers[1], rangesAfter[1]);
      ensureMarkerLayer(markerLayers[2], rangesAfter[2]);
      assert.equal(getFirstMarker(markerLayers[0]), marker0);
      assert.equal(getFirstMarker(markerLayers[1]), marker1);
      assert.equal(getFirstMarker(markerLayers[2]), marker2);
    });

    describe("selections marker layer's selective snapshotting on createCheckpoint, groupChangesSinceCheckpoint", () => {
      it("skips snapshotting of other marker layers with the same role as the selectionsMarkerLayer", function (t) {
        t.mock.fn();

        const args = [];
        t.mock.method(buffer, "createMarkerSnapshot", (arg) => args.push(arg));

        const checkpoint1 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[0] });
        const checkpoint2 = buffer.createCheckpoint();
        const checkpoint3 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[2] });
        const checkpoint4 = buffer.createCheckpoint({ selectionsMarkerLayer: markerLayers[1] });
        assert.ok(isEqual(args, [markerLayers[0], undefined, markerLayers[2], markerLayers[1]]));

        buffer.groupChangesSinceCheckpoint(checkpoint4, { selectionsMarkerLayer: markerLayers[0] });
        buffer.groupChangesSinceCheckpoint(checkpoint3, { selectionsMarkerLayer: markerLayers[2] });
        buffer.groupChangesSinceCheckpoint(checkpoint2);
        buffer.groupChangesSinceCheckpoint(checkpoint1, { selectionsMarkerLayer: markerLayers[1] });
        assert.ok(
          isEqual(args, [
            markerLayers[0],
            undefined,
            markerLayers[2],
            markerLayers[1],

            markerLayers[0],
            markerLayers[2],
            undefined,
            markerLayers[1],
          ]),
        );
      });
    });
  });

  describe("transactions", function () {
    let now = null;

    beforeEach(function (t) {
      now = 0;
      t.mock.method(Date, "now", () => now);

      buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      buffer.setTextInRange(
        [
          [1, 3],
          [1, 5],
        ],
        "ms",
      );
    });

    describe("::transact(groupingInterval, fn)", function () {
      it("keeps an empty transaction from resetting the preceding undo grouping window", function () {
        buffer = new TextBuffer();
        buffer.transact(100, () => buffer.append("a"));
        now += 10;
        buffer.transact(() => {});
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("retains the triggering edit's grouping window after a follow-up adjustment", function () {
        buffer = new TextBuffer();
        buffer.transact(100, () => buffer.append("a"));
        now += 10;
        buffer.append(" ");
        buffer.groupLastChanges();
        now += 10;
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("does not extend the triggering edit's undo window to a delayed adjustment", function () {
        buffer = new TextBuffer();
        buffer.transact(100, () => buffer.append("a"));
        now += 150;
        buffer.append(" ");
        buffer.groupLastChanges();
        buffer.transact(100, () => buffer.append("b"));
        buffer.undo();
        assert.equal(buffer.getText(), "a ");
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("groups all operations in the given function in a single transaction", function () {
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(() =>
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            ),
          );
        });

        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("halts execution of the function if the transaction is aborted", function () {
        let innerContinued = false;
        let outerContinued = false;

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(function () {
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            );
            buffer.abortTransaction();
            innerContinued = true;
          });
          outerContinued = true;
        });

        assert.equal(innerContinued, false);
        assert.equal(outerContinued, true);
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you doing?");
      });

      it("groups all operations performed within the given function into a single undo/redo operation", function () {
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.setTextInRange(
            [
              [2, 13],
              [2, 14],
            ],
            "igg",
          );
        });

        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // subsequent changes are not included in the transaction
        buffer.setTextInRange(
          [
            [1, 0],
            [1, 0],
          ],
          "little ",
        );
        buffer.undo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // this should undo all changes in the transaction
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        // previous changes are not included in the transaction
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        // this should redo all changes in the transaction
        buffer.redo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you digging?");

        // this should redo the change following the transaction
        buffer.redo();
        assert.equal(buffer.getText(), "hey\nlittle worms\r\nhow are you digging?");
      });

      it("does not push the transaction to the undo stack if it is empty", function () {
        buffer.transact(function () {});
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        buffer.transact(() => buffer.abortTransaction());
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("halts execution undoes all operations since the beginning of the transaction if ::abortTransaction() is called", function () {
        let continuedPastAbort = false;
        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.setTextInRange(
            [
              [2, 13],
              [2, 14],
            ],
            "igg",
          );
          buffer.abortTransaction();
          continuedPastAbort = true;
        });

        assert.equal(continuedPastAbort, false);

        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");
      });

      it("preserves the redo stack until a content change occurs", function () {
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        // no changes occur in this transaction before aborting
        buffer.transact(function () {
          buffer.markRange([
            [0, 0],
            [0, 5],
          ]);
          buffer.abortTransaction();
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 5],
            ],
            "hey",
          );
        });

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 0],
              [0, 5],
            ],
            "hey",
          );
          buffer.abortTransaction();
        });
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("allows nested transactions", function () {
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.transact(function () {
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          );
          buffer.transact(function () {
            buffer.setTextInRange(
              [
                [2, 13],
                [2, 14],
              ],
              "igg",
            );
            buffer.setTextInRange(
              [
                [2, 18],
                [2, 19],
              ],
              "'",
            );
          });
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");
          buffer.undo();
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you doing?");
          buffer.redo();
          assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");
        });

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "hey\nworms\r\nhow are you diggin'?");

        buffer.undo();
        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworld\r\nhow are you doing?");
      });

      it("groups adjacent transactions within each other's grouping intervals", function () {
        now += 1000;
        buffer.transact(101, () =>
          buffer.setTextInRange(
            [
              [0, 2],
              [0, 5],
            ],
            "y",
          ),
        );

        now += 100;
        buffer.transact(201, () =>
          buffer.setTextInRange(
            [
              [0, 3],
              [0, 3],
            ],
            "yy",
          ),
        );

        now += 200;
        buffer.transact(201, () =>
          buffer.setTextInRange(
            [
              [0, 5],
              [0, 5],
            ],
            "yy",
          ),
        );

        // not grouped because the previous transaction's grouping interval
        // is only 200ms and we've advanced 300ms
        now += 300;
        buffer.transact(301, () =>
          buffer.setTextInRange(
            [
              [0, 7],
              [0, 7],
            ],
            "!!",
          ),
        );

        assert.equal(buffer.getText(), "heyyyyy!!\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "heyyyyy\nworms\r\nhow are you doing?");

        buffer.undo();
        assert.equal(buffer.getText(), "hello\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "heyyyyy\nworms\r\nhow are you doing?");

        buffer.redo();
        assert.equal(buffer.getText(), "heyyyyy!!\nworms\r\nhow are you doing?");
      });

      it("allows undo/redo within transactions, but not beyond the start of the containing transaction", function () {
        buffer.setText("");
        buffer.markPosition([0, 0]);

        buffer.append("a");

        buffer.transact(function () {
          buffer.append("b");
          buffer.transact(() => buffer.append("c"));
          buffer.append("d");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "abc");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "ab");

          assert.equal(buffer.undo(), true);
          assert.equal(buffer.getText(), "a");

          assert.equal(buffer.undo(), false);
          assert.equal(buffer.getText(), "a");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "ab");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "abc");

          assert.equal(buffer.redo(), true);
          assert.equal(buffer.getText(), "abcd");

          assert.equal(buffer.redo(), false);
          assert.equal(buffer.getText(), "abcd");
        });

        assert.equal(buffer.undo(), true);
        assert.equal(buffer.getText(), "a");
      });

      it("does not error if the buffer is destroyed in a change callback within the transaction", function () {
        buffer.onDidChange(() => buffer.destroy());
        const result = buffer.transact(function () {
          buffer.append("!");
          return "hi";
        });
        assert.equal(result, "hi");
      });
    });
  });

  describe("checkpoints", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer());
    });

    describe("::getChangesSinceCheckpoint(checkpoint)", function () {
      it("returns a list of changes that have been made since the checkpoint", function () {
        buffer.setText("abc\ndef\nghi\njkl\n");
        buffer.append("mno\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.transact(function () {
          buffer.append("pqr\n");
          buffer.append("stu\n");
        });
        buffer.append("vwx\n");
        buffer.setTextInRange(
          [
            [1, 0],
            [1, 2],
          ],
          "yz",
        );

        assert.equal(buffer.getText(), "abc\nyzf\nghi\njkl\nmno\npqr\nstu\nvwx\n");
        assertChangesEqual(buffer.getChangesSinceCheckpoint(checkpoint), [
          {
            oldRange: [
              [1, 0],
              [1, 2],
            ],
            newRange: [
              [1, 0],
              [1, 2],
            ],
            oldText: "de",
            newText: "yz",
          },
          {
            oldRange: [
              [5, 0],
              [5, 0],
            ],
            newRange: [
              [5, 0],
              [8, 0],
            ],
            oldText: "",
            newText: "pqr\nstu\nvwx\n",
          },
        ]);
      });

      it("returns an empty list of changes when no change has been made since the checkpoint", function () {
        const checkpoint = buffer.createCheckpoint();
        assert.ok(isEqual(buffer.getChangesSinceCheckpoint(checkpoint), []));
      });

      it("returns an empty list of changes when the checkpoint doesn't exist", function () {
        buffer.transact(function () {
          buffer.append("abc\n");
          buffer.append("def\n");
        });
        buffer.append("ghi\n");
        assert.ok(isEqual(buffer.getChangesSinceCheckpoint(-1), []));
      });
    });

    describe("::revertToCheckpoint(checkpoint)", () => {
      it("undoes all changes following the checkpoint", function () {
        buffer.append("hello");
        const checkpoint = buffer.createCheckpoint();

        buffer.transact(function () {
          buffer.append("\n");
          buffer.append("world");
        });

        buffer.append("\n");
        buffer.append("how are you?");

        const result = buffer.revertToCheckpoint(checkpoint);
        assert.equal(result, true);
        assert.equal(buffer.getText(), "hello");

        buffer.redo();
        assert.equal(buffer.getText(), "hello");
      });
    });

    describe("::groupChangesSinceCheckpoint(checkpoint)", function () {
      it("combines all changes since the checkpoint into a single transaction", function () {
        const historyLayer = buffer.addMarkerLayer({ maintainHistory: true });

        buffer.append("one\n");
        const marker = historyLayer.markRange([
          [0, 1],
          [0, 2],
        ]);
        marker.setProperties({ a: "b" });

        const checkpoint = buffer.createCheckpoint();
        buffer.append("two\n");
        buffer.transact(function () {
          buffer.append("three\n");
          buffer.append("four");
        });

        marker.setRange([
          [0, 1],
          [2, 3],
        ]);
        marker.setProperties({ a: "c" });
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);

        assert.ok(result);
        assert.equal(
          buffer.getText(),
          `\
one
two
three
four\
`,
        );
        assert.ok(
          isEqual(marker.getRange(), [
            [0, 1],
            [2, 3],
          ]),
        );
        assert.ok(isEqual(marker.getProperties(), { a: "c" }));

        buffer.undo();
        assert.equal(buffer.getText(), "one\n");
        assert.ok(
          isEqual(marker.getRange(), [
            [0, 1],
            [0, 2],
          ]),
        );
        assert.ok(isEqual(marker.getProperties(), { a: "b" }));

        buffer.redo();
        assert.equal(
          buffer.getText(),
          `\
one
two
three
four\
`,
        );
        assert.ok(
          isEqual(marker.getRange(), [
            [0, 1],
            [2, 3],
          ]),
        );
        assert.ok(isEqual(marker.getProperties(), { a: "c" }));
      });

      it("skips any later checkpoints when grouping changes", function () {
        buffer.append("one\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.append("two\n");
        const checkpoint2 = buffer.createCheckpoint();
        buffer.append("three");

        buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.equal(buffer.revertToCheckpoint(checkpoint2), false);

        assert.equal(
          buffer.getText(),
          `\
one
two
three\
`,
        );

        buffer.undo();
        assert.equal(buffer.getText(), "one\n");

        buffer.redo();
        assert.equal(
          buffer.getText(),
          `\
one
two
three\
`,
        );
      });

      it("does nothing when no changes have been made since the checkpoint", function () {
        buffer.append("one\n");
        const checkpoint = buffer.createCheckpoint();
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.ok(result);
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });

      it("returns false and does nothing when the checkpoint is not in the buffer's history", function () {
        buffer.append("hello\n");
        const checkpoint = buffer.createCheckpoint();
        buffer.undo();
        buffer.append("world");
        const result = buffer.groupChangesSinceCheckpoint(checkpoint);
        assert.ok(!result);
        buffer.undo();
        assert.equal(buffer.getText(), "");
      });
    });

    it("skips checkpoints when undoing", function () {
      buffer.append("hello");
      buffer.createCheckpoint();
      buffer.createCheckpoint();
      buffer.createCheckpoint();
      buffer.undo();
      assert.equal(buffer.getText(), "");
    });

    it("preserves checkpoints across undo and redo", function () {
      buffer.append("a");
      buffer.append("b");
      const checkpoint1 = buffer.createCheckpoint();
      buffer.append("c");
      const checkpoint2 = buffer.createCheckpoint();

      buffer.undo();
      assert.equal(buffer.getText(), "ab");

      buffer.redo();
      assert.equal(buffer.getText(), "abc");

      buffer.append("d");

      assert.equal(buffer.revertToCheckpoint(checkpoint2), true);
      assert.equal(buffer.getText(), "abc");
      assert.equal(buffer.revertToCheckpoint(checkpoint1), true);
      assert.equal(buffer.getText(), "ab");
    });

    it("handles checkpoints created when there have been no changes", function () {
      const checkpoint = buffer.createCheckpoint();
      buffer.undo();
      buffer.append("hello");
      buffer.revertToCheckpoint(checkpoint);
      assert.equal(buffer.getText(), "");
    });

    it("returns false when the checkpoint is not in the buffer's history", function () {
      buffer.append("hello\n");
      const checkpoint = buffer.createCheckpoint();
      buffer.undo();
      buffer.append("world");
      assert.equal(buffer.revertToCheckpoint(checkpoint), false);
      assert.equal(buffer.getText(), "world");
    });

    it("does not allow changes based on checkpoints outside of the current transaction", function () {
      const checkpoint = buffer.createCheckpoint();

      buffer.append("a");

      buffer.transact(function () {
        assert.equal(buffer.revertToCheckpoint(checkpoint), false);
        assert.equal(buffer.getText(), "a");

        buffer.append("b");

        assert.ok(!buffer.groupChangesSinceCheckpoint(checkpoint));
      });

      buffer.undo();
      assert.equal(buffer.getText(), "a");
    });
  });

  describe("::groupLastChanges()", () => {
    it("groups the last two changes into a single transaction", function () {
      buffer = new TextBuffer();
      const layer = buffer.addMarkerLayer({ maintainHistory: true });

      buffer.append("a");

      // Group two transactions, ensure before/after markers snapshots are preserved
      const marker = layer.markPosition([0, 0]);
      buffer.transact(() => buffer.append("b"));
      buffer.createCheckpoint();
      buffer.transact(function () {
        buffer.append("ccc");
        marker.setHeadPosition([0, 2]);
      });

      assert.equal(buffer.groupLastChanges(), true);
      buffer.undo();
      assert.ok(isEqual(marker.getHeadPosition(), [0, 0]));
      assert.equal(buffer.getText(), "a");
      buffer.redo();
      assert.ok(isEqual(marker.getHeadPosition(), [0, 2]));
      buffer.undo();

      // Group two bare changes
      buffer.transact(function () {
        buffer.append("b");
        buffer.createCheckpoint();
        buffer.append("c");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Group a transaction with a bare change
      buffer.transact(function () {
        buffer.transact(function () {
          buffer.append("b");
          buffer.append("c");
        });
        buffer.append("d");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Group a bare change with a transaction
      buffer.transact(function () {
        buffer.append("b");
        buffer.transact(function () {
          buffer.append("c");
          buffer.append("d");
        });
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });

      // Can't group past the beginning of an open transaction
      buffer.transact(function () {
        assert.equal(buffer.groupLastChanges(), false);
        buffer.append("b");
        assert.equal(buffer.groupLastChanges(), false);
        buffer.append("c");
        assert.equal(buffer.groupLastChanges(), true);
        buffer.undo();
        assert.equal(buffer.getText(), "a");
      });
    });
  });

  describe("::setHistoryProvider(provider)", () => {
    it("replaces the currently active history provider with the passed one", function () {
      buffer = new TextBuffer({ text: "" });
      buffer.insert([0, 0], "Lorem ");
      buffer.insert([0, 6], "ipsum ");
      assert.equal(buffer.getText(), "Lorem ipsum ");

      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");

      buffer.setHistoryProvider(new DefaultHistoryProvider(buffer));
      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");

      buffer.insert([0, 6], "dolor ");
      assert.equal(buffer.getText(), "Lorem dolor ");

      buffer.undo();
      assert.equal(buffer.getText(), "Lorem ");
    });
  });

  describe("::getHistory(maxEntries) and restoreDefaultHistoryProvider(history)", function () {
    it("returns a base text and the state of the last `maxEntries` entries in the undo and redo stacks", function () {
      buffer = new TextBuffer({ text: "" });
      const markerLayer = buffer.addMarkerLayer({ maintainHistory: true });

      buffer.append("Lorem ");
      buffer.append("ipsum ");
      buffer.append("dolor ");
      markerLayer.markPosition([0, 2]);
      const markersSnapshotAtCheckpoint1 = buffer.createMarkerSnapshot();
      const checkpoint1 = buffer.createCheckpoint();
      buffer.append("sit ");
      buffer.append("amet ");
      buffer.append("consecteur ");
      markerLayer.markPosition([0, 4]);
      const markersSnapshotAtCheckpoint2 = buffer.createMarkerSnapshot();
      const checkpoint2 = buffer.createCheckpoint();
      buffer.append("adipiscit ");
      buffer.append("elit ");
      buffer.undo();
      buffer.undo();
      buffer.undo();

      const history = buffer.getHistory(3);
      assert.equal(history.baseText, "Lorem ipsum dolor ");
      assert.equal(history.nextCheckpointId, buffer.createCheckpoint());
      assert.ok(
        isEqual(history.undoStack, [
          {
            type: "checkpoint",
            id: checkpoint1,
            markers: markersSnapshotAtCheckpoint1,
          },
          {
            type: "transaction",
            changes: [
              {
                oldStart: Point(0, 18),
                oldEnd: Point(0, 18),
                newStart: Point(0, 18),
                newEnd: Point(0, 22),
                oldText: "",
                newText: "sit ",
              },
            ],
            markersBefore: markersSnapshotAtCheckpoint1,
            markersAfter: markersSnapshotAtCheckpoint1,
          },
          {
            type: "transaction",
            changes: [
              {
                oldStart: Point(0, 22),
                oldEnd: Point(0, 22),
                newStart: Point(0, 22),
                newEnd: Point(0, 27),
                oldText: "",
                newText: "amet ",
              },
            ],
            markersBefore: markersSnapshotAtCheckpoint1,
            markersAfter: markersSnapshotAtCheckpoint1,
          },
        ]),
      );
      assert.ok(
        isEqual(history.redoStack, [
          {
            type: "transaction",
            changes: [
              {
                oldStart: Point(0, 38),
                oldEnd: Point(0, 38),
                newStart: Point(0, 38),
                newEnd: Point(0, 48),
                oldText: "",
                newText: "adipiscit ",
              },
            ],
            markersBefore: markersSnapshotAtCheckpoint2,
            markersAfter: markersSnapshotAtCheckpoint2,
          },
          {
            type: "checkpoint",
            id: checkpoint2,
            markers: markersSnapshotAtCheckpoint2,
          },
          {
            type: "transaction",
            changes: [
              {
                oldStart: Point(0, 27),
                oldEnd: Point(0, 27),
                newStart: Point(0, 27),
                newEnd: Point(0, 38),
                oldText: "",
                newText: "consecteur ",
              },
            ],
            markersBefore: markersSnapshotAtCheckpoint1,
            markersAfter: markersSnapshotAtCheckpoint1,
          },
        ]),
      );

      buffer.createCheckpoint();
      buffer.append("x");
      buffer.undo();
      buffer.clearUndoStack();

      assert.notDeepEqual(buffer.getHistory(), history);
      buffer.restoreDefaultHistoryProvider(history);
      assert.deepEqual(buffer.getHistory(), history);
    });

    it("throws an error when called within a transaction", function () {
      buffer = new TextBuffer();
      assert.throws(() => buffer.transact(() => buffer.getHistory(3)));
    });
  });

  describe("::getTextInRange(range)", function () {
    it("returns the text in a given range", function () {
      buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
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

    it("clips the given range", function () {
      buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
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
    it("returns a valid position closest to the given position", function () {
      buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      assert.ok(isEqual(buffer.clipPosition([-1, -1]), [0, 0]));
      assert.ok(isEqual(buffer.clipPosition([-1, 2]), [0, 0]));
      assert.ok(isEqual(buffer.clipPosition([0, -1]), [0, 0]));
      assert.ok(isEqual(buffer.clipPosition([0, 20]), [0, 5]));
      assert.ok(isEqual(buffer.clipPosition([1, -1]), [1, 0]));
      assert.ok(isEqual(buffer.clipPosition([1, 20]), [1, 5]));
      assert.ok(isEqual(buffer.clipPosition([10, 0]), [2, 18]));
      assert.ok(isEqual(buffer.clipPosition([Infinity, 0]), [2, 18]));
    });

    it("throws an error when given an invalid point", function () {
      buffer = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      assert.throws(() => buffer.clipPosition([NaN, 1]), { message: "Invalid Point: (NaN, 1)" });
      assert.throws(() => buffer.clipPosition([0, NaN]), { message: "Invalid Point: (0, NaN)" });
      assert.throws(() => buffer.clipPosition([0, {}]), {
        message: "Invalid Point: (0, [object Object])",
      });
    });
  });

  describe("::characterIndexForPosition(position)", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer({ text: "zero\none\r\ntwo\nthree" }));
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
    beforeEach(() => {
      return (buffer = new TextBuffer({ text: "zero\none\r\ntwo\nthree" }));
    });

    it("returns the position for the given absolute character offset", function () {
      assert.ok(isEqual(buffer.positionForCharacterIndex(0), [0, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(1), [0, 1]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(4), [0, 4]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(5), [1, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(6), [1, 1]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(8), [1, 3]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(10), [2, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(11), [2, 1]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(14), [3, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(19), [3, 5]));
    });

    it("clips the given offset before translating", function () {
      assert.ok(isEqual(buffer.positionForCharacterIndex(-1), [0, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(20), [3, 5]));
    });
  });

  describe("serialization", function () {
    const expectSameMarkers = function (left, right) {
      const markers1 = left.getMarkers().sort((a, b) => a.compare(b));
      const markers2 = right.getMarkers().sort((a, b) => a.compare(b));
      assert.equal(markers1.length, markers2.length);
      for (let i = 0; i < markers1.length; i++) {
        assert.ok(markers1[i].isEqual(markers2[i]), "Restored marker " + i);
      }
    };

    it("keeps outstanding changes compact through JSON while preserving text and history", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "compact-changes.txt");
      const original = "first 😀\r\nsecond Ω\r\n";
      const changed = "changed 🧪\r\n\ud800 lone \u0000 終\r\n";
      fs.writeFileSync(filePath, original);
      const source = loadBufferSync(filePath);
      source.setTextInRange(source.getRange(), changed, { normalizeLineEndings: false });

      const serialized = source.serialize();
      assert.equal(typeof serialized.outstandingChanges, "string");
      const state = JSON.parse(JSON.stringify(serialized));
      assert.equal(state.outstandingChanges, serialized.outstandingChanges);
      const restored = await deserializeBuffer(state);

      assert.equal(restored.getText(), changed);
      assert.equal(restored.getFileState(), "modified");
      assert.equal(fs.readFileSync(filePath, "utf8"), original);
      assert.equal(restored.undo(), true);
      assert.equal(restored.getText(), original);
      assert.equal(restored.redo(), true);
      assert.equal(restored.getText(), changed);
    });

    it("restores outstanding changes saved as binary buffers by earlier sessions", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "legacy-changes.txt");
      fs.writeFileSync(filePath, "before\r\n");
      const source = loadBufferSync(filePath);
      source.insert([0, 6], " 😀");
      const state = source.serialize();
      state.outstandingChanges = source.buffer.serializeChanges();
      const stored = JSON.parse(JSON.stringify(state), (_key, value) =>
        value?.type === "Buffer" ? Buffer.from(value.data) : value,
      );

      for (const previous of [state, stored]) {
        const restored = await deserializeBuffer(previous);
        assert.equal(restored.getText(), "before 😀\r\n");
        assert.equal(restored.getFileState(), "modified");
        assert.equal(restored.undo(), true);
        assert.equal(restored.getText(), "before\r\n");
      }
    });

    it("recovers compact dirty state as conflicted when its saved base changed on disk", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-base.txt");
      fs.writeFileSync(filePath, "before\r\n");
      const source = loadBufferSync(filePath);
      source.setText("unsaved 終\r\n");
      const state = JSON.parse(JSON.stringify(source.serialize()));
      source.destroy();
      fs.writeFileSync(filePath, "external changes\r\n");

      const restored = await deserializeBuffer(state);

      assert.equal(restored.getText(), "unsaved 終\r\n");
      assert.equal(restored.getFileState(), "conflicted");
      assert.equal(restored.undo(), false);
      assert.equal(fs.readFileSync(filePath, "utf8"), "external changes\r\n");
    });

    it("discards stale folds and clips other markers when the file changed on disk", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-and-shortened.txt");
      fs.writeFileSync(filePath, "one\ntwo\nthree\nfour\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [1, 0],
        [3, 4],
      ]);
      const selectionsLayerA = bufferA.addMarkerLayer({
        persistent: true,
        role: "selections",
      });
      selectionsLayerA.markRange([
        [3, 2],
        [3, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      const selectionsLayerId = selectionsLayerA.id;
      bufferA.destroy();

      fs.writeFileSync(filePath, "short\n");
      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      const selectionsLayerB = buffer.getMarkerLayer(selectionsLayerId);
      assert.equal(buffer.getText(), "short\n");
      assert.doesNotThrow(() => displayLayerB.getText());
      assert.equal(displayLayerB.getText(), "short\n");
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 0);
      assert.equal(displayLayerB.foldsMarkerLayer.destroyInvalidatedMarkers, true);
      assert.ok(
        isEqual(selectionsLayerB.getMarkers()[0].getRange(), [
          [1, 0],
          [1, 0],
        ]),
      );
    });

    it("discards folds after an on-disk change even when their old ranges still fit", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-and-expanded.txt");
      fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      bufferA.destroy();

      fs.writeFileSync(filePath, "alpha changed\nbeta\ngamma\ndelta\n");
      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 0);
      assert.equal(displayLayerB.getText(), "alpha changed\nbeta\ngamma\ndelta\n");
    });

    it("keeps folds when the file digest is unchanged", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "unchanged.txt");
      fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      bufferA.destroy();

      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 1);
      assert.notEqual(displayLayerB.getText(), buffer.getText());
    });

    it("round-trips marker invalidation behavior and restores legacy fold invariants", async function () {
      const bufferA = new TextBuffer({ text: "alpha\nbeta\ngamma" });
      const customLayerA = bufferA.addMarkerLayer({
        destroyInvalidatedMarkers: true,
        persistent: true,
      });
      customLayerA.markPosition([0, 1]);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const customLayerId = customLayerA.id;
      const displayLayerId = displayLayerA.id;
      delete state.markerLayers[displayLayerA.foldsMarkerLayer.id].destroyInvalidatedMarkers;
      bufferA.destroy();

      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(buffer.getMarkerLayer(customLayerId).destroyInvalidatedMarkers, true);
      assert.equal(displayLayerB.foldsMarkerLayer.persistent, true);
      assert.equal(displayLayerB.foldsMarkerLayer.maintainHistory, true);
      assert.equal(displayLayerB.foldsMarkerLayer.destroyInvalidatedMarkers, true);
    });

    it("can serialize / deserialize the buffer along with its history, marker layers, and display layers", async () => {
      const bufferA = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      const displayLayer1A = bufferA.addDisplayLayer();
      const displayLayer2A = bufferA.addDisplayLayer();
      displayLayer1A.foldBufferRange([
        [0, 1],
        [0, 3],
      ]);
      displayLayer2A.foldBufferRange([
        [0, 0],
        [0, 2],
      ]);
      bufferA.createCheckpoint();
      bufferA.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      bufferA.transact(() =>
        bufferA.setTextInRange(
          [
            [1, 0],
            [1, 5],
          ],
          "friend",
        ),
      );
      const layerA = bufferA.addMarkerLayer({ maintainHistory: true, persistent: true });
      layerA.markRange(
        [
          [0, 6],
          [0, 8],
        ],
        { reversed: true, foo: 1 },
      );
      const layerB = bufferA.addMarkerLayer({
        maintainHistory: true,
        persistent: true,
        role: "selections",
      });
      const marker2A = bufferA.markPosition([2, 2], { bar: 2 });
      bufferA.transact(function () {
        bufferA.setTextInRange(
          [
            [1, 0],
            [1, 0],
          ],
          "good ",
        );
        bufferA.append("?");
        marker2A.setProperties({ bar: 3, baz: 4 });
      });
      layerA.markRange(
        [
          [0, 4],
          [0, 5],
        ],
        { invalidate: "inside" },
      );
      bufferA.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        "oo",
      );
      bufferA.undo();

      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const bufferB = await deserializeBuffer(state);
      assert.equal(bufferB.getText(), "hello there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);
      assert.equal(
        bufferB.getDisplayLayer(displayLayer1A.id).foldsIntersectingBufferRange([
          [0, 1],
          [0, 3],
        ]).length,
        1,
      );
      assert.equal(
        bufferB.getDisplayLayer(displayLayer2A.id).foldsIntersectingBufferRange([
          [0, 0],
          [0, 2],
        ]).length,
        1,
      );
      const displayLayer3B = bufferB.addDisplayLayer();
      assert.ok(displayLayer3B.id > displayLayer1A.id);
      assert.ok(displayLayer3B.id > displayLayer2A.id);

      assert.equal(bufferB.getMarkerLayer(layerB.id).getRole(), "selections");
      assert.equal(bufferB.selectionsMarkerLayerIds.has(layerB.id), true);
      assert.equal(bufferB.selectionsMarkerLayerIds.size, 1);

      bufferA.redo();
      bufferB.redo();
      assert.equal(bufferB.getText(), "hellooo there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);
      assert.equal(bufferB.getMarkerLayer(layerA.id).maintainHistory, true);
      assert.equal(bufferB.getMarkerLayer(layerA.id).persistent, true);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\nfriend\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\nworld\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello\nworld\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      // Accounts for deserialized markers when selecting the next marker's id
      const marker3A = layerA.markRange([
        [0, 1],
        [2, 3],
      ]);
      const marker3B = bufferB.getMarkerLayer(layerA.id).markRange([
        [0, 1],
        [2, 3],
      ]);
      assert.equal(marker3B.id, marker3A.id);

      // Doesn't try to reload the buffer since it has no file.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(bufferB.getText(), "hello\nworld\r\nhow are you doing?");
    });

    it("serializes / deserializes the buffer's persistent custom marker layers", async () => {
      const bufferA = new TextBuffer("abcdefghijklmnopqrstuvwxyz");

      const layer1A = bufferA.addMarkerLayer();
      const layer2A = bufferA.addMarkerLayer({ persistent: true });

      layer1A.markRange([
        [0, 1],
        [0, 2],
      ]);
      layer1A.markRange([
        [0, 3],
        [0, 4],
      ]);

      layer2A.markRange([
        [0, 5],
        [0, 6],
      ]);
      layer2A.markRange([
        [0, 7],
        [0, 8],
      ]);

      const bufferB = await deserializeBuffer(JSON.parse(JSON.stringify(bufferA.serialize())));

      const layer1B = bufferB.getMarkerLayer(layer1A.id);
      const layer2B = bufferB.getMarkerLayer(layer2A.id);
      assert.equal(layer2B.persistent, true);

      assert.equal(layer1B, undefined);
      expectSameMarkers(layer2A, layer2B);
    });

    it("doesn't serialize the default marker layer", async () => {
      const bufferA = new TextBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      bufferA.getDefaultMarkerLayer();
      const marker1A = bufferA.markRange(
        [
          [0, 1],
          [1, 2],
        ],
        { foo: 1 },
      );

      const bufferB = await deserializeBuffer(bufferA.serialize());

      bufferB.getDefaultMarkerLayer();
      assert.equal(bufferB.getMarker(marker1A.id), undefined);
    });

    it("doesn't attempt to serialize snapshots for destroyed marker layers", function () {
      buffer = new TextBuffer({ text: "abc" });
      const markerLayer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
      markerLayer.markPosition([0, 3]);
      buffer.insert([0, 0], "x");
      markerLayer.destroy();

      assert.doesNotThrow(() => buffer.serialize());
    });

    it("doesn't remember marker layers when calling serialize with {markerLayers: false}", async () => {
      const bufferA = new TextBuffer({ text: "world" });
      const layerA = bufferA.addMarkerLayer({ maintainHistory: true });
      const markerA = layerA.markPosition([0, 3]);
      let markerB = null;
      bufferA.transact(function () {
        bufferA.insert([0, 0], "hello ");
        markerB = layerA.markPosition([0, 5]);
      });
      bufferA.undo();

      const bufferB = await deserializeBuffer(bufferA.serialize({ markerLayers: false }));

      assert.equal(bufferB.getText(), "world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);

      bufferB.redo();
      assert.equal(bufferB.getText(), "hello world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);

      bufferB.undo();
      assert.equal(bufferB.getText(), "world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);
    });

    it("doesn't remember history when calling serialize with {history: false}", async () => {
      const bufferA = new TextBuffer({ text: "abc" });
      bufferA.append("def");
      bufferA.append("ghi");

      const bufferB = await deserializeBuffer(bufferA.serialize({ history: false }));

      assert.equal(bufferB.getText(), "abcdefghi");
      assert.equal(bufferB.undo(), false);
      assert.equal(bufferB.getText(), "abcdefghi");
    });

    it("serializes / deserializes the buffer's unique identifier", async () => {
      const bufferA = new TextBuffer();
      const bufferB = await deserializeBuffer(JSON.parse(JSON.stringify(bufferA.serialize())));

      assert.deepEqual(bufferB.getId(), bufferA.getId());
    });

    it("doesn't deserialize a state that was serialized with a different buffer version", async () => {
      const bufferA = new TextBuffer();
      const serializedBuffer = JSON.parse(JSON.stringify(bufferA.serialize()));
      serializedBuffer.version = 123456789;

      const bufferB = await deserializeBuffer(serializedBuffer);

      assert.equal(bufferB, undefined);
    });

    it("doesn't deserialize a state referencing a file that no longer exists", async () => {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "file.txt");
      fs.writeFileSync(filePath, "something\n");

      const bufferA = loadBufferSync(filePath);
      const state = bufferA.serialize();

      fs.unlinkSync(filePath);

      state.mustExist = true;
      await assert.rejects(deserializeBuffer(state), { code: "ENOENT" });
    });

    describe("when the serialized buffer was unsaved and had no path", () => {
      it("restores the previous unsaved state of the buffer", async () => {
        buffer = new TextBuffer();
        buffer.setText("abc");

        const buffer2 = await deserializeBuffer(buffer.serialize());

        assert.equal(buffer2.getPath(), undefined);
        assert.equal(buffer2.getText(), "abc");
      });
    });
  });

  describe("::getRange()", () => {
    it("returns the range of the entire buffer text", function () {
      buffer = new TextBuffer("abc\ndef\nghi");
      assert.ok(
        isEqual(buffer.getRange(), [
          [0, 0],
          [2, 3],
        ]),
      );
    });
  });

  describe("::getLength()", () => {
    it("returns the lenght of the entire buffer text", function () {
      buffer = new TextBuffer("abc\ndef\nghi");
      assert.equal(buffer.getLength(), "abc\ndef\nghi".length);
    });
  });

  describe("::rangeForRow(row, includeNewline)", function () {
    beforeEach(() => {
      return (buffer = new TextBuffer("this\nis a test\r\ntesting"));
    });

    describe("if includeNewline is false (the default)", () => {
      it("returns a range from the beginning of the line to the end of the line", function () {
        assert.ok(
          isEqual(buffer.rangeForRow(0), [
            [0, 0],
            [0, 4],
          ]),
        );
        assert.ok(
          isEqual(buffer.rangeForRow(1), [
            [1, 0],
            [1, 9],
          ]),
        );
        assert.ok(
          isEqual(buffer.rangeForRow(2), [
            [2, 0],
            [2, 7],
          ]),
        );
      });
    });

    describe("if includeNewline is true", () => {
      it("returns a range from the beginning of the line to the beginning of the next (if it exists)", function () {
        assert.ok(
          isEqual(buffer.rangeForRow(0, true), [
            [0, 0],
            [1, 0],
          ]),
        );
        assert.ok(
          isEqual(buffer.rangeForRow(1, true), [
            [1, 0],
            [2, 0],
          ]),
        );
        assert.ok(
          isEqual(buffer.rangeForRow(2, true), [
            [2, 0],
            [2, 7],
          ]),
        );
      });
    });

    describe("if the given row is out of range", () => {
      it("returns the range of the nearest valid row", function () {
        assert.ok(
          isEqual(buffer.rangeForRow(-1), [
            [0, 0],
            [0, 4],
          ]),
        );
        assert.ok(
          isEqual(buffer.rangeForRow(10), [
            [2, 0],
            [2, 7],
          ]),
        );
      });
    });
  });

  describe("::onDidChangePath()", function () {
    let filePath, newPath, bufferToChange;

    beforeEach(function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      filePath = join(tempDir, "manipulate-me");
      newPath = `${filePath}-i-moved`;
      fs.writeFileSync(filePath, "");
      bufferToChange = loadBufferSync(filePath);
    });

    afterEach(function () {
      bufferToChange.destroy();
      fs.removeSync(filePath);
      fs.removeSync(newPath);
    });

    it("notifies observers when the buffer is saved to a new path", async () => {
      const finished = Promise.withResolvers();

      bufferToChange.onDidChangePath(function (p) {
        assert.equal(p, newPath);
        finished.resolve();
      });
      bufferToChange.saveAs(newPath);

      await finished.promise;
    });

    it("keeps the original path when the file is moved externally", async function (t) {
      await bufferToChange.getFileWatchStartPromise();
      const pathChanged = t.mock.fn();
      bufferToChange.onDidChangePath(pathChanged);
      const deleted = new Promise((resolve) => {
        const subscription = bufferToChange.onDidChangeFileState((state) => {
          if (state === "removed") {
            subscription.dispose();
            resolve();
          }
        });
      });
      fs.moveSync(filePath, newPath);
      await deleted;
      assert.equal(bufferToChange.getPath(), filePath);
      assert.equal(pathChanged.mock.callCount(), 0);
    });
  });

  describe("::getLines()", () => {
    it("returns an array of lines in the text contents", function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      const fileContents = fs.readFileSync(filePath, "utf8");
      buffer = loadBufferSync(filePath);
      assert.equal(buffer.getLines().length, fileContents.split("\n").length);
      assert.equal(buffer.getLines().join("\n"), fileContents);
    });
  });

  describe("::setTextInRange(range, string)", function () {
    let changeHandler = null;

    beforeEach(async (t) => {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      fs.readFileSync(filePath, "utf8");
      const result = await loadBuffer(filePath);

      buffer = result;
      changeHandler = t.mock.fn();
      buffer.onDidChange(changeHandler);
    });

    describe("when used to insert (called with an empty range and a non-empty string)", function () {
      describe("when the given string has no newlines", () => {
        it("inserts the string at the location of the given range", function () {
          const range = [
            [3, 4],
            [3, 4],
          ];
          buffer.setTextInRange(range, "foo");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "    foovar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(4), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [3, 7],
            ]),
          );
          assert.equal(event.oldText, "");
          assert.equal(event.newText, "foo");
        });
      });

      describe("when the given string has newlines", () => {
        it("inserts the lines at the location of the given range", function () {
          const range = [
            [3, 4],
            [3, 4],
          ];

          buffer.setTextInRange(range, "foo\n\nbar\nbaz");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    foo");
          assert.equal(buffer.lineForRow(4), "");
          assert.equal(buffer.lineForRow(5), "bar");
          assert.equal(
            buffer.lineForRow(6),
            "bazvar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(7), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [6, 3],
            ]),
          );
          assert.equal(event.oldText, "");
          assert.equal(event.newText, "foo\n\nbar\nbaz");
        });
      });
    });

    describe("when used to remove (called with a non-empty range and an empty string)", function () {
      describe("when the range is contained within a single line", () => {
        it("removes the characters within the range", function () {
          const range = [
            [3, 4],
            [3, 7],
          ];
          buffer.setTextInRange(range, "");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "     pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(buffer.lineForRow(4), "    while(items.length > 0) {");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 4],
              [3, 4],
            ]),
          );
          assert.equal(event.oldText, "var");
          assert.equal(event.newText, "");
        });
      });

      describe("when the range spans 2 lines", () => {
        it("removes the characters within the range and joins the lines", function () {
          const range = [
            [3, 16],
            [4, 4],
          ];
          buffer.setTextInRange(range, "");

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    var pivot = while(items.length > 0) {");
          assert.equal(buffer.lineForRow(4), "      current = items.shift();");

          assert.notEqual(changeHandler.mock.callCount(), 0);
          const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
          assert.ok(isEqual(event.oldRange, range));
          assert.ok(
            isEqual(event.newRange, [
              [3, 16],
              [3, 16],
            ]),
          );
          assert.equal(event.oldText, "items.shift(), current, left = [], right = [];\n    ");
          assert.equal(event.newText, "");
        });
      });

      describe("when the range spans more than 2 lines", () => {
        it("removes the characters within the range, joining the first and last line and removing the lines in-between", function () {
          buffer.setTextInRange(
            [
              [3, 16],
              [11, 9],
            ],
            "",
          );

          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(buffer.lineForRow(3), "    var pivot = sort(Array.apply(this, arguments));");
          assert.equal(buffer.lineForRow(4), "};");
        });
      });
    });

    describe("when used to replace text with other text (called with non-empty range and non-empty string)", () => {
      it("replaces the old text with the new text", function () {
        const range = [
          [3, 16],
          [11, 9],
        ];
        const oldText = buffer.getTextInRange(range);

        buffer.setTextInRange(range, "foo\nbar");

        assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
        assert.equal(buffer.lineForRow(3), "    var pivot = foo");
        assert.equal(buffer.lineForRow(4), "barsort(Array.apply(this, arguments));");
        assert.equal(buffer.lineForRow(5), "};");

        assert.notEqual(changeHandler.mock.callCount(), 0);
        const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
        assert.ok(isEqual(event.oldRange, range));
        assert.ok(
          isEqual(event.newRange, [
            [3, 16],
            [4, 3],
          ]),
        );
        assert.equal(event.oldText, oldText);
        assert.equal(event.newText, "foo\nbar");
      });
    });

    it("allows a change to be undone safely from an ::onDidChange callback", function () {
      buffer.onDidChange(() => buffer.undo());
      buffer.setTextInRange(
        [
          [0, 0],
          [0, 0],
        ],
        "hello",
      );
      assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
    });
  });

  describe("::setText(text) change events", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe("when the buffer contains newlines", () => {
      it("changes the entire contents of the buffer and emits a change event", function (t) {
        const lastRow = buffer.getLastRow();
        const expectedPreRange = [
          [0, 0],
          [lastRow, buffer.lineForRow(lastRow).length],
        ];
        const changeHandler = t.mock.fn();
        buffer.onDidChange(changeHandler);

        const newText = "I know you are.\nBut what am I?";
        buffer.setText(newText);

        assert.equal(buffer.getText(), newText);
        assert.notEqual(changeHandler.mock.callCount(), 0);

        const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
        assert.equal(event.newText, newText);
        assert.ok(isEqual(event.oldRange, expectedPreRange));
        assert.ok(
          isEqual(event.newRange, [
            [0, 0],
            [1, 14],
          ]),
        );
      });
    });

    describe("with windows newlines", () => {
      it("changes the entire contents of the buffer", function (t) {
        buffer = new TextBuffer("first\r\nlast");
        const lastRow = buffer.getLastRow();
        const expectedPreRange = [
          [0, 0],
          [lastRow, buffer.lineForRow(lastRow).length],
        ];
        const changeHandler = t.mock.fn();
        buffer.onDidChange(changeHandler);

        const newText = "new first\r\nnew last";
        buffer.setText(newText);

        assert.equal(buffer.getText(), newText);
        assert.notEqual(changeHandler.mock.callCount(), 0);

        const [event] = changeHandler.mock.calls.map((call) => call.arguments)[0];
        assert.equal(event.newText, newText);
        assert.ok(isEqual(event.oldRange, expectedPreRange));
        assert.ok(
          isEqual(event.newRange, [
            [0, 0],
            [1, 8],
          ]),
        );
      });
    });
  });

  describe("::setTextViaDiff(text)", function () {
    beforeEach(async () => {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      const result = await loadBuffer(filePath);

      buffer = result;
    });

    it("can change the entire contents of the buffer when there are no newlines", function () {
      buffer.setText("BUFFER CHANGE");
      const newText = "DISK CHANGE";
      buffer.setTextViaDiff(newText);
      assert.equal(buffer.getText(), newText);
    });

    it("can change a buffer that contains lone carriage returns", function () {
      const oldText = "one\rtwo\nthree\rfour\n";
      const newText = "one\rtwo and\nthree\rfour\n";
      buffer.setText(oldText);
      buffer.setTextViaDiff(newText);
      assert.equal(buffer.getText(), newText);
      buffer.undo();
      assert.equal(buffer.getText(), oldText);
    });

    it("preserves markers outside the changed regions", function () {
      buffer.setText("aaa\nbbb\nccc\nddd\neee");
      const layer = buffer.addMarkerLayer();
      const marker = layer.markRange([
        [3, 0],
        [3, 3],
      ]);
      buffer.setTextViaDiff("aaa\nBBB\nccc\nddd\neee");
      assert.equal(buffer.getText(), "aaa\nBBB\nccc\nddd\neee");
      assert.equal(
        marker.getRange().isEqual([
          [3, 0],
          [3, 3],
        ]),
        true,
      );
    });

    it("preserves markers on unchanged lines when both bounded diff deadlines expire", function (t) {
      const oldLines = [];
      const newLines = [];
      for (let i = 0; i < 30; i++) {
        oldLines.push(`line ${i}`);
        newLines.push(i < 10 || i >= 20 ? `LINE ${i}` : `line ${i}`);
      }
      buffer.setText(oldLines.join("\n"));
      const layer = buffer.addMarkerLayer();
      const marker = layer.markRange([
        [15, 0],
        [15, 4],
      ]);
      let now = Date.now();
      const clock = t.mock.method(Date, "now", () => (now += 2000));
      buffer.setTextViaDiff(newLines.join("\n"));
      clock.mock.restore();
      assert.equal(buffer.getText(), newLines.join("\n"));
      assert.equal(
        marker.getRange().isEqual([
          [15, 0],
          [15, 4],
        ]),
        true,
      );
    });

    describe("with standard newlines", function () {
      it("can change the entire contents of the buffer with no newline at the end", function () {
        const newText = "I know you are.\nBut what am I?";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("can change the entire contents of the buffer with a newline at the end", function () {
        const newText = "I know you are.\nBut what am I?\n";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("can change a few lines at the beginning in the buffer", function () {
        const newText = buffer.getText().replace(/function/g, "omgwow");
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("can change a few lines in the middle of the buffer", function () {
        const newText = buffer.getText().replace(/shift/g, "omgwow");
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("can adds a newline at the end", function () {
        const newText = buffer.getText() + "\n";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });
    });

    describe("with windows newlines", function () {
      beforeEach(() => {
        return buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
      });

      it("adds a newline at the end", function () {
        const newText = buffer.getText() + "\r\n";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("changes the entire contents of the buffer with smaller content with no newline at the end", function () {
        const newText = "I know you are.\r\nBut what am I?";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("changes the entire contents of the buffer with smaller content with newline at the end", function () {
        const newText = "I know you are.\r\nBut what am I?\r\n";
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("changes a few lines at the beginning in the buffer", function () {
        const newText = buffer.getText().replace(/function/g, "omgwow");
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });

      it("changes a few lines in the middle of the buffer", function () {
        const newText = buffer.getText().replace(/shift/g, "omgwow");
        buffer.setTextViaDiff(newText);
        assert.equal(buffer.getText(), newText);
      });
    });
  });

  describe("::getTextInRange(range) on a loaded buffer", function () {
    beforeEach(async () => {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      const result = await loadBuffer(filePath);

      buffer = result;
    });

    describe("when range is empty", () => {
      it("returns an empty string", function () {
        const range = [
          [1, 1],
          [1, 1],
        ];
        assert.equal(buffer.getTextInRange(range), "");
      });
    });

    describe("when range spans one line", () => {
      it("returns characters in range", function () {
        let range = [
          [2, 8],
          [2, 13],
        ];
        assert.equal(buffer.getTextInRange(range), "items");

        const lineLength = buffer.lineForRow(2).length;
        range = [
          [2, 0],
          [2, lineLength],
        ];
        assert.equal(buffer.getTextInRange(range), "    if (items.length <= 1) return items;");
      });
    });

    describe("when range spans multiple lines", () => {
      it("returns characters in range (including newlines)", function () {
        let range = [
          [2, 0],
          [3, 0],
        ];
        assert.equal(buffer.getTextInRange(range), "    if (items.length <= 1) return items;\n");

        range = [
          [2, 10],
          [4, 10],
        ];
        assert.equal(
          buffer.getTextInRange(range),
          "ems.length <= 1) return items;\n    var pivot = items.shift(), current, left = [], right = [];\n    while(",
        );
      });
    });

    describe("when the range starts before the start of the buffer", () => {
      it("clips the range to the start of the buffer", () => {
        return assert.equal(
          buffer.getTextInRange([
            [-Infinity, -Infinity],
            [0, Infinity],
          ]),
          buffer.lineForRow(0),
        );
      });
    });

    describe("when the range ends after the end of the buffer", () => {
      it("clips the range to the end of the buffer", () => {
        return assert.equal(buffer.getTextInRange([[12], [13, Infinity]]), buffer.lineForRow(12));
      });
    });
  });

  describe("::replace(regex, replacementText)", function () {
    const cases = [
      {
        name: "numbered captures across multiple matches",
        text: "alpha beta",
        regex: /(alpha|beta)/,
        replacementText: "<$1>",
      },
      {
        name: "named and unmatched captures",
        text: "first last; second third; fourth",
        regex: /(?<first>\w+) (?<last>\w+)(!)?/,
        replacementText: "$<last>, $<first>$3",
      },
      {
        name: "replacement tokens and numeric capture fallback",
        text: "abc",
        regex: /(b)/,
        replacementText: "[$$][$&][$`][$'][$10][$01][$99]",
      },
      {
        name: "lookaround",
        text: "foo1 foo2",
        regex: /(?<=foo)(\d)(?=\s|$)/,
        replacementText: "<$1>",
      },
      {
        name: "zero-width Unicode matches",
        text: "😀a",
        regex: /(?=.)/u,
        replacementText: "|",
      },
      {
        name: "dot-all matches",
        text: "a\nb a\nb",
        regex: /a.b/s,
        replacementText: "<$&>",
      },
    ];

    for (const { name, text, regex, replacementText } of cases) {
      it(`matches String.replace semantics for ${name}`, function () {
        const flags = regex.global ? regex.flags : `${regex.flags}g`;
        const expectedText = text.replace(new RegExp(regex.source, flags), replacementText);
        const expectedCount = text.match(new RegExp(regex.source, flags))?.length ?? 0;
        buffer = new TextBuffer(text);

        const replacementCount = buffer.replace(regex, replacementText);

        assert.equal(replacementCount, expectedCount);
        assert.equal(buffer.getText(), expectedText);
      });
    }

    it("groups granular edits into one undo operation, preserves markers, and performs no I/O", function (t) {
      const filePath = temp.openSync("replace").path;
      const originalText = "foo foo tail";
      fs.writeFileSync(filePath, originalText);
      buffer = loadBufferSync(filePath);
      const marker = buffer.markRange([
        [0, 8],
        [0, 12],
      ]);
      t.mock.method(buffer, "save", () => {});

      assert.equal(buffer.replace(/foo/, "longer"), 2);
      assert.equal(buffer.getText(), "longer longer tail");
      assert.equal(buffer.getTextInRange(marker.getRange()), "tail");
      assert.ok(
        isEqual(marker.getRange(), [
          [0, 14],
          [0, 18],
        ]),
      );
      assert.equal(buffer.save.mock.callCount(), 0);
      assert.equal(fs.readFileSync(filePath, "utf8"), originalText);

      buffer.undo();
      assert.equal(buffer.getText(), originalText);
      buffer.redo();
      assert.equal(buffer.getText(), "longer longer tail");
    });
  });

  describe("::scan(regex, fn)", function () {
    beforeEach(() => {
      return (buffer = loadBufferSync(require.resolve("../../spec/fixtures/sample.js")));
    });

    it("calls the given function with the information about each match", function () {
      const matches = [];
      buffer.scan(/current/g, (match) => matches.push(match));
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.ok(
        isEqual(matches[0].range, [
          [3, 31],
          [3, 38],
        ]),
      );
      assert.equal(
        matches[0].lineText,
        "    var pivot = items.shift(), current, left = [], right = [];",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 0);
      assert.equal(matches[0].trailingContextLines.length, 0);

      assert.equal(matches[1].matchText, "current");
      assert.ok(
        isEqual(matches[1].range, [
          [5, 6],
          [5, 13],
        ]),
      );
      assert.equal(matches[1].lineText, "      current = items.shift();");
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 0);
      assert.equal(matches[1].trailingContextLines.length, 0);
    });

    it("calls the given function with the information about each match including context lines", function () {
      const matches = [];
      buffer.scan(
        /current/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.ok(
        isEqual(matches[0].range, [
          [3, 31],
          [3, 38],
        ]),
      );
      assert.equal(
        matches[0].lineText,
        "    var pivot = items.shift(), current, left = [], right = [];",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 1);
      assert.equal(matches[0].leadingContextLines[0], "    if (items.length <= 1) return items;");
      assert.equal(matches[0].trailingContextLines.length, 2);
      assert.equal(matches[0].trailingContextLines[0], "    while(items.length > 0) {");
      assert.equal(matches[0].trailingContextLines[1], "      current = items.shift();");

      assert.equal(matches[1].matchText, "current");
      assert.ok(
        isEqual(matches[1].range, [
          [5, 6],
          [5, 13],
        ]),
      );
      assert.equal(matches[1].lineText, "      current = items.shift();");
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 1);
      assert.equal(matches[1].leadingContextLines[0], "    while(items.length > 0) {");
      assert.equal(matches[1].trailingContextLines.length, 2);
      assert.equal(
        matches[1].trailingContextLines[0],
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[1].trailingContextLines[1], "    }");
    });

    it("includes every occupied row in lineText and starts trailing context after the match", function () {
      buffer = new TextBuffer("before\r\nxx first\r\nsecond yy\r\nafter\r\nlast");
      const matches = [];

      buffer.scan(
        /first\r\nsecond/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );

      assert.equal(matches.length, 1);
      assert.equal(matches[0].lineText, "xx first\nsecond yy");
      assert.ok(isEqual(matches[0].leadingContextLines, ["before"]));
      assert.ok(isEqual(matches[0].trailingContextLines, ["after", "last"]));
    });

    it("does not treat a match ending at column zero as occupying the next row", function () {
      buffer = new TextBuffer("before\nfirst\nsecond\nafter");
      const matches = [];

      buffer.scan(
        /first\n/g,
        { leadingContextLineCount: 1, trailingContextLineCount: 2 },
        (match) => matches.push(match),
      );

      assert.equal(matches.length, 1);
      assert.ok(
        isEqual(matches[0].range, [
          [1, 0],
          [2, 0],
        ]),
      );
      assert.equal(matches[0].lineText, "first");
      assert.ok(isEqual(matches[0].leadingContextLines, ["before"]));
      assert.ok(isEqual(matches[0].trailingContextLines, ["second", "after"]));
    });
  });

  describe("::backwardsScan(regex, fn)", function () {
    beforeEach(() => {
      return (buffer = loadBufferSync(require.resolve("../../spec/fixtures/sample.js")));
    });

    it("calls the given function with the information about each match in backwards order", function () {
      const matches = [];
      buffer.backwardsScan(/current/g, (match) => matches.push(match));
      assert.equal(matches.length, 5);

      assert.equal(matches[0].matchText, "current");
      assert.ok(
        isEqual(matches[0].range, [
          [6, 56],
          [6, 63],
        ]),
      );
      assert.equal(
        matches[0].lineText,
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[0].lineTextOffset, 0);
      assert.equal(matches[0].leadingContextLines.length, 0);
      assert.equal(matches[0].trailingContextLines.length, 0);

      assert.equal(matches[1].matchText, "current");
      assert.ok(
        isEqual(matches[1].range, [
          [6, 34],
          [6, 41],
        ]),
      );
      assert.equal(
        matches[1].lineText,
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(matches[1].lineTextOffset, 0);
      assert.equal(matches[1].leadingContextLines.length, 0);
      assert.equal(matches[1].trailingContextLines.length, 0);
    });
  });

  describe("::scanInRange(range, regex, fn)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe("when given a regex with a ignore case flag", () => {
      it("does a case-insensitive search", function () {
        const matches = [];
        buffer.scanInRange(
          /cuRRent/i,
          [
            [0, 0],
            [12, 0],
          ],
          ({ match, range: _range }) => matches.push(match),
        );
        assert.equal(matches.length, 1);
      });
    });

    describe("when given a regex with no global flag", () => {
      it("calls the iterator with the first match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/,
          [
            [4, 0],
            [6, 44],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.ok(
          isEqual(ranges[0], [
            [5, 6],
            [5, 13],
          ]),
        );
      });
    });

    describe("when given a regex with a global flag", () => {
      it("calls the iterator with each match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 3);
        assert.equal(ranges.length, 3);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.ok(
          isEqual(ranges[0], [
            [5, 6],
            [5, 13],
          ]),
        );

        assert.equal(matches[1][0], "current");
        assert.equal(matches[1][1], "rr");
        assert.ok(
          isEqual(ranges[1], [
            [6, 6],
            [6, 13],
          ]),
        );

        assert.equal(matches[2][0], "current");
        assert.equal(matches[2][1], "rr");
        assert.ok(
          isEqual(ranges[2], [
            [6, 34],
            [6, 41],
          ]),
        );
      });
    });

    describe("when the last regex match exceeds the end of the range", function () {
      describe("when the portion of the match within the range also matches the regex", () => {
        it("calls the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.scanInRange(
            /cu(r*)/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 2);
          assert.equal(ranges.length, 2);

          assert.equal(matches[0][0], "curr");
          assert.equal(matches[0][1], "rr");
          assert.ok(
            isEqual(ranges[0], [
              [5, 6],
              [5, 10],
            ]),
          );

          assert.equal(matches[1][0], "cur");
          assert.equal(matches[1][1], "r");
          assert.ok(
            isEqual(ranges[1], [
              [6, 6],
              [6, 9],
            ]),
          );
        });
      });

      describe("when the portion of the match within the range does not matches the regex", () => {
        it("does not call the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.scanInRange(
            /cu(r*)e/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 1);
          assert.equal(ranges.length, 1);

          assert.equal(matches[0][0], "curre");
          assert.equal(matches[0][1], "rr");
          assert.ok(
            isEqual(ranges[0], [
              [5, 6],
              [5, 11],
            ]),
          );
        });
      });
    });

    describe("when the iterator calls the 'replace' control function with a replacement string", function () {
      it("replaces each occurrence of the regex match with the string", function () {
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, replace }) {
            ranges.push(range);
            replace("foo");
          },
        );

        assert.ok(
          isEqual(ranges[0], [
            [5, 6],
            [5, 13],
          ]),
        );
        assert.ok(
          isEqual(ranges[1], [
            [6, 6],
            [6, 13],
          ]),
        );
        assert.ok(
          isEqual(ranges[2], [
            [6, 30],
            [6, 37],
          ]),
        );

        assert.equal(buffer.lineForRow(5), "      foo = items.shift();");
        assert.equal(
          buffer.lineForRow(6),
          "      foo < pivot ? left.push(foo) : right.push(current);",
        );
      });

      it("allows the match to be replaced with the empty string", function () {
        buffer.scanInRange(
          /current/g,
          [
            [4, 0],
            [6, 59],
          ],
          ({ replace }) => replace(""),
        );

        assert.equal(buffer.lineForRow(5), "       = items.shift();");
        assert.equal(buffer.lineForRow(6), "       < pivot ? left.push() : right.push(current);");
      });
    });

    describe("when the iterator calls the 'stop' control function", () => {
      it("stops the traversal", function () {
        const ranges = [];
        buffer.scanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, stop }) {
            ranges.push(range);
            if (ranges.length === 2) {
              stop();
            }
          },
        );

        assert.equal(ranges.length, 2);
      });
    });

    it("returns the same results as a regex match on a regular string", function () {
      const regexps = [
        /\w+/g, // 1 word
        /\w+\n\s*\w+/g, // 2 words separated by an newline (escape sequence)
        // eslint-disable-next-line no-control-regex -- matches literal control characters on purpose
        RegExp("\\w+\n\\s*w+", "g"), // 2 words separated by a newline (literal)
        /\w+\s+\w+/g, // 2 words separated by some whitespace
        /\w+[^\w]+\w+/g, // 2 words separated by anything
        /\w+\n\s*\w+\n\s*\w+/g, // 3 words separated by newlines (escape sequence)
        // eslint-disable-next-line no-control-regex -- matches literal control characters on purpose
        RegExp("\\w+\n\\s*\\w+\n\\s*\\w+", "g"), // 3 words separated by newlines (literal)
        /\w+[^\w]+\w+[^\w]+\w+/g, // 3 words separated by anything
      ];

      let i = 0;
      while (i < 20) {
        var left;
        var seed = Date.now();
        var random = createRandom(seed);

        var text = buildRandomLines(random, 40);
        buffer = new TextBuffer({ text });
        buffer.backwardsScanChunkSize = random.intBetween(100, 1000);

        var range = getRandomBufferRange(random, buffer)
          .union(getRandomBufferRange(random, buffer))
          .union(getRandomBufferRange(random, buffer));
        var regex = regexps[random(regexps.length)];

        var expectedMatches =
          (left = buffer.getTextInRange(range).match(regex)) != null ? left : [];
        if (!(expectedMatches.length > 0)) {
          continue;
        }
        i++;

        var forwardRanges = [];
        var forwardMatches = [];
        buffer.scanInRange(regex, range, function ({ range, matchText }) {
          forwardRanges.push(range);
          forwardMatches.push(matchText);
        });
        assert.deepEqual(forwardMatches, expectedMatches, `Seed: ${seed}`);

        var backwardRanges = [];
        var backwardMatches = [];
        buffer.backwardsScanInRange(regex, range, function ({ range, matchText }) {
          backwardRanges.push(range);
          backwardMatches.push(matchText);
        });
        assert.deepEqual(backwardMatches, expectedMatches.reverse(), `Seed: ${seed}`);
      }
    });

    it("does not return empty matches at the end of the range", function () {
      const ranges = [];
      buffer.scanInRange(
        /[ ]*/gm,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [0, 29],
            [0, 29],
          ],
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /[ ]*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /\s*/gm,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [0, 29],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /\s*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );
    });

    it("allows empty matches at the end of a range, when the range ends at column 0", function () {
      const ranges = [];
      buffer.scanInRange(
        /^[ ]*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [9, 0],
            [9, 2],
          ],
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^[ ]*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [9, 0],
            [9, 2],
          ],
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.scanInRange(
        /^\s*/gm,
        [
          [11, 0],
          [12, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [11, 0],
            [11, 2],
          ],
          [
            [12, 0],
            [12, 0],
          ],
        ]),
      );
    });

    it("handles multi-line patterns", function () {
      const matchStrings = [];

      // The '\s' character class
      buffer.scan(/{\s+var/, ({ matchText }) => matchStrings.push(matchText));
      assert.ok(isEqual(matchStrings, ["{\n  var"]));

      // A literal newline character
      matchStrings.length = 0;
      // eslint-disable-next-line no-control-regex, no-regex-spaces -- matches literal control characters on purpose
      buffer.scan(RegExp("{\n  var"), ({ matchText }) => matchStrings.push(matchText));
      assert.ok(isEqual(matchStrings, ["{\n  var"]));

      // A '\n' escape sequence
      matchStrings.length = 0;
      buffer.scan(/{\n {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.ok(isEqual(matchStrings, ["{\n  var"]));

      // A negated character class in the middle of the pattern
      matchStrings.length = 0;
      buffer.scan(/{[^a] {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.ok(isEqual(matchStrings, ["{\n  var"]));

      // A negated character class at the beginning of the pattern
      matchStrings.length = 0;
      buffer.scan(/[^a] {2}var/, ({ matchText }) => matchStrings.push(matchText));
      assert.ok(isEqual(matchStrings, ["\n  var"]));
    });
  });

  describe("::find(regex)", () => {
    it("resolves with the first range that matches the given regex", async () => {
      buffer = new TextBuffer("abc\ndefghi");
      const range = await buffer.find(/\wf\w*/);

      assert.deepEqual(range, { start: { row: 1, column: 1 }, end: { row: 1, column: 6 } });
    });
  });

  describe("::findAllSync(regex)", () => {
    it("returns all the ranges that match the given regex", function () {
      buffer = new TextBuffer("abc\ndefghi");
      assert.ok(
        isEqual(buffer.findAllSync(/[bf]\w+/), [
          Range(Point(0, 1), Point(0, 3)),
          Range(Point(1, 2), Point(1, 6)),
        ]),
      );
    });
  });

  describe("searching range-compatible arrays", function () {
    it("restricts synchronous and asynchronous regex searches to the given range", async function () {
      buffer = new TextBuffer("abc def abc");
      const range = [
        [0, 8],
        [0, 11],
      ];
      const expected = Range([0, 8], [0, 11]);
      assert.ok(isEqual(buffer.findInRangeSync(/abc/, range), expected));
      assert.ok(isEqual(buffer.findAllInRangeSync(/abc/g, range), [expected]));
      assert.ok(isEqual(await buffer.findInRange(/abc/, range), expected));
      assert.ok(isEqual(await buffer.findAllInRange(/abc/g, range), [expected]));
      assert.equal(buffer.findInRangeSync(/def/, range), null);
      assert.ok(isEqual(await buffer.findAllInRange(/def/g, range), []));
    });

    it("resolves fuzzy matches within an array of point-compatible positions", async function () {
      buffer = new TextBuffer("ghi def ghi");
      const results = await buffer.findWordsWithSubsequenceInRange("ghi", "", 10, [
        Point(0, 8),
        Point(0, 11),
      ]);
      assert.equal(results.length, 1);
      assert.equal(results[0].word, "ghi");
      assert.equal(results[0].positions.length, 1);
    });
  });

  describe("::findAndMarkAllInRangeSync marker exclusivity", function () {
    for (const options of [
      {},
      { invalidate: "inside" },
      { exclusive: true },
      { invalidate: "inside", exclusive: false },
      { invalidate: "touch", exclusive: false },
    ]) {
      it(`uses consistent reported and indexed exclusivity for ${JSON.stringify(options)}`, function () {
        buffer = new TextBuffer(" abc ");
        const layer = buffer.addMarkerLayer();
        const [marker] = buffer.findAndMarkAllInRangeSync(
          layer,
          /abc/g,
          buffer.getRange(),
          options,
        );
        const exclusive = options.exclusive ?? options.invalidate === "inside";
        assert.equal(marker.isExclusive(), exclusive);

        buffer.insert([0, 1], "x");
        assert.ok(isEqual(marker.getRange(), Range([0, exclusive ? 2 : 1], [0, 5])));
        buffer.insert([0, 5], "y");
        assert.ok(
          isEqual(marker.getRange(), Range([0, exclusive ? 2 : 1], [0, exclusive ? 5 : 6])),
        );
      });
    }
  });

  describe("::findAndMarkAllInRangeSync(markerLayer, regex, range, options)", () => {
    it("populates the marker index with the matching ranges", function () {
      buffer = new TextBuffer("abc def\nghi jkl\n");
      const layer = buffer.addMarkerLayer();
      let markers = buffer.findAndMarkAllInRangeSync(
        layer,
        /\w+/g,
        [
          [0, 1],
          [1, 6],
        ],
        { invalidate: "inside" },
      );
      assert.ok(
        isEqual(
          markers.map((marker) => marker.getRange()),
          [
            [
              [0, 1],
              [0, 3],
            ],
            [
              [0, 4],
              [0, 7],
            ],
            [
              [1, 0],
              [1, 3],
            ],
            [
              [1, 4],
              [1, 6],
            ],
          ],
        ),
      );
      assert.equal(markers[0].getInvalidationStrategy(), "inside");
      assert.equal(markers[0].isExclusive(), true);

      markers = buffer.findAndMarkAllInRangeSync(
        layer,
        /abc/g,
        [
          [0, 0],
          [1, 0],
        ],
        { invalidate: "touch" },
      );
      assert.ok(
        isEqual(
          markers.map((marker) => marker.getRange()),
          [
            [
              [0, 0],
              [0, 3],
            ],
          ],
        ),
      );
      assert.equal(markers[0].getInvalidationStrategy(), "touch");
      assert.equal(markers[0].isExclusive(), false);
    });
  });

  describe("::findWordsWithSubsequence and ::findWordsWithSubsequenceInRange", function () {
    it("resolves with all words matching the given query", async () => {
      buffer = new TextBuffer("banana bandana ban_ana bandaid band bNa\nbanana");
      const results = await buffer.findWordsWithSubsequence("bna", "_", 4);

      const expected = [
        {
          score: 29,
          matchIndices: [0, 1, 2],
          positions: [{ row: 0, column: 36 }],
          word: "bNa",
        },
        {
          score: 16,
          matchIndices: [0, 2, 4],
          positions: [{ row: 0, column: 15 }],
          word: "ban_ana",
        },
        {
          score: 12,
          matchIndices: [0, 2, 3],
          positions: [
            { row: 0, column: 0 },
            { row: 1, column: 0 },
          ],
          word: "banana",
        },
        {
          score: 7,
          matchIndices: [0, 5, 6],
          positions: [{ row: 0, column: 7 }],
          word: "bandana",
        },
      ];
      // JSON serialization doesn't work properly with `SubsequenceMatch`
      // results, so we use another strategy to test deep equality.
      for (var i in results) {
        var result = results[i];
        for (var value = 0; value < result.length; value++) {
          var prop = result[value];
          assert.deepEqual(value, expected[i][prop]);
        }
      }
    });

    it("resolves with all words matching the given query and range", async () => {
      const range = { start: { column: 0, row: 0 }, end: { column: 22, row: 0 } };
      buffer = new TextBuffer("banana bandana ban_ana bandaid band bNa\nbanana");
      const results = await buffer.findWordsWithSubsequenceInRange("bna", "_", 3, range);

      const expected = [
        {
          score: 16,
          matchIndices: [0, 2, 4],
          positions: [{ row: 0, column: 15 }],
          word: "ban_ana",
        },
        {
          score: 12,
          matchIndices: [0, 2, 3],
          positions: [{ row: 0, column: 0 }],
          word: "banana",
        },
        {
          score: 7,
          matchIndices: [0, 5, 6],
          positions: [{ row: 0, column: 7 }],
          word: "bandana",
        },
      ];
      // JSON serialization doesn't work properly with `SubsequenceMatch`
      // results, so we use another strategy to test deep equality.
      for (var i in results) {
        var result = results[i];
        for (var value = 0; value < result.length; value++) {
          var prop = result[value];
          assert.deepEqual(value, expected[i][prop]);
        }
      }
    });
  });

  describe("::backwardsScanInRange(range, regex, fn)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe("when given a regex with no global flag", () => {
      it("calls the iterator with the last match for the given regex in the given range", function () {
        const matches = [];
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/,
          [
            [4, 0],
            [6, 44],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.ok(
          isEqual(ranges[0], [
            [6, 34],
            [6, 41],
          ]),
        );
      });
    });

    describe("when given a regex with a global flag", () => {
      it("calls the iterator with each match for the given regex in the given range, starting with the last match", function () {
        const matches = [];
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 3);
        assert.equal(ranges.length, 3);

        assert.equal(matches[0][0], "current");
        assert.equal(matches[0][1], "rr");
        assert.ok(
          isEqual(ranges[0], [
            [6, 34],
            [6, 41],
          ]),
        );

        assert.equal(matches[1][0], "current");
        assert.equal(matches[1][1], "rr");
        assert.ok(
          isEqual(ranges[1], [
            [6, 6],
            [6, 13],
          ]),
        );

        assert.equal(matches[2][0], "current");
        assert.equal(matches[2][1], "rr");
        assert.ok(
          isEqual(ranges[2], [
            [5, 6],
            [5, 13],
          ]),
        );
      });
    });

    describe("when the last regex match starts at the beginning of the range", () => {
      it("calls the iterator with the match", function () {
        let matches = [];
        let ranges = [];
        buffer.scanInRange(
          /quick/g,
          [
            [0, 4],
            [2, 0],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "quick");
        assert.ok(
          isEqual(ranges[0], [
            [0, 4],
            [0, 9],
          ]),
        );

        matches = [];
        ranges = [];
        buffer.scanInRange(
          /^/,
          [
            [0, 0],
            [2, 0],
          ],
          function ({ match, range }) {
            matches.push(match);
            ranges.push(range);
          },
        );

        assert.equal(matches.length, 1);
        assert.equal(ranges.length, 1);

        assert.equal(matches[0][0], "");
        assert.ok(
          isEqual(ranges[0], [
            [0, 0],
            [0, 0],
          ]),
        );
      });
    });

    describe("when the first regex match exceeds the end of the range", function () {
      describe("when the portion of the match within the range also matches the regex", () => {
        it("calls the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.backwardsScanInRange(
            /cu(r*)/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 2);
          assert.equal(ranges.length, 2);

          assert.equal(matches[0][0], "cur");
          assert.equal(matches[0][1], "r");
          assert.ok(
            isEqual(ranges[0], [
              [6, 6],
              [6, 9],
            ]),
          );

          assert.equal(matches[1][0], "curr");
          assert.equal(matches[1][1], "rr");
          assert.ok(
            isEqual(ranges[1], [
              [5, 6],
              [5, 10],
            ]),
          );
        });
      });

      describe("when the portion of the match within the range does not matches the regex", () => {
        it("does not call the iterator with the truncated match", function () {
          const matches = [];
          const ranges = [];
          buffer.backwardsScanInRange(
            /cu(r*)e/g,
            [
              [4, 0],
              [6, 9],
            ],
            function ({ match, range }) {
              matches.push(match);
              ranges.push(range);
            },
          );

          assert.equal(matches.length, 1);
          assert.equal(ranges.length, 1);

          assert.equal(matches[0][0], "curre");
          assert.equal(matches[0][1], "rr");
          assert.ok(
            isEqual(ranges[0], [
              [5, 6],
              [5, 11],
            ]),
          );
        });
      });
    });

    describe("when the iterator calls the 'replace' control function with a replacement string", () => {
      it("replaces each occurrence of the regex match with the string", function () {
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, replace }) {
            ranges.push(range);
            if (!range.start.isEqual([6, 6])) {
              replace("foo");
            }
          },
        );

        assert.ok(
          isEqual(ranges[0], [
            [6, 34],
            [6, 41],
          ]),
        );
        assert.ok(
          isEqual(ranges[1], [
            [6, 6],
            [6, 13],
          ]),
        );
        assert.ok(
          isEqual(ranges[2], [
            [5, 6],
            [5, 13],
          ]),
        );

        assert.equal(buffer.lineForRow(5), "      foo = items.shift();");
        assert.equal(
          buffer.lineForRow(6),
          "      current < pivot ? left.push(foo) : right.push(current);",
        );
      });
    });

    describe("when the iterator calls the 'stop' control function", () => {
      it("stops the traversal", function () {
        const ranges = [];
        buffer.backwardsScanInRange(
          /cu(rr)ent/g,
          [
            [4, 0],
            [6, 59],
          ],
          function ({ range, stop }) {
            ranges.push(range);
            if (ranges.length === 2) {
              stop();
            }
          },
        );

        assert.equal(ranges.length, 2);
        assert.ok(
          isEqual(ranges[0], [
            [6, 34],
            [6, 41],
          ]),
        );
        assert.ok(
          isEqual(ranges[1], [
            [6, 6],
            [6, 13],
          ]),
        );
      });
    });

    describe("when called with a random range", () => {
      it("returns the same results as ::scanInRange, but in the opposite order", () => {
        for (let i = 1; i < 50; i++) {
          var seed = Date.now();
          var random = createRandom(seed);

          buffer.backwardsScanChunkSize = random.intBetween(1, 80);

          var [startRow, endRow] = [
            random(buffer.getLineCount()),
            random(buffer.getLineCount()),
          ].sort();
          var startColumn = random(buffer.lineForRow(startRow).length);
          var endColumn = random(buffer.lineForRow(endRow).length);
          var range = [
            [startRow, startColumn],
            [endRow, endColumn],
          ];

          var regex = [/\w/g, /\w{2}/g, /\w{3}/g, /.{5}/g][random(4)];

          if (random(2) > 0) {
            var forwardRanges = [];
            var backwardRanges = [];
            var forwardMatches = [];
            var backwardMatches = [];

            buffer.scanInRange(regex, range, function ({ range, matchText }) {
              forwardMatches.push(matchText);
              forwardRanges.push(range);
            });

            buffer.backwardsScanInRange(regex, range, function ({ range, matchText }) {
              backwardMatches.unshift(matchText);
              backwardRanges.unshift(range);
            });

            assert.ok(isEqual(backwardRanges, forwardRanges), `Seed: ${seed}`);
            assert.deepEqual(backwardMatches, forwardMatches, `Seed: ${seed}`);
          } else {
            var referenceBuffer = new TextBuffer({ text: buffer.getText() });
            referenceBuffer.scanInRange(regex, range, ({ matchText, replace }) =>
              replace(matchText + "."),
            );

            buffer.backwardsScanInRange(regex, range, ({ matchText, replace }) =>
              replace(matchText + "."),
            );

            assert.equal(buffer.getText(), referenceBuffer.getText(), `Seed: ${seed}`);
          }
        }
      });
    });

    it("does not return empty matches at the end of the range", function () {
      const ranges = [];

      buffer.backwardsScanInRange(
        /[ ]*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /[ ]*/m,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /\s*/gm,
        [
          [1, 0],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [1, 0],
            [1, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /\s*/m,
        [
          [0, 29],
          [1, 2],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [0, 29],
            [1, 2],
          ],
        ]),
      );
    });

    it("allows empty matches at the end of a range, when the range ends at column 0", function () {
      const ranges = [];
      buffer.backwardsScanInRange(
        /^[ ]*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
          [
            [9, 0],
            [9, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^[ ]*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^\s*/gm,
        [
          [9, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
          [
            [9, 0],
            [9, 2],
          ],
        ]),
      );

      ranges.length = 0;
      buffer.backwardsScanInRange(
        /^\s*/gm,
        [
          [10, 0],
          [10, 0],
        ],
        ({ range }) => ranges.push(range),
      );
      assert.ok(
        isEqual(ranges, [
          [
            [10, 0],
            [10, 0],
          ],
        ]),
      );
    });
  });

  describe("::characterIndexForPosition(position) on a loaded buffer", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns the total number of characters that precede the given position", function () {
      assert.equal(buffer.characterIndexForPosition([0, 0]), 0);
      assert.equal(buffer.characterIndexForPosition([0, 1]), 1);
      assert.equal(buffer.characterIndexForPosition([0, 29]), 29);
      assert.equal(buffer.characterIndexForPosition([1, 0]), 30);
      assert.equal(buffer.characterIndexForPosition([2, 0]), 61);
      assert.equal(buffer.characterIndexForPosition([12, 2]), 408);
      assert.equal(buffer.characterIndexForPosition([Infinity]), 408);
    });

    describe("when the buffer contains crlf line endings", () => {
      it("returns the total number of characters that precede the given position", function () {
        buffer.setText("line1\r\nline2\nline3\r\nline4");
        assert.equal(buffer.characterIndexForPosition([1]), 7);
        assert.equal(buffer.characterIndexForPosition([2]), 13);
        assert.equal(buffer.characterIndexForPosition([3]), 20);
      });
    });
  });

  describe("::positionForCharacterIndex(position)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns the position based on character index", function () {
      assert.ok(isEqual(buffer.positionForCharacterIndex(0), [0, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(1), [0, 1]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(29), [0, 29]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(30), [1, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(61), [2, 0]));
      assert.ok(isEqual(buffer.positionForCharacterIndex(408), [12, 2]));
    });

    describe("when the buffer contains crlf line endings", () => {
      it("returns the position based on character index", function () {
        buffer.setText("line1\r\nline2\nline3\r\nline4");
        assert.ok(isEqual(buffer.positionForCharacterIndex(7), [1, 0]));
        assert.ok(isEqual(buffer.positionForCharacterIndex(13), [2, 0]));
        assert.ok(isEqual(buffer.positionForCharacterIndex(20), [3, 0]));
      });
    });
  });

  describe("::isEmpty()", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("returns true for an empty buffer", function () {
      buffer.setText("");
      assert.ok(buffer.isEmpty());
    });

    it("returns false for a non-empty buffer", function () {
      buffer.setText("a");
      assert.ok(!buffer.isEmpty());
      buffer.setText("a\nb\nc");
      assert.ok(!buffer.isEmpty());
      buffer.setText("\n");
      assert.ok(!buffer.isEmpty());
    });
  });

  describe("::hasAstral()", function () {
    it("returns true for buffers containing surrogate pairs", () => {
      return assert.ok(new TextBuffer("hooray 😄").hasAstral());
    });

    it("returns false for buffers that do not contain surrogate pairs", () => {
      return assert.ok(!new TextBuffer("nope").hasAstral());
    });
  });

  describe("::onWillChange(callback)", () => {
    it("notifies observers before a transaction, an undo or a redo", function () {
      let changeCount = 0;
      let expectedText = "";

      buffer = new TextBuffer();
      const checkpoint = buffer.createCheckpoint();

      buffer.onWillChange(function (_change) {
        assert.equal(buffer.getText(), expectedText);
        changeCount++;
      });

      buffer.append("a");
      assert.equal(changeCount, 1);
      expectedText = "a";

      buffer.transact(function () {
        buffer.append("b");
        buffer.append("c");
      });
      assert.equal(changeCount, 2);
      expectedText = "abc";

      // Empty transactions do not cause onWillChange listeners to be called
      buffer.transact(function () {});
      assert.equal(changeCount, 2);

      buffer.undo();
      assert.equal(changeCount, 3);
      expectedText = "a";

      buffer.redo();
      assert.equal(changeCount, 4);
      expectedText = "abc";

      buffer.revertToCheckpoint(checkpoint);
      assert.equal(changeCount, 5);
    });
  });

  describe("::onDidChange(callback)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("notifies observers after a transaction, an undo or a redo", function () {
      let textChanges = [];
      buffer.onDidChange(({ changes }) => textChanges.push(...(changes || [])));

      buffer.insert([0, 0], "abc");
      buffer.delete([
        [0, 0],
        [0, 1],
      ]);

      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [0, 0],
            [0, 0],
          ],
          newRange: [
            [0, 0],
            [0, 3],
          ],
          oldText: "",
          newText: "abc",
        },
        {
          oldRange: [
            [0, 0],
            [0, 1],
          ],
          newRange: [
            [0, 0],
            [0, 0],
          ],
          oldText: "a",
          newText: "",
        },
      ]);

      textChanges = [];
      buffer.transact(function () {
        buffer.insert([1, 0], "v");
        buffer.insert([1, 1], "x");
        buffer.insert([1, 2], "y");
        buffer.insert([2, 3], "zw");
        buffer.delete([
          [2, 3],
          [2, 4],
        ]);
      });

      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 0],
          ],
          newRange: [
            [1, 0],
            [1, 3],
          ],
          oldText: "",
          newText: "vxy",
        },
        {
          oldRange: [
            [2, 3],
            [2, 3],
          ],
          newRange: [
            [2, 3],
            [2, 4],
          ],
          oldText: "",
          newText: "w",
        },
      ]);

      textChanges = [];
      buffer.undo();
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 3],
          ],
          newRange: [
            [1, 0],
            [1, 0],
          ],
          oldText: "vxy",
          newText: "",
        },
        {
          oldRange: [
            [2, 3],
            [2, 4],
          ],
          newRange: [
            [2, 3],
            [2, 3],
          ],
          oldText: "w",
          newText: "",
        },
      ]);

      textChanges = [];
      buffer.redo();
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [1, 0],
            [1, 0],
          ],
          newRange: [
            [1, 0],
            [1, 3],
          ],
          oldText: "",
          newText: "vxy",
        },
        {
          oldRange: [
            [2, 3],
            [2, 3],
          ],
          newRange: [
            [2, 3],
            [2, 4],
          ],
          oldText: "",
          newText: "w",
        },
      ]);

      textChanges = [];
      buffer.transact(() => buffer.transact(() => buffer.insert([0, 0], "j")));

      // we emit only one event for nested transactions
      assertChangesEqual(textChanges, [
        {
          oldRange: [
            [0, 0],
            [0, 0],
          ],
          newRange: [
            [0, 0],
            [0, 1],
          ],
          oldText: "",
          newText: "j",
        },
      ]);
    });

    it("doesn't notify observers after an empty transaction", function (t) {
      const didChangeTextSpy = t.mock.fn();
      buffer.onDidChange(didChangeTextSpy);
      buffer.transact(function () {});
      assert.equal(didChangeTextSpy.mock.callCount(), 0);
    });

    it("doesn't throw an error when clearing the undo stack within a transaction", function (t) {
      let didChangeTextSpy;
      buffer.onDidChange((didChangeTextSpy = t.mock.fn()));
      assert.doesNotThrow(() => buffer.transact(() => buffer.clearUndoStack()));
      assert.equal(didChangeTextSpy.mock.callCount(), 0);
    });
  });

  describe("::onDidStopChanging(callback)", function () {
    let delay, didStopChangingCallback;

    const wait = (milliseconds, callback) => setTimeout(callback, milliseconds);

    beforeEach(function (t) {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
      delay = buffer.stoppedChangingDelay;
      didStopChangingCallback = t.mock.fn();
      buffer.onDidStopChanging(didStopChangingCallback);
    });

    it("notifies observers after a delay passes following changes", async () => {
      const finished = Promise.withResolvers();

      buffer.insert([0, 0], "a");
      assert.equal(didStopChangingCallback.mock.callCount(), 0);

      wait(delay / 2, function () {
        buffer.transact(() =>
          buffer.transact(function () {
            buffer.insert([0, 0], "b");
            buffer.insert([1, 0], "c");
            buffer.insert([1, 1], "d");
          }),
        );
        assert.equal(didStopChangingCallback.mock.callCount(), 0);

        wait(delay / 2, function () {
          assert.equal(didStopChangingCallback.mock.callCount(), 0);

          wait(delay, function () {
            assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
            assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
              {
                oldRange: [
                  [0, 0],
                  [0, 0],
                ],
                newRange: [
                  [0, 0],
                  [0, 2],
                ],
                oldText: "",
                newText: "ba",
              },
              {
                oldRange: [
                  [1, 0],
                  [1, 0],
                ],
                newRange: [
                  [1, 0],
                  [1, 2],
                ],
                oldText: "",
                newText: "cd",
              },
            ]);

            didStopChangingCallback.mock.resetCalls();
            buffer.undo();
            buffer.undo();
            wait(delay * 2, function () {
              assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
              assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
                {
                  oldRange: [
                    [0, 0],
                    [0, 2],
                  ],
                  newRange: [
                    [0, 0],
                    [0, 0],
                  ],
                  oldText: "ba",
                  newText: "",
                },
                {
                  oldRange: [
                    [1, 0],
                    [1, 2],
                  ],
                  newRange: [
                    [1, 0],
                    [1, 0],
                  ],
                  oldText: "cd",
                  newText: "",
                },
              ]);
              finished.resolve();
            });
          });
        });
      });

      await finished.promise;
    });

    it("provides the correct changes when the buffer is mutated in the onDidChange callback", async () => {
      const finished = Promise.withResolvers();

      buffer.onDidChange(function ({ changes }) {
        switch (changes[0].newText) {
          case "a":
            buffer.insert(changes[0].newRange.end, "b");
            break;
          case "b":
            buffer.insert(changes[0].newRange.end, "c");
            break;
          case "c":
            buffer.insert(changes[0].newRange.end, "d");
            break;
        }
      });

      buffer.insert([0, 0], "a");

      wait(delay * 2, function () {
        assert.notEqual(didStopChangingCallback.mock.callCount(), 0);
        assertChangesEqual(didStopChangingCallback.mock.calls.at(-1).arguments[0].changes, [
          {
            oldRange: [
              [0, 0],
              [0, 0],
            ],
            newRange: [
              [0, 0],
              [0, 4],
            ],
            oldText: "",
            newText: "abcd",
          },
        ]);
        finished.resolve();
      });

      await finished.promise;
    });
  });

  describe("::append(text)", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    it("adds text to the end of the buffer", function () {
      buffer.setText("");
      buffer.append("a");
      assert.equal(buffer.getText(), "a");
      buffer.append("b\nc");
      assert.equal(buffer.getText(), "ab\nc");
    });
  });

  describe("::setLanguageMode", function () {
    it("destroys the previous language mode", function () {
      buffer = new TextBuffer();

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

    it("notifies ::onDidChangeLanguageMode observers when the language mode changes", function () {
      buffer = new TextBuffer();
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

  describe("line ending support", function () {
    beforeEach(function () {
      const filePath = require.resolve("../../spec/fixtures/sample.js");
      buffer = loadBufferSync(filePath);
    });

    describe(".getText()", () => {
      it("returns the text with the corrent line endings for each row", function () {
        buffer.setText("a\r\nb\nc");
        assert.equal(buffer.getText(), "a\r\nb\nc");
        buffer.setText("a\r\nb\nc\n");
        assert.equal(buffer.getText(), "a\r\nb\nc\n");
      });
    });

    describe("when editing a line", () => {
      it("preserves the existing line ending", function () {
        buffer.setText("a\r\nb\nc");
        buffer.insert([0, 1], "1");
        assert.equal(buffer.getText(), "a1\r\nb\nc");
      });
    });

    describe("when inserting text with multiple lines", function () {
      describe("when the current line has a line ending", () => {
        it("uses the same line ending as the line where the text is inserted", function () {
          buffer.setText("a\r\n");
          buffer.insert([0, 1], "hello\n1\n\n2");
          assert.equal(buffer.getText(), "ahello\r\n1\r\n\r\n2\r\n");
        });
      });

      describe("when the current line has no line ending (because it's the last line of the buffer)", function () {
        describe("when the buffer contains only a single line", () => {
          it("honors the line endings in the inserted text", function () {
            buffer.setText("initialtext");
            buffer.append("hello\n1\r\n2\n");
            assert.equal(buffer.getText(), "initialtexthello\n1\r\n2\n");
          });
        });

        describe("when the buffer contains a preceding line", () => {
          it("uses the line ending of the preceding line", function () {
            buffer.setText("\ninitialtext");
            buffer.append("hello\n1\r\n2\n");
            assert.equal(buffer.getText(), "\ninitialtexthello\n1\n2\n");
          });
        });
      });
    });

    describe("::setPreferredLineEnding(lineEnding)", function () {
      it("uses the given line ending when normalizing, rather than inferring one from the surrounding text", function () {
        buffer = new TextBuffer({ text: "a \r\n" });

        assert.equal(buffer.getPreferredLineEnding(), null);
        buffer.append(" b \n");
        assert.equal(buffer.getText(), "a \r\n b \r\n");

        buffer.setPreferredLineEnding("\n");
        assert.equal(buffer.getPreferredLineEnding(), "\n");
        buffer.append(" c \n");
        assert.equal(buffer.getText(), "a \r\n b \r\n c \n");

        buffer.setPreferredLineEnding(null);
        buffer.append(" d \r\n");
        assert.equal(buffer.getText(), "a \r\n b \r\n c \n d \n");
      });

      it("persists across serialization and deserialization", async () => {
        const bufferA = new TextBuffer();
        bufferA.setPreferredLineEnding("\r\n");

        const bufferB = await deserializeBuffer(bufferA.serialize());

        assert.equal(bufferB.getPreferredLineEnding(), "\r\n");
      });
    });
  });
});

describe("when a buffer is already open", () => {
  const filePath = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "sample.js",
  );
  let buffer;
  beforeEach(() => {
    buffer = new TextBuffer();
  });
  afterEach(() => {
    return buffer.destroy();
  });

  it("replaces foo( with bar( using /\bfoo\\(\b/gim", () => {
    buffer.setPath(filePath);
    buffer.setText("foo(x)");
    buffer.replace(/\bfoo\(\b/gim, "bar(");

    assert.equal(buffer.getText(), "bar(x)");
  });

  describe("Texts should be replaced properly with strings containing literals when using the regex option", () => {
    it("replaces tstat_fvars()->curr_setpoint[HEAT_EN] with tstat_set_curr_setpoint($1, $2);", () => {
      buffer.setPath(filePath);
      buffer.setText("tstat_fvars()->curr_setpoint[HEAT_EN] = new_tptr->heat_limit;");
      buffer.replace(
        /tstat_fvars\(\)->curr_setpoint\[(.+?)\] = (.+?);/,
        "tstat_set_curr_setpoint($1, $2);",
      );

      assert.equal(buffer.getText(), "tstat_set_curr_setpoint(HEAT_EN, new_tptr->heat_limit);");
    });

    it("leaves unrelated text unchanged", () => {
      buffer.setText("example/project-name");
      buffer.replace(/\.(example)\./, "$1");

      assert.equal(buffer.getText(), "example/project-name");
    });
  });
});

function assertChangesEqual(actualChanges, expectedChanges) {
  assert.equal(actualChanges.length, expectedChanges.length);
  for (let i = 0; i < actualChanges.length; i++) {
    var actualChange = actualChanges[i];
    var expectedChange = expectedChanges[i];
    assert.ok(isEqual(actualChange.oldRange, expectedChange.oldRange));
    assert.ok(isEqual(actualChange.newRange, expectedChange.newRange));
    assert.deepEqual(actualChange.oldText, expectedChange.oldText);
    assert.deepEqual(actualChange.newText, expectedChange.newText);
  }
}
