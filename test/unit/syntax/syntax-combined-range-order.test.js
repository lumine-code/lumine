const { test } = require("node:test");
const assert = require("node:assert/strict");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

async function setup(t, text) {
  const { host, data } = await openSyntaxDocument({
    text,
    files: ["language-javascript/grammars/javascript.json", "language-regex/grammars/regex.json"],
  });
  const { mode, buffer } = host.sessions.get(data.session);
  const registration = host.grammars.addInjectionPoint("source.js", {
    type: "regex",
    language: "regex",
    content: (node) => node.childForFieldName("pattern"),
    combined: true,
  });
  t.after(() => {
    registration.dispose();
    host.close();
  });
  await mode.atGrammarSettlement();
  buffer.clearUndoStack();
  const regex = () => {
    const layers = mode
      .getAllInjectionLayers()
      .filter((l) => l.grammar.scopeName === "source.regexp");
    assert.equal(layers.length, 1);
    return layers[0];
  };
  const state = () => {
    const layer = regex();
    const ranges = layer.tree.getIncludedRanges();
    assert.deepEqual(layer.currentParserRanges(), ranges);
    assert.deepEqual(layer.lastIncludedRanges, ranges);
    assert.equal(layer.includedRangesAreCurrent, true);
    const snapshot = mode.captureSyntaxSnapshot();
    const member = snapshot.layers.find((item) => item.grammar === layer.grammar);
    assert.deepEqual(
      member.ranges,
      ranges.map(({ startIndex, endIndex }) => ({ startIndex, endIndex })),
    );
    return { ranges, syntax: layer.tree.rootNode.toString(), text: layer.tree.rootNode.text };
  };
  return { mode, buffer, regex, state };
}

test("recreating the first member preserves source order when the range cache is rebuilt", async (t) => {
  const source = "const a = /aa/;\nconst b = /bb/;\n";
  const { mode, buffer, regex, state } = await setup(t, source);
  const original = state();
  assert.equal(original.ranges.length, 2);
  const layer = regex();
  const second = layer.currentRangesLayer.getMarkers()[1];
  buffer.insert([0, 10], "/");
  await mode.atGrammarSettlement();
  assert.equal(state().ranges.length, 1);
  assert.ok(buffer.undo());
  await mode.atGrammarSettlement();
  assert.ok(regex() === layer, "Undo replaced the combined parser");
  assert.ok(
    layer.currentRangesLayer.getMarkers()[0] === second,
    "The later member should still be first in marker insertion order",
  );
  assert.deepEqual(state(), original);
  const ordered = layer.getCurrentRanges().map((range) => range.serialize());
  layer.currentRangesCache = undefined;
  assert.deepEqual(
    layer.getCurrentRanges().map((range) => range.serialize()),
    ordered,
  );
  assert.ok(layer.containsPoint(ordered[0][0]));
});

test("a shifted combined parser, its markers and its saved snapshot agree after undo and redo", async (t) => {
  const source = "const a = /aa/;\nconst b = /bb/;\n";
  const { mode, buffer, state } = await setup(t, source);
  const original = state();
  buffer.insert([0, 10], "/");
  await mode.atGrammarSettlement();
  assert.ok(buffer.undo());
  await mode.atGrammarSettlement();
  buffer.insert([0, 6], "\r\n", { normalizeLineEndings: false });
  await mode.atGrammarSettlement();
  const fresh = await setup(t, buffer.getText());
  assert.deepEqual(state(), fresh.state());
  assert.ok(buffer.undo());
  await mode.atGrammarSettlement();
  assert.deepEqual(state(), original);
  assert.ok(buffer.redo());
  await mode.atGrammarSettlement();
  assert.deepEqual(state(), fresh.state());
});
