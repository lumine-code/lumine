const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const textChanges = require("../../../src/buffer/text-changes");
const { TextPatch } = require("../../../src/text/model/text-model");
const finalizers = require("../../../src/buffer/markers/marker-finalizers");

describe("TextBuffer multiline diff publication", () => {
  // Long, unchanged context rows force the bounded line diff. Replacements
  // stay small, include CRLF boundaries and never share a row.
  const text = (value) =>
    Array.from(
      { length: 64 },
      (_, i) => "item " + i + " " + value + "\r\n" + "k".repeat(2200) + "\n",
    ).join("");
  const before = text("x");
  const after = text("YY");
  function create(t) {
    const buffer = new TextBuffer(before);
    t.after(() => buffer.destroy());
    return buffer;
  }

  it("reuses the ordered diff while publishing the applied edits in reverse", (t) => {
    const buffer = create(t);
    const compose = t.mock.method(textChanges, "patchFromChanges");
    const history = buffer.historyProvider;
    const group = history.groupChangesSinceCheckpoint.bind(history);
    let recompose;
    t.mock.method(
      history,
      "groupChangesSinceCheckpoint",
      (...args) => {
        const result = group(...args);
        recompose = t.mock.method(TextPatch, "fromIndependentChanges");
        return result;
      },
      { times: 1 },
    );
    const applied = [],
      published = [];
    buffer.onDidApplyChanges((event) => applied.push(event));
    buffer.onDidChange((event) => published.push(event));
    buffer.setTextViaDiff(after);
    assert.equal(compose.mock.callCount(), 0);
    assert.equal(recompose.mock.callCount(), 0);
    assert.equal(applied.length, 1);
    assert.equal(published.length, 1);
    assert.equal(applied[0].changes.length, 64);
    assert.equal(published[0].changes.length, 64);
    for (let i = 0; i < 64; i++) {
      const actual = applied[0].changes[63 - i];
      const change = published[0].changes[i];
      assert.equal(change.oldRange.start.row, i * 2);
      assert.deepEqual(change.oldRange, actual.oldRange);
      assert.deepEqual(change.newRange, actual.newRange);
      assert.equal(change.oldText, actual.oldText);
      assert.equal(change.newText, actual.newText);
    }
    buffer.undo();
    assert.equal(buffer.getText(), before);
    buffer.redo();
    assert.equal(buffer.getText(), after);
  });

  it("composes edits on both sides of a nested diff in the outer transaction", (t) => {
    const buffer = create(t);
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    buffer.transact(() => {
      buffer.insert([0, 0], "prefix");
      buffer.setTextViaDiff(after);
      buffer.append("tail");
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].oldText, before);
    assert.equal(events[0].newText, after + "tail");
    assert.equal(buffer.getText(), after + "tail");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), before);
  });

  it("keeps lazy snapshots distinct when an applied-change listener edits again", (t) => {
    const buffer = create(t);
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    const subscription = buffer.onDidApplyChanges(() => {
      subscription.dispose();
      buffer.append("!");
    });
    buffer.setTextViaDiff(after);
    assert.equal(buffer.getText(), after + "!");
    assert.equal(events.length, 2);
    const diff = events.find((event) => event.changes.length === 64);
    const addition = events.find((event) => event.changes.length === 1);
    assert.equal(addition.newText, "!");
    assert.equal(diff.oldText, before.slice(7, before.lastIndexOf("x\r\n") + 1));
    assert.equal(diff.newText, after.slice(7, after.lastIndexOf("YY\r\n") + 2));
  });

  it("composes the inverse journal after marker finalization rejects a diff", (t) => {
    const buffer = create(t);
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    const owner = finalizers.register(buffer, () => {
      throw new Error("reject");
    });
    t.after(() => owner.dispose());
    assert.throws(() => buffer.setTextViaDiff(after), /reject/);
    owner.dispose();
    assert.equal(buffer.getText(), before);
    assert.equal(buffer.undo(), false);
    for (const event of events) assert.equal(event.oldText, event.newText);
    buffer.append("!");
    assert.equal(events.at(-1).newText, "!");
  });

  it("publishes each diff independently of deferred marker updates", (t) => {
    const buffer = create(t);
    const layer = buffer.addMarkerLayer();
    layer.markRange(buffer.getRange());
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    const update = layer.onDidUpdate(() => {
      update.dispose();
      buffer.setTextViaDiff(text("last"));
    });
    buffer.batchMarkerLayerUpdates(() => {
      buffer.setTextViaDiff(after);
      buffer.setTextViaDiff(text("middle"));
      assert.equal(events.length, 2);
    });
    assert.deepEqual(
      events.map(({ changes }) => [changes.length, changes[0].oldText, changes[0].newText]),
      [
        [64, "x\r\n", "YY\r\n"],
        [64, "YY\r\n", "middle\r\n"],
        [64, "middle\r\n", "last\r\n"],
      ],
    );
  });

  it("does not reuse a failed history operation's diff in a later publication", (t) => {
    const buffer = create(t);
    const history = buffer.historyProvider;
    const group = history.groupChangesSinceCheckpoint.bind(history);
    t.mock.method(
      history,
      "groupChangesSinceCheckpoint",
      (...args) => {
        group(...args);
        throw new Error("history failed after grouping");
      },
      { times: 1 },
    );
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    assert.throws(() => buffer.setTextViaDiff(after), /history failed/);
    assert.equal(events.length, 0);
    // The failed provider left the journal intact, even its revision and length.
    const compose = t.mock.method(TextPatch, "fromIndependentChanges");
    buffer.transact(() => {});
    assert.equal(compose.mock.callCount(), 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].changes.length, 64);
    const expected = new TextBuffer(before);
    t.after(() => expected.destroy());
    assert.equal(events[0].oldText, expected.getTextInRange(events[0].oldRange));
    assert.equal(events[0].newText, buffer.getTextInRange(events[0].newRange));
    const changes = expected.getChangesToText(after);
    for (const [i, change] of events[0].changes.entries()) {
      assert.deepEqual(change.oldRange, changes[i].oldRange);
      assert.deepEqual(change.newRange, changes[i].newRange);
      assert.equal(change.oldText, changes[i].oldText);
      assert.equal(change.newText, changes[i].newText);
    }
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), before);
  });

  it("rejects a stale diff when history leaves a different journal of the same size", (t) => {
    const buffer = create(t);
    const history = buffer.historyProvider;
    const group = history.groupChangesSinceCheckpoint.bind(history);
    const events = [];
    buffer.onDidChange((event) => events.push(event));
    t.mock.method(
      history,
      "groupChangesSinceCheckpoint",
      (...args) => {
        const result = group(...args);
        // Flush the outer journal, then leave another 64 edits pending.
        buffer.transact(() => {});
        t.mock.method(
          history,
          "groupChangesSinceCheckpoint",
          (...inner) => {
            group(...inner);
            throw new Error("nested history failure");
          },
          { times: 1 },
        );
        assert.throws(() => buffer.setTextViaDiff(text("last")), /nested history failure/);
        return result;
      },
      { times: 1 },
    );
    buffer.setTextViaDiff(after);
    assert.deepEqual(
      events.map(({ changes }) => [changes.length, changes[0].oldText, changes[0].newText]),
      [
        [64, "x\r\n", "YY\r\n"],
        [64, "YY\r\n", "last\r\n"],
      ],
    );
  });
});
