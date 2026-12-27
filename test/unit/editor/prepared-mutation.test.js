const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const stageMutation = require("../../../src/editor/operations/prepared-mutation");

function fixture(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const editor = new TextEditor({
    buffer: new TextBuffer("a\nb\nc\nd\ne\nf"),
    tabLength: 2,
    softTabs: true,
  });
  const draft = editor.createIndentationDraft(new TextBuffer(editor.getText()), 2, true);
  t.after(() => draft.destroy());
  t.after(() => editor.destroy());
  return { editor, draft };
}

test("draft requests move with edits, keep ordinary row priority and leave live indentation active", (t) => {
  const { editor, draft } = fixture(t);
  t.mock.method(editor, "suggestedIndentForBufferRow", () => 1);
  const mutation = stageMutation(
    draft,
    (target) => {
      assert.equal(target, draft);
      for (const method of [
        "autoIndentBufferRow",
        "autoDecreaseIndentForBufferRow",
        "autoIndentBufferRows",
        "autoIndentBufferRowsAtRows",
        "scheduleIndentAdjustment",
      ])
        assert.equal(target[method], TextEditor.prototype[method]);
      target.autoIndentBufferRow(0, { preserveLeadingWhitespace: true });
      target.autoIndentBufferRows(1, 2, { isReindenting: true });
      target.autoIndentBufferRowsAtRows([5, 4], { skipBlankLines: true });
      target.autoDecreaseIndentForBufferRow(1);
      target.autoDecreaseIndentForBufferRow(3);
      target.scheduleIndentAdjustment(true);
      editor.autoIndentBufferRow(1);
      target.getBuffer().insert([0, 0], "prefix\n");
      return 42;
    },
    [],
    {},
  );
  assert.equal(editor.lineTextForBufferRow(1), "  b");
  assert.equal(draft.getText(), "prefix\na\nb\nc\nd\ne\nf");
  assert.equal(mutation.result, 42);
  assert.deepEqual(mutation.ranges, [[1, 6]]);
  assert.equal(mutation.rowOptions.get(1).preserveLeadingWhitespace, true);
  assert.equal(mutation.rowOptions.get(2).isReindenting, true);
  assert.equal(mutation.rowOptions.get(2).edited, false);
  assert.equal(mutation.rowOptions.get(4).edited, true);
  assert.equal(mutation.rowOptions.get(6).skipBlankLines, true);
});

test("the draft records synchronous insertion advice only during its mutation", (t) => {
  const { draft } = fixture(t);
  const records = [];
  const advice = draft.onWillPublishTextInsertion(({ editor }) => editor.autoIndentBufferRow(2));
  const mutation = stageMutation(draft, (target) => target.insertText("x"), records, {});
  advice.dispose();
  assert.deepEqual(mutation.ranges, [[2, 2]]);
  assert.deepEqual(
    records.map(({ text }) => text),
    ["x"],
  );
  draft.insertText("y");
  assert.deepEqual(
    records.map(({ text }) => text),
    ["x"],
  );
  t.mock.method(draft, "suggestedIndentForBufferRow", () => 1);
  draft.autoIndentBufferRow(1);
  assert.equal(draft.lineTextForBufferRow(1), "  b");
});

for (const [label, callback, failure] of [
  [
    "throws",
    () => {
      throw new Error("failed mutation");
    },
    /failed mutation/,
  ],
  ["returns a promise", () => Promise.resolve(), /must be synchronous/],
  ["returns a rejected promise", () => Promise.reject(new Error("late")), /must be synchronous/],
]) {
  test(`draft releases its collector and insertion listener when a mutation ${label}`, (t) => {
    const { draft } = fixture(t);
    const records = [];
    assert.throws(() => stageMutation(draft, callback, records, {}), failure);
    draft.insertText("x");
    assert.equal(records.length, 0);
    t.mock.method(draft, "suggestedIndentForBufferRow", () => 1);
    draft.autoIndentBufferRow(1);
    assert.equal(draft.lineTextForBufferRow(1), "  b");
  });
}
