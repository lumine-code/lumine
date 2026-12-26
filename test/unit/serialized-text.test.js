const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PieceTree } = require("../../src/text-model");
const { cloneSessionSnapshot, portableSessionSnapshot } = require("../../src/serialized-text");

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
