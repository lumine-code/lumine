"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { Range } = TextBuffer;
const {
  prepareCombinedInjectionMember,
} = require("../../../../src/syntax/tree-sitter/combined-injections");
const LanguageLayer = require("../../../../src/syntax/tree-sitter/language-layer");

test("a failed injection rolls back every new child and marker before reporting cleanup failures", (t) => {
  const buffer = new TextBuffer({ text: "123" });
  t.after(() => buffer.destroy());
  const construction = new Error("cannot build child");
  const disposal = new Error("cannot dispose first child");
  const released = [];
  let next = 0;
  const layer = Object.assign(Object.create(LanguageLayer.prototype), {
    buffer,
    childLayerMarkers: new Set(),
    languageMode: {
      injectionsMarkerLayer: {
        markRange() {
          const id = ++next;
          return {
            id,
            destroy() {
              released.push(id);
            },
          };
        },
      },
    },
    createChildLayer(marker) {
      if (marker.id === 3) throw construction;
      return {
        destroy() {
          marker.destroy();
          if (marker.id === 1) throw disposal;
        },
      };
    },
  });
  const plan = {
    assignments: Array.from({ length: 3 }, (_, i) => ({
      candidate: { injectionRange: new Range([0, i], [0, i + 1]) },
    })),
  };
  assert.throws(
    () => layer._commitInjectionPlan(plan),
    (error) => {
      assert.equal(error.cause, construction);
      assert.deepEqual(error.errors, [construction, disposal]);
      return true;
    },
  );
  assert.deepEqual(released, [1, 2, 3]);
  assert.equal(layer.childLayerMarkers.size, 0);
});

test("a failing combined content range releases the owner and all earlier fragments", (t) => {
  const buffer = new TextBuffer({ text: "12 34 56" });
  t.after(() => buffer.destroy());
  const markers = buffer.addMarkerLayer();
  const failure = new Error("cannot read the final range");
  const clip = buffer.clipRange;
  t.mock.method(buffer, "clipRange", function (range) {
    if (range.start.column === 6) throw failure;
    return clip.call(this, range);
  });
  const nodeSpecs = [0, 3, 6].map((column) => ({
    startPosition: { row: 0, column },
    endPosition: { row: 0, column: column + 2 },
    startIndex: column,
    endIndex: column + 2,
  }));
  assert.throws(
    () =>
      prepareCombinedInjectionMember(
        { buffer, combinedInjectionMembersLayer: markers },
        {
          injectionPoint: { includeChildren: true },
          injectionRange: new Range([0, 0], [0, 8]),
          nodeRangeSet: { nodeSpecs },
        },
      ),
    (error) => error === failure,
  );
  assert.equal(markers.getMarkerCount(), 0);
});
