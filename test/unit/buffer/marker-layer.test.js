const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createBuffer } = require("../../helpers/text-buffer");

describe("MarkerLayer", function () {
  let buffer, layer1, layer2;

  beforeEach(function (t) {
    buffer = createBuffer(t, "abcdefghijklmnopqrstuvwxyz");
    layer1 = buffer.addMarkerLayer();
    layer2 = buffer.addMarkerLayer();
  });

  it("skips distant column edits but still publishes updates and moves a same-row suffix", (t) => {
    buffer.setText("abc\ndef\nghi");
    const early = layer1.markRange([
      [0, 0],
      [0, 2],
    ]);
    const late = layer2.markRange([
      [2, 1],
      [2, 3],
    ]);
    const first = t.mock.method(layer1.index, "splicePacked");
    const last = t.mock.method(layer2.index, "splicePacked");
    const update = t.mock.fn();
    layer2.onDidUpdate(update);
    buffer.insert([1, 1], "x");
    assert.equal(first.mock.callCount(), 0);
    assert.equal(last.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 1);
    buffer.insert([0, 2], "!");
    assert.equal(first.mock.callCount(), 1, "an edit at a closed endpoint touches the marker");
    assert.equal(early.getEndPosition().column, 3);
    buffer.insert([2, 0], "xy");
    assert.equal(last.mock.callCount(), 1);
    assert.deepEqual(late.getRange().serialize(), [
      [2, 3],
      [2, 5],
    ]);
    buffer.insert([1, 2], "\n");
    assert.deepEqual(late.getRange().serialize(), [
      [3, 3],
      [3, 5],
    ]);
    buffer.undo();
    buffer.undo();
    assert.deepEqual(late.getRange().serialize(), [
      [2, 1],
      [2, 3],
    ]);
  });

  it("ensures that marker ids are unique across layers", function () {
    for (let i = 0; i < 5; i++) {
      buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      layer1.markRange([
        [0, 4],
        [0, 7],
      ]);
      layer2.markRange([
        [0, 5],
        [0, 8],
      ]);
    }

    const ids = buffer
      .getMarkers()
      .concat(layer1.getMarkers())
      .concat(layer2.getMarkers())
      .map((marker) => marker.id);

    assert.equal(new Set(ids).size, ids.length);
  });

  it("skips empty indexes while retaining update events and later marker movement", function (t) {
    const splice = t.mock.method(layer1.index, "splicePacked");
    const updated = t.mock.fn();
    layer1.onDidUpdate(updated);
    buffer.transact(() => {
      for (let i = 0; i < 100; i++) buffer.insert([0, 0], " ");
    });
    assert.equal(splice.mock.callCount(), 0);
    assert.equal(updated.mock.callCount(), 1);
    const marker = layer1.markRange(
      [
        [0, 102],
        [0, 105],
      ],
      { invalidate: "never" },
    );
    buffer.insert([0, 0], "abc");
    assert.equal(splice.mock.callCount(), 1);
    assert.deepEqual(marker.getRange().serialize(), [
      [0, 105],
      [0, 108],
    ]);
    buffer.undo();
    assert.deepEqual(marker.getRange().serialize(), [
      [0, 102],
      [0, 105],
    ]);
    marker.destroy();
    splice.mock.resetCalls();
    buffer.insert([0, 0], "next");
    assert.equal(splice.mock.callCount(), 0);
  });

  it("updates each layer's markers when the text changes", function () {
    const defaultMarker = buffer.markRange([
      [0, 3],
      [0, 6],
    ]);
    const layer1Marker = layer1.markRange([
      [0, 4],
      [0, 7],
    ]);
    const layer2Marker = layer2.markRange([
      [0, 5],
      [0, 8],
    ]);

    buffer.setTextInRange(
      [
        [0, 1],
        [0, 2],
      ],
      "BBB",
    );
    assert.deepEqual(defaultMarker.getRange().serialize(), [
      [0, 5],
      [0, 8],
    ]);
    assert.deepEqual(layer1Marker.getRange().serialize(), [
      [0, 6],
      [0, 9],
    ]);
    assert.deepEqual(layer2Marker.getRange().serialize(), [
      [0, 7],
      [0, 10],
    ]);

    layer2.destroy();
    assert.equal(layer2.isAlive(), false);
    assert.equal(layer2.isDestroyed(), true);

    assert.equal(layer1.isAlive(), true);
    assert.equal(layer1.isDestroyed(), false);

    buffer.undo();
    assert.deepEqual(defaultMarker.getRange().serialize(), [
      [0, 3],
      [0, 6],
    ]);
    assert.deepEqual(layer1Marker.getRange().serialize(), [
      [0, 4],
      [0, 7],
    ]);

    assert.equal(layer2Marker.isDestroyed(), true);
    assert.deepEqual(layer2Marker.getRange().serialize(), [
      [0, 0],
      [0, 0],
    ]);
  });

  it("emits onDidCreateMarker events synchronously when markers are created", function () {
    const createdMarkers = [];
    layer1.onDidCreateMarker((marker) => createdMarkers.push(marker));
    const marker = layer1.markRange([
      [0, 1],
      [2, 3],
    ]);
    assert.deepEqual(createdMarkers, [marker]);
  });

  it("does not emit marker events on the TextBuffer for non-default layers", function () {
    let updateEventCount;
    let createEventCount = (updateEventCount = 0);
    buffer.onDidCreateMarker(() => createEventCount++);
    buffer.onDidUpdateMarkers(() => updateEventCount++);

    const marker1 = buffer.markRange([
      [0, 1],
      [0, 2],
    ]);
    marker1.setRange([
      [0, 1],
      [0, 3],
    ]);

    assert.equal(createEventCount, 1);
    assert.equal(updateEventCount, 2);

    const marker2 = layer1.markRange([
      [0, 1],
      [0, 2],
    ]);
    marker2.setRange([
      [0, 1],
      [0, 3],
    ]);

    assert.equal(createEventCount, 1);
    assert.equal(updateEventCount, 2);
  });

  describe("when destroyInvalidatedMarkers is enabled for the layer", () => {
    it("destroys markers when they are invalidated via a splice", function () {
      const layer3 = buffer.addMarkerLayer({ destroyInvalidatedMarkers: true });

      const marker1 = layer3.markRange(
        [
          [0, 0],
          [0, 3],
        ],
        { invalidate: "inside" },
      );
      const marker2 = layer3.markRange(
        [
          [0, 2],
          [0, 6],
        ],
        { invalidate: "inside" },
      );

      const destroyedMarkers = [];
      marker1.onDidDestroy(() => destroyedMarkers.push(marker1));
      marker2.onDidDestroy(() => destroyedMarkers.push(marker2));

      buffer.insert([0, 5], "x");

      assert.deepEqual(destroyedMarkers, [marker2]);
      assert.equal(marker2.isDestroyed(), true);
      assert.equal(marker1.isDestroyed(), false);
    });
  });

  describe("when maintainHistory is enabled for the layer", function () {
    let layer3 = null;

    beforeEach(() => {
      return (layer3 = buffer.addMarkerLayer({ maintainHistory: true }));
    });

    // History snapshots read the layer's shadow ranges instead of paying the
    // index dump. The shadow is bookkeeping duplicated from the index,
    // so pin their agreement across every mutation shape here; the randomized
    // referee is `LUMINE_VERIFY_MARKER_SNAPSHOTS=1`, which compares the two on
    // every snapshot the whole suite takes.
    describe("history snapshot shadow", () => {
      const MarkerLayer = require("../../../src/buffer/markers/marker-layer");

      const expectShadowAgreesWithIndex = (layer) => {
        const lazy = MarkerLayer.materializeSnapshot(layer.createSnapshot());
        const eager = layer.createEagerSnapshot();
        assert.deepEqual(Object.keys(lazy).sort(), Object.keys(eager).sort());
        for (const id of Object.keys(eager)) {
          assert.deepEqual(lazy[id].range, eager[id].range);
          assert.equal(lazy[id].valid, eager[id].valid);
          assert.equal(lazy[id].marker, eager[id].marker);
        }
      };

      it("updates row-local history without visiting markers elsewhere in the file", (t) => {
        buffer.setText("abcdefghij\n".repeat(1000));
        for (let row = 0; row < 1000; row++) {
          layer3.markRange([
            [row, 7],
            [row, 9],
          ]);
        }
        // Spanning markers and endpoints touching the edit use the index's
        // affinity rules; only untouched starts on the last row translate.
        for (const range of [
          [
            [498, 1],
            [501, 9],
          ],
          [
            [499, 1],
            [500, 8],
          ],
          [
            [500, 8],
            [501, 9],
          ],
          [
            [500, 1],
            [500, 3],
          ],
          [
            [500, 3],
            [500, 3],
          ],
          [
            [500, 3],
            [500, 5],
          ],
        ]) {
          for (const exclusive of [false, true]) layer3.markRange(range, { exclusive });
        }
        const retained = layer3.createSnapshot();
        const expected = MarkerLayer.materializeSnapshot(retained);
        const iteration = t.mock.method(layer3.historyShadow, Symbol.iterator, () => {
          throw new Error("Row-local edit scanned the full history map");
        });
        buffer.insert([500, 3], "XY");
        buffer.setTextInRange(
          [
            [499, 4],
            [500, 4],
          ],
          "x\nyyyyy",
        );
        buffer.setTextInRange(
          [
            [500, 1],
            [500, 6],
          ],
          "",
        );
        assert.equal(iteration.mock.callCount(), 0);
        expectShadowAgreesWithIndex(layer3);
        assert.deepEqual(MarkerLayer.materializeSnapshot(retained), expected);
        for (let i = 0; i < 3; i++) {
          buffer.undo();
          expectShadowAgreesWithIndex(layer3);
        }
        for (let i = 0; i < 3; i++) {
          buffer.redo();
          expectShadowAgreesWithIndex(layer3);
        }
      });

      it("reuses splice intersections for history without querying them twice", (t) => {
        buffer.setText("abcdefghij\n".repeat(20));
        for (const invalidate of ["never", "touch", "inside", "overlap", "surround"]) {
          for (const exclusive of [false, true]) {
            layer3.markRange(
              [
                [1, 2],
                [3, 7],
              ],
              { invalidate, exclusive },
            );
            layer3.markPosition([2, 4], { invalidate, exclusive });
          }
        }
        const query = t.mock.method(layer3.index, "findIntersecting", () => {
          throw new Error("Redundant query");
        });
        buffer.setTextInRange(
          [
            [1, 5],
            [3, 1],
          ],
          "x\ny",
        );
        expectShadowAgreesWithIndex(layer3);
        buffer.undo();
        expectShadowAgreesWithIndex(layer3);
        buffer.redo();
        expectShadowAgreesWithIndex(layer3);
        assert.equal(query.mock.callCount(), 0);
      });

      it("stays exact through creates, destroys, explicit moves and splices", () => {
        buffer.setText("one two\nthree four\nfive six\n");
        const kept = layer3.markRange([
          [0, 0],
          [0, 3],
        ]);
        const doomed = layer3.markRange([
          [1, 0],
          [1, 5],
        ]);
        layer3.markRange(
          [
            [2, 0],
            [2, 4],
          ],
          { invalidate: "never" },
        );
        expectShadowAgreesWithIndex(layer3);

        // A deletion collapsing one marker, shifting another.
        buffer.transact(() =>
          buffer.setTextInRange(
            [
              [1, 2],
              [2, 2],
            ],
            "",
          ),
        );
        expectShadowAgreesWithIndex(layer3);

        kept.setRange([
          [0, 1],
          [1, 1],
        ]);
        doomed.destroy();
        expectShadowAgreesWithIndex(layer3);

        buffer.undo();
        expectShadowAgreesWithIndex(layer3);
        buffer.redo();
        expectShadowAgreesWithIndex(layer3);

        layer3.clear();
        expectShadowAgreesWithIndex(layer3);
      });

      it("is rebuilt when history is enabled on a layer built without it", () => {
        const layer = buffer.addMarkerLayer();
        layer.markRange([
          [0, 2],
          [0, 9],
        ]);
        assert.equal(layer.historyShadow, null);

        layer.enableHistorySnapshots();
        assert.equal(layer.maintainHistory, true);
        expectShadowAgreesWithIndex(layer);
      });

      it("keeps retained snapshots unchanged through range, property and lifetime changes", () => {
        buffer.setText("abcd\n".repeat(320));
        const markers = Array.from({ length: 300 }, (_, row) =>
          layer3.markRange(
            [
              [row, 0],
              [row, 2],
            ],
            { label: `marker-${row}` },
          ),
        );
        const before = layer3.createSnapshot();
        const expected = MarkerLayer.materializeSnapshot(before);
        markers[0].setRange([
          [0, 1],
          [0, 3],
        ]);
        markers[128].setProperties({ label: "changed" });
        markers[256].destroy();
        buffer.insert([0, 0], "new\n");
        expectShadowAgreesWithIndex(layer3);
        layer3.clear();
        layer3.markPosition([1, 1]);
        expectShadowAgreesWithIndex(layer3);
        const retained = MarkerLayer.materializeSnapshot(before);
        assert.deepEqual(Object.keys(retained), Object.keys(expected));
        for (const id of Object.keys(expected)) {
          assert.deepEqual(retained[id].range, expected[id].range);
          assert.deepEqual(retained[id].properties, expected[id].properties);
          assert.equal(retained[id].marker, expected[id].marker);
        }
        layer3.restoreFromSnapshot(before);
        expectShadowAgreesWithIndex(layer3);
        for (const marker of markers) {
          assert.equal(layer3.getMarker(marker.id), marker);
          assert.deepEqual(marker.getRange(), expected[marker.id].range);
          assert.deepEqual(marker.getProperties(), expected[marker.id].properties);
        }
      });

      it("preserves earlier snapshots across deterministic edits, undo, redo and nested aborts", () => {
        buffer.setText("abcd\n".repeat(320));
        for (let row = 0; row < 300; row++) {
          layer3.markRange(
            [
              [row, 0],
              [row, 2],
            ],
            { invalidate: "never" },
          );
        }
        let seed = 19;
        const random = (limit) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed % limit;
        };
        const retained = [];
        for (let step = 0; step < 80; step++) {
          if (step % 10 === 0) {
            const snapshot = layer3.createSnapshot();
            retained.push([snapshot, MarkerLayer.materializeSnapshot(snapshot)]);
          }
          const row = random(buffer.getLineCount() - 1);
          buffer.transact(() => {
            buffer.insert([row, 1], step % 3 === 0 ? "x\ny" : "x");
            buffer.transact(() => {
              buffer.insert([0, 0], "discarded\n");
              buffer.abortTransaction();
            });
          });
          expectShadowAgreesWithIndex(layer3);
          if (step % 4 === 0) {
            buffer.undo();
            expectShadowAgreesWithIndex(layer3);
            buffer.redo();
            expectShadowAgreesWithIndex(layer3);
          }
        }
        for (const [snapshot, expected] of retained) {
          const actual = MarkerLayer.materializeSnapshot(snapshot);
          for (const id of Object.keys(expected)) {
            assert.deepEqual(actual[id].range, expected[id].range);
            assert.equal(actual[id].marker, expected[id].marker);
          }
        }
      });
    });

    it("restores the state of all markers in the layer on undo and redo", function () {
      buffer.setText("");
      buffer.transact(() => buffer.append("foo"));
      layer3 = buffer.addMarkerLayer({ maintainHistory: true });

      const marker1 = layer3.markRange(
        [
          [0, 0],
          [0, 0],
        ],
        { invalidate: "never" },
      );
      const marker2 = layer3.markRange(
        [
          [0, 0],
          [0, 0],
        ],
        { invalidate: "never" },
      );

      let marker2ChangeCount = 0;
      marker2.onDidChange(() => marker2ChangeCount++);

      buffer.transact(function () {
        buffer.append("\n");
        buffer.append("bar");

        marker1.destroy();
        marker2.setRange([
          [0, 2],
          [0, 3],
        ]);
        layer3.markRange(
          [
            [0, 0],
            [0, 3],
          ],
          { invalidate: "never" },
        );
        layer3.markRange(
          [
            [1, 0],
            [1, 3],
          ],
          { invalidate: "never" },
        );
        assert.equal(marker2ChangeCount, 1);
      });

      let createdMarker = null;
      layer3.onDidCreateMarker((m) => (createdMarker = m));
      buffer.undo();

      assert.equal(buffer.getText(), "foo");
      assert.equal(marker1.isDestroyed(), false);
      assert.equal(createdMarker, marker1);
      let markers = layer3.findMarkers({});
      assert.equal(markers.length, 2);
      assert.equal(markers[0], marker1);
      assert.deepEqual(markers[0].getRange().serialize(), [
        [0, 0],
        [0, 0],
      ]);
      assert.deepEqual(markers[1].getRange().serialize(), [
        [0, 0],
        [0, 0],
      ]);
      assert.equal(marker2ChangeCount, 2);

      buffer.redo();

      assert.equal(buffer.getText(), "foo\nbar");
      markers = layer3.findMarkers({});
      assert.equal(markers.length, 3);
      assert.deepEqual(markers[0].getRange().serialize(), [
        [0, 0],
        [0, 3],
      ]);
      assert.deepEqual(markers[1].getRange().serialize(), [
        [0, 2],
        [0, 3],
      ]);
      assert.deepEqual(markers[2].getRange().serialize(), [
        [1, 0],
        [1, 3],
      ]);
    });

    it("does not undo marker manipulations that aren't associated with text changes", function () {
      const marker = layer3.markRange([
        [0, 6],
        [0, 9],
      ]);

      // Can't undo changes in a transaction without other buffer changes
      buffer.transact(() =>
        marker.setRange([
          [0, 4],
          [0, 20],
        ]),
      );
      buffer.undo();
      assert.deepEqual(marker.getRange().serialize(), [
        [0, 4],
        [0, 20],
      ]);

      // Can undo changes in a transaction with other buffer changes
      buffer.transact(function () {
        marker.setRange([
          [0, 5],
          [0, 9],
        ]);
        buffer.setTextInRange(
          [
            [0, 2],
            [0, 3],
          ],
          "XYZ",
        );
        marker.setRange([
          [0, 8],
          [0, 12],
        ]);
      });

      buffer.undo();
      assert.deepEqual(marker.getRange().serialize(), [
        [0, 4],
        [0, 20],
      ]);

      buffer.redo();
      assert.deepEqual(marker.getRange().serialize(), [
        [0, 8],
        [0, 12],
      ]);
    });

    it("ignores snapshot references to marker layers that no longer exist", function () {
      const original = buffer.getText();
      layer3.markRange([
        [0, 6],
        [0, 9],
      ]);
      buffer.append("stuff");
      layer3.destroy();

      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), original);
      assert.equal(buffer.getMarkerLayer(layer3.id), undefined);
      assert.equal(buffer.redo(), true);
      assert.equal(buffer.getText(), original + "stuff");
      assert.equal(buffer.getMarkerLayer(layer3.id), undefined);
    });
  });

  describe("when a role is provided for the layer", () => {
    it("getRole() returns its role and keeps track of ids of 'selections' role", function () {
      assert.equal(buffer.selectionsMarkerLayerIds.size, 0);

      const selectionsMarkerLayer1 = buffer.addMarkerLayer({ role: "selections" });
      assert.equal(selectionsMarkerLayer1.getRole(), "selections");

      assert.equal(buffer.addMarkerLayer({ role: "role-1" }).getRole(), "role-1");
      assert.equal(buffer.addMarkerLayer().getRole(), undefined);

      assert.equal(buffer.selectionsMarkerLayerIds.size, 1);
      assert.equal(buffer.selectionsMarkerLayerIds.has(selectionsMarkerLayer1.id), true);

      const selectionsMarkerLayer2 = buffer.addMarkerLayer({ role: "selections" });
      assert.equal(selectionsMarkerLayer2.getRole(), "selections");

      assert.equal(buffer.selectionsMarkerLayerIds.size, 2);
      assert.equal(buffer.selectionsMarkerLayerIds.has(selectionsMarkerLayer2.id), true);

      selectionsMarkerLayer1.destroy();
      selectionsMarkerLayer2.destroy();
      assert.equal(buffer.selectionsMarkerLayerIds.size, 2);
      assert.equal(buffer.selectionsMarkerLayerIds.has(selectionsMarkerLayer1.id), true);
      assert.equal(buffer.selectionsMarkerLayerIds.has(selectionsMarkerLayer2.id), true);
    });
  });

  describe("::findMarkers(params)", () => {
    it("does not find markers from other layers", () => {
      const defaultMarker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      const layer1Marker = layer1.markRange([
        [0, 3],
        [0, 6],
      ]);
      const layer2Marker = layer2.markRange([
        [0, 3],
        [0, 6],
      ]);

      assert.deepEqual(buffer.findMarkers({ containsPoint: [0, 4] }), [defaultMarker]);
      assert.deepEqual(layer1.findMarkers({ containsPoint: [0, 4] }), [layer1Marker]);
      assert.deepEqual(layer2.findMarkers({ containsPoint: [0, 4] }), [layer2Marker]);
    });

    it("does not mutate the params object, so it can be reused across calls", () => {
      const marker1 = layer1.markRange(
        [
          [0, 3],
          [0, 6],
        ],
        { class: "a" },
      );
      layer1.markRange(
        [
          [0, 10],
          [0, 12],
        ],
        { class: "b" },
      );

      const params = { containsPoint: [0, 4], class: "a" };
      assert.deepEqual(layer1.findMarkers(params), [marker1]);
      assert.deepEqual(params, { containsPoint: [0, 4], class: "a" });
      assert.deepEqual(layer1.findMarkers(params), [marker1]);
    });
  });

  describe("::onDidUpdate", () => {
    it("notifies observers at the end of the outermost transaction when markers are created, updated, or destroyed", function () {
      let marker1, marker2;

      const displayLayer = buffer.addDisplayLayer();
      let displayLayerDidChange = false;

      let changeCount = 0;
      buffer.onDidChange(() => changeCount++);

      let updateCount = 0;
      layer1.onDidUpdate(function () {
        updateCount++;
        if (updateCount === 1) {
          assert.equal(changeCount, 0);
          buffer.transact(function () {
            marker1.setRange([
              [1, 2],
              [3, 4],
            ]);
            marker2.setRange([
              [4, 5],
              [6, 7],
            ]);
          });
        } else if (updateCount === 2) {
          assert.equal(changeCount, 0);
          buffer.transact(function () {
            buffer.insert([0, 1], "xxx");
            buffer.insert([0, 1], "yyy");
          });
        } else if (updateCount === 3) {
          assert.equal(changeCount, 1);
          marker1.destroy();
          marker2.destroy();
        } else if (updateCount === 7) {
          assert.equal(changeCount, 2);
          assert.equal(
            displayLayerDidChange,
            true,
            "Display layer was updated after marker layer.",
          );
        }
      });

      buffer.transact(() =>
        buffer.transact(function () {
          marker1 = layer1.markRange([
            [0, 2],
            [0, 4],
          ]);
          marker2 = layer1.markRange([
            [0, 6],
            [0, 8],
          ]);
        }),
      );

      assert.equal(updateCount, 5);

      // update events happen immediately when there is no parent transaction
      layer1.markRange([
        [0, 2],
        [0, 4],
      ]);
      assert.equal(updateCount, 6);

      // update events happen after updating display layers when there is no parent transaction.
      displayLayer.onDidChange(() => (displayLayerDidChange = true));
      buffer.undo();
      assert.equal(updateCount, 7);
    });
  });

  describe("::clear()", () => {
    for (const operation of ["clear", "destroy"]) {
      it(`continues to retire markers in every view when a ${operation} observer throws`, () => {
        const firstView = buffer.addDisplayLayer().getMarkerLayer(layer1.id);
        const secondView = buffer.addDisplayLayer().getMarkerLayer(layer1.id);
        const markers = [1, 2, 3].map((column) => layer1.markPosition([0, column]));
        const views = [firstView, secondView];
        const shown = views.flatMap((layer) => markers.map((marker) => layer.getMarker(marker.id)));
        const events = [];
        const onDestroy = (name) => {
          events.push(name);
          if (name === "source" || name === "view 1") throw new Error(name);
        };
        markers[0].onDidDestroy(() => onDestroy("source"));
        for (const [i, marker] of shown.entries())
          marker.onDidDestroy(() => onDestroy("view " + i));
        assert.throws(() => layer1[operation](), AggregateError);
        assert.equal(events.length, shown.length + 1);
        assert.equal(new Set(events).size, events.length);
        for (const layer of [layer1, ...views]) {
          assert.equal(layer.isDestroyed(), operation === "destroy");
          assert.deepEqual(layer.getMarkers(), []);
        }
        if (operation === "clear") {
          const fresh = layer1.markPosition([0, 0]);
          for (const view of views) assert.ok(view.getMarker(fresh.id));
        }
      });
    }

    it("finishes disposing an owned view layer after its marker observer throws", () => {
      const display = buffer.addDisplayLayer();
      const layer = display.addMarkerLayer();
      const failure = new Error("observer");
      layer.markBufferPosition([0, 0]).onDidDestroy(() => {
        throw failure;
      });
      assert.throws(
        () => layer.destroy(),
        (error) => error === failure,
      );
      assert.equal(layer.isDestroyed(), true);
      assert.equal(layer.bufferMarkerLayer.isDestroyed(), true);
      assert.equal(buffer.getMarkerLayer(layer.id), undefined);
      assert.equal(display.getMarkerLayer(layer.id), undefined);
    });

    for (const removal of ["clear", "destroy"]) {
      it(`starts fresh change subscriptions when undo restores a marker after ${removal}`, () => {
        const layer = buffer.addMarkerLayer({ maintainHistory: true });
        const marker = layer.markPosition([0, 3]);
        const retired = [];
        const old = marker.onDidChange((event) => retired.push(event));

        buffer.transact(() => {
          buffer.append("!");
          if (removal === "clear") layer.clear();
          else marker.destroy();
        });
        assert.ok(marker.isDestroyed());
        assert.equal(layer.markersWithChangeListeners.size, 0);
        assert.equal(buffer.undo(), true);
        assert.equal(layer.getMarker(marker.id), marker);

        const positions = [];
        marker.onDidChange(({ newHeadPosition }) => positions.push(newHeadPosition.column));
        old.dispose();
        buffer.insert([0, 0], "x");
        assert.deepEqual(retired, []);
        assert.deepEqual(positions, [4]);
      });
    }

    it("destroys all of the layer's markers", async function (t) {
      const { promise, resolve: done } = Promise.withResolvers();
      buffer = createBuffer(t, "abc");
      const displayLayer = buffer.addDisplayLayer();
      const markerLayer = buffer.addMarkerLayer();
      const displayMarkerLayer = displayLayer.getMarkerLayer(markerLayer.id);
      const marker1 = markerLayer.markRange([
        [0, 1],
        [0, 2],
      ]);
      const marker2 = markerLayer.markRange([
        [0, 1],
        [0, 2],
      ]);
      const marker3 = markerLayer.markRange([
        [0, 1],
        [0, 2],
      ]);
      const displayMarker1 = displayMarkerLayer.getMarker(marker1.id);
      // intentionally omit a display marker for marker2 just to cover that case
      const displayMarker3 = displayMarkerLayer.getMarker(marker3.id);

      let marker1DestroyCount = 0;
      let marker2DestroyCount = 0;
      let displayMarker1DestroyCount = 0;
      let displayMarker3DestroyCount = 0;
      let markerLayerUpdateCount = 0;
      let displayMarkerLayerUpdateCount = 0;
      marker1.onDidDestroy(() => marker1DestroyCount++);
      marker2.onDidDestroy(() => marker2DestroyCount++);
      displayMarker1.onDidDestroy(() => displayMarker1DestroyCount++);
      displayMarker3.onDidDestroy(() => displayMarker3DestroyCount++);
      markerLayer.onDidUpdate(function () {
        markerLayerUpdateCount++;
        if (markerLayerUpdateCount === 1 && displayMarkerLayerUpdateCount === 1) {
          done();
        }
      });
      displayMarkerLayer.onDidUpdate(function () {
        displayMarkerLayerUpdateCount++;
        if (markerLayerUpdateCount === 1 && displayMarkerLayerUpdateCount === 1) {
          done();
        }
      });

      markerLayer.clear();
      assert.equal(marker1.isDestroyed(), true);
      assert.equal(marker2.isDestroyed(), true);
      assert.equal(marker3.isDestroyed(), true);
      assert.equal(displayMarker1.isDestroyed(), true);
      assert.equal(displayMarker3.isDestroyed(), true);
      assert.equal(marker1DestroyCount, 1);
      assert.equal(marker2DestroyCount, 1);
      assert.equal(displayMarker1DestroyCount, 1);
      assert.equal(displayMarker3DestroyCount, 1);
      assert.deepEqual(markerLayer.getMarkers(), []);
      assert.deepEqual(displayMarkerLayer.getMarkers(), []);
      assert.equal(displayMarkerLayer.getMarker(displayMarker3.id), undefined);
      await promise;
    });
  });

  describe("::copy", function () {
    it("creates a new marker layer with markers in the same states", function () {
      const originalLayer = buffer.addMarkerLayer({ maintainHistory: true });
      originalLayer.markRange([
        [0, 1],
        [0, 3],
      ]);
      originalLayer.markPosition([0, 2]);

      const copy = originalLayer.copy();
      assert.notEqual(copy, originalLayer);

      const markers = copy.getMarkers();
      assert.equal(markers.length, 2);
      assert.deepEqual(markers[0].getRange().serialize(), [
        [0, 1],
        [0, 3],
      ]);
      assert.deepEqual(markers[1].getRange().serialize(), [
        [0, 2],
        [0, 2],
      ]);
      assert.equal(markers[1].hasTail(), false);
    });

    it("copies the marker layer role", function () {
      const originalLayer = buffer.addMarkerLayer({ maintainHistory: true, role: "selections" });
      const copy = originalLayer.copy();
      assert.notEqual(copy, originalLayer);
      assert.equal(copy.getRole(), "selections");
      assert.equal(buffer.selectionsMarkerLayerIds.has(originalLayer.id), true);
      assert.equal(buffer.selectionsMarkerLayerIds.has(copy.id), true);
      assert.equal(buffer.selectionsMarkerLayerIds.size, 2);
    });
  });

  describe("::destroy", () => {
    it("destroys the layer's markers", (t) => {
      buffer = createBuffer(t);
      const markerLayer = buffer.addMarkerLayer();

      const marker1 = markerLayer.markRange([
        [0, 0],
        [0, 0],
      ]);
      const marker2 = markerLayer.markRange([
        [0, 0],
        [0, 0],
      ]);

      const destroyListener = t.mock.fn();
      marker1.onDidDestroy(destroyListener);

      markerLayer.destroy();

      assert.notEqual(destroyListener.mock.callCount(), 0);
      assert.equal(marker1.isDestroyed(), true);

      // Markers states are updated regardless of whether they have an
      // `::onDidDestroy` listener.
      assert.equal(marker2.isDestroyed(), true);
    });
  });

  describe("trackDestructionInOnDidCreateMarkerCallbacks", () => {
    it("stores a stack trace when destroy is called during onDidCreateMarker callbacks", function () {
      layer1.onDidCreateMarker(function (m) {
        if (destroyInCreateCallback) {
          return m.destroy();
        }
      });

      layer1.trackDestructionInOnDidCreateMarkerCallbacks = true;
      var destroyInCreateCallback = true;
      const marker1 = layer1.markPosition([0, 0]);
      assert.equal(marker1.isDestroyed(), true);
      assert.notEqual(marker1.destroyStackTrace, undefined);

      destroyInCreateCallback = false;
      const marker2 = layer1.markPosition([0, 0]);
      assert.equal(marker2.isDestroyed(), false);
      assert.equal(marker2.destroyStackTrace, undefined);
      marker2.destroy();
      assert.equal(marker2.isDestroyed(), true);
      assert.equal(marker2.destroyStackTrace, undefined);

      destroyInCreateCallback = true;
      layer1.trackDestructionInOnDidCreateMarkerCallbacks = false;
      const marker3 = layer1.markPosition([0, 0]);
      assert.equal(marker3.isDestroyed(), true);
      assert.equal(marker3.destroyStackTrace, undefined);
    });
  });
});
