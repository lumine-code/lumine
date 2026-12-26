"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function fixture(t, text, ranges) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const editor = new TextEditor({ buffer: new TextBuffer(text), autoIndent: false });
  t.after(() => editor.destroy());
  editor.setSelectedBufferRanges(ranges, { autoscroll: false });
  return editor;
}

const selected = (editor) => editor.getSelections().map((selection) => selection.getText());

for (const [command, text, range, expected] of [
  [
    "moveSelectionLeft",
    "ab\r\ncd",
    [
      [0, 1],
      [1, 0],
    ],
    "b\r\nacd",
  ],
  [
    "moveSelectionRight",
    "ab\r\ncd",
    [
      [0, 1],
      [1, 0],
    ],
    "acb\r\nd",
  ],
  [
    "moveSelectionLeft",
    "ab\ncd",
    [
      [0, 1],
      [1, 1],
    ],
    "b\ncad",
  ],
  [
    "moveSelectionRight",
    "ab\ncde",
    [
      [0, 1],
      [1, 1],
    ],
    "adb\nce",
  ],
  [
    "moveSelectionLeft",
    "a👋bc",
    [
      [0, 3],
      [0, 4],
    ],
    "ab👋c",
  ],
  [
    "moveSelectionRight",
    "ab👋c",
    [
      [0, 1],
      [0, 2],
    ],
    "a👋bc",
  ],
  [
    "moveSelectionLeft",
    "ae\u0301bc",
    [
      [0, 3],
      [0, 4],
    ],
    "abe\u0301c",
  ],
  [
    "moveSelectionRight",
    "ab✌\uFE0Fc",
    [
      [0, 1],
      [0, 2],
    ],
    "a✌\uFE0Fbc",
  ],
]) {
  test(command + " preserves selected text in " + JSON.stringify(text), (t) => {
    const editor = fixture(t, text, [range]);
    const before = selected(editor);
    editor[command]();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selected(editor), before);
    editor.undo();
    assert.equal(editor.getText(), text);
    editor.redo();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selected(editor), before);
  });
}

for (const command of ["moveSelectionLeft", "moveSelectionRight"]) {
  test(command + " follows a shifted shared row and retains the original selection order", (t) => {
    const text = "a👋b\ncd👋ef\ngh";
    const editor = fixture(t, text, [
      [
        [1, 4],
        [2, 1],
      ],
      [
        [0, 3],
        [1, 1],
      ],
    ]);
    const before = selected(editor);
    assert.deepEqual(before, ["ef\ng", "b\nc"]);
    editor[command]();
    assert.deepEqual(selected(editor), before);
    const expected = command === "moveSelectionLeft" ? "ab\nc👋def\ng👋h" : "a👋db\nc👋hef\ng";
    assert.equal(editor.getText(), expected);
    editor.undo();
    assert.equal(editor.getText(), text);
    editor.redo();
    assert.equal(editor.getText(), expected);
  });
}
