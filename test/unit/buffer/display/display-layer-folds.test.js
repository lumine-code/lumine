const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const createRandom = require("../../../../spec/helpers/seeded-random");
const dedent = require("dedent");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { createBuffer } = require("../../../helpers/text-buffer");
const DisplayLayer = require("../../../../src/buffer/display/display-layer");
const {
  buildRandomLines,
  getRandomBufferRange,
} = require("../../../../spec/text-buffer-helpers/random");
const SAMPLE_TEXT = require("../../../../spec/text-buffer-helpers/sample-text");
const { verifyChangeEvent } = require("../../../helpers/display-layer");

describe("DisplayLayer", () => {
  describe("folds", () => {
    it("deletes unmeasured rows inside a fold and preserves its history", () => {
      const buffer = new TextBuffer({ text: "line 0\nline 1\nline 2\nline 3\nline 4" });
      const layer = buffer.addDisplayLayer({ tabLength: 4 });
      try {
        layer.foldBufferRange([
          [0, 2],
          [4, 2],
        ]);
        // Reading the line before this edit would populate the width cache
        // and hide the stale source lookup that the deletion used to cause.
        buffer.setTextInRange(
          [
            [0, 1],
            [3, 3],
          ],
          "x",
        );
        assert.equal(layer.getText(), "lxe 3\nline 4");
        assert.equal(layer.getScreenLineCount(), 2);
        buffer.undo();
        assert.equal(layer.getText(), "li⋯ne 4");
        buffer.redo();
        assert.equal(layer.getText(), "lxe 3\nline 4");
      } finally {
        buffer.destroy();
      }
    });

    it("keeps folds in the undo history", (t) => {
      const buffer = createBuffer(t, { text: "a\nb\nc\nd\ne\nf\n" });
      const displayLayer = buffer.addDisplayLayer();
      assert.equal(displayLayer.foldsMarkerLayer.maintainHistory, true);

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
      assert.equal(displayLayer.getText(), "a\nX\nY\nZ\nd\ne\nf\n");

      // The marker coming back is not enough on its own: the spatial index has
      // to be rebuilt over the restored rows, or the text renders unfolded
      // while the marker says otherwise.
      buffer.undo();
      assert.equal(displayLayer.getText(), foldedText);

      buffer.redo();
      assert.equal(displayLayer.getText(), "a\nX\nY\nZ\nd\ne\nf\n");
    });

    it("re-enables fold history on a layer restored from old serialized state", (t) => {
      const buffer = createBuffer(t, { text: "a\nb\nc\n" });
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

      assert.equal(restored.foldsMarkerLayer, legacyFoldsLayer);
      assert.equal(restored.foldsMarkerLayer.maintainHistory, true);
    });

    it("allows single folds to be created and destroyed", (t) => {
      const buffer = createBuffer(t, {
        text: SAMPLE_TEXT,
      });

      const displayLayer = buffer.addDisplayLayer();
      const foldId = displayLayer.foldBufferRange([
        [4, 29],
        [7, 4],
      ]);

      assert.equal(
        displayLayer.getText(),
        dedent`
        var quicksort = function () {
          var sort = function(items) {
            if (items.length <= 1) return items;
            var pivot = items.shift(), current, left = [], right = [];
            while(items.length > 0) {⋯}
            return sort(left).concat(pivot).concat(sort(right));
          };

          return sort(Array.apply(this, arguments));
        };
      `,
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([4, 29], {
            clipDirection: "forward",
          })
          .serialize(),
        [4, 29],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([4, 29], {
            clipDirection: "forward",
          })
          .serialize(),
        [4, 29],
      );

      displayLayer.destroyFold(foldId);
      assert.equal(displayLayer.getText(), SAMPLE_TEXT);
    });

    it("allows folds that contain other folds to be created and destroyed", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯p");
      displayLayer.destroyFold(outerFoldId);
      assert.equal(displayLayer.getText(), "abcd\ne⋯h\ni⋯l\nmnop");
    });

    it("allows folds contained within other folds to be created and destroyed", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯p");
      displayLayer.destroyFold(innerFoldAId);
      assert.equal(displayLayer.getText(), "a⋯p");
      displayLayer.destroyFold(innerFoldBId);
      assert.equal(displayLayer.getText(), "a⋯p");
    });

    it("allows multiple buffer lines to be collapsed to a single screen line by successive folds", (t) => {
      const buffer = createBuffer(t, {
        text: "abc\ndef\nghi\nj",
      });

      const displayLayer = buffer.addDisplayLayer();

      displayLayer.foldBufferRange([
        [0, 1],
        [1, 1],
      ]);
      assert.equal(displayLayer.getText(), "a⋯ef\nghi\nj");

      displayLayer.foldBufferRange([
        [1, 2],
        [2, 1],
      ]);
      assert.equal(displayLayer.getText(), "a⋯e⋯hi\nj");

      displayLayer.foldBufferRange([
        [2, 2],
        [3, 0],
      ]);
      assert.equal(displayLayer.getText(), "a⋯e⋯h⋯j");
    });

    it("unions folded ranges when folds overlap", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯⋯mno");
      displayLayer.destroyFold(foldCId);
      assert.equal(displayLayer.getText(), "a⋯i\n⋯mno");
      displayLayer.destroyFold(foldBId);
      assert.equal(displayLayer.getText(), "a⋯f\nghi\n⋯mno");
      displayLayer.destroyFold(foldDId);
      assert.equal(displayLayer.getText(), "a⋯f\nghi\njkl\nmno");
    });

    it("allows folds intersecting a buffer range to be destroyed", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯j");

      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsIntersectingBufferRange([
          [1, 1],
          [2, 1],
        ]);
      });

      assert.equal(displayLayer.getText(), "abc\ndef\ngh⋯j");
    });

    it("can destroy folds that contain an array of positions", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯j");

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
      assert.equal(displayLayer.getText(), "abc\ndef\ng⋯j");

      // Include endpoints
      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsContainingBufferPositions([[2, 2]], false);
      });
      assert.equal(displayLayer.getText(), "abc\ndef\nghi\nj");

      // Clips before checking containment
      displayLayer.foldBufferRange([
        [3, 0],
        [3, 1],
      ]);
      assert.equal(displayLayer.getText(), "abc\ndef\nghi\n⋯");
      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyFoldsContainingBufferPositions([[3, Infinity]], false);
      });
      assert.equal(displayLayer.getText(), "abc\ndef\nghi\nj");
    });

    it("allows all folds to be destroyed", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯jkl\nm⋯o");

      verifyChangeEvent(displayLayer, () => {
        displayLayer.destroyAllFolds();
      });

      assert.equal(displayLayer.getText(), "abc\ndef\nghi\njkl\nmno");
    });

    it("automatically destroy folds when they become invalid after a buffer change", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "a⋯i j⋯pqr\n⋯ vwx");
      buffer.insert([0, 3], "y");
      assert.equal(displayLayer.getText(), "a⋯i j⋯pqr\n⋯ vwx");
      buffer.setTextInRange(
        [
          [1, 6],
          [3, 4],
        ],
        "z",
      );
      assert.equal(displayLayer.getText(), "a⋯i jkzvwx");
      assert.equal(
        displayLayer.foldsIntersectingBufferRange([
          [0, 0],
          [Infinity, 0],
        ]).length,
        1,
      );
    });

    it("accounts for pre-populated folds that end/start on the same row when populating an empty index", (t) => {
      const buffer = createBuffer(t, {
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

      assert.equal(displayLayer.indexedBufferRowCount, 0);
      displayLayer.foldBufferRange([
        [0, 2],
        [1, 1],
      ]);
      assert.equal(displayLayer.getText(), "ab⋯e⋯h⋯k⋯n⋯qr");
    });

    it("accounts for pre-populated folds with intersecting ranges when populating an empty index", (t) => {
      const buffer = createBuffer(t, {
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

      assert.equal(displayLayer.indexedBufferRowCount, 0);
      displayLayer.foldBufferRange([
        [0, 2],
        [1, 1],
      ]);
      assert.equal(displayLayer.getText(), "ab⋯e⋯⋯qr");
    });

    it("accounts for random pre-populated folds when populating an empty index", () => {
      const initialSeed = createRandom.seed() >>> 0;

      for (let i = 0; i < 100; i++) {
        const seed = initialSeed + i;
        const random = createRandom(seed);
        const buffer = new TextBuffer({ text: buildRandomLines(random, 40) });
        try {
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
          assert.equal(displayLayerCopy.indexedBufferRowCount, buffer.getLineCount());
          displayLayerCopy.foldBufferRange(randomRange);

          // Copies share their geometry until one diverges. Clear the original
          // to detach it, then create the same fold before populating its new
          // independent spatial index.
          displayLayer.clearSpatialIndex();
          assert.equal(displayLayer.indexedBufferRowCount, 0);
          displayLayer.foldBufferRange(randomRange);

          assert.equal(displayLayer.getText(), displayLayerCopy.getText());
        } catch (error) {
          console.log(`Reproduce with LUMINE_TEST_SEED=${seed}`);
          throw error;
        } finally {
          buffer.destroy();
        }
      }
    });

    it("correctly updates the index for edits fully contained within multi-line folds that appear on soft-wrapped line segments", (t) => {
      const buffer = createBuffer(t, {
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
      assert.equal(displayLayer.getText(), "premillenn\nial al⋯ \n⋯anas¬\n");
    });
  });
});
