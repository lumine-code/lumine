const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

// Compare the compact typing path with an unrestricted ownership scan. Both
// run against the same immutable parent and the same proposed text.
async function compareDiscovery(t, host, data, input) {
  const scopes = [];
  const members = [];
  const close = host.closeSession;
  t.mock.method(host, "closeSession", function (id) {
    const candidate = this.sessions.get(id);
    if (candidate?.parent && candidate.mode) {
      const layers = candidate.mode.getAllLanguageLayers();
      scopes.push(layers.map((layer) => layer.grammar.scopeName));
      members.push(
        layers.slice(1).map((layer) => layer.getCurrentRanges().map((range) => range.serialize())),
      );
    }
    return close.call(this, id);
  });
  const parent = host.sessions.get(data.session);
  const text = parent.buffer.getTextSnapshot();
  const tree = parent.mode.rootLanguageLayer.backgroundTree;
  const request = { ...data, ...input, inline: true, tabLength: 2 };
  const scoped = await host.dispatch("input-indent", { ...request, target: 2 });
  const full = await host.dispatch("prepared-indent", { ...request, target: 3 });
  assert.deepEqual(scoped.value, full.value);
  assert.equal(parent.buffer.getTextSnapshot(), text);
  assert.equal(parent.mode.rootLanguageLayer.backgroundTree, tree);
  assert.equal(host.sessions.size, 1);
  assert.equal(parent.forks.size, 0);
  assert.equal(scopes.length, 2);
  return { local: scopes[0], full: scopes[1], levels: scoped.value.levels, members };
}

test("Enter discovers only the requested script and its nested stylesheet", async (t) => {
  const block = "<script>\nconst styles = css`\n.example {\n  color: red;\n}\n`;\n</script>\n";
  const text = block.repeat(40);
  const { host, data } = await openSyntaxDocument({
    files: [
      "language-html/grammars/html.json",
      "language-javascript/grammars/javascript.json",
      "language-css/grammars/css.json",
    ],
    text,
  });
  t.after(() => host.close());
  const index = 20 * block.length + block.indexOf("{") + 1;
  const row = 20 * 7 + 3;
  const { local, full, levels, members } = await compareDiscovery(t, host, data, {
    changes: [{ startIndex: index, oldEndIndex: index, text: "\n" }],
    ranges: [[row, row]],
    options: {
      isPastedText: false,
      rowOptions: new Map([[row, { preserveLeadingWhitespace: true, skipBlankLines: false }]]),
    },
  });
  assert.deepEqual(levels, [[row, 1]]);
  assert.deepEqual(local, ["text.html.basic", "source.js", "source.css"]);
  assert.equal(full.length, 81);
  for (const ranges of members[0])
    assert.ok(members[1].some((other) => isDeepStrictEqual(other, ranges)));
});

test("separate input ranges retain their comparison rows across blank lines", async (t) => {
  const block = "<script>\nif (ready) {\n\n\n  act();\n}\n</script>\n";
  const text = block.repeat(30);
  const { host, data } = await openSyntaxDocument({
    files: ["language-html/grammars/html.json", "language-javascript/grammars/javascript.json"],
    text,
  });
  t.after(() => host.close());
  const changes = [0, 29].map((n, i) => {
    const index = n * block.length + block.indexOf("  act") + i;
    return { startIndex: index, oldEndIndex: index, text: "\n" };
  });
  const { local, full, levels } = await compareDiscovery(t, host, data, {
    changes,
    ranges: [
      [4, 4],
      [208, 208],
    ],
    options: { isPastedText: false },
  });
  assert.equal(levels.length, 2);
  assert.deepEqual(local, ["text.html.basic", "source.js", "source.js"]);
  assert.equal(full.length, 31);
});

test("an explicit comparison row can consult a distant injection", async (t) => {
  const text = "<script>\nif (ready) {\n}\n</script>\n".repeat(4) + "<div>text</div>";
  const { host, data } = await openSyntaxDocument({
    files: ["language-html/grammars/html.json", "language-javascript/grammars/javascript.json"],
    text,
  });
  t.after(() => host.close());
  const { local, full } = await compareDiscovery(t, host, data, {
    changes: [{ startIndex: text.length, oldEndIndex: text.length, text: "\n" }],
    ranges: [[17, 17]],
    options: { isPastedText: false, rowOptions: new Map([[17, { comparisonRow: 1 }]]) },
  });
  assert.deepEqual(local, full);
  assert.equal(full.length, 5);
});

