const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PieceTree } = require("../../../src/text/model/text-model");
const {
  cloneSessionSnapshot,
  isSegmentedText,
  portableSessionSnapshot,
  sessionSnapshotsEqual,
} = require("../../../src/buffer/serialized-text");

test("a package's one-shot getter is read once while capturing its immutable document", () => {
  const tree = new PieceTree("unsaved text");
  let reads = 0;
  const state = {
    get text() {
      return ++reads === 1 ? tree : undefined;
    },
  };
  const snapshot = cloneSessionSnapshot(state);
  assert.equal(reads, 1);
  assert.equal(snapshot.text, tree);
});

test("text roots returned by package toJSON survive both internal and portable snapshots", () => {
  const tree = new PieceTree("draft \ud800\r\n");
  const state = { draft: { toJSON: () => tree }, binary: Buffer.from([1, 2, 3]) };
  const snapshot = cloneSessionSnapshot(state);
  assert.equal(snapshot.draft, tree);
  assert.deepEqual(snapshot.binary, state.binary);
  assert.notEqual(snapshot.binary, state.binary);
  const portable = portableSessionSnapshot(state);
  assert.deepEqual(portable.draft, tree.serializeSnapshot(false));
  assert.ok(cloneSessionSnapshot(portable).draft.equals(tree));
});

test("unrecognized text versions remain ordinary package data", () => {
  const newer = { type: "LumineText", version: 2, payload: ["opaque"] };
  assert.equal(isSegmentedText(newer), false);
  assert.deepEqual(cloneSessionSnapshot({ newer }), { newer });
});

test("nested pane drafts survive serialization without exposing private text roots", () => {
  const text = new PieceTree("unsaved\r\n😀");
  const state = { panes: [{ items: [{ text }] }] };
  const portable = portableSessionSnapshot(state);
  assert.deepEqual(portable.panes[0].items[0].text, text.serializeSnapshot(false));
  const restored = cloneSessionSnapshot(JSON.parse(JSON.stringify(portable)));
  assert.ok(restored.panes[0].items[0].text.equals(text));
  assert.equal(state.panes[0].items[0].text, text);
});

test("only explicit content comparison accepts a new root with unchanged text", () => {
  const draft = (text) => ({ items: [{ text: new PieceTree(text) }] });
  const saved = draft("one"),
    same = draft("one"),
    edited = draft("two");
  const byContent = { compareTextByContent: true };
  assert.equal(sessionSnapshotsEqual(saved, same), false);
  assert.equal(sessionSnapshotsEqual(saved, same, byContent), true);
  assert.equal(sessionSnapshotsEqual(saved, edited, byContent), false);
});

test("new fields and binary data changes prevent reusing a saved snapshot", () => {
  const saved = { data: Buffer.from([1, 2]) };
  assert.equal(sessionSnapshotsEqual(saved, { ...saved, modified: true }), false);
  assert.equal(sessionSnapshotsEqual(saved, { data: Buffer.from([1, 2]) }), true);
  assert.equal(sessionSnapshotsEqual(saved, { data: Buffer.from([1, 3]) }), false);
  assert.equal(sessionSnapshotsEqual(saved, { data: { 0: 1, 1: 2 } }), false);
});
