const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const MarkerLayer = require("../../../src/buffer/markers/marker-layer");

describe("Independent multiline edits", () => {
  const buffers = [];
  afterEach(() => {
    for (const buffer of buffers.splice(0)) buffer.destroy();
  });
  function build(text) {
    const buffer = new TextBuffer(text);
    buffers.push(buffer);
    const display = buffer.addDisplayLayer({ softWrapColumn: 14, tabLength: 4 });
    display.getScreenLines();
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    for (let row = 0; row < buffer.getLastRow() - 2; row += 3)
      for (const invalidate of ["never", "touch", "inside", "overlap", "surround"])
        for (const exclusive of [false, true])
          layer.markRange(
            [
              [row, 2],
              [row + 2, 4],
            ],
            { invalidate, exclusive },
          );
    buffer.clearUndoStack();
    return { buffer, display, layer };
  }
  const state = ({ buffer, display, layer }) => ({
    text: buffer.getText(),
    modified: buffer.buffer.isModified(),
    lines: display.getScreenLines().map((line) => [line.lineText, line.tags]),
    markers: layer.getMarkers().map((marker) => [marker.getRange().serialize(), marker.isValid()]),
  });
  function applyScalar(buffer, edits) {
    const source = buffer.getTextSnapshot();
    const planned = edits.map(({ range, text }) => ({
      start: source.offsetAt({ row: range[0][0], column: range[0][1] }),
      end: source.offsetAt({ row: range[1][0], column: range[1][1] }),
      text,
    }));
    buffer.transact(() => {
      let delta = 0;
      for (const { start, end, text } of planned) {
        const snapshot = buffer.getTextSnapshot();
        buffer.setTextInRange(
          [snapshot.positionAt(start + delta), snapshot.positionAt(end + delta)],
          text,
          { normalizeLineEndings: false },
        );
        delta += text.length - end + start;
      }
    });
  }
  for (const count of [3, 128]) {
    for (const ending of ["\n", "\r\n"]) {
      it(`preserves markers, layout, granular replay and history for ${count} edits with ${JSON.stringify(ending)}`, (t) => {
        const source = `first 😀${ending}\tsecond${ending}third 終${ending}gap${ending}`.repeat(
          count,
        );
        const edits = Array.from({ length: count }, (_, i) => ({
          range:
            i % 3 === 0
              ? [
                  [i * 4, 1],
                  [i * 4 + 2, 3],
                ]
              : [
                  [i * 4, 1],
                  [i * 4, 3],
                ],
          text:
            i % 3 === 1 ? `new😀${ending}middle${ending}end` : i % 3 === 2 ? "" : `new${ending}end`,
        }));
        const actual = build(source),
          expected = build(source),
          original = state(actual);
        const layout = t.mock.method(actual.buffer, "updateDisplayLayersForChange");
        const events = [];
        actual.buffer.onDidApplyChanges((batch) => events.push(...batch.changes));
        actual.buffer.setTextInIndependentRanges(edits.slice().reverse());
        applyScalar(expected.buffer, edits);
        assert.deepEqual(state(actual), state(expected));
        if (count >= 64) assert.equal(layout.mock.callCount(), 1);
        let replay = source;
        for (const event of events) {
          assert.equal(replay.slice(event.startIndex, event.oldEndIndex), event.oldText);
          replay =
            replay.slice(0, event.startIndex) + event.newText + replay.slice(event.oldEndIndex);
        }
        assert.equal(replay, actual.buffer.getText());
        const changed = state(actual);
        layout.mock.resetCalls();
        actual.buffer.undo();
        assert.deepEqual(state(actual), original);
        if (count >= 64) assert.equal(layout.mock.callCount(), 1);
        actual.buffer.redo();
        assert.deepEqual(state(actual), changed);
        const shadow = MarkerLayer.materializeSnapshot(actual.layer.createSnapshot());
        const eager = actual.layer.createEagerSnapshot();
        for (const id of Object.keys(eager)) assert.deepEqual(shadow[id].range, eager[id].range);
      });
    }
  }

  it("normalizes against original rows only when explicitly requested", () => {
    const literal = new TextBuffer("a\r\nb\nc"),
      normalized = new TextBuffer("a\r\nb\nc");
    buffers.push(literal, normalized);
    const edits = [
      {
        range: [
          [0, 0],
          [0, 1],
        ],
        text: "X\nY",
      },
      {
        range: [
          [1, 0],
          [1, 1],
        ],
        text: "Z\r\nW",
      },
    ];
    literal.setTextInIndependentRanges(edits);
    normalized.setTextInIndependentRanges(edits, { normalizeLineEndings: true });
    assert.equal(literal.getText(), "X\nY\r\nZ\r\nW\nc");
    assert.equal(normalized.getText(), "X\r\nY\r\nZ\nW\nc");
  });

  it("rolls back all multiline changes when syntax notification fails", (t) => {
    const source = "first\r\nsecond\r\nthird\r\n".repeat(80);
    const actual = build(source),
      before = state(actual);
    let notified = false;
    t.mock.method(actual.buffer.languageMode, "bufferDidChange", () => {
      if (!notified) {
        notified = true;
        throw new Error("syntax failed");
      }
    });
    const events = [];
    actual.buffer.onDidApplyChanges((batch) => events.push(...batch.changes));
    assert.throws(
      () =>
        actual.buffer.setTextInIndependentRanges(
          Array.from({ length: 80 }, (_, i) => ({
            range: [
              [i * 3, 1],
              [i * 3 + 1, 2],
            ],
            text: "a\nb\nc",
          })),
        ),
      { message: "syntax failed" },
    );
    assert.deepEqual(state(actual), before);
    let replay = source;
    for (const event of events) {
      assert.equal(replay.slice(event.startIndex, event.oldEndIndex), event.oldText);
      replay = replay.slice(0, event.startIndex) + event.newText + replay.slice(event.oldEndIndex);
    }
    assert.equal(replay, source);
  });

  for (const count of [2, 128]) {
    it(`retains original offsets when ${count} adjacent edits form and split CRLF`, () => {
      const buffer = new TextBuffer("x\ny\n".repeat(count));
      buffers.push(buffer);
      const edits = Array.from({ length: count }, (_, i) => [
        {
          range: [
            [i * 2, 0],
            [i * 2, 1],
          ],
          text: "\r",
        },
        {
          range: [
            [i * 2, 1],
            [i * 2 + 1, 0],
          ],
          text: "\nZ",
        },
      ]).flat();
      buffer.setTextInIndependentRanges(edits);
      assert.equal(buffer.getText(), "\r\nZy\n".repeat(count));
      buffer.undo();
      assert.equal(buffer.getText(), "x\ny\n".repeat(count));
      buffer.redo();
      assert.equal(buffer.getText(), "\r\nZy\n".repeat(count));
    });
  }
});
