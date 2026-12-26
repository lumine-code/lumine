const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");

describe("Combined injection member limit registration", () => {
  let registry, grammar;
  const scope = "source.test.combined-member-limit";
  const point = () => ({
    type: "comment",
    combined: true,
    language: () => "html",
    content: (node) => node,
  });

  beforeEach(() => {
    registry = new GrammarRegistry({ config: lumine.config });
    const file = require.resolve("language-javascript/grammars/javascript.json");
    grammar = new TreeSitterGrammar(registry, file, {
      ...CSON.readFileSync(file),
      scopeName: scope,
      injectionNames: ["combined-member-limit-test"],
    });
  });

  afterEach(() => {
    grammar.deactivate();
    registry.clear();
  });

  it("rejects invalid limits before an unloaded grammar receives a stub", () => {
    for (const limit of [0, -1, 1.5, NaN, Infinity, "128", null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () => registry.addInjectionPoint(scope, { ...point(), combinedMaxMembers: limit }),
        (error) =>
          error instanceof TypeError &&
          error.message === "combinedMaxMembers must be a positive safe integer",
      );
      assert.equal(registry.treeSitterGrammarsById[scope], undefined);
    }
  });

  it("rejects invalid direct registrations without storing or emitting them", (t) => {
    const onAdded = t.mock.fn();
    const subscription = grammar.onDidAddInjectionPoint(onAdded);
    try {
      for (const limit of [0, -1, 1.5, NaN, Infinity, "128", null]) {
        assert.throws(
          () => grammar.addInjectionPoint({ ...point(), combinedMaxMembers: limit }),
          (error) =>
            error instanceof TypeError &&
            error.message === "combinedMaxMembers must be a positive safe integer",
        );
        assert.equal(grammar.injectionPointsByType.comment, undefined);
      }
      assert.equal(onAdded.mock.callCount(), 0);
    } finally {
      subscription.dispose();
    }
  });

  it("retains an explicit positive limit when a queued registration reaches a grammar", () => {
    const descriptor = { ...point(), combinedMaxMembers: 1 };
    const registration = registry.addInjectionPoint(scope, descriptor);
    registry.addGrammar(grammar);
    assert.deepEqual(grammar.injectionPointsByType.comment, [descriptor]);
    assert.equal(grammar.injectionPointsByType.comment[0].combinedMaxMembers, 1);
    registration.dispose();
    assert.equal(grammar.injectionPointsByType.comment, undefined);
  });

  it("accepts an omitted limit on a loaded grammar", () => {
    registry.addGrammar(grammar);
    const descriptor = point();
    const registration = registry.addInjectionPoint(scope, descriptor);
    assert.deepEqual(grammar.injectionPointsByType.comment, [descriptor]);
    registration.dispose();
    assert.equal(grammar.injectionPointsByType.comment, undefined);
  });
});
