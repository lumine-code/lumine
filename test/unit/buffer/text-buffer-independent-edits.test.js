const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");

describe("Independent edit batches", () => {
  const buffers = [];
  afterEach(() => {
    for (const buffer of buffers.splice(0)) buffer.destroy();
  });
  const source = Array.from({ length: 128 }, (_, row) => `  row_${row}\t😀ą\r\n`).join("");
  const edits = Array.from({ length: 128 }, (_, row) => ({
    range: [
      [row, row % 3],
      [row, (row % 3) + (row % 2)],
    ],
    text: row % 2 ? "" : "# 😀 ",
  }));
  it("replays interleaved text transfers at the offsets of each intermediate document", () => {
    const rows = Array.from({ length: 12 }, (_, row) => ({
      start: { row, column: 1 },
      end: { row, column: 2 },
      target: { row, column: 7 },
    }));
    let replica = "abcdeX12x34\r\n".repeat(rows.length);
    const buffer = new TextBuffer(replica);
    buffers.push(buffer);
    const batches = [];
    buffer.onDidApplyChanges(({ changes }) => batches.push(changes));

    // Separate the cuts from the insertions so the following lines
    // temporarily shift even though their final lengths stay the same.
    buffer.transact({ textTransfers: rows }, () => {
      for (const { start, end } of rows) buffer.delete([start, end]);
      for (const { target } of rows) buffer.insert(target, "b");
    });
    for (const step of ["edit", "undo", "redo"]) {
      if (step !== "edit") assert.equal(buffer[step](), true);
      assert.equal(batches.length, 1);
      for (const { startIndex, oldEndIndex, oldText, newText } of batches.shift()) {
        assert.equal(replica.slice(startIndex, oldEndIndex), oldText);
        replica = replica.slice(0, startIndex) + newText + replica.slice(oldEndIndex);
      }
      assert.equal(replica, buffer.getText(), step);
    }
  });

  function build() {
    const buffer = new TextBuffer(source);
    buffers.push(buffer);
    const display = buffer.addDisplayLayer({ softWrapColumn: 12, tabLength: 4 });
    display.getScreenLines();
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const markers = [];
    for (const invalidate of ["never", "surround", "overlap", "inside", "touch"]) {
      for (const exclusive of [true, false]) {
        markers.push(
          layer.markRange(
            [
              [0, 0],
              [127, 7],
            ],
            { invalidate, exclusive },
          ),
        );
        markers.push(
          layer.markRange(
            [
              [64, 1],
              [64, 6],
            ],
            { invalidate, exclusive },
          ),
        );
      }
    }
    return { buffer, display, markers };
  }
  function state({ buffer, display, markers }) {
    return {
      text: buffer.getText(),
      modified: buffer.buffer.isModified(),
      markers: markers.map((marker) => [marker.getRange().serialize(), marker.isValid()]),
      lines: display.getScreenLines().map((line) => [line.lineText, line.tags]),
      longest: display.getApproximateRightmostScreenPosition(),
    };
  }
  function scalar(buffer, changes) {
    buffer.transact(() => {
      for (const { range, text } of changes) buffer.setTextInRange(range, text);
    });
  }

  it("keeps the saved-file patch exact through repeated column insertions and undo", () => {
    const actual = build(),
      expected = build();
    const base = actual.buffer.getTextSnapshot();
    for (const text of ["x", "z", "😀"]) {
      const edits = Array.from({ length: 128 }, (_, row) => ({
        range: [
          [row, 2],
          [row, 2],
        ],
        text,
      }));
      actual.buffer.setTextInIndependentRanges(edits);
      scalar(expected.buffer, edits);
      assert.deepEqual(state(actual), state(expected));
      const restored = new TextBuffer(source);
      buffers.push(restored);
      restored.buffer.deserializeChanges(actual.buffer.buffer.serializeChanges());
      assert.equal(restored.getText(), actual.buffer.getText());
    }
    assert.equal(base.toString(), source);
    for (let i = 0; i < 3; i++) actual.buffer.undo();
    assert.equal(actual.buffer.getText(), source);
    assert.equal(actual.buffer.buffer.isModified(), false);
    for (let i = 0; i < 3; i++) actual.buffer.redo();
    assert.deepEqual(state(actual), state(expected));
  });

  it("commits text and display once while preserving granular events, marker states and undo/redo", (t) => {
    const actual = build(),
      expected = build();
    const prepare = t.mock.method(actual.buffer.buffer, "prepareEdits");
    const layout = t.mock.method(actual.buffer, "updateDisplayLayersForChange");
    const history = t.mock.method(actual.buffer.historyProvider, "pushPatch");
    const applied = [];
    actual.buffer.onDidApplyChanges((batch) => applied.push(batch));
    actual.buffer.setTextInIndependentRanges(edits);
    scalar(expected.buffer, edits);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(prepare.mock.calls[0].arguments[0].length, edits.length);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(history.mock.callCount(), 1);
    assert.deepEqual(state(actual), state(expected));
    assert.equal(applied.length, 1);
    assert.equal(applied[0].changes.length, edits.length);
    let replay = source;
    for (const change of applied[0].changes) {
      assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
      replay =
        replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
    }
    assert.equal(replay, actual.buffer.getText());
    prepare.mock.resetCalls();
    layout.mock.resetCalls();
    history.mock.resetCalls();
    actual.buffer.undo();
    expected.buffer.undo();
    assert.deepEqual(state(actual), state(expected));
    assert.equal(actual.buffer.getText(), source);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(history.mock.callCount(), 0);
    prepare.mock.resetCalls();
    layout.mock.resetCalls();
    actual.buffer.redo();
    expected.buffer.redo();
    assert.deepEqual(state(actual), state(expected));
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(history.mock.callCount(), 0);
  });

  it("keeps intermediate text visible to range-tracking callbacks", (t) => {
    const { buffer } = build();
    const seen = [];
    const tracked = buffer.addMarkerLayer({
      trackRanges(ranges) {
        seen.push(buffer.lineForRow(127));
        return ranges;
      },
    });
    tracked.markRange([
      [0, 0],
      [127, 8],
    ]);
    const prepare = t.mock.method(buffer.buffer, "prepareEditFromChange");
    buffer.setTextInIndependentRanges(edits);
    assert.equal(prepare.mock.callCount(), edits.length);
    assert.equal(seen[0], "  row_127\t😀ą");
    assert.equal(seen.at(-1), buffer.lineForRow(127));
  });

  it("rejects overlapping ranges, fractional columns and non-string text before changing text", () => {
    for (const first of [
      {
        range: [
          [0, 0.5],
          [0, 1.5],
        ],
        text: "X",
      },
      {
        range: [
          [1, 1],
          [1, 1],
        ],
        text: "prefix",
      },
      {
        range: [
          [0, 0],
          [0, 0],
        ],
        text: null,
      },
    ]) {
      const actual = build(),
        expected = build();
      const changes = [first, ...edits.slice(1)];
      assert.throws(() => actual.buffer.setTextInIndependentRanges(changes), RangeError);
      assert.deepEqual(state(actual), state(expected));
    }
  });

  it("rolls back the complete batch when a syntax observer throws", (t) => {
    const actual = build();
    const original = state(actual);
    const failure = new Error("syntax observer failed");
    let calls = 0;
    t.mock.method(actual.buffer.languageMode, "bufferDidChange", () => {
      if (++calls === 1) throw failure;
    });
    const applied = [];
    actual.buffer.onDidApplyChanges((batch) => applied.push(...batch.changes));
    assert.throws(
      () => actual.buffer.setTextInIndependentRanges(edits),
      (thrown) => thrown === failure,
    );
    assert.deepEqual(state(actual), original);
    let replay = source;
    for (const change of applied) {
      assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
      replay =
        replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
    }
    assert.equal(replay, source);
  });

  it("rechecks marker observers installed by will-change before committing", (t) => {
    const { buffer } = build();
    const seen = [];
    buffer.onWillChange(() => {
      const layer = buffer.addMarkerLayer({ destroyInvalidatedMarkers: true });
      const marker = layer.markRange(
        [
          [0, 0],
          [0, 4],
        ],
        { invalidate: "touch" },
      );
      marker.onDidDestroy(() => seen.push(buffer.lineForRow(127)));
    });
    const prepare = t.mock.method(buffer.buffer, "prepareEditFromChange");
    buffer.setTextInIndependentRanges(edits);
    assert.equal(prepare.mock.callCount(), edits.length);
    assert.deepEqual(seen, ["  row_127\t😀ą"]);
  });

  it("does not rewrite a large document for a small edited region", (t) => {
    const buffer = new TextBuffer("row\n".repeat(10000));
    buffers.push(buffer);
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextInIndependentRanges(
      Array.from({ length: 64 }, (_, row) => ({
        range: [
          [row, 0],
          [row, 0],
        ],
        text: "# ",
      })),
    );
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(buffer.lineForRow(63), "# row");
    assert.equal(buffer.lineForRow(64), "row");
  });

  it("validates the complete plan and expected revision before any mutation", () => {
    const buffer = new TextBuffer("first\nsecond\nthird");
    buffers.push(buffer);
    const revision = buffer.getTextRevision();
    assert.throws(
      () =>
        buffer.setTextInIndependentRanges([
          {
            range: [
              [0, 0],
              [0, 1],
            ],
            text: "X",
          },
          {
            range: [
              [0, 0],
              [2, 0],
            ],
            text: "Y",
          },
        ]),
      RangeError,
    );
    assert.equal(buffer.getText(), "first\nsecond\nthird");
    buffer.insert([0, 0], "prefix");
    assert.throws(
      () =>
        buffer.setTextInIndependentRanges(
          [
            {
              range: [
                [0, 0],
                [0, 1],
              ],
              text: "X",
            },
          ],
          { expectedRevision: revision },
        ),
      { message: /revision/ },
    );
    assert.equal(buffer.getText(), "prefixfirst\nsecond\nthird");
  });

  it("accepts unsorted rows, skips identities and avoids reading the full document", (t) => {
    const buffer = new TextBuffer("row\n".repeat(1000));
    buffers.push(buffer);
    const read = t.mock.method(buffer, "getText");
    const edits = Array.from({ length: 100 }, (_, row) => ({
      range: [
        [row, 0],
        [row, 3],
      ],
      text: `line_${row}`,
    })).reverse();
    assert.equal(buffer.setTextInIndependentRanges(edits), true);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(buffer.lineForRow(0), "line_0");
    assert.equal(buffer.lineForRow(99), "line_99");
    const revision = buffer.getTextRevision();
    assert.equal(
      buffer.setTextInIndependentRanges([
        {
          range: [
            [0, 0],
            [0, 6],
          ],
          text: "line_0",
        },
      ]),
      false,
    );
    assert.equal(buffer.getTextRevision(), revision);
    buffer.undo();
    assert.equal(buffer.buffer.isModified(), false);
    assert.equal(buffer.getText(), "row\n".repeat(1000));
  });

  it("compares short identities across piece and CRLF boundaries without creating subtrees", (t) => {
    const text = "x".repeat(32767) + "🦉\r\nnext";
    const buffer = new TextBuffer(text);
    buffers.push(buffer);
    const subtext = t.mock.method(PieceTree.prototype, "subtext");
    const applied = t.mock.fn();
    buffer.onDidApplyChanges(applied);
    const revision = buffer.getTextRevision();

    assert.equal(
      buffer.setTextInIndependentRanges(
        [
          {
            range: [
              [0, 32767],
              [0, 32769],
            ],
            text: "🦉",
          },
          {
            range: [
              [0, 32769],
              [1, 0],
            ],
            text: "\n",
          },
        ],
        { normalizeLineEndings: true },
      ),
      false,
    );
    assert.equal(subtext.mock.callCount(), 0);
    assert.equal(applied.mock.callCount(), 0);
    assert.equal(buffer.getTextRevision(), revision);
    assert.equal(buffer.getText(), text);
  });

  it("keeps the snapshot comparison for long text and publishes only actual edits", (t) => {
    const longLine = "z".repeat(9000);
    const text = `🦉\r\nwhole\r\n${longLine}\r\n`;
    const buffer = new TextBuffer(text);
    buffers.push(buffer);
    const start = buffer.getTextSnapshot().lineStart(2);
    const subtext = t.mock.method(PieceTree.prototype, "subtext");
    const applied = [];
    buffer.onDidApplyChanges(({ changes }) => {
      applied.push(changes.map(({ oldText, newText }) => [oldText, newText]));
    });

    assert.equal(
      buffer.setTextInIndependentRanges([
        {
          range: [
            [0, 0],
            [0, 2],
          ],
          text: "🦉",
        },
        {
          range: [
            [1, 0],
            [1, 2],
          ],
          text: new PieceTree("💡"),
        },
        {
          range: [
            [2, 0],
            [2, longLine.length],
          ],
          text: longLine,
        },
      ]),
      true,
    );

    const edited = `🦉\r\n💡ole\r\n${longLine}\r\n`;
    assert.ok(
      subtext.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [start, start + longLine.length]),
      ),
    );
    assert.deepEqual(applied, [[["wh", "💡"]]]);
    assert.equal(buffer.getText(), edited);
    buffer.undo();
    assert.equal(buffer.getText(), text);
    buffer.redo();
    assert.equal(buffer.getText(), edited);
  });

  it("batches multiple disjoint changes per row without moving markers in untouched gaps", (t) => {
    const actual = build(),
      expected = build();
    const planned = Array.from({ length: 128 }, (_, row) => [
      {
        range: [
          [row, 0],
          [row, 0],
        ],
        text: "#",
      },
      {
        range: [
          [row, 2],
          [row, 3],
        ],
        text: "",
      },
      {
        range: [
          [row, 6],
          [row, 7],
        ],
        text: "WORD",
      },
    ]).flat();
    const batches = [];
    actual.buffer.onDidApplyChanges((batch) => batches.push(batch));
    const layout = t.mock.method(actual.buffer, "updateDisplayLayersForChange");
    actual.buffer.setTextInIndependentRanges(planned.slice().reverse());
    scalar(expected.buffer, planned.slice().reverse());
    assert.equal(layout.mock.callCount(), 1);
    assert.deepEqual(state(actual), state(expected));
    let replay = source;
    for (const change of batches[0].changes) {
      assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
      replay =
        replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
    }
    assert.equal(replay, actual.buffer.getText());
    for (const operation of ["undo", "redo"]) {
      layout.mock.resetCalls();
      actual.buffer[operation]();
      expected.buffer[operation]();
      assert.deepEqual(state(actual), state(expected));
      assert.equal(layout.mock.callCount(), 1);
    }
  });

  it("replace-all batches adjacent matches and retains regex substitution semantics", (t) => {
    for (const replacement of ["$1$1", "", "$&!", "$$", "$`", "$'"]) {
      const text = "abc abc\r\n".repeat(70);
      const buffer = new TextBuffer(text);
      buffers.push(buffer);
      const layout = t.mock.method(buffer, "updateDisplayLayersForChange");
      assert.equal(buffer.replace(/(a|b|c)/g, replacement), 420);
      assert.equal(buffer.getText(), text.replace(/(a|b|c)/g, replacement));
      if (!replacement.includes("`") && !replacement.includes("'"))
        assert.equal(layout.mock.callCount(), 1);
      buffer.undo();
      assert.equal(buffer.getText(), text);
      buffer.redo();
      assert.equal(buffer.getText(), text.replace(/(a|b|c)/g, replacement));
    }
  });

  it("keeps regex offsets exact inside CRLF, including zero-width matches", () => {
    for (const regex of [/\r/g, /\n/g, /(?<=\r)(?=\n)/g, /(?:)/gu]) {
      for (const replacement of ["", "X", "\n"]) {
        const source = "a😀\r\n\r\nb\r\n".repeat(70);
        const buffer = new TextBuffer(source);
        buffers.push(buffer);
        buffer.replace(regex, replacement);
        assert.equal(
          buffer.getText(),
          source.replace(regex, replacement),
          `${regex} ${JSON.stringify(replacement)}`,
        );
        buffer.undo();
        assert.equal(buffer.getText(), source);
        buffer.redo();
        assert.equal(buffer.getText(), source.replace(regex, replacement));
      }
    }
  });

  it("rejects replace-all called from a will-change observer before preparing a batch", () => {
    const { buffer } = build();
    buffer.onWillChange(() => {
      assert.throws(() => buffer.replace(/row/g, "ROW"), { message: /onWillChange/ });
    });
    buffer.setTextInIndependentRanges(edits);
    assert.ok(!buffer.getText().includes("ROW"));
  });

  it("synchronizes marker history snapshots requested in the middle of a batch", (t) => {
    const { buffer, markers } = build();
    const layer = markers[0].layer;
    const snapshots = [];
    let calls = 0;
    t.mock.method(buffer.languageMode, "bufferDidChange", () => {
      if (++calls % 31 !== 0) return;
      const snapshot = layer.createSnapshot();
      layer.verifyHistorySnapshot(snapshot);
      snapshots.push({
        snapshot,
        ranges: [...snapshot.ranges].map(([id, range]) => [id, { ...range }]),
      });
    });
    buffer.setTextInIndependentRanges(edits);
    for (const { snapshot, ranges } of snapshots) assert.deepEqual([...snapshot.ranges], ranges);
    layer.verifyHistorySnapshot(layer.createSnapshot());
    buffer.undo();
    assert.equal(buffer.getText(), source);
  });

  it("matches scalar marker affinities for randomized touching edits on one row", () => {
    let seed = 771;
    const random = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    for (let trial = 0; trial < 25; trial++) {
      const text = "abcdef ".repeat(110);
      const actual = new TextBuffer(text),
        expected = new TextBuffer(text);
      buffers.push(actual, expected);
      const layers = [actual, expected].map((buffer) =>
        buffer.addMarkerLayer({ maintainHistory: true }),
      );
      for (let i = 0; i < 100; i++) {
        const start = random(700),
          end = start + random(701 - start);
        const options = {
          invalidate: ["never", "touch", "inside", "overlap", "surround"][random(5)],
          exclusive: random(2) === 0,
        };
        for (const layer of layers)
          layer.markRange(
            [
              [0, start],
              [0, end],
            ],
            options,
          );
      }
      const planned = Array.from({ length: 100 }, (_, i) => ({
        range: [
          [0, i * 7],
          [0, i * 7 + random(8)],
        ],
        text: ["", "X", "YYY"][random(3)],
      }));
      actual.setTextInIndependentRanges(planned);
      scalar(expected, planned.slice().reverse());
      const markerState = (layer) =>
        layer.getMarkers().map((marker) => [marker.getRange().serialize(), marker.isValid()]);
      assert.equal(actual.getText(), expected.getText(), `trial ${trial}`);
      assert.deepEqual(markerState(layers[0]), markerState(layers[1]), `trial ${trial}`);
      actual.undo();
      expected.undo();
      assert.deepEqual(markerState(layers[0]), markerState(layers[1]));
      actual.redo();
      expected.redo();
      assert.deepEqual(markerState(layers[0]), markerState(layers[1]));
    }
  });

  it("same-row scalar fallback rebases ranges when callbacks need intermediate text", () => {
    const text = "abc def ghi";
    const buffer = new TextBuffer(text);
    buffers.push(buffer);
    buffer.setTextInIndependentRanges([
      {
        range: [
          [0, 8],
          [0, 11],
        ],
        text: "Z",
      },
      {
        range: [
          [0, 0],
          [0, 3],
        ],
        text: "LONGER",
      },
    ]);
    assert.equal(buffer.getText(), "LONGER def Z");
    buffer.undo();
    assert.equal(buffer.getText(), text);
  });
});
