const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const ScopeResolver = require("../../../../src/syntax/scopes/scope-resolver");
const { Range } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  scm,
  javascript,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
describe("query reload lifecycle", () => {
  let grammar;
  async function buildLanguageLayer() {
    grammar = createGrammar(javascript);
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    return languageMode.rootLanguageLayer;
  }

  it("unsubscribes a destroyed layer from grammar query changes", async (t) => {
    const layer = await buildLanguageLayer();
    t.mock.method(layer, "reloadGrammarQuery", async () => undefined);

    layer.destroy();
    grammar.emitter.emit("did-change-query", { queryType: "highlightsQuery" });

    assert.equal(layer.reloadGrammarQuery.mock.callCount(), 0);
  });

  it("serializes distinct query reloads without dropping either one", async (t) => {
    const layer = await buildLanguageLayer();
    let releaseFirstReload;
    t.mock.method(layer, "reloadGrammarQuery", (queryType) => {
      if (queryType === "highlightsQuery") {
        return new Promise((resolve) => {
          releaseFirstReload = resolve;
        });
      }
      return Promise.resolve();
    });

    grammar.emitter.emit("did-change-query", { queryType: "highlightsQuery" });
    grammar.emitter.emit("did-change-query", { queryType: "foldsQuery" });
    assert.deepEqual(globalThis.callArgs(layer.reloadGrammarQuery), [["highlightsQuery"]]);

    releaseFirstReload();
    await layer.queryReloadPromise;

    assert.deepEqual(globalThis.callArgs(layer.reloadGrammarQuery), [
      ["highlightsQuery"],
      ["foldsQuery"],
    ]);
  });

  it("recovers a query that was unavailable when the layer loaded", async () => {
    const layer = await buildLanguageLayer();
    delete layer.queries.foldsQuery;

    await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
    await layer.queryReloadPromise;

    assert.notEqual(layer.queries.foldsQuery, undefined);
  });

  it("replaces the cached query while retained native query handles stay usable", async () => {
    const layer = await buildLanguageLayer();
    const oldQuery = layer.queries.highlightsQuery;
    const root = layer.tree.rootNode;
    const captures = oldQuery.captures(root).map((capture) => capture.name);

    await grammar.setQueryForTest("highlightsQuery", "(identifier) @constant");
    await layer.queryReloadPromise;

    assert.notEqual(layer.queries.highlightsQuery, oldQuery);
    assert.deepEqual(
      oldQuery.captures(root).map((capture) => capture.name),
      captures,
    );
  });
});

