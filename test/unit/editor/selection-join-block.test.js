const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function exercise(
  t,
  lines,
  { control = false, reversed = false, ending = "\n", track = false, width } = {},
) {
  const text = [...lines, "after", "outside", "fold", ""].join(ending);
  const buffer = new TextBuffer(text);
  const editor = new TextEditor({ buffer, softWrapped: false, autoIndent: false });
  try {
    if (width) {
      editor.setEditorWidthInChars(width);
      editor.setSoftWrapped(true);
    }
    // Folding outside the command's range selects the existing screen path.
    if (control)
      editor.foldBufferRange([
        [lines.length + 1, 1],
        [lines.length + 2, 2],
      ]);
    editor.setSelectedBufferRange(
      [
        [0, 1],
        [lines.length - 1, 2],
      ],
      { reversed, autoscroll: false },
    );
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const markers = [];
    for (const row of [0, 1, 2, lines.length - 2]) {
      for (const exclusive of [false, true]) {
        markers.push(
          layer.markPosition([row, lines[row].length], { exclusive, invalidate: "touch" }),
        );
        markers.push(
          layer.markRange(
            [
              [row, 1],
              [row + 1, 1],
            ],
            { exclusive, invalidate: "inside" },
          ),
        );
      }
    }
    const intermediate = [];
    if (track) {
      const tracker = buffer.addMarkerLayer({
        trackRanges(ranges) {
          intermediate.push(buffer.getText());
          return ranges.map(({ id }) => ({ id, range: buffer.getRange() }));
        },
      });
      tracker.markRange(buffer.getRange(), { invalidate: "never" });
    }
    buffer.clearUndoStack();
    const changes = [];
    buffer.onDidApplyChanges(({ changes: edits }) =>
      changes.push(
        edits.map((e) => [
          e.startIndex,
          e.oldEndIndex,
          e.newEndIndex,
          e.oldText,
          e.newText,
          e.oldRange.serialize(),
          e.newRange.serialize(),
        ]),
      ),
    );
    const state = () => ({
      text: editor.getText(),
      selected: editor.getSelectedBufferRange().serialize(),
      reversed: editor.getLastSelection().isReversed(),
      markers: markers.map((m) => [m.getRange().serialize(), m.isValid()]),
    });
    const display = t.mock.method(buffer, "updateDisplayLayersForChange");
    assert.deepEqual(editor.joinLines(), [undefined]);
    const calls = display.mock.callCount();
    const joined = state();
    assert.equal(changes.length, 1);
    assert.ok(buffer.undo());
    const before = state();
    assert.equal(before.text, text);
    assert.ok(buffer.redo());
    const after = state();
    assert.deepEqual(after, joined);
    return { calls, events: { changes, joined, before, after, intermediate } };
  } finally {
    editor.destroy();
  }
}

for (const ending of ["\n", "\r\n"]) {
  test(
    "a block join preserves splice order, marker affinity and undo across " +
      JSON.stringify(ending),
    (t) => {
      const clipboard = TextEditor.clipboard;
      TextEditor.setClipboard({});
      t.after(() => TextEditor.setClipboard(clipboard));
      const lines = Array.from({ length: 16 }, () => ["  left\t ", " \t🦊", "", " right  "]).flat();
      const options = { ending, reversed: true };
      const direct = exercise(t, lines, options);
      const reference = exercise(t, lines, { ...options, control: true });
      assert.equal(direct.calls, 1);
      assert.ok(reference.calls > 1);
      assert.deepEqual(direct.events, reference.events);
    },
  );
}

test("a dependent whitespace row and a custom tracker retain scalar joins", (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  for (const track of [false, true]) {
    const lines = Array.from({ length: 12 }, (_, i) =>
      track || i !== 3 ? "    row " + i : " \t ",
    );
    const direct = exercise(t, lines, { track });
    const reference = exercise(t, lines, { track, control: true });
    assert.ok(direct.calls > 1);
    assert.deepEqual(direct.events, reference.events);
  }
});

test("wrapped block joins retain the first screen segment's indentation boundary", (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  for (const prefix of ["  ", " ".repeat(20)]) {
    const lines = Array.from({ length: 10 }, (_, row) => prefix + "wrapped words " + row);
    const direct = exercise(t, lines, { width: 9 });
    const reference = exercise(t, lines, { width: 9, control: true });
    assert.equal(direct.calls === 1, prefix.length === 2);
    assert.deepEqual(direct.events, reference.events);
  }
});

test("the syntax batch threshold counts the splices delivered to the parser", (t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const buffer = new TextBuffer(Array(65).fill("a").join("\n"));
  const editor = new TextEditor({ buffer, autoIndent: false, softWrapped: false });
  t.after(() => editor.destroy());
  const mode = buffer.getLanguageMode();
  const checks = [];
  mode.canBatchTextChanges = (count) => {
    checks.push(count);
    return count >= 128;
  };
  mode.bufferDidChange = () => assert.fail("Unexpected per-splice syntax update");
  let published;
  mode.bufferDidChangeBatch = (_change, count, splices) => {
    assert.equal(count, splices.length);
    published = splices.map(({ oldText, newText }) => [oldText, newText]);
  };
  editor.selectAll();
  editor.joinLines();
  assert.deepEqual(checks, [128]);
  assert.deepEqual(
    published,
    Array.from({ length: 64 }, () => [
      ["", " "],
      ["\n", ""],
    ]).flat(),
  );
  assert.equal(buffer.getText(), Array(65).fill("a").join(" "));
});
