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

test("clones plain rows with JSON value semantics and independent references", () => {
  const shared = { label: "α", color: undefined, time: new Date(0) };
  const state = {
    rows: [
      [shared, undefined, 0, false, NaN, -0],
      [shared, "\u0000", "雪", null],
    ],
  };
  const snapshot = cloneSessionSnapshot(state);
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(state)));
  snapshot.rows[0][0].label = "other";
  assert.equal(shared.label, "α");
  assert.equal(snapshot.rows[1][0].label, "α");
  assert.throws(() => cloneSessionSnapshot(undefined), SyntaxError);
  assert.throws(() => cloneSessionSnapshot({ count: 1n }), TypeError);
  shared.self = shared;
  assert.throws(() => cloneSessionSnapshot(shared), TypeError);
});

test("restores nested binary data, large strings and immutable roots without revisiting getters", () => {
  const text = "ł".repeat(1024 * 1024);
  const root = new PieceTree("draft text");
  let reads = 0;
  const row = {
    get draft() {
      reads++;
      return root;
    },
    ["__proto__"]: [text, { type: "Buffer", data: [0, 100, 255] }],
    fromJSON: { toJSON: () => ({ data: [10, 20], type: "Buffer" }) },
  };
  const [[copy]] = cloneSessionSnapshot([[row]]);
  assert.equal(reads, 1);
  assert.equal(copy.draft, root);
  assert.ok(Object.hasOwn(copy, "__proto__"));
  assert.equal(copy.__proto__[0], text);
  assert.deepEqual(copy.__proto__[1], Buffer.from([0, 100, 255]));
  assert.deepEqual(copy.fromJSON, Buffer.from([10, 20]));
  assert.deepEqual(cloneSessionSnapshot({ data: [], type: "Buffer" }), Buffer.alloc(0));
  assert.throws(() => cloneSessionSnapshot([{ type: "Buffer" }]), TypeError);
});

test("cloning medium strings preserves JSON values across the reference boundary", () => {
  const suffix = "\ud800\r\n\0\udc00";
  for (const length of [65535, 65536, 65537]) {
    const text = "ł".repeat(length - suffix.length) + suffix;
    const value = {
      text,
      nested: [{ "lumine-snapshot-0": 0, toString: text }, [text]],
      binary: Buffer.from([255, 0]),
      other: { type: "LumineText", version: 2, payload: text },
    };
    assert.equal(cloneSessionSnapshot(text), text);
    for (const copy of [cloneSessionSnapshot(value), portableSessionSnapshot(value)]) {
      assert.deepEqual(copy, value);
      assert.notEqual(copy.nested[0], value.nested[0]);
      assert.notEqual(copy.binary, value.binary);
    }
  }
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
