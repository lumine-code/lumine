const { TextBuffer, TextEditor } = require("lumine");

describe("Measuring selected text", () => {
  let editor, buffer;

  beforeEach(() => {
    editor = new TextEditor();
    buffer = editor.getBuffer();
    editor.setText("ab😀\r\ncd\nef");
  });

  afterEach(() => editor.destroy());

  it("counts clipped UTF-16 ranges including mixed line endings", () => {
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
    spyOn(buffer, "getTextInRange").and.throwError("Unexpected text read");
    expect(ranges.map((range) => buffer.getTextLengthInRange(range))).toEqual(expected);
    expect(expected[0]).toBe(4);
  });

  it("returns whole selections at the limit and rejects longer ones before reading", () => {
    editor.setSelectedBufferRange(
      [
        [0, 2],
        [1, 0],
      ],
      { reversed: true },
    );
    expect(editor.getSelectedText({ maxLength: 4 })).toBe("😀\r\n");
    spyOn(buffer, "getTextInRange").and.throwError("Unexpected text read");
    expect(editor.getSelectedText({ maxLength: 3 })).toBeNull();
    expect(editor.getSelectedText({ maxLength: 0, singleLine: true })).toBe("");
  });

  it("uses only the most recent selection without copying the cursor array", () => {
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
    spyOn(editor, "getCursors").and.throwError("Unexpected cursor copy");
    spyOn(buffer, "characterIndexForPosition").and.throwError("Unexpected offset lookup");
    expect(editor.getCursorCount()).toBe(2);
    expect(editor.hasMultipleCursors()).toBeTrue();
    expect(editor.getSelectedText({ singleLine: true, maxLength: 2 })).toBe("ef");
    expect(editor.getSelectedText({ maxLength: 1 })).toBeNull();
    expect(editor.getSelectedText()).toBe("ef");
  });

  it("distinguishes an empty selection from an invalid or exceeded limit", () => {
    editor.setCursorBufferPosition([0, 0]);
    expect(editor.getSelectedText({ maxLength: 0 })).toBe("");
    for (const maxLength of [-1, 1.5, NaN, "10"])
      expect(() => editor.getSelectedText({ maxLength })).toThrowError(RangeError);
  });

  it("rejects a selected row larger than a JavaScript string without materializing it", () => {
    let source = TextBuffer.createTextSnapshot("ab".repeat(8192));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    editor.setText(source);
    editor.selectAll();
    expect(buffer.getTextLengthInRange(editor.getSelectedBufferRange())).toBe(source.length);
    expect(editor.getSelectedText({ maxLength: 4096 })).toBeNull();
  });
});
