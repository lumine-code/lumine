const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { Range } = TextBuffer;
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");

describe("Tree-sitter complete child-row exclusions", () => {
  let registry, root, child, buffer;
  function grammar(scopeName, injectionNames) {
    const file = require.resolve("language-python/grammars/python.json");
    const config = CSON.readFileSync(file);
    const value = new TreeSitterGrammar(registry, file, {
      ...config,
      scopeName,
      injectionNames,
      treeSitter: { grammar: config.treeSitter.grammar },
    });
    registry.addGrammar(value);
    return value;
  }
  beforeEach(() => {
    registry = new GrammarRegistry({ config: lumine.config });
    root = grammar("source.row-root", []);
    child = grammar("source.row-child", ["row-python"]);
  });
  afterEach(() => {
    buffer?.destroy();
    root.deactivate();
    child.deactivate();
    registry.clear();
  });
  const spec = (range, target) => ({
    startIndex: target.characterIndexForPosition(range.start),
    endIndex: target.characterIndexForPosition(range.end),
    startPosition: range.start,
    endPosition: range.end,
  });
  async function start(text, holes, bounds, options = {}) {
    buffer = new TextBuffer({ text });
    root.addInjectionPoint({
      type: "module",
      language: () => "row-python",
      excludeChildrenLines: true,
      content(_node, target) {
        const children = holes(target).map((range) => spec(range, target));
        return {
          ...spec(bounds?.(target) || target.getRange(), target),
          childCount: children.length,
          child: (index) => children[index],
        };
      },
      ...options,
    });
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar: root,
      grammars: registry,
      config: lumine.config,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    await mode.atGrammarSettlement();
    return mode;
  }
  const contents = (layer) => layer.getCurrentRanges().map((range) => buffer.getTextInRange(range));

  it("removes dangling magic RHS rows, merges overlapping rows and retains following Python", async () => {
    const mode = await start(
      "before = (\r\n  1\r\n)\r\ncwd = %pwd; other = !dir\r\nafter = 2\r\n",
      () => [new Range([3, 6], [3, 10]), new Range([3, 20], [3, 24])],
    );
    const layer = mode.getAllInjectionLayers()[0];
    assert.deepEqual(contents(layer), ["before = (\r\n  1\r\n)\r\n", "after = 2\r\n"]);
    assert.equal(layer.tree.rootNode.hasError, false);
    assert.deepEqual(
      layer.tree.rootNode
        .descendantsOfType("assignment")
        .map((node) => node.childForFieldName("left").text),
      ["before", "after"],
    );
  });

  for (const endings of [
    ["\n", "\n"],
    ["\r\n", "\r\n"],
    ["\n", "\r\n"],
    ["\r\n", "\n"],
  ]) {
    it(`preserves newline geometry between disjoint ranges with ${JSON.stringify(endings)}`, async () => {
      const text = `before = "🦉"${endings[0]}# skipped 🦉${endings[1]}after = 2\n`;
      const mode = await start(text, () => [new Range([1, 0], [1, 12])], null, {
        newlinesBetween: true,
      });
      const layer = mode.getAllInjectionLayers()[0];
      assert.deepEqual(contents(layer), [`before = "🦉"${endings[0]}`, `${endings[1]}after = 2\n`]);
      for (const range of layer.tree.getIncludedRanges()) {
        for (const endpoint of ["start", "end"]) {
          const prefix = text.slice(0, range[`${endpoint}Index`]);
          const rows = prefix.split("\n");
          assert.deepEqual(range[`${endpoint}Position`], {
            row: rows.length - 1,
            column: rows.at(-1).length,
          });
        }
      }
      assert.equal(layer.tree.rootNode.hasError, false);
      assert.deepEqual(
        layer.tree.rootNode
          .descendantsOfType("assignment")
          .map((node) => node.childForFieldName("left").text),
        ["before", "after"],
      );
    });
  }

  it("does not duplicate a CR already included by the preceding content node", async () => {
    const text = "before = 1\r\nafter = 2\r\n";
    const lfIndex = text.indexOf("\n");
    const mode = await start(text, () => [], null, {
      newlinesBetween: true,
      includeChildren: true,
      content: () => [
        {
          startIndex: 0,
          startPosition: { row: 0, column: 0 },
          endIndex: lfIndex,
          endPosition: { row: 0, column: lfIndex },
        },
        {
          startIndex: lfIndex + 1,
          startPosition: { row: 1, column: 0 },
          endIndex: text.length,
          endPosition: { row: 2, column: 0 },
        },
      ],
    });
    const layer = mode.getAllInjectionLayers()[0];
    assert.deepEqual(contents(layer), [text]);
    assert.equal(layer.tree.rootNode.hasError, false);
  });

  it("advances an untouched injection whose end lies between CR and LF", async () => {
    const text = "value = 1\r\noutside = 2\r\n";
    const endIndex = text.indexOf("\n");
    const mode = await start(text, () => [], null, {
      type: "assignment",
      language: (node) => (node.startPosition.row === 0 ? "row-python" : null),
      includeChildren: true,
      content: () => ({
        startIndex: 0,
        startPosition: { row: 0, column: 0 },
        endIndex,
        endPosition: { row: 0, column: endIndex },
      }),
    });
    const layer = mode.getAllInjectionLayers()[0];
    const previous = layer.tree;
    buffer.setTextInRange(
      [
        [1, 10],
        [1, 11],
      ],
      "3",
    );
    await mode.atGrammarSettlement();
    assert.equal(mode.lastTransactionParseError, null);
    assert.equal(layer.tree.revision, buffer.getTextRevision());
    assert.equal(layer.tree.getIncludedRanges()[0].endIndex, endIndex);
    assert.equal(layer.tree.getIncludedRanges()[0].endPosition.column, endIndex);
    assert.equal(previous.rootNode.text, "value = 1\r");
  });

  it("clips exclusions to the content body and EOF without consuming the next row", async () => {
    const mode = await start(
      "prefix keep\nfirst\nsecond\nlast",
      () => [new Range([0, 9], [2, 0]), new Range([3, 2], [3, 4])],
      () => new Range([0, 7], [3, 4]),
    );
    assert.deepEqual(contents(mode.getAllInjectionLayers()[0]), ["second\n"]);
  });

  it("ignores the row option when children are included and retains root policy identity", async () => {
    const mode = await start("value = 1\n", () => [new Range([0, 8], [0, 9])], null, {
      includeChildren: true,
      combined: true,
    });
    const policy = registry.setRootLanguageRanges(buffer, (target) => [target.getRange()]);
    await mode.atGrammarSettlement();
    const rangeSet = mode.rootLanguageLayer.rootRangeSet;
    const layer = mode.getAllInjectionLayers()[0];
    assert.deepEqual(contents(layer), ["value = 1\n"]);
    buffer.setTextInRange(
      [
        [0, 8],
        [0, 9],
      ],
      "22",
    );
    await mode.atTransactionEnd();
    await mode.atGrammarSettlement();
    assert.equal(mode.rootLanguageLayer.rootRangeSet, rangeSet);
    assert.equal(mode.getAllInjectionLayers()[0], layer);
    assert.deepEqual(contents(layer), ["value = 22\n"]);
    policy.dispose();
  });

  it("loads the new boolean from a static query without changing ordinary content", async () => {
    await root.setQueryForTest(
      "injectionsQuery",
      '((module) @injection.owner @injection.content (#set! injection.language "row-python") (#set! injection.include-children) (#set! injection.exclude-children-lines))',
    );
    buffer = new TextBuffer({ text: "value = 1\n" });
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar: root,
      grammars: registry,
      config: lumine.config,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    await mode.atGrammarSettlement();
    const layer = mode.getAllInjectionLayers()[0];
    assert.equal(layer.injectionPoint.excludeChildrenLines, true);
    assert.deepEqual(contents(layer), ["value = 1\n"]);
  });
});
