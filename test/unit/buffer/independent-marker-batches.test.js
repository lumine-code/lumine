"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextEditor = require("../../../src/editor/text-editor");
const { tryApplyIndependentEdits } = require("../../../src/buffer/edits/independent-edits");

const point = (row, column) => [
  [row, column],
  [row, column],
];
const edits = Array.from({ length: 64 }, (_, i) => ({ range: point(10 + i, 3), text: "!" }));

function document(t, source = "abcdef\r\n".repeat(90)) {
  const buffer = new TextBuffer(source);
  t.after(() => buffer.destroy());
  return buffer;
}

test("a range tracker before a column of 128 cursors keeps one layout through history", (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const source = "0123456789abcd\r\n".repeat(1330);
  const buffer = new TextBuffer(source);
  const editor = new TextEditor({ buffer, autoIndent: false });
  t.after(() => editor.destroy());
  const tracked = t.mock.fn((ranges) => ranges);
  const layer = buffer.addMarkerLayer({ trackRanges: tracked, maintainHistory: true });
  const marker = layer.markRange([
    [2, 10],
    [2, 12],
  ]);
  const mode = buffer.getLanguageMode();
  mode.canBatchTextChanges = (count) => count >= 128;
  mode.bufferDidChangeBatch = t.mock.fn();
  editor.setSelectedBufferRanges(Array.from({ length: 128 }, (_, i) => point(1200 + i, 4)));
  const layout = t.mock.method(buffer, "updateDisplayLayersForChange");
  const publications = [];
  buffer.onDidApplyChanges(({ changes }) => publications.push(changes.length));
  for (const action of ["insertText", "undo", "redo"]) {
    if (action === "insertText") editor.insertText("x");
    else editor[action]();
    assert.equal(layout.mock.callCount(), 1, action);
    layout.mock.resetCalls();
    assert.equal(buffer.lineForRow(1327), action === "undo" ? "0123456789abcd" : "0123x456789abcd");
    assert.deepEqual(
      editor.getCursorBufferPositions().map((p) => p.serialize()),
      Array.from({ length: 128 }, (_, i) => [1200 + i, action === "undo" ? 4 : 5]),
    );
    assert.deepEqual(marker.getRange().serialize(), [
      [2, 10],
      [2, 12],
    ]);
    layer.verifyHistorySnapshot(layer.createSnapshot());
  }
  assert.deepEqual(publications, [128, 128, 128]);
  assert.equal(mode.bufferDidChangeBatch.mock.callCount(), 3);
  assert.equal(tracked.mock.callCount(), 0);
});

test("disjoint marker layers follow same-row edits and row shifts through undo and redo", (t) => {
  const source = "head " + "ab".repeat(64) + " tail\r\nlast";
  const buffer = document(t, source);
  const tracked = t.mock.fn((ranges) => ranges);
  const before = buffer.addMarkerLayer({ trackRanges: tracked }).markPosition([0, 4]);
  const layer = buffer.addMarkerLayer({ destroyInvalidatedMarkers: true, maintainHistory: true });
  const after = layer.markRange(
    [
      [0, 134],
      [1, 3],
    ],
    { invalidate: "touch" },
  );
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  const replacements = Array.from({ length: 64 }, (_, i) => ({
    range: [
      [0, 5 + i * 2],
      [0, 7 + i * 2],
    ],
    text: "X\r\n",
  }));
  buffer.setTextInIndependentRanges(replacements);
  assert.equal(storage.mock.callCount(), 1);
  const check = () => {
    assert.equal(buffer.getText(), "head " + "X\r\n".repeat(64) + " tail\r\nlast");
    assert.deepEqual(before.getStartPosition().serialize(), [0, 4]);
    assert.deepEqual(after.getRange().serialize(), [
      [64, 1],
      [65, 3],
    ]);
    assert.equal(after.isValid(), true);
    layer.verifyHistorySnapshot(layer.createSnapshot());
    assert.equal(tracked.mock.callCount(), 0);
  };
  check();
  assert.ok(buffer.undo());
  assert.equal(buffer.getText(), source);
  assert.deepEqual(after.getRange().serialize(), [
    [0, 134],
    [1, 3],
  ]);
  assert.ok(buffer.redo());
  check();
});

for (const stage of ["existing", "added", "moved", "tracker installed"]) {
  test("a touching marker keeps intermediate reads when " + stage + " at will-change", (t) => {
    const buffer = document(t);
    const seen = [];
    const tracker = (ranges) => {
      seen.push([buffer.lineForRow(10), buffer.lineForRow(73)]);
      return ranges;
    };
    const layer = buffer.addMarkerLayer({
      trackRanges: stage === "tracker installed" ? null : tracker,
    });
    const range = [
      [1, 0],
      [10, 3],
    ];
    const marker = layer.markRange(
      stage === "existing" || stage === "tracker installed" ? range : point(1, 0),
    );
    buffer.onWillChange(() => {
      if (stage === "added") layer.markRange(range);
      if (stage === "moved") marker.setRange(range);
      if (stage === "tracker installed") layer.setRangeTracker(tracker);
    });
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextInIndependentRanges(edits);
    assert.equal(storage.mock.callCount(), 0);
    assert.deepEqual(seen, [["abc!def", "abcdef"]]);
  });
}

