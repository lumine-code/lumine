const TextBuffer = require("../src/text-buffer");

describe("Bulk change event text", () => {
  it("derives inverse edits only when the old span is read, even after later edits", () => {
    const source = "head\n" + "abc😃def\r\n".repeat(90) + "tail";
    const buffer = new TextBuffer({ text: source });
    const snapshot = buffer.getTextSnapshot();
    let retained;
    const subscription = buffer.onDidChangeText((event) => {
      retained = event;
    });
    try {
      const edits = Array.from({ length: 80 }, (_, i) => ({
        range: [
          [i + 1, 2],
          [i + 1, 5],
        ],
        text: i % 2 ? "yx" : "α\r\nz",
      }));
      buffer.setTextInIndependentRanges(edits);
      subscription.dispose();
      const expected = buffer.getTextInRange(retained.newRange);
      buffer.setText("unrelated");
      const offsets = spyOn(Object.getPrototypeOf(snapshot), "offsetAt").and.callThrough();
      expect(retained.newText).toBe(expected);
      expect(retained.changes.length).toBe(80);
      expect(offsets).not.toHaveBeenCalled();
      expect(retained.oldText).toBe("c😃" + "def\r\nabc😃".repeat(79));
      expect(offsets.calls.count()).toBe(80);
      expect(retained.oldTextSource.toString()).toBe(retained.oldText);
      expect(offsets.calls.count()).toBe(80);
    } finally {
      subscription.dispose();
      buffer.destroy();
    }
  });

  it("shares the initial column patch while keeping saved-state and undo history independent", () => {
    const { TextPatch } = require("../src/text-model");
    const buffer = new TextBuffer({ text: "abc\n".repeat(80) });
    const insertions = spyOn(TextPatch, "fromColumnInsertions").and.callThrough();
    const general = spyOn(TextPatch, "fromIndependentChanges").and.callThrough();
    const edits = Array.from({ length: 80 }, (_, row) => ({
      range: [
        [row, 1],
        [row, 1],
      ],
      text: "x",
    }));
    try {
      buffer.setTextInIndependentRanges(edits);
      expect(insertions).toHaveBeenCalledTimes(1);
      expect(general).not.toHaveBeenCalled();
      const first = insertions.calls.first().returnValue;
      const snapshot = first.serialize();
      buffer.setTextInIndependentRanges(
        edits.map(({ range }) => ({ range: [range[0], [range[0][0], 2]], text: "" })),
      );
      expect(buffer.getText()).toBe("abc\n".repeat(80));
      expect(buffer.buffer.isModified()).toBeFalse();
      expect(first.serialize()).toEqual(snapshot);
      buffer.undo();
      expect(buffer.getText()).toBe("axbc\n".repeat(80));
      buffer.undo();
      expect(buffer.getText()).toBe("abc\n".repeat(80));
      buffer.redo();
      expect(buffer.getText()).toBe("axbc\n".repeat(80));
    } finally {
      buffer.destroy();
    }
  });

  it("reconstructs old text without copying the complete span for every edit", () => {
    const source = Array.from({ length: 1000 }, (_, row) => `value_${row} = "λ🦉"\r\n`).join("");
    const buffer = new TextBuffer({ text: source });
    const original = new TextBuffer({ text: source });
    let producedCharacters = 0;
    const slice = String.prototype.slice;
    spyOn(String.prototype, "slice").and.callFake(function (...args) {
      const result = slice.apply(this, args);
      producedCharacters += result.length;
      return result;
    });
    const events = [];
    buffer.onDidChangeText((event) => {
      const before = producedCharacters;
      const oldText = event.oldText;
      expect(producedCharacters - before).toBeLessThan(source.length * 4);
      expect(oldText).toBe(original.getTextInRange(event.oldRange));
      expect(event.newText).toBe(buffer.getTextInRange(event.newRange));
      expect(event.oldText).toBe(oldText);
      events.push(event);
      original.setText(buffer.getText());
    });
    try {
      buffer.setTextInIndependentRanges(
        Array.from({ length: 1000 }, (_, row) => ({
          range: [
            [row, 0],
            [row, row % 3 === 0 ? 5 : 0],
          ],
          text: row % 3 === 0 ? "" : "# ",
        })),
      );
      buffer.undo();
      expect(buffer.getText()).toBe(source);
      buffer.redo();
      expect(events.length).toBe(3);
    } finally {
      buffer.destroy();
      original.destroy();
    }
  });
});
