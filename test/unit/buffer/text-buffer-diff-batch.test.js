const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

function document(count, value) {
  return Array.from(
    { length: count },
    (_, i) => `row-${i}=${value};${i % 2 ? "\r\n" : "\n"}context-${i}`,
  ).join("\n");
}

function createBuffer(t, text) {
  const buffer = new TextBuffer({ text });
  t.after(() => buffer.destroy());
  return buffer;
}

describe("TextBuffer.setTextViaDiff batches", () => {
  for (const count of [63, 64, 65]) {
    it(`preserves right-to-left offsets, markers and history across ${count} changed rows`, (t) => {
      const before = document(count, "x");
      const after = document(count, "YY");
      const buffer = createBuffer(t, before);
      const display = buffer.addDisplayLayer({ tabLength: 4 });
      display.getScreenLines();
      const marker = buffer.markRange(
        [
          [1, 1],
          [1, 4],
        ],
        { invalidate: "touch" },
      );
      const prepare = t.mock.method(buffer.buffer, "prepareEdits");
      const batches = [];
      buffer.onDidApplyChanges((batch) => batches.push(batch));

      buffer.setTextViaDiff(TextBuffer.createTextSnapshot(after));
      assert.equal(prepare.mock.callCount(), count >= 64 ? 1 : 0);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].changes.length, count);
      assert.equal(batches[0].afterRevision - batches[0].beforeRevision, count);
      let replay = before;
      let previousIndex = before.length;
      for (const change of batches[0].changes) {
        assert.ok(change.startIndex < previousIndex);
        previousIndex = change.startIndex;
        assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
        assert.equal(change.newEndIndex, change.startIndex + change.newText.length);
        assert.equal(change.oldTextSource.toString(), change.oldText);
        assert.equal(change.newTextSource.toString(), change.newText);
        replay =
          replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
      }
      assert.equal(replay, after);
      function check(text) {
        assert.equal(buffer.getText(), text);
        assert.equal(marker.isValid(), true);
        assert.deepEqual(marker.getRange().serialize(), [
          [1, 1],
          [1, 4],
        ]);
        assert.deepEqual(
          display.getScreenLines().map((line) => line.lineText),
          text.split(/\r?\n/),
        );
      }
      check(after);
      assert.equal(buffer.undo(), true);
      check(before);
      assert.equal(buffer.redo(), true);
      check(after);
    });
  }

  it("keeps physical edits that split CRLF on the scalar path", (t) => {
    const before = "item\r\n".repeat(65);
    const after = "item\n".repeat(65);
    const buffer = createBuffer(t, before);
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextViaDiff(after);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(buffer.getText(), after);
    buffer.undo();
    assert.equal(buffer.getText(), before);
  });

  it("keeps repeated edits on one oversized line in shared snapshots", (t) => {
    let prefix = TextBuffer.createTextSnapshot("p".repeat(4096));
    while (prefix.canMaterialize()) prefix = prefix.replace(prefix.length, prefix.length, prefix);
    const before = prefix.replace(prefix.length, prefix.length, "x;".repeat(65));
    const after = prefix.replace(prefix.length, prefix.length, "YY;".repeat(65));
    const buffer = createBuffer(t, before);
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");
    buffer.setTextViaDiff(after);
    assert.equal(prepare.mock.callCount(), 0);
    assert.ok(buffer.getTextSnapshot().equals(after));
    buffer.undo();
    assert.ok(buffer.getTextSnapshot().equals(before));
  });

  it("honors intermediate text observers installed during will-change", (t) => {
    const buffer = createBuffer(t, document(65, "x"));
    const seen = [];
    buffer.onWillChange(() => {
      const layer = buffer.addMarkerLayer({
        trackRanges(ranges) {
          seen.push([buffer.lineForRow(0), buffer.lineForRow(128)]);
          return ranges;
        },
      });
      layer.markRange(buffer.getRange());
    });
    buffer.setTextViaDiff(document(65, "YY"));
    assert.deepEqual(seen[0], ["row-0=x;", "row-64=YY;"]);
    assert.deepEqual(seen.at(-1), ["row-0=YY;", "row-64=YY;"]);
  });

  it("uses scalar splices when a language mode observes intermediate revisions", (t) => {
    const buffer = createBuffer(t, document(65, "x"));
    const seen = [];
    t.mock.method(buffer.getLanguageMode(), "bufferDidChange", (edit) => {
      seen.push([edit.startIndex, buffer.lineForRow(0), buffer.lineForRow(128)]);
    });
    buffer.setTextViaDiff(document(65, "YY"));
    assert.equal(seen.length, 65);
    assert.deepEqual(seen[0], [document(65, "x").lastIndexOf("x;"), "row-0=x;", "row-64=YY;"]);
    assert.deepEqual(seen.at(-1), [6, "row-0=YY;", "row-64=YY;"]);
  });

  it("publishes the same descending edit journal to a batch-aware language mode", (t) => {
    const buffer = createBuffer(t, document(65, "x"));
    const mode = buffer.getLanguageMode();
    mode.canBatchTextChanges = (count) => count === 65;
    mode.bufferDidChangeBatch = t.mock.fn();
    const applied = [];
    buffer.onDidApplyChanges(({ changes }) => applied.push(...changes));
    buffer.setTextViaDiff(document(65, "YY"));
    assert.equal(mode.bufferDidChangeBatch.mock.callCount(), 1);
    const [, count, edits] = mode.bufferDidChangeBatch.mock.calls[0].arguments;
    assert.equal(count, 65);
    assert.equal(edits.length, count);
    assert.ok(edits[0].startIndex > edits.at(-1).startIndex);
    assert.deepEqual(edits, applied);
  });

  it("restores the original text, markers and undo stack when a batch update fails", (t) => {
    const before = document(65, "x");
    const buffer = createBuffer(t, before);
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const range = [
      [0, 6],
      [0, 7],
    ];
    const marker = layer.markRange(range);
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");
    t.mock.method(
      buffer,
      "updateDisplayLayersForChange",
      () => {
        throw new Error("display update failed");
      },
      { times: 1 },
    );
    assert.throws(() => buffer.setTextViaDiff(document(65, "YY")), /display update failed/);
    assert.ok(prepare.mock.callCount() > 0);
    assert.equal(buffer.getText(), before);
    assert.deepEqual(marker.getRange().serialize(), range);
    assert.equal(marker.isValid(), true);
    assert.equal(buffer.undo(), false);
  });
});
