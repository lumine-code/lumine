const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const DefaultHistoryProvider = require("../../../src/buffer/history/history-provider");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

describe("The document edit contract", () => {
  let buffer;
  afterEach(() => {
    return buffer?.destroy();
  });

  it("publishes replayable UTF-16 deltas and transaction revision boundaries", () => {
    buffer = new TextBuffer("a🚀\r\nb\nend");
    let replay = buffer.getText();
    let revision = buffer.getTextRevision();
    const batches = [];
    buffer.onDidApplyChanges((batch) => {
      assert.equal(batch.beforeRevision, revision);
      assert.ok(batch.afterRevision > batch.beforeRevision);
      for (const change of batch.changes) {
        assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
        assert.equal(change.newEndIndex, change.startIndex + change.newText.length);
        replay =
          replay.slice(0, change.startIndex) + change.newText + replay.slice(change.oldEndIndex);
        assert.equal(Object.isFrozen(change), true);
        assert.equal(Object.isFrozen(change.oldRange), true);
      }
      assert.equal(batch.isCurrent(), true);
      assert.equal(replay, buffer.getText());
      revision = batch.afterRevision;
      batches.push(batch);
    });
    buffer.transact(() => {
      buffer.insert([0, 1], "Ω\n", { normalizeLineEndings: false });
      buffer.setTextInRange(
        [
          [2, 0],
          [2, 1],
        ],
        "\ud800x",
      );
    });
    buffer.undo();
    buffer.redo();
    assert.equal(batches.length, 3);
    assert.equal(batches[0].isCurrent(), false);
  });

  it("uses the patch history contract without provider constructor checks", (t) => {
    buffer = new TextBuffer("abc");
    class History extends DefaultHistoryProvider {}
    const history = new History(buffer);
    const push = t.mock.method(history, "pushPatch");
    buffer.setHistoryProvider(history);
    buffer.insert([0, 1], "X");
    assert.equal(push.mock.callCount(), 1);
    assert.equal(push.mock.calls.at(-1).arguments[0].getChanges()[0].newText, "X");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "abc");
    assert.equal(buffer.redo(), true);
    assert.equal(buffer.getText(), "aXbc");
  });

  it("makes pre-change observation read-only without disabling later notifications", () => {
    buffer = new TextBuffer("abc");
    let calls = 0;
    buffer.onWillChange(() => {
      calls++;
      assert.throws(() => buffer.insert([0, 0], "unexpected"), { message: /onWillChange/ });
      assert.throws(() => buffer.undo(), { message: /onWillChange/ });
    });
    buffer.insert([0, 1], "X");
    buffer.undo();
    buffer.redo();
    assert.equal(calls, 3);
    assert.equal(buffer.getText(), "aXbc");
  });

  it("rejects edits from synchronous language notifications and updates parser input first", (t) => {
    buffer = new TextBuffer("abc");
    const revision = buffer.getTextRevision();
    t.mock.method(buffer.languageMode, "bufferDidChange", (change) => {
      assert.equal(buffer.getTextRevision(), revision + 1);
      assert.equal(buffer.getText(), "aXbc");
      assert.equal(change.startIndex, 1);
      assert.throws(() => buffer.insert([0, 0], "unexpected"), { message: /synchronous edit/ });
    });
    buffer.insert([0, 1], "X");
    assert.equal(buffer.getText(), "aXbc");
  });

  it("invalidates a retained batch even after its listeners unsubscribe", () => {
    buffer = new TextBuffer("abc");
    let batch;
    const subscription = buffer.onDidApplyChanges((value) => {
      batch = value;
    });
    buffer.insert([0, 0], "X");
    subscription.dispose();
    assert.equal(batch.isCurrent(), true);
    buffer.insert([0, 0], "Y");
    assert.equal(batch.isCurrent(), false);
  });

  it("keeps cancelled edits in the ordered stream while restoring text and history", () => {
    buffer = new TextBuffer("abc");
    const batches = [];
    buffer.onDidApplyChanges((batch) => batches.push(batch));
    buffer.transact(() => {
      buffer.insert([0, 1], "X");
      buffer.abortTransaction();
    });
    assert.equal(buffer.getText(), "abc");
    assert.equal(buffer.undo(), false);
    // The rollback and original edit are both real applied edits.
    const changes = batches.flatMap((batch) => batch.changes);
    assert.deepEqual(
      changes.map((change) => change.newText),
      ["X", ""],
    );
  });

  it("undoes a CR insertion immediately before LF without losing the newline", () => {
    buffer = new TextBuffer("abc\ndef");
    buffer.insert([0, 3], "\r", { normalizeLineEndings: false });
    assert.equal(buffer.getText(), "abc\r\ndef");
    buffer.undo();
    assert.equal(buffer.getText(), "abc\ndef");
    buffer.redo();
    assert.equal(buffer.getText(), "abc\r\ndef");
  });

  for (const [before, after] of [
    ["abc\ndef", "abc\r\ndef"],
    ["a\rb", "a\r\nb"],
  ]) {
    it(`publishes exact reload offsets and replays CRLF history for ${JSON.stringify(before)}`, async () => {
      const file = path.join(os.tmpdir(), `lumine-edit-contract-${randomUUID()}.txt`);
      fs.writeFileSync(file, before);
      try {
        buffer = TextBuffer.loadSync(file);
        let revision = buffer.getTextRevision();
        let replay = before;
        let batches = 0;
        buffer.onDidApplyChanges((batch) => {
          assert.equal(batch.beforeRevision, revision);
          for (const change of batch.changes) {
            assert.equal(replay.slice(change.startIndex, change.oldEndIndex), change.oldText);
            replay =
              replay.slice(0, change.startIndex) +
              change.newText +
              replay.slice(change.oldEndIndex);
          }
          assert.equal(replay, buffer.getText());
          revision = batch.afterRevision;
          batches++;
        });
        fs.writeFileSync(file, after);
        await buffer.reload();
        assert.equal(buffer.getText(), after);
        const loadedRevision = buffer.getTextRevision();
        await buffer.reload();
        assert.equal(buffer.getTextRevision(), loadedRevision);
        buffer.undo();
        assert.equal(buffer.getText(), before);
        buffer.redo();
        assert.equal(buffer.getText(), after);
        assert.equal(batches, 3);
        const history = buffer.getHistory();
        assert.equal(history.baseText, before);
        const restored = new TextBuffer(after);
        try {
          restored.restoreDefaultHistoryProvider(history);
          restored.undo();
          assert.equal(restored.getText(), before);
          restored.redo();
          assert.equal(restored.getText(), after);
        } finally {
          restored.destroy();
        }
      } finally {
        buffer?.destroy();
        fs.unlinkSync(file);
      }
    });
  }
});