describe("query capture groups", () => {
  async function buildChunkedMode(source, query) {
    const grammar = createGrammar(javascript);
    await grammar.setQueryForTest("tagsQuery", query);
    buffer.setText(source);
    const languageMode = attachLanguageMode(buffer, grammar, {
      queryCaptureChunkRows: 1,
      queryCaptureChunkCodeUnits: 20,
    });
    await languageMode.ready;
    return languageMode;
  }

  it("returns resolved captures without exposing language layers", async (t) => {
    const grammar = createGrammar(javascript);
    await grammar.setQueryForTest("tagsQuery", "(identifier) @name");
    buffer.setText("const alpha = beta;");
    const languageMode = attachLanguageMode(buffer, grammar);

    assert.equal(languageMode.hasQuery("tagsQuery"), true);
    await languageMode.atGrammarSettlement();
    const paintResolver = languageMode.rootLanguageLayer.scopeResolver;
    const paintBoundaries = [...paintResolver.boundaries];
    t.mock.method(paintResolver, "reset");
    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

    assert.equal(groups.length, 1);
    assert.equal(groups[0].grammar, grammar);
    assert.deepEqual(
      groups[0].captures.map((capture) => capture.node.text),
      ["alpha", "beta"],
    );
    assert.deepEqual([...paintResolver.boundaries], paintBoundaries);
    assert.equal(paintResolver.reset.mock.callCount(), 0);
  });

  it("returns separate capture groups for root and injected grammars", async () => {
    const rootGrammar = createGrammar(javascript);
    const injectedGrammar = createGrammar(html, {
      injectionNames: ["capture-html"],
    });

    await rootGrammar.setQueryForTest("tagsQuery", "(identifier) @root.name");
    await injectedGrammar.setQueryForTest("tagsQuery", "(text) @injected.name");
    rootGrammar.addInjectionPoint({
      type: "identifier",
      language: () => "capture-html",
      content: (node) => node,
      includeChildren: true,
      languageScope: null,
    });
    const registration = lumine.grammars.addGrammar(injectedGrammar);
    buffer.setText("const alpha = beta;");

    try {
      const languageMode = attachLanguageMode(buffer, rootGrammar);
      const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

      const rootGroup = groups.find(({ grammar: groupGrammar }) => groupGrammar === rootGrammar);
      const injectedGroups = groups.filter(
        ({ grammar: groupGrammar }) => groupGrammar === injectedGrammar,
      );
      assert.deepEqual(
        rootGroup.captures.map(({ node }) => node.text),
        ["alpha", "beta"],
      );
      assert.equal(injectedGroups.length, 2);
      assert.deepEqual(
        injectedGroups.flatMap(({ captures }) => captures.map(({ node }) => node.text)),
        ["alpha", "beta"],
      );
    } finally {
      buffer.setLanguageMode(null);
      registration.dispose();
      injectedGrammar.deactivate();
    }
  });

  it("yields without changing capture order, duplicates, predicates, or enclosing captures", async (t) => {
    const languageMode = await buildChunkedMode(
      'function alpha() {\r\n  const beta = "zażółć🙂";\r\n  return gamma;\r\n}\r\nconst delta = epsilon;',
      scm`
          (program) @container
          (function_declaration name: (identifier) @name) @definition.function
          (identifier) @name @name
          ((identifier) @ignored (#set! capture.shy true))
          (string) @string
        `,
    );
    const layer = languageMode.rootLanguageLayer;
    const resolver = new ScopeResolver(layer, layer.scopeResolver.idForScope);
    const extent = layer.getExtent();
    await layer.ensureQuery("tagsQuery");
    const expected = layer.queries.tagsQuery
      .captures(layer.tree.rootNode, {
        startPosition: extent.start,
        endPosition: extent.end,
      })
      .filter((capture) => resolver.store(capture, { boundaries: false }));
    resolver.destroy();
    const yieldScan = languageMode._yieldForQueryCaptureScan.bind(languageMode);
    t.mock.method(languageMode, "_yieldForQueryCaptureScan", () => {
      layer.scopeResolver.reset();
      return yieldScan();
    });
    const describeCapture = (capture) => [
      capture.name,
      capture.patternIndex,
      capture.node.id,
      capture.node.startIndex,
      capture.node.endIndex,
    ];

    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

    assert.notEqual(languageMode._yieldForQueryCaptureScan.mock.callCount(), 0);
    assert.deepEqual(groups[0].captures.map(describeCapture), expected.map(describeCapture));
    assert.equal(groups[0].captures.filter(({ name }) => name === "container").length, 1);
    assert.ok(groups[0].captures.filter(({ name }) => name === "name").length > 5);
  });

  it("stops a yielded query when its cancellation signal is aborted", async (t) => {
    const languageMode = await buildChunkedMode(
      "const alpha = beta;\nconst gamma = delta;",
      "(identifier) @name",
    );
    const controller = new AbortController();
    await languageMode.rootLanguageLayer.ensureQuery("tagsQuery");
    t.mock.method(languageMode, "_yieldForQueryCaptureScan", () => {
      controller.abort();
      return Promise.resolve();
    });
    const captures = t.mock.method(languageMode.rootLanguageLayer.queries.tagsQuery, "captures");

    const groups = await languageMode.getQueryCaptureGroups("tagsQuery", {
      signal: controller.signal,
    });

    assert.deepEqual(groups, []);
    assert.equal(captures.mock.callCount(), 1);
  });

  it("keeps a later name capture in its own window when its enclosing definition spans the header", async () => {
    const languageMode = await buildChunkedMode(
      `function${"\n".repeat(250)}alpha() {\n  return beta;\n}`,
      "(function_declaration name: (identifier) @name) @definition.function\n(identifier) @variable",
    );
    const layer = languageMode.rootLanguageLayer;
    await layer.ensureQuery("tagsQuery");
    const expected = layer.queries.tagsQuery
      .captures(layer.tree.rootNode)
      .map((capture) => [capture.name, capture.node.startIndex, capture.node.endIndex]);

    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

    assert.deepEqual(
      groups[0].captures.map((capture) => [
        capture.name,
        capture.node.startIndex,
        capture.node.endIndex,
      ]),
      expected,
    );
    assert.equal(groups[0].captures.filter(({ name }) => name === "name").length, 1);
  });

  it("abandons captures from a tree edited between batches", async (t) => {
    const languageMode = await buildChunkedMode(
      "const alpha = beta;\nconst gamma = delta;",
      "(identifier) @name",
    );
    t.mock.method(languageMode, "_yieldForQueryCaptureScan", () => {
      buffer.insert(buffer.getEndPosition(), " x");
      return Promise.resolve();
    });

    assert.deepEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []);
    await languageMode.atTransactionEnd();
  });

  it("abandons a replaced query before calling its released Wasm handle", async (t) => {
    const languageMode = await buildChunkedMode(
      "const alpha = beta;\nconst gamma = delta;",
      "(identifier) @name",
    );
    const layer = languageMode.rootLanguageLayer;
    await layer.ensureQuery("tagsQuery");
    const oldQuery = layer.queries.tagsQuery;
    const captures = t.mock.method(oldQuery, "captures");
    t.mock.method(languageMode, "_yieldForQueryCaptureScan", async () => {
      await languageMode.grammar.setQueryForTest("tagsQuery", "(identifier) @replacement");
      await layer.queryReloadPromise;
    });

    assert.deepEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []);
    assert.equal(captures.mock.callCount(), 1);
  });

  it("stops safely when its language mode is destroyed between batches", async (t) => {
    const languageMode = await buildChunkedMode(
      "const alpha = beta;\nconst gamma = delta;",
      "(identifier) @name",
    );
    t.mock.method(languageMode, "_yieldForQueryCaptureScan", () => {
      languageMode.destroy();
      return Promise.resolve();
    });

    assert.deepEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []);
  });
});

