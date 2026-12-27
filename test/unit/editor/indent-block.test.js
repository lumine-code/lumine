const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function fixture(t, rows, { softTabs = true } = {}) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const buffer = new TextBuffer(rows.join("\r\n"));
  const editor = new TextEditor({ buffer, autoIndent: false, softTabs, tabLength: 4 });
  t.after(() => editor.destroy());
  editor.setSelectedBufferRange(
    [
      [0, 0],
      [rows.length - 1, 0],
    ],
    { reversed: true, autoscroll: false },
  );
  buffer.clearUndoStack();
  return { editor, buffer };
}

for (const command of ["indentSelectedRows", "outdentSelectedRows", "indent"]) {
  for (const softTabs of [true, false]) {
    test(
      command +
        " batches mixed prefixes and preserves the exclusive last row with " +
        (softTabs ? "spaces" : "tabs"),
      (t) => {
        const rows = [
          ...Array.from({ length: 24 }, () => [
            "",
            " 🦊",
            "\t\ttabs",
            "   \tvalue",
            "       ",
            "nospace",
          ]).flat(),
          "    excluded",
        ];
        const { editor, buffer } = fixture(t, rows, { softTabs });
        const original = editor.getText();
        const before = editor.getSelectedBufferRange().serialize();
        const expected = rows.map((line, i) => {
          if (i === rows.length - 1 || !line) return line;
          if (command === "outdentSelectedRows") return line.replace(/^( {1,4}|\t)/, "");
          return (softTabs ? "    " : "\t") + line;
        });
        const changes = [];
        buffer.onDidApplyChanges((batch) => changes.push(batch.changes));
        const update = t.mock.method(buffer, "updateDisplayLayersForChange");
        const result = editor[command]();
        if (command === "indent") assert.equal(result, undefined);
        else assert.deepEqual(result, [undefined]);
        assert.equal(update.mock.callCount(), 1);
        assert.equal(changes.length, 1);
        assert.deepEqual(
          changes[0].map((change) => change.oldRange.start.row),
          rows.flatMap((line, i) => (line === expected[i] ? [] : [i])),
        );
        assert.equal(editor.getText(), expected.join("\r\n"));
        assert.ok(editor.getLastSelection().isReversed());
        const after = editor.getSelectedBufferRange().serialize();
        assert.ok(buffer.undo());
        assert.equal(editor.getText(), original);
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), before);
        assert.ok(editor.getLastSelection().isReversed());
        assert.ok(buffer.redo());
        assert.equal(editor.getText(), expected.join("\r\n"));
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), after);
        assert.ok(editor.getLastSelection().isReversed());
      },
    );
  }
}

test("a custom range tracker can still inspect each intermediate row", (t) => {
  const rows = Array(65).fill("a");
  const { buffer, editor } = fixture(t, rows);
  const observed = [];
  const layer = buffer.addMarkerLayer({
    trackRanges(ranges) {
      observed.push(buffer.getLength());
      return ranges.map(({ id }) => ({ id, range: buffer.getRange() }));
    },
  });
  layer.markRange(buffer.getRange(), { invalidate: "never" });
  const before = buffer.getLength();
  editor.indentSelectedRows();
  assert.deepEqual(
    observed,
    Array.from({ length: 64 }, (_, i) => before + 4 * (i + 1)),
  );
});

test("indentation cannot mutate the document from a will-change observer", (t) => {
  const { editor, buffer } = fixture(t, Array(65).fill("a"));
  let called = 0;
  buffer.onWillChange(() => {
    called++;
    assert.throws(() => editor.getLastSelection().indentSelectedRows(), /onWillChange/);
  });
  editor.indentSelectedRows();
  assert.equal(called, 1);
});

for (const count of [7, 8, 127, 128]) {
  test(`row prefix batching respects the threshold at ${count} rows`, (t) => {
    const { editor, buffer } = fixture(t, Array(count + 1).fill("a"));
    const updates = t.mock.method(buffer, "updateDisplayLayersForChange");
    editor.indentSelectedRows();
    assert.equal(updates.mock.callCount(), count < 8 ? count : 1);
    assert.equal(buffer.getText(), "    a\r\n".repeat(count) + "a");
    editor.outdentSelectedRows();
    assert.equal(updates.mock.callCount(), count < 8 ? count * 2 : 2);
    assert.equal(buffer.getText(), "a\r\n".repeat(count) + "a");
  });
}
