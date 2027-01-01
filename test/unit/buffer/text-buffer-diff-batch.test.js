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
  it("keeps context markers in a wrapped 2400-pair diff across undo and redo", (t) => {
    const padding = ".".repeat(550);
    const patch = (version) =>
      Array.from(
        { length: 2400 },
        (_, i) =>
          `// context ${i}${padding}\nconst item_${i} = old_${i};\nconst item_${i} = new_${i}_${version};`,
      ).join("\n");
    const original = patch(1);
    const updated = patch(22);
    const buffer = createBuffer(t, original);
    const range = [
      [3600, 1],
      [3600, 7],
    ];
    const anchor = buffer.markRange(range, { invalidate: "touch" });
    const journal = [];
    buffer.onDidApplyChanges((event) => journal.push(event));
    buffer.setTextViaDiff(TextBuffer.createTextSnapshot(updated));
    assert.equal(journal.length, 1);
    assert.equal(journal[0].changes.length, 2400);
    function check(expected) {
      assert.ok(buffer.getText() === expected);
      assert.ok(anchor.isValid());
      assert.deepEqual(anchor.getRange().serialize(), range);
    }
    check(updated);
    assert.ok(buffer.undo());
    check(original);
    assert.ok(buffer.redo());
    check(updated);
  });

  it("preserves CRLF changes at both trimmed edges around a large unchanged body", (t) => {
    const body = ("context " + ".".repeat(2200) + "\r\n").repeat(520);
    const original = "first\r\n" + body + "last\r\n";
    const updated = "first\n" + body + "last\n";
    const buffer = createBuffer(t, original);
    const anchor = buffer.markPosition([250, 4], { invalidate: "touch" });
    buffer.setTextViaDiff(updated);
    assert.ok(buffer.getText() === updated);
    assert.ok(anchor.isValid());
    assert.ok(buffer.undo());
    assert.ok(buffer.getText() === original);
    assert.ok(buffer.redo());
    assert.ok(buffer.getText() === updated);
    assert.ok(anchor.isValid());
  });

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

  it("uses the supplied immutable target for a complete row diff and preserves the saved base", async (t) => {
    const TextStore = require("../../../src/buffer/text-store");
    const original = document(128, "red");
    const first = TextBuffer.createTextSnapshot(document(128, "cyan"));
    const next = TextBuffer.createTextSnapshot(document(128, "blue"));
    const buffer = createBuffer(t, original);
    const store = buffer.buffer;
    async function check(text) {
      assert.equal(buffer.getText(), text);
      assert.equal(store.isModified(), text !== original);
      const restored = new TextStore(original);
      restored.deserializeChanges(store.serializeChanges());
      assert.equal(restored.getText(), text);
      const scan = new TextStore(text, { wordIndex: false });
      for (const word of ["red", "cyan", "blue"]) {
        assert.deepEqual(await store.findWordCandidates(word), await scan.findWordCandidates(word));
      }
    }
    await check(original);
    buffer.setTextViaDiff(first);
    assert.ok(buffer.getTextSnapshot() === first, "A complete validated target was rebuilt");
    await check(first.toString());
    buffer.setTextViaDiff(next);
    assert.ok(buffer.getTextSnapshot() === next, "A dirty buffer rebuilt the target");
    await check(next.toString());
    assert.ok(buffer.undo());
    await check(first.toString());
    assert.ok(buffer.undo());
    await check(original);
    assert.ok(buffer.redo());
    await check(first.toString());
    assert.ok(buffer.redo());
    await check(next.toString());
  });

  it("keeps a sparse edit, markers and the saved base across repeated full-line diffs", (t) => {
    const TextStore = require("../../../src/buffer/text-store");
    const context = "c".repeat(2200);
    const lines = (label) =>
      Array.from(
        { length: 65 },
        (_, i) => context + i + "\n" + label + i + (i === 64 ? "" : i % 2 ? "\r\n" : "\n"),
      ).join("");
    const original = lines("before ");
    const sparse = original.replace("before 31", "🍏 changed 31");
    const buffer = createBuffer(t, original);
    const anchor = buffer.markRange(
      [
        [64, 1],
        [64, 7],
      ],
      { invalidate: "touch" },
    );
    const applied = [];
    buffer.onDidApplyChanges(({ changes }) => applied.push(changes));
    const check = (text) => {
      assert.equal(buffer.getText(), text);
      assert.equal(buffer.buffer.isModified(), text !== original);
      assert.ok(anchor.isValid());
      assert.deepEqual(anchor.getRange().serialize(), [
        [64, 1],
        [64, 7],
      ]);
      const restored = new TextStore(original);
      restored.deserializeChanges(buffer.buffer.serializeChanges());
      assert.equal(restored.getText(), text);
    };
    const states = [original, sparse, lines("updated "), lines("x ")];
    for (const text of states.slice(1)) {
      buffer.setTextViaDiff(TextBuffer.createTextSnapshot(text));
      check(text);
    }
    for (const changes of applied.slice(1)) {
      assert.equal(changes.length, 65);
      assert.equal(changes[0].oldRange.start.row, 129);
      assert.ok(changes.some((edit) => edit.oldText.endsWith("\r\n")));
      assert.ok(
        changes.some((edit) => edit.oldText.endsWith("\n") && !edit.oldText.endsWith("\r\n")),
      );
    }
    for (const text of states.slice(0, -1).reverse()) {
      assert.ok(buffer.undo());
      check(text);
    }
    for (const text of states.slice(1)) {
      assert.ok(buffer.redo());
      check(text);
    }
  });

  it("restores a pre-existing edit independently from a later diff", (t) => {
    const original = document(100, "red");
    const buffer = createBuffer(t, original);
    buffer.append("unsaved tail\n", { normalizeLineEndings: false });
    const target = document(100, "cyan") + "unsaved tail\n";
    buffer.setTextViaDiff(target);
    assert.equal(buffer.getText(), target);
    assert.ok(buffer.undo());
    assert.equal(buffer.getText(), original + "unsaved tail\n");
    assert.ok(buffer.undo());
    assert.equal(buffer.getText(), original);
    assert.ok(!buffer.buffer.isModified());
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

  it("keeps unchanged columns and the edit journal when fields grow across many rows", (t) => {
    const count = 1200;
    const before = document(count, 9);
    const after = document(count, 10);
    const buffer = createBuffer(t, before);
    const anchor = buffer.markRange(
      [
        [360, 0],
        [360, 4],
      ],
      { invalidate: "touch" },
    );
    const suffix = buffer.markRange(
      [
        [360, 9],
        [360, 10],
      ],
      { exclusive: true, invalidate: "overlap" },
    );
    const applied = [],
      delivered = [];
    buffer.onDidApplyChanges((event) => applied.push(event));
    buffer.onDidChange((event) => delivered.push(event));
    buffer.setTextViaDiff(TextBuffer.createTextSnapshot(after));
    assert.ok(buffer.getText() === after);
    assert.ok(anchor.isValid() && suffix.isValid());
    assert.equal(buffer.getTextInRange(anchor.getRange()), "row-");
    assert.equal(buffer.getTextInRange(suffix.getRange()), ";");
    assert.equal(applied.length, 1);
    assert.equal(applied[0].changes.length, count);
    assert.equal(delivered.length, 1);
    assert.ok(buffer.undo());
    assert.ok(buffer.getText() === before);
    assert.ok(anchor.isValid() && suffix.isValid());
    assert.equal(buffer.getTextInRange(suffix.getRange()), ";");
    assert.ok(buffer.redo());
    assert.ok(buffer.getText() === after);
    assert.ok(anchor.isValid() && suffix.isValid());
    assert.equal(buffer.getTextInRange(suffix.getRange()), ";");
    // Inspect held events only after the history has advanced.
    assert.equal(delivered[0].changes.length, count);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const splice = applied[0].changes[count - 1 - i],
        change = delivered[0].changes[i];
      assert.deepEqual(change.oldRange, splice.oldRange);
      assert.deepEqual(change.newRange, splice.newRange);
      assert.equal(splice.oldRange.start.row, 2 * i);
      assert.equal(splice.oldText, "9");
      assert.equal(splice.newText, "10");
      offset = before.indexOf("=9;", offset) + 1;
      assert.equal(splice.startIndex, offset);
      assert.equal(splice.oldEndIndex, splice.startIndex + 1);
      assert.equal(splice.newEndIndex, splice.startIndex + 2);
      assert.ok(Object.isFrozen(splice));
      assert.equal(Object.keys(splice).includes("oldTextSource"), false);
      assert.equal(splice.oldTextSource.toString(), "9");
      assert.equal(splice.newTextSource.toString(), "10");
    }
  });
});
