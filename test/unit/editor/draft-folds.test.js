const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function fixture(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const buffer = new TextBuffer("abcdef\n".repeat(310));
  const editor = new TextEditor({ buffer, autoIndent: true, softTabs: true, tabLength: 2 });
  t.after(() => editor.destroy());
  const mode = buffer.getLanguageMode();
  mode.scanPreparedIndentation = () => assert.fail("expected bounded input");
  mode.prepareInputIndentation = async ({ ranges }) => ({
    kind: "ready",
    levels: ranges.map(([row]) => [row, 1]),
  });
  editor.setCursorBufferPosition([305, 6], { autoscroll: false });
  buffer.clearUndoStack();
  return { editor, buffer, layer: editor.displayLayer.foldsMarkerLayer, mode };
}

test("an unrelated prepared edit preserves nested and duplicate folds through undo and redo", async (t) => {
  const { editor, layer, buffer } = fixture(t);
  const ranges = [
    [
      [1, 0],
      [10, 4],
    ],
    [
      [2, 1],
      [4, 2],
    ],
    [
      [2, 1],
      [4, 2],
    ],
  ];
  for (const range of ranges) editor.foldBufferRange(range);
  const markers = layer.getMarkers();
  const verify = () => {
    assert.equal(layer.getMarkerCount(), ranges.length);
    for (const [index, marker] of markers.entries()) {
      assert.ok(layer.getMarker(marker.id) === marker, `Fold ${marker.id} was replaced`);
      assert.deepEqual(marker.getRange().serialize(), ranges[index]);
    }
  };
  verify();
  await editor.insertNewline();
  verify();
  assert.ok(buffer.undo());
  verify();
  assert.ok(buffer.redo());
  verify();
});

test("a private draft imports many folds without rebuilding layout for each marker", async (t) => {
  const { editor, layer } = fixture(t);
  const ranges = Array.from({ length: 100 }, (_, i) => [
    [i * 3, 5],
    [i * 3 + 1, 4],
  ]);
  editor.displayLayer.replaceFoldRanges(ranges, () => true);
  const create = editor.createIndentationDraft;
  let additions;
  let observed = 0;
  t.mock.method(editor, "createIndentationDraft", function (...args) {
    const staged = create.apply(this, args);
    additions = t.mock.method(staged.displayLayer, "foldBufferRange");
    return staged;
  });
  const listener = editor.onWillPublishTextInsertion(({ editor: draft }) => {
    observed++;
    assert.ok(draft !== editor, "The mutation reached the live editor before publication");
    assert.deepEqual(
      draft.displayLayer.foldsMarkerLayer.getMarkers().map((m) => m.getRange().serialize()),
      ranges,
    );
  });
  t.after(() => listener.dispose());
  await editor.insertNewline();
  assert.equal(observed, 1);
  assert.equal(additions.mock.callCount(), 0);
  assert.equal(layer.getMarkerCount(), 100);
});

test("fold changes requested by insertion advice are published with the text and history", async (t) => {
  const { editor, layer, buffer } = fixture(t);
  const before = [
    [1, 0],
    [3, 5],
  ];
  const after = [
    [10, 0],
    [12, 4],
  ];
  editor.foldBufferRange(before);
  const current = () => layer.getMarkers().map((marker) => marker.getRange().serialize());
  const listener = editor.onWillPublishTextInsertion(({ editor: draft }) => {
    draft.unfoldAll();
    draft.foldBufferRange(after);
    draft.foldBufferRange(after);
    assert.deepEqual(current(), [before]);
  });
  t.after(() => listener.dispose());
  await editor.insertNewline();
  assert.deepEqual(current(), [after, after]);
  assert.ok(buffer.undo());
  assert.deepEqual(current(), [before]);
  assert.ok(buffer.redo());
  assert.deepEqual(current(), [after, after]);
});

test("changing folds while awaiting indentation cancels the draft without overwriting the new fold", async (t) => {
  const { editor, layer, buffer, mode } = fixture(t);
  const text = buffer.getText();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const prepare = mode.prepareInputIndentation;
  mode.prepareInputIndentation = async (input) => {
    started.resolve(input.signal);
    await release.promise;
    return prepare(input);
  };
  const pending = editor.insertNewline();
  const signal = await started.promise;
  const fold = editor.foldBufferRange([
    [1, 0],
    [3, 4],
  ]);
  release.resolve();
  assert.equal(await pending, false);
  assert.ok(signal.aborted);
  assert.equal(buffer.getText(), text);
  assert.ok(layer.getMarker(fold));
  assert.equal(buffer.undo(), false);
});
