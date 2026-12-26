"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const Range = require("../../../../src/text/range");
const IndentResolver = require("../../../../src/syntax/tree-sitter/indent-resolver");

function fixture(t) {
  const buffer = new TextBuffer({ text: "  a\n    b" });
  t.after(() => buffer.destroy());
  function layer(start, end) {
    return {
      tree: {},
      ready: true,
      queries: { indentsQuery: {} },
      scopeResolver: { reset() {}, store: () => true },
      containsPoint: () => false,
      getCurrentRanges: () => [new Range(start, end)],
      getOrParseTree() {
        assert.fail("a snapshot request must use only supplied trees");
      },
    };
  }
  const left = layer([0, 0], [0, 3]);
  const right = layer([1, 4], [1, 5]);
  const resolver = new IndentResolver(buffer, {
    rootLanguageLayer: left,
    controllingLayerAtPoint: (_point, accepts) => [right, left].find(accepts),
  });
  const calls = [];
  const events = [];
  const subscription = resolver.onDidSuggestIndent((event) => events.push(event));
  t.after(() => subscription.dispose());
  resolver.captureQuery = (owner, query, tree) => {
    calls.push(owner);
    assert.equal(tree, owner.tree);
    assert.equal(query, owner.queries.indentsQuery);
    const row = owner === left ? 0 : 1;
    return [
      {
        name: row === 0 ? "indent" : "preserve",
        node: { startPosition: { row }, endPosition: { row }, startIndex: 0, endIndex: 1 },
        setProperties: { "indent.force": true },
      },
    ];
  };
  return { resolver, left, right, calls, events };
}

test("crossing an injection uses each layer's own tree and emits only the final suggestion", (t) => {
  const { resolver, left, right, calls, events } = fixture(t);
  const preservedRows = new Set();
  const result = resolver.suggestedIndentForBufferRow(1, 2, {
    treeForLayer: (layer) => layer.tree,
    preservedRows,
  });
  assert.equal(result, null);
  assert.deepEqual(calls, [left, right]);
  assert.deepEqual([...preservedRows], [1]);
  assert.deepEqual(events, [
    { currentRow: 1, comparisonRow: 0, captureMode: "preserve", finalIndent: 2 },
  ]);
});

test("an unavailable second layer never publishes the first layer's partial answer", (t) => {
  const { resolver, left, calls, events } = fixture(t);
  const treeForLayer = (layer) => (layer === left ? left.tree : undefined);
  assert.equal(resolver.suggestedIndentForBufferRow(1, 2, { treeForLayer }), null);
  assert.deepEqual(calls, [left]);
  assert.deepEqual(events, []);
  assert.equal(
    resolver.suggestedIndentForBufferRow(1, 2, { treeForLayer, skipDedentCheck: true }),
    2,
  );
  assert.deepEqual(calls, [left, left]);
  assert.equal(events.length, 1);
});
