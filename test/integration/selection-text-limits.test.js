const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer, TextEditor } = require("lumine");

describe("Measuring selected text", () => {
  let editor, buffer;

  beforeEach(() => {
    editor = new TextEditor();
    buffer = editor.getBuffer();
    editor.setText("ab😀\r\ncd\nef");
  });

  afterEach(() => {
    return editor.destroy();
  });

  it("counts clipped UTF-16 ranges including mixed line endings", (t) => {
    const ranges = [
      [
        [0, 2],
        [1, 0],
      ],
      [
        [1, 1],
        [0, 0],
      ],
      [
        [0, 2],
        [0, Infinity],
      ],
      [
        [2, 1],
        [2, 1],
      ],
      [
        [0, -30],
        [Infinity, Infinity],
      ],
      { start: { row: 1, column: 0 }, end: { row: 2, column: 2 } },
    ];
    const expected = ranges.map((range) => buffer.getTextInRange(range).length);
    t.mock.method(buffer, "getTextInRange", () => {
      throw new Error("Unexpected text read");
    });
    assert.deepEqual(
      ranges.map((range) => buffer.getTextLengthInRange(range)),
      expected,
    );
    assert.equal(expected[0], 4);
  });

  it("returns whole selections at the limit and rejects longer ones before reading", (t) => {
    editor.setSelectedBufferRange(
      [
        [0, 2],
        [1, 0],
      ],
      { reversed: true },
    );
    assert.equal(editor.getSelectedText({ maxLength: 4 }), "😀\r\n");
    t.mock.method(buffer, "getTextInRange", () => {
      throw new Error("Unexpected text read");
    });
    assert.equal(editor.getSelectedText({ maxLength: 3 }), null);
    assert.equal(editor.getSelectedText({ maxLength: 0, singleLine: true }), "");
  });

  it("uses only the most recent selection without copying the cursor array", (t) => {
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [1, 0],
      ],
      [
        [2, 0],
        [2, 2],
      ],
    ]);
    t.mock.method(editor, "getCursors", () => {
      throw new Error("Unexpected cursor copy");
    });
    t.mock.method(buffer, "characterIndexForPosition", () => {
      throw new Error("Unexpected offset lookup");
    });
    assert.equal(editor.getCursorCount(), 2);
    assert.equal(editor.hasMultipleCursors(), true);
    assert.equal(editor.getSelectedText({ singleLine: true, maxLength: 2 }), "ef");
    assert.equal(editor.getSelectedText({ maxLength: 1 }), null);
    assert.equal(editor.getSelectedText(), "ef");
  });

  it("distinguishes an empty selection from an invalid or exceeded limit", () => {
    editor.setCursorBufferPosition([0, 0]);
    assert.equal(editor.getSelectedText({ maxLength: 0 }), "");
    for (const maxLength of [-1, 1.5, NaN, "10"])
      assert.throws(() => editor.getSelectedText({ maxLength }), RangeError);
  });

  it("rejects a selected row larger than a JavaScript string without materializing it", () => {
    let source = TextBuffer.createTextSnapshot("ab".repeat(8192));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    editor.setText(source);
    editor.selectAll();
    assert.equal(buffer.getTextLengthInRange(editor.getSelectedBufferRange()), source.length);
    assert.equal(editor.getSelectedText({ maxLength: 4096 }), null);
  });
});
