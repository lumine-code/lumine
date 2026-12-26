const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/buffer/text-buffer");
const Point = require("../../src/text/point");
const { expectTokenBoundaries } = require("../helpers/display-layer");

describe("DisplayLayer", () => {
  describe("invisibles", () => {
    it("replaces leading whitespaces with the corresponding invisible character, appropriately decorated", () => {
      const buffer = new TextBuffer({
        text: "az\n  b c\n   d\n \t e",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          space: "•",
        },
      });

      assert.equal(displayLayer.getText(), "az\n••b c\n•••d\n•   •e");

      expectTokenBoundaries(displayLayer, [
        {
          text: "az",
          close: [],
          open: [],
        },
        {
          text: "••",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "b c",
          close: ["invisible-character leading-whitespace"],
          open: [],
        },
        {
          text: "•••",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "d",
          close: ["invisible-character leading-whitespace"],
          open: [],
        },
        {
          text: "•",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "   ",
          close: ["invisible-character leading-whitespace"],
          open: ["hard-tab leading-whitespace"],
        },
        {
          text: "•",
          close: ["hard-tab leading-whitespace"],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "e",
          close: ["invisible-character leading-whitespace"],
          open: [],
        },
      ]);
    });

    it("replaces trailing whitespaces with the corresponding invisible character, appropriately decorated", () => {
      const buffer = new TextBuffer("abcd\n       \nefgh   jkl\nmno  pqr   \nst  uvw  \t  ");

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          space: "•",
        },
      });

      assert.ok(
        isEqual(displayLayer.getText(), "abcd\n•••••••\nefgh   jkl\nmno  pqr•••\nst  uvw••   ••"),
      );

      expectTokenBoundaries(displayLayer, [
        {
          text: "abcd",
          close: [],
          open: [],
        },
        {
          text: "•••••••",
          close: [],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character trailing-whitespace"],
          open: [],
        },
        {
          text: "efgh   jkl",
          close: [],
          open: [],
        },
        {
          text: "mno  pqr",
          close: [],
          open: [],
        },
        {
          text: "•••",
          close: [],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character trailing-whitespace"],
          open: [],
        },
        {
          text: "st  uvw",
          close: [],
          open: [],
        },
        {
          text: "••",
          close: [],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "   ",
          close: ["invisible-character trailing-whitespace"],
          open: ["hard-tab trailing-whitespace"],
        },
        {
          text: "••",
          close: ["hard-tab trailing-whitespace"],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character trailing-whitespace"],
          open: [],
        },
      ]);
    });

    it("decorates hard tabs, leading whitespace, and trailing whitespace, even when no invisible characters are specified", () => {
      const buffer = new TextBuffer(" \t a\tb \t \n  ");

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      assert.ok(isEqual(displayLayer.getText(), "     a  b    \n  "));

      expectTokenBoundaries(displayLayer, [
        {
          text: " ",
          close: [],
          open: ["leading-whitespace"],
        },
        {
          text: "   ",
          close: ["leading-whitespace"],
          open: ["hard-tab leading-whitespace"],
        },
        {
          text: " ",
          close: ["hard-tab leading-whitespace"],
          open: ["leading-whitespace"],
        },
        {
          text: "a",
          close: ["leading-whitespace"],
          open: [],
        },
        {
          text: "  ",
          close: [],
          open: ["hard-tab"],
        },
        {
          text: "b",
          close: ["hard-tab"],
          open: [],
        },
        {
          text: " ",
          close: [],
          open: ["trailing-whitespace"],
        },
        {
          text: "  ",
          close: ["trailing-whitespace"],
          open: ["hard-tab trailing-whitespace"],
        },
        {
          text: " ",
          close: ["hard-tab trailing-whitespace"],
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
          open: ["trailing-whitespace"],
        },
        {
          text: "",
          close: ["trailing-whitespace"],
          open: [],
        },
      ]);
    });

    it("renders invisibles correctly when leading or trailing whitespace intersects folds", () => {
      const buffer = new TextBuffer("    a    \n    b\nc    \nd");

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          space: "•",
        },
      });

      displayLayer.foldBufferRange([
        [0, 2],
        [0, 7],
      ]);
      displayLayer.foldBufferRange([
        [1, 2],
        [2, 2],
      ]);
      displayLayer.foldBufferRange([
        [2, 4],
        [3, 0],
      ]);
      assert.equal(displayLayer.getText(), "••⋯••\n••⋯••⋯d");

      expectTokenBoundaries(displayLayer, [
        {
          text: "••",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "⋯",
          close: ["invisible-character leading-whitespace"],
          open: ["fold-marker"],
        },
        {
          text: "••",
          close: ["fold-marker"],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character trailing-whitespace"],
          open: [],
        },
        {
          text: "••",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "⋯",
          close: ["invisible-character leading-whitespace"],
          open: ["fold-marker"],
        },
        {
          text: "••",
          close: ["fold-marker"],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "⋯",
          close: ["invisible-character trailing-whitespace"],
          open: ["fold-marker"],
        },
        {
          text: "d",
          close: ["fold-marker"],
          open: [],
        },
      ]);
    });

    it("renders tab invisibles, appropriately decorated", () => {
      const buffer = new TextBuffer({
        text: "a\tb\t\n \t d  \t  ",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          tab: "»",
          space: "•",
        },
      });

      assert.equal(displayLayer.getText(), "a»  b»  \n•»  •d••»   ••");

      expectTokenBoundaries(displayLayer, [
        {
          text: "a",
          close: [],
          open: [],
        },
        {
          text: "»  ",
          close: [],
          open: ["invisible-character hard-tab"],
        },
        {
          text: "b",
          close: ["invisible-character hard-tab"],
          open: [],
        },
        {
          text: "»  ",
          close: [],
          open: ["invisible-character hard-tab trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character hard-tab trailing-whitespace"],
          open: [],
        },
        {
          text: "•",
          close: [],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "»  ",
          close: ["invisible-character leading-whitespace"],
          open: ["invisible-character hard-tab leading-whitespace"],
        },
        {
          text: "•",
          close: ["invisible-character hard-tab leading-whitespace"],
          open: ["invisible-character leading-whitespace"],
        },
        {
          text: "d",
          close: ["invisible-character leading-whitespace"],
          open: [],
        },
        {
          text: "••",
          close: [],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "»   ",
          close: ["invisible-character trailing-whitespace"],
          open: ["invisible-character hard-tab trailing-whitespace"],
        },
        {
          text: "••",
          close: ["invisible-character hard-tab trailing-whitespace"],
          open: ["invisible-character trailing-whitespace"],
        },
        {
          text: "",
          close: ["invisible-character trailing-whitespace"],
          open: [],
        },
      ]);
    });

    it("renders end of line invisibles, appropriately decorated", () => {
      const buffer = new TextBuffer({
        text: "a\nb\n\nd e f\r\ngh\r\nij\n\r\n",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          cr: "¤",
          eol: "¬",
        },
      });

      assert.equal(displayLayer.getText(), "a¬\nb¬\n¬\nd e f¤¬\ngh¤¬\nij¬\n¤¬\n");

      expectTokenBoundaries(displayLayer, [
        {
          text: "a",
          close: [],
          open: [],
        },
        {
          text: "¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "b",
          close: [],
          open: [],
        },
        {
          text: "¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "d e f",
          close: [],
          open: [],
        },
        {
          text: "¤¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "gh",
          close: [],
          open: [],
        },
        {
          text: "¤¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "ij",
          close: [],
          open: [],
        },
        {
          text: "¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "¤¬",
          close: [],
          open: ["invisible-character eol"],
        },
        {
          text: "",
          close: ["invisible-character eol"],
          open: [],
        },
        {
          text: "",
          close: [],
          open: [],
        },
      ]);

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 1], {
            clipDirection: "forward",
          }),
          [0, 1],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 1], {
            clipDirection: "forward",
          }),
          [0, 1],
        ),
      );
    });

    it("does not clip positions within runs of invisible characters", () => {
      const buffer = new TextBuffer({
        text: "   a",
      });

      const displayLayer = buffer.addDisplayLayer({
        invisibles: {
          space: "•",
        },
      });

      assert.ok(isEqual(displayLayer.clipScreenPosition(Point(0, 2)), Point(0, 2)));
    });
  });
});
