const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../src/syntax/grammar-registry");
const TreeSitterGrammar = require("../../../src/syntax/tree-sitter/grammar");

describe("Injection registration lifecycle", () => {
  let registry, grammars;
  const scope = "source.test.injection-lifecycle";
  const point = { type: "comment", language: () => "html", content: (node) => node };

  function addGrammar() {
    const file = require.resolve("language-javascript/grammars/javascript.json");
    const grammar = new TreeSitterGrammar(registry, file, {
      ...CSON.readFileSync(file),
      scopeName: scope,
      injectionNames: ["injection-lifecycle-test"],
    });
    grammars.push(grammar);
    registry.addGrammar(grammar);
    return grammar;
  }

  beforeEach(() => {
    registry = new GrammarRegistry({ config: lumine.config });
    grammars = [];
  });

  afterEach(() => {
    for (const grammar of grammars) grammar.deactivate();
    registry.clear();
  });

  it("removes an owned injection from a grammar removed before its provider disposes", () => {
    const grammar = addGrammar();
    const registration = registry.addInjectionPoint(scope, point);
    registry.removeGrammar(grammar);
    registration.dispose();
    assert.equal(grammar.injectionPointsByType.comment, undefined);
    registry.addGrammar(grammar);
    const next = registry.addInjectionPoint(scope, point);
    assert.deepEqual(grammar.injectionPointsByType.comment, [point]);
    next.dispose();
    assert.equal(grammar.injectionPointsByType.comment, undefined);
  });

  it("also cleans the grammar that received a registration initially stored on a stub", () => {
    const registration = registry.addInjectionPoint(scope, point);
    const grammar = addGrammar();
    assert.deepEqual(grammar.injectionPointsByType.comment, [point]);
    registry.removeGrammar(grammar);
    registration.dispose();
    assert.equal(grammar.injectionPointsByType.comment, undefined);
  });

  it("cleans both the captured grammar and a current replacement carrying the same injection", () => {
    const original = addGrammar();
    const registration = registry.addInjectionPoint(scope, point);
    const replacement = addGrammar();
    replacement.addInjectionPoint(point);
    registration.dispose();
    assert.equal(original.injectionPointsByType.comment, undefined);
    assert.equal(replacement.injectionPointsByType.comment, undefined);
  });

  it("does not remove unrelated injections from the replacement grammar", () => {
    const original = addGrammar();
    const registration = registry.addInjectionPoint(scope, point);
    const replacement = addGrammar();
    const other = { ...point };
    replacement.addInjectionPoint(other);
    registration.dispose();
    assert.equal(original.injectionPointsByType.comment, undefined);
    assert.deepEqual(replacement.injectionPointsByType.comment, [other]);
  });
});
