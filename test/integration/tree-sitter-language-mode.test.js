const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant, isEqual } = require("@lumine-code/underscore-plus");
const fs = require("fs");
const path = require("path");
const dedent = require("dedent");
const TextBuffer = require("../../src/text-buffer");
const { Point, Range } = TextBuffer;
const CSON = require("@lumine-code/season");
const TextEditor = require("../../src/text-editor");
const TreeSitterGrammar = require("../../src/tree-sitter-grammar");
const TreeSitterLanguageMode = require("../../src/tree-sitter-language-mode");
const GrammarRegistry = require("../../src/grammar-registry");
const ScopeResolver = require("../../src/scope-resolver");
const createRandom = require("../../spec/helpers/seeded-random");
const { getRandomBufferRange, buildRandomLines } = require("../../spec/helpers/random");

// Language packages live in their own repositories and arrive through
// node_modules, so resolve them by name rather than by a path into packages/.
function resolve(modulePath) {
  return require.resolve(modulePath);
}

// Just for syntax highlighting.
function scm(strings) {
  return strings.join("");
}

function describeBudgetedQueryCalls(query) {
  return query.captures.mock.calls
    .map((call) => call.arguments)
    .map(([node, options]) => [
      node.id,
      options.maxStartDepth,
      typeof options.progressCallback,
      options.matchLimit,
    ]);
}

// These fixtures define their own injection points. Package queries are tested
// separately and must not create additional layers in these isolated modes.
function readGrammarConfig(grammarPath) {
  const config = CSON.readFileSync(grammarPath);
  return {
    ...config,
    treeSitter: { ...config.treeSitter, injectionsQuery: [] },
  };
}

const cGrammarPath = resolve("language-c/grammars/c.json");
const pythonGrammarPath = resolve("language-python/grammars/python.json");
const jsGrammarPath = resolve("language-javascript/grammars/javascript.json");

const jsRegexGrammarPath = resolve("language-regex/grammars/regex.json");

const jsdocGrammarPath = resolve("language-javascript/grammars/jsdoc.json");
const htmlGrammarPath = resolve("language-html/grammars/html.json");
const ejsGrammarPath = resolve("language-html/grammars/ejs.json");

let jsConfig = {
  ...readGrammarConfig(jsGrammarPath),
  injectionNames: ["js", "javascript"],
};
let jsRegexConfig = {
  ...readGrammarConfig(jsRegexGrammarPath),
  injectionNames: ["js-regex"],
};
let cConfig = { ...readGrammarConfig(cGrammarPath), injectionNames: ["c"] };
let pythonConfig = {
  ...readGrammarConfig(pythonGrammarPath),
  injectionNames: ["py", "python"],
};
let htmlConfig = { ...readGrammarConfig(htmlGrammarPath), injectionNames: ["html"] };

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await wait(0);
  }
  throw new Error("Timed out waiting for condition");
}

