const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { Range } = TextBuffer;

describe("TextBuffer read-only native diff", () => {
  let buffer;
  afterEach(() => {
    return buffer?.destroy();
  });
  it("does not mutate text, history, markers or observers", (t) => {
    buffer = new TextBuffer({ text: "first=1\nsecond=2\n" });
    const marker = buffer.markRange([
        [1, 0],
        [1, 6],
      ]),
      range = marker.getRange().copy();
    const history = JSON.stringify(buffer.getHistory());
    const changed = t.mock.fn(),
      moved = t.mock.fn();
    buffer.onDidChange(changed);
    marker.onDidChange(moved);
    const changes = buffer.getChangesToText("first = 1\nsecond = 2\n");
    assert.ok(changes.length > 0);
    assert.equal(buffer.getText(), "first=1\nsecond=2\n");
    assert.equal(JSON.stringify(buffer.getHistory()), history);
    assert.deepEqual(marker.getRange(), range);
    assert.equal(changed.mock.callCount(), 0);
    assert.equal(moved.mock.callCount(), 0);
  });
  it("returns the same original-coordinate edits as applying the diff API", () => {
    const source = "first=1\nsecond=2\n",
      target = "first = 1\nsecond = 2\n";
    buffer = new TextBuffer({ text: source });
    const expected = buffer
      .getChangesToText(target)
      .map(({ oldRange, newText }) => ({ oldRange, newText }));
    const checkpoint = buffer.createCheckpoint();
    buffer.setTextViaDiff(target);
    assert.deepEqual(
      buffer
        .getChangesSinceCheckpoint(checkpoint)
        .map(({ oldRange, newText }) => ({ oldRange, newText })),
      expected,
    );
    assert.equal(buffer.getText(), target);
  });
  it("preserves CRLF and uses UTF-16 columns after non-BMP characters", () => {
    const source = "emoji='😀';value=1\r\nnext=2\r\n",
      target = "emoji='😀';value = 1\r\nnext = 2\r\n";
    buffer = new TextBuffer({ text: source });
    const changes = buffer.getChangesToText(target);
    assert.equal(
      changes.every(
        (change) => change.oldRange instanceof Range && change.newRange instanceof Range,
      ),
      true,
    );
    const copy = new TextBuffer({ text: source });
    try {
      for (const change of [...changes].sort((a, b) => b.oldRange.start.compare(a.oldRange.start)))
        copy.setTextInRange(change.oldRange, change.newText, { normalizeLineEndings: false });
      assert.equal(copy.getText(), target);
      assert.equal(
        changes.some(
          (change) =>
            change.oldRange.start.row === 0 && change.oldRange.start.column > source.indexOf("😀"),
        ),
        true,
      );
    } finally {
      copy.destroy();
    }
  });
  it("returns no changes for identical text without creating an undo entry", () => {
    buffer = new TextBuffer({ text: "value = 1\n" });
    assert.deepEqual(buffer.getChangesToText(buffer.getText()), []);
    assert.equal(buffer.undo(), false);
  });
  it("returns source ranges without materializing a huge inserted patch", () => {
    const { PieceTree } = require("../../../src/text/model/text-model");
    let source = new PieceTree("test".repeat(1024));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    buffer = new TextBuffer("before");
    const changes = buffer.getChangesToText(source);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].newTextSource.equals(source), true);
    assert.equal(changes[0].oldTextSource.toString(), "before");
    assert.throws(() => changes[0].newText);
    assert.equal(buffer.getText(), "before");
  });
  it("preflights string search context before reading huge surrounding lines", (t) => {
    const { PieceTree } = require("../../../src/text/model/text-model");
    let source = new PieceTree(" ".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    buffer = new TextBuffer();
    buffer.setTextInRange(buffer.getRange(), source.replace(0, 0, "match\n"));
    t.mock.method(buffer, "lineForRow", () => {
      throw new Error("Eager context read");
    });
    assert.throws(() => buffer.scan(/match/, { trailingContextLineCount: 1 }, () => {}), {
      message: /Synchronous search context/,
    });
    let argument;
    buffer.scan(/ /, (match) => {
      argument = match;
    });
    assert.throws(() => argument.lineText, { message: /Synchronous search context/ });
    assert.equal(argument.matchText, " ");
  });
  it("constructs and restores immutable text through the public snapshot factory", () => {
    const source = TextBuffer.createTextSnapshot("a\r\n😀\ud800");
    assert.equal(TextBuffer.createTextSnapshot(source), source);
    const portable = source.serializeSnapshot();
    assert.equal(
      TextBuffer.createTextSnapshot(JSON.parse(JSON.stringify(portable))).equals(source),
      true,
    );
    assert.equal(TextBuffer.createTextSnapshot().length, 0);
    assert.throws(() => TextBuffer.createTextSnapshot({ ...portable, length: 1 }));
    assert.throws(() =>
      TextBuffer.createTextSnapshot({ ...portable, chunks: ["x".repeat(32769)] }),
    );
  });
});
