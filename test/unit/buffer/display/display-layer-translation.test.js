const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");

describe("DisplayLayer", () => {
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
      assert.equal(displayLayer.getText(), "    hel⋯od");

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 1], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 1], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 1], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 2], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 2], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 2], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 3], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 3], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .clipScreenPosition([0, 3], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 1], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 1], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 1], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 2], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 2], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 2], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 3], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 0],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 3], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .translateScreenPosition([0, 3], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 4],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([0, 12], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 7],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([0, 12], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 7],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([0, 12], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 8],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 7], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 7],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 7], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 7],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 7], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 8],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 8], {
            clipDirection: "backward",
          })
          .serialize(),
        [0, 7],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 8], {
            clipDirection: "closest",
          })
          .serialize(),
        [0, 8],
      );

      assert.deepEqual(
        displayLayer
          .translateBufferPosition([1, 8], {
            clipDirection: "forward",
          })
          .serialize(),
        [0, 8],
      );
    });

    it("clips to the closest tab stop when translating a screen position that is in the middle of a hard tab", () => {
      const buffer = new TextBuffer({ text: "\t\t\t" });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      assert.deepEqual(displayLayer.translateScreenPosition([0, 0]).serialize(), [0, 0]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 1]).serialize(), [0, 0]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 2]).serialize(), [0, 0]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 3]).serialize(), [0, 1]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 4]).serialize(), [0, 1]);

      assert.deepEqual(displayLayer.translateScreenPosition([0, 8]).serialize(), [0, 2]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 9]).serialize(), [0, 2]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 10]).serialize(), [0, 2]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 11]).serialize(), [0, 3]);
      assert.deepEqual(displayLayer.translateScreenPosition([0, 12]).serialize(), [0, 3]);
    });
  });
});
