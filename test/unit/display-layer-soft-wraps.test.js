const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/text-buffer");
const Point = require("../../src/point");
const {
  verifyLineLengths,
  expectPositionTranslations,
  expectTokenBoundaries,
} = require("../helpers/display-layer");

describe("DisplayLayer", () => {
  describe("soft wraps", () => {
    it("soft wraps the line at the first word start at or preceding the softWrapColumn", () => {
      let buffer = new TextBuffer({
        text: "abc def ghi jkl mno",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("abc def \nghi jkl \nmno"),
      );

      buffer = new TextBuffer({
        text: "abc defg hij klmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("abc \ndefg \nhij \nklmno"),
      );

      buffer = new TextBuffer({
        text: "abcdefg hijklmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abcdefg \nhijklmno"));
    });

    it("soft wraps the line at the softWrapColumn if no word start boundary precedes it", () => {
      let buffer = new TextBuffer({
        text: "abcdefghijklmnopq",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abcdefgh\nijklmnop\nq"));

      buffer = new TextBuffer({
        text: "abcd        efghijklmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("abcd    \n    \nefghijkl\nmno"),
      );
    });

    it("does not soft wrap at the first word start boundary after leading whitespace", () => {
      let buffer = new TextBuffer({
        text: "    abcdefgh",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("    abcd\n    efgh"));

      buffer = new TextBuffer({
        text: "            abcdefgh",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("        \n    abcd\n    efgh"),
      );
    });

    it("soft wraps the line according to the isWrapBoundary function", () => {
      const buffer = new TextBuffer({
        text: "abcdefghijk\nlmno",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,

        isWrapBoundary: function (previousCharacter, character) {
          return character === "d";
        },
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abc\ndefghijk\nlmno"));
    });

    it("takes into account character ratios when determining the wrap boundary", () => {
      const ratiosByCharacter = {
        ㅅ: 1.3,
        ㅘ: 1.3,
        ｶ: 0.5,
        ﾕ: 0.5,
        あ: 2,
        繁: 2,
        體: 2,
        字: 2,
        " ": 4,
      };

      const buffer = new TextBuffer({
        text: "ㅅㅘｶﾕあ繁體字abc def\n 字ｶﾕghi",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 7,
        ratioForCharacter: (c) => ratiosByCharacter[c] || 1,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("ㅅㅘｶﾕあ\n繁體字a\nbc \ndef\n 字ｶﾕ\n ghi"),
      );
    });

    it("preserves the indent on wrapped segments of the line", () => {
      const buffer = new TextBuffer({
        text: "     abc de fgh ijk\n  lmnopqrst",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 9,
        tabLength: 2,

        invisibles: {
          space: "•",
        },
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("•••••abc \n     de \n     fgh \n     ijk\n••lmnopqr\n  st"),
      );

      expectTokenBoundaries(displayLayer, [
        {
          close: [],
          open: ["invisible-character leading-whitespace"],
          text: "•••••",
        },
        {
          close: ["invisible-character leading-whitespace"],
          open: [],
          text: "abc ",
        },
        { close: [], open: [], text: "     de " },
        { close: [], open: [], text: "     fgh " },
        { close: [], open: [], text: "     ijk" },
        {
          close: [],
          open: ["invisible-character leading-whitespace"],
          text: "••",
        },
        {
          close: ["invisible-character leading-whitespace"],
          open: [],
          text: "lmnopqr",
        },
        { close: [], open: [], text: "  st" },
      ]);
    });

    it("ignores indents that are greater than or equal to the softWrapColumn", () => {
      const buffer = new TextBuffer({
        text: "        abcde fghijk",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("        \nabcde \nfghijk"),
      );
    });

    it("honors the softWrapHangingIndent setting", () => {
      let buffer = new TextBuffer({
        text: "abcdef ghi",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abcdef \n  ghi"));

      buffer = new TextBuffer({
        text: "   abc de fgh ijk",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("   abc \n     de \n     fgh\n      \n     ijk"),
      );

      buffer = new TextBuffer({
        text: "        abcde fghijk",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("        \n  abcde \n  fghijk"),
      );
    });

    it("correctly soft wraps lines with trailing hard tabs", () => {
      const buffer = new TextBuffer({
        text: "abc def\t\t",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        softWrapColumn: 8,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abc \ndef     "));
    });

    it("re-expands tabs on soft-wrapped lines", () => {
      const buffer = new TextBuffer({
        text: "fah\t\t\tcodexelectric valence\t ble",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        softWrapColumn: 12,
      });

      displayLayer.getText();
      assert.equal(displayLayer.indexedBufferRowCount, buffer.getLineCount());
      verifyLineLengths(displayLayer);
    });

    it("correctly soft wraps lines when hard tabs are wider than the softWrapColumn", () => {
      const buffer = new TextBuffer({
        text: "\they",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 10,
        softWrapColumn: 8,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("          \nhey"));
    });

    it("translates points correctly on soft-wrapped lines", () => {
      {
        const buffer = new TextBuffer({ text: "   abc defgh" });
        const displayLayer = buffer.addDisplayLayer({
          softWrapColumn: 8,
          softWrapHangingIndent: 2,
        });

        assert.equal(displayLayer.getText(), "   abc \n     def\n     gh");
        expectPositionTranslations(displayLayer, [
          [Point(0, 0), Point(0, 0)],
          [Point(0, 1), Point(0, 1)],
          [Point(0, 2), Point(0, 2)],
          [Point(0, 3), Point(0, 3)],
          [Point(0, 4), Point(0, 4)],
          [Point(0, 5), Point(0, 5)],
          [Point(0, 6), Point(0, 6)],
          [Point(0, 7), [Point(0, 6), Point(0, 7)]],
          [Point(0, 8), [Point(0, 6), Point(0, 7)]],
          [Point(1, 0), [Point(0, 6), Point(0, 7)]],
          [Point(1, 1), [Point(0, 6), Point(0, 7)]],
          [Point(1, 2), [Point(0, 6), Point(0, 7)]],
          [Point(1, 3), [Point(0, 6), Point(0, 7)]],
          [Point(1, 4), [Point(0, 6), Point(0, 7)]],
          [Point(1, 5), Point(0, 7)],
          [Point(1, 6), Point(0, 8)],
          [Point(1, 7), Point(0, 9)],
          [Point(1, 8), [Point(0, 9), Point(0, 10)]],
          [Point(1, 9), [Point(0, 9), Point(0, 10)]],
          [Point(2, 0), [Point(0, 9), Point(0, 10)]],
          [Point(2, 1), [Point(0, 9), Point(0, 10)]],
          [Point(2, 2), [Point(0, 9), Point(0, 10)]],
          [Point(2, 3), [Point(0, 9), Point(0, 10)]],
          [Point(2, 4), [Point(0, 9), Point(0, 10)]],
          [Point(2, 5), Point(0, 10)],
          [Point(2, 6), Point(0, 11)],
          [Point(2, 7), Point(0, 12)],
        ]);
      }

      {
        // Translating in the middle of an atomic soft tab that has been soft-wrapped.
        const buffer = new TextBuffer({ text: "    " });
        const displayLayer = buffer.addDisplayLayer({ tabLength: 2, softWrapColumn: 3 });

        assert.equal(displayLayer.getText(), "   \n ");

        assert.ok(
          isEqual(
            displayLayer.translateBufferPosition([0, 3], { clipDirection: "backward" }),
            [0, 2],
          ),
        );
        assert.ok(
          isEqual(
            displayLayer.translateBufferPosition([0, 3], { clipDirection: "closest" }),
            [0, 2],
          ),
        );
        assert.ok(
          isEqual(
            displayLayer.translateBufferPosition([0, 3], { clipDirection: "forward" }),
            [1, 1],
          ),
        );

        assert.ok(
          isEqual(
            displayLayer.translateScreenPosition([1, 0], { clipDirection: "backward" }),
            [0, 2],
          ),
        );
        assert.ok(
          isEqual(
            displayLayer.translateScreenPosition([1, 0], { clipDirection: "closest" }),
            [0, 2],
          ),
        );
        assert.ok(
          isEqual(
            displayLayer.translateScreenPosition([1, 0], { clipDirection: "forward" }),
            [0, 4],
          ),
        );
      }
    });

    it("prefers the skipSoftWrapIndentation option over clipDirection when translating points", () => {
      const buffer = new TextBuffer({
        text: "   abc defgh",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("   abc \n     def\n     gh"),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([1, 0], {
            clipDirection: "backward",
            skipSoftWrapIndentation: true,
          }),
          [1, 5],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([1, 0], {
            clipDirection: "backward",
            skipSoftWrapIndentation: true,
          }),
          [0, 7],
        ),
      );
    });

    it("renders trailing whitespaces correctly, even when they are wrapped", () => {
      const buffer = new TextBuffer({
        text: "  abc                     ",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 10,
      });

      assert.equal(
        JSON.stringify(displayLayer.getText()),
        JSON.stringify("  abc     \n          \n          "),
      );

      expectTokenBoundaries(displayLayer, [
        {
          text: "  ",
          close: [],
          open: ["leading-whitespace"],
        },
        {
          text: "abc",
          close: ["leading-whitespace"],
          open: [],
        },
        {
          text: "     ",
          close: [],
          open: ["trailing-whitespace"],
        },
        {
          text: "",
          close: ["trailing-whitespace"],
          open: [],
        },
        {
          text: "  ",
          close: [],
          open: [],
        },
        {
          text: "        ",
          close: [],
          open: ["trailing-whitespace"],
        },
        {
          text: "",
          close: ["trailing-whitespace"],
          open: [],
        },
        {
          text: "  ",
          close: [],
          open: [],
        },
        {
          text: "        ",
          close: [],
          open: ["trailing-whitespace"],
        },
        {
          text: "",
          close: ["trailing-whitespace"],
          open: [],
        },
      ]);
    });

    it("gracefully handles non-positive softWrapColumns", () => {
      const buffer = new TextBuffer({
        text: "abc",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 0,
      });

      assert.equal(displayLayer.getText(), "a\nb\nc");

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: -1,
      });

      assert.equal(displayLayer.getText(), "a\nb\nc");
    });

    it("allows soft wraps immediately following folds", () => {
      const buffer = new TextBuffer({
        text: "abcdef\nghijkl",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 4,
      });
      displayLayer.foldBufferRange([
        [0, 3],
        [1, 3],
      ]);
      assert.equal(displayLayer.getText(), "abc⋯\njkl");
    });

    it("handles edits following a soft wrap in between adjacent folds ending/starting at column 1", () => {
      const buffer = new TextBuffer({
        text: "  abcdef\nghijk\nlmnop",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 6,
      });
      displayLayer.foldBufferRange([
        [0, 5],
        [1, 1],
      ]);
      displayLayer.foldBufferRange([
        [1, 1],
        [2, 1],
      ]);
      buffer.setTextInRange(
        [
          [2, 2],
          [2, 3],
        ],
        "xyz",
      );
      assert.equal(displayLayer.getText(), "  abc⋯\n  ⋯mxy\n  zop");
    });
  });
});
