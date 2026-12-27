const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
function serializePositions(change) {
  return Object.fromEntries(
    Object.entries(change).map(([field, value]) => [
      field,
      field.endsWith("Position") && value ? value.serialize() : value,
    ]),
  );
}
const { createBuffer } = require("../../helpers/text-buffer");

describe("Marker", function () {
  let buffer, markerCreations, markersUpdatedCount;

  beforeEach(function (t) {
    buffer = createBuffer(t, "abcdefghijklmnopqrstuvwxyz");
    markerCreations = [];
    buffer.onDidCreateMarker((marker) => markerCreations.push(marker));
    markersUpdatedCount = 0;
    buffer.onDidUpdateMarkers(() => markersUpdatedCount++);
  });

  it("orders overlapping decorations from different marker layers by their actual ranges", () => {
    const first = buffer.addMarkerLayer();
    const second = buffer.addMarkerLayer();
    const short = first.markRange([
      [0, 2],
      [0, 6],
    ]);
    const long = second.markRange([
      [0, 2],
      [0, 12],
    ]);
    assert.doesNotThrow(() => [short, long].sort((a, b) => a.compare(b)));
    assert.ok(long.compare(short) < 0);
    assert.ok(short.compare(long) > 0);
    const removed = first.markRange([
      [0, 1],
      [0, 3],
    ]);
    removed.destroy();
    assert.doesNotThrow(() => removed.compare(short));
    assert.doesNotThrow(() => short.compare(removed));
  });

  describe("creation", function () {
    it("shares only the implicit empty properties and preserves supplied snapshots", () => {
      const layer = buffer.addMarkerLayer();
      const first = layer.markPosition([0, 1]);
      const second = layer.markRange(
        [
          [0, 3],
          [0, 5],
        ],
        { invalidate: "never" },
      );
      const empty = first.getProperties();
      assert.equal(second.getProperties(), empty);
      assert.ok(Object.isFrozen(empty));
      const supplied = {};
      const explicit = layer.createMarker(second.getRange(), { properties: supplied });
      assert.equal(explicit.getProperties(), supplied);
      assert.notEqual(explicit.getProperties(), empty);
      assert.ok(Object.isFrozen(supplied));
      const copy = second.copy();
      copy.setProperties({ label: "copy" });
      assert.deepEqual(copy.getProperties(), { label: "copy" });
      assert.equal(first.getProperties(), empty);
      assert.equal(second.getProperties(), empty);
      assert.deepEqual(empty, {});
    });

    it("isolates property events and history for markers with the same empty state", () => {
      const layer = buffer.addMarkerLayer({ maintainHistory: true });
      const first = layer.markPosition([0, 1]);
      const second = layer.markPosition([0, 3]);
      const empty = first.getProperties();
      const initial = first.getSnapshot(first.getRange());
      const changes = [];
      const others = [];
      first.onDidChange(({ oldProperties, newProperties }) =>
        changes.push([oldProperties, newProperties]),
      );
      second.onDidChange((event) => others.push(event));
      buffer.transact(() => {
        first.setProperties({ label: "first" });
        buffer.append("!");
      });
      const updated = first.getProperties();
      assert.equal(first.matchesSnapshot(initial), false);
      assert.ok(buffer.undo());
      assert.equal(first.getProperties(), empty);
      assert.ok(first.matchesSnapshot(initial));
      assert.ok(buffer.redo());
      assert.equal(first.getProperties(), updated);
      assert.equal(second.getProperties(), empty);
      assert.deepEqual(changes, [
        [empty, updated],
        [updated, empty],
        [empty, updated],
      ]);
      assert.equal(others.length, 0);
    });

    describe("TextBuffer::markRange(range, properties)", function () {
      it("creates a marker for the given range with the given properties", function () {
        const marker = buffer.markRange([
          [0, 3],
          [0, 6],
        ]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 3],
          [0, 6],
        ]);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 6]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 3]);
        assert.equal(marker.isReversed(), false);
        assert.equal(marker.hasTail(), true);
        assert.deepEqual(markerCreations, [marker]);
        assert.equal(markersUpdatedCount, 1);
      });

      it("allows a reversed marker to be created", function () {
        const marker = buffer.markRange(
          [
            [0, 3],
            [0, 6],
          ],
          { reversed: true },
        );
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 3],
          [0, 6],
        ]);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 3]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 6]);
        assert.equal(marker.isReversed(), true);
        assert.equal(marker.hasTail(), true);
      });

      it("allows an invalidation strategy to be assigned", function () {
        const marker = buffer.markRange(
          [
            [0, 3],
            [0, 6],
          ],
          { invalidate: "inside" },
        );
        assert.equal(marker.getInvalidationStrategy(), "inside");
      });

      it("allows an exclusive marker to be created independently of its invalidation strategy", function () {
        const layer = buffer.addMarkerLayer({ maintainHistory: true });
        const marker1 = layer.markRange(
          [
            [0, 3],
            [0, 6],
          ],
          { invalidate: "overlap", exclusive: true },
        );
        const marker2 = marker1.copy();
        const marker3 = marker1.copy({ exclusive: false });
        const marker4 = marker1.copy({ exclusive: null, invalidate: "inside" });

        buffer.insert([0, 3], "something");

        assert.deepEqual(marker1.getStartPosition().serialize(), [0, 12]);
        assert.equal(marker1.isExclusive(), true);
        assert.deepEqual(marker2.getStartPosition().serialize(), [0, 12]);
        assert.equal(marker2.isExclusive(), true);
        assert.deepEqual(marker3.getStartPosition().serialize(), [0, 3]);
        assert.equal(marker3.isExclusive(), false);
        assert.deepEqual(marker4.getStartPosition().serialize(), [0, 12]);
        assert.equal(marker4.isExclusive(), true);
      });

      it("allows custom state to be assigned", function () {
        const marker = buffer.markRange(
          [
            [0, 3],
            [0, 6],
          ],
          { foo: 1, bar: 2 },
        );
        assert.deepEqual(marker.getProperties(), { foo: 1, bar: 2 });
      });

      it("clips the range before creating a marker with it", function () {
        const marker = buffer.markRange([
          [-100, -100],
          [100, 100],
        ]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 0],
          [0, 26],
        ]);
      });

      it("throws an error if an invalid point is given", function () {
        const marker1 = buffer.markRange([
          [0, 1],
          [0, 2],
        ]);

        assert.throws(
          () =>
            buffer.markRange([
              [0, NaN],
              [0, 2],
            ]),
          { message: "Invalid Point: (0, NaN)" },
        );
        assert.throws(
          () =>
            buffer.markRange([
              [0, 1],
              [0, NaN],
            ]),
          { message: "Invalid Point: (0, NaN)" },
        );

        assert.deepEqual(buffer.findMarkers({}), [marker1]);
        assert.deepEqual(buffer.getMarkers(), [marker1]);
      });

      it("allows arbitrary properties to be assigned", function () {
        const marker = buffer.markRange(
          [
            [0, 6],
            [0, 8],
          ],
          { foo: "bar" },
        );
        assert.deepEqual(marker.getProperties(), { foo: "bar" });
      });
    });

    describe("TextBuffer::markPosition(position, properties)", function () {
      it("creates a tail-less marker at the given position", function () {
        const marker = buffer.markPosition([0, 6]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 6],
        ]);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 6]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 6]);
        assert.equal(marker.isReversed(), false);
        assert.equal(marker.hasTail(), false);
        assert.deepEqual(markerCreations, [marker]);
      });

      it("allows an invalidation strategy to be assigned", function () {
        const marker = buffer.markPosition([0, 3], { invalidate: "inside" });
        assert.equal(marker.getInvalidationStrategy(), "inside");
      });

      it("throws an error if an invalid point is given", function () {
        const marker1 = buffer.markPosition([0, 1]);

        assert.throws(() => buffer.markPosition([0, NaN]), { message: "Invalid Point: (0, NaN)" });

        assert.deepEqual(buffer.findMarkers({}), [marker1]);
        assert.deepEqual(buffer.getMarkers(), [marker1]);
      });

      it("allows arbitrary properties to be assigned", function () {
        const marker = buffer.markPosition([0, 6], { foo: "bar" });
        assert.deepEqual(marker.getProperties(), { foo: "bar" });
      });
    });
  });

  describe("direct updates", function () {
    let marker, changes;

    beforeEach(function () {
      marker = buffer.markRange([
        [0, 6],
        [0, 9],
      ]);
      changes = [];
      markersUpdatedCount = 0;
      marker.onDidChange((change) => changes.push(change));
    });

    describe("::setHeadPosition(position, state)", function () {
      it("sets the head position of the marker, flipping its orientation if necessary", function () {
        marker.setHeadPosition([0, 12]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 12],
        ]);
        assert.equal(marker.isReversed(), false);
        assert.equal(markersUpdatedCount, 1);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 12],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 6],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setHeadPosition([0, 3]);
        assert.equal(markersUpdatedCount, 2);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 3],
          [0, 6],
        ]);
        assert.equal(marker.isReversed(), true);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 12],
            newHeadPosition: [0, 3],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 6],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setHeadPosition([0, 9]);
        assert.equal(markersUpdatedCount, 3);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 9],
        ]);
        assert.equal(marker.isReversed(), false);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 3],
            newHeadPosition: [0, 9],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 6],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);
      });

      it("does not give the marker a tail if it doesn't have one already", function () {
        marker.clearTail();
        assert.equal(marker.hasTail(), false);
        marker.setHeadPosition([0, 15]);
        assert.equal(marker.hasTail(), false);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 15],
          [0, 15],
        ]);
      });

      it("does not notify ::onDidChange observers and returns false if the position isn't actually changed", function () {
        assert.equal(marker.setHeadPosition(marker.getHeadPosition()), false);
        assert.equal(markersUpdatedCount, 0);
        assert.equal(changes.length, 0);
      });

      it("clips the assigned position", function () {
        marker.setHeadPosition([100, 100]);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 26]);
      });
    });

    describe("::setTailPosition(position, state)", function () {
      it("sets the head position of the marker, flipping its orientation if necessary", function () {
        marker.setTailPosition([0, 3]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 3],
          [0, 9],
        ]);
        assert.equal(marker.isReversed(), false);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 9],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 3],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setTailPosition([0, 12]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 9],
          [0, 12],
        ]);
        assert.equal(marker.isReversed(), true);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 9],
            oldTailPosition: [0, 3],
            newTailPosition: [0, 12],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setTailPosition([0, 6]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 9],
        ]);
        assert.equal(marker.isReversed(), false);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 9],
            oldTailPosition: [0, 12],
            newTailPosition: [0, 6],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);
      });

      it("plants the tail of the marker if it does not have a tail", function () {
        marker.clearTail();
        assert.equal(marker.hasTail(), false);
        marker.setTailPosition([0, 0]);
        assert.equal(marker.hasTail(), true);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 0],
          [0, 9],
        ]);
      });

      it("does not notify ::onDidChange observers and returns false if the position isn't actually changed", function () {
        assert.equal(marker.setTailPosition(marker.getTailPosition()), false);
        assert.equal(changes.length, 0);
      });

      it("clips the assigned position", function () {
        marker.setTailPosition([100, 100]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 26]);
      });
    });

    describe("::setRange(range, options)", function () {
      it("sets the head and tail position simultaneously, flipping the orientation if the 'isReversed' option is true", function () {
        marker.setRange([
          [0, 8],
          [0, 12],
        ]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 8],
          [0, 12],
        ]);
        assert.equal(marker.isReversed(), false);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 12]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 8]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 12],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 8],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setRange(
          [
            [0, 3],
            [0, 9],
          ],
          { reversed: true },
        );
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 3],
          [0, 9],
        ]);
        assert.equal(marker.isReversed(), true);
        assert.deepEqual(marker.getHeadPosition().serialize(), [0, 3]);
        assert.deepEqual(marker.getTailPosition().serialize(), [0, 9]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 12],
            newHeadPosition: [0, 3],
            oldTailPosition: [0, 8],
            newTailPosition: [0, 9],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);
      });

      it("plants the tail of the marker if it does not have a tail", function () {
        marker.clearTail();
        assert.equal(marker.hasTail(), false);
        marker.setRange([
          [0, 1],
          [0, 10],
        ]);
        assert.equal(marker.hasTail(), true);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 1],
          [0, 10],
        ]);
      });

      it("clips the assigned range", function () {
        marker.setRange([
          [-100, -100],
          [100, 100],
        ]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 0],
          [0, 26],
        ]);
      });

      it("reports clipped positions to ::onDidChange observers", function () {
        marker.setRange([
          [0, 3],
          [100, 100],
        ]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 26],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 3],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        // The stored event state also reflects the clipped range, so the next
        // event's old positions are the marker's actual previous positions.
        changes = [];
        marker.setRange([
          [0, 1],
          [0, 2],
        ]);
        assert.deepEqual(changes[0].oldHeadPosition.serialize(), [0, 26]);
        assert.deepEqual(changes[0].oldTailPosition.serialize(), [0, 3]);
      });

      it("emits the right events when called inside of an ::onDidChange handler", function () {
        marker.onDidChange(function (_change) {
          if (marker.getHeadPosition().isEqual([0, 5])) {
            marker.setHeadPosition([0, 6]);
          }
        });

        marker.setHeadPosition([0, 5]);

        const headPositions = changes.map(({ oldHeadPosition, newHeadPosition }) => ({
          old: oldHeadPosition.serialize(),
          new: newHeadPosition.serialize(),
        }));

        assert.deepEqual(headPositions, [
          { old: [0, 9], new: [0, 5] },
          { old: [0, 5], new: [0, 6] },
        ]);
      });

      it("throws an error if an invalid range is given", function () {
        assert.throws(
          () =>
            marker.setRange([
              [0, NaN],
              [0, 12],
            ]),
          { message: "Invalid Point: (0, NaN)" },
        );

        assert.deepEqual(buffer.findMarkers({}), [marker]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 9],
        ]);
      });
    });

    describe("::clearTail() / ::plantTail()", () => {
      it("clears the tail / plants the tail at the current head position", function () {
        marker.setRange(
          [
            [0, 6],
            [0, 9],
          ],
          { reversed: true },
        );

        changes = [];
        marker.clearTail();
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 6],
          [0, 6],
        ]);
        assert.equal(marker.hasTail(), false);
        assert.equal(marker.isReversed(), false);

        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 6],
            newHeadPosition: [0, 6],
            oldTailPosition: [0, 9],
            newTailPosition: [0, 6],
            hadTail: true,
            hasTail: false,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setHeadPosition([0, 12]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 12],
          [0, 12],
        ]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 6],
            newHeadPosition: [0, 12],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 12],
            hadTail: false,
            hasTail: false,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.plantTail();
        assert.equal(marker.hasTail(), true);
        assert.equal(marker.isReversed(), false);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 12],
          [0, 12],
        ]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 12],
            newHeadPosition: [0, 12],
            oldTailPosition: [0, 12],
            newTailPosition: [0, 12],
            hadTail: false,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.setHeadPosition([0, 15]);
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 12],
          [0, 15],
        ]);
        assert.deepEqual(changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 12],
            newHeadPosition: [0, 15],
            oldTailPosition: [0, 12],
            newTailPosition: [0, 12],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        changes = [];
        marker.plantTail();
        assert.deepEqual(marker.getRange().serialize(), [
          [0, 12],
          [0, 15],
        ]);
        assert.deepEqual(changes, []);
      });
    });

    describe("::setProperties(properties)", () => {
      it("merges the given properties into the current properties", function () {
        marker.setProperties({ foo: 1 });
        assert.deepEqual(marker.getProperties(), { foo: 1 });
        marker.setProperties({ bar: 2 });
        assert.deepEqual(marker.getProperties(), { foo: 1, bar: 2 });
        assert.equal(markersUpdatedCount, 2);
      });
    });
  });

  describe("indirect updates (due to buffer changes)", function () {
    let allStrategies, neverMarker, surroundMarker, overlapMarker, insideMarker, touchMarker;

    beforeEach(function () {
      overlapMarker = buffer.markRange(
        [
          [0, 6],
          [0, 9],
        ],
        { invalidate: "overlap" },
      );
      neverMarker = overlapMarker.copy({ invalidate: "never" });
      surroundMarker = overlapMarker.copy({ invalidate: "surround" });
      insideMarker = overlapMarker.copy({ invalidate: "inside" });
      touchMarker = overlapMarker.copy({ invalidate: "touch" });
      allStrategies = [neverMarker, surroundMarker, overlapMarker, insideMarker, touchMarker];
      markersUpdatedCount = 0;
    });

    it("defers notifying Marker::onDidChange observers until after notifying Buffer::onDidChange observers", function () {
      for (let marker of allStrategies) {
        marker.changes = [];
        marker.onDidChange((change) => marker.changes.push(change));
      }

      let changedCount = 0;
      const changeSubscription = buffer.onDidChange(function (_change) {
        changedCount++;
        assert.equal(markersUpdatedCount, 0);
        for (let marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 8],
            [0, 11],
          ]);
          assert.equal(marker.isValid(), true);
          assert.equal(marker.changes.length, 0);
        }
      });

      buffer.setTextInRange(
        [
          [0, 1],
          [0, 2],
        ],
        "ABC",
      );

      assert.equal(changedCount, 1);

      for (let marker of allStrategies) {
        assert.deepEqual(marker.changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 11],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 8],
            hadTail: true,
            hasTail: true,
            wasValid: true,
            isValid: true,
            oldProperties: {},
            newProperties: {},
            textChanged: true,
            origin: "edit",
          },
        ]);
      }
      assert.equal(markersUpdatedCount, 1);

      for (const marker of allStrategies) {
        marker.changes = [];
      }
      changeSubscription.dispose();
      changedCount = 0;
      markersUpdatedCount = 0;
      buffer.onDidChange(function (_change) {
        changedCount++;
        assert.equal(markersUpdatedCount, 0);
        for (const marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 6],
            [0, 9],
          ]);
          assert.equal(marker.isValid(), true);
          assert.equal(marker.changes.length, 0);
        }
      });
    });

    it("notifies ::onDidUpdateMarkers observers even if there are no Marker::onDidChange observers", function () {
      assert.equal(markersUpdatedCount, 0);
      buffer.insert([0, 0], "123");
      assert.equal(markersUpdatedCount, 1);
      overlapMarker.setRange([
        [0, 1],
        [0, 2],
      ]);
      assert.equal(markersUpdatedCount, 2);
    });

    it("emits onDidChange events when undoing/redoing text changes that move the marker", function () {
      const marker = buffer.markRange([
        [0, 4],
        [0, 8],
      ]);
      buffer.insert([0, 0], "ABCD");

      const changes = [];
      marker.onDidChange((change) => changes.push(change));
      buffer.undo();
      assert.equal(changes.length, 1);
      assert.deepEqual(changes[0].newHeadPosition.serialize(), [0, 8]);
      buffer.redo();
      assert.equal(changes.length, 2);
      assert.deepEqual(changes[1].newHeadPosition.serialize(), [0, 12]);
    });

    describe("when a change precedes a marker", () => {
      it("shifts the marker based on the characters inserted or removed by the change", function () {
        buffer.setTextInRange(
          [
            [0, 1],
            [0, 2],
          ],
          "ABC",
        );
        for (const marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 8],
            [0, 11],
          ]);
          assert.equal(marker.isValid(), true);
        }

        buffer.setTextInRange(
          [
            [0, 1],
            [0, 1],
          ],
          "\nDEF",
        );
        for (const marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [1, 10],
            [1, 13],
          ]);
          assert.equal(marker.isValid(), true);
        }
      });
    });

    describe("when a change follows a marker", () => {
      it("does not shift the marker", function () {
        buffer.setTextInRange(
          [
            [0, 10],
            [0, 12],
          ],
          "ABC",
        );
        for (var marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 6],
            [0, 9],
          ]);
          assert.equal(marker.isValid(), true);
        }
      });
    });

    describe("when a change starts at a marker's start position", function () {
      describe("when the marker has a tail", () => {
        it("interprets the change as being inside the marker for all invalidation strategies", function () {
          buffer.setTextInRange(
            [
              [0, 6],
              [0, 7],
            ],
            "ABC",
          );

          for (const marker of allStrategies) {
            if (marker === insideMarker || marker === touchMarker) continue;
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 6],
              [0, 11],
            ]);
            assert.equal(marker.isValid(), true);
          }

          assert.deepEqual(insideMarker.getRange().serialize(), [
            [0, 9],
            [0, 11],
          ]);
          assert.equal(insideMarker.isValid(), false);
          assert.deepEqual(touchMarker.getRange().serialize(), [
            [0, 6],
            [0, 11],
          ]);
          assert.equal(touchMarker.isValid(), false);
        });
      });

      describe("when the marker has no tail", () => {
        it("interprets the change as being outside the marker for all invalidation strategies", function () {
          for (const marker of allStrategies) {
            marker.setRange(
              [
                [0, 6],
                [0, 11],
              ],
              { reversed: true },
            );
            marker.clearTail();
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 6],
              [0, 6],
            ]);
          }

          buffer.setTextInRange(
            [
              [0, 6],
              [0, 6],
            ],
            "ABC",
          );

          for (const marker of allStrategies) {
            if (marker === touchMarker) continue;
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 9],
              [0, 9],
            ]);
            assert.equal(marker.isValid(), true);
          }

          assert.deepEqual(touchMarker.getRange().serialize(), [
            [0, 9],
            [0, 9],
          ]);
          assert.equal(touchMarker.isValid(), false);

          buffer.setTextInRange(
            [
              [0, 9],
              [0, 9],
            ],
            "DEF",
          );

          for (const marker of allStrategies) {
            if (marker === touchMarker) continue;
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 12],
              [0, 12],
            ]);
            assert.equal(marker.isValid(), true);
          }

          assert.deepEqual(touchMarker.getRange().serialize(), [
            [0, 12],
            [0, 12],
          ]);
          assert.equal(touchMarker.isValid(), false);
        });
      });
    });

    describe("when a change ends at a marker's start position but starts before it", () => {
      it("interprets the change as being outside the marker for all invalidation strategies", function () {
        buffer.setTextInRange(
          [
            [0, 4],
            [0, 6],
          ],
          "ABC",
        );

        for (const marker of allStrategies) {
          if (marker === touchMarker) continue;
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 7],
            [0, 10],
          ]);
          assert.equal(marker.isValid(), true);
        }

        assert.deepEqual(touchMarker.getRange().serialize(), [
          [0, 7],
          [0, 10],
        ]);
        assert.equal(touchMarker.isValid(), false);
      });
    });

    describe("when a change starts and ends at a marker's start position", () => {
      it("interprets the change as being inside the marker for all invalidation strategies except 'inside'", function () {
        buffer.insert([0, 6], "ABC");

        for (const marker of allStrategies) {
          if (marker === insideMarker || marker === touchMarker) continue;
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 6],
            [0, 12],
          ]);
          assert.equal(marker.isValid(), true);
        }

        assert.deepEqual(insideMarker.getRange().serialize(), [
          [0, 9],
          [0, 12],
        ]);
        assert.equal(insideMarker.isValid(), true);

        assert.deepEqual(touchMarker.getRange().serialize(), [
          [0, 6],
          [0, 12],
        ]);
        assert.equal(touchMarker.isValid(), false);
      });
    });

    describe("when a change starts at a marker's end position", function () {
      describe("when the change is an insertion", () => {
        it("interprets the change as being inside the marker for all invalidation strategies except 'inside'", function () {
          buffer.setTextInRange(
            [
              [0, 9],
              [0, 9],
            ],
            "ABC",
          );

          for (const marker of allStrategies) {
            if (marker === insideMarker || marker === touchMarker) continue;
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 6],
              [0, 12],
            ]);
            assert.equal(marker.isValid(), true);
          }

          assert.deepEqual(insideMarker.getRange().serialize(), [
            [0, 6],
            [0, 9],
          ]);
          assert.equal(insideMarker.isValid(), true);

          assert.deepEqual(touchMarker.getRange().serialize(), [
            [0, 6],
            [0, 12],
          ]);
          assert.equal(touchMarker.isValid(), false);
        });
      });

      describe("when the change replaces some existing text", () => {
        it("interprets the change as being outside the marker for all invalidation strategies", function () {
          buffer.setTextInRange(
            [
              [0, 9],
              [0, 11],
            ],
            "ABC",
          );

          for (const marker of allStrategies) {
            if (marker === touchMarker) continue;
            assert.deepEqual(marker.getRange().serialize(), [
              [0, 6],
              [0, 9],
            ]);
            assert.equal(marker.isValid(), true);
          }

          assert.deepEqual(touchMarker.getRange().serialize(), [
            [0, 6],
            [0, 9],
          ]);
          assert.equal(touchMarker.isValid(), false);
        });
      });
    });

    describe("when a change surrounds a marker", () => {
      it("truncates the marker to the end of the change and invalidates every invalidation strategy except 'never'", function () {
        buffer.setTextInRange(
          [
            [0, 5],
            [0, 10],
          ],
          "ABC",
        );

        for (const marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 8],
            [0, 8],
          ]);
        }

        for (const marker of allStrategies) {
          if (marker === neverMarker) continue;
          assert.equal(marker.isValid(), false);
        }

        assert.equal(neverMarker.isValid(), true);
      });
    });

    describe("when a change is inside a marker", () => {
      it("adjusts the marker's end position and invalidates markers with an 'inside' or 'touch' strategy", function () {
        buffer.setTextInRange(
          [
            [0, 7],
            [0, 8],
          ],
          "AB",
        );

        for (const marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 6],
            [0, 10],
          ]);
        }

        for (const marker of allStrategies) {
          if (marker === insideMarker || marker === touchMarker) continue;
          assert.equal(marker.isValid(), true);
        }

        assert.equal(insideMarker.isValid(), false);
        assert.equal(touchMarker.isValid(), false);
      });
    });

    describe("when a change overlaps the start of a marker", () => {
      it("moves the start of the marker to the end of the change and invalidates the marker if its stategy is 'overlap', 'inside', or 'touch'", function () {
        buffer.setTextInRange(
          [
            [0, 5],
            [0, 7],
          ],
          "ABC",
        );

        for (var marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 8],
            [0, 10],
          ]);
        }

        assert.equal(neverMarker.isValid(), true);
        assert.equal(surroundMarker.isValid(), true);
        assert.equal(overlapMarker.isValid(), false);
        assert.equal(insideMarker.isValid(), false);
        assert.equal(touchMarker.isValid(), false);
      });
    });

    describe("when a change overlaps the end of a marker", () => {
      it("moves the end of the marker to the end of the change and invalidates the marker if its stategy is 'overlap', 'inside', or 'touch'", function () {
        buffer.setTextInRange(
          [
            [0, 8],
            [0, 10],
          ],
          "ABC",
        );

        for (var marker of allStrategies) {
          assert.deepEqual(marker.getRange().serialize(), [
            [0, 6],
            [0, 11],
          ]);
        }

        assert.equal(neverMarker.isValid(), true);
        assert.equal(surroundMarker.isValid(), true);
        assert.equal(overlapMarker.isValid(), false);
        assert.equal(insideMarker.isValid(), false);
        assert.equal(touchMarker.isValid(), false);
      });
    });

    describe("when multiple changes occur in a transaction", () => {
      it("emits one change event for each marker that was indirectly updated", function () {
        for (let strategy of allStrategies) {
          strategy.changes = [];
          strategy.onDidChange((change) => strategy.changes.push(change));
        }

        buffer.transact(function () {
          buffer.insert([0, 7], ".");
          buffer.append("!");

          for (let strategy of allStrategies) {
            assert.equal(strategy.changes.length, 0);
          }

          neverMarker.setRange([
            [0, 0],
            [0, 1],
          ]);
        });

        assert.deepEqual(neverMarker.changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 1],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 0],
            wasValid: true,
            isValid: true,
            hadTail: true,
            hasTail: true,
            oldProperties: {},
            newProperties: {},
            textChanged: false,
            origin: "edit",
          },
        ]);

        assert.deepEqual(insideMarker.changes.map(serializePositions), [
          {
            oldHeadPosition: [0, 9],
            newHeadPosition: [0, 10],
            oldTailPosition: [0, 6],
            newTailPosition: [0, 6],
            wasValid: true,
            isValid: false,
            hadTail: true,
            hasTail: true,
            oldProperties: {},
            newProperties: {},
            textChanged: true,
            origin: "edit",
          },
        ]);
      });
    });
  });

  describe("destruction", function () {
    it("removes the marker from the buffer, marks it destroyed and invalid, and notifies ::onDidDestroy observers", function (t) {
      let destroyedHandler;
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      assert.equal(buffer.getMarker(marker.id), marker);
      marker.onDidDestroy((destroyedHandler = t.mock.fn()));

      marker.destroy();

      assert.equal(destroyedHandler.mock.callCount(), 1);
      assert.equal(buffer.getMarker(marker.id), undefined);
      assert.equal(marker.isDestroyed(), true);
      assert.equal(marker.isValid(), false);
      assert.deepEqual(marker.getRange().serialize(), [
        [0, 0],
        [0, 0],
      ]);
    });

    it("handles markers deleted in event handlers", function () {
      const original = buffer.getText();
      for (const edit of [() => buffer.insert([0, 0], "!"), () => buffer.undo()]) {
        const first = buffer.markRange([
          [0, 3],
          [0, 6],
        ]);
        const markers = [first, first.copy(), first.copy()];
        let changes = 0;
        first.onDidChange(() => {
          changes++;
          for (const marker of markers) marker.destroy();
        });

        edit();
        assert.equal(changes, 1);
        for (const marker of markers) {
          assert.equal(marker.isDestroyed(), true);
          assert.equal(buffer.getMarker(marker.id), undefined);
        }
      }
      assert.equal(buffer.getText(), original);
    });

    it("does not reinsert the marker if its range is later updated", function () {
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      marker.destroy();
      assert.deepEqual(buffer.findMarkers({ intersectsRow: 0 }), []);
      marker.setRange([
        [0, 0],
        [0, 9],
      ]);
      assert.deepEqual(buffer.findMarkers({ intersectsRow: 0 }), []);
    });

    it("does not blow up when destroy is called twice", (t) => {
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      const destroyed = t.mock.fn();
      marker.onDidDestroy(destroyed);
      marker.destroy();
      marker.destroy();
      assert.equal(destroyed.mock.callCount(), 1);
      assert.equal(buffer.getMarker(marker.id), undefined);
    });
  });

  describe("subscription disposal", function () {
    it("stops tracking the marker for change events once all ::onDidChange subscriptions are disposed", function () {
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      const layer = marker.layer;

      const subscription1 = marker.onDidChange(() => {});
      const subscription2 = marker.onDidChange(() => {});
      assert.equal(layer.markersWithChangeListeners.has(marker), true);

      subscription1.dispose();
      assert.equal(layer.markersWithChangeListeners.has(marker), true);
      subscription2.dispose();
      assert.equal(layer.markersWithChangeListeners.has(marker), false);

      // Resubscribing tracks the marker again, with fresh event state.
      const changes = [];
      marker.onDidChange((change) => changes.push(change));
      assert.equal(layer.markersWithChangeListeners.has(marker), true);
      marker.setRange([
        [0, 1],
        [0, 2],
      ]);
      assert.equal(changes.length, 1);
      assert.deepEqual(changes[0].oldHeadPosition.serialize(), [0, 6]);
    });

    it("stops tracking the marker for destroy events once all ::onDidDestroy subscriptions are disposed", function () {
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      const layer = marker.layer;

      const subscription = marker.onDidDestroy(() => {});
      assert.equal(layer.markersWithDestroyListeners.has(marker), true);
      subscription.dispose();
      assert.equal(layer.markersWithDestroyListeners.has(marker), false);
    });

    it("does not blow up when subscriptions are disposed after the marker is destroyed", function () {
      const marker = buffer.markRange([
        [0, 3],
        [0, 6],
      ]);
      const changeSubscription = marker.onDidChange(() => {});
      const destroySubscription = marker.onDidDestroy(() => {});
      const { layer } = marker;
      marker.destroy();
      changeSubscription.dispose();
      destroySubscription.dispose();
      assert.equal(layer.markersWithChangeListeners.has(marker), false);
      assert.equal(layer.markersWithDestroyListeners.has(marker), false);
    });
  });

  describe("TextBuffer::findMarkers(properties)", function () {
    let marker1, marker2, marker3, marker4;

    beforeEach(function () {
      marker1 = buffer.markRange(
        [
          [0, 0],
          [0, 3],
        ],
        { class: "a" },
      );
      marker2 = buffer.markRange(
        [
          [0, 0],
          [0, 5],
        ],
        { class: "a", invalidate: "surround" },
      );
      marker3 = buffer.markRange(
        [
          [0, 4],
          [0, 7],
        ],
        { class: "a" },
      );
      marker4 = buffer.markRange(
        [
          [0, 0],
          [0, 7],
        ],
        { class: "b", invalidate: "never" },
      );
    });

    it("can find markers based on custom properties", function () {
      assert.deepEqual(buffer.findMarkers({ class: "a" }), [marker2, marker1, marker3]);
      assert.deepEqual(buffer.findMarkers({ class: "b" }), [marker4]);
    });

    it("can find markers based on their invalidation strategy", function () {
      assert.deepEqual(buffer.findMarkers({ invalidate: "overlap" }), [marker1, marker3]);
      assert.deepEqual(buffer.findMarkers({ invalidate: "surround" }), [marker2]);
      assert.deepEqual(buffer.findMarkers({ invalidate: "never" }), [marker4]);
    });

    it("can find markers that start or end at a given position", function () {
      assert.deepEqual(buffer.findMarkers({ startPosition: [0, 0] }), [marker4, marker2, marker1]);
      assert.deepEqual(buffer.findMarkers({ startPosition: [0, 0], class: "a" }), [
        marker2,
        marker1,
      ]);
      assert.deepEqual(
        buffer.findMarkers({ startPosition: [0, 0], endPosition: [0, 3], class: "a" }),
        [marker1],
      );
      assert.deepEqual(buffer.findMarkers({ startPosition: [0, 4], endPosition: [0, 7] }), [
        marker3,
      ]);
      assert.deepEqual(buffer.findMarkers({ endPosition: [0, 7] }), [marker4, marker3]);
      assert.deepEqual(buffer.findMarkers({ endPosition: [0, 7], class: "b" }), [marker4]);
    });

    it("can find markers that start or end at a given range", function () {
      assert.deepEqual(
        buffer.findMarkers({
          startsInRange: [
            [0, 0],
            [0, 4],
          ],
        }),
        [marker4, marker2, marker1, marker3],
      );
      assert.deepEqual(
        buffer.findMarkers({
          startsInRange: [
            [0, 0],
            [0, 4],
          ],
          class: "a",
        }),
        [marker2, marker1, marker3],
      );
      assert.deepEqual(
        buffer.findMarkers({
          startsInRange: [
            [0, 0],
            [0, 4],
          ],
          endsInRange: [
            [0, 3],
            [0, 6],
          ],
        }),
        [marker2, marker1],
      );
      assert.deepEqual(
        buffer.findMarkers({
          endsInRange: [
            [0, 5],
            [0, 7],
          ],
        }),
        [marker4, marker2, marker3],
      );
    });

    it("can find markers that contain a given point", function () {
      assert.deepEqual(buffer.findMarkers({ containsPosition: [0, 0] }), [
        marker4,
        marker2,
        marker1,
      ]);
      assert.deepEqual(buffer.findMarkers({ containsPoint: [0, 0] }), [marker4, marker2, marker1]);
      assert.deepEqual(buffer.findMarkers({ containsPoint: [0, 1], class: "a" }), [
        marker2,
        marker1,
      ]);
      assert.deepEqual(buffer.findMarkers({ containsPoint: [0, 4] }), [marker4, marker2, marker3]);
    });

    it("can find markers that contain a given range", function () {
      assert.deepEqual(
        buffer.findMarkers({
          containsRange: [
            [0, 1],
            [0, 4],
          ],
        }),
        [marker4, marker2],
      );
      assert.deepEqual(
        buffer.findMarkers({
          containsRange: [
            [0, 4],
            [0, 1],
          ],
        }),
        [marker4, marker2],
      );
      assert.deepEqual(
        buffer.findMarkers({
          containsRange: [
            [0, 1],
            [0, 3],
          ],
        }),
        [marker4, marker2, marker1],
      );
      assert.deepEqual(
        buffer.findMarkers({
          containsRange: [
            [0, 6],
            [0, 7],
          ],
        }),
        [marker4, marker3],
      );
    });

    it("can find markers that intersect a given range", function () {
      assert.deepEqual(
        buffer.findMarkers({
          intersectsRange: [
            [0, 4],
            [0, 6],
          ],
        }),
        [marker4, marker2, marker3],
      );
      assert.deepEqual(
        buffer.findMarkers({
          intersectsRange: [
            [0, 0],
            [0, 2],
          ],
        }),
        [marker4, marker2, marker1],
      );
    });

    it("can find markers that start or end at a given row", function () {
      buffer.setTextInRange(
        [
          [0, 7],
          [0, 7],
        ],
        "\n",
      );
      buffer.setTextInRange(
        [
          [0, 3],
          [0, 4],
        ],
        " \n",
      );
      assert.deepEqual(buffer.findMarkers({ startRow: 0 }), [marker4, marker2, marker1]);
      assert.deepEqual(buffer.findMarkers({ startRow: 1 }), [marker3]);
      assert.deepEqual(buffer.findMarkers({ endRow: 2 }), [marker4, marker3]);
      assert.deepEqual(buffer.findMarkers({ startRow: 0, endRow: 2 }), [marker4]);
    });

    it("can find markers that intersect a given row", function () {
      buffer.setTextInRange(
        [
          [0, 7],
          [0, 7],
        ],
        "\n",
      );
      buffer.setTextInRange(
        [
          [0, 3],
          [0, 4],
        ],
        " \n",
      );
      assert.deepEqual(buffer.findMarkers({ intersectsRow: 0 }), [marker4, marker2, marker1]);
      assert.deepEqual(buffer.findMarkers({ intersectsRow: 1 }), [marker4, marker2, marker3]);
    });

    it("can find markers that intersect a given row range", function () {
      buffer.setTextInRange(
        [
          [0, 7],
          [0, 7],
        ],
        "\n",
      );
      buffer.setTextInRange(
        [
          [0, 3],
          [0, 4],
        ],
        " \n",
      );
      assert.deepEqual(buffer.findMarkers({ intersectsRowRange: [1, 2] }), [
        marker4,
        marker2,
        marker3,
      ]);
    });

    it("can find markers that are contained within a certain range, inclusive", function () {
      assert.deepEqual(
        buffer.findMarkers({
          containedInRange: [
            [0, 0],
            [0, 6],
          ],
        }),
        [marker2, marker1],
      );
      assert.deepEqual(
        buffer.findMarkers({
          containedInRange: [
            [0, 4],
            [0, 7],
          ],
        }),
        [marker3],
      );
    });
  });
});
