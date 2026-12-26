"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const { grammarFixtures } = globalThis;
const python = require.resolve("language-python/grammars/python.json");

it("parses the same descriptor twice without replacing the editor's grammar", async (t) => {
  const [active] = await grammarFixtures.load("language-python");
  const first = await grammarFixtures.parse(t, python, "result = 1\n");
  const second = await grammarFixtures.parse(t, python, "result = 2\n");

  assert.notEqual(first.grammar, active);
  assert.notEqual(first.grammar, second.grammar);
  assert.notEqual(first.grammar.registry, second.grammar.registry);
  assert.equal(first.mode.tree.rootNode.text, "result = 1\n");
  assert.equal(second.mode.tree.rootNode.text, "result = 2\n");
  assert.equal(lumine.grammars.grammarForScopeName("source.python"), active);

  t.after(() => {
    for (const { buffer, grammar } of [first, second]) {
      assert.ok(buffer.isDestroyed());
      assert.deepEqual(grammar.registry.getGrammars(), []);
    }
  });
});

it("cleans up an isolated grammar when creating the language mode fails", async (t) => {
  const Registry = require("../../../../src/syntax/grammar-registry");
  let fixture;
  t.mock.method(Registry.prototype, "languageModeForGrammarAndBuffer", (grammar, buffer) => {
    fixture = { grammar, buffer };
    throw new Error("failed mode construction");
  });
  await assert.rejects(grammarFixtures.parse(t, python, "value"), /failed mode construction/);
  t.after(() => {
    assert.ok(fixture.buffer.isDestroyed());
    assert.deepEqual(fixture.grammar.registry.getGrammars(), []);
  });
});

it("loads and compiles the package's own grammars against their shipped parsers", async () => {
  const grammars = await grammarFixtures.load("language-json");
  assert.ok(grammars.some((grammar) => grammar.scopeName === "source.json"));
  assert.ok(grammars.every((grammar) => grammar.packageName === "language-json"));
  await grammarFixtures.compileQueries(grammars);
});

it("reports every invalid query with the owning grammar and query type", async (t) => {
  const { grammar } = await grammarFixtures.parse(t, python, "value = 1");
  const keys = Object.keys(grammar.queryPaths).filter((key) => key.endsWith("Query"));
  assert.ok(keys.length > 1);
  t.mock.method(grammar, "getQuery", async (key) => {
    throw new Error(`Invalid ${key}`);
  });
  await assert.rejects(grammarFixtures.compileQueries([grammar]), (error) => {
    assert.equal(error.actual.length, keys.length);
    for (const [index, key] of keys.entries()) {
      assert.ok(error.actual[index].includes(key));
      assert.ok(error.actual[index].includes("source.python"));
    }
    return true;
  });
});

it("opens a workspace editor for the requested grammar and rejects missing scopes", async (t) => {
  const editor = await grammarFixtures.open(t, "language-python", "source.python");
  editor.setText("print(1)");
  assert.equal(await editor.whenGrammarSettled(), true);
  assert.equal(editor.getGrammar().scopeName, "source.python");
  await assert.rejects(
    grammarFixtures.open(t, "language-python", "missing.scope"),
    /missing.scope/,
  );
  t.after(() => assert.ok(editor.isDestroyed()));
});
