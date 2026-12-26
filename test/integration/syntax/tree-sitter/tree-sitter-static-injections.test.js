const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");

describe("Tree-sitter static injections", () => {
  let registry, grammars, buffers, root;
  const callQuery = `
    (call
      function: (identifier) @injection.language
      arguments: (argument_list (integer) @injection.content)) @injection.owner
  `;

  function grammar(scopeName, injectionNames = [], options = {}) {
    const file = require.resolve("language-python/grammars/python.json");
    const config = CSON.readFileSync(file);
    const result = new TreeSitterGrammar(registry, file, {
      ...config,
      ...options,
      scopeName,
      injectionNames,
      treeSitter: { grammar: config.treeSitter.grammar },
    });
    grammars.push(result);
    registry.addGrammar(result);
    return result;
  }

  async function start(text, options = {}) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar: root,
      config: lumine.config,
      grammars: registry,
      ...options,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    await mode.atGrammarSettlement();
    return { buffer, mode };
  }

  function layers(mode) {
    return mode.getAllInjectionLayers().filter((layer) => layer.depth === 1);
  }

  function contents(layer) {
    return layer.getCurrentRanges().map((range) => layer.buffer.getTextInRange(range));
  }

  async function replace(buffer, mode, from, to) {
    const range = buffer.findSync(from);
    if (!range) throw new Error(`Missing text: ${from}`);
    buffer.setTextInRange(range, to);
    await mode.atTransactionEnd();
    await mode.atGrammarSettlement();
  }

  beforeEach(async () => {
    registry = new GrammarRegistry({ config: lumine.config });
    grammars = [];
    buffers = [];
    root = grammar("source.static-root");
    grammar("source.static-one", ["one"]);
    grammar("source.static-two", ["two"]);
    await root.setQueryForTest("injectionsQuery", callQuery);
  });

  afterEach(() => {
    for (const buffer of buffers) buffer.destroy();
    for (const item of grammars) item.deactivate();
    registry.clear();
  });

  it("invalidates semantic snapshot tokens when injection topology changes without an edit", async () => {
    const { buffer, mode } = await start("10");
    const rootTree = mode.tree;
    const revision = buffer.getTextRevision();
    const before = buffer.getSyntaxSnapshotToken();
    const injection = { type: "integer", language: () => "one", content: (node) => node };

    root.addInjectionPoint(injection);
    await mode.atGrammarSettlement();
    assert.equal(layers(mode).length, 1);
    assert.equal(mode.tree, rootTree);
    const added = buffer.getSyntaxSnapshotToken();
    assert.notEqual(added, before);

    root.removeInjectionPoint(injection);
    await mode.atGrammarSettlement();
    assert.equal(layers(mode).length, 0);
    assert.equal(mode.tree, rootTree);
    assert.equal(buffer.getTextRevision(), revision);
    assert.notEqual(buffer.getSyntaxSnapshotToken(), added);
  });

  it("loads static injections for the first parse and groups one owner's fragments", async () => {
    const { mode } = await start("one(10, 20)\ntwo(30)");
    assert.deepEqual(
      layers(mode).map((layer) => layer.grammar.scopeName),
      ["source.static-one", "source.static-two"],
    );
    assert.deepEqual(layers(mode).map(contents), [["10", "20"], ["30"]]);
  });

  it("uses a target's declarative content filter without creating empty annotation layers", async () => {
    const target = grammar("source.static-filter", ["filtered"], {
      injectionContentRegex: ["20", "30"],
    });
    const { mode } = await start("filtered(10)\nfiltered(20)\nfiltered(30)");
    assert.equal(
      target.injectionContentRegex.every((expression) => expression instanceof RegExp),
      true,
    );
    assert.deepEqual(layers(mode).map(contents), [["20"], ["30"]]);
  });

  it("preserves numeric backreferences within each content-filter alternative", async () => {
    grammar("source.static-filter", ["filtered"], {
      injectionContentRegex: ["^(x)$", "(10)\\1"],
    });
    const { mode } = await start("filtered(1010)\nfiltered(10)");
    assert.deepEqual(layers(mode).map(contents), [["1010"]]);
  });

  it("tests the owner envelope so a multi-fragment rule never loses its eligibility context", async () => {
    grammar("source.static-filter", ["filtered"], { injectionContentRegex: "filtered" });
    const { mode } = await start("filtered(10, 20)");
    assert.deepEqual(layers(mode).map(contents), [["10", "20"]]);
  });

  it("keeps explicit JavaScript injections valid independently of the static target filter", async () => {
    grammar("source.static-filter", ["filtered"], { injectionContentRegex: "NEVER" });
    root.addInjectionPoint({
      type: "integer",
      language: () => "filtered",
      content: (node) => node,
    });
    const { mode } = await start("filtered(10)");
    assert.deepEqual(layers(mode).map(contents), [["10"]]);
  });

  it("reconsiders a filtered owner when a target grammar is replaced", async () => {
    grammar("source.static-filter", ["filtered"], { injectionContentRegex: "NEVER" });
    const { mode } = await start("filtered(10)");
    assert.equal(layers(mode).length, 0);
    const replacement = grammar("source.static-filter", ["filtered"], {
      injectionContentRegex: "10",
    });
    mode.updateInjectionsForGrammar(replacement);
    await mode.atGrammarSettlement();
    assert.deepEqual(layers(mode).map(contents), [["10"]]);
  });

  it("removes and restores static layers when their target grammar disappears and returns", async () => {
    const target = grammar("source.static-filter", ["filtered"], {
      injectionContentRegex: "10",
    });
    const { mode } = await start("filtered(10)");
    assert.equal(layers(mode).length, 1);
    registry.removeGrammar(target);
    mode.repopulateInjections();
    await mode.atGrammarSettlement();
    assert.equal(layers(mode).length, 0);
    registry.addGrammar(target);
    mode.updateInjectionsForGrammar(target);
    await mode.atGrammarSettlement();
    assert.deepEqual(layers(mode).map(contents), [["10"]]);
  });

  it("invalidates a yielded plan before a removed target can create a child layer", async (t) => {
    let resume;
    const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
    t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile", function () {
      if (!resume)
        return new Promise((resolve) => {
          resume = resolve;
        });
      return realYield.call(this);
    });
    const pending = start("one(10)\none(20)", { injectionReconcileChunkSize: 1 });
    while (!resume) await new Promise((resolve) => setTimeout(resolve, 0));
    const mode = buffers[0].getLanguageMode();
    const removed = registry.grammarForScopeName("source.static-one");
    registry.removeGrammar(removed);
    removed.deactivate();
    mode.repopulateInjections();
    resume();
    await pending;
    assert.equal(layers(mode).length, 0);
  });

  it("rejects malformed target content filters with the descriptor path", () => {
    for (const value of ["", [], ["ok", ""], 42, "["]) {
      assert.throws(() => grammar("source.invalid-filter", [], { injectionContentRegex: value }), {
        message: /injectionContentRegex/,
      });
    }
  });

  it("reports an invalid static query while keeping parsing and dynamic injections available", async (t) => {
    root.uncacheQuery("injectionsQuery");
    root.injectionsQuery = "(integer) @injection.content";
    const report = t.mock.method(root, "reportQueryError", () => {});
    root.addInjectionPoint({ type: "integer", language: () => "one", content: (node) => node });
    const { mode } = await start("value = 10");
    assert.equal(mode.tree.rootNode.hasError, false);
    assert.notEqual(report.mock.callCount(), 0);
    assert.deepEqual(layers(mode).map(contents), [["10"]]);
  });

  it("validates the injection contract when validating the current buffer's queries", async () => {
    const { mode } = await start("one(10)");
    root.injectionsQuery =
      '((integer) @injection.owner @injection.content (#set! injection.language "one") (#set! injection.unknown "true"))';
    const failures = mode.validateGrammarQueries();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].queryType, "injectionsQuery");
    assert.ok(failures[0].message.includes("unknown property injection.unknown"));
  });

  it("changes the language when its control capture outside the content is edited", async () => {
    const { buffer, mode } = await start("one(10)");
    const old = layers(mode)[0];
    await replace(buffer, mode, "one", "two");
    assert.equal(old.destroyed, true);
    assert.equal(layers(mode).length, 1);
    assert.equal(layers(mode)[0].grammar.scopeName, "source.static-two");
    assert.deepEqual(contents(layers(mode)[0]), ["10"]);
    await replace(buffer, mode, "two", "missing");
    assert.equal(layers(mode).length, 0);
  });

  it("reuses untouched layers and their stable pattern descriptors", async () => {
    const { buffer, mode } = await start("prefix = 0\none(10)\ntwo(20)");
    const before = layers(mode);
    const descriptors = before.map((layer) => layer.injectionPoint);
    await replace(buffer, mode, "10", "11");
    assert.deepEqual(layers(mode), before);
    assert.deepEqual(
      layers(mode).map((layer) => layer.injectionPoint),
      descriptors,
    );
    await replace(buffer, mode, "prefix", "longer_prefix");
    assert.deepEqual(layers(mode), before);
    assert.deepEqual(layers(mode).map(contents), [["11"], ["20"]]);
  });

  it("keeps static rules additive with dynamic rules having identical owners", async () => {
    const dynamic = {
      type: "call",
      language: () => "two",
      content: (node) => node.childForFieldName("arguments").descendantsOfType("integer"),
    };
    root.addInjectionPoint(dynamic);
    const { buffer, mode } = await start("one(10)");
    assert.equal(layers(mode).length, 2);
    const before = layers(mode);
    await replace(buffer, mode, "10", "11");
    assert.deepEqual(layers(mode), before);
    root.removeInjectionPoint(dynamic);
    await mode.atGrammarSettlement();
    assert.equal(layers(mode).length, 1);
    assert.equal(layers(mode)[0].grammar.scopeName, "source.static-one");
  });

  it("repopulates injections and invalidates old descriptors on query reload", async () => {
    const { mode } = await start("one(10)");
    const old = layers(mode)[0];
    await root.setQueryForTest(
      "injectionsQuery",
      `
      ((call arguments: (argument_list (integer) @injection.content)) @injection.owner
       (#set! injection.language "two"))
    `,
    );
    await mode.atGrammarSettlement();
    assert.equal(old.destroyed, true);
    assert.deepEqual(
      layers(mode).map((layer) => layer.grammar.scopeName),
      ["source.static-two"],
    );
    await root.setQueryForTest("injectionsQuery", "; empty");
    await mode.atGrammarSettlement();
    assert.equal(layers(mode).length, 0);
  });

  it("discovers a previously unavailable captured language when its grammar arrives", async () => {
    const { mode } = await start("later(10)");
    assert.equal(layers(mode).length, 0);
    mode.updateInjectionsForGrammar(grammar("source.static-later", ["later"]));
    await mode.atGrammarSettlement();
    assert.deepEqual(
      layers(mode).map((layer) => layer.grammar.scopeName),
      ["source.static-later"],
    );
  });

  it("skips a fixed query until its target alias is registered", async (t) => {
    await root.setQueryForTest(
      "injectionsQuery",
      `
      ((call arguments: (argument_list (integer) @injection.content)) @injection.owner
       (#set! injection.language "  LaTe-AlIaS  "))
      `,
    );
    const query = await root.getQuery("injectionsQuery");
    const matches = t.mock.method(query, "matches");
    const { buffer, mode } = await start("call(10, 20)");
    await replace(buffer, mode, "20", "21");
    assert.equal(matches.mock.callCount(), 0);
    assert.equal(layers(mode).length, 0);

    const target = grammar("source.static-later", ["late-alias"]);
    mode.updateInjectionsForGrammar(target);
    await mode.atGrammarSettlement();
    assert.notEqual(matches.mock.callCount(), 0);
    assert.deepEqual(
      layers(mode).map((layer) => layer.grammar),
      [target],
    );
    assert.deepEqual(layers(mode).map(contents), [["10", "21"]]);

    matches.mock.resetCalls();
    registry.removeGrammar(target);
    mode.repopulateInjections();
    await mode.atGrammarSettlement();
    assert.equal(matches.mock.callCount(), 0);
    assert.equal(layers(mode).length, 0);

    registry.addGrammar(target);
    mode.updateInjectionsForGrammar(target);
    await mode.atGrammarSettlement();
    assert.deepEqual(layers(mode).map(contents), [["10", "21"]]);
  });

  it("still scans a query mixing an unavailable fixed target and a language capture", async () => {
    await root.setQueryForTest(
      "injectionsQuery",
      `
      ((integer) @injection.owner @injection.content (#set! injection.language "missing"))
      ${callQuery}
      `,
    );
    const { mode } = await start("one(10)");
    assert.deepEqual(
      layers(mode).map((layer) => layer.grammar.scopeName),
      ["source.static-one"],
    );
    assert.deepEqual(layers(mode).map(contents), [["10"]]);
  });

  it("bounds combined layers and reuses untouched groups on local edits", async () => {
    await root.setQueryForTest(
      "injectionsQuery",
      `
      ((integer) @injection.owner @injection.content
       (#set! injection.language "one")
       (#set! injection.combined)
       (#set! injection.combined-max-members "2")
       (#set! injection.language-scope "none"))
    `,
    );
    const { buffer, mode } = await start("a = 10\nb = 20\nc = 30\nd = 40\ne = 50");
    const before = layers(mode);
    assert.equal(before.length, 3);
    assert.deepEqual(before.map(contents), [["10", "20"], ["30", "40"], ["50"]]);
    await replace(buffer, mode, "30", "31");
    assert.deepEqual(layers(mode), before);
    assert.deepEqual(layers(mode).map(contents), [["10", "20"], ["31", "40"], ["50"]]);
    assert.equal(
      layers(mode).every((layer) => layer.languageScope === null),
      true,
    );
  });

  it("merges matches crossing chunk boundaries without losing or repeating content", async () => {
    const { mode } = await start("one(10, 20, 30, 40, 50, 60)", {
      injectionCandidateChunkCodeUnits: 8,
      injectionReconcileChunkSize: 1,
    });
    assert.equal(layers(mode).length, 1);
    assert.deepEqual(contents(layers(mode)[0]), ["10", "20", "30", "40", "50", "60"]);
  });

  it("shares the compiled query while retained handles outlive destroyed buffers", async (t) => {
    const query = await root.getQuery("injectionsQuery");
    const compile = t.mock.method(root, "_createQuery");
    const first = await start("one(10)");
    const second = await start("one(20)");
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(first.mode.rootLanguageLayer.queries.injectionsQuery, query);
    assert.equal(second.mode.rootLanguageLayer.queries.injectionsQuery, query);
    const retained = first.mode.tree;
    const captures = query.captures(retained.rootNode).map((capture) => capture.node.text);
    first.buffer.destroy();
    second.buffer.destroy();
    assert.deepEqual(
      query.captures(retained.rootNode).map((capture) => capture.node.text),
      captures,
    );
    assert.equal(root.queryCache.get("injectionsQuery"), query);
  });

  it("cancels a yielded static scan after its buffer is destroyed", async (t) => {
    let resume;
    t.mock.method(
      TreeSitterLanguageMode.prototype,
      "_yieldForInjectionCandidateScan",
      () =>
        new Promise((resolve) => {
          resume = resolve;
        }),
    );
    const pending = start("one(10, 20, 30)", { injectionCandidateChunkCodeUnits: 4 });
    while (!resume) await new Promise((resolve) => setTimeout(resolve, 0));
    buffers[0].destroy();
    resume();
    const { mode } = await pending;
    assert.equal(mode.destroyed, true);
    assert.equal(layers(mode).length, 0);
  });
});
