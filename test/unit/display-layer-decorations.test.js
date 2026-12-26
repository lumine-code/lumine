const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/buffer/text-buffer");
const { createBuffer } = require("../helpers/text-buffer");
const Point = require("../../src/text/point");
const Range = require("../../src/text/range");
const TestLanguageMode = require("../../spec/text-buffer-helpers/test-language-mode");
const { Emitter } = require("@lumine-code/event-kit");
const { expectTokenBoundaries } = require("../helpers/display-layer");

describe("DisplayLayer", () => {
  describe("text decorations", () => {
    it("exposes open and close tags from the language mode in the token iterator", (t) => {
      const buffer = createBuffer(t, {
        text: "abcde\nfghij\nklmno",
      });

      const displayLayer = buffer.addDisplayLayer();

      buffer.setLanguageMode(
        new TestLanguageMode([
          [
            "aa",
            [
              [0, 1],
              [0, 4],
            ],
          ],
          [
            "ab",
            [
              [0, 2],
              [1, 2],
            ],
          ],
          [
            "ac",
            [
              [0, 3],
              [1, 2],
            ],
          ],
          [
            "ad",
            [
              [1, 3],
              [2, 0],
            ],
          ],
          [
            "ae",
            [
              [2, 3],
              [2, 5],
            ],
          ],
        ]),
      );

      expectTokenBoundaries(displayLayer, [
        { text: "a", close: [], open: [] },
        { text: "b", close: [], open: ["aa"] },
        { text: "c", close: [], open: ["ab"] },
        { text: "d", close: [], open: ["ac"] },
        { text: "e", close: ["ac", "ab", "aa"], open: ["ab", "ac"] },
        { text: "", close: ["ac", "ab"], open: [] },
        { text: "fg", close: [], open: ["ab", "ac"] },
        { text: "h", close: ["ac", "ab"], open: [] },
        { text: "ij", close: [], open: ["ad"] },
        { text: "", close: ["ad"], open: [] },
        { text: "klm", close: [], open: [] },
        { text: "no", close: [], open: ["ae"] },
        { text: "", close: ["ae"], open: [] },
      ]);
    });

    it("includes EOL characters within containing decoration tags", function (t) {
      const buffer = createBuffer(t, {
        text: [
          "", // empty line
          "1",
          "  ", // whitespace-only line
          "", // trailing empty line
        ].join("\n"),
      });

      const displayLayer = buffer.addDisplayLayer({
        invisibles: { eol: "¬" },
      });

      assert.ok(isEqual(displayLayer.getText().split("\n"), ["¬", "1¬", "  ¬", ""]));

      buffer.setLanguageMode(
        new TestLanguageMode([
          [
            "a",
            [
              [0, 0],
              [4, 0],
            ],
          ],
        ]),
      );

      expectTokenBoundaries(displayLayer, [
        { text: "¬", close: [], open: ["a", "invisible-character eol"] },
        { text: "", close: ["invisible-character eol", "a"], open: [] },
        { text: "1", close: [], open: ["a"] },
        { text: "¬", close: [], open: ["invisible-character eol"] },
        { text: "", close: ["invisible-character eol", "a"], open: [] },
        { text: "  ", close: [], open: ["a", "trailing-whitespace"] },
        {
          text: "¬",
          close: ["trailing-whitespace"],
          open: ["invisible-character eol"],
        },
        { text: "", close: ["invisible-character eol", "a"], open: [] },
        { text: "", close: [], open: [] },
      ]);
    });

    it("truncates decoration tags at fold boundaries", (t) => {
      const buffer = createBuffer(t, {
        text: "abcde\nfghij\nklmno",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 3],
        [2, 2],
      ]);

      buffer.setLanguageMode(
        new TestLanguageMode([
          [
            "preceding-fold",
            [
              [0, 1],
              [0, 2],
            ],
          ],
          [
            "ending-at-fold-start",
            [
              [0, 1],
              [0, 3],
            ],
          ],
          [
            "overlapping-fold-start",
            [
              [0, 1],
              [1, 1],
            ],
          ],
          [
            "inside-fold",
            [
              [0, 4],
              [1, 4],
            ],
          ],
          [
            "overlapping-fold-end",
            [
              [1, 4],
              [2, 4],
            ],
          ],
          [
            "starting-at-fold-end",
            [
              [2, 2],
              [2, 4],
            ],
          ],
          [
            "following-fold",
            [
              [2, 4],
              [2, 5],
            ],
          ],
          [
            "surrounding-fold",
            [
              [0, 1],
              [2, 5],
            ],
          ],
        ]),
      );

      expectTokenBoundaries(displayLayer, [
        {
          text: "a",
          close: [],
          open: [],
        },
        {
          text: "b",
          close: [],
          open: [
            "surrounding-fold",
            "overlapping-fold-start",
            "ending-at-fold-start",
            "preceding-fold",
          ],
        },
        {
          text: "c",
          close: ["preceding-fold"],
          open: [],
        },
        {
          text: "⋯",
          close: ["ending-at-fold-start", "overlapping-fold-start", "surrounding-fold"],
          open: ["fold-marker"],
        },
        {
          text: "mn",
          close: ["fold-marker"],
          open: ["surrounding-fold", "overlapping-fold-end", "starting-at-fold-end"],
        },
        {
          text: "o",
          close: ["starting-at-fold-end", "overlapping-fold-end"],
          open: ["following-fold"],
        },
        {
          text: "",
          close: ["following-fold", "surrounding-fold"],
          open: [],
        },
      ]);
    });

    it("skips close tags with no matching open tag", (t) => {
      const buffer = createBuffer(t, {
        text: "abcde",
      });

      const displayLayer = buffer.addDisplayLayer();

      const boundaries = [
        {
          position: Point(0, 0),
          closeScopeIds: [],
          openScopeIds: [1, 3],
        },
        {
          position: Point(0, 2),
          closeScopeIds: [5],
          openScopeIds: [],
        },
      ];

      const iterator = {
        getOpenScopeIds() {
          return boundaries[0].openScopeIds;
        },

        getCloseScopeIds() {
          return boundaries[0].closeScopeIds;
        },

        getPosition() {
          return (boundaries[0] && boundaries[0].position) || Point.INFINITY;
        },

        moveToSuccessor() {
          return boundaries.shift();
        },

        seek() {
          return [];
        },
      };

      buffer.setLanguageMode({
        buildHighlightIterator() {
          return iterator;
        },

        onDidChangeHighlighting() {
          return { dispose() {} };
        },
      });

      assert.ok(
        isEqual(displayLayer.getScreenLines(0, 1)[0].tags, [-1, -3, 2, -4, -2, -1, -3, 3, -4, -2]),
      );
    });

    it("emits update events from the display layer when the language mode's highlighting changes", (t) => {
      const buffer = createBuffer(t, {
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [1, 3],
        [2, 0],
      ]);
      const languageMode = new TestLanguageMode([]);
      buffer.setLanguageMode(languageMode);
      const allChanges = [];

      displayLayer.onDidChange((changes) => allChanges.push(...changes));

      languageMode.emitHighlightingChangeEvent([
        [2, 1],
        [3, 2],
      ]);

      assert.ok(
        isEqual(allChanges, [
          {
            oldRange: Range(Point(1, 0), Point(3, 0)),
            newRange: Range(Point(1, 0), Point(3, 0)),
            origin: "highlight",
          },
        ]),
      );
    });

    for (const folded of [false, true]) {
      it(`only invalidates indexed highlighting in a wrapped buffer (folded=${folded})`, () => {
        const buffer = new TextBuffer({ text: "aaaa\nbbbb\ncccc\ndddd\neeee\nffff\ngggg" });
        const layer = buffer.addDisplayLayer({ softWrapColumn: 2 });
        if (folded) layer.foldBufferRange(Range(Point(1, 1), Point(2, 1)));
        const mode = new TestLanguageMode([]);
        buffer.setLanguageMode(mode);
        layer.populateSpatialIndexIfNeeded(3, Infinity);
        assert.equal(layer.indexedBufferRowCount, 3);

        const firstChangedRow = layer.translateBufferPosition(Point(1, 0)).row;
        const indexedScreenRows = layer.screenLineLengths.length;
        const ids = () => layer.getScreenLines(0, indexedScreenRows).map((line) => line.id);
        const before = ids();
        const changes = [];
        layer.onDidChange((updates) => changes.push(...updates));

        mode.emitHighlightingChangeEvent(Range(Point(5, 0), Point(6, 1)));
        assert.equal(layer.indexedBufferRowCount, 3);
        assert.ok(isEqual(changes, []));
        assert.ok(isEqual(ids(), before));

        mode.emitHighlightingChangeEvent(Range(Point(1, 0), Point(6, 1)));
        assert.equal(layer.indexedBufferRowCount, 3);
        const affected = Range(Point(firstChangedRow, 0), Point(indexedScreenRows, 0));
        assert.ok(
          isEqual(changes, [{ oldRange: affected, newRange: affected, origin: "highlight" }]),
        );
        const after = ids();
        assert.ok(isEqual(after.slice(0, firstChangedRow), before.slice(0, firstChangedRow)));
        assert.notDeepEqual(after.slice(firstChangedRow), before.slice(firstChangedRow));
        buffer.destroy();
      });
    }

    it("gracefully handles the text decoration iterator reporting decoration boundaries beyond the end of a line", (t) => {
      const buffer = createBuffer(t, {
        text: "abc\ndef",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 2,
      });

      const languageMode = new TestLanguageMode([
        [
          "a",
          [
            [0, 1],
            [0, 10],
          ],
        ],
        [
          "b",
          [
            [0, 10],
            [1, 5],
          ],
        ],
      ]);
      buffer.setLanguageMode(languageMode);
      expectTokenBoundaries(displayLayer, [
        {
          text: "a",
          close: [],
          open: [],
        },
        {
          text: "bc",
          close: [],
          open: ["a"],
        },
        {
          text: "",
          close: ["a"],
          open: [],
        },
        {
          text: "def",
          close: [],
          open: ["b"],
        },
        {
          text: "",
          close: ["b"],
          open: [],
        },
      ]);
    });

    describe("when the language mode emits `onDidChangeHighlighting` events inside `buildHighlightIterator`", () => {
      it("maintains a stable set of screen line ids unless the buffer changes (regression)", (t) => {
        const buffer = createBuffer(t, {
          text: "abc\ndefg",
        });
        const seekCalls = [];

        buffer.setLanguageMode({
          emitter: new Emitter(),

          bufferDidChange() {
            this.didChange = true;
          },

          bufferDidFinishTransaction() {},

          onDidChangeHighlighting(callback) {
            return this.emitter.on("did-change-highlighting", callback);
          },

          buildHighlightIterator() {
            if (this.didChange) {
              this.emitter.emit("did-change-highlighting", Range(Point(0, 0), Point(0, 0)));
              this.didChange = false;
            }

            return {
              seek(position, endRow) {
                seekCalls.push({ start: Point(position.row, position.column), endRow });
                return [];
              },
              getOpenScopeIds() {
                return [];
              },
              getCloseScopeIds() {
                return [];
              },
              getPosition() {
                return Point.INFINITY;
              },
            };
          },
        });

        const displayLayer = buffer.addDisplayLayer();
        displayLayer.getScreenLines();

        buffer.insert([1, 4], "h");
        seekCalls.length = 0;
        const screenLineIds1 = displayLayer.getScreenLines().map((l) => l.id);
        assert.ok(isEqual(seekCalls, [{ start: Point(0, 0), endRow: 1 }]));
        seekCalls.length = 0;
        const screenLineIds2 = displayLayer.getScreenLines().map((l) => l.id);
        assert.ok(isEqual(seekCalls, []));
        assert.ok(isEqual(screenLineIds2, screenLineIds1));
      });
    });
  });
});