test("a marker at the closed far endpoint is destroyed with the exact scalar revision", (t) => {
  const buffer = document(t);
  const layer = buffer.addMarkerLayer({ destroyInvalidatedMarkers: true });
  const marker = layer.markPosition([73, 3], { invalidate: "touch", exclusive: true });
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  const seen = [];
  marker.onDidDestroy(() => seen.push(buffer.getTextRevision()));
  const revision = buffer.getTextRevision();
  buffer.setTextInIndependentRanges(edits);
  assert.equal(storage.mock.callCount(), 0);
  assert.deepEqual(seen, [revision + 64]);
});

test("a distant tracker preserves a scalar language mode's intermediate reads", (t) => {
  const buffer = document(t);
  const seen = [];
  const layer = buffer.addMarkerLayer({ trackRanges: (ranges) => ranges });
  layer.markPosition([1, 1]);
  t.mock.method(buffer.getLanguageMode(), "bufferDidChange", () =>
    seen.push(buffer.lineForRow(73)),
  );
  buffer.setTextInIndependentRanges(edits);
  assert.deepEqual(seen, [...Array(63).fill("abcdef"), "abc!def"]);
});

test("a transaction position can move a previously distant marker onto the next edit", (t) => {
  const buffer = document(t);
  const seen = [];
  const layer = buffer.addMarkerLayer({
    trackRanges(ranges) {
      seen.push(buffer.lineForRow(73));
      return ranges;
    },
  });
  const marker = layer.markPosition([1, 0]);
  const position = buffer.trackTransactionPosition(0, (index) => {
    if (index === 0) marker.setRange(point(11, 3));
    return index + 1;
  });
  t.after(() => position.dispose());
  buffer.setTextInIndependentRanges(edits);
  assert.equal(position.position, 64);
  assert.deepEqual(seen, ["abcdef"]);
});

test("the batch threshold and sparse display guard still apply with a distant tracker", (t) => {
  const buffer = document(t, "abcdef\n".repeat(33080));
  buffer.addDisplayLayer({});
  buffer.addMarkerLayer({ trackRanges: (ranges) => ranges }).markPosition([0, 3]);
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  buffer.setTextInIndependentRanges(edits.slice(1));
  assert.equal(storage.mock.callCount(), 0);
  buffer.setTextInIndependentRanges([...edits.slice(1), { range: point(33000, 2), text: "!" }]);
  assert.equal(storage.mock.callCount(), 0);
  buffer.setTextInIndependentRanges(edits);
  assert.equal(storage.mock.callCount(), 1);
});

test("a CRLF seam after a distant tracker retains scalar storage", (t) => {
  const buffer = document(t, "head\n" + "a\rZ\n".repeat(64));
  buffer.addMarkerLayer({ trackRanges: (ranges) => ranges }).markPosition([0, 2]);
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  buffer.setTextInIndependentRanges(
    edits.map((_, i) => ({
      range: [
        [i + 1, 2],
        [i + 1, 3],
      ],
      text: "",
    })),
  );
  assert.equal(storage.mock.callCount(), 0);
  assert.equal(buffer.getText(), "head\n" + "a\r\n".repeat(64));
});

test("a marker shifted lazily onto an edit uses its current bounds", (t) => {
  const buffer = document(t);
  const trackRanges = t.mock.fn((ranges) => ranges);
  const layer = buffer.addMarkerLayer({ trackRanges });
  layer.markPosition([9, 3]);
  buffer.insert([0, 0], "\n");
  buffer.setTextInIndependentRanges(edits);
  assert.equal(trackRanges.mock.callCount(), 1);
  assert.deepEqual(trackRanges.mock.calls[0].arguments[1].oldRange.serialize(), point(10, 3));
});

test("display preparation can still install a tracker before the storage commit", (t) => {
  const buffer = document(t);
  const display = buffer.addDisplayLayer({});
  const seen = [];
  const tracked = buffer.addMarkerLayer({
    trackRanges(ranges) {
      seen.push(buffer.lineForRow(73));
      return ranges;
    },
  });
  tracked.markPosition([0, 0]);
  const prepare = display.bufferWillChange.bind(display);
  t.mock.method(
    display,
    "bufferWillChange",
    (event) => {
      tracked.markPosition([10, 3]);
      return prepare(event);
    },
    { times: 1 },
  );
  buffer.setTextInIndependentRanges(edits);
  assert.deepEqual(seen, ["abcdef"]);
  assert.equal(buffer.getTextRevision(), 64);
  assert.equal(display.getScreenLines(73, 74)[0].lineText, "abc!def");
});

