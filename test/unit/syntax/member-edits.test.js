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

// Suspend a real parse at its return boundary, independently of machine
// speed. Later edits must not expose the intermediate tree to readers.
function holdFirstMember(t, mode) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const parse = mode.parse;
  const signals = [];
  t.mock.method(mode, "parse", function (...args) {
    const result = parse.apply(this, args);
    if (args[3].scopeName !== "source.python") return result;
    signals.push(args[3].signal);
    if (signals.length !== 1) return result;
    started.resolve();
    return release.promise.then(() => result);
  });
  return { started: started.promise, release: release.resolve, signals };
}

function insert({ host, data }, startIndex, text) {
  return host.dispatch("edit", {
    ...data,
    beforeRevision: data.revision,
    revision: ++data.revision,
    changes: [{ startIndex, oldEndIndex: startIndex, text }],
  });
}

for (const [label, files, newline] of [
  ["Python", [python], "\n"],
  ["IPython", [ipython, python], "\r\n"],
]) {
  test(`${label} finishes one parse for a burst after a dot and invalidates the following row`, async (t) => {
    const head = "import math" + newline + "value = math.";
    const tail = newline + "next_value = 1" + newline;
    const { doc, mode } = await fixture(t, files, head + tail);
    const original = pythonLayer(mode).tree;
    const { started, release, signals } = holdFirstMember(t, mode);
    await insert(doc, head.length, "s");
    await started;
    const stale = assert.rejects(
      doc.host.dispatch("points", {
        ...doc.data,
        kind: "scopes",
        inline: true,
        positions: new Float64Array([1, 14]),
      }),
      { name: "AbortError" },
    );
    await insert(doc, head.length + 1, "q");
    await insert(doc, head.length + 2, "r");
    await stale;
    assert.ok(pythonLayer(mode).tree === original, "no intermediate publication");
    assert.equal(signals[0].aborted, false);
    release();
    await doc.host.dispatch("settle", doc.data);
    const layer = pythonLayer(mode);
    assert.equal(signals.length, 1);
    assert.equal(layer.pendingMember, null);
    assert.equal(layer.tree.changedRangesBaseRevision, original.revision);
    assert.ok(layer.tree.changedRanges.some((range) => range.endPosition.row === 2));
    const fresh = await openDocument({ files, text: head + "sqr" + tail });
    t.after(() => fresh.host.close());
    for (const point of [
      [1, 16],
      [2, 1],
    ])
      assert.deepEqual(await inspect(doc, ...point), await inspect(fresh, ...point));
    assert.equal(original.input, head + tail);
    assert.equal(original.rootNode.hasChanges, false);
  });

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

for (const [feature, next, abort] of [
  ["keyword", "n", false],
  ["call", "()", true],
  ["newline", "\n", true],
]) {
  test(`a pending member followed by a ${feature} uses the current parse`, async (t) => {
    const { doc, mode } = await fixture(t, [python], "item.");
    const { started, release, signals } = holdFirstMember(t, mode);
    await insert(doc, 5, "i");
    await started;
    await insert(doc, 6, next);
    assert.equal(signals[0].aborted, abort);
    release();
    await doc.host.dispatch("settle", doc.data);
    const layer = pythonLayer(mode);
    assert.equal(layer.tree.input, "item.i" + next);
    assert.ok(!mode.parseDetails.get(layer.tree).verifiedEdit);
    assert.equal(layer.pendingMember, null);
    assert.equal(signals.length, 2);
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
