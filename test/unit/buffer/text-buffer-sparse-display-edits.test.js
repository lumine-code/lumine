const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const Range = require("../../../src/text/range");
const positionMapper = require("../../../src/buffer/edits/buffer-position-after-change");

describe("Sparse independent edits with display geometry", () => {
  const buffers = [];
  afterEach(() => {
    for (const buffer of buffers.splice(0)) buffer.destroy();
  });

  function build(rows = 33000, withDisplay = true) {
    const buffer = new TextBuffer("a\t😀\r\n".repeat(rows - 1) + "a\t😀");
    buffers.push(buffer);
    const display = withDisplay ? buffer.addDisplayLayer({ tabLength: 4 }) : null;
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const markers = [
      layer.markRange(
        [
          [0, 0],
          [rows - 1, 4],
        ],
        { invalidate: "never" },
      ),
      layer.markRange(
        [
          [Math.floor(rows / 2), 1],
          [Math.floor(rows / 2), 4],
        ],
        { exclusive: true },
      ),
    ];
    return { buffer, display, markers };
  }

  function sparseEdits(rows, text = "X\nY") {
    return Array.from({ length: 64 }, (_, index) => {
      const row = Math.floor((index * (rows - 1)) / 63);
      return {
        range: [
          [row, 1],
          [row, 1],
        ],
        text,
      };
    });
  }

  function state({ buffer, display, markers }) {
    const count = display?.getScreenLineCount();
    return {
      text: buffer.getText(),
      markers: markers.map((marker) => [marker.getRange().serialize(), marker.isValid()]),
      screenRows: count,
      sampleLines:
        display &&
        [0, Math.floor(count / 2), count - 1].map((row) => {
          const line = display.getScreenLines(row, row + 1)[0];
          return [line.lineText, line.tags];
        }),
    };
  }

  it("avoids a broad rescan while preserving text, markers, granular events and undo/redo", (t) => {
    const actual = build(),
      expected = build();
    const original = actual.buffer.getText();
    const edits = sparseEdits(33000);
    actual.display.getScreenLineCount();
    expected.display.getScreenLineCount();
    const storage = t.mock.method(actual.buffer.buffer, "prepareEdits");
    const display = t.mock.method(actual.buffer, "updateDisplayLayersForChange");
    const applied = [];
    actual.buffer.onDidApplyChanges((batch) => applied.push(batch));

    actual.buffer.setTextInIndependentRanges(edits);
    expected.buffer.transact(() => {
      for (const edit of [...edits].reverse())
        expected.buffer.setTextInRange(edit.range, edit.text, { normalizeLineEndings: false });
    });
    assert.equal(storage.mock.callCount(), 0);
    assert.equal(display.mock.callCount(), 64);
    assert.deepEqual(state(actual), state(expected));
    assert.equal(applied.length, 1);
    assert.equal(applied[0].changes.length, 64);
    let replay = original;
    for (const change of applied[0].changes) {
      assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
      replay =
        replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
    }
    assert.equal(replay, actual.buffer.getText());

    for (const operation of ["undo", "redo"]) {
      display.mock.resetCalls();
      actual.buffer[operation]();
      expected.buffer[operation]();
      assert.equal(storage.mock.callCount(), 0);
      assert.equal(display.mock.callCount(), 64);
      assert.deepEqual(state(actual), state(expected));
      if (operation === "undo") assert.equal(actual.buffer.getText(), original);
    }
  });

  it("declines the sparse optimization before preparing storage or notifying will-change", (t) => {
    const { buffer } = build();
    const original = buffer.getText(),
      revision = buffer.getTextRevision();
    const notify = t.mock.method(buffer, "emitWillChangeEvent");
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    const edits = sparseEdits(33000).map((edit) => ({
      ...edit,
      range: Range.fromObject(edit.range),
    }));
    assert.equal(buffer.tryApplyIndependentEdits(edits, true), false);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(storage.mock.callCount(), 0);
    assert.equal(buffer.getText(), original);
    assert.equal(buffer.getTextRevision(), revision);
  });

  for (const rows of [12000, 32767, 32768]) {
    it(`uses local display updates only at the large-span boundary (${rows} rows)`, (t) => {
      const { buffer } = build(rows);
      const storage = t.mock.method(buffer.buffer, "prepareEdits");
      buffer.setTextInIndependentRanges(sparseEdits(rows));
      assert.equal(storage.mock.callCount(), rows < 32768 ? 1 : 0);
    });
  }

  it("retains storage batching for a large sparse buffer without a display layer", (t) => {
    const { buffer } = build(33000, false);
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextInIndependentRanges(sparseEdits(33000));
    assert.equal(storage.mock.callCount(), 1);
  });

  it("shares one tracker map and agrees with scalar right affinity through touching edits", (t) => {
    const text = "line content\n".repeat(300);
    const actual = new TextBuffer(text);
    const expected = new TextBuffer(text);
    buffers.push(actual, expected);
    const index = t.mock.method(positionMapper, "indexIndependentEdits");
    const fallback = t.mock.method(expected, "tryApplyIndependentEdits", () => false);
    const storage = t.mock.method(actual.buffer, "prepareEdits");
    const display = t.mock.method(actual, "updateDisplayLayersForChange");
    const edits = [
      {
        range: [
          [0, 1],
          [1, 1],
        ],
        text: "",
      },
      {
        range: [
          [1, 1],
          [1, 3],
        ],
        text: "tail\n",
      },
      {
        range: [
          [1, 3],
          [2, 1],
        ],
        text: "Z",
      },
      {
        range: [
          [2, 1],
          [2, 1],
        ],
        text: "!",
      },
      ...Array.from({ length: 256 }, (_, index) => {
        const row = index + 3;
        return {
          range: [
            [row, 1],
            [row, 3],
          ],
          text: index % 2 ? "XX" : "Y\nY",
        };
      }),
    ];
    const points = [
      [0, 0],
      [1, 2],
      [0, 2],
      [1, 1],
      [1, 3],
      [2, 0],
      [2, 1],
      [2, 2],
      [3, 0],
      [3, 1],
      [3, 3],
      [129, 2],
      [258, 3],
      [290, 0],
    ];
    const track = (buffer) =>
      points.map((point) => buffer.trackTransactionPosition(buffer.clipPosition(point)));
    const actualTrackers = track(actual);
    const expectedTrackers = track(expected);
    try {
      assert.equal(actual.setTextInIndependentRanges(edits), true);
      assert.equal(expected.setTextInIndependentRanges(edits), true);
      assert.equal(storage.mock.callCount(), 1);
      assert.notEqual(fallback.mock.callCount(), 0);
      assert.equal(index.mock.callCount(), 1);
      assert.equal(display.mock.calls.at(-1).arguments[1], index.mock.calls.at(-1).result);
      assert.deepEqual(
        actualTrackers.map((tracker) => tracker.position),
        expectedTrackers.map((tracker) => tracker.position),
      );
      // The point inside the deletion also moves through the later splices
      // that touch its right edge, including the final empty-range insert.
      assert.deepEqual(actualTrackers[2].position.serialize(), [1, 2]);
    } finally {
      for (const tracker of [...actualTrackers, ...expectedTrackers]) tracker.dispose();
    }
  });

  for (const trackerCount of [0, 1]) {
    it(`does not build a map for ${trackerCount} transaction trackers`, (t) => {
      const { buffer } = build(200, false);
      const index = t.mock.method(positionMapper, "indexIndependentEdits");
      const display = t.mock.method(buffer, "updateDisplayLayersForChange");
      const trackers = Array.from({ length: trackerCount }, () =>
        buffer.trackTransactionPosition(buffer.clipPosition([150, 0])),
      );
      try {
        assert.equal(buffer.setTextInIndependentRanges(sparseEdits(200)), true);
        assert.equal(index.mock.callCount(), 0);
        assert.equal(Array.isArray(display.mock.calls.at(-1).arguments[1]), true);
      } finally {
        for (const tracker of trackers) tracker.dispose();
      }
    });
  }

  it("retains storage batching when old multiline ranges densely cover a large span", (t) => {
    const { buffer } = build();
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextInIndependentRanges(
      Array.from({ length: 64 }, (_, index) => ({
        range: [
          [index * 512, 0],
          [(index + 1) * 512, 0],
        ],
        text: "replacement\n",
      })),
    );
    assert.equal(storage.mock.callCount(), 1);
  });

  it("counts inserted multiline text when deciding whether a large batch is sparse", (t) => {
    const { buffer } = build();
    const storage = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextInIndependentRanges(sparseEdits(33000, "new\n".repeat(600)));
    assert.equal(storage.mock.callCount(), 1);
  });
});
