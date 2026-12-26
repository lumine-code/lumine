const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const { Point, Range } = TextBuffer;

describe("Tree-sitter injection change routing", () => {
  let registry, grammars, buffers, rootGrammar, childGrammar, point;

  function createGrammar(scopeName, injectionNames) {
    const file = require.resolve("language-python/grammars/python.json");
    const config = CSON.readFileSync(file);
    const grammar = new TreeSitterGrammar(registry, file, {
      ...config,
      scopeName,
      injectionNames,
      treeSitter: { grammar: config.treeSitter.grammar },
    });
    grammars.push(grammar);
    registry.addGrammar(grammar);
    return grammar;
  }

  async function start(text) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar: rootGrammar,
      config: lumine.config,
      grammars: registry,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    await mode.atGrammarSettlement();
    return { buffer, mode };
  }

  function layers(mode) {
    return mode.getAllInjectionLayers().filter((layer) => layer.injectionPoint === point);
  }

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
      assert.deepEqual(
        [node.text, node.startIndex, node.endIndex, node.startPosition, node.endPosition],
        expected,
      );
      assert.equal(node.hasChanges, false);
    };
  }
  function replace(buffer, from, to) {
    const range = buffer.findSync(from);
    if (!range) throw new Error(`Missing source text: ${from}`);
    buffer.setTextInRange(range, to);
  }

  async function expectFresh(buffer, mode) {
    const fresh = await start(buffer.getText());
    assert.equal(mode.tree.rootNode.toString(), fresh.mode.tree.rootNode.toString());
    assert.deepEqual(
      layers(mode).map((layer) => ({
        ranges: layer.getCurrentRanges().map((range) => range.serialize()),
        syntax: layer.tree.rootNode.toString(),
      })),
      layers(fresh.mode).map((layer) => ({
        ranges: layer.getCurrentRanges().map((range) => range.serialize()),
        syntax: layer.tree.rootNode.toString(),
      })),
    );
    assert.deepEqual(
      mode.getFoldableRanges().map((range) => range.serialize()),
      fresh.mode.getFoldableRanges().map((range) => range.serialize()),
    );
    for (let index = 0; index < buffer.getLength(); index++) {
      const position = buffer.positionForCharacterIndex(index);
      assert.deepEqual(
        mode.scopeDescriptorForPosition(position).getScopesArray(),
        fresh.mode.scopeDescriptorForPosition(position).getScopesArray(),
      );
    }
  }

  beforeEach(async () => {
    registry = new GrammarRegistry({ config: lumine.config });
    grammars = [];
    buffers = [];
    rootGrammar = createGrammar("source.routing-root", []);
    childGrammar = createGrammar("source.routing-child", ["routing-child"]);
    await childGrammar.setQueryForTest("highlightsQuery", "(integer) @constant.numeric.routing");
    point = {
      type: "integer",
      language: (node) => (Number(node.text) >= 3 ? "routing-child" : null),
      content: (node) => node,
    };
    rootGrammar.addInjectionPoint(point);
  });

  afterEach(() => {
    for (const buffer of buffers) buffer.destroy();
    for (const grammar of grammars) grammar.deactivate();
    registry.clear();
  });

  it("keeps the tree and ranges while invalidating an unchanged later injection's fold cache", async (t) => {
    const { buffer, mode } = await start("prefix = 0\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const ranges = layer.getCurrentRanges();
    const foldRowCache = mode.isFoldableCache;
    const boundaries = { cached: true };
    const boundaryRange = layer.getExtent();
    layer.foldResolver.boundaries = boundaries;
    layer.foldResolver.boundariesRange = boundaryRange;
    layer.foldResolver.boundariesTree = tree;
    layer.foldResolver.dividedFoldEndsByStartNodeId.set(7, [new Point(0, 0)]);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);
    t.mock.method(layer.foldResolver, "reset");

    replace(buffer, "prefix", "rename");
    await mode.atTransactionEnd();

    assert.equal(layer.handleTextChange.mock.callCount(), 0);
    treeRetained();
    assert.equal(layer.foldResolver.reset.mock.callCount(), 1);
    assert.notEqual(layer.tree, tree);
    assert.equal(layer.getCurrentRanges(), ranges);
    assert.equal(mode.isFoldableCache, foldRowCache);
    assert.equal(layer.foldResolver.boundaries, null);
    assert.equal(layer.foldResolver.boundariesRange, null);
    assert.equal(layer.foldResolver.boundariesTree, null);
    assert.equal(layer.foldResolver.dividedFoldEndsByStartNodeId.size, 0);
    await expectFresh(buffer, mode);
  });

  it("routes equal-extent edits that touch the leading owner boundary", async (t) => {
    const { buffer, mode } = await start("prefix = 0\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const boundaryStart = layer.getExtent().start;
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    buffer.setTextInRange(
      new Range(new Point(boundaryStart.row, boundaryStart.column - 1), boundaryStart),
      "\t",
    );

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    await mode.atTransactionEnd();
    await expectFresh(buffer, mode);
  });

  it("keeps the tree and ranges while invalidating an unchanged earlier injection's fold cache", async (t) => {
    const { buffer, mode } = await start("injected = 3\nsuffix = 0\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const ranges = layer.getCurrentRanges();
    const foldRowCache = mode.isFoldableCache;
    const boundaries = { cached: true };
    const boundaryRange = layer.getExtent();
    layer.foldResolver.boundaries = boundaries;
    layer.foldResolver.boundariesRange = boundaryRange;
    layer.foldResolver.boundariesTree = tree;
    layer.foldResolver.dividedFoldEndsByStartNodeId.set(7, [new Point(0, 0)]);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);
    t.mock.method(layer.foldResolver, "reset");

    replace(buffer, "suffix", "rename");
    await mode.atTransactionEnd();

    assert.equal(layer.handleTextChange.mock.callCount(), 0);
    treeRetained();
    assert.equal(layer.foldResolver.reset.mock.callCount(), 1);
    assert.notEqual(layer.tree, tree);
    assert.equal(layer.getCurrentRanges(), ranges);
    assert.equal(mode.isFoldableCache, foldRowCache);
    assert.equal(layer.foldResolver.boundaries, null);
    assert.equal(layer.foldResolver.boundariesRange, null);
    assert.equal(layer.foldResolver.boundariesTree, null);
    assert.equal(layer.foldResolver.dividedFoldEndsByStartNodeId.size, 0);
    await expectFresh(buffer, mode);
  });

  it("routes equal-extent edits that touch the trailing owner boundary", async (t) => {
    const { buffer, mode } = await start("injected = 3   \nsuffix = 0\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const boundaryEnd = layer.getExtent().end;
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    buffer.setTextInRange(
      new Range(boundaryEnd, new Point(boundaryEnd.row, boundaryEnd.column + 1)),
      "\t",
    );

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    await mode.atTransactionEnd();
    await expectFresh(buffer, mode);
  });

  it("invalidates the boolean fold cache once when skipped content ranges are unknown", async (t) => {
    const { buffer, mode } = await start("first = 3\nsecond = 4\nsuffix = 0\n");
    const children = layers(mode);
    const trees = children.map((layer) => layer.tree);
    const retainedTrees = trees.map(retainTree);
    assert.equal(children.length, 2);
    let cache = mode.isFoldableCache;
    let replacements = 0;
    const originalCache = cache;
    Object.defineProperty(mode, "isFoldableCache", {
      configurable: true,
      enumerable: true,
      get: () => cache,
      set: (value) => {
        cache = value;
        replacements++;
      },
    });
    for (const layer of children) {
      layer.currentRangesCache = undefined;
      t.mock.method(layer, "handleTextChange");
    }

    replace(buffer, "suffix", "rename");
    assert.notEqual(cache, originalCache);
    assert.equal(replacements, 1);
    await mode.atTransactionEnd();

    assert.equal(replacements, 1);
    for (let index = 0; index < children.length; index++) {
      const layer = children[index];
      assert.equal(layer.handleTextChange.mock.callCount(), 0);
      retainedTrees[index]();
      assert.notEqual(layer.tree, trees[index]);
    }
    await expectFresh(buffer, mode);
  });

  it("reevaluates fold predicates that inspect text before the injection on its row", async (t) => {
    rootGrammar.removeInjectionPoint(point);
    point = {
      type: "function_definition",
      language: () => "routing-child",
      content: (node) => node,
      includeChildren: true,
    };
    rootGrammar.addInjectionPoint(point);
    await childGrammar.setQueryForTest(
      "foldsQuery",
      `((function_definition) @fold
        (#is? test.firstTextOnRow true)
        (#set! fold.endAt endPosition))`,
    );
    const { buffer, mode } = await start("   def value():\n       return 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const ranges = layer.getCurrentRanges();
    assert.equal(mode.getFoldableRanges().length, 1);
    assert.equal(mode.isFoldableAtRow(0), true);
    assert.equal(layer.foldResolver.boundariesTree, tree);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    buffer.transact(() => {
      buffer.setTextInRange(new Range([0, 0], [0, 1]), "x");
      assert.equal(layer.handleTextChange.mock.callCount(), 0);
      treeRetained();
      assert.equal(layer.tree, tree);
      assert.equal(layer.getCurrentRanges(), ranges);
      assert.deepEqual(mode.getFoldableRanges(), []);
      assert.equal(mode.isFoldableAtRow(0), false);
    });
    await mode.atTransactionEnd();
    assert.equal(mode.isFoldableAtRow(0), false);
    await expectFresh(buffer, mode);

    const currentTree = layer.tree;
    const currentRanges = layer.getCurrentRanges();
    buffer.transact(() => {
      buffer.setTextInRange(new Range([0, 0], [0, 1]), " ");
      assert.equal(layer.tree, currentTree);
      assert.equal(layer.getCurrentRanges(), currentRanges);
    });
    await mode.atTransactionEnd();
    assert.equal(mode.getFoldableRanges().length, 1);
    assert.equal(mode.isFoldableAtRow(0), true);
    await expectFresh(buffer, mode);
  });

  it("reevaluates fold predicates that inspect text after the injection on its row", async (t) => {
    rootGrammar.removeInjectionPoint(point);
    point = {
      type: "string",
      language: () => "routing-child",
      content: (node) => node,
      includeChildren: true,
    };
    rootGrammar.addInjectionPoint(point);
    await childGrammar.setQueryForTest(
      "foldsQuery",
      `((string) @fold
        (#is? test.lastTextOnRow true)
        (#set! fold.endAt endPosition))`,
    );
    const { buffer, mode } = await start('"""value\nmore\n"""   \n');
    const [layer] = layers(mode);
    const tree = layer.tree;
    const ranges = layer.getCurrentRanges();
    const end = layer.getExtent().end;
    const suffix = new Range([end.row, end.column + 1], [end.row, end.column + 2]);
    assert.equal(mode.getFoldableRanges().length, 1);
    assert.equal(mode.isFoldableAtRow(0), true);
    assert.notEqual(layer.foldResolver.getFoldRangeForRow(0), null);
    assert.equal(layer.foldResolver.boundariesTree, tree);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    buffer.transact(() => {
      buffer.setTextInRange(suffix, ";");
      assert.equal(layer.handleTextChange.mock.callCount(), 0);
      treeRetained();
      assert.equal(layer.tree, tree);
      assert.equal(layer.getCurrentRanges(), ranges);
      assert.deepEqual(mode.getFoldableRanges(), []);
      assert.equal(layer.foldResolver.getFoldRangeForRow(0), null);
      assert.equal(mode.isFoldableAtRow(0), false);
    });
    await mode.atTransactionEnd();
    assert.deepEqual(layers(mode), [layer]);
    assert.equal(mode.isFoldableAtRow(0), false);
    await expectFresh(buffer, mode);

    const currentTree = layer.tree;
    const currentRanges = layer.getCurrentRanges();
    buffer.transact(() => {
      buffer.setTextInRange(suffix, " ");
      assert.equal(layer.handleTextChange.mock.callCount(), 0);
      treeRetained();
      assert.equal(layer.tree, currentTree);
      assert.equal(layer.getCurrentRanges(), currentRanges);
      // Retained trees are presentation-only until the transaction commits.
      assert.deepEqual(mode.getFoldableRanges(), []);
      // No committed snapshot exists during this transaction. This read must
      // not cache false beyond the synchronous publication below.
      assert.equal(layer.foldResolver.getFoldRangeForRow(0), null);
      assert.equal(mode.isFoldableAtRow(0), false);
    });
    await mode.atTransactionEnd();
    assert.deepEqual(layers(mode), [layer]);
    assert.equal(mode.getFoldableRanges().length, 1);
    assert.equal(mode.isFoldableAtRow(0), true);
    await expectFresh(buffer, mode);
  });

  it("translates rows when equal code-unit lengths have different end positions", async (t) => {
    const { buffer, mode } = await start("# pre\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const startIndex = tree.rootNode.startIndex;
    const startPosition = tree.rootNode.startPosition;
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    replace(buffer, "# pre", "\n#pre");

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    assert.equal(tree.rootNode.startIndex, startIndex);
    assert.deepEqual(layer.tree.rootNode.startPosition, {
      row: startPosition.row + 1,
      column: startPosition.column,
    });
    await mode.atTransactionEnd();
    await expectFresh(buffer, mode);
  });

  it("translates indices when identical end positions have different code-unit lengths", async (t) => {
    const { buffer, mode } = await start("##\n# before\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const startIndex = tree.rootNode.startIndex;
    const startPosition = tree.rootNode.startPosition;
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    replace(buffer, "##\n", "#\n");

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    assert.equal(layer.tree.rootNode.startIndex, startIndex - 1);
    assert.deepEqual(layer.tree.rootNode.startPosition, startPosition);
    await mode.atTransactionEnd();
    await expectFresh(buffer, mode);
  });

  it("preserves a preceding dirty child edit when skipping the later prefix edit", async (t) => {
    const { buffer, mode } = await start("prefix = 0\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    buffer.transact(() => {
      replace(buffer, "3", "4");
      replace(buffer, "prefix", "rename");
    });

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    await mode.atTransactionEnd();
    assert.deepEqual(layers(mode), [layer]);
    assert.equal(layer.treeIsDirty, false);
    assert.equal(layer.editedRange, null);
    assert.equal(layer.tree.rootNode.text, "4");
    await expectFresh(buffer, mode);
  });

  it("reconciles topology when an equal-extent prefix edit hides an injection", async (t) => {
    const { buffer, mode } = await start("pass; injected = 3\n");
    const [layer] = layers(mode);
    t.mock.method(layer, "handleTextChange");

    replace(buffer, "pass;", "#xxxx");
    await mode.atTransactionEnd();

    assert.equal(layer.handleTextChange.mock.callCount(), 0);
    assert.equal(layer.destroyed, true);
    assert.deepEqual(layers(mode), []);
    await expectFresh(buffer, mode);

    buffer.undo();
    await mode.atTransactionEnd();
    assert.equal(layers(mode).length, 1);
    await expectFresh(buffer, mode);
  });

  it("routes edits to custom content that precedes its owner node", async (t) => {
    point.content = () => ({
      startIndex: 0,
      endIndex: 6,
      startPosition: new Point(0, 0),
      endPosition: new Point(0, 6),
    });
    const { buffer, mode } = await start("prefix = 0\ninjected = 3\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    assert.deepEqual(layer.getCurrentRanges(), [new Range([0, 0], [0, 6])]);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    replace(buffer, "prefix", "rename");

    assert.equal(layer.handleTextChange.mock.callCount(), 1);
    treeRetained();
    await mode.atTransactionEnd();
  });

  it("keeps a combined parser unchanged after an equal-extent leading edit", async (t) => {
    point.combined = true;
    const { buffer, mode } = await start("prefix = 0\nfirst = 3\nsecond = 4\n");
    const [layer] = layers(mode);
    const tree = layer.tree;
    const ranges = layer.getCurrentRanges();
    assert.equal(ranges.length, 2);
    t.mock.method(layer, "handleTextChange");
    const treeRetained = retainTree(tree);

    replace(buffer, "prefix", "rename");
    await mode.atTransactionEnd();

    assert.equal(layer.handleTextChange.mock.callCount(), 0);
    treeRetained();
    assert.notEqual(layer.tree, tree);
    assert.equal(layer.getCurrentRanges(), ranges);
    await expectFresh(buffer, mode);
  });

  it("retains relevant edits while a child parse is suspended", async (t) => {
    const { buffer, mode } = await start("prefix = 0\ninjected = 3\n");
    const [layer] = layers(mode);
    mode.synchronousUpdates = false;
    const parseAsync = mode.parseAsync.bind(mode);
    let resume;
    let entered;
    const enteredPromise = new Promise((resolve) => (entered = resolve));
    const resumePromise = new Promise((resolve) => (resume = resolve));
    let suspended = false;
    let parsedSnapshot;
    t.mock.method(layer, "handleTextChange");
    t.mock.method(mode, "parseAsync", (language, oldTree, ranges, params) => {
      const result = parseAsync(language, oldTree, ranges, params);
      if (params.scopeName !== childGrammar.scopeName || suspended) return result;
      suspended = true;
      return Promise.resolve(result).then((tree) => {
        parsedSnapshot = tree;
        entered();
        return resumePromise.then(() => tree);
      });
    });

    replace(buffer, "3", "4");
    try {
      await enteredPromise;
      replace(buffer, "prefix", "rename");
      replace(buffer, "4", "5");
      assert.equal(layer.handleTextChange.mock.callCount(), 2);
      const capture = mode.document.capture(parsedSnapshot);
      assert.equal(capture.text.toString(), buffer.getText());
      assert.deepEqual(
        capture.edits.map((change) => change.newText.toString()),
        ["rename", "5"],
      );
      assert.equal(parsedSnapshot.rootNode.text, "4");
    } finally {
      resume();
    }
    await mode.atTransactionEnd();
    assert.deepEqual(layers(mode), [layer]);
    assert.equal(layer.tree.rootNode.text, "5");
    assert.equal(layer.tree.revision, buffer.getTextRevision());
    await expectFresh(buffer, mode);
  });
});
