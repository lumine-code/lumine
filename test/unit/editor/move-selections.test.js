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

const selectionState = (editor) =>
  editor.getSelections().map((selection) => ({
    range: selection.getBufferRange().serialize(),
    reversed: selection.isReversed(),
    text: selection.getText(),
  }));

for (const command of ["moveLineUp", "moveLineDown"]) {
  test(command + " keeps each range when a block ends at a shared column-zero boundary", (t) => {
    const text = "zero\r\none\r\ntwo\r\nthree\r\nfour\r\nfive";
    const ranges = [
      [
        [1, 1],
        [2, 0],
      ],
      [
        [2, 1],
        [3, 2],
      ],
      [
        [3, 3],
        [3, 4],
      ],
    ];
    const editor = fixture(t, text, [ranges[2], ranges[0], ranges[1]]);
    const owners = editor.getSelections();
    const active = editor.getLastSelection();
    active.setBufferRange(ranges[1], { reversed: true });
    const scroll = t.mock.method(active, "autoscroll");
    const before = selectionState(editor);
    const up = command === "moveLineUp";
    const expected = up
      ? "one\r\ntwo\r\nthree\r\nzero\r\nfour\r\nfive"
      : "zero\r\nfour\r\none\r\ntwo\r\nthree\r\nfive";
    const after = before.map(({ range, ...state }) => ({
      ...state,
      range: range.map(([row, column]) => [row + (up ? -1 : 1), column]),
    }));
    editor[command]();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selectionState(editor), after);
    for (const [i, selection] of editor.getSelections().entries())
      assert.equal(selection, owners[i]);
    assert.equal(editor.getLastSelection(), active);
    assert.equal(scroll.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), text);
    assert.deepEqual(selectionState(editor), before);
    editor.redo();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selectionState(editor), after);
  });
}

for (const ending of ["", "\r\n"]) {
  test("moveLineDown leaves every cursor alone at EOF " + JSON.stringify(ending), (t) => {
    const text = "one\r\ntwo\r\nthree" + ending;
    const row = ending ? 3 : 2;
    const editor = fixture(t, text, [
      [
        [0, 1],
        [0, 2],
      ],
      [
        [row, 0],
        [row, 0],
      ],
    ]);
    const before = selectionState(editor);
    const revision = editor.getBuffer().getTextRevision();
    editor.moveLineDown();
    assert.equal(editor.getText(), text);
    assert.deepEqual(selectionState(editor), before);
    assert.equal(editor.getBuffer().getTextRevision(), revision);
  });
}

for (const command of ["moveSelectionLeft", "moveSelectionRight"]) {
  const left = command === "moveSelectionLeft";
  test(command + " shifts touching ranges together across one grapheme in arbitrary order", (t) => {
    const glyph = "👩🏽‍💻";
    const col = left ? glyph.length : 0;
    const original = left ? glyph + "abcdefgh" : "abcdefgh" + glyph;
    const expected = left ? "abcdefgh" + glyph : glyph + "abcdefgh";
    const ranges = [4, 2, 7, 0, 5, 1, 6, 3].map((i) => [
      [0, i + col],
      [0, i + col + 1],
    ]);
    const editor = fixture(t, original, ranges);
    editor.getSelections()[1].setBufferRange(ranges[1], { reversed: true });
    const before = selectionState(editor);
    const after = before.map(({ range, ...state }) => ({
      ...state,
      range: range.map(([row, column]) => [row, column + (left ? -1 : 1) * glyph.length]),
    }));
    editor[command]();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selectionState(editor), after);
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(selectionState(editor), before);
    editor.redo();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(selectionState(editor), after);
  });

  test(
    command + " keeps touching multiline selections and a later range on their final row",
    (t) => {
      const text = left ? "👋ab\r\ncd\r\nefgh" : "ab\r\ncd\r\ne👋fgh";
      const col = left ? 2 : 4;
      const editor = fixture(t, text, [
        [
          [2, col],
          [2, col + 1],
        ],
        [
          [0, left ? 2 : 0],
          [1, 1],
        ],
        [
          [1, 1],
          [2, 1],
        ],
      ]);
      const before = selected(editor);
      const expected = left ? "ab\r\ncd\r\ne👋gfh" : "👋ab\r\ncd\r\nefhg";
      editor[command]();
      assert.equal(editor.getText(), expected);
      assert.deepEqual(selected(editor), before);
      editor.undo();
      assert.equal(editor.getText(), text);
      editor.redo();
      assert.equal(editor.getText(), expected);
      assert.deepEqual(selected(editor), before);
    },
  );
}

for (const [command, line, range] of [
  [
    "moveSelectionLeft",
    "a\rb\ncd",
    [
      [1, 2],
      [1, 3],
    ],
  ],
  [
    "moveSelectionRight",
    "a\rb\ncd",
    [
      [1, 1],
      [1, 2],
    ],
  ],
  [
    "moveSelectionLeft",
    "a\rb\ncd",
    [
      [1, 3],
      [2, 1],
    ],
  ],
  [
    "moveSelectionRight",
    "ab\nc\rd",
    [
      [1, 2],
      [2, 1],
    ],
  ],
]) {
  test(command + " rejects a move that would absorb a CR at " + JSON.stringify(range), (t) => {
    const text = "other\n" + line;
    const editor = fixture(t, text, [
      [
        [0, 1],
        [0, 3],
      ],
      range,
    ]);
    const before = selectionState(editor);
    const revision = editor.getBuffer().getTextRevision();
    editor[command]();
    assert.equal(editor.getText(), text);
    assert.deepEqual(selectionState(editor), before);
    assert.equal(editor.getBuffer().getTextRevision(), revision);
  });
}