describe("update scheduling", () => {
  it("skips injection work for a grammar with no injection points or layers", async (t) => {
    const grammar = createGrammar(javascript);
    buffer.setText("const value = 1;");
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    const rootLayer = languageMode.rootLanguageLayer;
    t.mock.method(rootLayer, "_collectInjectionCandidateNodes");

    buffer.append("\nvalue++;");
    await languageMode.atTransactionEnd();

    assert.equal(rootLayer._collectInjectionCandidateNodes.mock.callCount(), 0);
  });

  it("coalesces dirty-tree highlight requests until the transaction settles", async (t) => {
    const grammar = createGrammar(javascript);
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    let settleTransaction;
    languageMode.nextTransaction = new Promise((resolve) => {
      settleTransaction = resolve;
    });
    t.mock.method(languageMode, "emitRangeUpdate", () => {});

    languageMode.scheduleDirtyHighlightUpdate(new Range([1, 0], [3, 0]));
    languageMode.scheduleDirtyHighlightUpdate(new Range([2, 0], [4, 0]));
    assert.equal(languageMode.emitRangeUpdate.mock.callCount(), 0);

    settleTransaction();
    await languageMode.dirtyHighlightPromise;

    assert.deepEqual(globalThis.callArgs(languageMode.emitRangeUpdate), [
      [new Range([1, 0], [4, 0])],
    ]);
  });
});
