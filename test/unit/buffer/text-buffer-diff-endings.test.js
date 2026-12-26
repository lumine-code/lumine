const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

function createBuffer(t, text) {
  const buffer = new TextBuffer({ text, preferredLineEnding: "\r\n" });
  t.after(() => buffer.destroy());
  return buffer;
}

describe("TextBuffer.setTextViaDiff line endings", () => {
  for (const [name, before, after] of [
    ["remove only CR", "\r\n", "\n"],
    ["remove only LF", "a\r\nb", "a\rb"],
    ["insert between CR and LF", "a\r\nb", "a\rX\nb"],
    ["join a separated CR and LF", "a\rX\nb", "a\r\nb"],
    ["change text and remove CR", "a\r\nb", "x\ny"],
    ["mix adjacent line endings", "\r\n\n\r\n", "\n\r\n\n"],
  ]) {
    it("can " + name + " with string and snapshot targets", (t) => {
      for (const target of [after, TextBuffer.createTextSnapshot(after)]) {
        const buffer = createBuffer(t, before);
        buffer.setTextViaDiff(target);
        assert.equal(buffer.getText(), after);
        const revision = buffer.getTextRevision();
        buffer.setTextViaDiff(target);
        assert.equal(buffer.getTextRevision(), revision);
        assert.equal(buffer.undo(), true);
        assert.equal(buffer.getText(), before);
        assert.equal(buffer.redo(), true);
        assert.equal(buffer.getText(), after);
      }
    });
  }

  it("publishes one transaction with whole endings and retains an untouched marker", (t) => {
    const before = "A\r\nkeep\r\nB\nC\rD";
    const after = "ZZ😀\nkeep\nB\r\nC\rD";
    const buffer = createBuffer(t, before);
    const range = [
      [1, 1],
      [1, 3],
    ];
    const marker = buffer.markRange(range, { invalidate: "touch" });
    const observations = [];
    let edits;
    buffer.onWillChange(() => observations.push(["will", buffer.getText()]));
    buffer.onDidApplyChanges(({ changes }) => {
      observations.push(["applied", buffer.getText()]);
      edits = changes;
    });
    buffer.onDidChange(({ origin }) => observations.push([origin, buffer.getText()]));

    buffer.setTextViaDiff(TextBuffer.createTextSnapshot(after));
    assert.deepEqual(observations, [
      ["will", before],
      ["applied", after],
      ["edit", after],
    ]);
    assert.deepEqual(
      edits.map(({ oldText, newText, startIndex, oldEndIndex, newEndIndex }) => [
        oldText,
        newText,
        startIndex,
        oldEndIndex,
        newEndIndex,
      ]),
      [
        ["\n", "\r\n", 10, 11, 12],
        ["\r\n", "\n", 7, 9, 8],
        ["A\r\n", "ZZ😀\n", 0, 3, 5],
      ],
    );
    assert.equal(marker.isValid(), true);
    assert.deepEqual(marker.getRange().serialize(), range);

    observations.length = 0;
    buffer.undo();
    buffer.redo();
    assert.deepEqual(observations, [
      ["will", after],
      ["applied", before],
      ["undo", before],
      ["will", before],
      ["applied", after],
      ["redo", after],
    ]);
    assert.equal(marker.isValid(), true);
    assert.deepEqual(marker.getRange().serialize(), range);
  });

  it("rolls back the complete diff when the enclosing transaction aborts", (t) => {
    const buffer = createBuffer(t, "a\r\nkeep\r\nb");
    buffer.transact(() => {
      buffer.setTextViaDiff("x\nkeep\ny");
      assert.equal(buffer.getText(), "x\nkeep\ny");
      buffer.abortTransaction();
    });
    assert.equal(buffer.getText(), "a\r\nkeep\r\nb");
    assert.equal(buffer.undo(), false);
  });

  it("keeps a coarse replacement and its history in snapshots beyond the string limit", (t) => {
    let source = TextBuffer.createTextSnapshot("a".repeat(4096));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    const before = source.replace(source.length, source.length, "\r\nend");
    const buffer = createBuffer(t, before);
    const target = TextBuffer.createTextSnapshot("x\nend");
    const [change] = buffer.getChangesToText(target);
    assert.equal(change.oldTextSource.canMaterialize(), false);
    assert.equal(change.oldTextSource.slice(-2), "\r\n");
    assert.equal(change.newTextSource.toString(), "x\n");
    buffer.setTextViaDiff(target);
    assert.equal(buffer.getText(), "x\nend");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getTextSnapshot().equals(before), true);
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "x\nend");
  });
});

describe("TextBuffer.getChangesToText line endings", () => {
  it("reports reversible buffer ranges for both revisions without changing either", (t) => {
    const before = "A\r\nkeep\r\nB\nC\rD";
    const after = "ZZ😀\nkeep\nB\r\nC\rD";
    const source = createBuffer(t, before);
    const target = createBuffer(t, after);
    const changes = source.getChangesToText(target.getTextSnapshot());
    assert.equal(source.getText(), before);
    assert.equal(source.undo(), false);
    assert.equal(changes.length, 3);
    for (const { oldRange, newRange, oldText, newText } of changes) {
      assert.deepEqual(source.clipRange(oldRange), oldRange);
      assert.deepEqual(target.clipRange(newRange), newRange);
      assert.equal(source.getTextInRange(oldRange), oldText);
      assert.equal(target.getTextInRange(newRange), newText);
    }
    for (const change of changes.reverse()) {
      source.setTextInRange(change.oldRange, change.newText, { normalizeLineEndings: false });
      target.setTextInRange(change.newRange, change.oldText, { normalizeLineEndings: false });
    }
    assert.equal(source.getText(), after);
    assert.equal(target.getText(), before);
  });

  it("combines adjacent edits when the shared LF belongs to a CRLF", (t) => {
    const buffer = createBuffer(t, "a\r\nb");
    const changes = buffer.getChangesToText("x\ny");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].oldText, "a\r\nb");
    assert.equal(changes[0].newText, "x\ny");
    buffer.setTextInRange(changes[0].oldRange, changes[0].newTextSource, {
      normalizeLineEndings: false,
    });
    assert.equal(buffer.getText(), "x\ny");
  });
});
