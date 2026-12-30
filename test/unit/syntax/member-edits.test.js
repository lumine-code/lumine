"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const openDocument = require("../../helpers/syntax-worker-document");

const python = "language-python/grammars/python.json";
const ipython = "language-ipython/grammars/ipython.json";

function pythonLayer(mode) {
  return mode.getAllLanguageLayers().find((layer) => layer.grammar.scopeName === "source.python");
}

function describeNode(node) {
  return [
    node.type,
    node.grammarType,
    node.startIndex,
    node.endIndex,
    node.startPosition,
    node.endPosition,
    node.isMissing,
    node.children.map(describeNode),
  ];
}

async function inspect({ host, data }, row, column) {
  const { mode, buffer } = host.sessions.get(data.session);
  const { tree } = pythonLayer(mode);
  assert.equal(tree.revision, buffer.getTextRevision());
  const points = await host.dispatch("points", {
    ...data,
    kind: "scopes",
    inline: true,
    positions: new Float64Array([row, column]),
  });
  return {
    scopes: points.value.scopes,
    syntax: describeNode(tree.rootNode),
    input: tree.input,
    ranges: tree.getIncludedRanges(),
  };
}

async function fixture(t, files, text) {
  const doc = await openDocument({ files, text });
  const { host, data } = doc;
  t.after(() => host.close());
  const { mode } = host.sessions.get(data.session);
  // Exercise the opt-in independently of the grammar version pinned by Core.
  const grammar = pythonLayer(mode).grammar;
  grammar.queryPaths.memberIdentifier = {
    parent: "attribute",
    field: "attribute",
    reserved: ["in", "class", "True"],
  };
  const edit = async (startIndex, oldEndIndex, text) => {
    await host.dispatch("edit", {
      ...data,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: [{ startIndex, oldEndIndex, text }],
    });
    assert.ok((await host.dispatch("settle", data)).syntaxReady);
    return mode.parseDetails.get(pythonLayer(mode).tree)?.verifiedEdit === true;
  };
  return { doc, mode, edit, grammar };
}

for (const [label, files, newline] of [
  ["Python", [python], "\n"],
  ["IPython", [ipython, python], "\r\n"],
]) {
  test(`${label} member edits keep fresh tree geometry, text and scope matches`, async (t) => {
    const head = 'text = "🦉"' + newline + "value = math.";
    const tail = newline + "num_0 = 0" + newline;
    const { doc, mode, edit } = await fixture(t, files, head + "s" + tail);
    const retained = pythonLayer(mode).tree;
    const refresh = t.mock.method(mode, "scheduleDirtyHighlightUpdate");
    let word = "s";
    for (const [next, reuse] of [
      ["sq", true],
      ["sqrt", true],
      ["sq", true],
      ["s", true],
      ["sum", true],
      ["sum()", false],
    ]) {
      const start = head.length + Math.min(next.length, word.length);
      assert.equal(await edit(start, head.length + word.length, next.slice(word.length)), reuse);
      const fresh = await openDocument({ files, text: head + next + tail });
      try {
        const column = "value = math.".length + next.length;
        assert.deepEqual(await inspect(doc, 1, column), await inspect(fresh, 1, column));
      } finally {
        fresh.host.close();
      }
      word = next;
    }
    assert.equal(retained.input, head + "s" + tail);
    assert.equal(retained.rootNode.hasChanges, false);
    assert.equal(refresh.mock.callCount(), 0);
  });
}

test("uncertain edits always return to the grammar", async (t) => {
  for (const [before, after] of [
    ["item.i", "n"],
    ["item.clas", "s"],
    ["item.Tru", "e"],
    ["item.", "x"],
    ["value", "s"],
    ["# item.s", "q"],
    ["item.s", "ł"],
    ["item.s", "\nq"],
    ["value = (item.s", "q"],
  ]) {
    const { edit } = await fixture(t, [python], before);
    assert.equal(await edit(before.length, before.length, after), false, before);
  }
  const { grammar, edit } = await fixture(t, [python], "item.s");
  delete grammar.queryPaths.memberIdentifier;
  assert.equal(await edit(6, 6, "q"), false);
});
