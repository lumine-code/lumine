const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { Point, Range } = TextBuffer;

describe("Root language ranges", () => {
  let registry, buffers, grammars, registrations;
  const scope = "source.test.root-ranges";

  function grammar(packageName = "language-javascript", fileName = "javascript", options = {}) {
    const file = require.resolve(`${packageName}/grammars/${fileName}.json`);
    const config = CSON.readFileSync(file);
    const result = new TreeSitterGrammar(registry, file, {
      ...config,
      scopeName: options.scopeName || scope,
      injectionNames: [options.alias || "root-ranges-test"],
      treeSitter: { ...config.treeSitter, ...options.treeSitter },
    });
    grammars.push(result);
    registrations.push(registry.addGrammar(result));
    return result;
  }

  function bodyRanges(buffer) {
    if (!buffer.lineForRow(0).startsWith("%%")) return null;
    if (buffer.getLastRow() === 0) return [];
    return [new Range(new Point(1, 0), buffer.getEndPosition())];
  }

  async function mode(text, provider = bodyRanges, rootGrammar = grammar()) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    if (provider) registry.setRootLanguageRanges(buffer, provider);
    registry.assignLanguageMode(buffer, rootGrammar.scopeName);
    const languageMode = buffer.getLanguageMode();
    await languageMode.ready;
    await languageMode.atGrammarSettlement();
    return { buffer, languageMode, rootGrammar };
  }

  beforeEach(() => {
    registry = new GrammarRegistry({ config: lumine.config });
    buffers = [];
    grammars = [];
    registrations = [];
  });

  afterEach(() => {
    for (const buffer of buffers) buffer.destroy();
    for (const registration of registrations) registration.dispose();
    for (const entry of grammars) entry.deactivate();
    registry.clear();
  });

  it("excludes a header from the tree, scopes, and language membership", async () => {
    const { languageMode } = await mode("%%time\r\nconst alpha = 1;\r\n");
    assert.equal(languageMode.tree.rootNode.hasError, false);
    assert.deepEqual(languageMode.tree.rootNode.startPosition, { row: 1, column: 0 });
    assert.deepEqual(languageMode.languageLayersAtPoint(new Point(0, 2), { exact: true }), []);
    assert.ok(!languageMode.scopeDescriptorForPosition(new Point(0, 2)).scopes.includes(scope));
    assert.ok(languageMode.scopeDescriptorForPosition(new Point(1, 8)).scopes.includes(scope));
    assert.equal(languageMode.getSyntaxNodeAtPosition(new Point(0, 2)), null);
  });

  for (const source of ["%%time", "%%time\n"]) {
    it(`parses an empty body at EOF (${JSON.stringify(source)})`, async () => {
      const { buffer, languageMode } = await mode(source);
      assert.equal(languageMode.tree.rootNode.hasError, false);
      assert.equal(languageMode.tree.rootNode.namedChildCount, 0);
      assert.equal(languageMode.tree.rootNode.startIndex, buffer.getLength());
      assert.equal(languageMode.tree.rootNode.endIndex, buffer.getLength());
    });
  }

  it("retains the null-policy fast path", async () => {
    const { languageMode } = await mode("const alpha = 1;", () => null);
    assert.equal(languageMode.rootLanguageLayer.rootRangeSet, null);
    assert.equal(languageMode.rootLanguageLayer.currentRangesLayer.getMarkerCount(), 0);
    assert.ok(languageMode.scopeDescriptorForPosition(new Point(0, 8)).scopes.includes(scope));
  });

  it("invalidates semantic snapshot tokens when root ranges change at the same text revision", async () => {
    const { buffer, languageMode } = await mode("ignore();\nconst alpha = 1;\n", null);
    const token = buffer.getSyntaxSnapshotToken();
    const revision = buffer.getTextRevision();
    const registration = registry.setRootLanguageRanges(buffer, () => [
      new Range([1, 0], buffer.getEndPosition()),
    ]);
    registrations.push(registration);
    await languageMode.atGrammarSettlement();

    assert.equal(buffer.getTextRevision(), revision);
    assert.equal(languageMode.tree.rootNode.startPosition.row, 1);
    assert.notEqual(buffer.getSyntaxSnapshotToken(), token);
  });

  it("does not reparse when a newly installed or disposed provider is effectively unrestricted", async (t) => {
    const { buffer, languageMode } = await mode("const alpha = 1;", null);
    const tree = languageMode.tree;
    const parse = t.mock.method(languageMode, "parseAsync");
    const registration = registry.setRootLanguageRanges(buffer, () => null);
    registration.dispose();
    assert.equal(parse.mock.callCount(), 0);
    assert.equal(languageMode.tree, tree);
  });

  it("reuses the mode, old tree, root adapter, and marker across body and EOF edits", async (t) => {
    const { buffer, languageMode } = await mode("%%time\nconst alpha = 1;\n");
    const layer = languageMode.rootLanguageLayer;
    const adapter = layer.rootRangeSet;
    const version = adapter.version;
    const marker = layer.currentRangesLayer.getMarkers()[0];
    const parse = t.mock.method(languageMode, "parseAsync");
    const invalidations = [];
    const emitRangeUpdate = languageMode.emitRangeUpdate.bind(languageMode);
    t.mock.method(languageMode, "emitRangeUpdate", (range) => {
      invalidations.push(range);
      emitRangeUpdate(range);
    });
    buffer.setTextInRange(
      [
        [1, 14],
        [1, 15],
      ],
      "2",
    );
    await languageMode.atTransactionEnd();
    buffer.append("const beta = 3;\n");
    await languageMode.atTransactionEnd();
    assert.equal(buffer.getLanguageMode(), languageMode);
    assert.equal(layer.rootRangeSet, adapter);
    assert.equal(adapter.version, version);
    assert.equal(layer.currentRangesLayer.getMarkers()[0], marker);
    assert.equal(
      globalThis.callArgs(parse).every((args) => args[1] !== null),
      true,
    );
    assert.equal(languageMode.tree.rootNode.hasError, false);
    assert.equal(
      invalidations.every((range) => range.start.row > 0),
      true,
    );
  });

  it("evaluates dynamic ranges on edits without replacing the provider", async () => {
    const { buffer, languageMode } = await mode("const alpha = 1;\n");
    buffer.insert(new Point(0, 0), "%%time\n");
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.tree.rootNode.startPosition.row, 1);
    assert.equal(languageMode.tree.rootNode.hasError, false);
    buffer.setTextInRange(
      [
        [0, 0],
        [1, 0],
      ],
      "",
    );
    await languageMode.atTransactionEnd();
    assert.equal(buffer.getLanguageMode(), languageMode);
    assert.equal(languageMode.tree.rootNode.startPosition.row, 0);
    assert.equal(languageMode.rootLanguageLayer.rootRangesRestricted, false);
    assert.equal(languageMode.rootLanguageLayer.currentRangesLayer.getMarkerCount(), 0);
  });

  it("limits the synchronous tree used by autoindent inside a transaction", async () => {
    const rootGrammar = grammar();
    await rootGrammar.setQueryForTest("indentsQuery", '"{" @indent\n"}" @dedent');
    const { buffer, languageMode } = await mode(
      "%%time\nfunction alpha() {\n}\n",
      bodyRanges,
      rootGrammar,
    );
    buffer.transact(() => {
      buffer.insert(new Point(2, 0), "const beta = 1;\n");
      const tree = languageMode.rootLanguageLayer.getOrParseTree();
      assert.equal(tree.rootNode.startPosition.row, 1);
      assert.equal(tree.rootNode.hasError, false);
      assert.equal(languageMode.suggestedIndentForBufferRow(2, 2), 1);
    });
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.tree.rootNode.hasError, false);
  });

  it("restores full parsing on disposal and ignores disposal of a replaced policy", async () => {
    const { buffer, languageMode } = await mode("// header\nconst alpha = 1;", null);
    // Exercise the initial/background path; warm document updates are synchronous.
    languageMode.synchronousUpdates = false;
    const first = registry.setRootLanguageRanges(buffer, (source) => [
      new Range(new Point(1, 0), source.getEndPosition()),
    ]);
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.tree.rootNode.descendantsOfType("comment").length, 0);
    const second = registry.setRootLanguageRanges(buffer, () => []);
    await languageMode.atTransactionEnd();
    first.dispose();
    assert.equal(languageMode.tree.rootNode.namedChildCount, 0);
    second.dispose();
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.tree.rootNode.descendantsOfType("comment").length, 1);
    assert.equal(languageMode.rootLanguageLayer.rootRangesRestricted, false);
  });

  it("follows grammar replacement and releases its provider when the buffer dies", async () => {
    const { buffer, languageMode } = await mode("%%time\nconst alpha = 1;");
    grammar();
    const replacement = buffer.getLanguageMode();
    assert.notEqual(replacement, languageMode);
    await replacement.ready;
    assert.equal(replacement.tree.rootNode.hasError, false);
    assert.equal(replacement.tree.rootNode.startPosition.row, 1);
    assert.equal(registry.serialize().rootLanguageRanges, undefined);
    buffer.destroy();
    assert.equal(registry.rootLanguageRangesByBuffer.get(buffer), undefined);
  });

  it("adopts a policy replacement while an earlier parse is suspended", async (t) => {
    const { buffer, languageMode } = await mode("// header\nconst alpha = 1;", null);
    languageMode.synchronousUpdates = false;
    const originalParse = languageMode.parseAsync.bind(languageMode);
    let resume;
    let suspended = false;
    t.mock.method(languageMode, "parseAsync", (...args) => {
      const tree = originalParse(...args);
      if (suspended) return tree;
      suspended = true;
      return new Promise((resolve) => {
        resume = () => resolve(tree);
      });
    });
    registry.setRootLanguageRanges(buffer, (source) => [
      new Range(new Point(1, 0), source.getEndPosition()),
    ]);
    registry.setRootLanguageRanges(buffer, () => []);
    resume();
    const transaction = await languageMode.atTransactionEnd();
    assert.equal(transaction.parseError, null);
    assert.equal(languageMode.tree.rootNode.namedChildCount, 0);
    assert.equal(languageMode.tree.rootNode.startIndex, buffer.getLength());
  });

  it("limits a Python root parser without modifying source", async () => {
    const rootGrammar = grammar("language-python", "python", {
      treeSitter: {
        highlightsQuery: [],
        foldsQuery: [],
        indentsQuery: [],
        tagsQuery: [],
        localsQuery: [],
      },
    });
    const source = "%%time\nvalue = 1\n";
    const { buffer, languageMode } = await mode(source, bodyRanges, rootGrammar);
    assert.equal(languageMode.tree.rootNode.hasError, false);
    assert.equal(languageMode.tree.rootNode.startPosition.row, 1);
    assert.equal(buffer.getText(), source);
    buffer.append("next_value = 2\n");
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.tree.rootNode.hasError, false);
  });

  it("keeps child injections and their whitespace inside disjoint root ranges", async () => {
    const rootGrammar = grammar();
    grammar("language-html", "html", { scopeName: "text.test.root-ranges", alias: "range-html" });
    rootGrammar.addInjectionPoint({
      type: "program",
      language: () => "range-html",
      content: (_node) => ({
        startIndex: 0,
        endIndex: Infinity,
        startPosition: Point.ZERO,
        endPosition: Point.INFINITY,
        childCount: 0,
      }),
      includeChildren: true,
      includeAdjacentWhitespace: true,
      newlinesBetween: true,
    });
    const { languageMode } = await mode(
      "// header\nconst alpha = 1;\n   \nconst beta = 2;\n",
      () => [new Range([1, 0], [2, 0]), new Range([3, 0], [4, 0])],
      rootGrammar,
    );
    const [child] = languageMode.getAllInjectionLayers();
    assert.notEqual(child, undefined);
    assert.deepEqual(
      child.getCurrentRanges().map((range) => range.start.row),
      [1, 3],
    );
    assert.equal(child.containsPoint(new Point(0, 2)), false);
    assert.equal(child.containsPoint(new Point(2, 1)), false);
  });

  it("reuses combined child layers when ordinary edits keep the root policy unchanged", async () => {
    const rootGrammar = grammar();
    grammar("language-html", "html", { scopeName: "text.test.root-ranges", alias: "range-html" });
    rootGrammar.addInjectionPoint({
      type: "template_string",
      language: () => "range-html",
      content: (node) => node.namedChildren,
      includeChildren: true,
      combined: true,
    });
    const { buffer, languageMode } = await mode(
      "%%time\nconst first = `<a>one</a>`;\nconst second = `<b>two</b>`;\n",
      bodyRanges,
      rootGrammar,
    );
    const [child] = languageMode.getAllInjectionLayers();
    const rootAdapter = languageMode.rootLanguageLayer.rootRangeSet;
    buffer.setTextInRange(
      [
        [1, 18],
        [1, 21],
      ],
      "new",
    );
    await languageMode.atTransactionEnd();
    assert.equal(languageMode.getAllInjectionLayers()[0], child);
    assert.equal(languageMode.rootLanguageLayer.rootRangeSet, rootAdapter);
    assert.equal(child.tree.rootNode.hasError, false);
  });
});
