const createRandom = require("./helpers/seeded-random");
const dedent = require("dedent");
const TextBuffer = require("../src/text-buffer");
const DisplayLayer = require("../src/display-layer");
const Point = require("../src/point");
const Range = require("../src/range");
const { buildRandomLines, getRandomBufferRange } = require("./text-buffer-helpers/random");
const SAMPLE_TEXT = require("./text-buffer-helpers/sample-text");
const TestLanguageMode = require("./text-buffer-helpers/test-language-mode");
const { Emitter } = require("@lumine-code/event-kit");

const EOL_INVISIBLE = "¬";
const CR_INVISIBLE = "¤";
const LINE_ENDING_INVISIBLES_REGEXP = new RegExp(`${CR_INVISIBLE}?${EOL_INVISIBLE}?$`);

describe("DisplayLayer", () => {
  beforeEach(() => {
    jasmine.addCustomEqualityTester(require("@lumine-code/underscore-plus").isEqual);
  });

  describe("copy()", () => {
    it("creates a new DisplayLayer having the same settings", () => {
      const buffer = new TextBuffer({
        text: SAMPLE_TEXT,
      });

      const displayLayer1 = buffer.addDisplayLayer({
        invisibles: {
          eol: "X",
        },
        tabLength: 3,
        softWrapColumn: 20,
        softWrapHangingIndent: 2,
        foldCharacter: "Y",
        atomicSoftTabs: false,
        ratioForCharacter: () => 3,
        isWrapBoundary: () => false,
      });

      displayLayer1.foldBufferRange(Range(Point(0, 1), Point(1, 1)));
      const displayLayer2 = displayLayer1.copy();
      expect(displayLayer2.getText()).toBe(displayLayer1.getText());
      expect(displayLayer2.foldsMarkerLayer.getMarkers().length).toBe(
        displayLayer1.foldsMarkerLayer.getMarkers().length,
      );
      expect(displayLayer2.invisibles).toEqual(displayLayer1.invisibles);
      expect(displayLayer2.tabLength).toEqual(displayLayer1.tabLength);
      expect(displayLayer2.softWrapColumn).toEqual(displayLayer1.softWrapColumn);
      expect(displayLayer2.softWrapHangingIndent).toEqual(displayLayer1.softWrapHangingIndent);
      expect(displayLayer2.foldCharacter).toEqual(displayLayer1.foldCharacter);
      expect(displayLayer2.atomicSoftTabs).toEqual(displayLayer1.atomicSoftTabs);
      expect(displayLayer2.ratioForCharacter).toBe(displayLayer1.ratioForCharacter);
      expect(displayLayer2.isWrapBoundary).toBe(displayLayer1.isWrapBoundary);
    });
  });

  describe("reset()", () => {
    it("updates the screen lines to reflect the new parameters", () => {
      const buffer = new TextBuffer({ text: "abc def\nghi jkl\nmno pqr" });
      const displayLayer = buffer.addDisplayLayer({});
      expect(displayLayer.translateScreenPosition(Point(1, 3))).toEqual(Point(1, 3));

      displayLayer.reset({ softWrapColumn: 4 });
      expect(displayLayer.translateScreenPosition(Point(1, 3))).toEqual(Point(0, 7));
    });

    it("resets the rightmost screen position", () => {
      const buffer = new TextBuffer({ text: "abc def\nghi jkl\nmnopqrst" });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 5 });
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point(0, 0));
      expect(displayLayer.getRightmostScreenPosition()).toEqual(Point(4, 5));

      displayLayer.reset({ softWrapColumn: 4 });
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point(0, 0));
      expect(displayLayer.getRightmostScreenPosition()).toEqual(Point(0, 4));
    });
  });

  describe("destroy", function () {
    it("releases geometry even when destroyed views remain reachable", () => {
      const { spawnSync } = require("node:child_process");
      const path = require("node:path");
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
      delete env.CI;
      const result = spawnSync(
        process.execPath,
        ["--expose-gc", path.join(__dirname, "fixtures/display-layer-destroy-gc.js")],
        { env, encoding: "utf8", windowsHide: true, timeout: 30000 },
      );
      if (result.error) throw result.error;
      expect(result.status).withContext(result.stderr).toBe(0);
      expect(result.stdout).toContain("Destroyed views release geometry while live splits keep it");
    });

    it("keeps the surviving split's geometry and edits intact", () => {
      const buffer = new TextBuffer({ text: "\talpha beta gamma\nlast line" });
      const first = buffer.addDisplayLayer({ softWrapColumn: 12 });
      const text = first.getText();
      const second = first.copy();
      const shared = first.layoutState;
      const position = second.translateBufferPosition([1, 4]);
      first.destroy();
      try {
        expect(first.layoutState).not.toBe(shared);
        expect(second.layoutState).toBe(shared);
        expect(second.getText()).toBe(text);
        expect(second.translateBufferPosition([1, 4])).toEqual(position);
        buffer.insert([0, 0], "prefix\n");
        const fresh = buffer.addDisplayLayer({ softWrapColumn: 12 });
        try {
          expect(second.getText()).toBe(fresh.getText());
          expect(second.translateBufferPosition([2, 4])).toEqual(
            fresh.translateBufferPosition([2, 4]),
          );
        } finally {
          fresh.destroy();
        }
      } finally {
        second.destroy();
        buffer.destroy();
      }
    });

    it("does not throw exceptions when queried after destruction", function () {
      const buffer = new TextBuffer({ text: "hi" });

      const displayLayer = buffer.addDisplayLayer({});

      displayLayer.destroy();

      expect(displayLayer.isDestroyed()).toBe(true);
      expect(displayLayer.getText()).toBe("hi");
      expect(displayLayer.translateScreenPosition(Point(0, 0))).toEqual(Point(0, 0));
    });
  });

  describe("hard tabs", () => {
    it("expands hard tabs to their tab stops", () => {
      const buffer = new TextBuffer({
        text: "\ta\tbc\tdef\tg\nh\t\ti",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      expect(displayLayer.getText()).toBe("    a   bc  def g\nh       i");

      expectTokenBoundaries(displayLayer, [
        { text: "    ", close: [], open: ["hard-tab leading-whitespace"] },
        { text: "a", close: ["hard-tab leading-whitespace"], open: [] },
        { text: "   ", close: [], open: ["hard-tab"] },
        { text: "bc", close: ["hard-tab"], open: [] },
        { text: "  ", close: [], open: ["hard-tab"] },
        { text: "def", close: ["hard-tab"], open: [] },
        { text: " ", close: [], open: ["hard-tab"] },
        { text: "g", close: ["hard-tab"], open: [] },
        { text: "h", close: [], open: [] },
        { text: "   ", close: [], open: ["hard-tab"] },
        { text: "    ", close: ["hard-tab"], open: ["hard-tab"] },
        { text: "i", close: ["hard-tab"], open: [] },
      ]);

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), [Point(0, 0), Point(0, 1)]],
        [Point(0, 2), [Point(0, 0), Point(0, 1)]],
        [Point(0, 3), [Point(0, 0), Point(0, 1)]],
        [Point(0, 4), Point(0, 1)],
        [Point(0, 5), Point(0, 2)],
        [Point(0, 6), [Point(0, 2), Point(0, 3)]],
        [Point(0, 7), [Point(0, 2), Point(0, 3)]],
        [Point(0, 8), Point(0, 3)],
        [Point(0, 9), Point(0, 4)],
        [Point(0, 10), Point(0, 5)],
        [Point(0, 11), [Point(0, 5), Point(0, 6)]],
        [Point(0, 12), Point(0, 6)],
        [Point(0, 13), Point(0, 7)],
        [Point(0, 14), Point(0, 8)],
        [Point(0, 15), Point(0, 9)],
        [Point(0, 16), Point(0, 10)],
        [Point(0, 17), Point(0, 11)],
        [Point(0, 18), [Point(0, 11), Point(1, 0)]],
        [Point(1, 0), Point(1, 0)],
        [Point(1, 1), Point(1, 1)],
        [Point(1, 2), [Point(1, 1), Point(1, 2)]],
        [Point(1, 3), [Point(1, 1), Point(1, 2)]],
        [Point(1, 4), Point(1, 2)],
        [Point(1, 5), [Point(1, 2), Point(1, 3)]],
        [Point(1, 2), [Point(1, 1), Point(1, 2)]],
        [Point(1, 3), [Point(1, 1), Point(1, 2)]],
        [Point(1, 4), Point(1, 2)],
        [Point(1, 5), [Point(1, 2), Point(1, 3)]],
        [Point(1, 6), [Point(1, 2), Point(1, 3)]],
        [Point(1, 7), [Point(1, 2), Point(1, 3)]],
        [Point(1, 8), Point(1, 3)],
      ]);
    });

    it("expands hard tabs on soft-wrapped line segments", function () {
      const buffer = new TextBuffer({
        text: "  abcdef\tgh\tijk",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        softWrapColumn: 8,
      });

      expectPositionTranslations(displayLayer, [
        [Point(1, 2), Point(0, 8)],
        [Point(1, 0), [Point(0, 7), Point(0, 8)]],
        [Point(1, 1), [Point(0, 7), Point(0, 8)]],
        [Point(1, 2), Point(0, 8)],
        [Point(1, 3), [Point(0, 8), Point(0, 9)]],
        [Point(1, 4), Point(0, 9)],
        [Point(1, 5), Point(0, 10)],
        [Point(1, 6), Point(0, 11)],
        [Point(1, 7), [Point(0, 11), Point(0, 12)]],
        [Point(2, 0), [Point(0, 11), Point(0, 12)]],
        [Point(2, 1), [Point(0, 11), Point(0, 12)]],
        [Point(2, 2), Point(0, 12)],
        [Point(2, 3), Point(0, 13)],
      ]);
    });

    it("expands hard tabs on lines with folds", function () {
      const buffer = new TextBuffer({
        text: "a\tbc\ndefg\thij\tk\nlm\tn",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      displayLayer.foldBufferRange(Range(Point(0, 3), Point(1, 3)));
      displayLayer.foldBufferRange(Range(Point(1, 3), Point(1, 6)));
      displayLayer.foldBufferRange(Range(Point(1, 10), Point(2, 2)));

      expect(displayLayer.getText()).toBe("a   b⋯⋯ij   k⋯  n");

      expectPositionTranslations(displayLayer, [
        [Point(0, 6), Point(1, 3)],
        [Point(0, 7), Point(1, 6)],
        [Point(0, 8), Point(1, 7)],
        [Point(0, 9), Point(1, 8)],
        [Point(0, 10), [Point(1, 8), Point(1, 9)]],
        [Point(0, 11), [Point(1, 8), Point(1, 9)]],
        [Point(0, 12), Point(1, 9)],
        [Point(0, 13), Point(1, 10)],
        [Point(0, 14), Point(2, 2)],
        [Point(0, 15), [Point(2, 2), Point(2, 3)]],
        [Point(0, 16), Point(2, 3)],
        [Point(0, 17), Point(2, 4)],
      ]);
    });
  });

  describe("soft tabs", () => {
    it("breaks leading whitespace into atomic units corresponding to the tab length", () => {
      const buffer = new TextBuffer({
        text: "          a\n     \n      \t  ",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          space: "•",
        },
      });

      expect(displayLayer.getText()).toBe("••••••••••a\n•••••\n••••••  ••");

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), [Point(0, 0), Point(0, 4)]],
        [Point(0, 2), [Point(0, 0), Point(0, 4)]],
        [Point(0, 3), [Point(0, 0), Point(0, 4)]],
        [Point(0, 4), Point(0, 4)],
        [Point(0, 5), [Point(0, 4), Point(0, 8)]],
        [Point(0, 6), [Point(0, 4), Point(0, 8)]],
        [Point(0, 7), [Point(0, 4), Point(0, 8)]],
        [Point(0, 8), Point(0, 8)],
        [Point(1, 0), Point(1, 0)],
        [Point(1, 1), [Point(1, 0), Point(1, 4)]],
        [Point(1, 2), [Point(1, 0), Point(1, 4)]],
        [Point(1, 3), [Point(1, 0), Point(1, 4)]],
        [Point(1, 4), Point(1, 4)],
        [Point(1, 5), Point(1, 5)],
        [Point(2, 0), Point(2, 0)],
        [Point(2, 1), [Point(2, 0), Point(2, 4)]],
        [Point(2, 2), [Point(2, 0), Point(2, 4)]],
        [Point(2, 3), [Point(2, 0), Point(2, 4)]],
        [Point(2, 4), Point(2, 4)],
        [Point(2, 5), Point(2, 5)],
        [Point(2, 6), Point(2, 6)],
        [Point(2, 7), [Point(2, 6), Point(2, 7)]],
        [Point(2, 8), Point(2, 7)],
        [Point(2, 9), Point(2, 8)],
        [Point(2, 10), Point(2, 9)],
      ]);
    });

    it("does not treat soft tabs as atomic if the atomicSoftTabs option is false", () => {
      const buffer = new TextBuffer({
        text: "    a\n        b",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        atomicSoftTabs: false,
      });

      expect(displayLayer.clipScreenPosition([0, 2])).toEqual([0, 2]);
      expect(displayLayer.clipScreenPosition([1, 6])).toEqual([1, 6]);

      expect(displayLayer.translateBufferPosition([0, 2])).toEqual([0, 2]);
      expect(displayLayer.translateBufferPosition([1, 6])).toEqual([1, 6]);
    });

    it("checks long leading whitespace without reading every character through the buffer", () => {
      const buffer = new TextBuffer({ text: `${" ".repeat(80)}x` });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
      const characterReads = spyOn(buffer, "getCharacterAtPosition").and.callThrough();

      expect(displayLayer.translateBufferPosition([0, 79], { clipDirection: "closest" })).toEqual([
        0, 80,
      ]);
      expect(characterReads.calls.count()).toBe(1);
    });
  });

  describe("paired characters", () => {
    it("treats paired characters as atomic units", () => {
      const buffer = new TextBuffer({
        text: "abc🐲def",
      });

      const displayLayer = buffer.addDisplayLayer();

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), Point(0, 1)],
        [Point(0, 2), Point(0, 2)],
        [Point(0, 3), Point(0, 3)],
        [Point(0, 4), [Point(0, 3), Point(0, 5)]],
        [Point(0, 5), Point(0, 5)],
        [Point(0, 6), Point(0, 6)],
        [Point(0, 7), Point(0, 7)],
        [Point(0, 8), Point(0, 8)],
      ]);
    });

    it("doesn't soft wrap when the wrap boundary is between two paired characters", () => {
      const buffer = new TextBuffer({
        text: "abcde🐲fghij",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 6,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abcde🐲\nfghij"));
    });
  });

  describe("folds", () => {
    it("keeps folds in the undo history", () => {
      const buffer = new TextBuffer({ text: "a\nb\nc\nd\ne\nf\n" });
      const displayLayer = buffer.addDisplayLayer();
      expect(displayLayer.foldsMarkerLayer.maintainHistory).toBe(true);

      displayLayer.foldBufferRange([
        [1, 0],
        [3, 0],
      ]);
      const foldedText = displayLayer.getText();

      buffer.transact(() =>
        buffer.setTextInRange(
          [
            [1, 0],
            [3, 0],
          ],
          "X\nY\nZ\n",
        ),
      );
      expect(displayLayer.getText()).toBe("a\nX\nY\nZ\nd\ne\nf\n");

      // The marker coming back is not enough on its own: the spatial index has
      // to be rebuilt over the restored rows, or the text renders unfolded
      // while the marker says otherwise.
      buffer.undo();
      expect(displayLayer.getText()).toBe(foldedText);

      buffer.redo();
      expect(displayLayer.getText()).toBe("a\nX\nY\nZ\nd\ne\nf\n");
    });

    it("re-enables fold history on a layer restored from old serialized state", () => {
      const buffer = new TextBuffer({ text: "a\nb\nc\n" });
      // State written before folds rode the undo history serialized the layer
      // with maintainHistory: false, and MarkerLayer.restoreState carries that
      // forward verbatim.
      const legacyFoldsLayer = buffer.addMarkerLayer({
        maintainHistory: false,
        persistent: true,
        destroyInvalidatedMarkers: true,
      });

      const restored = DisplayLayer.deserialize(buffer, {
        id: buffer.nextDisplayLayerId++,
        foldsMarkerLayerId: legacyFoldsLayer.id,
      });

      expect(restored.foldsMarkerLayer).toBe(legacyFoldsLayer);
      expect(restored.foldsMarkerLayer.maintainHistory).toBe(true);
    });

    it("allows single folds to be created and destroyed", () => {
      const buffer = new TextBuffer({
        text: SAMPLE_TEXT,
      });

      const displayLayer = buffer.addDisplayLayer();
      const foldId = displayLayer.foldBufferRange([
        [4, 29],
        [7, 4],
      ]);

      expect(displayLayer.getText()).toBe(dedent`
        var quicksort = function () {
          var sort = function(items) {
            if (items.length <= 1) return items;
            var pivot = items.shift(), current, left = [], right = [];
            while(items.length > 0) {⋯}
            return sort(left).concat(pivot).concat(sort(right));
          };

          return sort(Array.apply(this, arguments));
        };
      `);

      expect(
        displayLayer.clipScreenPosition([4, 29], {
          clipDirection: "forward",
        }),
      ).toEqual([4, 29]);

      expect(
        displayLayer.translateScreenPosition([4, 29], {
          clipDirection: "forward",
        }),
      ).toEqual([4, 29]);

      displayLayer.destroyFold(foldId);
      expect(displayLayer.getText()).toBe(SAMPLE_TEXT);
    });

    it("allows folds that contain other folds to be created and destroyed", () => {
      const buffer = new TextBuffer({
        text: "abcd\nefgh\nijkl\nmnop",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [1, 1],
        [1, 3],
      ]);
      displayLayer.foldBufferRange([
        [2, 1],
        [2, 3],
      ]);
      const outerFoldId = displayLayer.foldBufferRange([
        [0, 1],
        [3, 3],
      ]);
      expect(displayLayer.getText()).toBe("a⋯p");
      displayLayer.destroyFold(outerFoldId);
      expect(displayLayer.getText()).toBe("abcd\ne⋯h\ni⋯l\nmnop");
    });

    it("allows folds contained within other folds to be created and destroyed", () => {
      const buffer = new TextBuffer({
        text: "abcd\nefgh\nijkl\nmnop",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 1],
        [3, 3],
      ]);
      const innerFoldAId = displayLayer.foldBufferRange([
        [1, 1],
        [1, 3],
      ]);
      const innerFoldBId = displayLayer.foldBufferRange([
        [2, 1],
        [2, 3],
      ]);
      expect(displayLayer.getText()).toBe("a⋯p");
      displayLayer.destroyFold(innerFoldAId);
      expect(displayLayer.getText()).toBe("a⋯p");
      displayLayer.destroyFold(innerFoldBId);
      expect(displayLayer.getText()).toBe("a⋯p");
    });

    it("allows multiple buffer lines to be collapsed to a single screen line by successive folds", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\nj",
      });

      const displayLayer = buffer.addDisplayLayer();

      displayLayer.foldBufferRange([
        [0, 1],
        [1, 1],
      ]);
      expect(displayLayer.getText()).toBe("a⋯ef\nghi\nj");

      displayLayer.foldBufferRange([
        [1, 2],
        [2, 1],
      ]);
      expect(displayLayer.getText()).toBe("a⋯e⋯hi\nj");

      displayLayer.foldBufferRange([
        [2, 2],
        [3, 0],
      ]);
      expect(displayLayer.getText()).toBe("a⋯e⋯h⋯j");
    });

    it("unions folded ranges when folds overlap", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      const foldBId = displayLayer.foldBufferRange([
        [1, 1],
        [2, 2],
      ]);
      const foldCId = displayLayer.foldBufferRange([
        [2, 1],
        [3, 0],
      ]);
      const foldDId = displayLayer.foldBufferRange([
        [3, 0],
        [4, 0],
      ]);
      expect(displayLayer.getText()).toBe("a⋯⋯mno");
      displayLayer.destroyFold(foldCId);
      expect(displayLayer.getText()).toBe("a⋯i\n⋯mno");
      displayLayer.destroyFold(foldBId);
      expect(displayLayer.getText()).toBe("a⋯f\nghi\n⋯mno");
      displayLayer.destroyFold(foldDId);
      expect(displayLayer.getText()).toBe("a⋯f\nghi\njkl\nmno");
    });

    it("allows folds intersecting a buffer range to be destroyed", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\nj",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      displayLayer.foldBufferRange([
        [1, 1],
        [2, 2],
      ]);
      displayLayer.foldBufferRange([
        [2, 1],
        [3, 0],
      ]);
      displayLayer.foldBufferRange([
        [2, 2],
        [3, 0],
      ]);
      expect(displayLayer.getText()).toBe("a⋯j");

      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsIntersectingBufferRange([
          [1, 1],
          [2, 1],
        ]);
      });

      expect(displayLayer.getText()).toBe("abc\ndef\ngh⋯j");
    });

    it("can destroy folds that contain an array of positions", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\nj",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      displayLayer.foldBufferRange([
        [1, 1],
        [2, 2],
      ]);
      displayLayer.foldBufferRange([
        [2, 1],
        [3, 0],
      ]);
      displayLayer.foldBufferRange([
        [2, 2],
        [3, 0],
      ]);
      expect(displayLayer.getText()).toBe("a⋯j");

      // Exclude endpoints
      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsContainingBufferPositions(
          [
            [1, 1],
            [2, 1],
          ],
          true,
        );
      });
      expect(displayLayer.getText()).toBe("abc\ndef\ng⋯j");

      // Include endpoints
      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsContainingBufferPositions([[2, 2]], false);
      });
      expect(displayLayer.getText()).toBe("abc\ndef\nghi\nj");

      // Clips before checking containment
      displayLayer.foldBufferRange([
        [3, 0],
        [3, 1],
      ]);
      expect(displayLayer.getText()).toBe("abc\ndef\nghi\n⋯");
      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsContainingBufferPositions([[3, Infinity]], false);
      });
      expect(displayLayer.getText()).toBe("abc\ndef\nghi\nj");
    });

    it("allows all folds to be destroyed", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [4, 1],
        [4, 2],
      ]);
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      displayLayer.foldBufferRange([
        [1, 1],
        [2, 2],
      ]);
      displayLayer.foldBufferRange([
        [2, 1],
        [3, 0],
      ]);
      displayLayer.foldBufferRange([
        [2, 2],
        [3, 0],
      ]);
      expect(displayLayer.getText()).toBe("a⋯jkl\nm⋯o");

      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyAllFolds();
      });

      expect(displayLayer.getText()).toBe("abc\ndef\nghi\njkl\nmno");
    });

    it("automatically destroy folds when they become invalid after a buffer change", () => {
      const buffer = new TextBuffer({
        text: "abc def\nghi jkl\nmno pqr\nstu vwx",
      });

      const displayLayer = buffer.addDisplayLayer();
      displayLayer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      displayLayer.foldBufferRange([
        [1, 5],
        [2, 4],
      ]);
      displayLayer.foldBufferRange([
        [3, 0],
        [3, 3],
      ]);
      expect(displayLayer.getText()).toBe("a⋯i j⋯pqr\n⋯ vwx");
      buffer.insert([0, 3], "y");
      expect(displayLayer.getText()).toBe("a⋯i j⋯pqr\n⋯ vwx");
      buffer.setTextInRange(
        [
          [1, 6],
          [3, 4],
        ],
        "z",
      );
      expect(displayLayer.getText()).toBe("a⋯i jkzvwx");
      expect(
        displayLayer.foldsIntersectingBufferRange([
          [0, 0],
          [Infinity, 0],
        ]).length,
      ).toBe(1);
    });

    it("accounts for pre-populated folds that end/start on the same row when populating an empty index", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\njkl\nmno\npqr",
      });
      const foldsMarkerLayer = buffer.addMarkerLayer();
      foldsMarkerLayer.markRange([
        [1, 2],
        [2, 1],
      ]);
      foldsMarkerLayer.markRange([
        [2, 2],
        [3, 1],
      ]);
      foldsMarkerLayer.markRange([
        [3, 2],
        [4, 1],
      ]);
      foldsMarkerLayer.markRange([
        [4, 2],
        [5, 1],
      ]);
      const displayLayer = buffer.addDisplayLayer({ foldsMarkerLayer });

      expect(displayLayer.indexedBufferRowCount).toBe(0);
      displayLayer.foldBufferRange([
        [0, 2],
        [1, 1],
      ]);
      expect(displayLayer.getText()).toBe("ab⋯e⋯h⋯k⋯n⋯qr");
    });

    it("accounts for pre-populated folds with intersecting ranges when populating an empty index", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\njkl\nmno\npqr",
      });
      const foldsMarkerLayer = buffer.addMarkerLayer();
      foldsMarkerLayer.markRange([
        [1, 2],
        [2, 2],
      ]);
      foldsMarkerLayer.markRange([
        [2, 1],
        [3, 2],
      ]);
      foldsMarkerLayer.markRange([
        [3, 1],
        [4, 2],
      ]);
      foldsMarkerLayer.markRange([
        [4, 2],
        [5, 1],
      ]);
      const displayLayer = buffer.addDisplayLayer({ foldsMarkerLayer });

      expect(displayLayer.indexedBufferRowCount).toBe(0);
      displayLayer.foldBufferRange([
        [0, 2],
        [1, 1],
      ]);
      expect(displayLayer.getText()).toBe("ab⋯e⋯⋯qr");
    });

    it("accounts for random pre-populated folds when populating an empty index", () => {
      const now = Date.now();

      for (let i = 0; i < 100; i++) {
        let seed = now + i;

        try {
          const random = createRandom(seed);
          const buffer = new TextBuffer({
            text: buildRandomLines(random, 40),
          });
          const foldsMarkerLayer = buffer.addMarkerLayer({
            maintainHistory: false,
            persistent: true,
            destroyInvalidatedMarkers: true,
          });
          for (let i = 0, n = random(20); i < n; i++) {
            foldsMarkerLayer.markRange(getRandomBufferRange(random, buffer));
          }

          const displayLayer = buffer.addDisplayLayer({ foldsMarkerLayer });

          const randomRange = getRandomBufferRange(random, buffer);

          // In displayLayerCopy, our reference, we'll create a fold after fully populating the spatial index
          const displayLayerCopy = displayLayer.copy();
          displayLayerCopy.getText(); // force a full index
          expect(displayLayerCopy.indexedBufferRowCount).toBe(buffer.getLineCount());
          displayLayerCopy.foldBufferRange(randomRange);

          // Copies share their geometry until one diverges. Clear the original
          // to detach it, then create the same fold before populating its new
          // independent spatial index.
          displayLayer.clearSpatialIndex();
          expect(displayLayer.indexedBufferRowCount).toBe(0);
          displayLayer.foldBufferRange(randomRange);

          expect(displayLayer.getText()).toBe(displayLayerCopy.getText());
        } catch (error) {
          console.log(`Failing Seed: ${seed}`);
          throw error;
        }
      }
    });

    it("correctly updates the index for edits fully contained within multi-line folds that appear on soft-wrapped line segments", () => {
      const buffer = new TextBuffer({
        text: "premillennial alcoholism\nelse\t\nastraphobia stereotomy\nbananas\n",
      });
      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        invisibles: { eol: "¬" },
        softWrapColumn: 10,
      });
      displayLayer.foldBufferRange([
        [0, 16],
        [1, 4],
      ]);
      displayLayer.foldBufferRange([
        [1, 5],
        [3, 3],
      ]);
      buffer.setTextInRange(
        [
          [2, 16],
          [2, 21],
        ],
        " \nunderlinen\ncopybook\t",
      );
      expect(displayLayer.getText()).toBe("premillenn\nial al⋯ \n⋯anas¬\n");
    });
  });

  describe("soft wraps", () => {
    it("soft wraps the line at the first word start at or preceding the softWrapColumn", () => {
      let buffer = new TextBuffer({
        text: "abc def ghi jkl mno",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
        JSON.stringify("abc def \nghi jkl \nmno"),
      );

      buffer = new TextBuffer({
        text: "abc defg hij klmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
        JSON.stringify("abc \ndefg \nhij \nklmno"),
      );

      buffer = new TextBuffer({
        text: "abcdefg hijklmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abcdefg \nhijklmno"));
    });

    it("soft wraps the line at the softWrapColumn if no word start boundary precedes it", () => {
      let buffer = new TextBuffer({
        text: "abcdefghijklmnopq",
      });

      let displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abcdefgh\nijklmnop\nq"));

      buffer = new TextBuffer({
        text: "abcd        efghijklmno",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("    abcd\n    efgh"));

      buffer = new TextBuffer({
        text: "            abcdefgh",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abc\ndefghijk\nlmno"));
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

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abcdef \n  ghi"));

      buffer = new TextBuffer({
        text: "   abc de fgh ijk",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
        JSON.stringify("   abc \n     de \n     fgh\n      \n     ijk"),
      );

      buffer = new TextBuffer({
        text: "        abcde fghijk",
      });

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 8,
        softWrapHangingIndent: 2,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("abc \ndef     "));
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
      expect(displayLayer.indexedBufferRowCount).toBe(buffer.getLineCount());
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

      expect(JSON.stringify(displayLayer.getText())).toBe(JSON.stringify("          \nhey"));
    });

    it("translates points correctly on soft-wrapped lines", () => {
      {
        const buffer = new TextBuffer({ text: "   abc defgh" });
        const displayLayer = buffer.addDisplayLayer({
          softWrapColumn: 8,
          softWrapHangingIndent: 2,
        });

        expect(displayLayer.getText()).toBe("   abc \n     def\n     gh");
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

        expect(displayLayer.getText()).toBe("   \n ");

        expect(displayLayer.translateBufferPosition([0, 3], { clipDirection: "backward" })).toEqual(
          [0, 2],
        );
        expect(displayLayer.translateBufferPosition([0, 3], { clipDirection: "closest" })).toEqual([
          0, 2,
        ]);
        expect(displayLayer.translateBufferPosition([0, 3], { clipDirection: "forward" })).toEqual([
          1, 1,
        ]);

        expect(displayLayer.translateScreenPosition([1, 0], { clipDirection: "backward" })).toEqual(
          [0, 2],
        );
        expect(displayLayer.translateScreenPosition([1, 0], { clipDirection: "closest" })).toEqual([
          0, 2,
        ]);
        expect(displayLayer.translateScreenPosition([1, 0], { clipDirection: "forward" })).toEqual([
          0, 4,
        ]);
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

      expect(JSON.stringify(displayLayer.getText())).toBe(
        JSON.stringify("   abc \n     def\n     gh"),
      );

      expect(
        displayLayer.clipScreenPosition([1, 0], {
          clipDirection: "backward",
          skipSoftWrapIndentation: true,
        }),
      ).toEqual([1, 5]);

      expect(
        displayLayer.translateScreenPosition([1, 0], {
          clipDirection: "backward",
          skipSoftWrapIndentation: true,
        }),
      ).toEqual([0, 7]);
    });

    it("renders trailing whitespaces correctly, even when they are wrapped", () => {
      const buffer = new TextBuffer({
        text: "  abc                     ",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 10,
      });

      expect(JSON.stringify(displayLayer.getText())).toBe(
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

      expect(displayLayer.getText()).toBe("a\nb\nc");

      displayLayer = buffer.addDisplayLayer({
        softWrapColumn: -1,
      });

      expect(displayLayer.getText()).toBe("a\nb\nc");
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
      expect(displayLayer.getText()).toBe("abc⋯\njkl");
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
      expect(displayLayer.getText()).toBe("  abc⋯\n  ⋯mxy\n  zop");
    });
  });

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

      expect(displayLayer.getText()).toBe("az\n••b c\n•••d\n•   •e");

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

      expect(displayLayer.getText()).toEqual(
        "abcd\n•••••••\nefgh   jkl\nmno  pqr•••\nst  uvw••   ••",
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

      expect(displayLayer.getText()).toEqual("     a  b    \n  ");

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
      expect(displayLayer.getText()).toBe("••⋯••\n••⋯••⋯d");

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

      expect(displayLayer.getText()).toBe("a»  b»  \n•»  •d••»   ••");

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

      expect(displayLayer.getText()).toBe("a¬\nb¬\n¬\nd e f¤¬\ngh¤¬\nij¬\n¤¬\n");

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

      expect(
        displayLayer.translateScreenPosition([0, 1], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 1]);

      expect(
        displayLayer.clipScreenPosition([0, 1], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 1]);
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

      expect(displayLayer.clipScreenPosition(Point(0, 2))).toEqual(Point(0, 2));
    });
  });

  describe("text decorations", () => {
    it("exposes open and close tags from the language mode in the token iterator", () => {
      const buffer = new TextBuffer({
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

    it("includes EOL characters within containing decoration tags", function () {
      const buffer = new TextBuffer({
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

      expect(displayLayer.getText().split("\n")).toEqual(["¬", "1¬", "  ¬", ""]);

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

    it("truncates decoration tags at fold boundaries", () => {
      const buffer = new TextBuffer({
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

    it("skips close tags with no matching open tag", () => {
      const buffer = new TextBuffer({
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

      expect(displayLayer.getScreenLines(0, 1)[0].tags).toEqual([
        -1, -3, 2, -4, -2, -1, -3, 3, -4, -2,
      ]);
    });

    it("emits update events from the display layer when the language mode's highlighting changes", () => {
      const buffer = new TextBuffer({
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

      expect(allChanges).toEqual([
        {
          oldRange: Range(Point(1, 0), Point(3, 0)),
          newRange: Range(Point(1, 0), Point(3, 0)),
          origin: "highlight",
        },
      ]);
    });

    for (const folded of [false, true]) {
      it(`only invalidates indexed highlighting in a wrapped buffer (folded=${folded})`, () => {
        const buffer = new TextBuffer({ text: "aaaa\nbbbb\ncccc\ndddd\neeee\nffff\ngggg" });
        const layer = buffer.addDisplayLayer({ softWrapColumn: 2 });
        if (folded) layer.foldBufferRange(Range(Point(1, 1), Point(2, 1)));
        const mode = new TestLanguageMode([]);
        buffer.setLanguageMode(mode);
        layer.populateSpatialIndexIfNeeded(3, Infinity);
        expect(layer.indexedBufferRowCount).toBe(3);

        const firstChangedRow = layer.translateBufferPosition(Point(1, 0)).row;
        const indexedScreenRows = layer.screenLineLengths.length;
        const ids = () => layer.getScreenLines(0, indexedScreenRows).map((line) => line.id);
        const before = ids();
        const changes = [];
        layer.onDidChange((updates) => changes.push(...updates));

        mode.emitHighlightingChangeEvent(Range(Point(5, 0), Point(6, 1)));
        expect(layer.indexedBufferRowCount).toBe(3);
        expect(changes).toEqual([]);
        expect(ids()).toEqual(before);

        mode.emitHighlightingChangeEvent(Range(Point(1, 0), Point(6, 1)));
        expect(layer.indexedBufferRowCount).toBe(3);
        const affected = Range(Point(firstChangedRow, 0), Point(indexedScreenRows, 0));
        expect(changes).toEqual([{ oldRange: affected, newRange: affected, origin: "highlight" }]);
        const after = ids();
        expect(after.slice(0, firstChangedRow)).toEqual(before.slice(0, firstChangedRow));
        expect(after.slice(firstChangedRow)).not.toEqual(before.slice(firstChangedRow));
        buffer.destroy();
      });
    }

    it("gracefully handles the text decoration iterator reporting decoration boundaries beyond the end of a line", () => {
      const buffer = new TextBuffer({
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
      it("maintains a stable set of screen line ids unless the buffer changes (regression)", () => {
        const buffer = new TextBuffer({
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
        expect(seekCalls).toEqual([{ start: Point(0, 0), endRow: 1 }]);
        seekCalls.length = 0;
        const screenLineIds2 = displayLayer.getScreenLines().map((l) => l.id);
        expect(seekCalls).toEqual([]);
        expect(screenLineIds2).toEqual(screenLineIds1);
      });
    });
  });

  describe("position translation", () => {
    it("honors the clip direction when in the middle of an atomic unit", () => {
      const buffer = new TextBuffer({
        text: "    hello world\nhow is it going\ni am good",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      displayLayer.foldBufferRange([
        [0, 7],
        [2, 7],
      ]);
      expect(displayLayer.getText()).toBe("    hel⋯od");

      expect(
        displayLayer.clipScreenPosition([0, 1], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.clipScreenPosition([0, 1], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.clipScreenPosition([0, 1], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.clipScreenPosition([0, 2], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.clipScreenPosition([0, 2], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.clipScreenPosition([0, 2], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.clipScreenPosition([0, 3], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.clipScreenPosition([0, 3], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.clipScreenPosition([0, 3], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.translateScreenPosition([0, 1], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.translateScreenPosition([0, 1], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.translateScreenPosition([0, 1], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.translateScreenPosition([0, 2], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.translateScreenPosition([0, 2], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.translateScreenPosition([0, 2], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.translateScreenPosition([0, 3], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 0]);

      expect(
        displayLayer.translateScreenPosition([0, 3], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.translateScreenPosition([0, 3], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 4]);

      expect(
        displayLayer.translateBufferPosition([0, 12], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 7]);

      expect(
        displayLayer.translateBufferPosition([0, 12], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 7]);

      expect(
        displayLayer.translateBufferPosition([0, 12], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 8]);

      expect(
        displayLayer.translateBufferPosition([1, 7], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 7]);

      expect(
        displayLayer.translateBufferPosition([1, 7], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 7]);

      expect(
        displayLayer.translateBufferPosition([1, 7], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 8]);

      expect(
        displayLayer.translateBufferPosition([1, 8], {
          clipDirection: "backward",
        }),
      ).toEqual([0, 7]);

      expect(
        displayLayer.translateBufferPosition([1, 8], {
          clipDirection: "closest",
        }),
      ).toEqual([0, 8]);

      expect(
        displayLayer.translateBufferPosition([1, 8], {
          clipDirection: "forward",
        }),
      ).toEqual([0, 8]);
    });

    it("clips to the closest tab stop when translating a screen position that is in the middle of a hard tab", () => {
      const buffer = new TextBuffer({ text: "\t\t\t" });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      expect(displayLayer.translateScreenPosition([0, 0])).toEqual([0, 0]);
      expect(displayLayer.translateScreenPosition([0, 1])).toEqual([0, 0]);
      expect(displayLayer.translateScreenPosition([0, 2])).toEqual([0, 0]);
      expect(displayLayer.translateScreenPosition([0, 3])).toEqual([0, 1]);
      expect(displayLayer.translateScreenPosition([0, 4])).toEqual([0, 1]);

      expect(displayLayer.translateScreenPosition([0, 8])).toEqual([0, 2]);
      expect(displayLayer.translateScreenPosition([0, 9])).toEqual([0, 2]);
      expect(displayLayer.translateScreenPosition([0, 10])).toEqual([0, 2]);
      expect(displayLayer.translateScreenPosition([0, 11])).toEqual([0, 3]);
      expect(displayLayer.translateScreenPosition([0, 12])).toEqual([0, 3]);
    });
  });

  describe(".onDidChange", () => {
    it("calls the given callback when the display layer's content changes", () => {
      const buffer = new TextBuffer({
        text: "abc\ndef\nghi\njkl\nmno",
      });

      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      const events = [];
      displayLayer.onDidChange((changes) => events.push(...changes));

      displayLayer.foldBufferRange(Range(Point(1, 1), Point(2, 2)));
      expect(events).toEqual([
        {
          oldRange: Range(Point(1, 0), Point(3, 0)),
          newRange: Range(Point(1, 0), Point(2, 0)),
          origin: "edit",
        },
      ]);

      events.length = 0;
      displayLayer.foldBufferRange(Range(Point(3, 1), Point(4, 2)));
      expect(events).toEqual([
        {
          oldRange: Range(Point(2, 0), Point(4, 0)),
          newRange: Range(Point(2, 0), Point(3, 0)),
          origin: "edit",
        },
      ]);

      events.length = 0;
      displayLayer.destroyAllFolds();
      expect(events).toEqual([
        {
          oldRange: Range(Point(1, 0), Point(3, 0)),
          newRange: Range(Point(1, 0), Point(5, 0)),
          origin: "edit",
        },
      ]);

      // When multiple changes occur in a transaction, the changes are combined.
      events.length = 0;
      buffer.transact(() => {
        displayLayer.foldBufferRange(Range(Point(1, 1), Point(2, 2)));
        displayLayer.foldBufferRange(Range(Point(3, 1), Point(4, 2)));
      });
      expect(events).toEqual([
        {
          oldRange: Range(Point(1, 0), Point(5, 0)),
          newRange: Range(Point(1, 0), Point(3, 0)),
          origin: "edit",
        },
      ]);
    });

    it("calls the callback only one time per text buffer transaction", () => {
      const buffer = new TextBuffer({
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
      expect(events).toEqual([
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
      ]);

      events.length = 0;
      buffer.undo();
      expect(events).toEqual([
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
      ]);

      events.length = 0;
      buffer.redo();
      expect(events).toEqual([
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
      ]);

      events.length = 0;
      buffer.revertToCheckpoint(checkpoint);
      expect(events).toEqual([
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
      ]);
    });
  });

  describe(".getApproximateScreenLineCount()", () => {
    it("estimates the screen line count based on the currently-indexed portion of the buffer", () => {
      const buffer = new TextBuffer({
        text: "111 111\n222 222\n3\n4\n5\n6\n7\n8",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 4,
      });

      expect(displayLayer.getApproximateScreenLineCount()).toEqual(buffer.getLineCount());
      expect(displayLayer.translateBufferPosition(Point(1, Infinity))).toEqual(Point(3, 3));
      expect(displayLayer.indexedBufferRowCount).toBe(2);
      expect(displayLayer.getApproximateScreenLineCount()).toEqual(16);
      expect(displayLayer.translateBufferPosition(Point(3, 1))).toEqual(Point(5, 1));
      expect(displayLayer.indexedBufferRowCount).toBe(4);
      expect(displayLayer.getApproximateScreenLineCount()).toEqual(12);

      expect(displayLayer.translateBufferPosition(Point(3, 1))).toEqual(Point(5, 1));
      expect(displayLayer.indexedBufferRowCount).toBe(4);
      expect(displayLayer.getApproximateScreenLineCount()).toEqual(12);

      expect(displayLayer.translateBufferPosition(Point(4, 1))).toEqual(Point(6, 1));
      expect(displayLayer.indexedBufferRowCount).toBe(5);
      expect(displayLayer.getApproximateScreenLineCount()).toEqual(11);

      expect(displayLayer.getScreenLineCount()).toBe(10);
      expect(displayLayer.getApproximateScreenLineCount()).toBe(10);
    });
  });

  describe(".getApproximateRightmostScreenPosition()", () => {
    it("returns the rightmost screen position that has been indexed so far", () => {
      const buffer = new TextBuffer({
        text: "111\n222 222\n333 333 333\n444 444",
      });

      const displayLayer = buffer.addDisplayLayer({});
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point.ZERO);
      displayLayer.translateBufferPosition(Point(1, 0));
      expect(displayLayer.indexedBufferRowCount).toBe(4);
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point(1, 7));
      displayLayer.translateBufferPosition(Point(2, 0));
      expect(displayLayer.indexedBufferRowCount).toBe(4);
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point(2, 11));
      displayLayer.translateBufferPosition(Point(3, 0));
      expect(displayLayer.indexedBufferRowCount).toBe(4);
      expect(displayLayer.getApproximateRightmostScreenPosition()).toEqual(Point(2, 11));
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

    it("computes additional screen lines, returning true or false", () => {
      const buffer = new TextBuffer({
        text: "yo\n".repeat(100),
      });

      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 80 });
      expect(displayLayer.doBackgroundWork(fakeDeadline(11))).toBe(true);
      expect(displayLayer.indexedBufferRowCount).toBeGreaterThan(0);
      expect(displayLayer.indexedBufferRowCount).toBeLessThan(buffer.getLineCount());
      expect(displayLayer.doBackgroundWork(fakeDeadline(1000))).toBe(false);
      expect(displayLayer.indexedBufferRowCount).toBe(buffer.getLineCount());
    });
  });

  describe(".populateSpatialIndexIfNeeded(endBufferRow, endScreenRow, deadline)", () => {
    it("updates the spatial index correctly when the endBufferRow exceets the buffer row count", () => {
      const buffer = new TextBuffer({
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
      expect(displayLayer.getText()).toBe(expectedText);
    });
  });

  describe(".bufferRowsForScreenRows(startRow, endRow)", () => {
    it("returns an array containing the buffer rows for the given screen row range", () => {
      const buffer = new TextBuffer({ text: "abcde\nfghij\nklmno\npqrst\nuvwxyz" });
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

      expect(displayLayer.bufferRowsForScreenRows(2, 5)).toEqual([2, 3, 4]);
      expect(displayLayer.bufferRowsForScreenRows(3, 5)).toEqual([3, 4]);
      expect(displayLayer.bufferRowsForScreenRows(4, 6)).toEqual([4, 4]);
      expect(displayLayer.bufferRowsForScreenRows(0, 7)).toEqual([0, 1, 2, 3, 4, 4, 5]);

      displayLayer.destroyFold(fold2);
      expect(displayLayer.bufferRowsForScreenRows(2, 5)).toEqual([2, 2, 3]);
      expect(displayLayer.bufferRowsForScreenRows(3, 5)).toEqual([2, 3]);
      expect(displayLayer.bufferRowsForScreenRows(4, 6)).toEqual([3, 3]);
      expect(displayLayer.bufferRowsForScreenRows(0, 8)).toEqual([0, 1, 2, 2, 3, 3, 4, 4]);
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
      expect(
        displayLayer.translateScreenColumnBlock(startRow, endRow, startColumn, endColumn),
      ).toEqual(
        referenceBlock(displayLayer, startRow, endRow, startColumn, endColumn),
        `block [${startRow}..${endRow}] x [${startColumn}, ${endColumn}]`,
      );
    }

    it("reports a range per row, and the clip column for the empty ones", () => {
      const buffer = new TextBuffer({ text: "0123456789\n01\n\n0123456789\n" });
      const displayLayer = buffer.addDisplayLayer({});

      expect(displayLayer.translateScreenColumnBlock(0, 4, 2, 6)).toEqual([
        { bufferRange: Range(Point(0, 2), Point(0, 6)), screenColumn: null },
        { bufferRange: Range(Point(1, 2), Point(1, 2)), screenColumn: 2 },
        { bufferRange: Range(Point(2, 0), Point(2, 0)), screenColumn: 0 },
        { bufferRange: Range(Point(3, 2), Point(3, 6)), screenColumn: null },
        { bufferRange: Range(Point(4, 0), Point(4, 0)), screenColumn: 0 },
      ]);
    });

    it("translates the columns in the order given", () => {
      const buffer = new TextBuffer({ text: "0123456789\n01\n0123456789\n" });
      const displayLayer = buffer.addDisplayLayer({});
      expectBlockMatchesReference(displayLayer, 0, 3, 6, 2);
    });

    it("matches the per-position path on rows with hard tabs", () => {
      const buffer = new TextBuffer({ text: "0123456789\n\tab\tcd\n01\n\t\t\n0123456789" });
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

    it("matches the per-position path across folds", () => {
      const buffer = new TextBuffer({ text: "abcde\nfghij\nklmno\npqrst\nuvwxyz" });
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

    it("matches the per-position path across soft wraps", () => {
      const buffer = new TextBuffer({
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

    it("stays exact when the block starts on a zero-indent wrap continuation", () => {
      // The wrap hunk ends exactly at [1, 0], which the span query excludes:
      // the one row whose columns it still offsets is the block's first, and
      // that row deliberately takes the per-position path.
      const buffer = new TextBuffer({ text: "abcdefghijklmnop\nqrstu" });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 8 });
      expect(displayLayer.getScreenLineCount()).toBeGreaterThan(2);

      expectBlockMatchesReference(displayLayer, 1, 2, 2, 6);
    });

    it("matches the per-position path on paired characters and atomic soft tabs", () => {
      const buffer = new TextBuffer({ text: "ab\uD83D\uDE00cd\n        x\n012345" });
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

    it("clips rows past the end of the buffer", () => {
      const buffer = new TextBuffer({ text: "0123456789\n01" });
      const displayLayer = buffer.addDisplayLayer({});
      expectBlockMatchesReference(displayLayer, 0, 5, 2, 6);
    });
  });

  describe(".getScreenLines(startRow, endRow)", () => {
    it("returns an empty array when the given start row is greater than the screen line count", () => {
      const buffer = new TextBuffer({
        text: "hello",
      });

      const displayLayer = buffer.addDisplayLayer({});
      expect(displayLayer.getScreenLines(1, 2)).toEqual([]);
    });

    it("queries only the uncached tile when scrolling down or up", () => {
      const buffer = new TextBuffer({
        text: buildNumberedLines(30),
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode();
      buffer.setLanguageMode(languageMode);

      const downwardDisplayLayer = buffer.addDisplayLayer();
      downwardDisplayLayer.getScreenLines(0, 12);
      seekCalls.length = 0;
      downwardDisplayLayer.getScreenLines(6, 18);
      expect(seekCalls).toEqual([{ start: Point(12, 0), endRow: 17 }]);

      seekCalls.length = 0;
      const upwardDisplayLayer = buffer.addDisplayLayer();
      upwardDisplayLayer.getScreenLines(6, 18);
      seekCalls.length = 0;
      upwardDisplayLayer.getScreenLines(0, 12);
      expect(seekCalls).toEqual([{ start: Point(0, 0), endRow: 5 }]);
    });

    it("performs one bounded query for each maximal uncached range", () => {
      const buffer = new TextBuffer({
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
      expect(seekCalls).toEqual([
        { start: Point(3, 0), endRow: 5 },
        { start: Point(9, 0), endRow: 11 },
      ]);
      for (const row of [0, 1, 2, 6, 7, 8, 12, 13, 14]) {
        expect(rebuiltLines[row].id).toBe(initialLines[row].id);
      }

      seekCalls.length = 0;
      displayLayer.getScreenLines(0, 15);
      expect(seekCalls).toEqual([]);
    });

    it("bounds a query to uncached soft-wrapped screen lines", () => {
      const buffer = new TextBuffer({
        text: "abcdefghijkl\nmnopqrstuvwx",
      });
      const { languageMode, seekCalls } = buildCountingLanguageMode();
      buffer.setLanguageMode(languageMode);
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 4 });
      const initialText = displayLayer.getText();
      const cachedSuffixId = displayLayer.cachedScreenLines.get(2).id;

      displayLayer.cachedScreenLines.set(1, undefined);
      seekCalls.length = 0;

      expect(displayLayer.getText()).toBe(initialText);
      expect(seekCalls).toEqual([{ start: Point(0, 4), endRow: 0 }]);
      expect(displayLayer.cachedScreenLines.get(2).id).toBe(cachedSuffixId);
    });

    it("uses the uncached range's buffer end for queries that cross a fold", () => {
      const buffer = new TextBuffer({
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
      expect(screenLines.map((line) => line.lineText)).toEqual(["one … five"]);
      expect(seekCalls.length).toBeGreaterThan(0);
      expect(seekCalls.every((call) => call.endRow === 3)).toBe(true);
    });

    it("re-seeks when an external iterator remains behind the rendered position", () => {
      const buffer = new TextBuffer({ text: buildNumberedLines(3) });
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
      expect(seekCalls).toEqual([
        { start: Point(0, 0), endRow: 2 },
        { start: Point(1, 0), endRow: 2 },
        { start: Point(2, 0), endRow: 2 },
      ]);
    });
  });

  it("updates the displayed text correctly when the underlying buffer changes", () => {
    const now = Date.now();

    for (let i = 0; i < 200; i++) {
      let seed = now + i;

      try {
        const random = createRandom(seed);

        const buffer = new TextBuffer({
          text: buildRandomLines(random, 20),
        });

        const invisibles = {};

        if (random(2) > 0) {
          invisibles.space = "•";
        }

        if (random(2) > 0) {
          invisibles.eol = EOL_INVISIBLE;
        }

        if (random(2) > 0) {
          invisibles.cr = CR_INVISIBLE;
        }

        const foldIds = [];
        const softWrapColumn = random(2) ? random.intBetween(5, 80) : null;
        const foldsMarkerLayer = random(2) ? createFoldsMarkerLayer(random, buffer, foldIds) : null;

        const displayLayer = buffer.addDisplayLayer({
          tabLength: 4,
          invisibles: invisibles,
          softWrapColumn: softWrapColumn,
          foldsMarkerLayer: foldsMarkerLayer,
        });

        const languageMode = new TestLanguageMode([], buffer, random);
        buffer.setLanguageMode(languageMode);
        displayLayer.getText(0, 3);
        let undoableChanges = 0;
        let redoableChanges = 0;
        const screenLinesById = new Map();

        for (let j = 0; j < 10; j++) {
          const k = random(11);

          if (k < 2) {
            createRandomFold(random, displayLayer, foldIds);
          } else if (k < 4 && foldIds.length > 0) {
            destroyRandomFold(random, displayLayer, foldIds);
          } else if (k < 5 && foldIds.length > 0) {
            displayLayer.destroyAllFolds();
            foldIds.length = 0;
          } else if (k < 6 && undoableChanges > 0) {
            undoableChanges--;
            redoableChanges++;
            performUndo(random, displayLayer);
          } else if (k < 7 && redoableChanges > 0) {
            undoableChanges++;
            redoableChanges--;
            performRedo(random, displayLayer);
          } else if (k < 8) {
            languageMode.emitHighlightingChangeEvent(getRandomBufferRange(random, buffer));
          } else if (k < 10) {
            undoableChanges++;
            performRandomChange(random, displayLayer);
          } else {
            const softWrapColumn = random(2) ? random.intBetween(5, 80) : null;
            displayLayer.reset({ softWrapColumn });
          }

          if (!hasComputedAllScreenRows(displayLayer)) {
            performReadOutsideOfIndexedRegion(random, displayLayer);
          }

          const freshDisplayLayer = displayLayer.copy();
          freshDisplayLayer.getScreenLines();
          if (!Number.isFinite(displayLayer.softWrapColumn)) {
            verifyLineLengths(displayLayer);
          }
          verifyTokenConsistency(displayLayer);
          verifyText(random, displayLayer, freshDisplayLayer);
          verifyRightmostScreenPosition(freshDisplayLayer);
          verifyScreenLineIds(displayLayer, screenLinesById);
          verifyPositionTranslations(random, displayLayer);
          verifyScreenColumnBlockTranslations(random, displayLayer);
        }
      } catch (error) {
        console.log(`Failing Seed: ${seed}`);
        throw error;
      }
    }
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

function performRandomChange(random, displayLayer) {
  const text = buildRandomLines(random, 4);
  const range = getRandomBufferRange(random, displayLayer.buffer);
  log("buffer change " + range + " " + JSON.stringify(text));

  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.setTextInRange(range, text);
  });
}

function performUndo(random, displayLayer) {
  log("undo");

  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.undo();
  });
}

function performRedo(random, displayLayer) {
  log("redo");

  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.redo();
  });
}

function createFoldsMarkerLayer(random, buffer, foldIds) {
  const markerLayer = buffer.addMarkerLayer({
    maintainHistory: false,
    persistent: true,
    destroyInvalidatedMarkers: true,
  });
  for (let i = 0, n = random(5); i < n; i++) {
    foldIds.push(markerLayer.markRange(getRandomBufferRange(random, buffer)).id);
  }
  return markerLayer;
}

function createRandomFold(random, displayLayer, foldIds) {
  const bufferRange = getRandomBufferRange(random, displayLayer.buffer);
  log("fold " + bufferRange);

  verifyChangeEvent(displayLayer, () => {
    foldIds.push(displayLayer.foldBufferRange(bufferRange));
  });
}

function destroyRandomFold(random, displayLayer, foldIds) {
  const foldIndex = random(foldIds.length - 1);
  log("destroy fold " + foldIndex);

  verifyChangeEvent(displayLayer, () => {
    displayLayer.destroyFold(foldIds.splice(foldIndex, 1)[0]);
  });
}

function performReadOutsideOfIndexedRegion(random, displayLayer) {
  const computedRowCount = getComputedScreenLineCount(displayLayer);
  const row = random.intBetween(computedRowCount, computedRowCount + 10);
  log("new-read " + row);
  displayLayer.getScreenLines(0, row);
}

function log(_message) {}

function verifyChangeEvent(displayLayer, fn) {
  let displayLayerCopy = displayLayer.copy();
  const previousTokenLines = getTokens(displayLayerCopy);
  displayLayerCopy.destroy();

  const allChanges = [];
  const disposable = displayLayer.onDidChange((changes) => {
    allChanges.push(...changes);
  });
  fn();
  disposable.dispose();

  displayLayerCopy = displayLayer.copy();
  const expectedTokenLines = getTokens(displayLayerCopy);
  updateTokenLines(previousTokenLines, displayLayerCopy, allChanges);
  displayLayerCopy.destroy();
  expect(previousTokenLines).toEqual(expectedTokenLines);
}

function verifyText(random, displayLayer, freshDisplayLayer) {
  const startRow = random(getComputedScreenLineCount(displayLayer));
  const endRow = random.intBetween(startRow, getComputedScreenLineCount(displayLayer));
  const text = displayLayer.getText(startRow, endRow);
  const expectedText = freshDisplayLayer.getText().split("\n").slice(startRow, endRow).join("\n");
  expect(JSON.stringify(text)).toBe(
    JSON.stringify(expectedText),
    `Text for rows ${startRow} - ${endRow}`,
  );
}

function verifyLineLengths(displayLayer) {
  const rowCount = getComputedScreenLineCount(displayLayer);
  const screenLines = displayLayer.getScreenLines(0, rowCount);
  for (let row = 0; row < rowCount; row++) {
    let text = screenLines[row].lineText.replace(LINE_ENDING_INVISIBLES_REGEXP, "");
    expect(displayLayer.lineLengthForScreenRow(row)).toBe(text.length);
  }
}

function verifyTokenConsistency(displayLayer) {
  const containingTags = [];

  for (const tokens of getTokenBoundaries(
    displayLayer,
    0,
    getComputedScreenLineCount(displayLayer),
  )) {
    for (const { closeTags, openTags } of tokens) {
      for (const tag of closeTags) {
        const mostRecentOpenTag = containingTags.pop();
        expect(mostRecentOpenTag).toBe(tag);
      }

      containingTags.push(...openTags);
    }

    expect(containingTags).toEqual([]);
  }

  expect(containingTags).toEqual([]);
}

function verifyRightmostScreenPosition(displayLayer) {
  let maxLineLength = -1;
  const longestScreenRows = new Set();

  for (let row = 0, rowCount = displayLayer.getScreenLineCount(); row < rowCount; row++) {
    const length = displayLayer.lineLengthForScreenRow(row);

    if (length > maxLineLength) {
      longestScreenRows.clear();
      maxLineLength = length;
    }

    if (length >= maxLineLength) {
      longestScreenRows.add(row);
    }
  }

  const rightmostScreenPosition = displayLayer.getRightmostScreenPosition();
  expect(rightmostScreenPosition.column).toBe(maxLineLength);
  expect(longestScreenRows.has(rightmostScreenPosition.row)).toBe(true);
}

function verifyScreenLineIds(displayLayer, screenLinesById) {
  for (const screenLine of displayLayer.getScreenLines(
    0,
    getComputedScreenLineCount(displayLayer),
  )) {
    if (screenLinesById.has(screenLine.id)) {
      expect(screenLinesById.get(screenLine.id)).toEqual(screenLine);
    } else {
      screenLinesById.set(screenLine.id, screenLine);
    }
  }
}

function verifyPositionTranslations(random, displayLayer) {
  for (let i = 0; i < 20; i++) {
    const screenRow = random(getComputedScreenLineCount(displayLayer));
    if (displayLayer.lineLengthForScreenRow(screenRow) === 0) continue;
    const screenColumn = random(displayLayer.lineLengthForScreenRow(screenRow));
    const screenCharacter = displayLayer.getScreenLines(screenRow, screenRow + 1)[0].lineText[
      screenColumn
    ];

    if (!/[a-z]/.test(screenCharacter)) continue;

    const screenPosition = Point(screenRow, screenColumn);
    const bufferPosition = displayLayer.translateScreenPosition(screenPosition);
    const bufferCharacter = displayLayer.buffer.lineForRow(bufferPosition.row)[
      bufferPosition.column
    ];

    expect(bufferCharacter).toBe(
      screenCharacter,
      `Screen position: ${screenPosition}, Buffer position: ${bufferPosition}`,
    );
    expect(displayLayer.translateBufferPosition(bufferPosition)).toEqual(
      screenPosition,
      `translateBufferPosition(${bufferPosition})`,
    );

    const nextBufferPosition = bufferPosition.traverse(Point(0, 1));
    const nextScreenPosition = displayLayer.translateBufferPosition(nextBufferPosition);
    expect(nextScreenPosition.isGreaterThan(screenPosition)).toBe(
      true,
      `translateBufferPosition(${nextBufferPosition}) > translateBufferPosition(${bufferPosition})`,
    );
  }
}

function verifyScreenColumnBlockTranslations(random, displayLayer) {
  const screenLineCount = getComputedScreenLineCount(displayLayer);
  for (let i = 0; i < 5; i++) {
    const startRow = random(screenLineCount);
    const endRow = startRow + random(screenLineCount - startRow);
    const startColumn = random(20);
    const endColumn = random(20);
    const entries = displayLayer.translateScreenColumnBlock(
      startRow,
      endRow,
      startColumn,
      endColumn,
    );

    expect(entries.length).toBe(endRow - startRow + 1);
    for (let row = startRow; row <= endRow; row++) {
      const entry = entries[row - startRow];
      const expectedRange = Range(
        displayLayer.translateScreenPosition(Point(row, startColumn)),
        displayLayer.translateScreenPosition(Point(row, endColumn)),
      );
      const where = `row ${row} of block [${startRow}..${endRow}] x [${startColumn}, ${endColumn}]`;
      expect(entry.bufferRange).toEqual(expectedRange, where);
      if (expectedRange.isEmpty()) {
        expect(entry.screenColumn).toBe(
          displayLayer.translateBufferPosition(expectedRange.start).column,
          where,
        );
      } else {
        expect(entry.screenColumn).toBeNull(where);
      }
    }
  }
}

function expectPositionTranslations(displayLayer, tranlations) {
  for (const [screenPosition, bufferPositions] of tranlations) {
    if (Array.isArray(bufferPositions)) {
      const [backwardBufferPosition, forwardBufferPosition] = bufferPositions;

      expect(
        displayLayer.translateScreenPosition(screenPosition, {
          clipDirection: "backward",
        }),
      ).toEqual(
        backwardBufferPosition,
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );

      expect(
        displayLayer.translateScreenPosition(screenPosition, {
          clipDirection: "forward",
        }),
      ).toEqual(
        forwardBufferPosition,
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );

      expect(
        displayLayer.clipScreenPosition(screenPosition, {
          clipDirection: "backward",
        }),
      ).toEqual(
        displayLayer.translateBufferPosition(backwardBufferPosition, {
          clipDirection: "backward",
        }),
        `clipScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );

      expect(
        displayLayer.clipScreenPosition(screenPosition, {
          clipDirection: "forward",
        }),
      ).toEqual(
        displayLayer.translateBufferPosition(forwardBufferPosition, {
          clipDirection: "forward",
        }),
        `clipScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );
    } else {
      const bufferPosition = bufferPositions;
      expect(displayLayer.translateScreenPosition(screenPosition)).toEqual(
        bufferPosition,
        `translateScreenPosition(Point${screenPosition})`,
      );
      expect(
        displayLayer.translateScreenPosition(screenPosition, { clipDirection: "forward" }),
      ).toEqual(
        bufferPosition,
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );
      expect(
        displayLayer.translateScreenPosition(screenPosition, { clipDirection: "backward" }),
      ).toEqual(
        bufferPosition,
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );
      expect(displayLayer.translateBufferPosition(bufferPosition)).toEqual(
        screenPosition,
        `translateScreenPosition(Point${bufferPosition})`,
      );
      expect(
        displayLayer.translateBufferPosition(bufferPosition, { clipDirection: "forward" }),
      ).toEqual(
        screenPosition,
        `translateScreenPosition(Point${bufferPosition}, {clipDirection: 'forward'})`,
      );
      expect(
        displayLayer.translateBufferPosition(bufferPosition, { clipDirection: "backward" }),
      ).toEqual(
        screenPosition,
        `translateScreenPosition(Point${bufferPosition}, {clipDirection: 'backward'})`,
      );
    }
  }
}

function expectTokenBoundaries(displayLayer, expectedTokens) {
  const tokenLines = getTokenBoundaries(displayLayer);

  for (const [screenRow, tokens] of tokenLines.entries()) {
    let screenColumn = 0;

    for (const token of tokens) {
      if (expectedTokens.length === 0) {
        throw new Error("There are more tokens than expected.");
      }

      const { text, open, close } = expectedTokens.shift();

      expect(token.text).toEqual(
        text,
        "Text of token with start position " + Point(screenRow, screenColumn),
      );

      expect(token.closeTags).toEqual(
        close,
        "Close tags of token with start position " + Point(screenRow, screenColumn),
      );

      expect(token.openTags).toEqual(
        open,
        "Open tags of token with start position: " + Point(screenRow, screenColumn),
      );

      screenColumn += token.text.length;
    }
  }
}

const getTokens = function (
  displayLayer,
  startRow = 0,
  endRow = displayLayer.getScreenLineCount(),
) {
  const containingTags = [];
  const tokenLines = [];

  for (const line of getTokenBoundaries(displayLayer, startRow, endRow)) {
    const tokenLine = [];
    for (const { closeTags, openTags, text } of line) {
      for (let i = 0; i < closeTags.length; i++) {
        containingTags.pop();
      }

      for (const openTag of openTags) {
        containingTags.push(openTag);
      }

      tokenLine.push({
        tags: containingTags.slice().sort(),
        text: text,
      });
    }
    tokenLines.push(tokenLine);
  }
  return tokenLines;
};

function getTokenBoundaries(
  displayLayer,
  startRow = 0,
  endRow = displayLayer.getScreenLineCount(),
) {
  const tokenLines = [];

  for (const { lineText, tags } of displayLayer.getScreenLines(startRow, endRow)) {
    const tokens = [];
    let startIndex = 0;
    let closeTags = [];
    let openTags = [];

    for (const tag of tags) {
      if (displayLayer.isCloseTag(tag)) {
        closeTags.push(displayLayer.classNameForTag(tag));
      } else if (displayLayer.isOpenTag(tag)) {
        openTags.push(displayLayer.classNameForTag(tag));
      } else {
        tokens.push({
          closeTags: closeTags,
          openTags: openTags,
          text: lineText.substr(startIndex, tag),
        });

        startIndex += tag;
        closeTags = [];
        openTags = [];
      }
    }

    if (closeTags.length > 0 || openTags.length > 0) {
      tokens.push({
        closeTags: closeTags,
        openTags: openTags,
        text: "",
      });
    }

    tokenLines.push(tokens);
  }

  return tokenLines;
}

function updateTokenLines(tokenLines, displayLayer, changes) {
  for (const { oldRange, newRange } of changes || []) {
    const newTokenLines = getTokens(displayLayer, newRange.start.row, newRange.end.row);
    tokenLines.splice(newRange.start.row, oldRange.end.row - oldRange.start.row, ...newTokenLines);
  }
}

function hasComputedAllScreenRows(displayLayer) {
  expect(displayLayer.indexedBufferRowCount).not.toBeGreaterThan(
    displayLayer.buffer.getLineCount(),
  );
  return displayLayer.indexedBufferRowCount === displayLayer.buffer.getLineCount();
}

function getComputedScreenLineCount(displayLayer) {
  return displayLayer.screenLineLengths.length;
}
