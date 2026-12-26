const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const TextBuffer = require("../../src/text-buffer");
const temp = require("../../spec/text-buffer-helpers/temp");

describe("custom marker range tracking", () => {
  let buffer, buffers;
  const keepRanges = (ranges) => ranges;
  const mark = (
    layer,
    range = [
      [0, 0],
      [0, 4],
    ],
    options = {},
  ) => layer.markRange(range, { invalidate: "never", exclusive: true, ...options });

  function spyOnIndex(index, method) {
    const original = index[method].bind(index);
    const spy = mock.fn(original);
    Object.defineProperty(index, method, { configurable: true, value: spy });
    return spy;
  }

  beforeEach(() => {
    buffer = new TextBuffer("spri func\nsecond\n");
    buffers = [buffer];
  });

  afterEach(() => {
    for (const owned of buffers) owned.destroy();
  });

  it("leaves marker defaults and custom properties independent of tracking", () => {
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges });
    const marker = layer.markRange(
      [
        [0, 0],
        [0, 4],
      ],
      { kind: "annotation" },
    );
    assert.equal(marker.getInvalidationStrategy(), "overlap");
    assert.equal(marker.isExclusive(), false);
    assert.ok(isEqual(marker.getProperties(), { kind: "annotation" }));
    assert.equal(Object.hasOwn(marker.getSnapshot(marker.getRange(), false), "trackRanges"), false);
    assert.equal(layer.getRangeTracker(), keepRanges);
  });

  it("receives sorted immutable pre-edit ranges and applied edit coordinates", () => {
    const calls = [];
    const layer = buffer.addMarkerLayer({
      trackRanges(ranges, change) {
        calls.push({ ranges, change });
        return ranges;
      },
    });
    const smaller = mark(layer, [
      [0, 2],
      [0, 4],
    ]);
    const larger = mark(layer);
    const point = layer.markPosition([0, 3], { invalidate: "never" });
    const untouched = mark(layer, [
      [1, 0],
      [1, 6],
    ]);
    buffer.insert([0, 3], "x\ny");
    assert.equal(calls.length, 1);
    assert.ok(
      isEqual(
        calls[0].ranges.map((entry) => entry.id),
        [larger.id, smaller.id, point.id],
      ),
    );
    assert.ok(
      isEqual(calls[0].ranges[0].range, [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.ok(
      isEqual(calls[0].change.oldRange, [
        [0, 3],
        [0, 3],
      ]),
    );
    assert.ok(
      isEqual(calls[0].change.newRange, [
        [0, 3],
        [1, 1],
      ]),
    );
    assert.equal(calls[0].change.newText, "x\ny");
    assert.equal(Object.isFrozen(calls[0].ranges), true);
    assert.equal(Object.isFrozen(calls[0].change), true);
    for (const entry of calls[0].ranges) {
      assert.equal(Object.isFrozen(entry), true);
      assert.equal(Object.isFrozen(entry.range), true);
      assert.equal(Object.isFrozen(entry.range.start), true);
      assert.equal(Object.isFrozen(entry.range.end), true);
    }
    assert.ok(
      isEqual(untouched.getRange(), [
        [2, 0],
        [2, 6],
      ]),
    );
  });

  it("lets a custom policy retain, replace, or invalidate arbitrary multiline geometry", () => {
    const layer = buffer.addMarkerLayer({
      trackRanges: (ranges) =>
        ranges.map(({ id }) => ({
          id,
          range: [
            [0, 1],
            [1, 3],
          ],
        })),
    });
    const marker = mark(layer);
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 1],
        [1, 3],
      ]),
    );
    assert.equal(marker.isValid(), true);
    layer.setRangeTracker((ranges) => ranges.map(({ id }) => ({ id, range: null })));
    buffer.insert([1, 2], "x");
    assert.equal(marker.isValid(), false);
    assert.equal(marker.isDestroyed(), false);
  });

  it("counts exact boundary contact and leaves untouched ranges to the index", (t) => {
    const tracker = t.mock.fn(keepRanges);
    const layer = buffer.addMarkerLayer({ trackRanges: tracker });
    const marker = mark(layer);
    const later = mark(layer, [
      [1, 0],
      [1, 6],
    ]);
    buffer.insert([0, 4], " ");
    assert.equal(tracker.mock.callCount(), 1);
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    buffer.insert([0, 4], "\n");
    assert.equal(tracker.mock.callCount(), 2);
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.ok(
      isEqual(later.getRange(), [
        [2, 0],
        [2, 6],
      ]),
    );
  });

  it("preserves ordinary invalidation strategies independently of custom geometry", () => {
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges });
    const marker = mark(layer, undefined, { invalidate: "inside" });
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.equal(marker.isValid(), false);
  });

  it("destroys omitted markers once according to the layer's invalidation policy", (t) => {
    const layer = buffer.addMarkerLayer({ trackRanges: () => [], destroyInvalidatedMarkers: true });
    const marker = mark(layer);
    const onDestroy = t.mock.fn();
    marker.onDidDestroy(onDestroy);
    buffer.insert([0, 2], "x");
    assert.equal(marker.isDestroyed(), true);
    assert.equal(onDestroy.mock.callCount(), 1);
    assert.ok(layer.getMarkerCount() === 0);
  });

  it("does no extra indexed search or range materialization without a callback", () => {
    const layer = buffer.addMarkerLayer();
    const marker = mark(layer);
    const find = spyOnIndex(layer.index, "findIntersecting");
    const ranges = spyOnIndex(layer.index, "getRange");
    const dump = spyOnIndex(layer.index, "dump");
    buffer.insert([0, 2], "x");
    assert.ok(!(find.mock.callCount() > 0));
    assert.ok(!(ranges.mock.callCount() > 0));
    assert.ok(!(dump.mock.callCount() > 0));
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 5],
      ]),
    );
  });

  it("materializes only indexed touched candidates from a sparse 10000-marker layer", (t) => {
    buffer.setText("spri\n".repeat(10000));
    const tracker = t.mock.fn(keepRanges);
    const layer = buffer.addMarkerLayer({ trackRanges: tracker });
    const markers = Array.from({ length: 10000 }, (_, row) =>
      mark(layer, [
        [row, 0],
        [row, 4],
      ]),
    );
    const reads = spyOnIndex(layer.index, "getRange");
    const dump = spyOnIndex(layer.index, "dump");
    buffer.insert([5000, 2], "x");
    assert.equal(tracker.mock.callCount(), 1);
    assert.ok(
      isEqual(
        tracker.mock.calls.at(-1).arguments[0].map(({ id }) => id),
        [markers[5000].id],
      ),
    );
    assert.ok(reads.mock.callCount() < 4);
    assert.ok(!(dump.mock.callCount() > 0));
    buffer.insert([5000, 6], "\n");
    assert.equal(tracker.mock.callCount(), 1);
    assert.ok(
      isEqual(markers[5001].getRange(), [
        [5002, 0],
        [5002, 4],
      ]),
    );
  });

  it("can attach and remove a tracker without changing marker options", () => {
    const layer = buffer.addMarkerLayer();
    const marker = mark(layer);
    layer.setRangeTracker(keepRanges);
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    layer.setRangeTracker(null);
    assert.equal(layer.getRangeTracker(), null);
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 5],
      ]),
    );
    assert.equal(marker.getInvalidationStrategy(), "never");
    assert.equal(marker.isExclusive(), true);
  });

  it("preserves callback identity in layer copies and releases it on destruction", () => {
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges });
    const marker = mark(layer);
    const copy = layer.copy();
    const [copied] = copy.getMarkers();
    assert.equal(copy.getRangeTracker(), keepRanges);
    buffer.insert([0, 2], "x");
    assert.ok(isEqual(copied.getRange(), marker.getRange()));
    layer.clear();
    assert.equal(layer.getRangeTracker(), keepRanges);
    layer.destroy();
    assert.equal(layer.getRangeTracker(), null);
    assert.throws(() => layer.setRangeTracker(keepRanges), Error);
    assert.equal(copy.getRangeTracker(), keepRanges);
  });

  it("rejects nonfunction trackers while preserving the current registration", () => {
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges });
    assert.throws(() => layer.setRangeTracker("token"), Error);
    assert.equal(layer.getRangeTracker(), keepRanges);
    assert.throws(() => buffer.addMarkerLayer({ trackRanges: true }), Error);
  });

  it("restores ranges and validity through history while retaining the runtime callback", () => {
    const tracker = () => [];
    const layer = buffer.addMarkerLayer({
      trackRanges: tracker,
      maintainHistory: true,
      destroyInvalidatedMarkers: true,
    });
    const marker = mark(layer);
    buffer.clearUndoStack();
    buffer.delete([
      [0, 0],
      [0, 4],
    ]);
    assert.equal(marker.isDestroyed(), true);
    buffer.undo();
    assert.equal(layer.getMarker(marker.id), marker);
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.equal(marker.isValid(), true);
    assert.equal(layer.getRangeTracker(), tracker);
    buffer.redo();
    assert.equal(marker.isDestroyed(), true);
    buffer.undo();
    buffer.insert([0, 2], "x");
    assert.equal(marker.isDestroyed(), true);
  });

  it("keeps lazy history snapshots exact after custom multiline range overrides", () => {
    const layer = buffer.addMarkerLayer({
      maintainHistory: true,
      trackRanges: (ranges) =>
        ranges.map(({ id }) => ({
          id,
          range: [
            [0, 1],
            [1, 3],
          ],
        })),
    });
    const marker = mark(layer);
    buffer.insert([0, 2], "x");
    const snapshot = layer.createSnapshot();
    layer.verifyHistorySnapshot(snapshot);
    marker.setRange([
      [0, 0],
      [0, 1],
    ]);
    layer.restoreFromSnapshot(snapshot);
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 1],
        [1, 3],
      ]),
    );
    assert.notEqual(layer.getRangeTracker(), null);
  });

  it("serializes only marker data and explicitly reattaches callbacks after deserialization", async () => {
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges, persistent: true });
    const marker = mark(layer, undefined, { kind: "annotation" });
    assert.equal(layer.serialize().trackRanges, undefined);
    const restored = await TextBuffer.deserialize(JSON.parse(JSON.stringify(buffer.serialize())));
    buffers.push(restored);
    const restoredLayer = restored.getMarkerLayer(layer.id);
    const restoredMarker = restoredLayer.getMarker(marker.id);
    assert.equal(restoredLayer.getRangeTracker(), null);
    assert.ok(isEqual(restoredMarker.getProperties(), { kind: "annotation" }));
    restoredLayer.setRangeTracker(keepRanges);
    restored.insert([0, 2], "x");
    assert.ok(
      isEqual(restoredMarker.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
  });

  it("forwards runtime registration through display layers and refreshes display caches", () => {
    const display = buffer.addDisplayLayer();
    const layer = display.addMarkerLayer({ trackRanges: keepRanges });
    const marker = layer.markBufferRange(
      [
        [0, 0],
        [0, 4],
      ],
      { invalidate: "never", exclusive: true },
    );
    assert.equal(layer.getRangeTracker(), keepRanges);
    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.ok(
      isEqual(marker.getScreenRange().serialize(), [
        [0, 0],
        [0, 4],
      ]),
    );
    layer.setRangeTracker((ranges) =>
      ranges.map(({ id }) => ({
        id,
        range: [
          [0, 1],
          [1, 3],
        ],
      })),
    );
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getBufferRange().serialize(), [
        [0, 1],
        [1, 3],
      ]),
    );
    assert.ok(isEqual(marker.getScreenRange(), marker.getBufferRange()));
    layer.setRangeTracker(null);
    assert.equal(layer.getRangeTracker(), null);
  });

  it("finishes text, marker, display, and history updates if a callback throws", (t) => {
    const error = new Error("custom tracker failed");
    const logged = t.mock.method(console, "error", () => {});
    const layer = buffer.addMarkerLayer({
      maintainHistory: true,
      trackRanges() {
        throw error;
      },
    });
    const affected = mark(layer);
    const otherLayer = buffer.addMarkerLayer();
    const other = mark(otherLayer, [
      [1, 0],
      [1, 6],
    ]);
    const applied = t.mock.fn();
    buffer.onDidApplyChanges(applied);
    buffer.clearUndoStack();
    assert.doesNotThrow(() => buffer.insert([0, 2], "x\n"));
    assert.equal(buffer.getText(), "spx\nri func\nsecond\n");
    assert.equal(affected.isValid(), false);
    assert.ok(
      isEqual(other.getRange(), [
        [2, 0],
        [2, 6],
      ]),
    );
    assert.equal(applied.mock.callCount(), 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        logged.mock.calls,
        ["Error tracking marker ranges", error],
      ),
    );
    layer.verifyHistorySnapshot(layer.createSnapshot());
    buffer.undo();
    assert.equal(buffer.getText(), "spri func\nsecond\n");
    assert.equal(affected.isValid(), true);
    assert.ok(
      isEqual(affected.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
  });

  it("validates the complete result before mutating the index", (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const layer = buffer.addMarkerLayer({
      trackRanges: (ranges) => [
        {
          id: ranges[0].id,
          range: [
            [0, 0],
            [0, 1],
          ],
        },
        {
          id: 99999999,
          range: [
            [0, 0],
            [0, 2],
          ],
        },
      ],
    });
    const marker = mark(layer);
    buffer.insert([0, 2], "x");
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 5],
      ]),
    );
    assert.equal(marker.isValid(), false);
    assert.equal(logged.mock.callCount(), 1);
  });

  it("rejects duplicate ids, async results, and unsafe or inverted native coordinates", (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const invalid = [
      (id) => [
        {
          id,
          range: [
            [0, 0],
            [0, 1],
          ],
        },
        { id, range: null },
      ],
      () => Promise.resolve([]),
      () => null,
      (id) => [
        {
          id,
          range: [
            [0, 0],
            [0, NaN],
          ],
        },
      ],
      (id) => [
        {
          id,
          range: [
            [0, 0],
            [0, Infinity],
          ],
        },
      ],
      (id) => [
        {
          id,
          range: [
            [0, -1],
            [0, 1],
          ],
        },
      ],
      (id) => [
        {
          id,
          range: [
            [0, 0],
            [0, 1.5],
          ],
        },
      ],
      (id) => [
        {
          id,
          range: [
            [0, 0],
            [0, 0x100000000],
          ],
        },
      ],
      (id) => [
        {
          id,
          range: [
            [1, 0],
            [0, 1],
          ],
        },
      ],
    ];
    for (const result of invalid) {
      const layer = buffer.addMarkerLayer({ trackRanges: ([{ id }]) => result(id) });
      const marker = mark(layer);
      assert.doesNotThrow(() => buffer.insert([0, 2], "x"));
      assert.equal(marker.isValid(), false);
      layer.destroy();
    }
    assert.equal(logged.mock.callCount(), invalid.length);
  });

  it("emits one change with final custom geometry per transaction", () => {
    const layer = buffer.addMarkerLayer({
      trackRanges: (ranges, { newText }) =>
        ranges.map(({ id, range }) => ({
          id,
          range: [range.start, [range.end.row, range.end.column + newText.length]],
        })),
    });
    const marker = mark(layer);
    const events = [];
    marker.onDidChange((event) => events.push(event));
    buffer.transact(() => {
      buffer.insert([0, 2], "x");
      buffer.insert([0, 2], "y");
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].textChanged, true);
    assert.ok(isEqual(events[0].newHeadPosition, [0, 6]));
    assert.ok(
      isEqual(marker.getRange(), [
        [0, 0],
        [0, 6],
      ]),
    );
  });

  it("reports applied edits for transactions with unchanged final text", (t) => {
    const original = buffer.getText();
    const batches = [];
    const consolidated = t.mock.fn();
    buffer.onDidApplyChanges((event) => batches.push(event));
    buffer.onDidChange(consolidated);
    buffer.transact(() => {
      buffer.insert([0, 2], "\n");
      buffer.delete([
        [0, 2],
        [1, 0],
      ]);
    });
    assert.equal(buffer.getText(), original);
    assert.ok(!(consolidated.mock.callCount() > 0));
    assert.equal(batches.length, 1);
    assert.ok(
      isEqual(
        batches[0].changes.map(({ oldText, newText }) => [oldText, newText]),
        [
          ["", "\n"],
          ["\n", ""],
        ],
      ),
    );
    assert.ok(
      isEqual(batches[0].changes[0].oldRange, [
        [0, 2],
        [0, 2],
      ]),
    );
    assert.ok(
      isEqual(batches[0].changes[0].newRange, [
        [0, 2],
        [1, 0],
      ]),
    );
    assert.ok(isEqual(batches[0].changes[1].oldRange, batches[0].changes[0].newRange));
    assert.equal(Object.isFrozen(batches[0].changes), true);
    for (const change of batches[0].changes) {
      assert.equal(Object.isFrozen(change), true);
      assert.equal(Object.isFrozen(change.oldRange), true);
      assert.equal(Object.isFrozen(change.newRange.end), true);
    }
  });

  it("reports applied coordinates before consolidated and marker change events", () => {
    buffer.setText("spri\nfunc");
    const layer = buffer.addMarkerLayer({ trackRanges: keepRanges });
    const marker = mark(layer, [
      [1, 0],
      [1, 4],
    ]);
    const order = [];
    let applied, consolidated;
    buffer.onDidApplyChanges((event) => {
      applied = event.changes;
      order.push("applied");
      assert.ok(
        isEqual(marker.getRange(), [
          [2, 0],
          [2, 4],
        ]),
      );
    });
    buffer.onDidChange((event) => {
      consolidated = event.changes;
      order.push("consolidated");
    });
    marker.onDidChange(() => order.push("marker"));
    buffer.transact(() => {
      buffer.insert([0, 0], "\n");
      buffer.insert([2, 4], "_");
    });
    assert.ok(isEqual(order, ["applied", "consolidated", "marker"]));
    assert.equal(applied.length, 2);
    assert.ok(
      isEqual(applied[1].oldRange, [
        [2, 4],
        [2, 4],
      ]),
    );
    assert.ok(
      isEqual(consolidated[1].oldRange, [
        [1, 4],
        [1, 4],
      ]),
    );
  });

  it("delivers reentrant applied batches in FIFO order with a current revision check", () => {
    const replay = new TextBuffer(buffer.getText());
    buffers.push(replay);
    let mutated = false;
    const order = [];
    const current = [];
    buffer.onDidApplyChanges(({ changes }) => {
      order.push(`mutator:${changes[0].newText}`);
      if (mutated) return;
      mutated = true;
      buffer.insert([0, 2], "\n");
    });
    buffer.onDidApplyChanges(({ changes, isCurrent }) => {
      order.push(`tracker:${changes[0].newText}`);
      current.push(isCurrent());
      for (const change of changes) {
        assert.equal(replay.getTextInRange(change.oldRange), change.oldText);
        replay.setTextInRange(change.oldRange, change.newText);
      }
      if (isCurrent()) assert.equal(replay.getText(), buffer.getText());
    });
    buffer.insert([0, 4], "_");
    assert.ok(isEqual(order, ["mutator:_", "tracker:_", "mutator:\n", "tracker:\n"]));
    assert.ok(isEqual(current, [false, true]));
    assert.equal(replay.getText(), buffer.getText());
  });

  it("reports replayable applied edits and unclipped intermediate geometry on disk reload", async () => {
    const original = "spri\nunchanged-a\nunchanged-b\nfunc\nend\n";
    const changed = "prefix\nspri\nunchanged-a\nunchanged-b\nfunc_\nend\n";
    const filePath = temp.openSync("custom-marker-reload").path;
    fs.writeFileSync(filePath, original);
    const fileBuffer = TextBuffer.loadSync(filePath);
    buffers.push(fileBuffer);
    const layer = fileBuffer.addMarkerLayer({ trackRanges: keepRanges });
    const first = mark(layer);
    const second = mark(layer, [
      [3, 0],
      [3, 4],
    ]);
    const batches = [];
    fileBuffer.onDidApplyChanges((event) => batches.push(event));
    const beforeRevision = fileBuffer.getTextRevision();
    fs.writeFileSync(filePath, changed);
    await fileBuffer.reload();
    assert.equal(fileBuffer.getText(), changed);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].beforeRevision, beforeRevision);
    assert.equal(batches[0].afterRevision, fileBuffer.getTextRevision());
    assert.ok(batches[0].changes.length > 1);
    const replay = new TextBuffer(original);
    buffers.push(replay);
    for (const change of batches[0].changes) {
      assert.equal(replay.getText().slice(change.startIndex, change.oldEndIndex), change.oldText);
      assert.equal(change.newEndIndex, change.startIndex + change.newText.length);
      assert.equal(replay.getTextInRange(change.oldRange), change.oldText);
      assert.ok(isEqual(replay.setTextInRange(change.oldRange, change.newText), change.newRange));
    }
    assert.equal(replay.getText(), changed);
    assert.ok(
      isEqual(first.getRange(), [
        [0, 0],
        [0, 4],
      ]),
    );
    assert.ok(
      isEqual(second.getRange(), [
        [4, 0],
        [4, 4],
      ]),
    );
  });
});