test("ordered splices and reverse diffs keep their observer gate even for a distant marker", (t) => {
  const buffer = document(t);
  buffer.addMarkerLayer({ trackRanges: (ranges) => ranges }).markPosition([0, 0]);
  const willChange = t.mock.fn();
  buffer.onWillChange(willChange);
  const orderedSplices = t.mock.fn();
  const plan = edits.map(({ range, text }) => ({
    range: TextBuffer.Range.fromObject(range),
    text,
  }));
  for (const options of [{ orderedSplices }, { reverseDiff: plan }])
    assert.equal(tryApplyIndependentEdits(buffer, plan, false, "undo", options), false);
  assert.equal(willChange.mock.callCount(), 0);
  assert.equal(orderedSplices.mock.callCount(), 0);
});

function installColumns(buffer, options = {}) {
  const updates = [];
  const tracker = (ranges, change) => {
    const start = change.oldRange.start,
      delta = change.newRange.end.column - change.oldRange.end.column;
    updates.push([
      start.row,
      start.column,
      change.oldRange.end.column,
      change.newText,
      ranges.map(({ range }) => range.serialize()),
    ]);
    return ranges.map(({ id, range }) => ({
      id,
      range: [range.start, [range.end.row, range.end.column + delta]],
    }));
  };
  const layer = buffer.addMarkerLayer({ maintainHistory: true, trackRanges: tracker, ...options });
  for (let row = 0; row < 128; row++)
    layer.markRange(
      [
        [row, 0],
        [row, 6],
      ],
      { invalidate: "never", exclusive: true },
    );
  const mode = buffer.getLanguageMode();
  mode.canBatchTextChanges = (count) => count >= 128;
  mode.bufferDidChangeBatch = () => {};
  return { tracker, layer, updates };
}

for (const replace of [false, true]) {
  test(
    "a change-only tracker sees the scalar sequence during a column " +
      (replace ? "replacement" : "insertion") +
      " and history",
    (t) => {
      const run = (enabled) => {
        const buffer = document(t, "abcdef\r\n".repeat(132));
        const { layer, updates } = installColumns(buffer, { trackRangesFromChangesOnly: enabled });
        const storage = t.mock.method(buffer.buffer, "prepareEdits");
        const edits = Array.from({ length: 128 }, (_, row) => ({
          range: [
            [row, 2],
            [row, replace ? 4 : 2],
          ],
          text: "δ" + (row % 3),
        }));
        const seen = [],
          batches = [];
        buffer.onDidApplyChanges((event) =>
          batches.push(
            event.changes.map((c) => [c.oldRange.serialize(), c.newRange.serialize(), c.newText]),
          ),
        );
        for (const action of ["set", "undo", "redo"]) {
          if (action === "set") buffer.setTextInIndependentRanges(edits);
          else buffer[action]();
          assert.equal(storage.mock.callCount(), enabled ? 1 : 0, action);
          storage.mock.resetCalls();
          layer.verifyHistorySnapshot(layer.createSnapshot());
          seen.push([buffer.getText(), layer.getMarkers().map((m) => m.getRange().serialize())]);
        }
        assert.equal(batches.length, 3);
        assert.equal(updates.length, 128 * 3);
        return { seen, batches, updates };
      };
      assert.deepEqual(run(true), run(false));
    },
  );
}

test("change-only tracking follows layer copies and a replacement tracker must opt in again", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  const { layer, tracker } = installColumns(buffer);
  layer.setRangeTracker(tracker, { changesOnly: true });
  const copy = layer.copy();
  layer.destroy();
  assert.ok(copy.getRangeTracker() === tracker, "copied callback identity");
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  const edits = Array.from({ length: 128 }, (_, row) => ({ range: point(row, 2), text: "a" }));
  buffer.setTextInIndependentRanges(edits);
  assert.equal(storage.mock.callCount(), 1);
  const seen = [];
  copy.setRangeTracker((ranges, change) => {
    seen.push([buffer.lineForRow(0), buffer.lineForRow(127)]);
    return tracker(ranges, change);
  });
  storage.mock.resetCalls();
  buffer.setTextInIndependentRanges(edits);
  assert.equal(storage.mock.callCount(), 0);
  assert.deepEqual(seen[0], ["abaacdef", "abacdef"]);
  assert.deepEqual(seen.at(-1), ["abaacdef", "abaacdef"]);
});

