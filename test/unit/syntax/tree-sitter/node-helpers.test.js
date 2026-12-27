const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  comparePoints,
  resolveNodeDescriptor,
  resolveNodePosition,
} = require("../../../../src/syntax/tree-sitter/node-helpers");

test("node descriptors traverse each relative node once and keep zero coordinates", () => {
  const startPosition = { row: 0, column: 0 };
  const child = { startPosition, startIndex: 0 };
  let visits = 0;
  const node = {
    get parent() {
      visits++;
      return { firstChild: child };
    },
  };
  assert.equal(resolveNodeDescriptor(node, "parent.firstChild"), child);
  assert.equal(visits, 1);
  assert.equal(resolveNodePosition(node, "parent.firstChild.startPosition"), startPosition);
  assert.equal(visits, 2);
  assert.equal(resolveNodePosition(child, "startIndex"), 0);
  assert.equal(resolveNodePosition(child, "startPosition.column"), 0);
  assert.equal(comparePoints(startPosition, { row: 0, column: 1 }), -1);
  assert.ok(comparePoints({ row: 1, column: 0 }, { row: 0, column: 7 }) > 0);
});

test("a missing relative node makes a query descriptor inapplicable", () => {
  for (const node of [null, undefined, {}, { parent: null }, { parent: {} }]) {
    assert.equal(resolveNodeDescriptor(node, "parent.firstChild"), null);
    assert.equal(resolveNodePosition(node, "parent.firstChild.startPosition"), null);
  }
});
