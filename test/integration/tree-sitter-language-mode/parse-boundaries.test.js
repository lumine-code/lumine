const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const TextBuffer = require("../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  describeBudgetedQueryCalls,
  javascript,
  html,
} = require("../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
// Callers destructure the result, so the shape has to hold on every path out
// — including the early one taken before the mode has tokenized.
describe("atTransactionEnd", () => {
  it("describes a transaction even before the mode has tokenized", async () => {
    const grammar = createGrammar(javascript);
    const languageMode = attachLanguageMode(buffer, grammar);
    assert.equal(languageMode.tokenized, false);

    const { range, changeCount, autoIndentRequests } = await languageMode.atTransactionEnd();
    assert.equal(range, null);
    assert.equal(changeCount, 0);
    assert.equal(autoIndentRequests, 0);
  });
});

describe("optional incremental parse boundaries", () => {
  async function setUp(source) {
    const grammar = createGrammar(javascript);
    await grammar.setQueryForTest("parseBoundariesQuery", "(comment) @parse.boundary");
    const languageMode = attachLanguageMode(buffer, grammar);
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
    const calls = globalThis.callArgs(languageMode.parse);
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
      assert.deepEqual(
        layer.getParseRanges(null).map(({ endIndex }) => endIndex),
        [1024, source.length],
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
      languageMode.grammar.queryPaths.parseBoundariesInjections = "true";
      assert.equal(layer.getParseRanges(included), included);
      languageMode.grammar.queryPaths.parseBoundariesInjections = true;
      assert.deepEqual(
        layer.getParseRanges(included).map(({ startIndex, endIndex }) => [startIndex, endIndex]),
        [
          [0, 1024],
          [1024, 1500],
          [2500, 3600],
          [3600, source.length],
        ],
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
    languageMode.grammar.queryPaths.parseBoundariesInjections = true;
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
      assert.deepEqual(layer.parseCompactionEdits, []);
      assert.equal(layer.treeIsDirty, false);
    } finally {
      layer.depth = originalDepth;
    }
  });

  it("loads parse boundary queries for injected grammars only when explicitly opted in", async () => {
    for (const enabled of [false, true]) {
      const languageMode = await setUp("const alpha = one;");
      const injectedGrammar = createGrammar(html, {
        injectionNames: ["boundary-test-html"],
        treeSitter: { ...html.config.treeSitter, parseBoundariesInjections: enabled },
      });
      await injectedGrammar.setQueryForTest("parseBoundariesQuery", "(text) @parse.boundary");
      const registration = lumine.grammars.addGrammar(injectedGrammar);
      languageMode.grammar.addInjectionPoint({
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
        languageMode.grammar.subscriptions.dispose();
      }
    }
  });

  it("forces a reparse after metadata-only fragment consolidation", async (t) => {
    const source = "/*x*/".repeat(64);
    const languageMode = await setUp(source);
    const layer = languageMode.rootLanguageLayer;
    const oldTree = layer.tree;
    assert.equal(layer.treeIsDirty, false);
    languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
    const changedRoots = [];
    const query = layer.queries.parseBoundariesQuery;
    const capture = query.captures.bind(query);
    t.mock.method(query, "captures", (node, options) => {
      changedRoots.push(node.hasChanges);
      return capture(node, options);
    });
    layer.getParseRanges(null);
    assert.deepEqual(changedRoots, [false, true]);
    for (const edit of layer.parseCompactionEdits) {
      assert.deepEqual(edit.startPosition, {
        ...buffer.positionForCharacterIndex(edit.startIndex),
      });
      assert.deepEqual(edit.oldEndPosition, {
        ...buffer.positionForCharacterIndex(edit.oldEndIndex),
      });
      assert.deepEqual(edit.newEndPosition, edit.oldEndPosition);
    }
    assert.equal(
      globalThis.callArgs(query.captures).every((args) => args[1]?.maxStartDepth === 1),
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
    languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = 2;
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
      assert.deepEqual(
        layer.getParseBoundaryCaptures().map(({ node }) => node.id),
        [1, 2, 3, 4, 5],
      );
      assert.deepEqual(describeBudgetedQueryCalls(query), [
        [layer.tree.rootNode.id, 2, "function", 4096],
        [dirty.id, 3, "function", 4096],
        [nested.id, 3, "function", 4096],
      ]);
    } finally {
      layer.queries.parseBoundariesQuery = original;
    }
  });

  it("keeps dirty containers and only enough successors to realign their boundaries", async (t) => {
    const languageMode = await setUp("const value = 1;\n");
    const layer = languageMode.rootLanguageLayer;
    languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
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
      assert.deepEqual(
        captures.filter(({ name }) => name === "parse.boundary").map(({ node }) => node.id),
        [1, 2, 3, 5, 6, 7, 8, 10, 11],
      );
      assert.equal(captures.find(({ name }) => name === "other").node, farDocument);
      assert.deepEqual(describeBudgetedQueryCalls(query), [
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
    languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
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
      assert.deepEqual(
        layer.getParseBoundaryCaptures().map(({ node }) => node.id),
        [0, 1, 2, 3],
      );
    } finally {
      layer.queries.parseBoundariesQuery = original;
    }
  });

  it("keeps initial anchors when an edit outside captured groups leaves them unchanged", async (t) => {
    const languageMode = await setUp("const value = 1;\n");
    const layer = languageMode.rootLanguageLayer;
    languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = 1;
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
    assert.deepEqual(
      layer.getParseBoundaryCaptures().map(({ node }) => node.endIndex),
      [390, 780, 1170],
    );
    assert.equal(query.captures.mock.callCount(), 1);
  });

  it("keeps one budgeted query without a depth limit when the option is absent or invalid", async (t) => {
    const languageMode = await setUp("const value = 1;\n");
    const layer = languageMode.rootLanguageLayer;
    const query = layer.queries.parseBoundariesQuery;
    t.mock.method(query, "captures", constant([]));
    for (const option of [undefined, -1, 33, 1.5, Infinity, "2"]) {
      languageMode.grammar.queryPaths.parseBoundariesMaxStartDepth = option;
      query.captures.mock.resetCalls();
      assert.deepEqual(layer.getParseBoundaryCaptures(), []);
      assert.deepEqual(describeBudgetedQueryCalls(query), [
        [layer.tree.rootNode.id, undefined, "function", 4096],
      ]);
      assert.equal(query.captures.mock.calls.at(-1).arguments[1].maxStartDepth, undefined);
    }
  });
});