describe("TreeSitterLanguageMode", () => {
  let editor, buffer, grammar;

  beforeEach(async () => {
    grammar = null;
    editor = await lumine.workspace.open("");
    buffer = editor.getBuffer();
    editor.displayLayer.reset({ foldCharacter: "…" });
  });

  afterEach(() => {
    if (grammar) {
      grammar?.subscriptions?.dispose();
    }
  });

  // Callers destructure the result, so the shape has to hold on every path out
  // — including the early one taken before the mode has tokenized.
  describe("atTransactionEnd", () => {
    it("describes a transaction even before the mode has tokenized", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      buffer.setLanguageMode(
        new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
          config: lumine.config,
        }),
      );
      const languageMode = buffer.getLanguageMode();
      assert.equal(languageMode.tokenized, false);

      const { range, changeCount, autoIndentRequests } = await languageMode.atTransactionEnd();
      assert.equal(range, null);
      assert.equal(changeCount, 0);
      assert.equal(autoIndentRequests, 0);
    });
  });

  describe("optional incremental parse boundaries", () => {
    async function setUp(source) {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, {
        ...jsConfig,
        treeSitter: { ...jsConfig.treeSitter },
      });
      await grammar.setQueryForTest("parseBoundariesQuery", "(comment) @parse.boundary");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
        config: lumine.config,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      buffer.setText(source);
      await languageMode.atTransactionEnd();
      return languageMode;
    }

    it("loads the opt-in query and preserves whole-document ownership after an edit", async (t) => {
      const source = "// " + "x".repeat(2048) + "\nconst value = 1;\n";
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      assert.notEqual(layer.queries.parseBoundariesQuery, undefined);
      t.mock.method(languageMode, "parse");
      buffer.insert([0, 0], "\n");
      await languageMode.atTransactionEnd();
      const calls = languageMode.parse.mock.calls.map((call) => call.arguments);
      const ranges = calls.find((args) => args[2]?.length > 1)?.[2];
      assert.notEqual(ranges, undefined);
      assert.equal(ranges[0].startIndex, 0);
      assert.equal(ranges[0].endIndex, ranges[1].startIndex);
      assert.equal(ranges.at(-1).endIndex, buffer.getLength());
      assert.equal(layer.getCurrentRanges(), null);
      assert.equal(layer.tree.rootNode.hasError, false);
      assert.equal(layer.tree.rootNode.endIndex, buffer.getLength());
    });

    it("does not split UTF-16 pairs or CRLF and does not apply hints to an injected layer", async () => {
      const source = "// " + "x".repeat(2048) + "😀\r\nconst value = 1;\r\n";
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      const originalQuery = layer.queries.parseBoundariesQuery;
      const indices = [1024, source.indexOf("😀") + 1, source.indexOf("\r\n") + 1];
      layer.queries.parseBoundariesQuery = {
        captures: () =>
          indices.map((endIndex) => ({
            name: "parse.boundary",
            node: { endIndex, endPosition: buffer.positionForCharacterIndex(endIndex) },
          })),
      };
      try {
        assert.ok(
          isEqual(
            layer.getParseRanges(null).map(({ endIndex }) => endIndex),
            [1024, source.length],
          ),
        );
        const originalDepth = layer.depth;
        layer.depth = 1;
        try {
          const included = [{ startIndex: 0, endIndex: source.length }];
          assert.equal(layer.getParseRanges(included), included);
        } finally {
          layer.depth = originalDepth;
        }
      } finally {
        layer.queries.parseBoundariesQuery = originalQuery;
      }
    });

    it("subdivides opted-in injection ranges without including gaps or splitting characters", async () => {
      const source = "// " + "x".repeat(8192) + "😀\r\nconst value = 1;\r\n";
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      const originalQuery = layer.queries.parseBoundariesQuery;
      const originalDepth = layer.depth;
      const indices = [1024, 2048, 3600, source.indexOf("😀") + 1, source.indexOf("\r\n") + 1];
      layer.queries.parseBoundariesQuery = {
        captures: () =>
          indices.map((endIndex) => ({
            name: "parse.boundary",
            node: {
              endIndex,
              endPosition: buffer.positionForCharacterIndex(endIndex),
            },
          })),
      };
      const included = [
        [0, 1500],
        [2500, source.length],
      ].map(([startIndex, endIndex]) => ({
        startIndex,
        endIndex,
        startPosition: buffer.positionForCharacterIndex(startIndex),
        endPosition: buffer.positionForCharacterIndex(endIndex),
      }));
      const before = JSON.stringify(included);
      layer.depth = 1;
      try {
        grammar.queryPaths.parseBoundariesInjections = "true";
        assert.equal(layer.getParseRanges(included), included);
        grammar.queryPaths.parseBoundariesInjections = true;
        assert.ok(
          isEqual(
            layer
              .getParseRanges(included)
              .map(({ startIndex, endIndex }) => [startIndex, endIndex]),
            [
              [0, 1024],
              [1024, 1500],
              [2500, 3600],
              [3600, source.length],
            ],
          ),
        );
        assert.equal(JSON.stringify(included), before);
        assert.equal(layer.getCurrentRanges(), null);
      } finally {
        layer.depth = originalDepth;
        layer.queries.parseBoundariesQuery = originalQuery;
      }
    });

    it("keeps injection fragment consolidation inside a single semantic range", async () => {
      const languageMode = await setUp("/*x*/".repeat(64));
      const layer = languageMode.rootLanguageLayer;
      const originalDepth = layer.depth;
      grammar.queryPaths.parseBoundariesInjections = true;
      layer.depth = 1;
      const included = [
        [0, 160],
        [160, 320],
      ].map(([startIndex, endIndex]) => ({
        startIndex,
        endIndex,
        startPosition: buffer.positionForCharacterIndex(startIndex),
        endPosition: buffer.positionForCharacterIndex(endIndex),
      }));
      const previousTree = layer.tree;
      try {
        assert.equal(layer.getParseRanges(included), included);
        assert.equal(layer.tree, previousTree);
        assert.equal(previousTree.rootNode.hasChanges, false);
        assert.ok(isEqual(layer.parseCompactionEdits, []));
        assert.equal(layer.treeIsDirty, false);
      } finally {
        layer.depth = originalDepth;
      }
    });

    it("loads parse boundary queries for injected grammars only when explicitly opted in", async () => {
      for (const enabled of [false, true]) {
        const languageMode = await setUp("const alpha = one;");
        const injectedGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, {
          ...htmlConfig,
          injectionNames: ["boundary-test-html"],
          treeSitter: { ...htmlConfig.treeSitter, parseBoundariesInjections: enabled },
        });
        await injectedGrammar.setQueryForTest("parseBoundariesQuery", "(text) @parse.boundary");
        const registration = lumine.grammars.addGrammar(injectedGrammar);
        grammar.addInjectionPoint({
          type: "identifier",
          language: () => "boundary-test-html",
          content: (node) => node,
          includeChildren: true,
          languageScope: null,
        });
        try {
          await languageMode.atGrammarSettlement();
          const layer = languageMode
            .getAllInjectionLayers()
            .find((item) => item.grammar === injectedGrammar);
          assert.notEqual(layer, undefined);
          assert.equal(layer.depth, 1);
          assert.equal(Boolean(layer.queries.parseBoundariesQuery), enabled);
          assert.equal(layer.requestedQueryTypes.has("parseBoundariesQuery"), enabled);
        } finally {
          buffer.setLanguageMode(null);
          registration.dispose();
          injectedGrammar.deactivate();
          grammar.subscriptions.dispose();
        }
      }
    });

    it("forces a reparse after metadata-only fragment consolidation", async (t) => {
      const source = "/*x*/".repeat(64);
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      const oldTree = layer.tree;
      assert.equal(layer.treeIsDirty, false);
      grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
      const changedRoots = [];
      const query = layer.queries.parseBoundariesQuery;
      const capture = query.captures.bind(query);
      t.mock.method(query, "captures", (node, options) => {
        changedRoots.push(node.hasChanges);
        return capture(node, options);
      });
      layer.getParseRanges(null);
      assert.ok(isEqual(changedRoots, [false, true]));
      for (const edit of layer.parseCompactionEdits) {
        assert.ok(isEqual(edit.startPosition, buffer.positionForCharacterIndex(edit.startIndex)));
        assert.ok(isEqual(edit.oldEndPosition, buffer.positionForCharacterIndex(edit.oldEndIndex)));
        assert.ok(isEqual(edit.newEndPosition, edit.oldEndPosition));
      }
      assert.equal(
        query.captures.mock.calls
          .map((call) => call.arguments)
          .every((args) => args[1]?.maxStartDepth === 1),
        true,
      );
      assert.equal(layer.treeIsDirty, true);
      assert.equal(oldTree.rootNode.hasChanges, false);
      t.mock.method(languageMode, "parse");
      const tree = layer.getOrParseTree();
      assert.notEqual(languageMode.parse.mock.callCount(), 0);
      assert.notEqual(tree, oldTree);
      assert.equal(tree.rootNode.hasError, false);
      assert.equal(tree.rootNode.descendantsOfType("comment").length, 64);
    });

    it("expands dirty shallow groups and deduplicates their nested boundaries", async (t) => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      grammar.queryPaths.parseBoundariesMaxStartDepth = 2;
      const dirty = { id: 1, hasChanges: true, childCount: 2, startIndex: 0, endIndex: 10 };
      const clean = { id: 2, hasChanges: false, childCount: 2 };
      const leaf = { id: 3, hasChanges: true, childCount: 0 };
      const nested = { id: 4, hasChanges: true, childCount: 2, startIndex: 0, endIndex: 5 };
      const fragment = { id: 5, hasChanges: true, childCount: 0 };
      const boundary = (node) => ({ name: "parse.boundary", node });
      const original = layer.queries.parseBoundariesQuery;
      const query = {
        captures: t.mock.fn((node) => {
          if (node === dirty) return [boundary(dirty), boundary(nested), boundary(nested)];
          if (node === nested) return [boundary(nested), boundary(fragment)];
          return [boundary(dirty), boundary(clean), boundary(leaf), boundary(dirty)];
        }),
      };
      layer.queries.parseBoundariesQuery = query;
      try {
        assert.ok(
          isEqual(
            layer.getParseBoundaryCaptures().map(({ node }) => node.id),
            [1, 2, 3, 4, 5],
          ),
        );
        assert.ok(
          isEqual(describeBudgetedQueryCalls(query), [
            [layer.tree.rootNode.id, 2, "function", 4096],
            [dirty.id, 3, "function", 4096],
            [nested.id, 3, "function", 4096],
          ]),
        );
      } finally {
        layer.queries.parseBoundariesQuery = original;
      }
    });

    it("keeps dirty containers and only enough successors to realign their boundaries", async (t) => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
      const container = (id, type, startIndex, endIndex, hasChanges = false) => ({
        id,
        type,
        startIndex,
        endIndex,
        hasChanges,
        childCount: 2,
      });
      const before = container(1, "document_fragment", 0, 4096);
      const dirtyDocument = container(2, "document_fragment", 4096, 8192, true);
      const nextDocument = container(3, "document_fragment", 8192, 12288);
      const farDocument = container(4, "document_fragment", 12288, 16384);
      const beforeRow = container(5, "paragraph_fragment", 4096, 4608);
      const dirtyRow = container(6, "paragraph_fragment", 4608, 5120, true);
      const nextRow = container(7, "paragraph_fragment", 5120, 5632);
      const marginRow = container(8, "paragraph_fragment", 5632, 6144);
      const farRow = container(9, "paragraph_fragment", 6144, 6656);
      const leaf = { ...container(10, "line_fragment", 5000, 5010), childCount: 0 };
      const missingGeometry = { id: 11, childCount: 2, hasChanges: false };
      const boundary = (node) => ({ name: "parse.boundary", node });
      const original = layer.queries.parseBoundariesQuery;
      const query = {
        captures: t.mock.fn((node) => {
          if (node === dirtyDocument)
            return [dirtyDocument, beforeRow, dirtyRow, nextRow, marginRow, farRow].map(boundary);
          if (node === dirtyRow)
            return [boundary(dirtyRow), boundary(leaf), boundary(missingGeometry), boundary(leaf)];
          return [
            ...[before, dirtyDocument, nextDocument, farDocument].map(boundary),
            { name: "other", node: farDocument },
          ];
        }),
      };
      layer.queries.parseBoundariesQuery = query;
      try {
        const captures = layer.getParseBoundaryCaptures();
        assert.ok(
          isEqual(
            captures.filter(({ name }) => name === "parse.boundary").map(({ node }) => node.id),
            [1, 2, 3, 5, 6, 7, 8, 10, 11],
          ),
        );
        assert.equal(captures.find(({ name }) => name === "other").node, farDocument);
        assert.ok(
          isEqual(describeBudgetedQueryCalls(query), [
            [layer.tree.rootNode.id, 1, "function", 4096],
            [dirtyDocument.id, 2, "function", 4096],
            [dirtyRow.id, 2, "function", 4096],
          ]),
        );
      } finally {
        layer.queries.parseBoundariesQuery = original;
      }
    });

    it("can accept a previously skipped container when a later dirty capture needs it", async () => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
      const parent = {
        id: 1,
        type: "document_fragment",
        startIndex: 0,
        endIndex: 4096,
        hasChanges: true,
        childCount: 2,
      };
      const dirty = {
        id: 2,
        type: "paragraph_fragment",
        startIndex: 0,
        endIndex: 1024,
        hasChanges: true,
        childCount: 2,
      };
      const next = {
        id: 3,
        type: "paragraph_fragment",
        startIndex: 1024,
        endIndex: 2048,
        hasChanges: false,
        childCount: 2,
      };
      const head = { ...next, id: 0, startIndex: 0, endIndex: 1024 };
      const boundary = (node) => ({ name: "parse.boundary", node });
      const original = layer.queries.parseBoundariesQuery;
      layer.queries.parseBoundariesQuery = {
        captures: (node) => {
          if (node === parent) return [boundary(dirty), boundary(next)];
          if (node === dirty) return [boundary(dirty), boundary(next)];
          return [boundary(head), boundary(next), boundary(parent)];
        },
      };
      try {
        assert.ok(
          isEqual(
            layer.getParseBoundaryCaptures().map(({ node }) => node.id),
            [0, 1, 2, 3],
          ),
        );
      } finally {
        layer.queries.parseBoundariesQuery = original;
      }
    });

    it("keeps initial anchors when an edit outside captured groups leaves them unchanged", async (t) => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
      const groups = Array.from({ length: 5 }, (_, index) => ({
        name: "parse.boundary",
        node: {
          id: index,
          type: "document_fragment",
          startIndex: index * 390,
          endIndex: (index + 1) * 390,
          hasChanges: false,
          childCount: 2,
        },
      }));
      const query = layer.queries.parseBoundariesQuery;
      t.mock.method(query, "captures", () => groups);
      assert.ok(
        isEqual(
          layer.getParseBoundaryCaptures().map(({ node }) => node.endIndex),
          [390, 780, 1170],
        ),
      );
      assert.equal(query.captures.mock.callCount(), 1);
    });

    it("keeps one budgeted query without a depth limit when the option is absent or invalid", async (t) => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      const query = layer.queries.parseBoundariesQuery;
      t.mock.method(query, "captures", constant([]));
      for (const option of [undefined, -1, 33, 1.5, Infinity, "2"]) {
        grammar.queryPaths.parseBoundariesMaxStartDepth = option;
        query.captures.mock.resetCalls();
        assert.ok(isEqual(layer.getParseBoundaryCaptures(), []));
        assert.ok(
          isEqual(describeBudgetedQueryCalls(query), [
            [layer.tree.rootNode.id, undefined, "function", 4096],
          ]),
        );
        assert.equal(query.captures.mock.calls.at(-1).arguments[1].maxStartDepth, undefined);
      }
    });
  });

  describe("atGrammarSettlement", () => {
    async function buildLanguageMode() {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      return languageMode;
    }

    function defer() {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    }

    it("rescans new layers and work created while an earlier batch settles", async (t) => {
      const languageMode = await buildLanguageMode();
      const rootLayer = languageMode.rootLanguageLayer;
      const rootQuery = defer();
      const rootDrain = defer();
      const lateQuery = defer();
      const lateDrain = defer();
      const lateLayer = {
        grammar: { queryPaths: { tagsQuery: "late-tags.scm" } },
        queryReloadPromise: lateQuery.promise,
        injectionPopulationDrainPromise: lateDrain.promise,
        destroy() {},
      };
      const layers = [rootLayer];
      rootLayer.queryReloadPromise = rootQuery.promise;
      rootLayer.injectionPopulationDrainPromise = rootDrain.promise;
      const getLayers = t.mock.method(languageMode, "getAllLanguageLayers", () => layers);
      let settled = false;

      const settlement = languageMode.atGrammarSettlement().then((transaction) => {
        settled = true;
        return transaction;
      });
      await waitForCondition(() => getLayers.mock.callCount() >= 1);
      assert.equal(settled, false);

      rootLayer.queryReloadPromise = null;
      rootLayer.injectionPopulationDrainPromise = null;
      layers.push(lateLayer);
      rootQuery.resolve();
      rootDrain.resolve();
      await waitForCondition(() => getLayers.mock.callCount() >= 2);
      assert.equal(settled, false);

      lateLayer.queryReloadPromise = null;
      lateLayer.injectionPopulationDrainPromise = null;
      lateQuery.resolve();
      lateDrain.resolve();

      const transaction = await settlement;
      assert.equal(transaction.parseError, null);
      assert.equal(languageMode.hasQuery("tagsQuery"), true);
    });

    it("publishes late injections synchronously when their grammar is already loaded", async () => {
      const rootConfig = {
        ...jsConfig,
        treeSitter: { ...jsConfig.treeSitter },
      };
      delete rootConfig.treeSitter.tagsQuery;
      const rootGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, rootConfig);
      const injectedGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, {
        ...htmlConfig,
        injectionNames: ["late-capture-html"],
      });
      grammar = rootGrammar;
      await injectedGrammar.setQueryForTest("tagsQuery", "(text) @name");
      rootGrammar.addInjectionPoint({
        type: "identifier",
        language: () => "late-capture-html",
        content: (node) => node,
        includeChildren: true,
        languageScope: null,
      });
      buffer.setText("const alpha = one;\nconst beta = two;\nconst gamma = three;");
      const languageMode = new TreeSitterLanguageMode({
        grammar: rootGrammar,
        buffer,
        grammars: lumine.grammars,
        injectionCandidateChunkRows: 1,
        injectionCandidateChunkCodeUnits: 16,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      assert.equal(languageMode.hasQuery("tagsQuery"), false);
      languageMode.syncTimeoutMicros = 1000000;
      await new Promise((resolve) => setImmediate(resolve));

      const registration = lumine.grammars.addGrammar(injectedGrammar);

      try {
        assert.equal(languageMode.publicationPending, false);
        assert.equal(languageMode.hasQuery("tagsQuery"), true);
        const groups = await editor.getGrammarQueryCaptureGroups("tagsQuery");
        assert.equal(
          groups.some(({ grammar: groupGrammar }) => groupGrammar === injectedGrammar),
          true,
        );
      } finally {
        buffer.setLanguageMode(null);
        registration.dispose();
        injectedGrammar.deactivate();
      }
    });

    it("propagates a layer settlement failure", async () => {
      const languageMode = await buildLanguageMode();
      languageMode.rootLanguageLayer.queryReloadPromise = Promise.reject(
        new Error("query reload failed"),
      );

      await assert.rejects(languageMode.atGrammarSettlement(), { message: "query reload failed" });
      languageMode.rootLanguageLayer.queryReloadPromise = null;
    });
  });

  describe("grammar removal lifecycle", () => {
    it("abandons yielded and queued injection discovery when window unload begins", async (t) => {
      const registry = new GrammarRegistry({ config: lumine.config });
      grammar = new TreeSitterGrammar(registry, jsGrammarPath, jsConfig);
      const rootRegistration = registry.addGrammar(grammar);
      const injectedGrammar = new TreeSitterGrammar(registry, jsRegexGrammarPath, jsRegexConfig);
      const injectedRegistration = registry.addGrammar(injectedGrammar);
      const injection = registry.addInjectionPoint(grammar.scopeName, {
        type: "regex_pattern",
        language: () => "js-regex",
        content: (node) => node,
      });
      buffer.setText("const first = /a/;\nconst second = /b/;\n");
      registry.assignLanguageMode(buffer, grammar.scopeName);
      const mode = buffer.getLanguageMode();
      let resume;

      try {
        await mode.ready;
        await mode.atGrammarSettlement();
        mode.synchronousUpdates = false;
        mode.injectionCandidateChunkRows = 1;
        let yielded;
        const waiting = new Promise((resolve) => (yielded = resolve));
        t.mock.method(
          mode,
          "_yieldForInjectionCandidateScan",
          () =>
            new Promise((resolve) => {
              resume = resolve;
              yielded();
            }),
        );
        const layer = mode.rootLanguageLayer;
        const reconcile = t.mock.method(layer, "_reconcileInjections");
        const parse = t.mock.method(mode, "parse");
        const population = layer._populateInjections(buffer.getRange(), null);
        await waiting;
        layer._populateInjections(buffer.getRange(), null);

        registry.beginWindowUnload();
        resume();
        await population;

        assert.equal(reconcile.mock.callCount(), 0);
        assert.equal(parse.mock.callCount(), 0);
        assert.ok(isEqual(layer.pendingInjectionPopulationRequests, []));
        assert.equal(layer.injectionPopulationDrainPromise, null);
      } finally {
        resume?.();
        buffer.setLanguageMode(null);
        injection.dispose();
        injectedRegistration.dispose();
        rootRegistration.dispose();
        injectedGrammar.deactivate();
        registry.clear();
      }
    });

    it("releases injection and root-range registrations during window unload without parsing", async (t) => {
      const registry = new GrammarRegistry({ config: lumine.config });
      grammar = new TreeSitterGrammar(registry, jsGrammarPath, jsConfig);
      const rootRegistration = registry.addGrammar(grammar);
      const injectedGrammar = new TreeSitterGrammar(registry, jsRegexGrammarPath, jsRegexConfig);
      const injectedRegistration = registry.addGrammar(injectedGrammar);
      const injectionPoint = {
        type: "regex_pattern",
        language: () => "js-regex",
        content: (node) => node,
      };
      const injection = registry.addInjectionPoint(grammar.scopeName, injectionPoint);
      buffer.setText("const expression = /ab+/;");
      const rootRanges = registry.setRootLanguageRanges(buffer, () => [buffer.getRange()]);
      registry.assignLanguageMode(buffer, grammar.scopeName);
      const mode = buffer.getLanguageMode();

      try {
        await mode.ready;
        await mode.atGrammarSettlement();
        const [child] = mode.getAllInjectionLayers();
        assert.equal(child.grammar, injectedGrammar);
        const rootTree = mode.tree;
        const childTree = child.tree;
        const populate = t.mock.method(mode.rootLanguageLayer, "_performPopulateInjections");
        const parse = t.mock.method(mode, "parse");
        const updateChild = t.mock.method(child, "update");
        const removed = t.mock.fn();
        const subscription = grammar.onDidRemoveInjectionPoint(removed);

        registry.beginWindowUnload();
        injection.dispose();
        rootRanges.dispose();
        injectedRegistration.dispose();
        grammar.addInjectionPoint(injectionPoint);
        grammar.removeInjectionPoint(injectionPoint);

        assert.equal(grammar.injectionPointsByType.regex_pattern, undefined);
        assert.equal(registry.rootLanguageRangesByBuffer.has(buffer), false);
        assert.equal(registry.grammarForId(injectedGrammar.scopeName), undefined);
        assert.equal(removed.mock.callCount(), 2);
        assert.equal(mode.tree, rootTree);
        assert.equal(child.tree, childTree);
        assert.equal(populate.mock.callCount(), 0);
        assert.equal(parse.mock.callCount(), 0);
        assert.equal(updateChild.mock.callCount(), 0);
        buffer.setLanguageMode(null);
        assert.equal(child.destroyed, true);
        assert.equal(mode.rootLanguageLayer, null);
        subscription.dispose();
      } finally {
        buffer.setLanguageMode(null);
        injection.dispose();
        rootRanges.dispose();
        injectedRegistration.dispose();
        rootRegistration.dispose();
        injectedGrammar.deactivate();
        registry.clear();
      }
    });

    function registerInjectionGrammar() {
      const injectedGrammar = new TreeSitterGrammar(lumine.grammars, jsRegexGrammarPath, {
        ...jsRegexConfig,
        scopeName: "source.grammar-removal-lifecycle",
        injectionNames: ["grammar-removal-lifecycle"],
      });
      return {
        grammar: injectedGrammar,
        registration: lumine.grammars.addGrammar(injectedGrammar),
      };
    }

    function buildLanguageMode() {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      return languageMode;
    }

    it("allows an injection grammar to be removed before the root layer is ready", async () => {
      const injected = registerInjectionGrammar();
      try {
        const languageMode = buildLanguageMode();
        assert.equal(languageMode.rootLanguageLayer, null);

        assert.doesNotThrow(() => injected.registration.dispose());
        await languageMode.ready;
        assert.notEqual(languageMode.rootLanguageLayer, null);
      } finally {
        injected.registration.dispose();
        injected.grammar.subscriptions.dispose();
      }
    });

    it("allows an injection grammar to be removed after the buffer's mode is destroyed", async () => {
      const injected = registerInjectionGrammar();
      try {
        const languageMode = buildLanguageMode();
        await languageMode.ready;
        languageMode.destroy();
        assert.equal(buffer.getLanguageMode(), languageMode);
        assert.equal(languageMode.rootLanguageLayer, null);

        assert.doesNotThrow(() => injected.registration.dispose());
        assert.equal(lumine.grammars.grammarForId(injected.grammar.scopeName), undefined);
      } finally {
        injected.registration.dispose();
        injected.grammar.subscriptions.dispose();
      }
    });
  });

  describe("query reload lifecycle", () => {
    async function buildLanguageLayer() {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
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
      assert.ok(
        isEqual(
          layer.reloadGrammarQuery.mock.calls.map((call) => call.arguments),
          [["highlightsQuery"]],
        ),
      );

      releaseFirstReload();
      await layer.queryReloadPromise;

      assert.ok(
        isEqual(
          layer.reloadGrammarQuery.mock.calls.map((call) => call.arguments),
          [["highlightsQuery"], ["foldsQuery"]],
        ),
      );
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
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("tagsQuery", query);
      buffer.setText(source);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
        queryCaptureChunkRows: 1,
        queryCaptureChunkCodeUnits: 20,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      return languageMode;
    }

    it("returns resolved captures without exposing language layers", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("tagsQuery", "(identifier) @name");
      buffer.setText("const alpha = beta;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);

      assert.equal(languageMode.hasQuery("tagsQuery"), true);
      await languageMode.atGrammarSettlement();
      const paintResolver = languageMode.rootLanguageLayer.scopeResolver;
      const paintBoundaries = [...paintResolver.boundaries];
      t.mock.method(paintResolver, "reset");
      const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

      assert.equal(groups.length, 1);
      assert.equal(groups[0].grammar, grammar);
      assert.ok(
        isEqual(
          groups[0].captures.map((capture) => capture.node.text),
          ["alpha", "beta"],
        ),
      );
      assert.deepEqual([...paintResolver.boundaries], paintBoundaries);
      assert.equal(paintResolver.reset.mock.callCount(), 0);
    });

    it("returns separate capture groups for root and injected grammars", async () => {
      const rootGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const injectedGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, {
        ...htmlConfig,
        injectionNames: ["capture-html"],
      });
      grammar = rootGrammar;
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
        const languageMode = new TreeSitterLanguageMode({
          grammar: rootGrammar,
          buffer,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

        const rootGroup = groups.find(({ grammar: groupGrammar }) => groupGrammar === rootGrammar);
        const injectedGroups = groups.filter(
          ({ grammar: groupGrammar }) => groupGrammar === injectedGrammar,
        );
        assert.ok(
          isEqual(
            rootGroup.captures.map(({ node }) => node.text),
            ["alpha", "beta"],
          ),
        );
        assert.equal(injectedGroups.length, 2);
        assert.ok(
          isEqual(
            injectedGroups.flatMap(({ captures }) => captures.map(({ node }) => node.text)),
            ["alpha", "beta"],
          ),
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

      assert.ok(isEqual(groups, []));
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

      assert.ok(isEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []));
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
        await grammar.setQueryForTest("tagsQuery", "(identifier) @replacement");
        await layer.queryReloadPromise;
      });

      assert.ok(isEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []));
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

      assert.ok(isEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []));
    });
  });

  describe("update scheduling", () => {
    it("skips injection work for a grammar with no injection points or layers", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      buffer.setText("const value = 1;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      const rootLayer = languageMode.rootLanguageLayer;
      t.mock.method(rootLayer, "_collectInjectionCandidateNodes");

      buffer.append("\nvalue++;");
      await languageMode.atTransactionEnd();

      assert.equal(rootLayer._collectInjectionCandidateNodes.mock.callCount(), 0);
    });

    it("coalesces dirty-tree highlight requests until the transaction settles", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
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

      assert.deepEqual(
        languageMode.emitRangeUpdate.mock.calls.map((call) => call.arguments),
        [[new Range([1, 0], [4, 0])]],
      );
    });
  });

  describe("highlighting", () => {
    it("honors an explicit highlight query end row of zero", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      buffer.setText("first\nsecond");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const rootLayer = languageMode.rootLanguageLayer;
      const buildLayerHighlightIterator = rootLayer.buildHighlightIterator.bind(rootLayer);
      const endRows = [];
      t.mock.method(rootLayer, "buildHighlightIterator", () => {
        const iterator = buildLayerHighlightIterator();
        const seek = iterator.seek.bind(iterator);
        iterator.seek = (start, endRow) => {
          endRows.push(endRow);
          return seek(start, endRow);
        };
        return iterator;
      });

      languageMode.buildHighlightIterator().seek(Point(0, 0), 0);
      assert.ok(isEqual(endRows, [0]));
    });

    it("queries a comment-heavy CRLF viewport once", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, pythonGrammarPath, pythonConfig);
      await grammar.setQueryForTest("highlightsQuery", "(comment) @comment");
      buffer.setText(
        Array.from({ length: 72 }, (_, row) => `value_${row} = 1 # comment`).join("\r\n"),
      );
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const buildHighlightIterator =
        languageMode.buildPresentationHighlightIterator.bind(languageMode);
      const seekCalls = [];
      t.mock.method(languageMode, "buildPresentationHighlightIterator", () => {
        const iterator = buildHighlightIterator();
        const seek = iterator.seek.bind(iterator);
        iterator.seek = (start, endRow) => {
          seekCalls.push({ start: Point(start.row, start.column), endRow });
          return seek(start, endRow);
        };
        return iterator;
      });

      assert.equal(editor.displayLayer.getScreenLines(0, 72).length, 72);
      assert.ok(isEqual(seekCalls, [{ start: Point(0, 0), endRow: 71 }]));
    });

    it("reuses a scope descriptor at the same point until highlighting changes", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      buffer.setText("const value = 1;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      t.mock.method(languageMode, "buildHighlightIterator");

      const first = languageMode.scopeDescriptorForPosition([0, 7]);
      const second = languageMode.scopeDescriptorForPosition([0, 7]);
      assert.equal(second, first);
      assert.equal(languageMode.buildHighlightIterator.mock.callCount(), 1);

      buffer.setTextInRange(
        [
          [0, 6],
          [0, 11],
        ],
        "other",
      );
      await languageMode.atTransactionEnd();
      languageMode.scopeDescriptorForPosition([0, 7]);
      assert.equal(languageMode.buildHighlightIterator.mock.callCount(), 2);
    });

    it("applies the most specific scope mapping to each node in the syntax tree", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (member_expression object: (identifier) @support)

        (call_expression
          function: (identifier) @support)

        (assignment_expression
          left: (member_expression
            property: (property_identifier) @variable))

        ["="] @keyword

        ["." "(" ")" ";"] @punctuation
      `,
      );

      buffer.setText("aa.bbb = cc(d.eee());");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      await wait(0);

      expectTokensToEqual(editor, [
        [
          { text: "aa", scopes: ["support"] },
          { text: ".", scopes: ["punctuation"] },
          { text: "bbb", scopes: ["variable"] },
          { text: " ", scopes: [] },
          { text: "=", scopes: ["keyword"] },
          { text: " ", scopes: [] },
          { text: "cc", scopes: ["support"] },
          { text: "(", scopes: ["punctuation"] },
          { text: "d", scopes: ["support"] },
          { text: ".", scopes: ["punctuation"] },
          { text: "eee", scopes: [] },
          { text: "(", scopes: ["punctuation"] },
          { text: ")", scopes: ["punctuation"] },
          { text: ")", scopes: ["punctuation"] },
          { text: ";", scopes: ["punctuation"] },
        ],
      ]);
    });

    it("can start or end multiple scopes at the same position", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (member_expression object: (identifier) @support)

        (call_expression
          function: (identifier) @call)

        (call_expression
          function: (member_expression
            property: (property_identifier) @call))

        (assignment_expression left: (identifier) @variable)
        (assignment_expression
          left: (member_expression
            property: (property_identifier) @variable))

        (member_expression object: (identifier) @object
          property: (_) @member)

        "(" @open-paren
        ")" @close-paren
      `,
      );

      buffer.setText("a = bb.ccc();");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [
          { text: "a", scopes: ["variable"] },
          { text: " = ", scopes: [] },
          { text: "bb", scopes: ["support", "object"] },
          { text: ".", scopes: [] },
          { text: "ccc", scopes: ["call", "member"] },
          { text: "(", scopes: ["open-paren"] },
          { text: ")", scopes: ["close-paren"] },
          { text: ";", scopes: [] },
        ],
      ]);
    });

    it("can resume highlighting on a line that starts with whitespace", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (member_expression object: (_) @variable)

        (call_expression
          (member_expression property: (_) @function))
      `,
      );

      buffer.setText("a\n  .b();");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [{ text: "a", scopes: ["variable"] }],
        [
          { text: "  ", scopes: ["leading-whitespace"] },
          { text: ".", scopes: [] },
          { text: "b", scopes: ["function"] },
          { text: "();", scopes: [] },
        ],
      ]);
    });

    it("correctly skips over tokens with zero size", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, cGrammarPath, cConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (primitive_type) @storage
        (declaration declarator: (identifier) @variable)
        (function_declarator declarator: (identifier) @entity)
      `,
      );
      buffer.setText("int main() {\n  int a\n  int b;\n}");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);
      // editor.displayLayer.getScreenLines(0, Infinity);

      assert.equal(
        languageMode.tree.rootNode.descendantForPosition(Point(1, 2), Point(1, 6)).toString(),
        "(declaration type: (primitive_type)" + ' declarator: (identifier) (MISSING ";"))',
      );

      languageMode.emitRangeUpdate(buffer.getRange());

      expectTokensToEqual(editor, [
        [
          { text: "int", scopes: ["storage"] },
          { text: " ", scopes: [] },
          { text: "main", scopes: ["entity"] },
          { text: "() {", scopes: [] },
        ],
        [
          { text: "  ", scopes: ["leading-whitespace"] },
          { text: "int", scopes: ["storage"] },
          { text: " ", scopes: [] },
          { text: "a", scopes: ["variable"] },
        ],
        [
          { text: "  ", scopes: ["leading-whitespace"] },
          { text: "int", scopes: ["storage"] },
          { text: " ", scopes: [] },
          { text: "b", scopes: ["variable"] },
          { text: ";", scopes: [] },
        ],
        [{ text: "}", scopes: [] }],
      ]);
    });

    it("updates lines' highlighting when they are affected by distant changes", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (call_expression (identifier) @function)
        (property_identifier) @member
      `,
      );

      buffer.setText("a(\nb,\nc\n");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      // missing closing paren
      expectTokensToEqual(editor, [
        [{ text: "a(", scopes: [] }],
        [{ text: "b,", scopes: [] }],
        [{ text: "c", scopes: [] }],
        [{ text: "", scopes: [] }],
      ]);

      buffer.append(")");

      // TODO: Any way around this?
      await languageMode.nextTransaction;

      expectTokensToEqual(editor, [
        [
          { text: "a", scopes: ["function"] },
          { text: "(", scopes: [] },
        ],
        [{ text: "b,", scopes: [] }],
        [{ text: "c", scopes: [] }],
        [{ text: ")", scopes: [] }],
      ]);
    });

    it("updates the range of the current node in the tree when highlight.invalidateOnChange is set", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((template_string) @lorem
          (#match? @lorem "lorem")
          (#set! highlight.invalidateOnChange true))
        ((template_string) @ipsum
          (#not-match? @ipsum "lorem")
          (#set! highlight.invalidateOnChange true))
      `,
      );

      buffer.setText(dedent`\`


        lore


      \``);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [{ text: "`", scopes: ["ipsum"] }],
        [{ text: "", scopes: [] }],
        [{ text: "", scopes: [] }],
        [
          { text: "  ", scopes: ["ipsum", "leading-whitespace"] },
          { text: "lore", scopes: ["ipsum"] },
        ],
        [{ text: "", scopes: [] }],
        [{ text: "", scopes: [] }],
        [{ text: "`", scopes: ["ipsum"] }],
      ]);

      editor.setCursorBufferPosition([3, 6]);
      editor.insertText("m");

      // TODO: Any way around this?
      await languageMode.nextTransaction;
      await wait(0);

      expectTokensToEqual(editor, [
        [{ text: "`", scopes: ["lorem"] }],
        [{ text: "", scopes: [] }],
        [{ text: "", scopes: [] }],
        [
          { text: "  ", scopes: ["lorem", "leading-whitespace"] },
          { text: "lorem", scopes: ["lorem"] },
        ],
        [{ text: "", scopes: [] }],
        [{ text: "", scopes: [] }],
        [{ text: "`", scopes: ["lorem"] }],
      ]);
    });

    it("rebases invalidateOnChange coverage when one transaction moves and edits a captured node", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((template_string) @before (#not-match? @before "lorem") (#set! highlight.invalidateOnChange true))
        ((template_string) @after (#match? @after "lorem") (#set! highlight.invalidateOnChange true))
      `,
      );
      buffer.setText(["`", ...Array(100).fill(""), "lore", ...Array(100).fill(""), "`"].join("\n"));
      const mode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(mode);
      await mode.atGrammarSettlement();
      editor.displayLayer.getScreenLines(0, 10);
      const updates = t.mock.method(mode, "emitRangeUpdate");
      buffer.transact(() => {
        buffer.insert([0, 0], "\n".repeat(80));
        buffer.insert([181, 4], "m");
      });
      await mode.atGrammarSettlement();
      assert.equal(
        updates.mock.calls
          .map((call) => call.arguments)
          .some(([range]) => range.start.row <= 80 && range.end.row >= 282),
        true,
      );
    });

    it("handles edits after tokens that end between CR and LF characters (regression)", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment
        (string) @string
        (property_identifier) @property
      `,
      );

      buffer.setText(["// abc", "", 'a("b").c'].join("\r\n"));

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [{ text: "// abc", scopes: ["comment"] }],
        [{ text: "", scopes: [] }],
        [
          { text: "a(", scopes: [] },
          { text: '"b"', scopes: ["string"] },
          { text: ").", scopes: [] },
          { text: "c", scopes: ["property"] },
        ],
      ]);

      buffer.insert([2, 0], "  ");

      await languageMode.nextTransaction;

      expectTokensToEqual(editor, [
        [{ text: "// abc", scopes: ["comment"] }],
        [{ text: "", scopes: [] }],
        [
          { text: "  ", scopes: ["leading-whitespace"] },
          { text: "a(", scopes: [] },
          { text: '"b"', scopes: ["string"] },
          { text: ").", scopes: [] },
          { text: "c", scopes: ["property"] },
        ],
      ]);
    });

    it("handles multi-line nodes with children on different lines (regression)", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (template_string) @string
        ["\${" "}"] @interpolation
      `,
      );

      buffer.setText("`\na${1}\nb${2}\n`;");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [{ text: "`", scopes: ["string"] }],
        [
          { text: "a", scopes: ["string"] },
          { text: "${", scopes: ["string", "interpolation"] },
          { text: "1", scopes: ["string"] },
          { text: "}", scopes: ["string", "interpolation"] },
        ],
        [
          { text: "b", scopes: ["string"] },
          { text: "${", scopes: ["string", "interpolation"] },
          { text: "2", scopes: ["string"] },
          { text: "}", scopes: ["string", "interpolation"] },
        ],
        [
          { text: "`", scopes: ["string"] },
          { text: ";", scopes: [] },
        ],
      ]);
    });

    it("handles folds inside of highlighted tokens", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment
        (call_expression (identifier) @function)
      `,
      );

      buffer.setText(dedent`
        /*
         * Hello
         */

        hello();
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.foldBufferRange([
        [0, 2],
        [2, 0],
      ]);

      expectTokensToEqual(editor, [
        [
          { text: "/*", scopes: ["comment"] },
          { text: "…", scopes: ["fold-marker"] },
          { text: " */", scopes: ["comment"] },
        ],
        [{ text: "", scopes: [] }],
        [
          { text: "hello", scopes: ["function"] },
          { text: "();", scopes: [] },
        ],
      ]);
    });

    it("applies regex match rules when specified", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((identifier) @global
          (#match? @global "^(exports|document|window|global)$"))

        ((identifier) @constant
          (#match? @constant "^[A-Z_]+$")
          (#set! capture.final true))

        ((identifier) @constructor
          (#match? @constructor "^[A-Z]"))

        ((identifier) @variable
          (#set! capture.shy true))
      `,
      );
      buffer.setText(`exports.object = Class(SOME_CONSTANT, x)`);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [
          { text: "exports", scopes: ["global"] },
          { text: ".object = ", scopes: [] },
          { text: "Class", scopes: ["constructor"] },
          { text: "(", scopes: [] },
          { text: "SOME_CONSTANT", scopes: ["constant"] },
          { text: ", ", scopes: [] },
          { text: "x", scopes: ["variable"] },
          { text: ")", scopes: [] },
        ],
      ]);
    });

    it("handles nodes that start before their first child and end after their last child", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, pythonGrammarPath, pythonConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (string) @string
        (interpolation) @embedded
        ["{" "}"] @punctuation
      `,
      );

      // The interpolation node `{d}` has one named child, the identifier `d`,
      // and that child starts later and ends earlier than the interpolation.
      buffer.setText('a = f"bc{d}ef"');

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      expectTokensToEqual(editor, [
        [
          { text: "a = ", scopes: [] },
          { text: 'f"bc', scopes: ["string"] },
          { text: "{", scopes: ["string", "embedded", "punctuation"] },
          { text: "d", scopes: ["string", "embedded"] },
          { text: "}", scopes: ["string", "embedded", "punctuation"] },
          { text: 'ef"', scopes: ["string"] },
        ],
      ]);
    });

    describe("when a highlighting query changes after load", () => {
      it("updates the highlighting to reflect the new content", async () => {
        const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        await grammar.setQueryForTest(
          "highlightsQuery",
          scm`
          (identifier) @variable
        `,
        );

        buffer.setText("abc;");

        const languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          buffer,
          grammar,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
        await wait(0);

        expectTokensToEqual(editor, [
          [
            { text: "abc", scopes: ["variable"] },
            { text: ";", scopes: [] },
          ],
        ]);

        // Set up a promise that resolves when highlighting updates after a
        // query change.
        let highlightingDidUpdate = new Promise((resolve) => {
          let disposable = languageMode.onDidChangeHighlighting(() => {
            disposable.dispose();
            resolve();
          });
        });

        // Change the highlighting query.
        await grammar.setQueryForTest(
          "highlightsQuery",
          scm`
          (identifier) @constant
        `,
        );
        await highlightingDidUpdate;

        // The language mode should automatically reload the query.
        expectTokensToEqual(editor, [
          [
            { text: "abc", scopes: ["constant"] },
            { text: ";", scopes: [] },
          ],
        ]);
      });
    });

    describe("initial parsing budgets and immutable snapshots", () => {
      async function buildMode(source, options = {}) {
        grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
        buffer.setText(source);
        const mode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
          ...options,
        });
        buffer.setLanguageMode(mode);
        await mode.ready;
        return mode;
      }

      it("passes an immutable piece snapshot and retains text for large nodes", async (t) => {
        const contents = "x".repeat(20000);
        const source = "const value = \u0060" + contents + "\u0060;";
        const mode = await buildMode(source);
        const parser = mode.getRootParser();
        t.mock.method(parser, "parseSync");
        const tree = mode.parse(mode.rootLanguage, null, null);
        assert.equal(parser.parseSync.mock.calls.at(-1).arguments[0], buffer.getTextSnapshot());
        const template = tree.rootNode.descendantsOfType("template_string")[0];
        t.mock.method(buffer, "getText");
        assert.equal(template.text, "\u0060" + contents + "\u0060");
        assert.equal(buffer.getText.mock.callCount(), 0);
      });

      it("keeps the preceding tree, nodes and cursors valid after incremental parsing", async () => {
        const mode = await buildMode("const value = 1;");
        const before = mode.tree;
        const root = before.rootNode;
        const cursor = root.walk();
        buffer.append("\nvalue++;");
        assert.notEqual(mode.tree, before);
        assert.equal(root.text, "const value = 1;");
        assert.equal(cursor.nodeText, root.text);
        assert.equal(before.rootNode.hasChanges, false);
        assert.equal(mode.tree.rootNode.text, "const value = 1;\nvalue++;");
      });

      it("publishes the newest revision after a reentrant edit during highlighting publication", async () => {
        const source = "const payload = \u0060" + "x".repeat(1024 * 1024) + "\u0060;";
        const mode = await buildMode(source);
        const before = mode.tree;
        let inserted = false;
        const subscription = mode.onDidChangeHighlighting(() => {
          if (inserted) return;
          inserted = true;
          buffer.append("\nconst gamma = 2;");
        });
        try {
          buffer.append("\nconst beta = 1;");
          await mode.atGrammarSettlement();
          assert.equal(mode.tree.revision, buffer.getTextRevision());
          assert.equal(mode.tree.rootNode.hasError, false);
          assert.ok(
            isEqual(
              mode.tree.rootNode.descendantsOfType("identifier").map((node) => node.text),
              ["payload", "beta", "gamma"],
            ),
          );
          assert.equal(before.rootNode.text, source);
        } finally {
          subscription.dispose();
        }
      });

      it("uses asynchronous slices for initial loading but synchronous edits with a zero load budget", async (t) => {
        grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
        buffer.setText("function f(a, b) { return a + b; }\n".repeat(100));
        const mode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
          syncTimeoutMicros: 0,
        });
        t.mock.method(mode, "parseAsync");
        buffer.setLanguageMode(mode);
        await mode.ready;
        assert.notEqual(mode.parseAsync.mock.callCount(), 0);
        assert.equal(typeof mode.parseAsync.mock.calls.at(-1).result.then, "function");
        mode.parseAsync.mock.resetCalls();
        t.mock.method(mode, "parse");
        buffer.insert([0, 0], ";");
        assert.equal(mode.parseAsync.mock.callCount(), 0);
        assert.notEqual(mode.parse.mock.callCount(), 0);
        assert.equal(mode.publicationPending, false);
        assert.equal(mode.tree.revision, buffer.getTextRevision());
        assert.equal(mode.tree.rootNode.hasError, false);
      });
    });

    describe("predicate robustness", () => {
      let languageMode;

      beforeEach((t) => {
        ScopeResolver._clearPredicateWarnings();
        t.mock.method(lumine.window, "isDevMode", () => true);
        t.mock.method(console, "warn", () => {});
        grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      });

      async function useHighlightsQuery(query) {
        await grammar.setQueryForTest("highlightsQuery", query);
        languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
      }

      function resolverWarnings() {
        return console.warn.mock.calls
          .map((call) => call.arguments)
          .filter((args) => String(args[0]).includes("ScopeResolver"));
      }

      it("warns once about unknown test/capture/adjustment keys without affecting rendering", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! test.bogusThing true))
        `);

        expectTokensToEqual(editor, [
          [
            { text: "abc", scopes: ["variable"] },
            { text: ";", scopes: [] },
          ],
        ]);
        assert.equal(resolverWarnings().length, 1);
        assert.ok(resolverWarnings()[0][0].includes('unknown scope test "test.bogusThing"'));

        // A re-highlight does not warn again.
        buffer.append(" def;");
        await languageMode.atTransactionEnd();
        assert.equal(resolverWarnings().length, 1);
      });

      it("warns about unknown un-namespaced #is? tests and keeps the capture", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#is? test.bogusThing))
        `);

        expectTokensToEqual(editor, [
          [
            { text: "abc", scopes: ["variable"] },
            { text: ";", scopes: [] },
          ],
        ]);
        assert.equal(resolverWarnings().length, 1);
        assert.ok(resolverWarnings()[0][0].includes("#is? predicate"));
      });

      it("drops only the captures of an invalid adjustment regex", async () => {
        buffer.setText("abc; 123;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.startAndEndAroundFirstMatchOf "(?"))
          ((number) @constant)
        `);

        expectTokensToEqual(editor, [
          [
            { text: "abc; ", scopes: [] },
            { text: "123", scopes: ["constant"] },
            { text: ";", scopes: [] },
          ],
        ]);
        assert.equal(resolverWarnings().length, 1);
        assert.ok(resolverWarnings()[0][0].includes("invalid regular expression"));
      });

      it("treats a valueless test predicate as a failed test instead of crashing", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#is? test.type))
        `);

        expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
        assert.equal(resolverWarnings().length, 1);
        assert.ok(resolverWarnings()[0][0].includes('scope test "test.type" threw'));
      });

      it("drops the capture of a valueless adjustment instead of crashing", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.startAt))
        `);

        expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
        assert.equal(resolverWarnings().length, 1);
        assert.ok(resolverWarnings()[0][0].includes('adjustment "adjust.startAt" threw'));
      });

      it("warns about (and honors) a range that exceeds its capture, even in dev mode", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.offsetEnd 1))
        `);

        // Dev mode used to throw from inside the highlight pass here; now it
        // warns and proceeds exactly like production.
        expectTokensToEqual(editor, [[{ text: "abc;", scopes: ["variable"] }]]);
        let exceededWarnings = console.warn.mock.calls
          .map((call) => call.arguments)
          .filter((args) => String(args[0]).includes("Cannot extend past original range"));
        assert.ok(exceededWarnings.length > 0);
      });

      it("drops captures whose adjusted range degenerates to invalid", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.offsetEnd -9999))
        `);

        expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
      });
    });

    describe("when the buffer changes during a parse", () => {
      // `syncTimeoutMicros: 10` forces every parse past the synchronous budget,
      // so the second edit below lands while the parse the first started is
      // still in flight. What has to hold is that the layer re-parses once that
      // parse completes rather than settling on the text it was parsing.
      it("re-parses against the final text when an edit lands mid-parse", async () => {
        const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        await grammar.setQueryForTest(
          "highlightsQuery",
          `
          (identifier) @variable
        `,
        );

        buffer.setText("abc;");

        const languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          buffer,
          grammar,
          syncTimeoutMicros: 10,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.atTransactionEnd();

        expectTokensToEqual(editor, [
          [
            { text: "abc", scopes: ["variable"] },
            { text: ";", scopes: [] },
          ],
        ]);

        // No await between the two edits: the second is the one that has to
        // survive the in-flight parse.
        buffer.setTextInRange(
          [
            [0, 3],
            [0, 3],
          ],
          "()",
        );
        buffer.setTextInRange(
          [
            [0, 0],
            [0, 0],
          ],
          "new ",
        );

        await languageMode.atTransactionEnd();

        assert.equal(buffer.getText(), "new abc();");
        expectTokensToEqual(editor, [
          [
            { text: "new ", scopes: [] },
            { text: "abc", scopes: ["variable"] },
            { text: "();", scopes: [] },
          ],
        ]);
      });
    });

    describe("when changes are small enough to be re-parsed synchronously", () => {
      it("can incorporate multiple consecutive synchronous updates", async () => {
        const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        await grammar.setQueryForTest(
          "highlightsQuery",
          `
          (call_expression
            (member_expression
              (property_identifier) @method)
              (#set! capture.final true))

          ((property_identifier) @property
            (#set! capture.final true))

          (call_expression (identifier) @function)
        `,
        );

        const languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
        await wait(0);

        buffer.setText("a");
        expectTokensToEqual(editor, [[{ text: "a", scopes: [] }]]);

        buffer.append(".");
        expectTokensToEqual(editor, [[{ text: "a.", scopes: [] }]]);

        buffer.append("b");

        // TODO: The need to defer injection layer highlighting while we load
        // those layers' language modules means that we can't actually do
        // synchronous highlighting in 100% of cases and sometimes have to
        // settle for incredibly-fast-but-technically-async highlighting.
        await languageMode.atTransactionEnd();
        expectTokensToEqual(editor, [
          [
            { text: "a.", scopes: [] },
            { text: "b", scopes: ["property"] },
          ],
        ]);

        buffer.append("()");
        await languageMode.atTransactionEnd();

        expectTokensToEqual(editor, [
          [
            { text: "a.", scopes: [] },
            { text: "b", scopes: ["method"] },
            { text: "()", scopes: [] },
          ],
        ]);

        buffer.delete([
          [0, 1],
          [0, 2],
        ]);
        await languageMode.atTransactionEnd();
        expectTokensToEqual(editor, [
          [
            { text: "ab", scopes: ["function"] },
            { text: "()", scopes: [] },
          ],
        ]);
      });
    });

    describe("injectionPoints and injectionPatterns", () => {
      let jsGrammar, htmlGrammar;

      beforeEach(async () => {
        let tempJsConfig = { ...jsConfig, injectionNames: ["js", "javascript"] };
        jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, tempJsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
        );

        jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);
        jsGrammar.addInjectionPoint(HTML_INNERHTML_ASSIGNMENT_INJECTION_POINT);
        jsGrammar.addInjectionPoint(JSDOC_INJECTION_POINT);

        let tempHtmlConfig = { ...htmlConfig, injectionNames: ["html"] };
        htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, tempHtmlConfig);

        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
        );

        htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
      });

      describe("initial injection update scheduling", () => {
        let failingIdentifierText;

        beforeEach(async () => {
          failingIdentifierText = null;
          jsGrammar.addInjectionPoint({
            type: "identifier",
            language: () => "html",
            content(node) {
              if (node.text === failingIdentifierText) {
                throw new Error("broken adopted injection update");
              }
              return node;
            },
            includeChildren: true,
            languageScope: null,
          });
          lumine.grammars.addGrammar(jsGrammar);
          lumine.grammars.addGrammar(htmlGrammar);
          grammar = jsGrammar;
          await Promise.all([jsGrammar.getLanguage(), htmlGrammar.getLanguage()]);
        });

        function startLanguageMode(text, options = {}) {
          buffer.setText(text);
          const languageMode = new TreeSitterLanguageMode({
            grammar: jsGrammar,
            buffer,
            config: lumine.config,
            grammars: lumine.grammars,
            ...options,
          });
          buffer.setLanguageMode(languageMode);
          return languageMode;
        }

        it("commits every layer before yielding and budgets their first updates together", async (t) => {
          const yieldResolvers = [];
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            () =>
              new Promise((resolve) => {
                yieldResolvers.push(resolve);
              }),
          );

          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
            syncTimeoutMicros: 0,
          });
          let readySettled = false;
          languageMode.ready.then(() => (readySettled = true));
          await waitForCondition(() => yieldResolvers.length === 1);

          const layers = languageMode.getAllInjectionLayers();
          assert.equal(layers.length, 3);
          assert.equal(
            layers.every((layer) => layer.tree === null),
            true,
          );
          assert.equal(readySettled, false);

          const updateStarts = [];
          for (const layer of layers) {
            const performUpdate = layer._performUpdate.bind(layer);
            t.mock.method(layer, "_performUpdate", (...args) => {
              updateStarts.push(layer);
              return performUpdate(...args);
            });
          }
          const initialDepths = [];
          const parseAsync = languageMode.parseAsync.bind(languageMode);
          t.mock.method(languageMode, "parseAsync", (...args) => {
            initialDepths.push(args[3]?.depth);
            return parseAsync(...args);
          });

          yieldResolvers.shift()();
          await waitForCondition(() => updateStarts.length === 1 && yieldResolvers.length === 1);
          assert.equal(readySettled, false);

          yieldResolvers.shift()();
          await waitForCondition(() => updateStarts.length === 2 && yieldResolvers.length === 1);
          assert.equal(readySettled, false);

          yieldResolvers.shift()();
          await languageMode.ready;

          assert.equal(updateStarts.length, 3);
          assert.ok(isEqual(initialDepths, [1, 1, 1]));
          assert.equal(
            layers.every((layer) => layer.tree !== null),
            true,
          );
          assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
          assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
        });

        it("cancels first updates that are still queued when destroyed", async (t) => {
          const yieldResolvers = [];
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            () =>
              new Promise((resolve) => {
                yieldResolvers.push(resolve);
              }),
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => yieldResolvers.length === 1);

          const layers = languageMode.getAllInjectionLayers();
          const updateStarts = [];
          for (const layer of layers) {
            t.mock.method(layer, "_performUpdate", () => {
              updateStarts.push(layer);
            });
          }
          const drainPromise = languageMode.initialInjectionUpdateDrainPromise;

          languageMode.destroy();
          yieldResolvers.shift()();
          await Promise.all([languageMode.ready, drainPromise]);

          assert.equal(updateStarts.length, 0);
          assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
          assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
          assert.equal(languageMode.parsersByLanguage.size, 0);
        });

        it("settles an edited transaction when destroyed with first updates queued", async (t) => {
          let resumeFirstYield;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            () =>
              new Promise((resolve) => {
                resumeFirstYield = resolve;
              }),
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeFirstYield));

          buffer.setText("final;");
          const transactionPromise = languageMode.nextTransaction;
          assert.notEqual(languageMode.resolveNextTransaction, null);

          languageMode.destroy();
          resumeFirstYield();
          await Promise.all([languageMode.ready, transactionPromise]);
          await languageMode.atTransactionEnd();

          assert.equal(languageMode.pendingTransactionRanges.ranges.length, 0);
          assert.equal(languageMode.resolveNextTransaction, null);
          assert.equal(languageMode.transactionChangeCount, 0);
          assert.equal(languageMode.autoIndentRequests, 0);
        });

        it("adopts edits made while first injection updates are queued", async (t) => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            function () {
              if (!resumeFirstYield) {
                return new Promise((resolve) => {
                  resumeFirstYield = resolve;
                });
              }
              return realYield.call(this);
            },
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeFirstYield));
          assert.equal(languageMode.getAllInjectionLayers().length, 3);

          buffer.setText("final;");
          resumeFirstYield();
          await languageMode.ready;
          const transaction = await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          assert.equal(transaction.parseError, null);
          assert.equal(finalLayers.length, 1);
          assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
          assert.notEqual(finalLayers[0].tree, null);
        });

        it("keeps a completed child dirty until the owning update finishes an adopted edit", async (t) => {
          let yieldCount = 0;
          let resumeAfterFirstUpdate;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            function () {
              yieldCount++;
              if (yieldCount === 1) return Promise.resolve();
              if (yieldCount === 2) {
                return new Promise((resolve) => {
                  resumeAfterFirstUpdate = resolve;
                });
              }
              return realYield.call(this);
            },
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeAfterFirstUpdate));
          await waitForCondition(() =>
            languageMode.getAllInjectionLayers().some((layer) => layer.tree !== null),
          );
          const completedLayer = languageMode
            .getAllInjectionLayers()
            .find((layer) => layer.tree !== null);
          const editColumn = completedLayer.getExtent().start.column + 1;

          buffer.setTextInRange(
            [
              [0, editColumn],
              [0, editColumn + 1],
            ],
            "x",
          );
          await wait(0);

          assert.equal(completedLayer.treeIsDirty, true);
          assert.notEqual(completedLayer.editedRange, null);

          resumeAfterFirstUpdate();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          assert.ok(languageMode.getAllInjectionLayers().includes(completedLayer));
          assert.equal(completedLayer.treeIsDirty, false);
          assert.equal(completedLayer.editedRange, null);
        });

        it("reconciles the replacement parent tree after queued children abort", async (t) => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            function () {
              if (!resumeFirstYield) {
                return new Promise((resolve) => {
                  resumeFirstYield = resolve;
                });
              }
              return realYield.call(this);
            },
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeFirstYield));

          buffer.setText("final;");
          const rootLayer = languageMode.rootLanguageLayer;
          const replacementTree = rootLayer.getOrParseTree();
          assert.notEqual(rootLayer.tree, replacementTree);
          assert.equal(replacementTree.revision, buffer.getTextRevision());
          assert.equal(replacementTree.rootNode.hasChanges, false);

          resumeFirstYield();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          assert.equal(finalLayers.length, 1);
          assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
          assert.notEqual(finalLayers[0].tree, null);
        });

        it("reconciles a replacement parent tree after a child update has started", async (t) => {
          const yieldResolvers = [];
          let useRealYields = false;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            function () {
              if (useRealYields) return realYield.call(this);
              return new Promise((resolve) => {
                yieldResolvers.push(resolve);
              });
            },
          );
          const languageMode = startLanguageMode("first; second; third;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => yieldResolvers.length === 1);
          const firstLayer = languageMode.getAllInjectionLayers()[0];
          const rootLayer = languageMode.rootLanguageLayer;
          let finishParsedChild;
          let staleChildTree;
          let holdFirstChildParse = true;
          const parseAsync = languageMode.parseAsync.bind(languageMode);
          t.mock.method(languageMode, "parseAsync", (...args) => {
            const result = parseAsync(...args);
            if (!holdFirstChildParse) return result;
            holdFirstChildParse = false;
            return Promise.resolve(result).then(
              (tree) =>
                new Promise((resolve) => {
                  staleChildTree = tree;
                  assert.equal(staleChildTree.rootNode.text, "first");
                  finishParsedChild = () => resolve(tree);
                }),
            );
          });
          t.mock.method(firstLayer, "setCurrentRanges");
          t.mock.method(languageMode, "emitRangeUpdate");
          t.mock.method(languageMode, "emitFoldUpdate");

          let resumeParentRetry;
          const performRootUpdate = rootLayer._performUpdate.bind(rootLayer);
          t.mock.method(
            rootLayer,
            "_performUpdate",
            (...args) =>
              new Promise((resolve, reject) => {
                resumeParentRetry = () => {
                  Promise.resolve(performRootUpdate(...args)).then(resolve, reject);
                };
              }),
          );

          yieldResolvers.shift()();
          await waitForCondition(() => Boolean(finishParsedChild) && yieldResolvers.length === 1);
          assert.equal(firstLayer.tree, null);

          buffer.setText("final;");
          const replacementTree = rootLayer.getOrParseTree();
          assert.notEqual(rootLayer.tree, replacementTree);
          assert.equal(replacementTree.revision, buffer.getTextRevision());
          assert.equal(replacementTree.rootNode.hasChanges, false);

          finishParsedChild();
          yieldResolvers.shift()();
          await waitForCondition(() => yieldResolvers.length === 1);
          yieldResolvers.shift()();
          await waitForCondition(() => Boolean(resumeParentRetry));

          assert.equal(staleChildTree.rootNode.text, "first");
          assert.equal(staleChildTree.rootNode.hasChanges, false);
          assert.equal(firstLayer.tree, null);
          assert.equal(firstLayer.currentRangesLayer.getMarkerCount(), 0);
          assert.equal(firstLayer.setCurrentRanges.mock.callCount(), 0);
          assert.equal(languageMode.emitRangeUpdate.mock.callCount(), 0);
          assert.equal(languageMode.emitFoldUpdate.mock.callCount(), 0);

          useRealYields = true;
          resumeParentRetry();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          assert.equal(finalLayers.length, 1);
          assert.equal(buffer.getTextInRange(finalLayers[0].getExtent()), "final");
          assert.notEqual(finalLayers[0].tree, null);
        });

        it("settles an adopted transaction when a queued update ultimately fails", async (t) => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          t.mock.method(
            TreeSitterLanguageMode.prototype,
            "_yieldForInitialInjectionUpdates",
            function () {
              if (!resumeFirstYield) {
                return new Promise((resolve) => {
                  resumeFirstYield = resolve;
                });
              }
              return realYield.call(this);
            },
          );
          t.mock.method(console, "error", () => {});
          const languageMode = startLanguageMode("first; second;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeFirstYield));

          failingIdentifierText = "broken";
          buffer.setText("broken;");
          const transactionPromise = languageMode.nextTransaction;
          resumeFirstYield();

          await assert.rejects(languageMode.ready, { message: /broken adopted injection update/ });
          await assert.doesNotReject(transactionPromise);

          assert.equal(
            languageMode.lastTransactionParseError.message,
            "broken adopted injection update",
          );
          assert.equal(languageMode.lastTransactionChangeCount, 1);
          assert.equal(languageMode.resolveNextTransaction, null);
          assert.equal(languageMode.transactionChangeCount, 0);
          assert.equal(languageMode.autoIndentRequests, 0);
          assert.equal(languageMode.pendingTransactionRanges.ranges.length, 0);
          assert.ok(
            console.error.mock.calls.some((call) =>
              isDeepStrictEqual(call.arguments, [
                "Tree-sitter update failed",
                languageMode.lastTransactionParseError,
              ]),
            ),
          );
        });

        it("continues draining after one scheduled update fails", async () => {
          const languageMode = startLanguageMode("", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await languageMode.ready;
          const calls = [];
          const firstPromise = languageMode.scheduleInitialInjectionUpdate(() => {
            calls.push("first");
            return Promise.reject(new Error("broken scheduled update"));
          });
          const secondPromise = languageMode.scheduleInitialInjectionUpdate(() => {
            calls.push("second");
            return "complete";
          });

          await assert.rejects(firstPromise, { message: /broken scheduled update/ });
          await Promise.resolve(secondPromise).then((result) =>
            assert.deepEqual(result, "complete"),
          );

          assert.ok(isEqual(calls, ["first", "second"]));
          assert.equal(languageMode.pendingInitialInjectionUpdates.length, 0);
          assert.equal(languageMode.initialInjectionUpdateDrainPromise, null);
        });

        it("bypasses the initial-injection scheduler for the root and reused layers", async (t) => {
          const scheduleUpdate = t.mock.method(
            TreeSitterLanguageMode.prototype,
            "scheduleInitialInjectionUpdate",
          );
          const languageMode = startLanguageMode("first;");
          await languageMode.ready;

          assert.equal(scheduleUpdate.mock.callCount(), 1);
          const originalLayer = languageMode.getAllInjectionLayers()[0];
          scheduleUpdate.mock.resetCalls();

          buffer.setTextInRange(
            [
              [0, 1],
              [0, 2],
            ],
            "x",
          );
          await languageMode.atTransactionEnd();

          assert.equal(scheduleUpdate.mock.callCount(), 0);
          assert.ok(isEqual(languageMode.getAllInjectionLayers(), [originalLayer]));
        });
      });

      describe("routing buffer changes to injection layers", () => {
        function retainTree(tree) {
          const node = tree.rootNode;
          const expected = [
            node.text,
            node.startIndex,
            node.endIndex,
            node.startPosition,
            node.endPosition,
          ];
          return () => {
            assert.ok(
              isEqual(
                [node.text, node.startIndex, node.endIndex, node.startPosition, node.endPosition],
                expected,
              ),
            );
            assert.equal(node.hasChanges, false);
          };
        }
        async function startTemplateLanguageMode(text) {
          lumine.grammars.addGrammar(jsGrammar);
          lumine.grammars.addGrammar(htmlGrammar);
          grammar = jsGrammar;
          buffer.setText(text);
          const languageMode = new TreeSitterLanguageMode({
            grammar: jsGrammar,
            buffer,
            config: lumine.config,
            grammars: lumine.grammars,
          });
          buffer.setLanguageMode(languageMode);
          await languageMode.ready;
          return languageMode;
        }

        function htmlLayers(languageMode) {
          return languageMode
            .getAllInjectionLayers()
            .filter((layer) => layer.grammar === htmlGrammar)
            .sort((a, b) => a.getExtent().compare(b.getExtent()));
        }

        function rangeSnapshot(layer) {
          return layer.getCurrentRanges().map((range) => ({
            start: [range.start.row, range.start.column],
            end: [range.end.row, range.end.column],
          }));
        }

        function sortedRangeMarkers(layer) {
          return layer.currentRangesLayer
            .getMarkers()
            .sort((a, b) => a.getRange().compare(b.getRange()));
        }

        it("skips syntax updates but invalidates folds when a suffix edit starts after its outer marker", async (t) => {
          const languageMode = await startTemplateLanguageMode(
            "const value = html `<div>text</div>`; const suffix = tailValue;",
          );
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;
          const originalRanges = htmlLayer.getCurrentRanges();
          const cachedBoundaries = { cached: true };
          const cachedBoundaryRange = htmlLayer.getExtent();
          htmlLayer.foldResolver.boundaries = cachedBoundaries;
          htmlLayer.foldResolver.boundariesRange = cachedBoundaryRange;
          htmlLayer.foldResolver.dividedFoldEndsByStartNodeId.set(7, [new Point(0, 0)]);

          t.mock.method(htmlLayer, "handleTextChange");
          const originalTreeRetained = retainTree(originalTree);
          t.mock.method(htmlLayer.foldResolver, "reset");

          buffer.setTextInRange(buffer.findSync("tailValue"), "tailValues");
          await languageMode.atTransactionEnd();

          assert.equal(htmlLayer.handleTextChange.mock.callCount(), 0);
          originalTreeRetained();
          assert.equal(htmlLayer.foldResolver.reset.mock.callCount(), 1);
          assert.notEqual(htmlLayer.tree, originalTree);
          assert.equal(htmlLayer.getCurrentRanges(), originalRanges);
          assert.equal(htmlLayer.foldResolver.boundaries, null);
          assert.equal(htmlLayer.foldResolver.boundariesRange, null);
          assert.equal(htmlLayer.foldResolver.dividedFoldEndsByStartNodeId.size, 0);
        });

        it("skips an earlier sibling but translates a later sibling", async (t) => {
          const languageMode = await startTemplateLanguageMode(
            "const first = html `<a></a>`; const middle = between; const second = html `<b></b>`;",
          );
          const [firstLayer, secondLayer] = htmlLayers(languageMode);
          const firstTree = firstLayer.tree;
          const secondTree = secondLayer.tree;
          const firstRanges = firstLayer.getCurrentRanges();
          const secondRangesBefore = rangeSnapshot(secondLayer);
          const firstRootStartIndex = firstTree.rootNode.startIndex;
          const secondRootStartIndex = secondTree.rootNode.startIndex;
          const replacement = "betweenValue";
          const delta = replacement.length - "between".length;

          t.mock.method(firstLayer, "handleTextChange");
          t.mock.method(secondLayer, "handleTextChange");
          const firstTreeRetained = retainTree(firstTree);
          const secondTreeRetained = retainTree(secondTree);

          buffer.setTextInRange(buffer.findSync("between"), replacement);
          await languageMode.atTransactionEnd();

          assert.equal(firstLayer.handleTextChange.mock.callCount(), 0);
          firstTreeRetained();
          assert.notEqual(firstLayer.tree, firstTree);
          assert.equal(firstTree.rootNode.startIndex, firstRootStartIndex);
          assert.equal(firstLayer.getCurrentRanges(), firstRanges);

          assert.equal(secondLayer.handleTextChange.mock.callCount(), 1);
          secondTreeRetained();
          assert.notEqual(secondLayer.tree, secondTree);
          assert.equal(secondLayer.tree.rootNode.startIndex, secondRootStartIndex + delta);
          assert.deepEqual(
            rangeSnapshot(secondLayer),
            secondRangesBefore.map((range) => ({
              start: [range.start[0], range.start[1] + delta],
              end: [range.end[0], range.end[1] + delta],
            })),
          );
        });

        it("translates an injection when text is inserted before it", async (t) => {
          const languageMode = await startTemplateLanguageMode("const value = html `<a></a>`;");
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;
          const rootStartIndex = originalTree.rootNode.startIndex;
          const rootStartPosition = originalTree.rootNode.startPosition;
          const rangesBefore = rangeSnapshot(htmlLayer);

          t.mock.method(htmlLayer, "handleTextChange");
          const originalTreeRetained = retainTree(originalTree);

          buffer.insert([0, 0], "\n");
          await languageMode.atTransactionEnd();

          assert.equal(htmlLayer.handleTextChange.mock.callCount(), 1);
          originalTreeRetained();
          assert.notEqual(htmlLayer.tree, originalTree);
          assert.equal(htmlLayer.tree.rootNode.startIndex, rootStartIndex + 1);
          assert.ok(
            isEqual(htmlLayer.tree.rootNode.startPosition, {
              row: rootStartPosition.row + 1,
              column: rootStartPosition.column,
            }),
          );
          assert.deepEqual(
            rangeSnapshot(htmlLayer),
            rangesBefore.map((range) => ({
              start: [range.start[0] + 1, range.start[1]],
              end: [range.end[0] + 1, range.end[1]],
            })),
          );
        });

        it("keeps the full update path for an edit inside an injection", async (t) => {
          const languageMode = await startTemplateLanguageMode("const value = html `<a>text</a>`;");
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;

          t.mock.method(htmlLayer, "handleTextChange");
          const originalTreeRetained = retainTree(originalTree);
          t.mock.method(htmlLayer.foldResolver, "reset");
          t.mock.method(htmlLayer, "update");

          buffer.setTextInRange(buffer.findSync("<a>"), "<i>");
          await languageMode.atTransactionEnd();

          assert.equal(htmlLayer.handleTextChange.mock.callCount(), 1);
          originalTreeRetained();
          assert.notEqual(htmlLayer.foldResolver.reset.mock.callCount(), 0);
          assert.equal(htmlLayer.update.mock.callCount(), 1);
          assert.ok(htmlLayers(languageMode).includes(htmlLayer));
          assert.ok(
            htmlLayer
              .getCurrentRanges()
              .map((range) => buffer.getTextInRange(range))
              .join("")
              .includes("<i>"),
          );
        });

        it("updates disjoint included ranges when an edit lands in their gap", async (t) => {
          const languageMode = await startTemplateLanguageMode(
            "const value = html `<b>${name}</b>`;",
          );
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;
          const originalMarkers = sortedRangeMarkers(htmlLayer);
          const rangesBefore = rangeSnapshot(htmlLayer);
          const replacement = "longName";
          const delta = replacement.length - "name".length;
          assert.equal(originalMarkers.length, 2);

          t.mock.method(htmlLayer, "handleTextChange");
          const originalTreeRetained = retainTree(originalTree);
          t.mock.method(htmlLayer, "update");

          buffer.setTextInRange(buffer.findSync("name"), replacement);
          await languageMode.atTransactionEnd();

          assert.equal(htmlLayer.handleTextChange.mock.callCount(), 1);
          originalTreeRetained();
          assert.equal(htmlLayer.update.mock.callCount(), 1);
          assert.ok(isEqual(sortedRangeMarkers(htmlLayer), originalMarkers));
          assert.ok(
            isEqual(rangeSnapshot(htmlLayer), [
              rangesBefore[0],
              {
                start: [rangesBefore[1].start[0], rangesBefore[1].start[1] + delta],
                end: [rangesBefore[1].end[0], rangesBefore[1].end[1] + delta],
              },
            ]),
          );
        });

        it("does not skip insertions that touch injection boundaries", async (t) => {
          const languageMode = await startTemplateLanguageMode(
            "const first = html `<a></a>`; const second = html `<b></b>`;",
          );
          const [firstLayer, secondLayer] = htmlLayers(languageMode);
          const firstTree = firstLayer.tree;
          const secondTree = secondLayer.tree;

          t.mock.method(firstLayer, "handleTextChange");
          t.mock.method(secondLayer, "handleTextChange");
          const firstTreeRetained = retainTree(firstTree);
          const secondTreeRetained = retainTree(secondTree);

          buffer.transact(() => {
            buffer.insert(firstLayer.getExtent().start, " ");
            buffer.insert(secondLayer.getExtent().end, " ");
          });

          assert.equal(firstLayer.handleTextChange.mock.callCount(), 1);
          firstTreeRetained();
          assert.equal(secondLayer.handleTextChange.mock.callCount(), 2);
          secondTreeRetained();
          await languageMode.atTransactionEnd();
        });

        it("keeps an earlier dirty edit when a later suffix edit is skipped", async (t) => {
          const languageMode = await startTemplateLanguageMode(
            "const value = html `<a>text</a>`; const suffix = tailValue;",
          );
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;

          t.mock.method(htmlLayer, "handleTextChange");
          const originalTreeRetained = retainTree(originalTree);
          t.mock.method(htmlLayer.foldResolver, "reset");
          t.mock.method(htmlLayer, "update");

          buffer.transact(() => {
            buffer.setTextInRange(buffer.findSync("<a>"), "<b>");
            buffer.setTextInRange(buffer.findSync("tailValue"), "tailValues");
          });

          assert.equal(htmlLayer.handleTextChange.mock.callCount(), 1);
          originalTreeRetained();
          assert.notEqual(htmlLayer.foldResolver.reset.mock.callCount(), 0);
          await languageMode.atTransactionEnd();

          assert.equal(htmlLayer.update.mock.callCount(), 1);
          assert.ok(htmlLayers(languageMode).includes(htmlLayer));
          assert.equal(htmlLayer.treeIsDirty, false);
          assert.equal(htmlLayer.editedRange, null);
          assert.ok(
            htmlLayer
              .getCurrentRanges()
              .map((range) => buffer.getTextInRange(range))
              .join("")
              .includes("<b>"),
          );
        });
      });

      it("orders coterminous injection layers from deepest to shallowest", async () => {
        buffer.setText("abc");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const shallowLayer = { depth: 1, destroy() {} };
        const deepLayer = { depth: 2, destroy() {} };
        const shallowMarker = languageMode.injectionsMarkerLayer.markRange([
          [0, 0],
          [0, 3],
        ]);
        const deepMarker = languageMode.injectionsMarkerLayer.markRange([
          [0, 0],
          [0, 3],
        ]);
        shallowMarker.languageLayer = shallowLayer;
        deepMarker.languageLayer = deepLayer;

        assert.ok(isEqual(languageMode.injectionLayersAtPoint([0, 1]), [deepLayer, shallowLayer]));
      });

      it("yields while collecting injection candidates without losing or duplicating nodes", async (t) => {
        const seen = [];
        for (const type of ["identifier", "template_string"]) {
          jsGrammar.addInjectionPoint({
            type,
            language(node) {
              seen.push(`${node.type}:${node.startPosition.row}`);
            },
            content(node) {
              return node;
            },
          });
        }

        buffer.setText("a;\nconst value = `\nb\nc\n`;\nd;");
        t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkRows: 1,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.notEqual(languageMode._yieldForInjectionCandidateScan.mock.callCount(), 0);
        assert.ok(
          isEqual(seen, ["identifier:0", "identifier:1", "template_string:1", "identifier:5"]),
        );
      });

      it("yields while collecting candidates from one very long row", async (t) => {
        const identifiers = Array.from({ length: 80 }, (_, index) => `value${index}`);
        const seen = [];
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language(node) {
            seen.push(node.text);
          },
          content(node) {
            return node;
          },
        });
        buffer.setText(identifiers.map((identifier) => `${identifier};`).join(""));
        t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan");
        t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkCodeUnits: 64,
          injectionReconcileChunkSize: 10,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.notEqual(languageMode._yieldForInjectionCandidateScan.mock.callCount(), 0);
        assert.notEqual(languageMode._yieldForInjectionReconcile.mock.callCount(), 0);
        assert.deepEqual(seen, identifiers);
      });

      it("deduplicates a Unicode node spanning several column chunks", async () => {
        const seen = [];
        for (const type of ["identifier", "string"]) {
          jsGrammar.addInjectionPoint({
            type,
            language(node) {
              seen.push(`${node.type}:${node.text}`);
            },
            content(node) {
              return node;
            },
          });
        }
        const stringContents = "🙂".repeat(80);
        buffer.setText(`const first = "${stringContents}"; const after = value;`);
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkCodeUnits: 31,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.ok(
          isEqual(seen, [
            "identifier:first",
            `string:"${stringContents}"`,
            "identifier:after",
            "identifier:value",
          ]),
        );
      });

      it("uses a candidate query for anonymous node types on long rows", async (t) => {
        const seen = [];
        jsGrammar.addInjectionPoint({
          type: "+",
          language(node) {
            seen.push(node.text);
          },
          content(node) {
            return node;
          },
        });
        t.mock.method(jsGrammar, "_getOrCreateInternalQuerySync");
        buffer.setText(Array.from({ length: 60 }, () => "value").join("+"));
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkCodeUnits: 24,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.deepEqual(
          seen,
          Array.from({ length: 59 }, () => "+"),
        );
        assert.equal(
          jsGrammar._getOrCreateInternalQuerySync.mock.calls
            .map((call) => call.arguments)
            .some(([source]) => source.includes('"+"')),
          true,
        );
      });

      it("abandons a stale reconcile plan before mutating injection layers", async (t) => {
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language() {},
          content(node) {
            return node;
          },
        });

        let resumePlan;
        const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
        t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile", function () {
          if (!resumePlan) {
            return new Promise((resolve) => {
              resumePlan = resolve;
            });
          }
          return realYield.call(this);
        });

        buffer.setText("a;b;c;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionReconcileChunkSize: 1,
        });
        buffer.setLanguageMode(languageMode);
        await waitForCondition(() => resumePlan);
        const rootLayer = languageMode.rootLanguageLayer;
        t.mock.method(rootLayer, "_commitInjectionPlan");

        buffer.setText("w;x;y;z;");
        resumePlan();
        await languageMode.ready;

        assert.equal(rootLayer._commitInjectionPlan.mock.callCount(), 1);
        assert.equal(rootLayer.childLayerMarkers.size, 0);
      });

      it("does not partially commit a reconcile plan when a callback throws", async () => {
        lumine.grammars.addGrammar(htmlGrammar);
        let contentCalls = 0;
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language: () => "html",
          content(node) {
            contentCalls++;
            if (contentCalls === 2) throw new Error("broken injection content");
            return node;
          },
          includeChildren: true,
        });
        buffer.setText("first; second;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionReconcileChunkSize: 1,
        });
        buffer.setLanguageMode(languageMode);

        await assert.rejects(languageMode.ready, { message: /broken injection content/ });
        assert.equal(languageMode.rootLanguageLayer.childLayerMarkers.size, 0);
        assert.equal(languageMode.injectionsMarkerLayer.getMarkerCount(), 0);
        assert.equal(languageMode.rootLanguageLayer.unrecognizedLanguageStrings.size, 0);
      });

      it("compiles a large-file injection candidate query only once per grammar", async (t) => {
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language() {},
          content(node) {
            return node;
          },
        });
        t.mock.method(jsGrammar, "createQuerySync");

        buffer.setText("a;\nb;\nc;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkRows: 1,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        await languageMode.rootLanguageLayer._populateInjections(buffer.getRange(), null);

        assert.equal(jsGrammar.createQuerySync.mock.callCount(), 1);
      });

      it("coalesces injection requests that arrive while the drain is busy", async (t) => {
        buffer.setText("a;b;c;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
        const rootLayer = languageMode.rootLanguageLayer;
        let releaseFirstRequest;
        const seenRanges = [];
        t.mock.method(rootLayer, "_performPopulateInjections", (range) => {
          seenRanges.push(range);
          if (seenRanges.length === 1) {
            return new Promise((resolve) => {
              releaseFirstRequest = resolve;
            });
          }
        });

        const firstPromise = rootLayer._populateInjections(new Range([0, 0], [0, 1]), null);
        const secondPromise = rootLayer._populateInjections(new Range([0, 2], [0, 3]), null);
        const thirdPromise = rootLayer._populateInjections(new Range([0, 4], [0, 5]), null);
        assert.equal(secondPromise, firstPromise);
        assert.equal(thirdPromise, firstPromise);

        releaseFirstRequest();
        await firstPromise;

        assert.ok(isEqual(seenRanges, [new Range([0, 0], [0, 1]), new Range([0, 2], [0, 5])]));
        assert.equal(rootLayer.injectionPopulationDrainPromise, null);
      });

      it("abandons a stale candidate scan and retries against the final tree", async (t) => {
        const seen = [];
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language(node) {
            seen.push(node.text);
          },
          content(node) {
            return node;
          },
        });

        let resumeFirstScan;
        const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionCandidateScan;
        t.mock.method(
          TreeSitterLanguageMode.prototype,
          "_yieldForInjectionCandidateScan",
          function () {
            if (!resumeFirstScan) {
              return new Promise((resolve) => {
                resumeFirstScan = resolve;
              });
            }
            return realYield.call(this);
          },
        );

        buffer.setText("a;\nb;\nc;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkRows: 1,
        });
        buffer.setLanguageMode(languageMode);
        await waitForCondition(() => resumeFirstScan);

        buffer.setText("w;\nx;\ny;\nz;");
        resumeFirstScan();
        await languageMode.ready;

        assert.ok(isEqual(seen, ["w", "x", "y", "z"]));
      });

      it("stops a yielded candidate scan safely when destroyed", async (t) => {
        const language = t.mock.fn();
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language,
          content(node) {
            return node;
          },
        });

        let resumeScan;
        t.mock.method(
          TreeSitterLanguageMode.prototype,
          "_yieldForInjectionCandidateScan",
          () =>
            new Promise((resolve) => {
              resumeScan = resolve;
            }),
        );

        buffer.setText("a;\nb;\nc;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkRows: 1,
        });
        buffer.setLanguageMode(languageMode);
        await waitForCondition(() => resumeScan);

        const rootLanguageLayer = languageMode.rootLanguageLayer;
        languageMode.destroy();
        resumeScan();
        await languageMode.ready;

        assert.equal(language.mock.callCount(), 0);
        assert.equal(rootLanguageLayer.destroyed, true);
        assert.equal(rootLanguageLayer.childLayerMarkers.size, 0);
      });

      it("keeps coterminous injection points distinct while reusing their layers", async () => {
        const firstInjectionPoint = {
          type: "template_string",
          language: () => "html",
          content: (node) => node,
          includeChildren: true,
          languageScope: null,
        };
        const secondInjectionPoint = {
          type: "template_string",
          language: () => "html",
          content: (node) => node,
          includeChildren: true,
          languageScope: "source.html.secondary",
          coverShallowerScopes: true,
        };
        jsGrammar.addInjectionPoint(firstInjectionPoint);
        jsGrammar.addInjectionPoint(secondInjectionPoint);

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText("const value = `<b>x</b>`;");

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionReconcileChunkSize: 1,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const layersForInjectionPoints = () =>
          languageMode
            .getAllInjectionLayers()
            .filter((layer) =>
              [firstInjectionPoint, secondInjectionPoint].includes(layer.injectionPoint),
            );
        const originalLayers = layersForInjectionPoints();
        assert.equal(originalLayers.length, 2);
        const firstLayer = originalLayers.find(
          (layer) => layer.injectionPoint === firstInjectionPoint,
        );
        const secondLayer = originalLayers.find(
          (layer) => layer.injectionPoint === secondInjectionPoint,
        );
        assert.equal(firstLayer.grammar, htmlGrammar);
        assert.equal(secondLayer.grammar, htmlGrammar);
        assert.deepEqual(firstLayer.getExtent(), secondLayer.getExtent());
        assert.equal(firstLayer.languageScope, null);
        assert.equal(secondLayer.languageScope, "source.html.secondary");

        buffer.setTextInRange(buffer.findSync("x"), "xy");
        await languageMode.atTransactionEnd();

        const updatedLayers = layersForInjectionPoints();
        assert.equal(updatedLayers.length, 2);
        assert.ok(updatedLayers.includes(firstLayer));
        assert.ok(updatedLayers.includes(secondLayer));
      });

      it("reuses included-range markers when their adapted ranges still match", async () => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText("const value = html `<b>${name}</b>`;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const htmlLayer = languageMode
          .getAllInjectionLayers()
          .find((layer) => layer.grammar === htmlGrammar);
        const originalMarkers = htmlLayer.currentRangesLayer.getMarkers();
        assert.equal(originalMarkers.length, 2);

        buffer.setTextInRange(buffer.findSync("<b>"), "<i>");
        await languageMode.atTransactionEnd();

        const updatedMarkers = htmlLayer.currentRangesLayer.getMarkers();
        assert.equal(updatedMarkers.length, 2);
        assert.ok(updatedMarkers.includes(originalMarkers[0]));
        assert.ok(updatedMarkers.includes(originalMarkers[1]));
      });

      it("highlights code inside of injection points", async () => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText('node.x = html `\na ${b}<img src="d">\n`;');

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });

        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
        await new Promise(process.nextTick);

        expectTokensToEqual(editor, [
          [
            { text: "node.", scopes: [] },
            { text: "x", scopes: ["property"] },
            { text: " = ", scopes: [] },
            { text: "html", scopes: ["function"] },
            { text: " ", scopes: [] },
            { text: "`", scopes: ["string"] },
            { text: "", scopes: ["string", "html"] },
          ],
          [
            { text: "a ", scopes: ["string", "html"] },
            { text: "${", scopes: ["string", "html", "interpolation"] },
            { text: "b", scopes: ["string", "html"] },
            { text: "}", scopes: ["string", "html", "interpolation"] },
            { text: "<", scopes: ["string", "html"] },
            { text: "img", scopes: ["string", "html", "tag"] },
            { text: " ", scopes: ["string", "html"] },
            { text: "src", scopes: ["string", "html", "attr"] },
            { text: '="d">', scopes: ["string", "html"] },
          ],
          [
            { text: "`", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);

        const range = buffer.findSync("html");
        buffer.setTextInRange(range, "xml");
        // await nextHighlightingUpdate(languageMode);
        await new Promise(process.nextTick);

        expectTokensToEqual(editor, [
          [
            { text: "node.", scopes: [] },
            { text: "x", scopes: ["property"] },
            { text: " = ", scopes: [] },
            { text: "xml", scopes: ["function"] },
            { text: " ", scopes: [] },
            { text: "`", scopes: ["string"] },
          ],
          [
            { text: "a ", scopes: ["string"] },
            { text: "${", scopes: ["string", "interpolation"] },
            { text: "b", scopes: ["string"] },
            { text: "}", scopes: ["string", "interpolation"] },
            { text: '<img src="d">', scopes: ["string"] },
          ],
          [
            { text: "`", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);
      });

      it("preserves injection scopes when rebuilding one uncached row", async (t) => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText('node.x = html `\na ${b}<img src="d">\n`;');

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
        await new Promise(process.nextTick);

        const initialScreenLines = editor.displayLayer.getScreenLines(0, 3);
        const expectedTags = initialScreenLines[1].tags;
        editor.displayLayer.cachedScreenLines.set(1, undefined);

        const buildHighlightIterator =
          languageMode.buildPresentationHighlightIterator.bind(languageMode);
        const seekCalls = [];
        t.mock.method(languageMode, "buildPresentationHighlightIterator", () => {
          const iterator = buildHighlightIterator();
          const seek = iterator.seek.bind(iterator);
          iterator.seek = (start, endRow) => {
            seekCalls.push({ start: Point(start.row, start.column), endRow });
            return seek(start, endRow);
          };
          return iterator;
        });

        const rebuiltScreenLines = editor.displayLayer.getScreenLines(0, 3);
        assert.equal(rebuiltScreenLines[1].lineText, 'a ${b}<img src="d">');
        assert.deepEqual(rebuiltScreenLines[1].tags, expectedTags);
        assert.ok(isEqual(seekCalls, [{ start: Point(1, 0), endRow: 1 }]));
      });

      it("highlights the content after injections", async () => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText("<script>\nhello();\n</script>\n<div>\n</div>");

        const languageMode = new TreeSitterLanguageMode({
          grammar: htmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [
          [
            { text: "<", scopes: ["html"] },
            { text: "script", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "hello", scopes: ["html", "function"] },
            { text: "();", scopes: ["html"] },
          ],
          [
            { text: "</", scopes: ["html"] },
            { text: "script", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "<", scopes: ["html"] },
            { text: "div", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "</", scopes: ["html"] },
            { text: "div", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
        ]);
      });

      it("updates a buffer's highlighting when a grammar with an injection alias is added", async () => {
        lumine.grammars.addGrammar(jsGrammar);

        buffer.setText('node.innerHTML = `\na ${b}<img src="d">\n`;');
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [
          [
            { text: "node.", scopes: [] },
            { text: "innerHTML", scopes: ["property"] },
            { text: " = ", scopes: [] },
            { text: "`", scopes: ["string"] },
          ],
          [
            { text: "a ", scopes: ["string"] },
            { text: "${", scopes: ["string", "interpolation"] },
            { text: "b", scopes: ["string"] },
            { text: "}", scopes: ["string", "interpolation"] },
            { text: '<img src="d">', scopes: ["string"] },
          ],
          [
            { text: "`", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);

        lumine.grammars.addGrammar(htmlGrammar);
        await languageMode.atGrammarSettlement();
        expectTokensToEqual(editor, [
          [
            { text: "node.", scopes: [] },
            { text: "innerHTML", scopes: ["property"] },
            { text: " = ", scopes: [] },
            { text: "`", scopes: ["string"] },
            { text: "", scopes: ["string", "html"] },
          ],
          [
            { text: "a ", scopes: ["string", "html"] },
            { text: "${", scopes: ["string", "html", "interpolation"] },
            { text: "b", scopes: ["string", "html"] },
            { text: "}", scopes: ["string", "html", "interpolation"] },
            { text: "<", scopes: ["string", "html"] },
            { text: "img", scopes: ["string", "html", "tag"] },
            { text: " ", scopes: ["string", "html"] },
            { text: "src", scopes: ["string", "html", "attr"] },
            { text: '="d">', scopes: ["string", "html"] },
          ],
          [
            { text: "`", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);
      });

      it("retries when an injection grammar is added during a yielded reconciliation", async (t) => {
        const injectionName = "late-reconciliation-html";
        htmlGrammar.injectionNames = [injectionName];
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language: () => injectionName,
          content: (node) => node,
          includeChildren: true,
        });

        let resumePlan;
        const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
        t.mock.method(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile", function () {
          if (!resumePlan) {
            return new Promise((resolve) => {
              resumePlan = resolve;
            });
          }
          return realYield.call(this);
        });

        lumine.grammars.addGrammar(jsGrammar);
        buffer.setText("first; second;");
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionReconcileChunkSize: 1,
        });
        buffer.setLanguageMode(languageMode);

        await waitForCondition(() => Boolean(resumePlan));
        lumine.grammars.addGrammar(htmlGrammar);
        resumePlan();
        await languageMode.ready;
        await languageMode.atGrammarSettlement();

        assert.ok(!languageMode.rootLanguageLayer.unrecognizedLanguageStrings.has(injectionName));
        assert.ok(
          languageMode
            .getAllInjectionLayers()
            .map((layer) => layer.grammar)
            .includes(htmlGrammar),
        );
      });

      it("removes active injection layers when their target grammar is removed", async () => {
        lumine.grammars.addGrammar(jsGrammar);
        const htmlRegistration = lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText('node.innerHTML = `<img src="d">`;');
        assert.equal(lumine.grammars.assignLanguageMode(buffer, "source.js"), true);

        const languageMode = buffer.getLanguageMode();
        await languageMode.ready;
        await wait(0);
        assert.ok(
          languageMode
            .getAllInjectionLayers()
            .map((layer) => layer.grammar)
            .includes(htmlGrammar),
        );

        htmlRegistration.dispose();
        await languageMode.nextTransaction;
        await wait(0);
        assert.ok(
          !languageMode
            .getAllInjectionLayers()
            .map((layer) => layer.grammar)
            .includes(htmlGrammar),
        );
      });

      it("updates a buffer’s highlighting when a new injection point is added to its grammar", async (t) => {
        const ejsGrammar = new TreeSitterGrammar(
          lumine.grammars,
          ejsGrammarPath,
          readGrammarConfig(ejsGrammarPath),
        );

        await ejsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ["<%=" "%>"] @directive
        `,
        );

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "html",
          content: (node) => node.descendantsOfType("content"),
        });

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText("<body>\n<script>\nb(<%= c.d %>)\n</script>\n</body>");
        const languageMode = new TreeSitterLanguageMode({
          grammar: ejsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        t.mock.method(languageMode.rootLanguageLayer, "_populateInjections");

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "javascript",
          content: (node) => node.descendantsOfType("code"),
        });

        assert.notEqual(languageMode.rootLanguageLayer._populateInjections.mock.callCount(), 0);
      });

      it("does not update a specific layer’s injections if a newly added grammar is irrelevant to them", async (t) => {
        lumine.grammars.addGrammar(jsGrammar);

        buffer.setText('node.innerHTML = `\na ${b}<img src="d">\n`;');
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        t.mock.method(languageMode.rootLanguageLayer, "_populateInjections");

        const ejsGrammar = new TreeSitterGrammar(
          lumine.grammars,
          ejsGrammarPath,
          readGrammarConfig(ejsGrammarPath),
        );

        await ejsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ["<%=" "%>"] @directive
        `,
        );

        lumine.grammars.addGrammar(ejsGrammar);
        await languageMode.atGrammarSettlement();

        assert.equal(languageMode.rootLanguageLayer._populateInjections.mock.callCount(), 0);
      });

      it("handles injections that intersect", async () => {
        const ejsGrammar = new TreeSitterGrammar(
          lumine.grammars,
          ejsGrammarPath,
          readGrammarConfig(ejsGrammarPath),
        );

        await ejsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ["<%=" "%>"] @directive
        `,
        );

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "javascript",
          content: (node) => node.descendantsOfType("code"),
        });

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "html",
          content: (node) => node.descendantsOfType("content"),
        });

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText("<body>\n<script>\nb(<%= c.d %>)\n</script>\n</body>");
        const languageMode = new TreeSitterLanguageMode({
          grammar: ejsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [
          [
            { text: "<", scopes: ["html"] },
            { text: "body", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "<", scopes: ["html"] },
            { text: "script", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "b", scopes: ["html", "function"] },
            { text: "(", scopes: ["html"] },
            { text: "<%=", scopes: ["html", "directive"] },
            { text: " c.", scopes: ["html"] },
            { text: "d", scopes: ["html", "property"] },
            { text: " ", scopes: ["html"] },
            { text: "%>", scopes: ["html", "directive"] },
            { text: ")", scopes: ["html"] },
          ],
          [
            { text: "</", scopes: ["html"] },
            { text: "script", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
          [
            { text: "</", scopes: ["html"] },
            { text: "body", scopes: ["html", "tag"] },
            { text: ">", scopes: ["html"] },
          ],
        ]);
      });

      it("handles injections that are empty", async () => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText("text = html");

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [[{ text: "text = html", scopes: [] }]]);

        buffer.append(" ``;");
        // await nextHighlightingUpdate(languageMode);
        await languageMode.nextTransaction;
        expectTokensToEqual(editor, [
          [
            { text: "text = ", scopes: [] },
            { text: "html", scopes: ["function"] },
            { text: " ", scopes: [] },
            { text: "``", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);

        buffer.insert({ row: 0, column: buffer.getText().lastIndexOf("`") }, "<div>");
        await languageMode.nextTransaction;
        assert.deepEqual(buffer.getText(), `text = html \`<div>\`;`);
        await wait(100);
        expectTokensToEqual(editor, [
          [
            { text: "text = ", scopes: [] },
            { text: "html", scopes: ["function"] },
            { text: " ", scopes: [] },
            { text: "`", scopes: ["string"] },
            { text: "<", scopes: ["string", "html"] },
            { text: "div", scopes: ["string", "html", "tag"] },
            { text: ">", scopes: ["string", "html"] },
            { text: "`", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);

        buffer.undo();
        await languageMode.nextTransaction;
        expectTokensToEqual(editor, [
          [
            { text: "text = ", scopes: [] },
            { text: "html", scopes: ["function"] },
            { text: " ", scopes: [] },
            { text: "``", scopes: ["string"] },
            { text: ";", scopes: [] },
          ],
        ]);
      });

      it("handles injections with no highlights query", async (t) => {
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        htmlGrammar.highlightsQuery = false;
        // Pretend this grammar doesn't have a highlights query.
        t.mock.method(htmlGrammar, "getQuery", constant(Promise.resolve(null)));
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        buffer.setText("text = html`<p></p>`");
        await languageMode.atTransactionEnd();

        // An injection should still be able to add its root scope even when
        // its grammar has no `highlightsQuery`.
        let descriptor = editor.scopeDescriptorForBufferPosition([0, 15]);

        assert.ok(descriptor.getScopesArray().includes("text.html.basic"));
      });

      it("terminates comment token at the end of an injection, so that the next injection is NOT a continuation of the comment", async () => {
        const ejsGrammar = new TreeSitterGrammar(
          lumine.grammars,
          ejsGrammarPath,
          readGrammarConfig(ejsGrammarPath),
        );

        await ejsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ["<%" "%>"] @directive
        `,
        );

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "javascript",
          content: (node) => node.descendantsOfType("code"),
          newlinesBetween: true,
        });

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "html",
          content: (node) => node.descendantsOfType("content"),
        });

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText("<% // js comment %> b\n<% b() %>");
        const languageMode = new TreeSitterLanguageMode({
          grammar: ejsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [
          [
            { text: "<%", scopes: ["directive"] },
            { text: " ", scopes: [] },
            { text: "// js comment ", scopes: ["comment"] },
            { text: "%>", scopes: ["directive"] },
            { text: " ", scopes: [] },
            { text: "b", scopes: ["html"] },
          ],
          [
            { text: "<%", scopes: ["directive"] },
            { text: " ", scopes: [] },
            { text: "b", scopes: ["function"] },
            { text: "() ", scopes: [] },
            { text: "%>", scopes: ["directive"] },
          ],
        ]);
      });

      it("only covers scope boundaries in parent layers if a nested layer has a boundary at the same position", async () => {
        const jsdocGrammar = new TreeSitterGrammar(lumine.grammars, jsdocGrammarPath, {
          ...readGrammarConfig(jsdocGrammarPath),
          injectionNames: ["jsdoc"],
        });

        jsdocGrammar.setQueryForTest("highlightsQuery", "");

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(jsdocGrammar);

        editor.setGrammar(jsGrammar);
        editor.setText("/**\n*/\n{\n}");

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expectTokensToEqual(editor, [
          [{ text: "/**", scopes: ["comment"] }],
          [{ text: "*/", scopes: ["comment"] }],
          [{ text: "{", scopes: [] }],
          [{ text: "}", scopes: [] }],
        ]);
      });

      it("reports scopes from shallower layers when they are at the start or end of an injection", async () => {
        const jsdocGrammar = new TreeSitterGrammar(lumine.grammars, jsdocGrammarPath, {
          ...readGrammarConfig(jsdocGrammarPath),
          injectionNames: ["jsdoc"],
        });
        await jsdocGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ((ERROR) @comment.block.js
            (#is? test.root true))
          (document) @comment.block.js

          (tag_name) @storage.type.class.jsdoc
        `,
        );

        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
        jsGrammar.addInjectionPoint(JSDOC_INJECTION_POINT);
        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ["{" "}"] @punctuation.brace
        `,
        );

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(jsdocGrammar);

        editor.setGrammar(jsGrammar);
        editor.setText("/** @babel */\n{\n}");
        let languageMode = buffer.getLanguageMode();
        if (languageMode.ready) {
          await languageMode.ready;
          await languageMode.nextTransaction;
        }
        expectTokensToEqual(editor, [
          [
            { text: "/** ", scopes: ["comment block js"] },
            {
              text: "@babel",
              scopes: ["comment block js", "storage type class jsdoc"],
            },
            {
              text: " */",
              scopes: ["comment block js"],
            },
          ],
          [
            {
              text: "{",
              scopes: ["punctuation brace"],
            },
          ],
          [
            {
              text: "}",
              scopes: ["punctuation brace"],
            },
          ],
        ]);
      });

      it("respects the `includeChildren` property of injection points", async () => {
        const selfInjectingJsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, {
          ...jsConfig,
        });

        lumine.grammars.addInjectionPoint("source.js", {
          type: "call_expression",
          language() {
            return "javascript";
          },
          content(node) {
            return node.lastChild;
          },
          includeChildren: true,
          languageScope: null,
          coverShallowerScopes: true,
        });

        await selfInjectingJsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (call_expression
            function: (identifier) @macro
            (#set! capture.final true))

          (call_expression
            function: (member_expression
              property: (property_identifier) @function)
              (#set! capture.final true))

          ((property_identifier) @property
            (#set! capture.final true))

          ((identifier) @variable
            (#set! capture.shy true))
        `,
        );

        lumine.grammars.addGrammar(selfInjectingJsGrammar);

        // Call within another call.
        buffer.setText("assertEq(a.b.c(), vec(d.e())); f.g();");

        const languageMode = new TreeSitterLanguageMode({
          grammar: selfInjectingJsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        // There should not be duplicate scopes due to the root layer
        // and for the injected javascript layer.
        expectTokensToEqual(editor, [
          [
            { text: "assertEq", scopes: ["macro"] },
            { text: "(", scopes: [] },
            { text: "a", scopes: ["variable"] },
            { text: ".", scopes: [] },
            { text: "b", scopes: ["property"] },
            { text: ".", scopes: [] },
            { text: "c", scopes: ["function"] },
            { text: "(), ", scopes: [] },
            { text: "vec", scopes: ["macro"] },
            { text: "(", scopes: [] },
            { text: "d", scopes: ["variable"] },
            { text: ".", scopes: [] },
            { text: "e", scopes: ["function"] },
            { text: "())); ", scopes: [] },
            { text: "f", scopes: ["variable"] },
            { text: ".", scopes: [] },
            { text: "g", scopes: ["function"] },
            { text: "();", scopes: [] },
          ],
        ]);
      });

      it("omits the injected grammar's base scope when `languageScope` is `null`", async () => {
        let customJsConfig = { ...jsConfig };
        let customJsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, customJsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
        );

        let customHtmlConfig = { ...htmlConfig };
        let customHtmlGrammar = new TreeSitterGrammar(
          lumine.grammars,
          htmlGrammarPath,
          customHtmlConfig,
        );

        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
        );

        customHtmlGrammar.addInjectionPoint({
          ...SCRIPT_TAG_INJECTION_POINT,
          languageScope: null,
        });

        lumine.grammars.addGrammar(customJsGrammar);
        lumine.grammars.addGrammar(customHtmlGrammar);
        buffer.setText("<script>\nhello();\n</script>\n<div>\n</div>");

        const languageMode = new TreeSitterLanguageMode({
          grammar: customHtmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        let descriptor = languageMode.scopeDescriptorForPosition([1, 1]);
        assert.equal(descriptor.getScopesArray().includes("source.js"), false);
      });

      it("uses a custom base scope on the injected layer when `languageScope` is a string", async () => {
        let customJsConfig = { ...jsConfig };
        let customJsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, customJsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
        );

        let customHtmlConfig = { ...htmlConfig };
        let customHtmlGrammar = new TreeSitterGrammar(
          lumine.grammars,
          htmlGrammarPath,
          customHtmlConfig,
        );

        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
        );

        customHtmlGrammar.addInjectionPoint({
          ...SCRIPT_TAG_INJECTION_POINT,
          languageScope: "source.js.embedded",
        });

        lumine.grammars.addGrammar(customJsGrammar);
        lumine.grammars.addGrammar(customHtmlGrammar);
        buffer.setText("<script>\nhello();\n</script>\n<div>\n</div>");

        const languageMode = new TreeSitterLanguageMode({
          grammar: customHtmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        let descriptor = languageMode.scopeDescriptorForPosition([1, 1]);
        assert.equal(descriptor.getScopesArray().includes("source.js"), false);
        assert.equal(descriptor.getScopesArray().includes("source.js.embedded"), true);
      });

      it("uses a custom base scope on the injected layer when `languageScope` is a function", async () => {
        let customJsConfig = { ...jsConfig };
        let customJsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, customJsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
        );

        let customHtmlConfig = { ...htmlConfig };
        let customHtmlGrammar = new TreeSitterGrammar(
          lumine.grammars,
          htmlGrammarPath,
          customHtmlConfig,
        );

        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
        );

        let timestamp = Date.now();

        customHtmlGrammar.addInjectionPoint({
          ...SCRIPT_TAG_INJECTION_POINT,
          languageScope: (grammar) => `${grammar.scopeName}.custom-${timestamp}`,
        });

        lumine.grammars.addGrammar(customJsGrammar);
        lumine.grammars.addGrammar(customHtmlGrammar);
        buffer.setText("<script>\nhello();\n</script>\n<div>\n</div>");

        const languageMode = new TreeSitterLanguageMode({
          grammar: customHtmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        let descriptor = languageMode.scopeDescriptorForPosition([1, 1]);
        assert.equal(descriptor.getScopesArray().includes("source.js"), false);
        assert.equal(descriptor.getScopesArray().includes(`source.js.custom-${timestamp}`), true);
      });

      it("allows multiple base scopes on the injected layer when `languageScope` is a function", async () => {
        let customJsConfig = { ...jsConfig };
        let customJsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, customJsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
        );

        let customHtmlConfig = { ...htmlConfig };
        let customHtmlGrammar = new TreeSitterGrammar(
          lumine.grammars,
          htmlGrammarPath,
          customHtmlConfig,
        );

        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
        );

        customHtmlGrammar.addInjectionPoint({
          ...SCRIPT_TAG_INJECTION_POINT,
          languageScope: (grammar, _buffer, range) => {
            return [grammar.scopeName, `meta.line${range.start.row}`];
          },
        });

        lumine.grammars.addGrammar(customJsGrammar);
        lumine.grammars.addGrammar(customHtmlGrammar);
        buffer.setText(
          "<script>\nhello();\n</script>\n<div>\n</div>\n<script>\ngoodbye();</script>",
        );

        const languageMode = new TreeSitterLanguageMode({
          grammar: customHtmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        let descriptor = languageMode.scopeDescriptorForPosition([1, 1]);
        assert.equal(descriptor.getScopesArray().includes("source.js"), true);
        assert.equal(descriptor.getScopesArray().includes(`meta.line0`), true);
        assert.equal(descriptor.getScopesArray().includes(`meta.line5`), false);

        descriptor = languageMode.scopeDescriptorForPosition([6, 1]);
        assert.equal(descriptor.getScopesArray().includes("source.js"), true);
        assert.equal(descriptor.getScopesArray().includes(`meta.line5`), true);
        assert.equal(descriptor.getScopesArray().includes(`meta.line0`), false);
      });

      it("notifies onDidTokenize listeners the first time all syntax highlighting is done", async () => {
        const { promise, resolve, reject } = Promise.withResolvers();
        const subscription = editor.onDidTokenize(() => {
          subscription.dispose();
          try {
            expectTokensToEqual(editor, [
              [
                { text: "<", scopes: ["html"] },
                { text: "script", scopes: ["html", "tag"] },
                { text: ">", scopes: ["html"] },
              ],
              [
                { text: "hello", scopes: ["html", "function"] },
                { text: "();", scopes: ["html"] },
              ],
              [
                { text: "</", scopes: ["html"] },
                { text: "script", scopes: ["html", "tag"] },
                { text: ">", scopes: ["html"] },
              ],
            ]);
            resolve();
          } catch (error) {
            reject(error);
          }
        });

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText("<script>\nhello();\n</script>");

        const languageMode = new TreeSitterLanguageMode({
          grammar: htmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await promise;
      });
    });
  });

  describe("highlighting after random changes", () => {
    it("matches the highlighting of a freshly-opened editor", { timeout: 60000 }, async () => {
      const text = fs.readFileSync(
        path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures", "sample.js"),
        "utf8",
      );
      lumine.grammars.loadGrammarSync(jsGrammarPath);
      lumine.grammars.assignLanguageMode(buffer, "source.js");
      // buffer.getLanguageMode().syncTimeoutMicros = 0;

      // Seeded by the clock so each run explores different edits. Set
      // `LUMINE_SPEC_SEED` to replay the seed reported by a failure.
      const initialSeed = Number(process.env.LUMINE_SPEC_SEED) || Date.now();
      for (let i = 0, trialCount = 10; i < trialCount; i++) {
        let seed = initialSeed + i;
        const random = createRandom(seed);

        // Parse the initial content and render all of the screen lines.
        buffer.setText(text);
        buffer.clearUndoStack();
        let languageModeA = buffer.getLanguageMode();
        // await buffer.getLanguageMode().atTransactionEnd();
        assert.equal(languageModeA instanceof TreeSitterLanguageMode, true);
        await languageModeA.ready;
        editor.displayLayer.getScreenLines();

        // Make several random edits.
        for (let j = 0, editCount = 1 + random(4); j < editCount; j++) {
          const editRoll = random(10);
          const range = getRandomBufferRange(random, buffer);

          if (editRoll < 2) {
            const linesToInsert = buildRandomLines(random, range.getExtent().row + 1);
            // console.log('replace', range.toString(), JSON.stringify(linesToInsert))
            buffer.setTextInRange(range, linesToInsert);
          } else if (editRoll < 5) {
            // console.log('delete', range.toString())
            buffer.delete(range);
          } else {
            const linesToInsert = buildRandomLines(random, 3);
            // console.log('insert', range.start.toString(), JSON.stringify(linesToInsert))
            buffer.insert(range.start, linesToInsert);
          }

          // console.log(buffer.getText())

          // Sometimes, let the parse complete before re-rendering.
          // Sometimes re-render and move on before the parse completes.
          // if (random(2)) await buffer.getLanguageMode().atTransactionEnd();
          await buffer.getLanguageMode().nextTransaction;
          editor.displayLayer.getScreenLines();
        }

        // Revert the edits, because Tree-sitter's error recovery is somewhat path-dependent,
        // and we want a state where the tree parse result is guaranteed.
        while (buffer.undo()) {
          /* revert every edit */
        }

        // Each undo queues another parse. Wait for them to settle, or the
        // incremental highlighting below is read while it is still catching up
        // and reports scopes that simply have not been applied yet.
        await languageModeA.atTransactionEnd();

        // Create a fresh buffer and editor with the same text.
        const buffer2 = new TextBuffer(buffer.getText());
        const editor2 = new TextEditor({ buffer: buffer2 });
        lumine.grammars.assignLanguageMode(buffer2, "source.js");

        // Verify that the two buffers have the same syntax highlighting.
        let languageModeB = buffer2.getLanguageMode();
        assert.equal(languageModeB instanceof TreeSitterLanguageMode, true);
        await languageModeB.ready;
        await languageModeB.atTransactionEnd();
        assert.deepEqual(
          languageModeA.tree.rootNode.toString(),
          languageModeB.tree.rootNode.toString(),
          `Seed: ${seed}`,
        );

        await Promise.all([
          languageModeA.atGrammarSettlement(),
          languageModeB.atGrammarSettlement(),
        ]);

        for (let j = 0, n = editor.getScreenLineCount(); j < n; j++) {
          const tokens1 = editor.tokensForScreenRow(j);
          const tokens2 = editor2.tokensForScreenRow(j);
          assert.deepEqual(tokens1, tokens2, `Seed: ${seed}, screen line: ${j}`);
        }
      }
    });
  });

  describe(".suggestedIndentForBufferRow", () => {
    let editor;

    describe("javascript", () => {
      beforeEach(async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await lumine.packages.activatePackage("language-javascript");
        await editor.getBuffer().getLanguageMode().ready;
      });

      it("bases indentation off of the previous non-blank line", () => {
        assert.equal(editor.suggestedIndentForBufferRow(0), 0);
        assert.equal(editor.suggestedIndentForBufferRow(1), 1);
        assert.equal(editor.suggestedIndentForBufferRow(2), 2);
        assert.equal(editor.suggestedIndentForBufferRow(5), 3);
        assert.equal(editor.suggestedIndentForBufferRow(7), 2);
        assert.equal(editor.suggestedIndentForBufferRow(9), 1);
        assert.equal(editor.suggestedIndentForBufferRow(11), 1);
      });

      it("does not take invisibles into account", () => {
        editor.update({ showInvisibles: true });
        assert.equal(editor.suggestedIndentForBufferRow(0), 0);
        assert.equal(editor.suggestedIndentForBufferRow(1), 1);
        assert.equal(editor.suggestedIndentForBufferRow(2), 2);
        assert.equal(editor.suggestedIndentForBufferRow(5), 3);
        assert.equal(editor.suggestedIndentForBufferRow(7), 2);
        assert.equal(editor.suggestedIndentForBufferRow(9), 1);
        assert.equal(editor.suggestedIndentForBufferRow(11), 1);
      });
    });

    describe("css", () => {
      beforeEach(async () => {
        editor = await lumine.workspace.open("css.css", { autoIndent: true });
        await lumine.packages.activatePackage("language-source");
        await lumine.packages.activatePackage("language-css");
        await editor.getBuffer().getLanguageMode().ready;
      });

      it("does not return negative values (regression)", async () => {
        editor.setText(".test {\npadding: 0;\n}");
        await wait(0);
        assert.equal(editor.suggestedIndentForBufferRow(2), 0);

        editor.setText("@media screen {\n  .test {\n    padding: 0;\n  }\n}");
        await wait(0);
        assert.equal(editor.suggestedIndentForBufferRow(3), 1);
      });
    });
  });

  describe(".suggestedIndentForBufferRows", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
    });

    it("works correctly when straddling an injection boundary", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      // `suggestedIndentForBufferRows` should use the HTML grammar to
      // determine the indent level of `let foo` rather than the JS grammar.
      //
      // And on line 5, it should use the JavaScript grammar to determine
      // `</script>`'s _initial_ indentation level, but the HTML grammar to
      // determine whether to dedent relative to that initial level.
      buffer.setText(dedent`
        <script>
          let foo;
          if (foo) {
            debug(true);
          }
        </script>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let map = languageMode.suggestedIndentForBufferRows(0, 5, editor.getTabLength());

      assert.ok(isEqual(Array.from(map.values()), [0, 1, 1, 2, 1, 0]));
    });

    it("works correctly when straddling an injection boundary, even in the presence of whitespace", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      // This is just like the test above, except that we're indented a bit.
      // Now the edge of the injection isn't at the beginning of the line; it's
      // at the beginning of the first _text_ on the line.
      buffer.setText(dedent`
        <html>
          <head>
            <script>
              let foo;
              if (foo) {
                debug(true);
              }
            </script>
          </head>
        </html>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let map = languageMode.suggestedIndentForBufferRows(0, 9, editor.getTabLength());

      assert.ok(isEqual(Array.from(map.values()), [0, 1, 2, 3, 3, 4, 3, 2, 1, 0]));
    });
  });

  describe("folding", () => {
    it("bounds eager fold queries after a whole replacement and refreshes distant folds on demand", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
      const prefix = Array.from({ length: 1200 }, (_, index) => `const x${index} = ${index};`).join(
        "\n",
      );
      buffer.setText(`${prefix}\nif (ready) {\n  run();\n}\n`);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      assert.notEqual(languageMode.getFoldRangeForRow(1200), null);
      assert.equal(languageMode.isFoldableAtRow(1200), true);

      const captures = t.mock.method(languageMode.rootLanguageLayer.queries.foldsQuery, "captures");
      buffer.setText(`${prefix}\nconst ready = false;\nrun();\n// done\n`);
      await languageMode.atTransactionEnd();
      // Eager warming may yield its budget to visible highlighting. A gutter
      // request still resolves a bounded local fold window immediately.
      languageMode.isFoldableAtRowForRendering(0);
      assert.notEqual(captures.mock.callCount(), 0);
      for (const [, options] of captures.mock.calls.map((call) => call.arguments)) {
        assert.ok(options.endPosition.row - options.startPosition.row <= 400);
      }
      assert.equal(languageMode.getFoldRangeForRow(1200), null);
      assert.equal(languageMode.isFoldableAtRow(1200), false);

      buffer.setText(`${prefix}\nif (next) {\n  run();\n}\n`);
      await languageMode.atTransactionEnd();
      const distant = languageMode.getFoldRangeForRow(1200);
      assert.notEqual(distant, null);
      assert.equal(distant.start.row, 1200);
      assert.equal(languageMode.isFoldableAtRow(1200), true);
    });

    it("reuses an empty fold boundary cache until the syntax tree is replaced", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
      buffer.setText("const first = 1;\nconst second = 2;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const layer = languageMode.rootLanguageLayer;
      const foldResolver = layer.foldResolver;
      const captures = t.mock.method(layer.queries.foldsQuery, "captures");
      const range = new Range([0, 0], [1, 0]);
      foldResolver.reset();

      foldResolver.prefillFoldCache(range);
      foldResolver.prefillFoldCache(range);

      assert.equal(captures.mock.callCount(), 1);
      assert.equal(foldResolver.boundaries.begin.key, undefined);
      assert.equal(foldResolver.boundariesTree, layer.tree);

      const originalTree = layer.tree;
      const replacementTree = languageMode.parse(languageMode.rootLanguage, null, null);
      try {
        layer.tree = replacementTree;
        foldResolver.prefillFoldCache(range);

        assert.equal(captures.mock.callCount(), 2);
        assert.equal(foldResolver.boundariesTree, replacementTree);
      } finally {
        foldResolver.reset();
        layer.tree = originalTree;
        assert.equal(replacementTree.rootNode.text, originalTree.rootNode.text);
      }
    });

    it("continues reusing a nonempty fold boundary cache for the same tree", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
      buffer.setText("if (ready) {\n  run();\n}");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const layer = languageMode.rootLanguageLayer;
      const foldResolver = layer.foldResolver;
      const captures = t.mock.method(layer.queries.foldsQuery, "captures");
      const range = new Range([0, 0], [1, 0]);
      foldResolver.reset();

      foldResolver.prefillFoldCache(range);
      foldResolver.prefillFoldCache(range);

      assert.equal(captures.mock.callCount(), 1);
      assert.notEqual(foldResolver.boundaries.begin.key, undefined);
      assert.equal(foldResolver.boundariesTree, layer.tree);
    });

    it("finds a containing fold without querying every preceding row", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
      buffer.setText(
        Array.from({ length: 2000 }, (_, index) => `const x${index} = ${index};`).join("\n"),
      );
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      t.mock.method(languageMode, "getFoldRangeForRow");

      assert.equal(languageMode.getFoldableRangeContainingPoint(new Point(1999, 0)), null);
      assert.equal(languageMode.getFoldRangeForRow.mock.callCount(), 0);
    });

    it("can fold nodes that start and end with specified tokens", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
      [
        (statement_block)
        (switch_body)
        (class_body)
        (object)
        (formal_parameters)
      ] @fold
      `,
      );

      buffer.setText(dedent`
        module.exports =
        class A {
          getB (c,
                d,
                e) {
            return this.f(g)
          }
        }
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), false);
      assert.equal(editor.isFoldableAtBufferRow(1), true);
      assert.equal(editor.isFoldableAtBufferRow(2), true);
      assert.equal(editor.isFoldableAtBufferRow(3), false);
      assert.equal(editor.isFoldableAtBufferRow(4), true);
      assert.equal(editor.isFoldableAtBufferRow(5), false);

      editor.foldBufferRow(2);
      assert.equal(
        getDisplayText(editor),
        dedent`
        module.exports =
        class A {
          getB (c,…) {
            return this.f(g)
          }
        }
      `,
      );

      editor.foldBufferRow(4);
      assert.equal(
        getDisplayText(editor),
        dedent`
        module.exports =
        class A {
          getB (c,…) {…}
        }
      `,
      );
    });

    it("folds entire buffer rows when necessary to keep words on separate lines", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
      [
        (switch_body)
        (class_body)
        (object)
        (formal_parameters)
      ] @fold

      ((if_statement
        consequence: (statement_block) @fold)
        (#set! fold.offsetEnd -1))

      (else_clause (statement_block) @fold)

      (statement_block) @fold
      `,
      );

      buffer.setText(dedent`
        if (a) {
          b
        } else if (c) {
          d
        } else {
          e
        }
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      // NOTE: I had to decrement all the line numbers to get this test to
      // pass, but that matches up with my expectations just from experimenting
      // in the editor. I have no idea how the `TreeSitterLanguageMode` specs
      // get this to pass with the wrong line numbers.

      // Avoid bringing the `else if...` up onto the same screen line as the
      // preceding `if`.
      editor.foldBufferRow(0);
      editor.foldBufferRow(2);
      assert.equal(
        getDisplayText(editor),
        dedent`
        if (a) {…
        } else if (c) {…
        } else {
          e
        }
      `,
      );

      // It's ok to bring the final `}` onto the same screen line as the
      // preceding `else`.
      editor.foldBufferRow(4);
      assert.equal(
        getDisplayText(editor),
        dedent`
        if (a) {…
        } else if (c) {…
        } else {…}
      `,
      );
    });

    it("can fold nodes of specified types", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
      (jsx_element
        (jsx_opening_element ">" @fold)
        (#set! fold.endAt parent.parent.lastChild.startPosition)
        (#set! fold.offsetEnd -1)
      )

      (jsx_element
        (jsx_opening_element) @fold
        (#set! fold.endAt lastChild.previousSibling.endPosition))

      ((jsx_self_closing_element) @fold
        (#set! fold.endAt lastChild.startPosition))
      `,
      );

      buffer.setText(dedent`
        const element1 = <Element
          className='submit'
          id='something' />

        const element2 = <Element>
          <span>hello</span>
          <span>world</span>
        </Element>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), true);
      assert.equal(editor.isFoldableAtBufferRow(1), false);
      assert.equal(editor.isFoldableAtBufferRow(2), false);
      assert.equal(editor.isFoldableAtBufferRow(3), false);
      assert.equal(editor.isFoldableAtBufferRow(4), true);
      assert.equal(editor.isFoldableAtBufferRow(5), false);

      editor.foldBufferRow(0);
      assert.equal(
        getDisplayText(editor),
        dedent`
        const element1 = <Element…/>

        const element2 = <Element>
          <span>hello</span>
          <span>world</span>
        </Element>
      `,
      );

      editor.foldBufferRow(4);
      assert.equal(
        getDisplayText(editor),
        dedent`
        const element1 = <Element…/>

        const element2 = <Element>…
        </Element>
      `,
      );
    });

    it("updates its fold cache properly when `fold.invalidateOnChange` is specified", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        scm`
        (element
          (start_tag
            (tag_name) @_IGNORE_
             ">" @fold)
          (#set! fold.endAt parent.parent.lastNamedChild.startPosition)
          (#set! fold.adjustToEndOfPreviousRow true)
        )

        (element
          (start_tag
            (tag_name) @_IGNORE_) @fold
          (#set! fold.invalidateOnChange true)
          (#set! fold.endAt lastChild.startPosition)
          (#set! fold.adjustToEndOfPreviousRow true))
      `,
      );

      // This is almost the exact scenario that created the need for this
      // predicate. Since we use `adjustToEndOfPreviousRow`, this fold won't be
      // valid in the below scenario because it'd start and end on row 0.
      buffer.setText(dedent`
        <div
          foo="bar">
          <span>hello</span>
          <span>world</span>
        </div>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), false);
      assert.equal(editor.isFoldableAtBufferRow(1), true);
      assert.equal(editor.isFoldableAtBufferRow(2), false);
      assert.equal(editor.isFoldableAtBufferRow(3), false);
      assert.equal(editor.isFoldableAtBufferRow(4), false);

      editor.setCursorBufferPosition([1, 11]);
      editor.insertText("\n");
      await languageMode.atTransactionEnd();

      // It's only after we make this edit — and `start_tag` ends on row 2
      // instead of row 1 — that the fold becomes valid, since now the fold
      // range will start at row 0 and end at row 1. But without
      // `fold.invalidateOnChange`, we wouldn't know that the change on line 1
      // could have any effect on whether row 0 was foldable.
      assert.equal(
        editor.getText(),
        dedent`
        <div
          foo="bar"
        >
          <span>hello</span>
          <span>world</span>
        </div>
      `,
      );

      assert.equal(editor.isFoldableAtBufferRow(0), true);
      assert.equal(editor.isFoldableAtBufferRow(1), false);
      assert.equal(editor.isFoldableAtBufferRow(2), true);
      assert.equal(editor.isFoldableAtBufferRow(3), false);
      assert.equal(editor.isFoldableAtBufferRow(4), false);
    });

    it("understands custom predicates", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        scm`
        ((element
          (start_tag
            (tag_name) @_IGNORE_.tag)) @_IGNORE_.element
            (#eq? @_IGNORE_.tag "div")
            (#set! isDiv true))

        ; Make self-closing elements foldable only when they're ancestors of
        ; DIVs. This is a very silly thing to do.
        ((element
          (start_tag
            (tag_name) @_IGNORE_) @fold)
          (#match? @_IGNORE_ "^(area|base|br|col|embed|hr|img|input|keygen|link|meta|param|source|track|wbr)$")
          (#set! test.descendantOfNodeWithData "isDiv")
          (#set! capture.final)
        )

      `,
      );

      buffer.setText(dedent`
        <img
          foo="bar"
          baz="thud"
          troz="zort"
        >

        <div>
          <img
            foo="bar"
            baz="thud"
            troz="zort"
          >
        </div>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), false);
      assert.equal(editor.isFoldableAtBufferRow(7), true);
    });

    it("can fold entire nodes when no start or end parameters are specified", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
      ((comment) @fold
        (#set! fold.endAt endPosition)
        (#set! fold.adjustEndColumn 0))
      `,
      );

      buffer.setText(dedent`
        /**
         * Important
         */
        const x = 1 /*
          Also important
        */
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), true);
      assert.equal(editor.isFoldableAtBufferRow(1), false);
      assert.equal(editor.isFoldableAtBufferRow(2), false);
      assert.equal(editor.isFoldableAtBufferRow(3), true);
      assert.equal(editor.isFoldableAtBufferRow(4), false);

      editor.foldBufferRow(0);
      assert.equal(
        getDisplayText(editor),
        dedent`
        /**… */
        const x = 1 /*
          Also important
        */
      `,
      );

      editor.foldBufferRow(3);
      assert.equal(
        getDisplayText(editor),
        dedent`
        /**… */
        const x = 1 /*…*/
      `,
      );
    });

    it("folds between arbitrary points in the buffer with @fold.start and @fold.end markers", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, cGrammarPath, cConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
      ["#ifndef" "#ifdef" "#elif" "#else"] @fold.start
      ["#elif" "#else" "#endif"] @fold.end
      `,
      );

      buffer.setText(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32

        #include <windows.h>
        const char *path_separator = "\\";

        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), true);

      editor.foldBufferRow(3);
      assert.equal(
        getDisplayText(editor),
        dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
      );

      editor.foldBufferRow(8);
      assert.equal(
        getDisplayText(editor),
        dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
      );

      editor.foldBufferRow(0);
      assert.equal(
        getDisplayText(editor),
        dedent`
        #ifndef FOO_H_…
        #endif
      `,
      );

      console.time("folding all");
      editor.foldAllAtIndentLevel(1);
      console.timeEnd("folding all");
      assert.equal(
        getDisplayText(editor),
        dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else…
        #endif

        #endif
      `,
      );
    });

    it("allows fold adjustments to be applied to @fold.end markers", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, cGrammarPath, cConfig);

      // In addition to nudging the fold ending position forward one character,
      // it also precludes the automatic “adjust to end of previous line”
      // behavior. So the fold will expand by one row and one column.
      await grammar.setQueryForTest(
        "foldsQuery",
        `
      ["#ifndef" "#ifdef" "#elif" "#else"] @fold.start
      (["#elif" "#else" "#endif"] @fold.end
       (#set! fold.offsetEnd 1))
      `,
      );

      buffer.setText(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32

        #include <windows.h>
        const char *path_separator = "\\";

        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(editor.isFoldableAtBufferRow(0), true);

      editor.foldBufferRow(3);
      assert.equal(
        getDisplayText(editor),
        dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
      );
    });

    it("does not fold when the start and end parameters match the same child", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
        (element) @fold
      `,
      );

      buffer.setText(dedent`
        <head>
        <meta name='key-1' content='value-1'>
        <meta name='key-2' content='value-2'>
        </head>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      // Void elements have only one child
      assert.equal(editor.isFoldableAtBufferRow(1), false);
      assert.equal(editor.isFoldableAtBufferRow(2), false);

      editor.foldBufferRow(0);
      assert.equal(
        getDisplayText(editor),
        dedent`
        <head>…</head>
      `,
      );
    });

    it("does not enumerate redundant folds", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
        (statement_block) @fold
        (object) @fold
      `,
      );

      // This odd way of formatting code produces a scenario where two folds
      // would start on the same line. The second of the two folds would never
      // be seen when toggling the fold on that line, so we shouldn't treat it
      // as a valid fold for any other purpose.
      buffer.setText(dedent`
        if (foo) {results.push({
          bar: 'baz'
        })}
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let ranges = languageMode.getFoldableRanges();
      assert.equal(ranges.length, 1);
    });

    it("is not flummoxed by redundant folds when performing foldAllAtIndentLevel", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
        (statement_block) @fold
        (object) @fold
      `,
      );

      buffer.setText(dedent`
        function foo() {
          if (true) {
            if (foo) {results.push({
              bar: 'baz'
            })}
          }
        }

        function bar() {
          if (false) {
            // TODO
          }
        }
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.foldAllAtIndentLevel(1);
      assert.equal(
        getDisplayText(editor),
        dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `,
      );

      buffer.setText(dedent`
        function foo() {
          if (true) {
            if (foo) {
            results.push({
              bar: 'baz'
            })}
          }
        }

        function bar() {
          if (false) {
            // TODO
          }
        }
      `);
      await languageMode.atTransactionEnd();

      editor.foldAllAtIndentLevel(1);
      assert.equal(
        getDisplayText(editor),
        dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `,
      );
    });

    it("can handle folds that share boundaries with other folds", async () => {
      const grammar = new TreeSitterGrammar(
        lumine.grammars,
        pythonGrammarPath,
        readGrammarConfig(pythonGrammarPath),
      );
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);

      buffer.setText(dedent`
        class Example:
            def get_dimension_values(self):
                while True:
                    do_something()

            def wont_fold(self):
                pass
      `);
      await languageMode.ready;

      editor.foldAllAtIndentLevel(1);

      assert.equal(
        getDisplayText(editor),
        dedent`
        class Example:
            def get_dimension_values(self):…

            def wont_fold(self):…
      `,
      );
    });

    it("can target named vs anonymous nodes as fold boundaries", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, pythonGrammarPath, pythonConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
        ((if_statement
          alternative: [(elif_clause) (else_clause)]) @fold
          (#set! fold.endAt firstNamedChild.nextNamedSibling.nextNamedSibling.startPosition)
          (#set! fold.offsetEnd -1))

        ((elif_clause
          consequence: (block)) @fold
          (#set! fold.endAt endPosition))

        ((else_clause) @fold
          (#set! fold.endAt endPosition))

        (if_statement) @fold
      `,
      );

      buffer.setText(dedent`
        if a:
          b
        elif c:
          d
        else:
          e
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.equal(
        languageMode.tree.rootNode.toString(),
        "(module (if_statement condition: (identifier) consequence: (block " +
          "(identifier)) " +
          "alternative: (elif_clause condition: (identifier) consequence: (block " +
          "(identifier))) " +
          "alternative: (else_clause body: (block " +
          "(identifier)))))",
      );

      editor.foldBufferRow(2);
      assert.equal(
        getDisplayText(editor),
        dedent`
        if a:
          b
        elif c:…
        else:
          e
      `,
      );

      editor.foldBufferRow(4);
      assert.equal(
        getDisplayText(editor),
        dedent`
        if a:
          b
        elif c:…
        else:…
      `,
      );
    });

    it("invalidates the fold cache for an edit confined to one row", async (t) => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      buffer.setText("const value = 1;\n");
      await languageMode.atTransactionEnd();
      languageMode.isFoldableCache.set(0, true);
      t.mock.method(languageMode, "prefillFoldCache", () => {});
      languageMode.emitFoldUpdate(new Range([0, 2], [0, 3]));
      assert.equal(languageMode.isFoldableCache.get(0), undefined);
      assert.equal(languageMode.isFoldableAtRow(0), false);
    });

    it("updates fold locations when the buffer changes", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "foldsQuery",
        `
        [
          (switch_body)
          (class_body)
          (object)
          (formal_parameters)
          (statement_block) @fold
        ] @fold
      `,
      );

      buffer.setText(dedent`
        class A {
          // a
          constructor (b) {
            this.b = b
          }
        }
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      languageMode.isFoldableCache = new Map();

      assert.equal(languageMode.isFoldableAtRow(0), true);
      assert.equal(languageMode.isFoldableAtRow(1), false);
      assert.equal(languageMode.isFoldableAtRow(2), true);
      assert.equal(languageMode.isFoldableAtRow(3), false);
      assert.equal(languageMode.isFoldableAtRow(4), false);

      buffer.insert([0, 0], "\n");

      assert.equal(languageMode.isFoldableAtRow(0), false);
      assert.equal(languageMode.isFoldableAtRow(1), true);
      assert.equal(languageMode.isFoldableAtRow(2), false);
      assert.equal(languageMode.isFoldableAtRow(3), true);
      assert.equal(languageMode.isFoldableAtRow(4), false);
    });

    describe("when folding a node that ends with a line break", () => {
      it("ends the fold at the end of the previous line", async () => {
        const grammar = new TreeSitterGrammar(
          lumine.grammars,
          pythonGrammarPath,
          readGrammarConfig(pythonGrammarPath),
        );

        await grammar.setQueryForTest(
          "foldsQuery",
          `
        ([
          (function_definition)
          (class_definition)

          (while_statement)
          (for_statement)
          (with_statement)
          (try_statement)
          (match_statement)

          (elif_clause)
          (else_clause)
          (case_clause)

          (import_from_statement)
          (parameters)
          (argument_list)

          (parenthesized_expression)
          (generator_expression)
          (list_comprehension)
          (set_comprehension)
          (dictionary_comprehension)

          (tuple)
          (list)
          (set)
          (dictionary)

          (string)
        ] @fold (#set! fold.endAt endPosition))

        `,
        );

        buffer.setText(dedent`
          def ab():
            print 'a'
            print 'b'

          def cd():
            print 'c'
            print 'd'
        `);

        let languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        editor.foldBufferRow(0);

        assert.equal(
          getDisplayText(editor),
          dedent`
          def ab():…

          def cd():
            print 'c'
            print 'd'
        `,
        );
      });
    });

    it("folds code in injected languages", async () => {
      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await htmlGrammar.setQueryForTest(
        "foldsQuery",
        `
        [(element) (script_element)] @fold
      `,
      );

      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await jsGrammar.setQueryForTest(
        "foldsQuery",
        `
        (template_string) @fold
        ((arguments) @fold
          (#set! fold.adjustEndColumn 0)
          (#set! fold.offsetEnd -1))
      `,
      );

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      lumine.grammars.addGrammar(htmlGrammar);

      buffer.setText(
        `a = html \`
            <div>
              c\${def(
                1,
                2,
                3,
              )}e\${f}g
            </div>
          \`
        `,
      );
      const languageMode = new TreeSitterLanguageMode({
        grammar: jsGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.foldBufferRow(2);
      assert.equal(
        getDisplayText(editor),
        `a = html \`
            <div>
              c\${def(…
              )}e\${f}g
            </div>
          \`
        `,
      );

      editor.foldBufferRow(1);
      assert.equal(
        getDisplayText(editor),
        `a = html \`
            <div>…</div>
          \`
        `,
      );

      editor.foldBufferRow(0);
      assert.equal(
        getDisplayText(editor),
        `a = html \`…\`
        `,
      );
    });
  });

  describe(".scopeDescriptorForPosition", () => {
    it("preserves a parent scope opening exactly where a covering injection ends", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      grammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);
      await grammar.setQueryForTest("highlightsQuery", "(end_tag) @meta.closing.tag");
      await jsGrammar.setQueryForTest("highlightsQuery", "(identifier) @variable.other");
      grammar.addInjectionPoint({
        ...SCRIPT_TAG_INJECTION_POINT,
        includeChildren: true,
        coverShallowerScopes: true,
      });
      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(grammar);
      const source = "<script>const value = 1;</script>";
      buffer.setText(source);
      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await languageMode.atGrammarSettlement();
      const closingStart = source.indexOf("</script>");
      const injected = languageMode.getAllInjectionLayers()[0];
      assert.ok(isEqual(injected.getCurrentRanges().at(-1).end, new Point(0, closingStart)));
      for (const column of [closingStart, closingStart + 2, closingStart + 5]) {
        assert.ok(
          languageMode
            .scopeDescriptorForPosition(new Point(0, column))
            .getScopesArray()
            .includes("meta.closing.tag"),
        );
      }
    });

    it("returns a scope descriptor representing the given position in the syntax tree", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (property_identifier) @property.name
        (comment) @comment.block
      `,
      );

      buffer.setText("foo({bar: baz});");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, "foo({b".length]).getScopesArray(), [
          "source.js",
          "property.name",
        ]),
      );
      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, "foo({".length]).getScopesArray(), [
          "source.js",
          "property.name",
        ]),
      );

      // Drive-by test for .tokenForPosition()
      const token = editor.tokenForBufferPosition([0, "foo({b".length]);
      assert.equal(token.value, "bar");
      assert.ok(isEqual(token.scopes, ["source.js", "property.name"]));

      buffer.setText("// baz\n");

      // Adjust position when at end of line

      languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, "// baz".length]).getScopesArray(), [
          "source.js",
          "comment.block",
        ]),
      );
    });

    it("includes nodes in injected syntax trees", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (template_string) @string.quoted
        (property_identifier) @property.name
      `,
      );

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await htmlGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (script_element) @script.tag
      `,
      );
      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      buffer.setText(`
        <div>
          <script>
            html \`
              <span>\${person.name}</span>
            \`
          </script>
        </div>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const position = buffer.findSync("name").start;
      assert.ok(
        isEqual(languageMode.scopeDescriptorForPosition(position).getScopesArray(), [
          "text.html.basic",
          "script.tag",
          "source.js",
          "string.quoted",
          "property.name",
        ]),
      );
    });

    it("reports scopes correctly at boundaries where more than one layer adds a scope", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (template_string) @string.quoted
        ((template_string) @string-insides
          (#set! adjust.startAfterFirstMatchOf "^\`")
          (#set! adjust.endBeforeFirstMatchOf "\`$"))
        "\`" @punctuation
        (property_identifier) @property.name
      `,
      );

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      await htmlGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (start_tag) @tag
      `,
      );
      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      buffer.setText(dedent`
        html\`<span>\${person.name}</span>\`
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: jsGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const position = buffer.findSync("html`").end;
      assert.ok(
        isEqual(languageMode.scopeDescriptorForPosition(position).getScopesArray(), [
          "source.js",
          "string.quoted",
          "string-insides",
          "text.html.basic",
          "tag",
        ]),
      );
    });

    it("includes the root scope name even when the given position is in trailing whitespace at EOF", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (property_identifier) @property.name
      `,
      );

      buffer.setText("a; ");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray(), ["source.js"]),
      );
    });

    it("works when the given position is between tokens", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment.block
      `,
      );

      buffer.setText("a  // b");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, 2]).getScopesArray(), ["source.js"]),
      );
      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray(), [
          "source.js",
          "comment.block",
        ]),
      );
    });

    it("works when a scope range has been adjusted", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment.block
        ((comment) @punctuation.definition.comment.begin
          (#set! adjust.startAndEndAroundFirstMatchOf "^/\\\\*"))
      `,
      );

      buffer.setText("\n/* lorem ipsum dolor sit amet */");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([1, 0]).getScopesArray(), [
          "source.js",
          "comment.block",
          "punctuation.definition.comment.begin",
        ]),
      );
      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([1, 1]).getScopesArray(), [
          "source.js",
          "comment.block",
          "punctuation.definition.comment.begin",
        ]),
      );
      assert.ok(
        isEqual(editor.scopeDescriptorForBufferPosition([1, 2]).getScopesArray(), [
          "source.js",
          "comment.block",
        ]),
      );
    });

    it("ignores a parent's scopes if an injection layer sets `coverShallowerScopes`", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      let tempJsRegexConfig = {
        ...jsRegexConfig,
        injectionNames: ["js-regex-for-test"],
      };

      const regexGrammar = new TreeSitterGrammar(
        lumine.grammars,
        jsRegexGrammarPath,
        tempJsRegexConfig,
      );

      await regexGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (pattern) @string.regexp
        (optional "?" @keyword.operator.optional)
      `,
      );

      jsGrammar.addInjectionPoint({
        type: "regex_pattern",
        language(_regex) {
          return "js-regex-for-test";
        },
        content(regex) {
          return regex;
        },
        includeChildren: true,
        languageScope: null,
        coverShallowerScopes: true,
      });

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
        ((regex) @gadfly
          (#set! adjust.startAndEndAroundFirstMatchOf "lor\\\\?em"))
        (regex) @regex-outer
        (regex_pattern) @regex-inner
      `,
      );

      lumine.grammars.addGrammar(regexGrammar);
      lumine.grammars.addGrammar(jsGrammar);

      buffer.setText(dedent`
        let foo = /patt.lor?em.ern/;
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: jsGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      // Wait for injections.
      await wait(100);

      let injectionLayers = languageMode.getAllInjectionLayers();
      assert.equal(injectionLayers.length, 1);

      const rootLayer = languageMode.rootLanguageLayer;
      const rootTree = rootLayer.tree;
      try {
        rootLayer.tree = null;
        languageMode.scopeDescriptorCache = null;
        const pendingRoot = rootLayer.buildHighlightIterator();
        assert.equal(pendingRoot.languageLayer, rootLayer);
        assert.equal(pendingRoot.depth, 0);
        assert.equal(pendingRoot.coverShallowerScopes, false);
        assert.doesNotThrow(() => languageMode.scopeDescriptorForPosition(new Point(0, 19)));
        assert.ok(
          languageMode
            .scopeDescriptorForPosition(new Point(0, 19))
            .getScopesArray()
            .includes("string.regexp"),
        );
      } finally {
        rootLayer.tree = rootTree;
        languageMode.scopeDescriptorCache = null;
      }

      const injectedLayer = injectionLayers[0];
      const injectedTree = injectedLayer.tree;
      try {
        injectedLayer.tree = null;
        languageMode.scopeDescriptorCache = null;
        const pendingChild = injectedLayer.buildHighlightIterator();
        assert.equal(pendingChild.languageLayer, injectedLayer);
        assert.equal(pendingChild.depth, 1);
        assert.equal(pendingChild.coverShallowerScopes, false);
        assert.ok(
          languageMode
            .scopeDescriptorForPosition(new Point(0, 19))
            .getScopesArray()
            .includes("regex-inner"),
        );
      } finally {
        injectedLayer.tree = injectedTree;
        languageMode.scopeDescriptorCache = null;
      }

      let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
      let scopes = descriptor.getScopesArray();
      assert.equal(scopes.includes("gadfly"), false);
      assert.equal(scopes.includes("regex-outer"), true);
      assert.equal(scopes.includes("regex-inner"), false);
    });

    it("arranges scopes in the proper order when scopes from several layers were already open at a given point", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      let tempJsRegexConfig = {
        ...jsRegexConfig,
        injectionNames: ["js-regex-for-test"],
      };

      const regexGrammar = new TreeSitterGrammar(
        lumine.grammars,
        jsRegexGrammarPath,
        tempJsRegexConfig,
      );

      await regexGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (pattern) @string.regexp
      `,
      );

      jsGrammar.addInjectionPoint({
        type: "regex_pattern",
        language(_regex) {
          return "js-regex-for-test";
        },
        content(regex) {
          return regex;
        },
        includeChildren: true,
        languageScope: null,
      });

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
        ((regex_pattern) @gadfly
          (#set! adjust.startAndEndAroundFirstMatchOf "lor\\\\?em"))
        (regex) @regex-outer
        (regex_pattern) @regex-inner
      `,
      );

      lumine.grammars.addGrammar(regexGrammar);
      lumine.grammars.addGrammar(jsGrammar);

      buffer.setText(dedent`
        let foo = /patt.lor?em.ern/;
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: jsGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      // Wait for injections.
      await wait(100);

      let injectionLayers = languageMode.getAllInjectionLayers();
      assert.equal(injectionLayers.length, 1);

      let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
      let scopes = descriptor.getScopesArray();
      assert.ok(
        isEqual(scopes, ["source.js", "regex-outer", "regex-inner", "string.regexp", "gadfly"]),
      );
    });
  });

  describe(".syntaxTreeScopeDescriptorForPosition", () => {
    it("returns a scope descriptor representing the given position in the syntax tree", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      buffer.setText("foo({bar: baz});");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 6]).getScopesArray(), [
          "source.js",
          "program",
          "expression_statement",
          "call_expression",
          "arguments",
          "object",
          "pair",
          "property_identifier",
        ]),
      );

      languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setText("//bar\n");
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await languageMode.nextTransaction;

      assert.ok(
        isEqual(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 5]).getScopesArray(), [
          "source.js",
          "program",
          "comment",
        ]),
      );
    });

    it("includes nodes in injected syntax trees", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      buffer.setText(`
        <div>
          <script>
            html \`
              <span>\${person.name}</span>
            \`
          </script>
        </div>
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const position = buffer.findSync("name").start;
      assert.ok(
        isEqual(editor.syntaxTreeScopeDescriptorForBufferPosition(position).getScopesArray(), [
          "text.html.basic",
          "document",
          "element",
          "script_element",
          "raw_text",
          "program",
          "expression_statement",
          "call_expression",
          "template_string",
          "document",
          "element",
          "template_substitution",
          "member_expression",
          "property_identifier",
        ]),
      );
    });
  });

  describe(".bufferRangeForScopeAtPosition(selector?, position)", () => {
    describe("when selector = null", () => {
      it("returns the range of the smallest node at position", async () => {
        const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        buffer.setText("foo({bar: baz});");

        let languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.ok(
          isEqual(editor.bufferRangeForScopeAtPosition(null, [0, 6]), [
            [0, 5],
            [0, 8],
          ]),
        );
        assert.ok(
          isEqual(editor.bufferRangeForScopeAtPosition(null, [0, 8]), [
            [0, 8],
            [0, 9],
          ]),
        );
      });

      it("includes nodes in injected syntax trees", async () => {
        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (property_identifier) @property
        `,
        );

        const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

        htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText(`
          <div>
            <script>
              html \`
                <span>\${person.name}</span>
              \`
            </script>
          </div>
        `);

        const languageMode = new TreeSitterLanguageMode({
          grammar: htmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const nameProperty = buffer.findSync("name");
        const { start } = nameProperty;
        const position = {
          ...start,
          column: start.column + 2,
        };
        assert.ok(
          isEqual(languageMode.bufferRangeForScopeAtPosition(null, position), nameProperty),
        );
      });
    });

    describe("with a selector", () => {
      it("returns the range of the smallest matching node at position", async () => {
        const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        await grammar.setQueryForTest(
          "highlightsQuery",
          `
          (property_identifier) @variable.other.object.property
          (template_string) @string.quoted.template
        `,
        );

        buffer.setText("a(`${b({ccc: ddd})} eee`);");

        let languageMode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        assert.ok(
          isEqual(editor.bufferRangeForScopeAtPosition(".variable.property", [0, 9]), [
            [0, 8],
            [0, 11],
          ]),
        );
        assert.ok(
          isEqual(editor.bufferRangeForScopeAtPosition(".string.quoted", [0, 6]), [
            [0, 2],
            [0, 24],
          ]),
        );
      });

      it("includes nodes in injected syntax trees", async () => {
        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
        jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);
        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (property_identifier) @variable.other.object.property
        `,
        );

        const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

        htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
        await htmlGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (element) @meta.element.html
        `,
        );

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText(`
          <div>
            <script>
              html \`
                <span>\${person.name}</span>
              \`
            </script>
          </div>
        `);

        const languageMode = new TreeSitterLanguageMode({
          grammar: htmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const nameProperty = buffer.findSync("name");
        const { start } = nameProperty;
        const position = Object.assign({}, start, { column: start.column + 2 });
        assert.ok(
          isEqual(
            languageMode.bufferRangeForScopeAtPosition(".object.property", position),
            nameProperty,
          ),
        );
        assert.ok(
          isEqual(
            languageMode.bufferRangeForScopeAtPosition(".meta.element.html", position),
            buffer.findSync("<span>\\${person\\.name}</span>"),
          ),
        );
      });

      it("reports results correctly when scope ranges have been adjusted", async () => {
        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ((regex) @keyword.operator.optional
            (#set! adjust.startAndEndAroundFirstMatchOf "\\\\?"))
          (regex) @string.regexp.js
          ((comment) @comment.block.js)
          ((comment) @punctuation.definition.comment.begin.js
            (#set! adjust.endAfterFirstMatchOf "^/\\\\*"))
        `,
        );

        lumine.grammars.addGrammar(jsGrammar);

        buffer.setText(dedent`
          let foo = /patt?ern/;
          /* this is a block comment */
        `);

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        let range = languageMode.bufferRangeForScopeAtPosition("keyword", new Point(0, 15));
        assert.equal(range.toString(), `[(0, 15) - (0, 16)]`);

        range = languageMode.bufferRangeForScopeAtPosition("punctuation", new Point(1, 0));
        assert.equal(range.toString(), `[(1, 0) - (1, 2)]`);

        range = languageMode.bufferRangeForScopeAtPosition("comment.block", new Point(1, 0));
        assert.equal(range.toString(), `[(1, 0) - (1, 29)]`);
      });

      it("ignores scopes that are not present because they are covered by a deeper layer", async () => {
        // A similar test to the one above, except now we expect not to see the
        // scope because it's being covered by the injection layer.

        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        let tempJsRegexConfig = {
          ...jsRegexConfig,
          injectionNames: ["js-regex-for-test"],
        };

        const regexGrammar = new TreeSitterGrammar(
          lumine.grammars,
          jsRegexGrammarPath,
          tempJsRegexConfig,
        );

        await regexGrammar.setQueryForTest(
          "highlightsQuery",
          `
          (pattern) @string.regexp
        `,
        );

        jsGrammar.addInjectionPoint({
          type: "regex_pattern",
          language(_regex) {
            return "js-regex-for-test";
          },
          content(regex) {
            return regex;
          },
          languageScope: null,
          coverShallowerScopes: true,
        });

        await jsGrammar.setQueryForTest(
          "highlightsQuery",
          `
          ((regex) @keyword.operator.optional
            (#set! adjust.startAndEndAroundFirstMatchOf "\\\\?"))
          ((regex_pattern) @string.regexp.js)
        `,
        );

        lumine.grammars.addGrammar(regexGrammar);
        lumine.grammars.addGrammar(jsGrammar);

        buffer.setText(dedent`
          let foo = /patt?ern/;
        `);

        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);

        await languageMode.ready;
        await wait(100);

        let point = new Point(0, 15);
        let range = languageMode.bufferRangeForScopeAtPosition("keyword", point);
        assert.equal(range, undefined);
      });

      it("accepts node-matching functions as selectors", async () => {
        const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

        jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

        await jsGrammar.setQueryForTest("highlightsQuery", ";");

        const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

        htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
        await htmlGrammar.setQueryForTest("highlightsQuery", ";");

        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);

        buffer.setText(`
          <div>
            <script>
              html \`
                <span>\${person.name}</span>
              \`
            </script>
          </div>
        `);

        const languageMode = new TreeSitterLanguageMode({
          grammar: htmlGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        const nameProperty = buffer.findSync("name");
        const { start } = nameProperty;
        const position = Object.assign({}, start, { column: start.column + 2 });
        const templateStringInCallExpression = (node) =>
          node.type === "template_string" && node.parent.type === "call_expression";
        assert.ok(
          isEqual(
            languageMode.bufferRangeForScopeAtPosition(templateStringInCallExpression, position),
            [
              [3, 19],
              [5, 15],
            ],
          ),
        );
      });
    });
  });

  describe(".getSyntaxNodeAtPosition(position, where?)", () => {
    it("returns the range of the smallest matching node at position", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      buffer.setText("foo(bar({x: 2}));");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      assert.ok(
        isEqual(languageMode.getSyntaxNodeAtPosition([0, 6]).range, buffer.findSync("bar")),
      );

      const findFoo = (node) => node.type === "call_expression" && node.firstChild.text === "foo";

      assert.ok(
        isEqual(languageMode.getSyntaxNodeAtPosition([0, 6], findFoo).range, [
          [0, 0],
          [0, buffer.getText().length - 1],
        ]),
      );
    });
  });

  describe(".commentStringsForPosition(position)", () => {
    beforeEach(() => {
      lumine.config.unset("editor.commentDelimiters", { scopeSelector: ".source.js" });
      lumine.config.unset("editor.commentStart", { scopeSelector: ".source.js" });
      lumine.config.unset("editor.commentEnd", { scopeSelector: ".source.js" });
      lumine.config.unset("editor.commentDelimiters", { scopeSelector: ".text.html.basic" });
      lumine.config.unset("editor.commentStart", { scopeSelector: ".text.html.basic" });
      lumine.config.unset("editor.commentEnd", { scopeSelector: ".text.html.basic" });
    });

    it("returns the correct comment strings for nested languages", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      lumine.config.set(
        "editor.commentDelimiters",
        {
          line: "//",
          block: ["/*", "*/"],
        },
        { scopeSelector: ".source.js" },
      );

      lumine.config.set("editor.commentStart", "//", { scopeSelector: ".source.js" });

      lumine.config.set(
        "editor.commentDelimiters",
        {
          block: ["<!--", "-->"],
        },
        { scopeSelector: ".text.html.basic" },
      );

      lumine.config.set("editor.commentStart", "<!--", { scopeSelector: ".text.html.basic" });

      lumine.config.set("editor.commentEnd", "-->", { scopeSelector: ".text.html.basic" });

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      buffer.setText(
        `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
      );

      const htmlCommentStrings = {
        commentStartString: "<!--",
        commentEndString: "-->",
        commentDelimiters: {
          line: undefined,
          block: ["<!--", "-->"],
        },
      };
      const jsCommentStrings = {
        commentStartString: "//",
        commentEndString: undefined,
        commentDelimiters: {
          line: "//",
          block: ["/*", "*/"],
        },
      };

      // Needs a short delay to allow injection grammars to be loaded.
      await languageMode.nextTransaction;

      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings),
      );
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings));
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings));
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
          // This is the curveball. Original position is inside the HTML, so
          // that's what the delimiters will be. But `commentStartString` will be
          // `// ` because it looks up the scope of the first non-whitespace
          // content on the row.
          commentStartString: "//",
          commentEndString: undefined,
          commentDelimiters: {
            line: undefined,
            block: ["<!--", "-->"],
          },
        }),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings),
      );
    });

    it("uses grammar comment settings when config data is missing", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      buffer.setText(
        `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
      );

      const htmlCommentStrings = {
        commentStartString: "<!--",
        commentEndString: "-->",
        commentDelimiters: {
          line: undefined,
          block: ["<!--", "-->"],
        },
      };
      const jsCommentStrings = {
        commentStartString: "//",
        commentEndString: undefined,
        commentDelimiters: {
          line: "//",
          block: ["/*", "*/"],
        },
      };

      // Needs a short delay to allow injection grammars to be loaded.
      await languageMode.nextTransaction;

      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings),
      );
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings));
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings));
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
          // This is the curveball. Original position is inside the HTML, so
          // that's what the delimiters will be. But `commentStartString` will be
          // `// ` because it looks up the scope of the first non-whitespace
          // content on the row.
          commentStartString: "//",
          commentEndString: undefined,
          commentDelimiters: {
            line: undefined,
            block: ["<!--", "-->"],
          },
        }),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings),
      );
    });

    it("constructs the right comment settings when grammar data is missing", async (t) => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      t.mock.method(
        jsGrammar,
        "getCommentDelimiters",
        constant({
          line: undefined,
          block: undefined,
        }),
      );
      t.mock.method(
        htmlGrammar,
        "getCommentDelimiters",
        constant({
          line: undefined,
          block: undefined,
        }),
      );

      lumine.config.set(
        "editor.commentDelimiters",
        {
          line: "//",
          block: ["/*", "*/"],
        },
        { scopeSelector: ".source.js" },
      );

      lumine.config.set(
        "editor.commentDelimiters",
        {
          block: ["<!--", "-->"],
        },
        { scopeSelector: ".text.html.basic" },
      );

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);

      const languageMode = new TreeSitterLanguageMode({
        grammar: htmlGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      buffer.setText(
        `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
      );

      const htmlCommentStrings = {
        commentStartString: "<!--",
        commentEndString: "-->",
        commentDelimiters: {
          line: undefined,
          block: ["<!--", "-->"],
        },
      };
      const jsCommentStrings = {
        commentStartString: "//",
        commentEndString: undefined,
        commentDelimiters: {
          line: "//",
          block: ["/*", "*/"],
        },
      };

      // Needs a short delay to allow injection grammars to be loaded.
      await languageMode.nextTransaction;

      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings),
      );
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings));
      assert.ok(isEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings));
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
          // This is the curveball. Original position is inside the HTML, so
          // that's what the delimiters will be. But `commentStartString` will be
          // `// ` because it looks up the scope of the first non-whitespace
          // content on the row.
          commentStartString: "//",
          commentEndString: undefined,
          commentDelimiters: {
            line: undefined,
            block: ["<!--", "-->"],
          },
        }),
      );
      assert.ok(
        isEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings),
      );
    });
  });

  describe("TextEditor.selectLargerSyntaxNode and .selectSmallerSyntaxNode", () => {
    it("expands and contracts the selection based on the syntax tree", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (program) @source
      `,
      );

      buffer.setText(dedent`
        function a (b, c, d) {
          eee.f()
          g()
        }
      `);

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([1, 3]);
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee.f");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee.f()");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "{\n  eee.f()\n  g()\n}");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "function a (b, c, d) {\n  eee.f()\n  g()\n}");

      editor.selectSmallerSyntaxNode();
      assert.equal(editor.getSelectedText(), "{\n  eee.f()\n  g()\n}");
      editor.selectSmallerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee.f()");
      editor.selectSmallerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee.f");
      editor.selectSmallerSyntaxNode();
      assert.equal(editor.getSelectedText(), "eee");
      editor.selectSmallerSyntaxNode();
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [1, 3],
          [1, 3],
        ]),
      );
    });

    it("handles injected languages", async () => {
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (property_identifier) @property
        (call_expression (identifier) @function)
        (template_string) @string
        (template_substitution
          ["\${" "}"] @interpolation)
      `,
      );

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);
      await htmlGrammar.setQueryForTest(
        "highlightsQuery",
        `
        (document) @html
        (tag_name) @tag
        (attribute_name) @attr
      `,
      );

      lumine.grammars.addGrammar(htmlGrammar);

      buffer.setText("a = html ` <b>c${def()}e${f}g</b> `");
      const languageMode = new TreeSitterLanguageMode({
        grammar: jsGrammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition({
        row: 0,
        column: buffer.getText().indexOf("ef()"),
      });
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "def");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "def()");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "${def()}");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "c${def()}e${f}g");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "<b>c${def()}e${f}g</b>");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "<b>c${def()}e${f}g</b> ");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "` <b>c${def()}e${f}g</b> `");
      editor.selectLargerSyntaxNode();
      assert.equal(editor.getSelectedText(), "html ` <b>c${def()}e${f}g</b> `");
    });
  });

  describe("indentation", () => {
    beforeEach(async () => {
      const workspaceWhitespace = path.resolve(
        require("node:path").resolve(__dirname, "../../spec"),
        "..",
        "..",
        "whitespace",
      );
      await lumine.packages.activatePackage(
        fs.existsSync(workspaceWhitespace) ? workspaceWhitespace : "whitespace",
      );
      lumine.config.set("whitespace.removeTrailingWhitespace", false);
    });

    it("interprets @indent and @dedent captures", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        `
        "if" @indent
        "else" @dedent
      `,
      );

      const originalText = "if (foo)";
      buffer.setText(originalText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([0, 8]);
      editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
      await new Promise(process.nextTick);

      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(1, 2)"));

      editor.insertText('console.log("bar");\n', { autoIndent: true, autoIndentNewline: true });

      editor.insertText("else", { autoIndent: true });
      await new Promise(process.nextTick);

      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 4)"));

      editor.undo();
      editor.undo();
      editor.undo();

      assert.deepEqual(buffer.getText(), originalText);
    });

    it("honors refuted indentation predicates", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ("if" @indent
          (#is-not? indent.matchesComparisonRow startPosition))
      `,
      );
      buffer.setText("if (foo)");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([0, 8]);
      editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
      await languageMode.atTransactionEnd();

      assert.ok(isEqual(editor.getLastCursor().getBufferPosition(), [1, 0]));
    });

    it("allows @dedents to cancel out @indents when appropriate", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        "{" @indent
        "}" @dedent
      `,
      );

      buffer.setText("if (foo) { bar(); }");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      // await wait(0);

      editor.setCursorBufferPosition([0, 19]);
      editor.insertText("\n", { autoIndentNewline: true });
      await wait(0);
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(1, 0)"));

      // a } that comes before a { should not cancel it out.
      buffer.setText("} else if (foo) {");
      editor.setCursorBufferPosition([0, 17]);
      await wait(0);
      editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
      await wait(0);

      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(1, 2)"));
    });

    it("allows @dedent.next to decrease the indent of the next line before any typing takes place", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      // Pretend we're in a universe where lines after comments should be
      // dedented.
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        (comment) @dedent.next
      `,
      );

      buffer.setText("  // lorem ipsum");

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([0, 14]);
      editor.insertText("\n", { autoIndentNewline: true });
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(1, 0)"));
    });

    it("allows @match.next to decrease the indent of the next line before any typing takes place", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      // When the comparison row contains the end of a lexical declaration, we
      // want the next line to match the indentation of whichever line _began_
      // that lexical declaration. (But for this test we'll add an offset of 1
      // so we can be sure we're not just defaulting to column 0 for some other
      // reason.)
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ((lexical_declaration) @match.next
          (#is? indent.matchesComparisonRow endPosition)
          (#set! indent.match startPosition)
          (#set! indent.offset 1)
        )
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      buffer.setText(dedent`
        let foo = longMethodWithArguments(1, 2, 3, 4, 5,
                    6, 7, 8);
      `);

      await languageMode.atTransactionEnd();

      editor.setCursorBufferPosition([1, 21]);
      editor.insertText("\n", { autoIndentNewline: true });
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 2)"));
    });

    it("resolves @match captures", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        (template_string
          "\`" @match
          (#is? test.last true)
          (#set! indent.matchIndentOf parent.firstChild.startPosition))
      `,
      );

      buffer.setText(dedent`
        \`
                  this is a ridiculous amount of indentation
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.setCursorBufferPosition([1, 52]);
      editor.getLastCursor().moveToEndOfLine();
      editor.insertText("\n", { autoDecreaseIndent: true, autoIndentNewline: true });
      await wait(0);
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 10)"));

      editor.insertText("`", { autoIndent: true, autoDecreaseIndent: true });
      await wait(0);
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 1)"));
    });

    it("prefers a @match capture even if a @dedent matches first", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        (template_string
          "\`" @dedent @match
          (#is? test.last true)
          (#set! indent.match parent.firstChild.startPosition))
      `,
      );

      buffer.setText(dedent`
        \`
                  this is a ridiculous amount of indentation
      `);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.setCursorBufferPosition([1, 52]);
      editor.getLastCursor().moveToEndOfLine();
      editor.insertText("\n", { autoDecreaseIndent: true, autoIndentNewline: true });
      await wait(0);
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 10)"));

      editor.insertText("`", { autoIndent: true, autoDecreaseIndent: true });
      await wait(0);
      assert.ok(isEqual(editor.getLastCursor().getBufferPosition().toString(), "(2, 1)"));
    });

    it("adjusts correctly when text is pasted", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let textToPaste = `// this is a comment\n// and this is another`;
      buffer.setText(textToPaste);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });

      // Don't rely on this method to give us an accurate answer.
      t.mock.method(languageMode, "suggestedIndentForLineAtBufferRow", () => 9);

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.selectAll();
      editor.cutSelectedText();

      let emptyClassText = dedent`
        class Example {

        }
      `;

      buffer.setText(emptyClassText);
      await wait(0);

      editor.setCursorBufferPosition([1, 2]);
      editor.pasteText({ autoIndent: true });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `  // this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `  // and this is another`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it('skips trying to insert at the correct indentation level when "paste without formatting" is invoked', async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let textToPaste = `// this is a comment\n  // and this is another`;
      buffer.setText(textToPaste);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.selectAll();
      editor.cutSelectedText();

      let emptyClassText = dedent`
        class Example {

        }
      `;

      buffer.setText(emptyClassText);
      await wait(0);

      editor.setCursorBufferPosition([1, 0]);
      // These are the same options used by the
      // `editor:paste-without-reformatting` command.
      editor.pasteText({
        normalizeLineEndings: false,
        autoIndent: false,
        preserveTrailingLineIndentation: true,
      });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `// this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `  // and this is another`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("preserves relative indentation across pasted text", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let textToPaste = `// this is a comment\n  // and this is another`;
      buffer.setText(textToPaste);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.selectAll();
      editor.cutSelectedText();

      let emptyClassText = dedent`
        class Example {

        }
      `;

      buffer.setText(emptyClassText);
      await wait(0);

      editor.setCursorBufferPosition([1, 0]);
      editor.pasteText({ autoIndent: true });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `  // this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `    // and this is another`);

      assert.deepEqual(editor.lineTextForBufferRow(3), `}`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("preserves relative indentation across pasted text (when the pasted text ends in a newline)", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let textToPaste = `// this is a comment\n  // and this is another\n`;
      buffer.setText(textToPaste);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.selectAll();
      editor.cutSelectedText();

      let emptyClassText = dedent`
        class Example {
        }
      `;

      buffer.setText(emptyClassText);
      await wait(0);

      editor.setCursorBufferPosition([1, 0]);
      editor.pasteText({ autoIndent: true });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `  // this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `    // and this is another`);

      assert.deepEqual(editor.lineTextForBufferRow(3), `}`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("auto-indents correctly if any change in a transaction wants auto-indentation", async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      editor.updateAutoIndent(true);

      // Pretend we're in a universe where a line comment should cause the next
      // line to be indented, but only in a class body.
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
        ((comment) @indent
          (#is? test.descendantOfType class_body))
      `,
      );

      let emptyClassText = dedent`
        class Example {

        }
      `;

      buffer.setText(emptyClassText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      t.mock.method(languageMode, "suggestedIndentForBufferRow");

      editor.setCursorBufferPosition([0, 15]);
      editor.transact(() => {
        // Each insertion sees the synchronous indentation produced before it.
        editor.insertNewline();
        editor.insertText("// this is a comment", { autoIndent: true, autoDecreaseIndent: true });
        editor.insertNewline();
        editor.insertText("// and this is another", { autoIndent: true, autoDecreaseIndent: true });
        editor.insertNewline();
      });

      assert.equal(languageMode.publicationPending, false);
      assert.notEqual(languageMode.suggestedIndentForBufferRow.mock.callCount(), 0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `  // this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `    // and this is another`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("does not auto-indent if no change in a transaction wants auto-indentation", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      // Pretend we're in a universe where a line comment should cause the next
      // line to be indented, but only in a class body.
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
        ((comment) @indent
          (#is? test.descendantOfType class_body))
      `,
      );

      let emptyClassText = dedent`
        class Example {

        }
      `;

      buffer.setText(emptyClassText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.setCursorBufferPosition([1, 0]);
      editor.transact(() => {
        editor.insertText("// this is a comment", { autoIndent: false });
        editor.insertNewline();
        editor.insertText("// and this is another", { autoIndent: false });
        editor.insertNewline();
      });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `// this is a comment`);

      assert.deepEqual(editor.lineTextForBufferRow(2), `// and this is another`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("auto-dedents exactly once and not after each new insertion on a line", async () => {
      editor.updateAutoIndent(true);
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let emptyClassText = dedent`
        class Example {
          if (foo) {

        }
      `;

      buffer.setText(emptyClassText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);
      editor.setCursorBufferPosition([2, 0]);
      editor.insertText("    ");
      await wait(0);
      editor.insertText("}", { autoIndent: true });

      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(2), `  }`);

      editor.indentSelectedRows();
      editor.insertText(" ", { autoIndent: true });
      await languageMode.atTransactionEnd();
      assert.deepEqual(editor.lineTextForBufferRow(2), `    } `);
    });

    it("maintains indent level through multiple newlines (removeTrailingWhitespace: true)", async () => {
      editor.updateAutoIndent(true);
      lumine.config.set("whitespace.removeTrailingWhitespace", true);
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let emptyClassText = dedent`
          class Example {

          }
        `;

      buffer.setText(emptyClassText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([1, 0]);
      editor.indent();
      await languageMode.atTransactionEnd();
      editor.insertText("// this is a comment", { autoIndent: true });
      await languageMode.atTransactionEnd();
      assert.deepEqual(editor.lineTextForBufferRow(1), "  // this is a comment");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(2), "  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(3), "  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(4), "  ");
    });

    it("does not attempt to adjust indent on pasted text without a newline", async () => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let textToPaste = `a comment`;
      buffer.setText(textToPaste);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await wait(0);

      editor.selectAll();
      editor.cutSelectedText();

      let emptyClassText = dedent`
        class Example {
              // this is…
        }
      `;

      buffer.setText(emptyClassText);
      await wait(0);

      editor.setCursorBufferPosition([1, 18]);
      editor.pasteText({ autoIndent: true });
      await wait(0);

      assert.deepEqual(editor.lineTextForBufferRow(1), `      // this is…a comment`);

      editor.undo();
      await wait(0);

      assert.deepEqual(editor.getText(), emptyClassText);
    });

    it("maintains indent level through multiple newlines (removeTrailingWhitespace: false)", async () => {
      editor.updateAutoIndent(true);
      lumine.config.set("whitespace.removeTrailingWhitespace", false);
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      let emptyClassText = dedent`
      class Example {

      }
      `;

      buffer.setText(emptyClassText);

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      editor.setCursorBufferPosition([1, 0]);
      editor.indent();
      await languageMode.atTransactionEnd();
      editor.insertText("// this is a comment", { autoIndent: true });
      await languageMode.atTransactionEnd();
      assert.deepEqual(editor.lineTextForBufferRow(1), "  // this is a comment");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(2), "  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(3), "  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      assert.deepEqual(editor.lineTextForBufferRow(4), "  ");
    });

    it(`can indent properly in a multi-cursor environment without auto-indenting large ranges of the buffer`, async (t) => {
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      assert.equal(editor.getUndoGroupingInterval(), 300);

      await grammar.setQueryForTest(
        "indentsQuery",
        scm`
        ["{"] @indent
        ["}"] @dedent
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      t.mock.method(languageMode, "suggestedIndentForBufferRows");
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      // No spaces after the `{`s in these examples so that we can more easily
      // compare expected output to actual output.
      buffer.setText(dedent`
        function test () {return }

        function test () {return }

        function test () {return }
      `);

      assert.equal(languageMode.suggestedIndentForBufferRows.mock.callCount(), 0);

      editor.setCursorBufferPosition([0, 18]);
      editor.addCursorAtBufferPosition([2, 18]);
      editor.addCursorAtBufferPosition([4, 18]);

      editor.insertNewline({
        autoIndent: true,
        autoIndentNewline: true,
        autoDecreaseIndent: true,
      });

      await editor.whenGrammarSettled();

      assert.equal(
        buffer.getText(),
        dedent`
        function test () {
          return }

        function test () {
          return }

        function test () {
          return }
      `,
      );
    });
  });
});

function getDisplayText(editor) {
  return editor.displayLayer.getText();
}

function expectTokensToEqual(editor, expectedTokenLines) {
  const lastRow = editor.getLastScreenRow();

  let languageMode = editor.getBuffer().getLanguageMode();
  let layers = languageMode.getAllLanguageLayers();
  let baseScopeClasses = new Set();

  // Ignore the base scope applied within each language layer.
  for (let layer of layers) {
    let grammar = layer.grammar;
    if (!grammar) {
      continue;
    }
    let scopeClass = layer.grammar.scopeName
      .split(".")
      .map((p) => `syntax--${p}`)
      .join(" ");
    baseScopeClasses.add(scopeClass);
  }

  // Assert that the correct tokens are returned regardless of which row
  // the highlighting iterator starts on.
  for (let startRow = 0; startRow <= lastRow; startRow++) {
    // Clear the screen line cache between iterations, but not on the first
    // iteration, so that the first iteration tests that the cache has been
    // correctly invalidated by any changes.
    if (startRow > 0) {
      editor.displayLayer.clearSpatialIndex();
    }

    editor.displayLayer.getScreenLines(startRow, Infinity);

    const tokenLines = [];
    for (let row = startRow; row <= lastRow; row++) {
      let lineTokens = editor.tokensForScreenRow(row);
      let result = [];

      for (let token of lineTokens) {
        let { text, scopes: rawScopes } = token;
        let scopes = [];
        for (let scope of rawScopes) {
          if (baseScopeClasses.has(scope)) {
            continue;
          }
          scopes.push(
            scope
              .split(" ")
              .map((c) => c.replace("syntax--", ""))
              .join(" "),
          );
        }
        result.push({ text, scopes });
      }
      tokenLines[row] = result;
    }

    // console.log('EXPECTED:', expectedTokenLines);
    // console.log('ACTUAL:', tokenLines);

    for (let row = startRow; row <= lastRow; row++) {
      const tokenLine = tokenLines[row];
      const expectedTokenLine = expectedTokenLines[row];

      for (let i = 0; i < tokenLine.length; i++) {
        assert.deepEqual(
          tokenLine[i],
          expectedTokenLine[i],
          `Token ${i}, row: ${row}, startRow: ${startRow}`,
        );
      }
    }
  }

  // Fully populate the screen line cache again so that cache invalidation
  // due to subsequent edits can be tested.
  editor.displayLayer.getScreenLines(0, Infinity);
}

const HTML_INNERHTML_ASSIGNMENT_INJECTION_POINT = {
  type: "assignment_expression",

  language(callExpression) {
    const { firstChild } = callExpression;
    if (firstChild.type === "member_expression") {
      if (firstChild.lastChild.text === "innerHTML") {
        return "html";
      }
    }
  },

  content(callExpression) {
    const { lastChild } = callExpression;
    if (lastChild.type === "template_string") {
      return stringFragmentsOfTemplateString(lastChild);
    }
  },
};

const HTML_TEMPLATE_LITERAL_INJECTION_POINT = {
  type: "call_expression",
  language(node) {
    if (node.lastChild?.type === "template_string" && node.firstChild?.type === "identifier") {
      return node.firstChild?.text;
    }
  },
  content(node) {
    return stringFragmentsOfTemplateString(node.lastChild);
  },
};

const SCRIPT_TAG_INJECTION_POINT = {
  type: "script_element",
  language() {
    return "javascript";
  },
  content(node) {
    return node?.child(1);
  },
};

const JSDOC_INJECTION_POINT = {
  type: "comment",
  language(comment) {
    if (comment.text?.startsWith("/**")) return "jsdoc";
  },
  content(comment) {
    return comment;
  },
};

function stringFragmentsOfTemplateString(templateStringNode) {
  return templateStringNode.children.filter((c) => c.type === "string_fragment");
}
