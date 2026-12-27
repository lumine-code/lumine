const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function fixture(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const editor = new TextEditor({ buffer: new TextBuffer("abcde\nfghij\nklmno") });
  t.after(() => editor.destroy());
  return editor;
}

for (const coordinate of ["Buffer", "Screen"]) {
  test(`adding a duplicate ${coordinate} cursor returns and reveals its original owner`, (t) => {
    const editor = fixture(t);
    const first = editor.getLastCursor();
    const last = editor.addCursorAtBufferPosition([1, 1]);
    const requests = [];
    editor.onDidRequestAutoscroll((event) => requests.push(event));
    const duplicate = editor[`addCursorAt${coordinate}Position`]([0, 0], { mode: "center" });
    assert.ok(duplicate === first);
    assert.equal(editor.getLastCursor(), last);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].screenRange, first.getScreenRange());
    assert.deepEqual(requests[0].options.mode, [50, 50]);
  });

  test(`adding an overlapping ${coordinate} range returns and reveals the merged selection`, (t) => {
    const editor = fixture(t);
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 2],
      ],
      [
        [1, 0],
        [1, 1],
      ],
    ]);
    const [first, last] = editor.getSelections();
    const requests = [];
    editor.onDidRequestAutoscroll(({ screenRange }) => requests.push(screenRange));
    const added = editor[`addSelectionFor${coordinate}Range`]([
      [0, 1],
      [0, 3],
    ]);
    assert.ok(added === first);
    assert.equal(editor.getLastSelection(), last);
    assert.equal(added.getText(), "abc");
    assert.deepEqual(requests, [first.getScreenRange()]);
  });
}

test("the merge plan resolves ownership at a shared nonempty boundary", (t) => {
  const editor = fixture(t);
  editor.setSelectedBufferRanges([
    [
      [0, 0],
      [0, 2],
    ],
    [
      [0, 2],
      [0, 4],
    ],
    [
      [1, 0],
      [1, 1],
    ],
  ]);
  const [, right] = editor.getSelections();
  editor.onDidRequestAutoscroll(() => assert.fail("autoscroll disabled"));
  const cursor = editor.addCursorAtBufferPosition([0, 2], { autoscroll: false });
  assert.ok(cursor === right.cursor);
});

test("a nested cursor addition does not redirect the outer request", (t) => {
  const editor = fixture(t);
  let nested;
  const subscription = editor.onDidAddCursor(() => {
    subscription.dispose();
    nested = editor.addCursorAtBufferPosition([2, 1]);
  });
  const outer = editor.addCursorAtBufferPosition([1, 1]);
  assert.deepEqual(outer.getBufferPosition().serialize(), [1, 1]);
  assert.equal(editor.getLastCursor(), nested);
});

test("a nested merge can transfer the outer request to a new owner", (t) => {
  const editor = fixture(t);
  let merged;
  const subscription = editor.onDidAddCursor(() => {
    subscription.dispose();
    merged = editor.addSelectionForBufferRange(
      [
        [1, 0],
        [1, 3],
      ],
      { autoscroll: false },
    );
    editor.addCursorAtBufferPosition([2, 1], { autoscroll: false });
  });
  const outer = editor.addCursorAtBufferPosition([1, 1]);
  assert.ok(outer === merged.cursor);
  assert.deepEqual(editor.getLastCursor().getBufferPosition().serialize(), [2, 1]);
});
