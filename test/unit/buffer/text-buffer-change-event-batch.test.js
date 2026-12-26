const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("Bulk change event text", () => {
  it("derives inverse edits only when the old span is read, even after later edits", (t) => {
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
      const offsets = t.mock.method(Object.getPrototypeOf(snapshot), "offsetAt");
      assert.equal(retained.newText, expected);
      assert.equal(retained.changes.length, 80);
      assert.equal(offsets.mock.callCount(), 0);
      assert.equal(retained.oldText, "c😃" + "def\r\nabc😃".repeat(79));
      assert.equal(offsets.mock.callCount(), 80);
      assert.equal(retained.oldTextSource.toString(), retained.oldText);
      assert.equal(offsets.mock.callCount(), 80);
    } finally {
      subscription.dispose();
      buffer.destroy();
    }
  });

  it("shares the initial column patch while keeping saved-state and undo history independent", (t) => {
    const { TextPatch } = require("../../../src/text/model/text-model");
    const buffer = new TextBuffer({ text: "abc\n".repeat(80) });
    const insertions = t.mock.method(TextPatch, "fromColumnInsertions");
    const general = t.mock.method(TextPatch, "fromIndependentChanges");
    const edits = Array.from({ length: 80 }, (_, row) => ({
      range: [
        [row, 1],
        [row, 1],
      ],
      text: "x",
    }));
    try {
      buffer.setTextInIndependentRanges(edits);
      assert.equal(insertions.mock.callCount(), 1);
      assert.equal(general.mock.callCount(), 0);
      const first = insertions.mock.calls[0].result;
      const snapshot = first.serialize();
      buffer.setTextInIndependentRanges(
        edits.map(({ range }) => ({ range: [range[0], [range[0][0], 2]], text: "" })),
      );
      assert.equal(buffer.getText(), "abc\n".repeat(80));
      assert.equal(buffer.buffer.isModified(), false);
      assert.deepEqual(first.serialize(), snapshot);
      buffer.undo();
      assert.equal(buffer.getText(), "axbc\n".repeat(80));
      buffer.undo();
      assert.equal(buffer.getText(), "abc\n".repeat(80));
      buffer.redo();
      assert.equal(buffer.getText(), "axbc\n".repeat(80));
    } finally {
      buffer.destroy();
    }
  });

  it("reconstructs old text without copying the complete span for every edit", (t) => {
    const source = Array.from({ length: 1000 }, (_, row) => `value_${row} = "λ🦉"\r\n`).join("");
    const buffer = new TextBuffer({ text: source });
    const original = new TextBuffer({ text: source });
    let producedCharacters = 0;
    const slice = String.prototype.slice;
    t.mock.method(String.prototype, "slice", function (...args) {
      const result = slice.apply(this, args);
      producedCharacters += result.length;
      return result;
    });
    const events = [];
    buffer.onDidChangeText((event) => {
      const before = producedCharacters;
      const oldText = event.oldText;
      assert.ok(producedCharacters - before < source.length * 4);
      assert.equal(oldText, original.getTextInRange(event.oldRange));
      assert.equal(event.newText, buffer.getTextInRange(event.newRange));
      assert.equal(event.oldText, oldText);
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
      assert.equal(buffer.getText(), source);
      buffer.redo();
      assert.equal(events.length, 3);
    } finally {
      buffer.destroy();
      original.destroy();
    }
  });
});
