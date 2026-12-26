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

for (const command of ["moveSelectionLeft", "moveSelectionRight"]) {
  test(command + " keeps graphemes intact at distant cursors without reading the full row", (t) => {
    const left = command === "moveSelectionLeft";
    const clusters = ["x", " ", "👋🏽", "🇵🇱", "👨‍👩‍👧‍👦", "a\u0328\u0301", "🏳️‍🌈", "क्‍ष", "가", "1️⃣"];
    const gap = "x".repeat(4096);
    let original = "",
      expected = "";
    const ranges = [];
    for (const [i, symbol] of clusters.entries()) {
      const col = original.length + gap.length + (left ? symbol.length : 0);
      ranges.push([
        [0, col],
        [0, col + 1],
      ]);
      original += gap + (left ? symbol + i : i + symbol);
      expected += gap + (left ? i + symbol : symbol + i);
    }
    const editor = fixture(t, original, ranges.reverse());
    const before = selected(editor);
    const buffer = editor.getBuffer();
    let maxRead = 0;
    const read = buffer.getTextInRange.bind(buffer);
    const spy = t.mock.method(buffer, "getTextInRange", (range) => {
      const text = read(range);
      maxRead = Math.max(maxRead, text.length);
      return text;
    });
    editor[command]();
    spy.mock.restore();
    assert.ok(maxRead < gap.length);
    assert.ok(editor.getText() === expected);
    assert.deepEqual(selected(editor), before);
    editor.undo();
    assert.ok(editor.getText() === original);
    editor.redo();
    assert.ok(editor.getText() === expected);
  });

  for (const [name, symbol] of [
    ["combining marks", "a" + "\u0304".repeat(90)],
    ["emoji joiners", "👩‍".repeat(37) + "🔬"],
  ]) {
    test(command + " extends the sample through " + name, (t) => {
      const left = command === "moveSelectionLeft";
      const col = 1 + (left ? symbol.length : 0);
      const side = (before) => (before ? "p" + symbol + "Xq" : "pX" + symbol + "q");
      const editor = fixture(t, side(left), [
        [
          [0, col],
          [0, col + 1],
        ],
      ]);
      editor[command]();
      assert.equal(editor.getText(), side(!left));
      assert.equal(editor.getSelectedText(), "X");
    });
  }
}

for (const [parity, last] of [
  ["odd", "🇵"],
  ["even", "🇵🇱"],
]) {
  test("pairs flags from the beginning of a long " + parity + " regional indicator run", (t) => {
    const preceding = "p" + "🇩🇪".repeat(1100);
    const text = preceding + last;
    const col = text.length;
    const editor = fixture(t, text + "X", [
      [
        [0, col],
        [0, col + 1],
      ],
    ]);
    editor.moveSelectionLeft();
    assert.equal(editor.getText(), preceding + "X" + last);
    assert.equal(editor.getSelectedText(), "X");
  });
}
