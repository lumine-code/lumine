const { test } = require("node:test");
const assert = require("node:assert/strict");
const { constants } = require("node:buffer");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const policy = require("../../../src/editor/document-cost-policy");

function splitEditors(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  const buffer = new TextBuffer("abcdef\nrow");
  const views = [
    { editorWidthInChars: 3 },
    { editorWidthInChars: 5, largeFileOptimizations: false },
    { editorWidthInChars: 4, autoHeight: true, largeFileOptimizations: false },
    { editorWidthInChars: 6, largeDocumentWrapEnabled: true },
  ].map((options) => new TextEditor({ buffer, softWrapped: true, autoHeight: false, ...options }));
  t.after(() => {
    for (const editor of views) editor.destroy();
    TextEditor.setClipboard(clipboard);
  });
  return { buffer, views };
}

test("ordinary edits evaluate the committed document size once per view", (t) => {
  const { buffer, views } = splitEditors(t);
  const check = t.mock.method(policy, "shouldUseLargeDocumentView");
  const notifications = [];
  for (const editor of views) {
    editor.onDidChangeSoftWrapped((wrapped) => notifications.push(wrapped));
    editor.onDidChangeSoftWrapColumn((column) => notifications.push(column));
  }
  buffer.insert([0, 0], "x");
  buffer.undo();
  const committed = check.mock.calls.filter((call) => call.arguments[0] === buffer);
  assert.equal(committed.length, 2 * views.length);
  assert.deepEqual(notifications, []);
  assert.deepEqual(
    views.map((view) => view.displayLayer.softWrapColumn),
    [3, 5, 4, 6],
  );
  const length = constants.MAX_STRING_LENGTH + 1;
  assert.equal(
    views[1].softWrapColumnForDocumentSize({ length, lineCount: 1, maxLineSpan: length }),
    Infinity,
  );
});

test("split views publish only committed wrap transitions across both size thresholds", (t) => {
  // Exercise entry and hysteresis on a small buffer with real display layers.
  t.mock.method(
    policy,
    "shouldUseLargeDocumentView",
    (size, active) => (size.getLineCount?.() ?? size.lineCount) >= (active ? 4 : 8),
  );
  const { buffer, views } = splitEditors(t);
  const states = views.map(() => []);
  const columns = views.map(() => []);
  for (const [index, editor] of views.entries()) {
    editor.onDidChangeSoftWrapped((value) => states[index].push(value));
    editor.onDidChangeSoftWrapColumn((column) => {
      assert.equal(editor.displayLayer.softWrapColumn, column);
      assert.equal(editor.getSoftWrapColumn(), column);
      columns[index].push(column);
    });
  }
  buffer.setText("abc\n".repeat(7));
  buffer.setText("abc\n".repeat(6));
  assert.deepEqual(
    views.map((view) => view.isSoftWrapped()),
    [false, true, false, true],
  );
  assert.deepEqual(
    views.map((view) => view.displayLayer.softWrapColumn),
    [Infinity, 5, Infinity, 6],
  );
  buffer.setText("abc\n".repeat(2));
  assert.deepEqual(states, [[false, true], [], [false, true], []]);
  assert.deepEqual(columns, [[Infinity, 3], [], [Infinity, 4], []]);
});
