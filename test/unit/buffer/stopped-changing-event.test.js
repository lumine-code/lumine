const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { TextPatch } = require("../../../src/text/model/text-model");

test("constructs a consolidated change payload only when observers ask for it", (t) => {
  const buffer = new TextBuffer();
  t.after(() => buffer.destroy());
  let latest;
  buffer.onDidChangeText((event) => (latest = event));
  buffer.onDidChangeText(({ origin }) => assert.equal(origin, "edit"));
  const positions = t.mock.method(TextBuffer.Point, "fromObject");
  for (let i = 0; i < 64; i++) buffer.append("x");

  const beforeChanges = positions.mock.callCount();
  const synchronous = latest.changes;
  assert.equal(positions.mock.callCount() - beforeChanges, 4);
  assert.equal(latest.changes, synchronous);
  assert.equal(positions.mock.callCount() - beforeChanges, 4);
  assert.equal(synchronous[0].newText, "x");
});

test("shares independent idle payloads without composing data ignored by observers", (t) => {
  const buffer = new TextBuffer();
  t.after(() => buffer.destroy());
  const freeze = t.mock.method(TextBuffer.Range.prototype, "freeze");
  const compact = t.mock.method(TextPatch.prototype, "getChanges");
  for (let i = 0; i < 64; i++) buffer.append("x");

  // Subscribing before the debounce expires still observes the entire interval.
  const events = [];
  buffer.onDidStopChanging((event) => events.push(event));
  buffer.onDidStopChanging(({ origin }) => assert.equal(origin, "edit"));
  const beforeIdle = compact.mock.callCount();
  const beforeFreeze = freeze.mock.callCount();
  buffer.emitDidStopChangingEvent();
  assert.equal(compact.mock.callCount(), beforeIdle);
  assert.equal(freeze.mock.callCount(), beforeFreeze);

  const [event] = events;
  const transactions = event.transactions;
  assert.equal(transactions.length, 64);
  assert.equal(freeze.mock.callCount() - beforeFreeze, 128);
  assert.equal(event.transactions, transactions);
  assert.equal(freeze.mock.callCount() - beforeFreeze, 128);
  assert.equal(compact.mock.callCount(), beforeIdle);
  assert.ok(Object.isFrozen(transactions[0].changes[0].newRange.end));

  const changes = event.changes;
  assert.equal(changes.map(({ newText }) => newText).join(""), "x".repeat(64));
  assert.equal(compact.mock.callCount() - beforeIdle, 1);
  assert.equal(event.changes, changes);
  assert.equal(compact.mock.callCount() - beforeIdle, 1);
});

test("keeps idle payloads independent through a reentrant edit and mutable synchronous ranges", (t) => {
  const buffer = new TextBuffer("abc");
  t.after(() => buffer.destroy());
  buffer.onDidChangeText(({ changes }) => {
    changes[0].newRange.end.column = 0;
  });
  let inserted = false;
  const stopped = [];
  buffer.onDidStopChanging(() => {
    if (inserted) return;
    inserted = true;
    buffer.append("!");
  });
  buffer.onDidStopChanging((event) => stopped.push(event));

  buffer.append("x");
  assert.equal(buffer.undo(), true);
  assert.equal(buffer.redo(), true);
  buffer.emitDidStopChangingEvent();
  buffer.emitDidStopChangingEvent();

  assert.equal(buffer.getText(), "abcx!");
  assert.deepEqual(
    stopped.map(({ origin }) => origin),
    ["mixed", "edit"],
  );
  assert.deepEqual(
    stopped[0].transactions.map(({ origin }) => origin),
    ["edit", "undo", "redo"],
  );
  assert.deepEqual(stopped[0].transactions[0].changes[0].newRange.serialize(), [
    [0, 3],
    [0, 4],
  ]);
  assert.equal(stopped[0].changes[0].newText, "x");
  assert.equal(stopped[1].transactions.length, 1);
  assert.equal(stopped[1].changes[0].newText, "!");
});

test("captures a multi-edit transaction before an applied-change observer edits again", (t) => {
  const buffer = new TextBuffer("abcdef");
  t.after(() => buffer.destroy());
  const events = [];
  let inserted = false;
  buffer.onDidApplyChanges(() => {
    if (inserted) return;
    inserted = true;
    buffer.setTextInRange(
      [
        [0, 2],
        [0, 3],
      ],
      "Z",
    );
  });
  buffer.onDidChangeText((event) => events.push(event));

  buffer.transact(() => {
    buffer.insert([0, 1], "X");
    buffer.insert([0, 5], "Y");
  });

  assert.equal(buffer.getText(), "aXZcdYef");
  const original = events.find(({ changes }) => changes.length === 2);
  assert.equal(original.origin, "edit");
  assert.equal(original.newText, "XbcdY");
  assert.equal(original.oldText, "bcd");
});
