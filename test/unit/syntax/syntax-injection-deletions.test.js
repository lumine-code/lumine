const { test } = require("node:test");
const assert = require("node:assert/strict");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

function embedded(mode) {
  return mode
    .getAllInjectionLayers()
    .map((layer) => ({
      scope: layer.grammar.scopeName,
      owner: layer.getExtent().serialize(),
      ranges: layer.tree.getIncludedRanges(),
      tree: layer.tree.rootNode.toString(),
      text: layer.tree.rootNode.text,
    }))
    .sort((a, b) => a.owner[0][0] - b.owner[0][0] || a.scope.localeCompare(b.scope));
}

for (const fixture of [
  {
    name: "CSS in an HTML script",
    languages: ["html", "javascript", "css"],
    scope: "source.css",
    text: "<script>\r\nconst style = css`.sample { color: red; }`;\r\n</script>\r\n",
    anchor: "`.sample",
    insert: "x",
  },
  {
    name: "Python in a Markdown fence",
    languages: ["gfm", "python"],
    scope: "source.python",
    text: "Heading 🦉\n\n```python\nif ready: work()\n```\n",
    anchor: "python",
    insert: "css",
  },
]) {
  test(`deleting part of a language name restores ${fixture.name} exactly as a fresh parse`, async (t) => {
    const { text, anchor, insert, scope, languages } = fixture;
    const files = languages.map((name) => `language-${name}/grammars/${name}.json`);
    const index = text.indexOf(anchor);
    const changed = text.slice(0, index) + insert + text.slice(index);
    const { host, data } = await openSyntaxDocument({ text, files });
    t.after(() => host.close());
    const { mode, buffer } = host.sessions.get(data.session);
    const expected = embedded(mode);
    assert.ok(expected.some((layer) => layer.scope === scope));
    buffer.clearUndoStack();
    buffer.insert(buffer.positionForCharacterIndex(index), insert);
    await mode.atGrammarSettlement();
    assert.equal(buffer.getText(), changed);
    assert.ok(!embedded(mode).some((layer) => layer.scope === scope));
    assert.ok(buffer.undo());
    await mode.atGrammarSettlement();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(embedded(mode), expected);
    assert.ok(buffer.redo());
    await mode.atGrammarSettlement();
    assert.ok(!embedded(mode).some((layer) => layer.scope === scope));

    // The worker mirror also receives deletions without any local undo stack.
    const copy = await openSyntaxDocument({ text: changed, files });
    t.after(() => copy.host.close());
    await copy.host.dispatch("edit", {
      ...copy.data,
      beforeRevision: copy.data.revision,
      revision: copy.data.revision + 1,
      changes: [{ startIndex: index, oldEndIndex: index + insert.length, text: "" }],
    });
    await copy.host.dispatch("settle", { ...copy.data, revision: copy.data.revision + 1 });
    assert.deepEqual(embedded(copy.host.sessions.get(copy.data.session).mode), expected);
  });
}
