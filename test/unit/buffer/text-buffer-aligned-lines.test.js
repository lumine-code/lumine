const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { TextPatch } = require("../../../src/text/model/text-model");

// Beyond the character-diff budget, unchanged rows include duplicate
// anchors. Replacements alternate between single rows and adjacent runs.
function document(label, { eol = "\n", last = "", head = label, tail = label } = {}) {
  const rows = [head];
  for (let i = 0; i < 160; i++) {
    rows.push("context".repeat(140), label + i, label + i + "!", "duplicate");
  }
  rows.push(tail);
  return rows.join(eol) + last;
}

function create(t, text) {
  const buffer = new TextBuffer({ text });
  t.after(() => buffer.destroy());
  return buffer;
}

describe("aligned text store line edits", () => {
  for (const [name, before, after] of [
    [
      "LF with a final empty row",
      document("old", { last: "\n" }),
      document("next", { last: "\n" }),
    ],
    ["CRLF", document("old", { eol: "\r\n" }), document("next", { eol: "\r\n" })],
    [
      "split CRLF boundaries",
      document("old", { head: "first\r", tail: "last\r", last: "\n" }),
      document("next", { head: "first\r!", tail: "last!", last: "\n" }),
    ],
    [
      "split surrogate boundaries",
      document("old", { head: "😀", tail: "😀" }),
      document("next", { head: "🚀", tail: "🨀" }),
    ],
  ]) {
    it("preserves text, anchors and undo across " + name, (t) => {
      const buffer = create(t, before);
      const plan = t.mock.method(TextPatch, "fromIndependentChanges");
      const target = TextBuffer.createTextSnapshot(after);
      const edits = buffer.getChangesToText(target);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(edits.length, 162);
      const marker = buffer.markRange([
        [1, 2],
        [1, 10],
      ]);
      const events = [];
      buffer.onDidApplyChanges((event) => events.push(event));
      const published = [];
      buffer.onDidChange((event) => published.push(event));
      buffer.setTextViaDiff(target);
      assert.equal(buffer.getText(), after);
      assert.equal(events.length, 1);
      assert.equal(published.length, 1);
      assert.equal(events[0].changes.length, edits.length);
      const applied = events[0].changes;
      for (let i = 1; i < applied.length; i++)
        assert.ok(applied[i - 1].startIndex > applied[i].startIndex);
      assert.deepEqual(
        published[0].changes.map((c) => c.oldRange.start.row),
        edits.map((c) => c.oldRange.start.row),
      );
      const revision = buffer.getTextRevision();
      buffer.setTextViaDiff(after);
      assert.equal(buffer.getTextRevision(), revision);
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), before);
      assert.equal(buffer.redo(), true);
      assert.equal(buffer.getText(), after);
      assert.ok(marker.isValid());
      assert.deepEqual(marker.getRange().serialize(), [
        [1, 2],
        [1, 10],
      ]);
    });
  }

  it("falls back when a changed line can match a different row", (t) => {
    const before = document("old");
    const after = document("next").replace("next0\n", "old1\n");
    const buffer = create(t, before);
    const plan = t.mock.method(TextPatch, "fromIndependentChanges");
    buffer.getChangesToText(after);
    assert.equal(plan.mock.callCount(), 0);
    buffer.setTextViaDiff(after);
    assert.equal(buffer.getText(), after);
    buffer.undo();
    assert.equal(buffer.getText(), before);
  });
});
