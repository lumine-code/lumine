"use strict";

const Point = require("../../../text/point");
const { withoutPredicateTextBudget } = require("../query/query-budget");

// At an injection boundary, indentation belongs to the language on the
// side being inspected. Layers without an indent query defer to their parent.
function layerAt(mode, point, boundary) {
  return mode.controllingLayerAtPoint(point, (layer) => {
    if (!layer.queries.indentsQuery) return false;
    return (
      layer.containsPoint(point, true) ||
      layer.getCurrentRanges()?.some((range) => range[boundary].compare(point) === 0)
    );
  });
}

function comparisonLayer(mode, buffer, row) {
  // After Enter the new row may not yet be covered by the injection.
  return layerAt(mode, new Point(row, buffer.lineLengthForRow(row)), "end");
}

function currentLayer(mode, row, content) {
  const column = content.start === content.end ? 0 : content.start - content.lineStart;
  return layerAt(mode, new Point(row, column), "start");
}

function parseTree(mode, layer, options) {
  return withoutPredicateTextBudget(() =>
    layer.getOrParseTree({
      bounded: !options.forceTreeParse && mode.useAsyncParsing && mode.useAsyncIndent,
    }),
  );
}

function comparisonTree(mode, layer, options) {
  if (options.tree && options.controllingLayer === layer) return options.tree;
  if (options.treeForLayer) return options.treeForLayer(layer);
  if (layer.treeIsDirty && !options.forceTreeParse && mode.shouldUseAsyncIndent()) return null;
  return parseTree(mode, layer, options);
}

// The second query can cross into another language. It may never run on
// the comparison layer's tree in that case.
function currentTree(mode, layer, options) {
  return options.treeForLayer ? options.treeForLayer(layer) : parseTree(mode, layer, options);
}

module.exports = { comparisonLayer, currentLayer, comparisonTree, currentTree };
