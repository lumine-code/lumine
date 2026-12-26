const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { Point } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  createInjectionGrammars,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
let jsGrammar, htmlGrammar;
beforeEach(async () => {
  ({ jsGrammar, htmlGrammar } = await createInjectionGrammars(createGrammar));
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
      assert.deepEqual(
        [node.text, node.startIndex, node.endIndex, node.startPosition, node.endPosition],
        expected,
      );
      assert.equal(node.hasChanges, false);
    };
  }
  async function startTemplateLanguageMode(text) {
    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    buffer.setText(text);
    const languageMode = attachLanguageMode(buffer, jsGrammar);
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
    return layer.currentRangesLayer.getMarkers().sort((a, b) => a.getRange().compare(b.getRange()));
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
    assert.deepEqual(htmlLayer.tree.rootNode.startPosition, {
      row: rootStartPosition.row + 1,
      column: rootStartPosition.column,
    });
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
    const languageMode = await startTemplateLanguageMode("const value = html `<b>${name}</b>`;");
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
    assert.deepEqual(sortedRangeMarkers(htmlLayer), originalMarkers);
    assert.deepEqual(rangeSnapshot(htmlLayer), [
      rangesBefore[0],
      {
        start: [rangesBefore[1].start[0], rangesBefore[1].start[1] + delta],
        end: [rangesBefore[1].end[0], rangesBefore[1].end[1] + delta],
      },
    ]);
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
