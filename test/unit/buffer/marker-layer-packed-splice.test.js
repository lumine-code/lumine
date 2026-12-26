const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const MarkerLayer = require("../../../src/buffer/markers/marker-layer");
const Point = require("../../../src/text/point");

const Flags = { touch: 1, inside: 2, overlap: 4, surround: 8 };
const Strategies = ["never", "surround", "overlap", "inside", "touch", "custom"];

// The control adapts scalar invalidation sets to the packed contract. Compare
// state and event ordering with the real packed implementation.
function encodeInvalidations(invalidated) {
  if (invalidated.touch.size === 0) return null;
  const result = new Uint32Array(invalidated.touch.size * 2);
  let offset = 0;
  for (const id of invalidated.touch) {
    result[offset++] = id;
    let flags = 0;
    for (const [strategy, flag] of Object.entries(Flags)) {
      if (invalidated[strategy].has(id)) flags |= flag;
    }
    result[offset++] = flags;
  }
  return result;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

describe("MarkerLayer packed splice", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let contexts;

  beforeEach(() => {
    contexts = [];
  });

  afterEach(() => {
    for (const context of contexts) context.buffer.destroy();
  });

  function createContext(packed, options) {
    const buffer = new TextBuffer({ text: "abcdefghij\nklmnopqrst\nuvwxyzabcd\n0123456789" });
    const layer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true, ...options });
    const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
    const displayMarkerLayer = displayLayer.getMarkerLayer(layer.id);
    const context = {
      buffer,
      layer,
      displayMarkerLayer,
      markers: [],
      trace: [],
      packedResults: [],
    };
    contexts.push(context);
    const { trace } = context;
    const index = layer.index;
    const splice = index.splice.bind(index);
    const splicePacked = index.splicePacked.bind(index);
    const recordSplice = (start, oldExtent, newExtent) => {
      trace.push(["splice", start.serialize(), oldExtent.serialize(), newExtent.serialize()]);
    };

    Object.defineProperty(index, "splicePacked", {
      configurable: true,
      value: (start, oldExtent, newExtent) => {
        recordSplice(start, oldExtent, newExtent);
        const result = packed
          ? splicePacked(start, oldExtent, newExtent)
          : encodeInvalidations(splice(start, oldExtent, newExtent));
        context.packedResults.push(result === null ? null : [...result]);
        return result;
      },
    });
    Object.defineProperty(index, "splice", {
      configurable: true,
      value: () => {
        throw new Error("MarkerLayer must use the packed splice contract");
      },
    });
    const findIntersecting = index.findIntersecting.bind(index);
    Object.defineProperty(index, "findIntersecting", {
      configurable: true,
      value: (start, end) => {
        trace.push(["intersect", start.serialize(), end.serialize()]);
        return findIntersecting(start, end);
      },
    });
    for (const method of ["bufferMarkerRangesDidChange", "didEmitBufferMarkerChangeEvents"]) {
      const original = displayMarkerLayer[method].bind(displayMarkerLayer);
      testMocks.method(displayMarkerLayer, method, () => {
        trace.push([method]);
        return original();
      });
    }
    layer.onDidUpdate(() => trace.push(["layer-update"]));
    layer.onDidCreateMarker((marker) => trace.push(["marker-create", marker.id]));
    buffer.onDidChange((event) => trace.push(["buffer-change", plain(event)]));
    displayLayer.onDidChange((event) => trace.push(["display-change", plain(event)]));

    context.mark = (range, markerOptions = {}, position = false) => {
      const marker = position
        ? layer.markPosition(range, markerOptions)
        : layer.markRange(range, markerOptions);
      context.markers.push(marker);
      for (const method of ["getInvalidationStrategy", "refreshHistoryProps", "destroy"]) {
        const original = marker[method].bind(marker);
        testMocks.method(marker, method, (...args) => {
          trace.push([method, marker.id]);
          return original(...args);
        });
      }
      marker.onDidChange((event) => trace.push(["marker-change", marker.id, plain(event)]));
      marker.onDidDestroy(() => trace.push(["marker-destroy", marker.id]));
      const displayMarker = displayMarkerLayer.getMarker(marker.id);
      displayMarker.onDidChange((event) =>
        trace.push(["display-marker-change", marker.id, plain(event)]),
      );
      displayMarker.onDidDestroy(() => trace.push(["display-marker-destroy", marker.id]));
      // Populate the observed-position caches before the text changes.
      displayMarker.getHeadBufferPosition();
      displayMarker.getTailBufferPosition();
      displayMarker.getHeadScreenPosition();
      displayMarker.getTailScreenPosition();
      return marker;
    };
    return context;
  }

  function pair(setup, options) {
    const result = [createContext(false, options), createContext(true, options)];
    for (const context of result) {
      setup(context);
      context.trace.length = 0;
    }
    return result;
  }

  function state(context) {
    const { buffer, layer, markers, displayMarkerLayer } = context;
    for (const marker of markers) {
      if (!marker.isDestroyed()) assert.equal(layer.getMarker(marker.id), marker);
    }
    return {
      text: buffer.getText(),
      serialized: plain(layer.serialize()),
      markers: markers.map((marker) => ({
        id: marker.id,
        destroyed: marker.isDestroyed(),
        range: marker.getRange().serialize(),
        valid: marker.isValid(),
        historyValid: marker.historyProps?.valid,
      })),
      historyShadow: layer.historyShadow ? [...layer.historyShadow] : null,
      displayRanges: markers.map((marker) =>
        marker.isDestroyed()
          ? null
          : displayMarkerLayer.getMarker(marker.id).getScreenRange().serialize(),
      ),
      bufferPositionsDirty: displayMarkerLayer.bufferMarkerPositionsDirty,
      screenPositionsDirty: displayMarkerLayer.screenPositionsDirty,
      bufferGeneration: displayMarkerLayer.bufferMarkerPositionGeneration,
      screenGeneration: displayMarkerLayer.screenPositionGeneration,
    };
  }

  function compare(result, action) {
    for (const context of result) action(context);
    assert.deepEqual(result[1].trace, result[0].trace);
    assert.deepEqual(state(result[1]), state(result[0]));
  }

  for (const destroyInvalidatedMarkers of [false, true]) {
    it(`preserves invalidation, boundary, history and event semantics with destruction ${destroyInvalidatedMarkers}`, () => {
      const result = pair(
        ({ mark }) => {
          for (const invalidate of Strategies) {
            for (const exclusive of [false, true]) {
              for (const range of [
                [
                  [0, 0],
                  [0, 1],
                ],
                [
                  [0, 2],
                  [0, 4],
                ],
                [
                  [0, 2],
                  [0, 8],
                ],
                [
                  [0, 5],
                  [0, 6],
                ],
                [
                  [0, 7],
                  [0, 9],
                ],
                [
                  [1, 2],
                  [1, 5],
                ],
                [
                  [0, 4],
                  [0, 4],
                ],
              ]) {
                mark(range, { invalidate, exclusive, reversed: !exclusive, label: invalidate });
              }
              mark([0, 4], { invalidate, exclusive }, true);
              mark([0, 7], { invalidate, exclusive }, true);
            }
          }
        },
        { destroyInvalidatedMarkers },
      );
      for (const [range, text] of [
        [
          [
            [0, 4],
            [0, 4],
          ],
          "X",
        ],
        [
          [
            [0, 4],
            [0, 7],
          ],
          "YZ",
        ],
        [
          [
            [0, 4],
            [1, 4],
          ],
          "Q\nRS",
        ],
      ]) {
        compare(result, ({ buffer }) => buffer.setTextInRange(range, text));
        compare(result, ({ buffer }) => buffer.undo());
        compare(result, ({ buffer }) => buffer.redo());
        compare(result, ({ buffer }) => buffer.undo());
      }
      assert.ok(result[1].packedResults.length > 0);
      const trace = result[1].trace;
      const firstSplice = trace.findIndex(([event]) => event === "splice");
      assert.deepEqual(trace[firstSplice - 1], ["bufferMarkerRangesDidChange"]);
      assert.equal(
        trace.some(([event]) => event === "intersect"),
        false,
      );
    });
  }

  for (const maintainHistory of [false, true]) {
    it(`keeps null-result geometry changes and display events with history ${maintainHistory}`, () => {
      const result = pair(
        ({ mark }) => {
          mark(
            [
              [1, 2],
              [1, 5],
            ],
            { invalidate: "never" },
          );
          mark([2, 2], { invalidate: "touch" }, true);
        },
        { maintainHistory },
      );
      compare(result, ({ buffer }) => buffer.insert([0, 1], "XX\nYY"));
      assert.deepEqual(result[1].packedResults, [null]);
      assert.deepEqual(result[1].markers[0].getRange().serialize(), [
        [2, 2],
        [2, 5],
      ]);
      assert.equal(
        result[1].trace.some(([event]) => event === "marker-change"),
        true,
      );
      assert.equal(result[1].displayMarkerLayer.bufferMarkerPositionsDirty, false);
      compare(result, ({ buffer }) => buffer.undo());
      compare(result, ({ buffer }) => buffer.redo());
    });
  }

  it("restores marker identities and properties after nested transactions and serialization", () => {
    const result = pair(({ mark }) => {
      mark(
        [
          [0, 3],
          [0, 8],
        ],
        { invalidate: "inside", label: "initial" },
      );
      mark([1, 2], { invalidate: "never" }, true);
    });
    compare(result, ({ buffer, markers, mark }) => {
      buffer.transact(() => {
        buffer.insert([0, 2], "XYZ");
        buffer.transact(() => {
          markers[0].setProperties({ label: "changed" });
          markers[1].setHeadPosition([2, 3]);
          buffer.delete([
            [1, 1],
            [1, 5],
          ]);
          mark(
            [
              [2, 1],
              [2, 5],
            ],
            { invalidate: "touch" },
          );
        });
        markers[1].destroy();
      });
    });
    compare(result, ({ buffer }) => buffer.undo());
    for (const { layer, markers } of result) {
      assert.equal(layer.getMarker(markers[0].id), markers[0]);
      assert.equal(layer.getMarker(markers[1].id), markers[1]);
      assert.deepEqual(markers[0].getProperties(), { label: "initial" });
    }
    compare(result, ({ buffer }) => buffer.redo());
    const restored = result.map(({ buffer, layer }) => {
      const targetBuffer = new TextBuffer({ text: buffer.getText() });
      contexts.push({ buffer: targetBuffer });
      return MarkerLayer.deserialize(targetBuffer, plain(layer.serialize()));
    });
    assert.deepEqual(plain(restored[1].serialize()), plain(restored[0].serialize()));
    for (let index = 0; index < restored.length; index++) {
      assert.deepEqual(plain(restored[index].serialize()), plain(result[index].layer.serialize()));
      restored[index].destroy();
    }
  });

  it("keeps throwing change listeners and later display caches identical", () => {
    const result = pair(({ mark }) => {
      mark([1, 2], { invalidate: "never" }, true);
      mark([2, 3], { invalidate: "never" }, true);
    });
    const subscriptions = result.map(({ markers }) =>
      markers[0].onDidChange(() => {
        throw new Error("marker observer");
      }),
    );
    compare(result, ({ buffer }) => {
      assert.throws(() => buffer.insert([0, 0], "X\n"), { message: "marker observer" });
    });
    for (const { displayMarkerLayer, markers } of result) {
      assert.equal(displayMarkerLayer.bufferMarkerPositionsDirty, true);
      assert.deepEqual(
        displayMarkerLayer.getMarker(markers[1].id).getHeadBufferPosition().serialize(),
        markers[1].getHeadPosition().serialize(),
      );
    }
    for (const subscription of subscriptions) subscription.dispose();
    compare(result, ({ buffer }) => buffer.insert([0, 0], "Y\n"));
    for (const { displayMarkerLayer } of result) {
      assert.equal(displayMarkerLayer.bufferMarkerPositionsDirty, false);
    }
  });

  it("preserves reentrant text changes and marker destruction in change callbacks", () => {
    const result = pair((context) => {
      const first = context.mark(
        [
          [0, 2],
          [0, 5],
        ],
        { invalidate: "never" },
      );
      const second = context.mark([1, 3], { invalidate: "never" }, true);
      let changed = false;
      first.onDidChange(() => {
        if (changed) return;
        changed = true;
        second.destroy();
        context.buffer.transact(() => context.buffer.insert([2, 0], "XYZ"));
      });
    });
    compare(result, ({ buffer }) => buffer.insert([0, 3], "X"));
    assert.equal(result[1].markers[1].isDestroyed(), true);
    compare(result, ({ buffer }) => buffer.undo());
    compare(result, ({ buffer }) => buffer.redo());
  });

  it("keeps later touched markers missing after destruction in an earlier destroy callback", () => {
    const result = pair(
      ({ mark }) => {
        const first = mark(
          [
            [0, 2],
            [0, 5],
          ],
          { invalidate: "touch" },
        );
        const second = mark(
          [
            [0, 3],
            [0, 6],
          ],
          { invalidate: "touch" },
        );
        first.onDidDestroy(() => second.destroy());
      },
      { destroyInvalidatedMarkers: true },
    );
    compare(result, ({ layer }) => {
      assert.throws(
        () => layer.splice(Point(0, 3), Point(0, 1), Point(0, 2)),
        (error) => error instanceof TypeError && /getInvalidationStrategy/.test(error.message),
      );
    });
    assert.equal(
      result[1].markers.every((marker) => marker.isDestroyed()),
      true,
    );
  });

  it("propagates a throwing destroy callback before handling later touched markers", () => {
    const result = pair(
      ({ mark }) => {
        mark(
          [
            [0, 2],
            [0, 5],
          ],
          { invalidate: "touch" },
        );
        mark(
          [
            [0, 3],
            [0, 6],
          ],
          { invalidate: "touch" },
        );
      },
      { destroyInvalidatedMarkers: true },
    );
    const subscriptions = result.map(({ markers }) =>
      markers[0].onDidDestroy(() => {
        throw new Error("destroy observer");
      }),
    );
    compare(result, ({ layer }) => {
      assert.throws(() => layer.splice(Point(0, 3), Point(0, 1), Point(0, 2)), {
        message: "destroy observer",
      });
    });
    for (const subscription of subscriptions) subscription.dispose();
    for (const { markers } of result) {
      assert.equal(markers[0].isDestroyed(), true);
      assert.equal(markers[1].isDestroyed(), false);
    }
  });

  it("preserves property-key coercion for object-valued invalidation strategies", () => {
    const result = pair(({ mark, trace }) => {
      mark(
        [
          [0, 2],
          [0, 6],
        ],
        {
          invalidate: {
            toString: () => {
              trace.push(["coerce-invalidation-key"]);
              return "inside";
            },
          },
        },
      );
    });
    compare(result, ({ buffer }) => buffer.insert([0, 3], "X"));
    for (const { markers, trace } of result) {
      assert.equal(markers[0].isValid(), false);
      assert.equal(trace.filter(([event]) => event === "coerce-invalidation-key").length, 1);
    }
  });

  it("preserves errors for numeric invalidation flags inherited from Object.prototype", () => {
    const key = "packedSpliceInheritedFlag";
    Object.defineProperty(Object.prototype, key, { configurable: true, value: 1 });
    try {
      const result = pair(({ mark }) => {
        mark(
          [
            [0, 2],
            [0, 6],
          ],
          { invalidate: key },
        );
      });
      compare(result, ({ layer }) => {
        assert.throws(() => layer.splice(Point(0, 3), Point(0, 1), Point(0, 2)), TypeError);
      });
    } finally {
      delete Object.prototype[key];
    }
  });

  for (const invalidate of ["toString", "constructor", "__proto__"]) {
    it(`preserves the legacy error for inherited invalidation key ${invalidate}`, () => {
      const result = pair(({ mark }) => {
        mark(
          [
            [0, 2],
            [0, 6],
          ],
          { invalidate },
        );
      });
      compare(result, ({ layer }) => {
        assert.throws(() => layer.splice(Point(0, 3), Point(0, 1), Point(0, 2)), TypeError);
      });
    });
  }
});