test("a new tracker installed before publication can still inspect each intermediate row", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  const { layer, tracker } = installColumns(buffer, { trackRangesFromChangesOnly: true });
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  const seen = [];
  buffer.onWillChange(() =>
    layer.setRangeTracker((ranges, change) => {
      seen.push(buffer.lineForRow(127));
      return tracker(ranges, change);
    }),
  );
  buffer.setTextInIndependentRanges(
    Array.from({ length: 128 }, (_, row) => ({ range: point(row, 2), text: "x" })),
  );
  assert.equal(storage.mock.callCount(), 0);
  assert.equal(seen[0], "abcdef");
  assert.equal(seen.at(-1), "abxcdef");
});

test("marker destruction still observes the intermediate buffer even with a change-only tracker", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  const { layer } = installColumns(buffer, {
    trackRangesFromChangesOnly: true,
    destroyInvalidatedMarkers: true,
  });
  const seen = [];
  const marker = layer.markPosition([1, 2], { invalidate: "touch" });
  marker.onDidDestroy(() => seen.push([buffer.lineForRow(1), buffer.lineForRow(127)]));
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  buffer.setTextInIndependentRanges(
    Array.from({ length: 128 }, (_, row) => ({ range: point(row, 2), text: "!" })),
  );
  assert.equal(storage.mock.callCount(), 0);
  assert.deepEqual(seen, [["ab!cdef", "abcdef"]]);
});

test("change-only markers keep intermediate coordinates when a scalar grammar needs each edit", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  installColumns(buffer, { trackRangesFromChangesOnly: true });
  const mode = buffer.getLanguageMode();
  const seen = [];
  mode.canBatchTextChanges = () => false;
  mode.bufferDidChange = () => seen.push(buffer.lineForRow(127));
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  buffer.setTextInIndependentRanges(
    Array.from({ length: 128 }, (_, row) => ({ range: point(row, 2), text: "x" })),
  );
  assert.equal(storage.mock.callCount(), 0);
  assert.equal(seen.length, 128);
  assert.equal(seen[0], "abcdef");
  assert.equal(seen.at(-1), "abxcdef");
});

test("shared rows, snapshots and multiline text still take the scalar path for custom markers", (t) => {
  for (const kind of ["same row", "snapshot", "multiline", "large", "line removal"]) {
    const buffer = document(t, "abcdef\n".repeat(132));
    const { updates } = installColumns(buffer, { trackRangesFromChangesOnly: true });
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    const text =
      kind === "multiline"
        ? "X\n"
        : kind === "large"
          ? "x".repeat(8193)
          : kind === "snapshot"
            ? buffer.getTextSnapshot().subtext(0, 1)
            : "x";
    const edits = Array.from({ length: 128 }, (_, row) => ({
      range:
        kind === "same row"
          ? point(row >> 1, (row % 2) + 1)
          : kind === "line removal"
            ? [
                [row, 2],
                [row + 1, 0],
              ]
            : point(row, 2),
      text,
    }));
    buffer.setTextInIndependentRanges(edits);
    assert.equal(storage.mock.callCount(), 0, kind);
    assert.ok(updates.length > 0, kind);
  }
});

test("reinstalling the same callback without the flag restores intermediate reads", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  const { layer, tracker } = installColumns(buffer, { trackRangesFromChangesOnly: true });
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  for (const options of [null, undefined, { changesOnly: 1 }]) {
    layer.setRangeTracker(tracker, { changesOnly: true });
    layer.setRangeTracker(tracker, options);
    buffer.setTextInIndependentRanges(
      Array.from({ length: 128 }, (_, row) => ({ range: point(row, 2), text: "?" })),
    );
    assert.equal(storage.mock.callCount(), 0);
  }
});

test("a single large deletion keeps the whole column on the ordinary marker path", (t) => {
  const buffer = document(t, "abcdefgh\n".repeat(127) + "x".repeat(8194));
  const { layer } = installColumns(buffer, { trackRangesFromChangesOnly: true });
  const tracker = t.mock.fn(() => []);
  layer.setRangeTracker(tracker, { changesOnly: true });
  const storage = t.mock.method(buffer.buffer, "prepareEdits");
  buffer.setTextInIndependentRanges(
    Array.from({ length: 128 }, (_, row) => ({
      range: [
        [row, 1],
        [row, row === 127 ? 8194 : 3],
      ],
      text: "",
    })),
  );
  assert.equal(storage.mock.callCount(), 0);
  assert.equal(tracker.mock.callCount(), 128);
  assert.equal(buffer.lineForRow(127), "x");
});

test("a failed tracker registration leaves the previous intermediate reader intact", (t) => {
  const buffer = document(t, "abcdef\n".repeat(132));
  const { layer, tracker } = installColumns(buffer);
  assert.throws(
    () =>
      layer.setRangeTracker(() => [], {
        get changesOnly() {
          throw new Error("failed options");
        },
      }),
    /failed options/,
  );
  assert.ok(layer.getRangeTracker() === tracker, "preserved the original tracker");
});
