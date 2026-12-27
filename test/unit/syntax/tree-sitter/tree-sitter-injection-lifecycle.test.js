"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const LanguageLayer = require("../../../../src/syntax/tree-sitter/language-layer");

test("a failed injection rolls back every new child and marker before reporting cleanup failures", () => {
  const construction = new Error("cannot build child");
  const disposal = new Error("cannot dispose first child");
  const released = [];
  let next = 0;
  const layer = Object.assign(Object.create(LanguageLayer.prototype), {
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
  const plan = { assignments: Array.from({ length: 3 }, () => ({ candidate: {} })) };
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
