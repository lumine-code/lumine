const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/buffer/text-buffer");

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

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 1], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 1], {
            clipDirection: "closest",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 1], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 2], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 2], {
            clipDirection: "closest",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 2], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 3], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 3], {
            clipDirection: "closest",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition([0, 3], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 1], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 1], {
            clipDirection: "closest",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 1], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 2], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 2], {
            clipDirection: "closest",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 2], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 3], {
            clipDirection: "backward",
          }),
          [0, 0],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 3], {
            clipDirection: "closest",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition([0, 3], {
            clipDirection: "forward",
          }),
          [0, 4],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([0, 12], {
            clipDirection: "backward",
          }),
          [0, 7],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([0, 12], {
            clipDirection: "closest",
          }),
          [0, 7],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([0, 12], {
            clipDirection: "forward",
          }),
          [0, 8],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 7], {
            clipDirection: "backward",
          }),
          [0, 7],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 7], {
            clipDirection: "closest",
          }),
          [0, 7],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 7], {
            clipDirection: "forward",
          }),
          [0, 8],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 8], {
            clipDirection: "backward",
          }),
          [0, 7],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 8], {
            clipDirection: "closest",
          }),
          [0, 8],
        ),
      );

      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition([1, 8], {
            clipDirection: "forward",
          }),
          [0, 8],
        ),
      );
    });

    it("clips to the closest tab stop when translating a screen position that is in the middle of a hard tab", () => {
      const buffer = new TextBuffer({ text: "\t\t\t" });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });

      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 0]), [0, 0]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 1]), [0, 0]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 2]), [0, 0]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 3]), [0, 1]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 4]), [0, 1]));

      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 8]), [0, 2]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 9]), [0, 2]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 10]), [0, 2]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 11]), [0, 3]));
      assert.ok(isEqual(displayLayer.translateScreenPosition([0, 12]), [0, 3]));
    });
  });
});