for (const [command, text, range, expected] of [
  [
    "moveLineUp",
    "a\nb\r",
    [
      [1, 0],
      [1, 2],
    ],
    "b\r\r\na\n",
  ],
  [
    "moveLineDown",
    "a\nb\r",
    [
      [0, 0],
      [0, 1],
    ],
    "b\r\r\na\n",
  ],
  [
    "moveLineUp",
    "a\nb\rc\r\nd\ne",
    [
      [1, 0],
      [2, 0],
    ],
    "b\rc\r\na\nd\ne",
  ],
  [
    "moveLineDown",
    "a\nb\rc\r\nd\ne",
    [
      [1, 0],
      [2, 0],
    ],
    "a\nd\nb\rc\r\ne",
  ],
  [
    "moveLineDown",
    "a\r\nb\rc\r\nd",
    [
      [1, 0],
      [2, 0],
    ],
    "a\r\nd\r\nb\rc\r\n",
  ],
  [
    "moveSelectionLeft",
    "a\rbcd\nother",
    [
      [0, 2],
      [0, 3],
    ],
    "ab\rcd\nother",
  ],
  [
    "moveSelectionRight",
    "ab\rcd\nother",
    [
      [0, 1],
      [0, 2],
    ],
    "a\rbcd\nother",
  ],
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

for (const command of ["moveSelectionLeft", "moveSelectionRight"]) {
  test(
    command + " lays out disjoint moves once and preserves every splice through undo and redo",
    (t) => {
      const left = command === "moveSelectionLeft";
      const glyphs = ["x", "👩🏽‍💻", "🇵🇱", "a\u0301", "한", "\t"];
      const ranges = [];
      let before = "",
        after = "";
      for (let i = 0; i < 96; i++) {
        const label = "word" + i,
          glyph = glyphs[i % glyphs.length];
        const start = before.length + (left ? glyph.length : 0);
        ranges.push([
          [0, start],
          [0, start + label.length],
        ]);
        before += (left ? glyph + label : label + glyph) + " | ";
        after += (left ? label + glyph : glyph + label) + " | ";
      }
      const editor = fixture(t, before, ranges.reverse());
      const buffer = editor.getBuffer();
      const labels = selected(editor);
      const gap = buffer.markPosition([0, before.indexOf("|")]);
      const peer = new TextEditor({ buffer, unwrappedLineLengthLimit: 65 });
      t.after(() => peer.destroy());
      const events = [];
      buffer.onDidApplyChanges((event) => events.push(event));
      const layout = t.mock.method(editor.displayLayer, "bufferDidChange");
      let replica = before;
      for (const action of [command, "undo", "redo"]) {
        editor[action]();
        const expected = action === "undo" ? before : after;
        assert.equal(editor.getText(), expected);
        assert.deepEqual(selected(editor), labels);
        assert.equal(gap.getStartPosition().column, before.indexOf("|"));
        assert.equal(layout.mock.callCount(), 1);
        layout.mock.resetCalls();
        // The public edit stream must still address the intermediate text
        // produced by the previous splice, including reversed cursor order.
        assert.equal(events.length, 1);
        const batch = events.shift();
        assert.equal(batch.changes.length, 2 * ranges.length);
        for (const change of batch.changes) {
          const { startIndex, oldEndIndex, newEndIndex, oldText, newText } = change;
          assert.equal(replica.slice(startIndex, oldEndIndex), oldText);
          assert.equal(newEndIndex - startIndex, newText.length);
          replica = replica.slice(0, startIndex) + newText + replica.slice(oldEndIndex);
        }
        assert.equal(replica, expected);
        const end = buffer.getEndPosition();
        assert.deepEqual(
          peer.bufferPositionForScreenPosition(peer.screenPositionForBufferPosition(end)),
          end,
        );
      }
    },
  );
}

test("a range tracker can still read intermediate text during a move", (t) => {
  const line = " v=xy; ";
  const text = (line + "\r\n").repeat(40);
  const ranges = Array.from({ length: 40 }, (_, row) => [
    [row, 4],
    [row, 5],
  ]);
  const editor = fixture(t, text, ranges);
  const buffer = editor.getBuffer();
  const seen = [];
  const layer = buffer.addMarkerLayer({
    trackRanges(entries) {
      seen.push(buffer.lineForRow(0));
      return entries.map(({ id }) => ({ id, range: buffer.getRange() }));
    },
  });
  layer.markRange(buffer.getRange(), { invalidate: "never" });
  editor.moveSelectionLeft();
  assert.equal(seen[0], " v=xyx; ");
  assert.equal(buffer.getText(), " v=yx; \r\n".repeat(40));
  editor.undo();
  assert.equal(buffer.getText(), text);
});
