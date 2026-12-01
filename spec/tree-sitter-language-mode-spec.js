const fs = require("fs");
const path = require("path");
const dedent = require("dedent");
const TextBuffer = require("../src/text-buffer");
const { Point, Range } = TextBuffer;
const CSON = require("@lumine-code/season");
const TextEditor = require("../src/text-editor");
const TreeSitterGrammar = require("../src/tree-sitter-grammar");
const TreeSitterLanguageMode = require("../src/tree-sitter-language-mode");
const GrammarRegistry = require("../src/grammar-registry");
const ScopeResolver = require("../src/scope-resolver");
const createRandom = require("./helpers/seeded-random");
const { getRandomBufferRange, buildRandomLines } = require("./helpers/random");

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
  return query.captures.calls
    .allArgs()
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
      jasmine.useRealClock();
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
      expect(languageMode.tokenized).toBe(false);

      const { range, changeCount, autoIndentRequests } = await languageMode.atTransactionEnd();
      expect(range).toBeNull();
      expect(changeCount).toBe(0);
      expect(autoIndentRequests).toBe(0);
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

    it("loads the opt-in query and preserves whole-document ownership after an edit", async () => {
      const source = "// " + "x".repeat(2048) + "\nconst value = 1;\n";
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      expect(layer.queries.parseBoundariesQuery).toBeDefined();
      spyOn(languageMode, "parse").and.callThrough();
      buffer.insert([0, 0], "\n");
      await languageMode.atTransactionEnd();
      const calls = languageMode.parse.calls.allArgs();
      const ranges = calls.find((args) => args[2]?.length > 1)?.[2];
      expect(ranges).toBeDefined();
      expect(ranges[0].startIndex).toBe(0);
      expect(ranges[0].endIndex).toBe(ranges[1].startIndex);
      expect(ranges.at(-1).endIndex).toBe(buffer.getLength());
      expect(layer.getCurrentRanges()).toBeNull();
      expect(layer.tree.rootNode.hasError).toBe(false);
      expect(layer.tree.rootNode.endIndex).toBe(buffer.getLength());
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
        expect(layer.getParseRanges(null).map(({ endIndex }) => endIndex)).toEqual([
          1024,
          source.length,
        ]);
        const originalDepth = layer.depth;
        layer.depth = 1;
        try {
          const included = [{ startIndex: 0, endIndex: source.length }];
          expect(layer.getParseRanges(included)).toBe(included);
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
        expect(layer.getParseRanges(included)).toBe(included);
        grammar.queryPaths.parseBoundariesInjections = true;
        expect(
          layer.getParseRanges(included).map(({ startIndex, endIndex }) => [startIndex, endIndex]),
        ).toEqual([
          [0, 1024],
          [1024, 1500],
          [2500, 3600],
          [3600, source.length],
        ]);
        expect(JSON.stringify(included)).toBe(before);
        expect(layer.getCurrentRanges()).toBeNull();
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
        expect(layer.getParseRanges(included)).toBe(included);
        expect(layer.tree).toBe(previousTree);
        expect(previousTree.rootNode.hasChanges).toBe(false);
        expect(layer.parseCompactionEdits).toEqual([]);
        expect(layer.treeIsDirty).toBe(false);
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
          expect(layer).toBeDefined();
          expect(layer.depth).toBe(1);
          expect(Boolean(layer.queries.parseBoundariesQuery)).toBe(enabled);
          expect(layer.requestedQueryTypes.has("parseBoundariesQuery")).toBe(enabled);
        } finally {
          buffer.setLanguageMode(null);
          registration.dispose();
          injectedGrammar.deactivate();
          grammar.subscriptions.dispose();
        }
      }
    });

    it("forces a reparse after metadata-only fragment consolidation", async () => {
      const source = "/*x*/".repeat(64);
      const languageMode = await setUp(source);
      const layer = languageMode.rootLanguageLayer;
      const oldTree = layer.tree;
      expect(layer.treeIsDirty).toBe(false);
      grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
      const changedRoots = [];
      const query = layer.queries.parseBoundariesQuery;
      const capture = query.captures.bind(query);
      spyOn(query, "captures").and.callFake((node, options) => {
        changedRoots.push(node.hasChanges);
        return capture(node, options);
      });
      layer.getParseRanges(null);
      expect(changedRoots).toEqual([false, true]);
      for (const edit of layer.parseCompactionEdits) {
        expect(edit.startPosition).toEqual(buffer.positionForCharacterIndex(edit.startIndex));
        expect(edit.oldEndPosition).toEqual(buffer.positionForCharacterIndex(edit.oldEndIndex));
        expect(edit.newEndPosition).toEqual(edit.oldEndPosition);
      }
      expect(query.captures.calls.allArgs().every((args) => args[1]?.maxStartDepth === 1)).toBe(
        true,
      );
      expect(layer.treeIsDirty).toBe(true);
      expect(oldTree.rootNode.hasChanges).toBe(false);
      spyOn(languageMode, "parse").and.callThrough();
      const tree = layer.getOrParseTree();
      expect(languageMode.parse).toHaveBeenCalled();
      expect(tree).not.toBe(oldTree);
      expect(tree.rootNode.hasError).toBe(false);
      expect(tree.rootNode.descendantsOfType("comment").length).toBe(64);
    });

    it("expands dirty shallow groups and deduplicates their nested boundaries", async () => {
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
        captures: jasmine.createSpy("captures").and.callFake((node) => {
          if (node === dirty) return [boundary(dirty), boundary(nested), boundary(nested)];
          if (node === nested) return [boundary(nested), boundary(fragment)];
          return [boundary(dirty), boundary(clean), boundary(leaf), boundary(dirty)];
        }),
      };
      layer.queries.parseBoundariesQuery = query;
      try {
        expect(layer.getParseBoundaryCaptures().map(({ node }) => node.id)).toEqual([
          1, 2, 3, 4, 5,
        ]);
        expect(describeBudgetedQueryCalls(query)).toEqual([
          [layer.tree.rootNode.id, 2, "function", 4096],
          [dirty.id, 3, "function", 4096],
          [nested.id, 3, "function", 4096],
        ]);
      } finally {
        layer.queries.parseBoundariesQuery = original;
      }
    });

    it("keeps dirty containers and only enough successors to realign their boundaries", async () => {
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
        captures: jasmine.createSpy("captures").and.callFake((node) => {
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
        expect(
          captures.filter(({ name }) => name === "parse.boundary").map(({ node }) => node.id),
        ).toEqual([1, 2, 3, 5, 6, 7, 8, 10, 11]);
        expect(captures.find(({ name }) => name === "other").node).toBe(farDocument);
        expect(describeBudgetedQueryCalls(query)).toEqual([
          [layer.tree.rootNode.id, 1, "function", 4096],
          [dirtyDocument.id, 2, "function", 4096],
          [dirtyRow.id, 2, "function", 4096],
        ]);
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
        expect(layer.getParseBoundaryCaptures().map(({ node }) => node.id)).toEqual([0, 1, 2, 3]);
      } finally {
        layer.queries.parseBoundariesQuery = original;
      }
    });

    it("keeps initial anchors when an edit outside captured groups leaves them unchanged", async () => {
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
      spyOn(query, "captures").and.returnValue(groups);
      expect(layer.getParseBoundaryCaptures().map(({ node }) => node.endIndex)).toEqual([
        390, 780, 1170,
      ]);
      expect(query.captures.calls.count()).toBe(1);
    });

    it("keeps one budgeted query without a depth limit when the option is absent or invalid", async () => {
      const languageMode = await setUp("const value = 1;\n");
      const layer = languageMode.rootLanguageLayer;
      const query = layer.queries.parseBoundariesQuery;
      spyOn(query, "captures").and.returnValue([]);
      for (const option of [undefined, -1, 33, 1.5, Infinity, "2"]) {
        grammar.queryPaths.parseBoundariesMaxStartDepth = option;
        query.captures.calls.reset();
        expect(layer.getParseBoundaryCaptures()).toEqual([]);
        expect(describeBudgetedQueryCalls(query)).toEqual([
          [layer.tree.rootNode.id, undefined, "function", 4096],
        ]);
        expect(query.captures.calls.mostRecent().args[1].maxStartDepth).toBeUndefined();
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

    it("rescans new layers and work created while an earlier batch settles", async () => {
      jasmine.useRealClock();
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
      const getLayers = spyOn(languageMode, "getAllLanguageLayers").and.callFake(() => layers);
      let settled = false;

      const settlement = languageMode.atGrammarSettlement().then((transaction) => {
        settled = true;
        return transaction;
      });
      await waitForCondition(() => getLayers.calls.count() >= 1);
      expect(settled).toBe(false);

      rootLayer.queryReloadPromise = null;
      rootLayer.injectionPopulationDrainPromise = null;
      layers.push(lateLayer);
      rootQuery.resolve();
      rootDrain.resolve();
      await waitForCondition(() => getLayers.calls.count() >= 2);
      expect(settled).toBe(false);

      lateLayer.queryReloadPromise = null;
      lateLayer.injectionPopulationDrainPromise = null;
      lateQuery.resolve();
      lateDrain.resolve();

      const transaction = await settlement;
      expect(transaction.parseError).toBeNull();
      expect(languageMode.hasQuery("tagsQuery")).toBe(true);
    });

    it("publishes late injections synchronously when their grammar is already loaded", async () => {
      jasmine.useRealClock();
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
      expect(languageMode.hasQuery("tagsQuery")).toBe(false);
      languageMode.syncTimeoutMicros = 1000000;
      await new Promise((resolve) => setImmediate(resolve));

      const registration = lumine.grammars.addGrammar(injectedGrammar);

      try {
        expect(languageMode.publicationPending).toBe(false);
        expect(languageMode.hasQuery("tagsQuery")).toBe(true);
        const groups = await editor.getGrammarQueryCaptureGroups("tagsQuery");
        expect(groups.some(({ grammar: groupGrammar }) => groupGrammar === injectedGrammar)).toBe(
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

      await expectAsync(languageMode.atGrammarSettlement()).toBeRejectedWithError(
        "query reload failed",
      );
      languageMode.rootLanguageLayer.queryReloadPromise = null;
    });
  });

  describe("grammar removal lifecycle", () => {
    it("abandons yielded and queued injection discovery when window unload begins", async () => {
      jasmine.useRealClock();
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
        spyOn(mode, "_yieldForInjectionCandidateScan").and.callFake(
          () =>
            new Promise((resolve) => {
              resume = resolve;
              yielded();
            }),
        );
        const layer = mode.rootLanguageLayer;
        const reconcile = spyOn(layer, "_reconcileInjections").and.callThrough();
        const parse = spyOn(mode, "parse").and.callThrough();
        const population = layer._populateInjections(buffer.getRange(), null);
        await waiting;
        layer._populateInjections(buffer.getRange(), null);

        registry.beginWindowUnload();
        resume();
        await population;

        expect(reconcile).not.toHaveBeenCalled();
        expect(parse).not.toHaveBeenCalled();
        expect(layer.pendingInjectionPopulationRequests).toEqual([]);
        expect(layer.injectionPopulationDrainPromise).toBeNull();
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

    it("releases injection and root-range registrations during window unload without parsing", async () => {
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
        expect(child.grammar).toBe(injectedGrammar);
        const rootTree = mode.tree;
        const childTree = child.tree;
        const populate = spyOn(
          mode.rootLanguageLayer,
          "_performPopulateInjections",
        ).and.callThrough();
        const parse = spyOn(mode, "parse").and.callThrough();
        const updateChild = spyOn(child, "update").and.callThrough();
        const removed = jasmine.createSpy("removed injection");
        const subscription = grammar.onDidRemoveInjectionPoint(removed);

        registry.beginWindowUnload();
        injection.dispose();
        rootRanges.dispose();
        injectedRegistration.dispose();
        grammar.addInjectionPoint(injectionPoint);
        grammar.removeInjectionPoint(injectionPoint);

        expect(grammar.injectionPointsByType.regex_pattern).toBeUndefined();
        expect(registry.rootLanguageRangesByBuffer.has(buffer)).toBe(false);
        expect(registry.grammarForId(injectedGrammar.scopeName)).toBeUndefined();
        expect(removed).toHaveBeenCalledTimes(2);
        expect(mode.tree).toBe(rootTree);
        expect(child.tree).toBe(childTree);
        expect(populate).not.toHaveBeenCalled();
        expect(parse).not.toHaveBeenCalled();
        expect(updateChild).not.toHaveBeenCalled();
        buffer.setLanguageMode(null);
        expect(child.destroyed).toBe(true);
        expect(mode.rootLanguageLayer).toBeNull();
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
        expect(languageMode.rootLanguageLayer).toBeNull();

        expect(() => injected.registration.dispose()).not.toThrow();
        await languageMode.ready;
        expect(languageMode.rootLanguageLayer).not.toBeNull();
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
        expect(buffer.getLanguageMode()).toBe(languageMode);
        expect(languageMode.rootLanguageLayer).toBeNull();

        expect(() => injected.registration.dispose()).not.toThrow();
        expect(lumine.grammars.grammarForId(injected.grammar.scopeName)).toBeUndefined();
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

    it("unsubscribes a destroyed layer from grammar query changes", async () => {
      const layer = await buildLanguageLayer();
      spyOn(layer, "reloadGrammarQuery").and.resolveTo();

      layer.destroy();
      grammar.emitter.emit("did-change-query", { queryType: "highlightsQuery" });

      expect(layer.reloadGrammarQuery).not.toHaveBeenCalled();
    });

    it("serializes distinct query reloads without dropping either one", async () => {
      const layer = await buildLanguageLayer();
      let releaseFirstReload;
      spyOn(layer, "reloadGrammarQuery").and.callFake((queryType) => {
        if (queryType === "highlightsQuery") {
          return new Promise((resolve) => {
            releaseFirstReload = resolve;
          });
        }
        return Promise.resolve();
      });

      grammar.emitter.emit("did-change-query", { queryType: "highlightsQuery" });
      grammar.emitter.emit("did-change-query", { queryType: "foldsQuery" });
      expect(layer.reloadGrammarQuery.calls.allArgs()).toEqual([["highlightsQuery"]]);

      releaseFirstReload();
      await layer.queryReloadPromise;

      expect(layer.reloadGrammarQuery.calls.allArgs()).toEqual([
        ["highlightsQuery"],
        ["foldsQuery"],
      ]);
    });

    it("recovers a query that was unavailable when the layer loaded", async () => {
      const layer = await buildLanguageLayer();
      delete layer.queries.foldsQuery;

      await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
      await layer.queryReloadPromise;

      expect(layer.queries.foldsQuery).toBeDefined();
    });

    it("replaces the cached query while retained native query handles stay usable", async () => {
      const layer = await buildLanguageLayer();
      const oldQuery = layer.queries.highlightsQuery;
      const root = layer.tree.rootNode;
      const captures = oldQuery.captures(root).map((capture) => capture.name);

      await grammar.setQueryForTest("highlightsQuery", "(identifier) @constant");
      await layer.queryReloadPromise;

      expect(layer.queries.highlightsQuery).not.toBe(oldQuery);
      expect(oldQuery.captures(root).map((capture) => capture.name)).toEqual(captures);
    });
  });

  describe("query capture groups", () => {
    async function buildChunkedMode(source, query) {
      jasmine.useRealClock();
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

    it("returns resolved captures without exposing language layers", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      await grammar.setQueryForTest("tagsQuery", "(identifier) @name");
      buffer.setText("const alpha = beta;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);

      expect(languageMode.hasQuery("tagsQuery")).toBe(true);
      await languageMode.atGrammarSettlement();
      const paintResolver = languageMode.rootLanguageLayer.scopeResolver;
      const paintBoundaries = [...paintResolver.boundaries];
      spyOn(paintResolver, "reset").and.callThrough();
      const groups = await languageMode.getQueryCaptureGroups("tagsQuery");

      expect(groups.length).toBe(1);
      expect(groups[0].grammar).toBe(grammar);
      expect(groups[0].captures.map((capture) => capture.node.text)).toEqual(["alpha", "beta"]);
      expect([...paintResolver.boundaries]).toEqual(paintBoundaries);
      expect(paintResolver.reset).not.toHaveBeenCalled();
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
        expect(rootGroup.captures.map(({ node }) => node.text)).toEqual(["alpha", "beta"]);
        expect(injectedGroups.length).toBe(2);
        expect(
          injectedGroups.flatMap(({ captures }) => captures.map(({ node }) => node.text)),
        ).toEqual(["alpha", "beta"]);
      } finally {
        buffer.setLanguageMode(null);
        registration.dispose();
        injectedGrammar.deactivate();
      }
    });

    it("yields without changing capture order, duplicates, predicates, or enclosing captures", async () => {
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
      spyOn(languageMode, "_yieldForQueryCaptureScan").and.callFake(() => {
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

      expect(languageMode._yieldForQueryCaptureScan).toHaveBeenCalled();
      expect(groups[0].captures.map(describeCapture)).toEqual(expected.map(describeCapture));
      expect(groups[0].captures.filter(({ name }) => name === "container").length).toBe(1);
      expect(groups[0].captures.filter(({ name }) => name === "name").length).toBeGreaterThan(5);
    });

    it("stops a yielded query when its cancellation signal is aborted", async () => {
      const languageMode = await buildChunkedMode(
        "const alpha = beta;\nconst gamma = delta;",
        "(identifier) @name",
      );
      const controller = new AbortController();
      await languageMode.rootLanguageLayer.ensureQuery("tagsQuery");
      spyOn(languageMode, "_yieldForQueryCaptureScan").and.callFake(() => {
        controller.abort();
        return Promise.resolve();
      });
      const captures = spyOn(
        languageMode.rootLanguageLayer.queries.tagsQuery,
        "captures",
      ).and.callThrough();

      const groups = await languageMode.getQueryCaptureGroups("tagsQuery", {
        signal: controller.signal,
      });

      expect(groups).toEqual([]);
      expect(captures).toHaveBeenCalledTimes(1);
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

      expect(
        groups[0].captures.map((capture) => [
          capture.name,
          capture.node.startIndex,
          capture.node.endIndex,
        ]),
      ).toEqual(expected);
      expect(groups[0].captures.filter(({ name }) => name === "name").length).toBe(1);
    });

    it("abandons captures from a tree edited between batches", async () => {
      const languageMode = await buildChunkedMode(
        "const alpha = beta;\nconst gamma = delta;",
        "(identifier) @name",
      );
      spyOn(languageMode, "_yieldForQueryCaptureScan").and.callFake(() => {
        buffer.insert(buffer.getEndPosition(), " x");
        return Promise.resolve();
      });

      expect(await languageMode.getQueryCaptureGroups("tagsQuery")).toEqual([]);
      await languageMode.atTransactionEnd();
    });

    it("abandons a replaced query before calling its released Wasm handle", async () => {
      const languageMode = await buildChunkedMode(
        "const alpha = beta;\nconst gamma = delta;",
        "(identifier) @name",
      );
      const layer = languageMode.rootLanguageLayer;
      await layer.ensureQuery("tagsQuery");
      const oldQuery = layer.queries.tagsQuery;
      const captures = spyOn(oldQuery, "captures").and.callThrough();
      spyOn(languageMode, "_yieldForQueryCaptureScan").and.callFake(async () => {
        await grammar.setQueryForTest("tagsQuery", "(identifier) @replacement");
        await layer.queryReloadPromise;
      });

      expect(await languageMode.getQueryCaptureGroups("tagsQuery")).toEqual([]);
      expect(captures).toHaveBeenCalledTimes(1);
    });

    it("stops safely when its language mode is destroyed between batches", async () => {
      const languageMode = await buildChunkedMode(
        "const alpha = beta;\nconst gamma = delta;",
        "(identifier) @name",
      );
      spyOn(languageMode, "_yieldForQueryCaptureScan").and.callFake(() => {
        languageMode.destroy();
        return Promise.resolve();
      });

      expect(await languageMode.getQueryCaptureGroups("tagsQuery")).toEqual([]);
    });
  });

  describe("update scheduling", () => {
    it("skips injection work for a grammar with no injection points or layers", async () => {
      jasmine.useRealClock();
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
      spyOn(rootLayer, "_collectInjectionCandidateNodes").and.callThrough();

      buffer.append("\nvalue++;");
      await languageMode.atTransactionEnd();

      expect(rootLayer._collectInjectionCandidateNodes).not.toHaveBeenCalled();
    });

    it("coalesces dirty-tree highlight requests until the transaction settles", async () => {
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
      spyOn(languageMode, "emitRangeUpdate");

      languageMode.scheduleDirtyHighlightUpdate(new Range([1, 0], [3, 0]));
      languageMode.scheduleDirtyHighlightUpdate(new Range([2, 0], [4, 0]));
      expect(languageMode.emitRangeUpdate).not.toHaveBeenCalled();

      settleTransaction();
      await languageMode.dirtyHighlightPromise;

      expect(languageMode.emitRangeUpdate).toHaveBeenCalledOnceWith(new Range([1, 0], [4, 0]));
    });
  });

  describe("highlighting", () => {
    it("honors an explicit highlight query end row of zero", async () => {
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
      spyOn(rootLayer, "buildHighlightIterator").and.callFake(() => {
        const iterator = buildLayerHighlightIterator();
        const seek = iterator.seek.bind(iterator);
        iterator.seek = (start, endRow) => {
          endRows.push(endRow);
          return seek(start, endRow);
        };
        return iterator;
      });

      languageMode.buildHighlightIterator().seek(Point(0, 0), 0);
      expect(endRows).toEqual([0]);
    });

    it("queries a comment-heavy CRLF viewport once", async () => {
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
      spyOn(languageMode, "buildPresentationHighlightIterator").and.callFake(() => {
        const iterator = buildHighlightIterator();
        const seek = iterator.seek.bind(iterator);
        iterator.seek = (start, endRow) => {
          seekCalls.push({ start: Point(start.row, start.column), endRow });
          return seek(start, endRow);
        };
        return iterator;
      });

      expect(editor.displayLayer.getScreenLines(0, 72).length).toBe(72);
      expect(seekCalls).toEqual([{ start: Point(0, 0), endRow: 71 }]);
    });

    it("reuses a scope descriptor at the same point until highlighting changes", async () => {
      grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      buffer.setText("const value = 1;");
      const languageMode = new TreeSitterLanguageMode({
        grammars: lumine.grammars,
        grammar,
        buffer,
      });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      spyOn(languageMode, "buildHighlightIterator").and.callThrough();

      const first = languageMode.scopeDescriptorForPosition([0, 7]);
      const second = languageMode.scopeDescriptorForPosition([0, 7]);
      expect(second).toBe(first);
      expect(languageMode.buildHighlightIterator).toHaveBeenCalledTimes(1);

      buffer.setTextInRange(
        [
          [0, 6],
          [0, 11],
        ],
        "other",
      );
      await languageMode.atTransactionEnd();
      languageMode.scopeDescriptorForPosition([0, 7]);
      expect(languageMode.buildHighlightIterator).toHaveBeenCalledTimes(2);
    });

    it("applies the most specific scope mapping to each node in the syntax tree", async () => {
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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

      expect(
        languageMode.tree.rootNode.descendantForPosition(Point(1, 2), Point(1, 6)).toString(),
      ).toBe("(declaration type: (primitive_type)" + ' declarator: (identifier) (MISSING ";"))');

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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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

    it("rebases invalidateOnChange coverage when one transaction moves and edits a captured node", async () => {
      jasmine.useRealClock();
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
      const updates = spyOn(mode, "emitRangeUpdate").and.callThrough();
      buffer.transact(() => {
        buffer.insert([0, 0], "\n".repeat(80));
        buffer.insert([181, 4], "m");
      });
      await mode.atGrammarSettlement();
      expect(
        updates.calls.allArgs().some(([range]) => range.start.row <= 80 && range.end.row >= 282),
      ).toBe(true);
    });

    it("handles edits after tokens that end between CR and LF characters (regression)", async () => {
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
      jasmine.useRealClock();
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
        jasmine.useRealClock();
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
        jasmine.useRealClock();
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

      it("passes an immutable piece snapshot and retains text for large nodes", async () => {
        const contents = "x".repeat(20000);
        const source = "const value = \u0060" + contents + "\u0060;";
        const mode = await buildMode(source);
        const parser = mode.getRootParser();
        spyOn(parser, "parseSync").and.callThrough();
        const tree = mode.parse(mode.rootLanguage, null, null);
        expect(parser.parseSync.calls.mostRecent().args[0]).toBe(buffer.getTextSnapshot());
        const template = tree.rootNode.descendantsOfType("template_string")[0];
        spyOn(buffer, "getText").and.callThrough();
        expect(template.text).toBe("\u0060" + contents + "\u0060");
        expect(buffer.getText).not.toHaveBeenCalled();
      });

      it("keeps the preceding tree, nodes and cursors valid after incremental parsing", async () => {
        const mode = await buildMode("const value = 1;");
        const before = mode.tree;
        const root = before.rootNode;
        const cursor = root.walk();
        buffer.append("\nvalue++;");
        expect(mode.tree).not.toBe(before);
        expect(root.text).toBe("const value = 1;");
        expect(cursor.nodeText).toBe(root.text);
        expect(before.rootNode.hasChanges).toBe(false);
        expect(mode.tree.rootNode.text).toBe("const value = 1;\nvalue++;");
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
          expect(mode.tree.revision).toBe(buffer.getTextRevision());
          expect(mode.tree.rootNode.hasError).toBe(false);
          expect(
            mode.tree.rootNode.descendantsOfType("identifier").map((node) => node.text),
          ).toEqual(["payload", "beta", "gamma"]);
          expect(before.rootNode.text).toBe(source);
        } finally {
          subscription.dispose();
        }
      });

      it("uses asynchronous slices for initial loading but synchronous edits with a zero load budget", async () => {
        jasmine.useRealClock();
        grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
        buffer.setText("function f(a, b) { return a + b; }\n".repeat(100));
        const mode = new TreeSitterLanguageMode({
          grammars: lumine.grammars,
          grammar,
          buffer,
          syncTimeoutMicros: 0,
        });
        spyOn(mode, "parseAsync").and.callThrough();
        buffer.setLanguageMode(mode);
        await mode.ready;
        expect(mode.parseAsync).toHaveBeenCalled();
        expect(typeof mode.parseAsync.calls.mostRecent().returnValue.then).toBe("function");
        mode.parseAsync.calls.reset();
        spyOn(mode, "parse").and.callThrough();
        buffer.insert([0, 0], ";");
        expect(mode.parseAsync).not.toHaveBeenCalled();
        expect(mode.parse).toHaveBeenCalled();
        expect(mode.publicationPending).toBe(false);
        expect(mode.tree.revision).toBe(buffer.getTextRevision());
        expect(mode.tree.rootNode.hasError).toBe(false);
      });
    });

    describe("predicate robustness", () => {
      let languageMode;

      beforeEach(() => {
        jasmine.useRealClock();
        ScopeResolver._clearPredicateWarnings();
        spyOn(lumine.window, "isDevMode").and.returnValue(true);
        spyOn(console, "warn");
        grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
      });

      async function useHighlightsQuery(query) {
        await grammar.setQueryForTest("highlightsQuery", query);
        languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;
      }

      function resolverWarnings() {
        return console.warn.calls
          .allArgs()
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
        expect(resolverWarnings().length).toBe(1);
        expect(resolverWarnings()[0][0]).toContain('unknown scope test "test.bogusThing"');

        // A re-highlight does not warn again.
        buffer.append(" def;");
        await languageMode.atTransactionEnd();
        expect(resolverWarnings().length).toBe(1);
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
        expect(resolverWarnings().length).toBe(1);
        expect(resolverWarnings()[0][0]).toContain("#is? predicate");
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
        expect(resolverWarnings().length).toBe(1);
        expect(resolverWarnings()[0][0]).toContain("invalid regular expression");
      });

      it("treats a valueless test predicate as a failed test instead of crashing", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#is? test.type))
        `);

        expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
        expect(resolverWarnings().length).toBe(1);
        expect(resolverWarnings()[0][0]).toContain('scope test "test.type" threw');
      });

      it("drops the capture of a valueless adjustment instead of crashing", async () => {
        buffer.setText("abc;");
        await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.startAt))
        `);

        expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
        expect(resolverWarnings().length).toBe(1);
        expect(resolverWarnings()[0][0]).toContain('adjustment "adjust.startAt" threw');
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
        let exceededWarnings = console.warn.calls
          .allArgs()
          .filter((args) => String(args[0]).includes("Cannot extend past original range"));
        expect(exceededWarnings.length).toBeGreaterThan(0);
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
        jasmine.useRealClock();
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

        expect(buffer.getText()).toBe("new abc();");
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
        jasmine.useRealClock();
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
          jasmine.useRealClock();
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

        it("commits every layer before yielding and budgets their first updates together", async () => {
          const yieldResolvers = [];
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
          expect(layers.length).toBe(3);
          expect(layers.every((layer) => layer.tree === null)).toBe(true);
          expect(readySettled).toBe(false);

          const updateStarts = [];
          for (const layer of layers) {
            const performUpdate = layer._performUpdate.bind(layer);
            spyOn(layer, "_performUpdate").and.callFake((...args) => {
              updateStarts.push(layer);
              return performUpdate(...args);
            });
          }
          const initialDepths = [];
          const parseAsync = languageMode.parseAsync.bind(languageMode);
          spyOn(languageMode, "parseAsync").and.callFake((...args) => {
            initialDepths.push(args[3]?.depth);
            return parseAsync(...args);
          });

          yieldResolvers.shift()();
          await waitForCondition(() => updateStarts.length === 1 && yieldResolvers.length === 1);
          expect(readySettled).toBe(false);

          yieldResolvers.shift()();
          await waitForCondition(() => updateStarts.length === 2 && yieldResolvers.length === 1);
          expect(readySettled).toBe(false);

          yieldResolvers.shift()();
          await languageMode.ready;

          expect(updateStarts.length).toBe(3);
          expect(initialDepths).toEqual([1, 1, 1]);
          expect(layers.every((layer) => layer.tree !== null)).toBe(true);
          expect(languageMode.pendingInitialInjectionUpdates.length).toBe(0);
          expect(languageMode.initialInjectionUpdateDrainPromise).toBeNull();
        });

        it("cancels first updates that are still queued when destroyed", async () => {
          const yieldResolvers = [];
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
            spyOn(layer, "_performUpdate").and.callFake(() => {
              updateStarts.push(layer);
            });
          }
          const drainPromise = languageMode.initialInjectionUpdateDrainPromise;

          languageMode.destroy();
          yieldResolvers.shift()();
          await Promise.all([languageMode.ready, drainPromise]);

          expect(updateStarts.length).toBe(0);
          expect(languageMode.pendingInitialInjectionUpdates.length).toBe(0);
          expect(languageMode.initialInjectionUpdateDrainPromise).toBeNull();
          expect(languageMode.parsersByLanguage.size).toBe(0);
        });

        it("settles an edited transaction when destroyed with first updates queued", async () => {
          let resumeFirstYield;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
          expect(languageMode.resolveNextTransaction).not.toBeNull();

          languageMode.destroy();
          resumeFirstYield();
          await Promise.all([languageMode.ready, transactionPromise]);
          await languageMode.atTransactionEnd();

          expect(languageMode.pendingTransactionRanges.ranges.length).toBe(0);
          expect(languageMode.resolveNextTransaction).toBeNull();
          expect(languageMode.transactionChangeCount).toBe(0);
          expect(languageMode.autoIndentRequests).toBe(0);
        });

        it("adopts edits made while first injection updates are queued", async () => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
          expect(languageMode.getAllInjectionLayers().length).toBe(3);

          buffer.setText("final;");
          resumeFirstYield();
          await languageMode.ready;
          const transaction = await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          expect(transaction.parseError).toBeNull();
          expect(finalLayers.length).toBe(1);
          expect(buffer.getTextInRange(finalLayers[0].getExtent())).toBe("final");
          expect(finalLayers[0].tree).not.toBeNull();
        });

        it("keeps a completed child dirty until the owning update finishes an adopted edit", async () => {
          let yieldCount = 0;
          let resumeAfterFirstUpdate;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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

          expect(completedLayer.treeIsDirty).toBe(true);
          expect(completedLayer.editedRange).not.toBeNull();

          resumeAfterFirstUpdate();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          expect(languageMode.getAllInjectionLayers()).toContain(completedLayer);
          expect(completedLayer.treeIsDirty).toBe(false);
          expect(completedLayer.editedRange).toBeNull();
        });

        it("reconciles the replacement parent tree after queued children abort", async () => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
          expect(rootLayer.tree).not.toBe(replacementTree);
          expect(replacementTree.revision).toBe(buffer.getTextRevision());
          expect(replacementTree.rootNode.hasChanges).toBe(false);

          resumeFirstYield();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          expect(finalLayers.length).toBe(1);
          expect(buffer.getTextInRange(finalLayers[0].getExtent())).toBe("final");
          expect(finalLayers[0].tree).not.toBeNull();
        });

        it("reconciles a replacement parent tree after a child update has started", async () => {
          const yieldResolvers = [];
          let useRealYields = false;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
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
          spyOn(languageMode, "parseAsync").and.callFake((...args) => {
            const result = parseAsync(...args);
            if (!holdFirstChildParse) return result;
            holdFirstChildParse = false;
            return Promise.resolve(result).then(
              (tree) =>
                new Promise((resolve) => {
                  staleChildTree = tree;
                  expect(staleChildTree.rootNode.text).toBe("first");
                  finishParsedChild = () => resolve(tree);
                }),
            );
          });
          spyOn(firstLayer, "setCurrentRanges").and.callThrough();
          spyOn(languageMode, "emitRangeUpdate").and.callThrough();
          spyOn(languageMode, "emitFoldUpdate").and.callThrough();

          let resumeParentRetry;
          const performRootUpdate = rootLayer._performUpdate.bind(rootLayer);
          spyOn(rootLayer, "_performUpdate").and.callFake(
            (...args) =>
              new Promise((resolve, reject) => {
                resumeParentRetry = () => {
                  Promise.resolve(performRootUpdate(...args)).then(resolve, reject);
                };
              }),
          );

          yieldResolvers.shift()();
          await waitForCondition(() => Boolean(finishParsedChild) && yieldResolvers.length === 1);
          expect(firstLayer.tree).toBeNull();

          buffer.setText("final;");
          const replacementTree = rootLayer.getOrParseTree();
          expect(rootLayer.tree).not.toBe(replacementTree);
          expect(replacementTree.revision).toBe(buffer.getTextRevision());
          expect(replacementTree.rootNode.hasChanges).toBe(false);

          finishParsedChild();
          yieldResolvers.shift()();
          await waitForCondition(() => yieldResolvers.length === 1);
          yieldResolvers.shift()();
          await waitForCondition(() => Boolean(resumeParentRetry));

          expect(staleChildTree.rootNode.text).toBe("first");
          expect(staleChildTree.rootNode.hasChanges).toBe(false);
          expect(firstLayer.tree).toBeNull();
          expect(firstLayer.currentRangesLayer.getMarkerCount()).toBe(0);
          expect(firstLayer.setCurrentRanges).not.toHaveBeenCalled();
          expect(languageMode.emitRangeUpdate).not.toHaveBeenCalled();
          expect(languageMode.emitFoldUpdate).not.toHaveBeenCalled();

          useRealYields = true;
          resumeParentRetry();
          await languageMode.ready;
          await languageMode.atTransactionEnd();

          const finalLayers = languageMode.getAllInjectionLayers();
          expect(finalLayers.length).toBe(1);
          expect(buffer.getTextInRange(finalLayers[0].getExtent())).toBe("final");
          expect(finalLayers[0].tree).not.toBeNull();
        });

        it("settles an adopted transaction when a queued update ultimately fails", async () => {
          let resumeFirstYield;
          const realYield = TreeSitterLanguageMode.prototype._yieldForInitialInjectionUpdates;
          spyOn(TreeSitterLanguageMode.prototype, "_yieldForInitialInjectionUpdates").and.callFake(
            function () {
              if (!resumeFirstYield) {
                return new Promise((resolve) => {
                  resumeFirstYield = resolve;
                });
              }
              return realYield.call(this);
            },
          );
          spyOn(console, "error");
          const languageMode = startLanguageMode("first; second;", {
            initialInjectionUpdateBudgetMs: 0,
          });
          await waitForCondition(() => Boolean(resumeFirstYield));

          failingIdentifierText = "broken";
          buffer.setText("broken;");
          const transactionPromise = languageMode.nextTransaction;
          resumeFirstYield();

          await expectAsync(languageMode.ready).toBeRejectedWithError(
            /broken adopted injection update/,
          );
          await expectAsync(transactionPromise).toBeResolved();

          expect(languageMode.lastTransactionParseError).toEqual(
            jasmine.objectContaining({ message: "broken adopted injection update" }),
          );
          expect(languageMode.lastTransactionChangeCount).toBe(1);
          expect(languageMode.resolveNextTransaction).toBeNull();
          expect(languageMode.transactionChangeCount).toBe(0);
          expect(languageMode.autoIndentRequests).toBe(0);
          expect(languageMode.pendingTransactionRanges.ranges.length).toBe(0);
          expect(console.error).toHaveBeenCalledWith(
            "Tree-sitter update failed",
            languageMode.lastTransactionParseError,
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

          await expectAsync(firstPromise).toBeRejectedWithError(/broken scheduled update/);
          await expectAsync(secondPromise).toBeResolvedTo("complete");

          expect(calls).toEqual(["first", "second"]);
          expect(languageMode.pendingInitialInjectionUpdates.length).toBe(0);
          expect(languageMode.initialInjectionUpdateDrainPromise).toBeNull();
        });

        it("bypasses the initial-injection scheduler for the root and reused layers", async () => {
          const scheduleUpdate = spyOn(
            TreeSitterLanguageMode.prototype,
            "scheduleInitialInjectionUpdate",
          ).and.callThrough();
          const languageMode = startLanguageMode("first;");
          await languageMode.ready;

          expect(scheduleUpdate).toHaveBeenCalledTimes(1);
          const originalLayer = languageMode.getAllInjectionLayers()[0];
          scheduleUpdate.calls.reset();

          buffer.setTextInRange(
            [
              [0, 1],
              [0, 2],
            ],
            "x",
          );
          await languageMode.atTransactionEnd();

          expect(scheduleUpdate).not.toHaveBeenCalled();
          expect(languageMode.getAllInjectionLayers()).toEqual([originalLayer]);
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
            expect([
              node.text,
              node.startIndex,
              node.endIndex,
              node.startPosition,
              node.endPosition,
            ]).toEqual(expected);
            expect(node.hasChanges).toBe(false);
          };
        }
        async function startTemplateLanguageMode(text) {
          jasmine.useRealClock();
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

        it("skips syntax updates but invalidates folds when a suffix edit starts after its outer marker", async () => {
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

          spyOn(htmlLayer, "handleTextChange").and.callThrough();
          const originalTreeRetained = retainTree(originalTree);
          spyOn(htmlLayer.foldResolver, "reset").and.callThrough();

          buffer.setTextInRange(buffer.findSync("tailValue"), "tailValues");
          await languageMode.atTransactionEnd();

          expect(htmlLayer.handleTextChange).not.toHaveBeenCalled();
          originalTreeRetained();
          expect(htmlLayer.foldResolver.reset).toHaveBeenCalledTimes(1);
          expect(htmlLayer.tree).not.toBe(originalTree);
          expect(htmlLayer.getCurrentRanges()).toBe(originalRanges);
          expect(htmlLayer.foldResolver.boundaries).toBeNull();
          expect(htmlLayer.foldResolver.boundariesRange).toBeNull();
          expect(htmlLayer.foldResolver.dividedFoldEndsByStartNodeId.size).toBe(0);
        });

        it("skips an earlier sibling but translates a later sibling", async () => {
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

          spyOn(firstLayer, "handleTextChange").and.callThrough();
          spyOn(secondLayer, "handleTextChange").and.callThrough();
          const firstTreeRetained = retainTree(firstTree);
          const secondTreeRetained = retainTree(secondTree);

          buffer.setTextInRange(buffer.findSync("between"), replacement);
          await languageMode.atTransactionEnd();

          expect(firstLayer.handleTextChange).not.toHaveBeenCalled();
          firstTreeRetained();
          expect(firstLayer.tree).not.toBe(firstTree);
          expect(firstTree.rootNode.startIndex).toBe(firstRootStartIndex);
          expect(firstLayer.getCurrentRanges()).toBe(firstRanges);

          expect(secondLayer.handleTextChange).toHaveBeenCalledTimes(1);
          secondTreeRetained();
          expect(secondLayer.tree).not.toBe(secondTree);
          expect(secondLayer.tree.rootNode.startIndex).toBe(secondRootStartIndex + delta);
          expect(rangeSnapshot(secondLayer)).toEqual(
            secondRangesBefore.map((range) => ({
              start: [range.start[0], range.start[1] + delta],
              end: [range.end[0], range.end[1] + delta],
            })),
          );
        });

        it("translates an injection when text is inserted before it", async () => {
          const languageMode = await startTemplateLanguageMode("const value = html `<a></a>`;");
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;
          const rootStartIndex = originalTree.rootNode.startIndex;
          const rootStartPosition = originalTree.rootNode.startPosition;
          const rangesBefore = rangeSnapshot(htmlLayer);

          spyOn(htmlLayer, "handleTextChange").and.callThrough();
          const originalTreeRetained = retainTree(originalTree);

          buffer.insert([0, 0], "\n");
          await languageMode.atTransactionEnd();

          expect(htmlLayer.handleTextChange).toHaveBeenCalledTimes(1);
          originalTreeRetained();
          expect(htmlLayer.tree).not.toBe(originalTree);
          expect(htmlLayer.tree.rootNode.startIndex).toBe(rootStartIndex + 1);
          expect(htmlLayer.tree.rootNode.startPosition).toEqual({
            row: rootStartPosition.row + 1,
            column: rootStartPosition.column,
          });
          expect(rangeSnapshot(htmlLayer)).toEqual(
            rangesBefore.map((range) => ({
              start: [range.start[0] + 1, range.start[1]],
              end: [range.end[0] + 1, range.end[1]],
            })),
          );
        });

        it("keeps the full update path for an edit inside an injection", async () => {
          const languageMode = await startTemplateLanguageMode("const value = html `<a>text</a>`;");
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;

          spyOn(htmlLayer, "handleTextChange").and.callThrough();
          const originalTreeRetained = retainTree(originalTree);
          spyOn(htmlLayer.foldResolver, "reset").and.callThrough();
          spyOn(htmlLayer, "update").and.callThrough();

          buffer.setTextInRange(buffer.findSync("<a>"), "<i>");
          await languageMode.atTransactionEnd();

          expect(htmlLayer.handleTextChange).toHaveBeenCalledTimes(1);
          originalTreeRetained();
          expect(htmlLayer.foldResolver.reset).toHaveBeenCalled();
          expect(htmlLayer.update).toHaveBeenCalledTimes(1);
          expect(htmlLayers(languageMode)).toContain(htmlLayer);
          expect(
            htmlLayer
              .getCurrentRanges()
              .map((range) => buffer.getTextInRange(range))
              .join(""),
          ).toContain("<i>");
        });

        it("updates disjoint included ranges when an edit lands in their gap", async () => {
          const languageMode = await startTemplateLanguageMode(
            "const value = html `<b>${name}</b>`;",
          );
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;
          const originalMarkers = sortedRangeMarkers(htmlLayer);
          const rangesBefore = rangeSnapshot(htmlLayer);
          const replacement = "longName";
          const delta = replacement.length - "name".length;
          expect(originalMarkers.length).toBe(2);

          spyOn(htmlLayer, "handleTextChange").and.callThrough();
          const originalTreeRetained = retainTree(originalTree);
          spyOn(htmlLayer, "update").and.callThrough();

          buffer.setTextInRange(buffer.findSync("name"), replacement);
          await languageMode.atTransactionEnd();

          expect(htmlLayer.handleTextChange).toHaveBeenCalledTimes(1);
          originalTreeRetained();
          expect(htmlLayer.update).toHaveBeenCalledTimes(1);
          expect(sortedRangeMarkers(htmlLayer)).toEqual(originalMarkers);
          expect(rangeSnapshot(htmlLayer)).toEqual([
            rangesBefore[0],
            {
              start: [rangesBefore[1].start[0], rangesBefore[1].start[1] + delta],
              end: [rangesBefore[1].end[0], rangesBefore[1].end[1] + delta],
            },
          ]);
        });

        it("does not skip insertions that touch injection boundaries", async () => {
          const languageMode = await startTemplateLanguageMode(
            "const first = html `<a></a>`; const second = html `<b></b>`;",
          );
          const [firstLayer, secondLayer] = htmlLayers(languageMode);
          const firstTree = firstLayer.tree;
          const secondTree = secondLayer.tree;

          spyOn(firstLayer, "handleTextChange").and.callThrough();
          spyOn(secondLayer, "handleTextChange").and.callThrough();
          const firstTreeRetained = retainTree(firstTree);
          const secondTreeRetained = retainTree(secondTree);

          buffer.transact(() => {
            buffer.insert(firstLayer.getExtent().start, " ");
            buffer.insert(secondLayer.getExtent().end, " ");
          });

          expect(firstLayer.handleTextChange).toHaveBeenCalledTimes(1);
          firstTreeRetained();
          expect(secondLayer.handleTextChange).toHaveBeenCalledTimes(2);
          secondTreeRetained();
          await languageMode.atTransactionEnd();
        });

        it("keeps an earlier dirty edit when a later suffix edit is skipped", async () => {
          const languageMode = await startTemplateLanguageMode(
            "const value = html `<a>text</a>`; const suffix = tailValue;",
          );
          const [htmlLayer] = htmlLayers(languageMode);
          const originalTree = htmlLayer.tree;

          spyOn(htmlLayer, "handleTextChange").and.callThrough();
          const originalTreeRetained = retainTree(originalTree);
          spyOn(htmlLayer.foldResolver, "reset").and.callThrough();
          spyOn(htmlLayer, "update").and.callThrough();

          buffer.transact(() => {
            buffer.setTextInRange(buffer.findSync("<a>"), "<b>");
            buffer.setTextInRange(buffer.findSync("tailValue"), "tailValues");
          });

          expect(htmlLayer.handleTextChange).toHaveBeenCalledTimes(1);
          originalTreeRetained();
          expect(htmlLayer.foldResolver.reset).toHaveBeenCalled();
          await languageMode.atTransactionEnd();

          expect(htmlLayer.update).toHaveBeenCalledTimes(1);
          expect(htmlLayers(languageMode)).toContain(htmlLayer);
          expect(htmlLayer.treeIsDirty).toBe(false);
          expect(htmlLayer.editedRange).toBeNull();
          expect(
            htmlLayer
              .getCurrentRanges()
              .map((range) => buffer.getTextInRange(range))
              .join(""),
          ).toContain("<b>");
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

        expect(languageMode.injectionLayersAtPoint([0, 1])).toEqual([deepLayer, shallowLayer]);
      });

      it("yields while collecting injection candidates without losing or duplicating nodes", async () => {
        jasmine.useRealClock();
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
        spyOn(
          TreeSitterLanguageMode.prototype,
          "_yieldForInjectionCandidateScan",
        ).and.callThrough();
        const languageMode = new TreeSitterLanguageMode({
          grammar: jsGrammar,
          buffer,
          config: lumine.config,
          grammars: lumine.grammars,
          injectionCandidateChunkRows: 1,
        });
        buffer.setLanguageMode(languageMode);
        await languageMode.ready;

        expect(languageMode._yieldForInjectionCandidateScan).toHaveBeenCalled();
        expect(seen).toEqual(["identifier:0", "identifier:1", "template_string:1", "identifier:5"]);
      });

      it("yields while collecting candidates from one very long row", async () => {
        jasmine.useRealClock();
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
        spyOn(
          TreeSitterLanguageMode.prototype,
          "_yieldForInjectionCandidateScan",
        ).and.callThrough();
        spyOn(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile").and.callThrough();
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

        expect(languageMode._yieldForInjectionCandidateScan).toHaveBeenCalled();
        expect(languageMode._yieldForInjectionReconcile).toHaveBeenCalled();
        expect(seen).toEqual(identifiers);
      });

      it("deduplicates a Unicode node spanning several column chunks", async () => {
        jasmine.useRealClock();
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

        expect(seen).toEqual([
          "identifier:first",
          `string:"${stringContents}"`,
          "identifier:after",
          "identifier:value",
        ]);
      });

      it("uses a candidate query for anonymous node types on long rows", async () => {
        jasmine.useRealClock();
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
        spyOn(jsGrammar, "_getOrCreateInternalQuerySync").and.callThrough();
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

        expect(seen).toEqual(Array.from({ length: 59 }, () => "+"));
        expect(
          jsGrammar._getOrCreateInternalQuerySync.calls
            .allArgs()
            .some(([source]) => source.includes('"+"')),
        ).toBe(true);
      });

      it("abandons a stale reconcile plan before mutating injection layers", async () => {
        jasmine.useRealClock();
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language() {},
          content(node) {
            return node;
          },
        });

        let resumePlan;
        const realYield = TreeSitterLanguageMode.prototype._yieldForInjectionReconcile;
        spyOn(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile").and.callFake(
          function () {
            if (!resumePlan) {
              return new Promise((resolve) => {
                resumePlan = resolve;
              });
            }
            return realYield.call(this);
          },
        );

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
        spyOn(rootLayer, "_commitInjectionPlan").and.callThrough();

        buffer.setText("w;x;y;z;");
        resumePlan();
        await languageMode.ready;

        expect(rootLayer._commitInjectionPlan).toHaveBeenCalledTimes(1);
        expect(rootLayer.childLayerMarkers.size).toBe(0);
      });

      it("does not partially commit a reconcile plan when a callback throws", async () => {
        jasmine.useRealClock();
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

        await expectAsync(languageMode.ready).toBeRejectedWithError(/broken injection content/);
        expect(languageMode.rootLanguageLayer.childLayerMarkers.size).toBe(0);
        expect(languageMode.injectionsMarkerLayer.getMarkerCount()).toBe(0);
        expect(languageMode.rootLanguageLayer.unrecognizedLanguageStrings.size).toBe(0);
      });

      it("compiles a large-file injection candidate query only once per grammar", async () => {
        jasmine.useRealClock();
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language() {},
          content(node) {
            return node;
          },
        });
        spyOn(jsGrammar, "createQuerySync").and.callThrough();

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

        expect(jsGrammar.createQuerySync).toHaveBeenCalledTimes(1);
      });

      it("coalesces injection requests that arrive while the drain is busy", async () => {
        jasmine.useRealClock();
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
        spyOn(rootLayer, "_performPopulateInjections").and.callFake((range) => {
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
        expect(secondPromise).toBe(firstPromise);
        expect(thirdPromise).toBe(firstPromise);

        releaseFirstRequest();
        await firstPromise;

        expect(seenRanges).toEqual([new Range([0, 0], [0, 1]), new Range([0, 2], [0, 5])]);
        expect(rootLayer.injectionPopulationDrainPromise).toBeNull();
      });

      it("abandons a stale candidate scan and retries against the final tree", async () => {
        jasmine.useRealClock();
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
        spyOn(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan").and.callFake(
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

        expect(seen).toEqual(["w", "x", "y", "z"]);
      });

      it("stops a yielded candidate scan safely when destroyed", async () => {
        jasmine.useRealClock();
        const language = jasmine.createSpy("injection language");
        jsGrammar.addInjectionPoint({
          type: "identifier",
          language,
          content(node) {
            return node;
          },
        });

        let resumeScan;
        spyOn(TreeSitterLanguageMode.prototype, "_yieldForInjectionCandidateScan").and.callFake(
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

        expect(language).not.toHaveBeenCalled();
        expect(rootLanguageLayer.destroyed).toBe(true);
        expect(rootLanguageLayer.childLayerMarkers.size).toBe(0);
      });

      it("keeps coterminous injection points distinct while reusing their layers", async () => {
        jasmine.useRealClock();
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
        expect(originalLayers.length).toBe(2);
        const firstLayer = originalLayers.find(
          (layer) => layer.injectionPoint === firstInjectionPoint,
        );
        const secondLayer = originalLayers.find(
          (layer) => layer.injectionPoint === secondInjectionPoint,
        );
        expect(firstLayer.grammar).toBe(htmlGrammar);
        expect(secondLayer.grammar).toBe(htmlGrammar);
        expect(firstLayer.getExtent()).toEqual(secondLayer.getExtent());
        expect(firstLayer.languageScope).toBeNull();
        expect(secondLayer.languageScope).toBe("source.html.secondary");

        buffer.setTextInRange(buffer.findSync("x"), "xy");
        await languageMode.atTransactionEnd();

        const updatedLayers = layersForInjectionPoints();
        expect(updatedLayers.length).toBe(2);
        expect(updatedLayers).toContain(firstLayer);
        expect(updatedLayers).toContain(secondLayer);
      });

      it("reuses included-range markers when their adapted ranges still match", async () => {
        jasmine.useRealClock();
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
        expect(originalMarkers.length).toBe(2);

        buffer.setTextInRange(buffer.findSync("<b>"), "<i>");
        await languageMode.atTransactionEnd();

        const updatedMarkers = htmlLayer.currentRangesLayer.getMarkers();
        expect(updatedMarkers.length).toBe(2);
        expect(updatedMarkers).toContain(originalMarkers[0]);
        expect(updatedMarkers).toContain(originalMarkers[1]);
      });

      it("highlights code inside of injection points", async () => {
        jasmine.useRealClock();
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

      it("preserves injection scopes when rebuilding one uncached row", async () => {
        jasmine.useRealClock();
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
        spyOn(languageMode, "buildPresentationHighlightIterator").and.callFake(() => {
          const iterator = buildHighlightIterator();
          const seek = iterator.seek.bind(iterator);
          iterator.seek = (start, endRow) => {
            seekCalls.push({ start: Point(start.row, start.column), endRow });
            return seek(start, endRow);
          };
          return iterator;
        });

        const rebuiltScreenLines = editor.displayLayer.getScreenLines(0, 3);
        expect(rebuiltScreenLines[1].lineText).toBe('a ${b}<img src="d">');
        expect(rebuiltScreenLines[1].tags).toEqual(expectedTags);
        expect(seekCalls).toEqual([{ start: Point(1, 0), endRow: 1 }]);
      });

      it("highlights the content after injections", async () => {
        jasmine.useRealClock();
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
        jasmine.useRealClock();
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

      it("retries when an injection grammar is added during a yielded reconciliation", async () => {
        jasmine.useRealClock();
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
        spyOn(TreeSitterLanguageMode.prototype, "_yieldForInjectionReconcile").and.callFake(
          function () {
            if (!resumePlan) {
              return new Promise((resolve) => {
                resumePlan = resolve;
              });
            }
            return realYield.call(this);
          },
        );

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

        expect(languageMode.rootLanguageLayer.unrecognizedLanguageStrings).not.toContain(
          injectionName,
        );
        expect(languageMode.getAllInjectionLayers().map((layer) => layer.grammar)).toContain(
          htmlGrammar,
        );
      });

      it("removes active injection layers when their target grammar is removed", async () => {
        jasmine.useRealClock();
        lumine.grammars.addGrammar(jsGrammar);
        const htmlRegistration = lumine.grammars.addGrammar(htmlGrammar);
        buffer.setText('node.innerHTML = `<img src="d">`;');
        expect(lumine.grammars.assignLanguageMode(buffer, "source.js")).toBe(true);

        const languageMode = buffer.getLanguageMode();
        await languageMode.ready;
        await wait(0);
        expect(languageMode.getAllInjectionLayers().map((layer) => layer.grammar)).toContain(
          htmlGrammar,
        );

        htmlRegistration.dispose();
        await languageMode.nextTransaction;
        await wait(0);
        expect(languageMode.getAllInjectionLayers().map((layer) => layer.grammar)).not.toContain(
          htmlGrammar,
        );
      });

      it("updates a buffer’s highlighting when a new injection point is added to its grammar", async () => {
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

        spyOn(languageMode.rootLanguageLayer, "_populateInjections").and.callThrough();

        ejsGrammar.addInjectionPoint({
          type: "template",
          language: () => "javascript",
          content: (node) => node.descendantsOfType("code"),
        });

        expect(languageMode.rootLanguageLayer._populateInjections).toHaveBeenCalled();
      });

      it("does not update a specific layer’s injections if a newly added grammar is irrelevant to them", async () => {
        jasmine.useRealClock();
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

        spyOn(languageMode.rootLanguageLayer, "_populateInjections").and.callThrough();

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

        expect(languageMode.rootLanguageLayer._populateInjections).not.toHaveBeenCalled();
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
        jasmine.useRealClock();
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
        expect(buffer.getText()).toEqual(`text = html \`<div>\`;`);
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

      it("handles injections with no highlights query", async () => {
        jasmine.useRealClock();
        lumine.grammars.addGrammar(jsGrammar);
        lumine.grammars.addGrammar(htmlGrammar);
        htmlGrammar.highlightsQuery = false;
        // Pretend this grammar doesn't have a highlights query.
        spyOn(htmlGrammar, "getQuery").and.returnValue(Promise.resolve(null));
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

        expect(descriptor.getScopesArray()).toContain("text.html.basic");
      });

      it("terminates comment token at the end of an injection, so that the next injection is NOT a continuation of the comment", async () => {
        jasmine.useRealClock();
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
        jasmine.useRealClock();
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

        jasmine.useRealClock();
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
        expect(descriptor.getScopesArray().includes("source.js")).toBe(false);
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

        jasmine.useRealClock();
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
        expect(descriptor.getScopesArray().includes("source.js")).toBe(false);
        expect(descriptor.getScopesArray().includes("source.js.embedded")).toBe(true);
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

        jasmine.useRealClock();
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
        expect(descriptor.getScopesArray().includes("source.js")).toBe(false);
        expect(descriptor.getScopesArray().includes(`source.js.custom-${timestamp}`)).toBe(true);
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

        jasmine.useRealClock();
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
        expect(descriptor.getScopesArray().includes("source.js")).toBe(true);
        expect(descriptor.getScopesArray().includes(`meta.line0`)).toBe(true);
        expect(descriptor.getScopesArray().includes(`meta.line5`)).toBe(false);

        descriptor = languageMode.scopeDescriptorForPosition([6, 1]);
        expect(descriptor.getScopesArray().includes("source.js")).toBe(true);
        expect(descriptor.getScopesArray().includes(`meta.line5`)).toBe(true);
        expect(descriptor.getScopesArray().includes(`meta.line0`)).toBe(false);
      });

      it("notifies onDidTokenize listeners the first time all syntax highlighting is done", async () => {
        const promise = new Promise((resolve) => {
          editor.onDidTokenize((_event) => {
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
          });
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
    let originalTimeout;

    beforeEach(() => {
      originalTimeout = jasmine.DEFAULT_TIMEOUT_INTERVAL;
      jasmine.DEFAULT_TIMEOUT_INTERVAL = 60 * 1000;
    });

    afterEach(() => {
      jasmine.DEFAULT_TIMEOUT_INTERVAL = originalTimeout;
    });

    it("matches the highlighting of a freshly-opened editor", async () => {
      jasmine.useRealClock();

      const text = fs.readFileSync(path.join(__dirname, "fixtures", "sample.js"), "utf8");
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
        expect(languageModeA instanceof TreeSitterLanguageMode).toBe(true);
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
        expect(languageModeB instanceof TreeSitterLanguageMode).toBe(true);
        await languageModeB.ready;
        await languageModeB.atTransactionEnd();
        expect(languageModeA.tree.rootNode.toString())
          .withContext(`Seed: ${seed}`)
          .toEqual(languageModeB.tree.rootNode.toString());

        await Promise.all([
          languageModeA.atGrammarSettlement(),
          languageModeB.atGrammarSettlement(),
        ]);

        for (let j = 0, n = editor.getScreenLineCount(); j < n; j++) {
          const tokens1 = editor.tokensForScreenRow(j);
          const tokens2 = editor2.tokensForScreenRow(j);
          expect(tokens1).withContext(`Seed: ${seed}, screen line: ${j}`).toEqual(tokens2);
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
        expect(editor.suggestedIndentForBufferRow(0)).toBe(0);
        expect(editor.suggestedIndentForBufferRow(1)).toBe(1);
        expect(editor.suggestedIndentForBufferRow(2)).toBe(2);
        expect(editor.suggestedIndentForBufferRow(5)).toBe(3);
        expect(editor.suggestedIndentForBufferRow(7)).toBe(2);
        expect(editor.suggestedIndentForBufferRow(9)).toBe(1);
        expect(editor.suggestedIndentForBufferRow(11)).toBe(1);
      });

      it("does not take invisibles into account", () => {
        editor.update({ showInvisibles: true });
        expect(editor.suggestedIndentForBufferRow(0)).toBe(0);
        expect(editor.suggestedIndentForBufferRow(1)).toBe(1);
        expect(editor.suggestedIndentForBufferRow(2)).toBe(2);
        expect(editor.suggestedIndentForBufferRow(5)).toBe(3);
        expect(editor.suggestedIndentForBufferRow(7)).toBe(2);
        expect(editor.suggestedIndentForBufferRow(9)).toBe(1);
        expect(editor.suggestedIndentForBufferRow(11)).toBe(1);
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
        jasmine.useRealClock();
        editor.setText(".test {\npadding: 0;\n}");
        await wait(0);
        expect(editor.suggestedIndentForBufferRow(2)).toBe(0);

        editor.setText("@media screen {\n  .test {\n    padding: 0;\n  }\n}");
        await wait(0);
        expect(editor.suggestedIndentForBufferRow(3)).toBe(1);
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

      expect(Array.from(map.values())).toEqual([0, 1, 1, 2, 1, 0]);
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

      expect(Array.from(map.values())).toEqual([0, 1, 2, 3, 3, 4, 3, 2, 1, 0]);
    });
  });

  describe("folding", () => {
    it("bounds eager fold queries after a whole replacement and refreshes distant folds on demand", async () => {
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
      expect(languageMode.getFoldRangeForRow(1200)).not.toBeNull();
      expect(languageMode.isFoldableAtRow(1200)).toBe(true);

      const captures = spyOn(
        languageMode.rootLanguageLayer.queries.foldsQuery,
        "captures",
      ).and.callThrough();
      buffer.setText(`${prefix}\nconst ready = false;\nrun();\n// done\n`);
      await languageMode.atTransactionEnd();
      // Eager warming may yield its budget to visible highlighting. A gutter
      // request still resolves a bounded local fold window immediately.
      languageMode.isFoldableAtRowForRendering(0);
      expect(captures).toHaveBeenCalled();
      for (const [, options] of captures.calls.allArgs()) {
        expect(options.endPosition.row - options.startPosition.row).toBeLessThanOrEqual(400);
      }
      expect(languageMode.getFoldRangeForRow(1200)).toBeNull();
      expect(languageMode.isFoldableAtRow(1200)).toBe(false);

      buffer.setText(`${prefix}\nif (next) {\n  run();\n}\n`);
      await languageMode.atTransactionEnd();
      const distant = languageMode.getFoldRangeForRow(1200);
      expect(distant).not.toBeNull();
      expect(distant.start.row).toBe(1200);
      expect(languageMode.isFoldableAtRow(1200)).toBe(true);
    });

    it("reuses an empty fold boundary cache until the syntax tree is replaced", async () => {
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
      const captures = spyOn(layer.queries.foldsQuery, "captures").and.callThrough();
      const range = new Range([0, 0], [1, 0]);
      foldResolver.reset();

      foldResolver.prefillFoldCache(range);
      foldResolver.prefillFoldCache(range);

      expect(captures).toHaveBeenCalledTimes(1);
      expect(foldResolver.boundaries.begin.key).toBeUndefined();
      expect(foldResolver.boundariesTree).toBe(layer.tree);

      const originalTree = layer.tree;
      const replacementTree = languageMode.parse(languageMode.rootLanguage, null, null);
      try {
        layer.tree = replacementTree;
        foldResolver.prefillFoldCache(range);

        expect(captures).toHaveBeenCalledTimes(2);
        expect(foldResolver.boundariesTree).toBe(replacementTree);
      } finally {
        foldResolver.reset();
        layer.tree = originalTree;
        expect(replacementTree.rootNode.text).toBe(originalTree.rootNode.text);
      }
    });

    it("continues reusing a nonempty fold boundary cache for the same tree", async () => {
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
      const captures = spyOn(layer.queries.foldsQuery, "captures").and.callThrough();
      const range = new Range([0, 0], [1, 0]);
      foldResolver.reset();

      foldResolver.prefillFoldCache(range);
      foldResolver.prefillFoldCache(range);

      expect(captures).toHaveBeenCalledTimes(1);
      expect(foldResolver.boundaries.begin.key).toBeDefined();
      expect(foldResolver.boundariesTree).toBe(layer.tree);
    });

    it("finds a containing fold without querying every preceding row", async () => {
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
      spyOn(languageMode, "getFoldRangeForRow").and.callThrough();

      expect(languageMode.getFoldableRangeContainingPoint(new Point(1999, 0))).toBeNull();
      expect(languageMode.getFoldRangeForRow).not.toHaveBeenCalled();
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(false);
      expect(editor.isFoldableAtBufferRow(1)).toBe(true);
      expect(editor.isFoldableAtBufferRow(2)).toBe(true);
      expect(editor.isFoldableAtBufferRow(3)).toBe(false);
      expect(editor.isFoldableAtBufferRow(4)).toBe(true);
      expect(editor.isFoldableAtBufferRow(5)).toBe(false);

      editor.foldBufferRow(2);
      expect(getDisplayText(editor)).toBe(dedent`
        module.exports =
        class A {
          getB (c,…) {
            return this.f(g)
          }
        }
      `);

      editor.foldBufferRow(4);
      expect(getDisplayText(editor)).toBe(dedent`
        module.exports =
        class A {
          getB (c,…) {…}
        }
      `);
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
      expect(getDisplayText(editor)).toBe(dedent`
        if (a) {…
        } else if (c) {…
        } else {
          e
        }
      `);

      // It's ok to bring the final `}` onto the same screen line as the
      // preceding `else`.
      editor.foldBufferRow(4);
      expect(getDisplayText(editor)).toBe(dedent`
        if (a) {…
        } else if (c) {…
        } else {…}
      `);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(true);
      expect(editor.isFoldableAtBufferRow(1)).toBe(false);
      expect(editor.isFoldableAtBufferRow(2)).toBe(false);
      expect(editor.isFoldableAtBufferRow(3)).toBe(false);
      expect(editor.isFoldableAtBufferRow(4)).toBe(true);
      expect(editor.isFoldableAtBufferRow(5)).toBe(false);

      editor.foldBufferRow(0);
      expect(getDisplayText(editor)).toBe(dedent`
        const element1 = <Element…/>

        const element2 = <Element>
          <span>hello</span>
          <span>world</span>
        </Element>
      `);

      editor.foldBufferRow(4);
      expect(getDisplayText(editor)).toBe(dedent`
        const element1 = <Element…/>

        const element2 = <Element>…
        </Element>
      `);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(false);
      expect(editor.isFoldableAtBufferRow(1)).toBe(true);
      expect(editor.isFoldableAtBufferRow(2)).toBe(false);
      expect(editor.isFoldableAtBufferRow(3)).toBe(false);
      expect(editor.isFoldableAtBufferRow(4)).toBe(false);

      editor.setCursorBufferPosition([1, 11]);
      editor.insertText("\n");
      await languageMode.atTransactionEnd();

      // It's only after we make this edit — and `start_tag` ends on row 2
      // instead of row 1 — that the fold becomes valid, since now the fold
      // range will start at row 0 and end at row 1. But without
      // `fold.invalidateOnChange`, we wouldn't know that the change on line 1
      // could have any effect on whether row 0 was foldable.
      expect(editor.getText()).toBe(dedent`
        <div
          foo="bar"
        >
          <span>hello</span>
          <span>world</span>
        </div>
      `);

      expect(editor.isFoldableAtBufferRow(0)).toBe(true);
      expect(editor.isFoldableAtBufferRow(1)).toBe(false);
      expect(editor.isFoldableAtBufferRow(2)).toBe(true);
      expect(editor.isFoldableAtBufferRow(3)).toBe(false);
      expect(editor.isFoldableAtBufferRow(4)).toBe(false);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(false);
      expect(editor.isFoldableAtBufferRow(7)).toBe(true);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(true);
      expect(editor.isFoldableAtBufferRow(1)).toBe(false);
      expect(editor.isFoldableAtBufferRow(2)).toBe(false);
      expect(editor.isFoldableAtBufferRow(3)).toBe(true);
      expect(editor.isFoldableAtBufferRow(4)).toBe(false);

      editor.foldBufferRow(0);
      expect(getDisplayText(editor)).toBe(dedent`
        /**… */
        const x = 1 /*
          Also important
        */
      `);

      editor.foldBufferRow(3);
      expect(getDisplayText(editor)).toBe(dedent`
        /**… */
        const x = 1 /*…*/
      `);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(true);

      editor.foldBufferRow(3);
      expect(getDisplayText(editor)).toBe(dedent`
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
      `);

      editor.foldBufferRow(8);
      expect(getDisplayText(editor)).toBe(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `);

      editor.foldBufferRow(0);
      expect(getDisplayText(editor)).toBe(dedent`
        #ifndef FOO_H_…
        #endif
      `);

      console.time("folding all");
      editor.foldAllAtIndentLevel(1);
      console.timeEnd("folding all");
      expect(getDisplayText(editor)).toBe(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else…
        #endif

        #endif
      `);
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

      expect(editor.isFoldableAtBufferRow(0)).toBe(true);

      editor.foldBufferRow(3);
      expect(getDisplayText(editor)).toBe(dedent`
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
      `);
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
      expect(editor.isFoldableAtBufferRow(1)).toBe(false);
      expect(editor.isFoldableAtBufferRow(2)).toBe(false);

      editor.foldBufferRow(0);
      expect(getDisplayText(editor)).toBe(dedent`
        <head>…</head>
      `);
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
      expect(ranges.length).toBe(1);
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
      expect(getDisplayText(editor)).toBe(dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `);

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
      expect(getDisplayText(editor)).toBe(dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `);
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

      expect(getDisplayText(editor)).toBe(dedent`
        class Example:
            def get_dimension_values(self):…

            def wont_fold(self):…
      `);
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

      expect(languageMode.tree.rootNode.toString()).toBe(
        "(module (if_statement condition: (identifier) consequence: (block " +
          "(identifier)) " +
          "alternative: (elif_clause condition: (identifier) consequence: (block " +
          "(identifier))) " +
          "alternative: (else_clause body: (block " +
          "(identifier)))))",
      );

      editor.foldBufferRow(2);
      expect(getDisplayText(editor)).toBe(dedent`
        if a:
          b
        elif c:…
        else:
          e
      `);

      editor.foldBufferRow(4);
      expect(getDisplayText(editor)).toBe(dedent`
        if a:
          b
        elif c:…
        else:…
      `);
    });

    it("invalidates the fold cache for an edit confined to one row", async () => {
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
      spyOn(languageMode, "prefillFoldCache").and.stub();
      languageMode.emitFoldUpdate(new Range([0, 2], [0, 3]));
      expect(languageMode.isFoldableCache.get(0)).toBeUndefined();
      expect(languageMode.isFoldableAtRow(0)).toBe(false);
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

      expect(languageMode.isFoldableAtRow(0)).toBe(true);
      expect(languageMode.isFoldableAtRow(1)).toBe(false);
      expect(languageMode.isFoldableAtRow(2)).toBe(true);
      expect(languageMode.isFoldableAtRow(3)).toBe(false);
      expect(languageMode.isFoldableAtRow(4)).toBe(false);

      buffer.insert([0, 0], "\n");

      expect(languageMode.isFoldableAtRow(0)).toBe(false);
      expect(languageMode.isFoldableAtRow(1)).toBe(true);
      expect(languageMode.isFoldableAtRow(2)).toBe(false);
      expect(languageMode.isFoldableAtRow(3)).toBe(true);
      expect(languageMode.isFoldableAtRow(4)).toBe(false);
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

        expect(getDisplayText(editor)).toBe(dedent`
          def ab():…

          def cd():
            print 'c'
            print 'd'
        `);
      });
    });

    it("folds code in injected languages", async () => {
      jasmine.useRealClock();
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
      expect(getDisplayText(editor)).toBe(
        `a = html \`
            <div>
              c\${def(…
              )}e\${f}g
            </div>
          \`
        `,
      );

      editor.foldBufferRow(1);
      expect(getDisplayText(editor)).toBe(
        `a = html \`
            <div>…</div>
          \`
        `,
      );

      editor.foldBufferRow(0);
      expect(getDisplayText(editor)).toBe(
        `a = html \`…\`
        `,
      );
    });
  });

  describe(".scopeDescriptorForPosition", () => {
    it("preserves a parent scope opening exactly where a covering injection ends", async () => {
      jasmine.useRealClock();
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
      expect(injected.getCurrentRanges().at(-1).end).toEqual(new Point(0, closingStart));
      for (const column of [closingStart, closingStart + 2, closingStart + 5]) {
        expect(
          languageMode.scopeDescriptorForPosition(new Point(0, column)).getScopesArray(),
        ).toContain("meta.closing.tag");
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

      expect(
        editor.scopeDescriptorForBufferPosition([0, "foo({b".length]).getScopesArray(),
      ).toEqual(["source.js", "property.name"]);
      expect(editor.scopeDescriptorForBufferPosition([0, "foo({".length]).getScopesArray()).toEqual(
        ["source.js", "property.name"],
      );

      // Drive-by test for .tokenForPosition()
      const token = editor.tokenForBufferPosition([0, "foo({b".length]);
      expect(token.value).toBe("bar");
      expect(token.scopes).toEqual(["source.js", "property.name"]);

      buffer.setText("// baz\n");

      // Adjust position when at end of line

      languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      expect(
        editor.scopeDescriptorForBufferPosition([0, "// baz".length]).getScopesArray(),
      ).toEqual(["source.js", "comment.block"]);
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
      expect(languageMode.scopeDescriptorForPosition(position).getScopesArray()).toEqual([
        "text.html.basic",
        "script.tag",
        "source.js",
        "string.quoted",
        "property.name",
      ]);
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
      expect(languageMode.scopeDescriptorForPosition(position).getScopesArray()).toEqual([
        "source.js",
        "string.quoted",
        "string-insides",
        "text.html.basic",
        "tag",
      ]);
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

      expect(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray()).toEqual([
        "source.js",
      ]);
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

      expect(editor.scopeDescriptorForBufferPosition([0, 2]).getScopesArray()).toEqual([
        "source.js",
      ]);
      expect(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray()).toEqual([
        "source.js",
        "comment.block",
      ]);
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

      expect(editor.scopeDescriptorForBufferPosition([1, 0]).getScopesArray()).toEqual([
        "source.js",
        "comment.block",
        "punctuation.definition.comment.begin",
      ]);
      expect(editor.scopeDescriptorForBufferPosition([1, 1]).getScopesArray()).toEqual([
        "source.js",
        "comment.block",
        "punctuation.definition.comment.begin",
      ]);
      expect(editor.scopeDescriptorForBufferPosition([1, 2]).getScopesArray()).toEqual([
        "source.js",
        "comment.block",
      ]);
    });

    it("ignores a parent's scopes if an injection layer sets `coverShallowerScopes`", async () => {
      jasmine.useRealClock();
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
      expect(injectionLayers.length).toBe(1);

      const rootLayer = languageMode.rootLanguageLayer;
      const rootTree = rootLayer.tree;
      try {
        rootLayer.tree = null;
        languageMode.scopeDescriptorCache = null;
        const pendingRoot = rootLayer.buildHighlightIterator();
        expect(pendingRoot.languageLayer).toBe(rootLayer);
        expect(pendingRoot.depth).toBe(0);
        expect(pendingRoot.coverShallowerScopes).toBe(false);
        expect(() => languageMode.scopeDescriptorForPosition(new Point(0, 19))).not.toThrow();
        expect(
          languageMode.scopeDescriptorForPosition(new Point(0, 19)).getScopesArray(),
        ).toContain("string.regexp");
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
        expect(pendingChild.languageLayer).toBe(injectedLayer);
        expect(pendingChild.depth).toBe(1);
        expect(pendingChild.coverShallowerScopes).toBe(false);
        expect(
          languageMode.scopeDescriptorForPosition(new Point(0, 19)).getScopesArray(),
        ).toContain("regex-inner");
      } finally {
        injectedLayer.tree = injectedTree;
        languageMode.scopeDescriptorCache = null;
      }

      let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
      let scopes = descriptor.getScopesArray();
      expect(scopes.includes("gadfly")).toBe(false);
      expect(scopes.includes("regex-outer")).toBe(true);
      expect(scopes.includes("regex-inner")).toBe(false);
    });

    it("arranges scopes in the proper order when scopes from several layers were already open at a given point", async () => {
      jasmine.useRealClock();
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
      expect(injectionLayers.length).toBe(1);

      let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
      let scopes = descriptor.getScopesArray();
      expect(scopes).toEqual([
        "source.js",
        "regex-outer",
        "regex-inner",
        "string.regexp",
        "gadfly",
      ]);
    });
  });

  describe(".syntaxTreeScopeDescriptorForPosition", () => {
    it("returns a scope descriptor representing the given position in the syntax tree", async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      buffer.setText("foo({bar: baz});");

      let languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      expect(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 6]).getScopesArray()).toEqual([
        "source.js",
        "program",
        "expression_statement",
        "call_expression",
        "arguments",
        "object",
        "pair",
        "property_identifier",
      ]);

      languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
      buffer.setText("//bar\n");
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      await languageMode.nextTransaction;

      expect(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 5]).getScopesArray()).toEqual([
        "source.js",
        "program",
        "comment",
      ]);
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
      expect(editor.syntaxTreeScopeDescriptorForBufferPosition(position).getScopesArray()).toEqual([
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
      ]);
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

        expect(editor.bufferRangeForScopeAtPosition(null, [0, 6])).toEqual([
          [0, 5],
          [0, 8],
        ]);
        expect(editor.bufferRangeForScopeAtPosition(null, [0, 8])).toEqual([
          [0, 8],
          [0, 9],
        ]);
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
        expect(languageMode.bufferRangeForScopeAtPosition(null, position)).toEqual(nameProperty);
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

        expect(editor.bufferRangeForScopeAtPosition(".variable.property", [0, 9])).toEqual([
          [0, 8],
          [0, 11],
        ]);
        expect(editor.bufferRangeForScopeAtPosition(".string.quoted", [0, 6])).toEqual([
          [0, 2],
          [0, 24],
        ]);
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
        expect(languageMode.bufferRangeForScopeAtPosition(".object.property", position)).toEqual(
          nameProperty,
        );
        expect(languageMode.bufferRangeForScopeAtPosition(".meta.element.html", position)).toEqual(
          buffer.findSync("<span>\\${person\\.name}</span>"),
        );
      });

      it("reports results correctly when scope ranges have been adjusted", async () => {
        jasmine.useRealClock();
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
        expect(range.toString()).toBe(`[(0, 15) - (0, 16)]`);

        range = languageMode.bufferRangeForScopeAtPosition("punctuation", new Point(1, 0));
        expect(range.toString()).toBe(`[(1, 0) - (1, 2)]`);

        range = languageMode.bufferRangeForScopeAtPosition("comment.block", new Point(1, 0));
        expect(range.toString()).toBe(`[(1, 0) - (1, 29)]`);
      });

      it("ignores scopes that are not present because they are covered by a deeper layer", async () => {
        // A similar test to the one above, except now we expect not to see the
        // scope because it's being covered by the injection layer.
        jasmine.useRealClock();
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
        expect(range).toBe(undefined);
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
        expect(
          languageMode.bufferRangeForScopeAtPosition(templateStringInCallExpression, position),
        ).toEqual([
          [3, 19],
          [5, 15],
        ]);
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

      expect(languageMode.getSyntaxNodeAtPosition([0, 6]).range).toEqual(buffer.findSync("bar"));

      const findFoo = (node) => node.type === "call_expression" && node.firstChild.text === "foo";

      expect(languageMode.getSyntaxNodeAtPosition([0, 6], findFoo).range).toEqual([
        [0, 0],
        [0, buffer.getText().length - 1],
      ]);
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
      jasmine.useRealClock();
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

      expect(languageMode.commentStringsForPosition(new Point(0, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(1, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(2, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(3, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(4, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(5, 0))).toEqual({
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
      });
      expect(languageMode.commentStringsForPosition(new Point(6, 0))).toEqual(htmlCommentStrings);
    });

    it("uses grammar comment settings when config data is missing", async () => {
      jasmine.useRealClock();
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

      expect(languageMode.commentStringsForPosition(new Point(0, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(1, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(2, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(3, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(4, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(5, 0))).toEqual({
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
      });
      expect(languageMode.commentStringsForPosition(new Point(6, 0))).toEqual(htmlCommentStrings);
    });

    it("constructs the right comment settings when grammar data is missing", async () => {
      jasmine.useRealClock();
      const jsGrammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      const htmlGrammar = new TreeSitterGrammar(lumine.grammars, htmlGrammarPath, htmlConfig);

      spyOn(jsGrammar, "getCommentDelimiters").and.returnValue({
        line: undefined,
        block: undefined,
      });
      spyOn(htmlGrammar, "getCommentDelimiters").and.returnValue({
        line: undefined,
        block: undefined,
      });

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

      expect(languageMode.commentStringsForPosition(new Point(0, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(1, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(2, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(3, 0))).toEqual(jsCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(4, 0))).toEqual(htmlCommentStrings);
      expect(languageMode.commentStringsForPosition(new Point(5, 0))).toEqual({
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
      });
      expect(languageMode.commentStringsForPosition(new Point(6, 0))).toEqual(htmlCommentStrings);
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
      expect(editor.getSelectedText()).toBe("eee");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("eee.f");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("eee.f()");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("{\n  eee.f()\n  g()\n}");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("function a (b, c, d) {\n  eee.f()\n  g()\n}");

      editor.selectSmallerSyntaxNode();
      expect(editor.getSelectedText()).toBe("{\n  eee.f()\n  g()\n}");
      editor.selectSmallerSyntaxNode();
      expect(editor.getSelectedText()).toBe("eee.f()");
      editor.selectSmallerSyntaxNode();
      expect(editor.getSelectedText()).toBe("eee.f");
      editor.selectSmallerSyntaxNode();
      expect(editor.getSelectedText()).toBe("eee");
      editor.selectSmallerSyntaxNode();
      expect(editor.getSelectedBufferRange()).toEqual([
        [1, 3],
        [1, 3],
      ]);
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
      expect(editor.getSelectedText()).toBe("def");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("def()");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("${def()}");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("c${def()}e${f}g");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("<b>c${def()}e${f}g</b>");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("<b>c${def()}e${f}g</b> ");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("` <b>c${def()}e${f}g</b> `");
      editor.selectLargerSyntaxNode();
      expect(editor.getSelectedText()).toBe("html ` <b>c${def()}e${f}g</b> `");
    });
  });

  describe("indentation", () => {
    beforeEach(async () => {
      const workspaceWhitespace = path.resolve(__dirname, "..", "..", "whitespace");
      await lumine.packages.activatePackage(
        fs.existsSync(workspaceWhitespace) ? workspaceWhitespace : "whitespace",
      );
      lumine.config.set("whitespace.removeTrailingWhitespace", false);
    });

    it("interprets @indent and @dedent captures", async () => {
      jasmine.useRealClock();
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

      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(1, 2)");

      editor.insertText('console.log("bar");\n', { autoIndent: true, autoIndentNewline: true });

      editor.insertText("else", { autoIndent: true });
      await new Promise(process.nextTick);

      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 4)");

      editor.undo();
      editor.undo();
      editor.undo();

      expect(buffer.getText()).toEqual(originalText);
    });

    it("honors refuted indentation predicates", async () => {
      jasmine.useRealClock();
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

      expect(editor.getLastCursor().getBufferPosition()).toEqual([1, 0]);
    });

    it("allows @dedents to cancel out @indents when appropriate", async () => {
      jasmine.useRealClock();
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
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(1, 0)");

      // a } that comes before a { should not cancel it out.
      buffer.setText("} else if (foo) {");
      editor.setCursorBufferPosition([0, 17]);
      await wait(0);
      editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
      await wait(0);

      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(1, 2)");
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
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(1, 0)");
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
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 2)");
    });

    it("resolves @match captures", async () => {
      jasmine.useRealClock();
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
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 10)");

      editor.insertText("`", { autoIndent: true, autoDecreaseIndent: true });
      await wait(0);
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 1)");
    });

    it("prefers a @match capture even if a @dedent matches first", async () => {
      jasmine.useRealClock();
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
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 10)");

      editor.insertText("`", { autoIndent: true, autoDecreaseIndent: true });
      await wait(0);
      expect(editor.getLastCursor().getBufferPosition().toString()).toEqual("(2, 1)");
    });

    it("adjusts correctly when text is pasted", async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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
      spyOn(languageMode, "suggestedIndentForLineAtBufferRow").and.returnValue(9);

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

      expect(editor.lineTextForBufferRow(1)).toEqual(`  // this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`  // and this is another`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it('skips trying to insert at the correct indentation level when "paste without formatting" is invoked', async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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

      expect(editor.lineTextForBufferRow(1)).toEqual(`// this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`  // and this is another`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("preserves relative indentation across pasted text", async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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

      expect(editor.lineTextForBufferRow(1)).toEqual(`  // this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`    // and this is another`);

      expect(editor.lineTextForBufferRow(3)).toEqual(`}`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("preserves relative indentation across pasted text (when the pasted text ends in a newline)", async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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

      expect(editor.lineTextForBufferRow(1)).toEqual(`  // this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`    // and this is another`);

      expect(editor.lineTextForBufferRow(3)).toEqual(`}`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("auto-indents correctly if any change in a transaction wants auto-indentation", async () => {
      jasmine.useRealClock();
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

      spyOn(languageMode, "suggestedIndentForBufferRow").and.callThrough();

      editor.setCursorBufferPosition([0, 15]);
      editor.transact(() => {
        // Each insertion sees the synchronous indentation produced before it.
        editor.insertNewline();
        editor.insertText("// this is a comment", { autoIndent: true, autoDecreaseIndent: true });
        editor.insertNewline();
        editor.insertText("// and this is another", { autoIndent: true, autoDecreaseIndent: true });
        editor.insertNewline();
      });

      expect(languageMode.publicationPending).toBe(false);
      expect(languageMode.suggestedIndentForBufferRow).toHaveBeenCalled();

      expect(editor.lineTextForBufferRow(1)).toEqual(`  // this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`    // and this is another`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("does not auto-indent if no change in a transaction wants auto-indentation", async () => {
      jasmine.useRealClock();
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

      expect(editor.lineTextForBufferRow(1)).toEqual(`// this is a comment`);

      expect(editor.lineTextForBufferRow(2)).toEqual(`// and this is another`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("auto-dedents exactly once and not after each new insertion on a line", async () => {
      jasmine.useRealClock();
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
      expect(editor.lineTextForBufferRow(2)).toEqual(`  }`);

      editor.indentSelectedRows();
      editor.insertText(" ", { autoIndent: true });
      await languageMode.atTransactionEnd();
      expect(editor.lineTextForBufferRow(2)).toEqual(`    } `);
    });

    it("maintains indent level through multiple newlines (removeTrailingWhitespace: true)", async () => {
      jasmine.useRealClock();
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
      expect(editor.lineTextForBufferRow(1)).toEqual("  // this is a comment");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(2)).toEqual("  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(3)).toEqual("  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(4)).toEqual("  ");
    });

    it("does not attempt to adjust indent on pasted text without a newline", async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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

      expect(editor.lineTextForBufferRow(1)).toEqual(`      // this is…a comment`);

      editor.undo();
      await wait(0);

      expect(editor.getText()).toEqual(emptyClassText);
    });

    it("maintains indent level through multiple newlines (removeTrailingWhitespace: false)", async () => {
      jasmine.useRealClock();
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
      expect(editor.lineTextForBufferRow(1)).toEqual("  // this is a comment");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(2)).toEqual("  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(3)).toEqual("  ");

      editor.insertNewline();
      await languageMode.atTransactionEnd();
      await wait(0);
      expect(editor.lineTextForBufferRow(4)).toEqual("  ");
    });

    it(`can indent properly in a multi-cursor environment without auto-indenting large ranges of the buffer`, async () => {
      jasmine.useRealClock();
      const grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);

      expect(editor.getUndoGroupingInterval()).toBe(300);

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
      spyOn(languageMode, "suggestedIndentForBufferRows").and.callThrough();
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      // No spaces after the `{`s in these examples so that we can more easily
      // compare expected output to actual output.
      buffer.setText(dedent`
        function test () {return }

        function test () {return }

        function test () {return }
      `);

      expect(languageMode.suggestedIndentForBufferRows).not.toHaveBeenCalled();

      editor.setCursorBufferPosition([0, 18]);
      editor.addCursorAtBufferPosition([2, 18]);
      editor.addCursorAtBufferPosition([4, 18]);

      editor.insertNewline({
        autoIndent: true,
        autoIndentNewline: true,
        autoDecreaseIndent: true,
      });

      await editor.whenGrammarSettled();

      expect(buffer.getText()).toBe(dedent`
        function test () {
          return }

        function test () {
          return }

        function test () {
          return }
      `);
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
        expect(tokenLine[i]).toEqual(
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