test("input with a root range provider keeps complete ownership discovery", async (t) => {
  const text = "<script>\nif (ready) {\n}\n</script>\n".repeat(4);
  const { host, data } = await openSyntaxDocument({
    files: ["language-html/grammars/html.json", "language-javascript/grammars/javascript.json"],
    text,
  });
  t.after(() => host.close());
  const parent = host.sessions.get(data.session);
  host.grammars.setRootLanguageRanges(parent.buffer, {
    module: path.resolve(__dirname, "../../../spec/fixtures/input-root-ranges.js"),
    method: "all",
  });
  await parent.mode.atGrammarSettlement();
  const index = text.indexOf("{") + 1;
  const { local, full } = await compareDiscovery(t, host, data, {
    changes: [{ startIndex: index, oldEndIndex: index, text: "\n" }],
    ranges: [[2, 2]],
    options: { isPastedText: false },
  });
  assert.deepEqual(local, full);
  assert.equal(full.length, 5);
});

test("an enclosing tagged template retains content on both sides of a substitution", async (t) => {
  const text =
    "const a = css`.sample {\n  color: ${theme.color};\n  opacity: .8;\n}`;\n" +
    "css`.unrelated { color: red; }`;\n".repeat(8);
  const { host, data } = await openSyntaxDocument({
    files: ["language-javascript/grammars/javascript.json", "language-css/grammars/css.json"],
    text,
  });
  t.after(() => host.close());
  const index = text.indexOf("opacity");
  const { local, full, members } = await compareDiscovery(t, host, data, {
    changes: [{ startIndex: index, oldEndIndex: index, text: "\n" }],
    ranges: [[3, 3]],
    options: { isPastedText: false },
  });
  assert.equal(full.length, 10);
  assert.deepEqual(local, ["source.js", "source.css"]);
  assert.equal(members[0][0].length, 2);
  assert.deepEqual(members[0][0], members[1][0]);
});

test("input validates newly created fenced code against the proposed source", async (t) => {
  const text = "```python if ready: work()\n```\n\n" + "```python\npass\n```\n\n".repeat(4);
  const { host, data } = await openSyntaxDocument({
    files: ["language-gfm/grammars/gfm.json", "language-python/grammars/python.json"],
    text,
  });
  t.after(() => host.close());
  const changes = ["work()", "if ready"].map((fragment) => {
    const index = text.indexOf(fragment);
    return { startIndex: index, oldEndIndex: index, text: "\n" };
  });
  const { local, full, levels } = await compareDiscovery(t, host, data, {
    changes,
    ranges: [[1, 2]],
    options: {
      isPastedText: false,
      rowOptions: new Map(
        [1, 2].map((row) => [row, { preserveLeadingWhitespace: true, skipBlankLines: false }]),
      ),
    },
  });
  assert.deepEqual(levels, [
    [1, 0],
    [2, 1],
  ]);
  assert.deepEqual(local, ["source.gfm", "source.python"]);
  assert.equal(full.length, 6);
});

test("combined injections retain distant members during input ownership discovery", async (t) => {
  const text =
    "const a = css`.sample {\n`;\n" +
    "const unrelated = 0;\n".repeat(50) +
    "const b = css`\n  color: red;\n}`;";
  const { host, data } = await openSyntaxDocument({
    files: ["language-javascript/grammars/javascript.json", "language-css/grammars/css.json"],
    text,
  });
  t.after(() => host.close());
  const grammar = host.grammars.grammarForScopeName("source.js");
  grammar.inputEditPolicy = null;
  await grammar.setQueryForTest(
    "injectionsQuery",
    `
    ((call_expression function: (identifier) @_tag
      arguments: (template_string (string_fragment) @injection.content)) @injection.owner
      (#eq? @_tag "css")
      (#set! injection.language "css")
      (#set! injection.combined true))
  `,
  );
  await host.dispatch("settle", data);
  const index = text.indexOf("red;") + 4;
  const { members, levels } = await compareDiscovery(t, host, data, {
    changes: [{ startIndex: index, oldEndIndex: index, text: "\n" }],
    ranges: [[54, 54]],
    options: {
      isPastedText: false,
      rowOptions: new Map([[54, { preserveLeadingWhitespace: true, skipBlankLines: false }]]),
    },
  });
  assert.deepEqual(levels, [[54, 1]]);
  assert.deepEqual(members[0], members[1]);
  assert.equal(members[0][0].length, 2);
});
