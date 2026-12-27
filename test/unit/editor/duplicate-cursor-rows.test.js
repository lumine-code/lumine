const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function fixture(t, lines, rows, { ending = "\n" } = {}) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const source = lines.join(ending);
  const buffer = new TextBuffer(source);
  const editor = new TextEditor({ buffer, softWrapped: false, autoIndent: false });
  t.after(() => editor.destroy());
  const points = rows.map((row) => [row, Math.min(row % 5, lines[row].length)]);
  const selections = points.map((point) => [point, point]);
  editor.setSelectedBufferRanges(selections, { autoscroll: false });
  buffer.clearUndoStack();
  const events = [];
  buffer.onDidApplyChanges((batch) =>
    events.push(
      batch.changes.map((change) => ({
        start: change.startIndex,
        end: change.oldEndIndex,
        text: change.newText,
        old: change.oldText,
      })),
    ),
  );
  return { editor, buffer, source, points, events };
}

function verifySplices(source, events, expected) {
  let text = source;
  for (const { start, end, text: inserted, old } of events) {
    assert.equal(text.slice(start, end), old);
    text = text.slice(0, start) + inserted + text.slice(end);
  }
  assert.equal(text, expected);
}

for (const ending of ["\n", "\r\n"]) {
  test(
    "duplicate distinct rows with adjacent cursors and preserve their identities using " +
      JSON.stringify(ending),
    (t) => {
      const rows = [10, 4, 17, 12, 0, 7, 5, 6, 8, 1, 16, 15];
      const lines = Array.from({ length: 20 }, (_, i) => (i === 4 ? "" : "line " + i + " 🐚"));
      const { editor, buffer, source, points, events } = fixture(t, lines, rows, { ending });
      const selections = editor.getSelections();
      const expected = lines
        .flatMap((line, row) => (rows.includes(row) ? [line, line] : [line]))
        .join(ending);
      const targets = points.map(([row, col]) => [row + rows.filter((r) => r <= row).length, col]);
      const boundary = buffer.markPosition([13, 0], { invalidate: "touch" });
      const gap = buffer.markRange(
        [
          [13, 1],
          [13, 3],
        ],
        { invalidate: "touch" },
      );
      const display = t.mock.method(buffer, "updateDisplayLayersForChange");
      const verify = (text, positions) => {
        assert.equal(editor.getText(), text);
        const current = editor.getSelections();
        assert.equal(current.length, selections.length);
        for (const [i, s] of current.entries()) {
          assert.ok(s === selections[i]);
          assert.deepEqual(s.getBufferRange().serialize(), [positions[i], positions[i]]);
        }
        assert.equal(gap.isValid(), true);
        assert.equal(buffer.getTextInRange(gap.getRange()), "in");
      };
      editor.duplicateLines();
      assert.equal(boundary.isValid(), false);
      verify(expected, targets);
      assert.equal(display.mock.callCount(), 1);
      assert.equal(events.length, 1);
      verifySplices(source, events[0], expected);
      assert.equal(events[0].length, rows.length);
      assert.deepEqual(
        events[0].map((e) => e.start),
        events[0].map((e) => e.start).sort((a, b) => b - a),
      );
      assert.ok(buffer.undo());
      verify(source, points);
      verifySplices(expected, events[1], source);
      assert.equal(display.mock.callCount(), 2);
      assert.ok(buffer.redo());
      verify(expected, targets);
      verifySplices(source, events[2], expected);
      assert.equal(display.mock.callCount(), 3);
    },
  );
}

test("a cursor on a wrapped continuation copies the complete physical row", (t) => {
  const rows = Array.from({ length: 8 }, (_, row) => row);
  const lines = [...rows.map((row) => "one two three four five " + row), "end"];
  const { editor, buffer, source } = fixture(t, lines, rows);
  editor.setEditorWidthInChars(8);
  editor.setSoftWrapped(true);
  editor.setSelectedBufferRanges(
    rows.map((row) => [
      [row, 16],
      [row, 16],
    ]),
  );
  buffer.clearUndoStack();
  assert.ok(editor.getScreenLineCount() > lines.length);
  const updates = t.mock.method(buffer, "updateDisplayLayersForChange");
  editor.duplicateLines();
  assert.equal(updates.mock.callCount(), 1);
  const copied = [...rows.flatMap((row) => [lines[row], lines[row]]), "end"].join("\n");
  assert.equal(buffer.getText(), copied);
  assert.deepEqual(
    editor.getCursors().map((cursor) => cursor.getBufferPosition().serialize()),
    rows.map((row) => [row * 2 + 1, 16]),
  );
  assert.ok(buffer.undo());
  assert.equal(buffer.getText(), source);
  assert.ok(buffer.redo());
  assert.equal(buffer.getText(), copied);
});

test("a range tracker can see copied source lines from the bottom up", (t) => {
  const rows = Array.from({ length: 12 }, (_, i) => i * 2);
  const lines = Array.from({ length: 27 }, (_, i) => "row " + i);
  const { buffer, editor } = fixture(t, lines, rows);
  const observed = [];
  const layer = buffer.addMarkerLayer({
    trackRanges(ranges) {
      observed.push(buffer.getText());
      return ranges.map(({ id }) => ({ id, range: buffer.getRange() }));
    },
  });
  layer.markRange(buffer.getRange(), { invalidate: "never" });
  editor.duplicateLines();
  const snapshots = rows.toReversed().map((row) => {
    lines.splice(row + 1, 0, lines[row]);
    return lines.join("\n");
  });
  assert.deepEqual(observed, snapshots);
});

test("copies at EOF and rows with several cursors keep their grouping", (t) => {
  const lines = Array.from({ length: 18 }, (_, i) => "row " + i);
  const rows = [0, 2, 4, 6, 8, 10, 12, 17];
  const { editor, buffer, source } = fixture(t, lines, rows);
  editor.addCursorAtBufferPosition([4, 1]);
  editor.duplicateLines();
  assert.equal(
    editor.getText(),
    lines.flatMap((line, i) => (rows.includes(i) ? [line, line] : [line])).join("\n"),
  );
  assert.equal(editor.getCursorCount(), 9);
  assert.ok(buffer.undo());
  assert.equal(editor.getText(), source);
});
