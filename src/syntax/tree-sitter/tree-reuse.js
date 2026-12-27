"use strict";

const TreeSitterParser = require("./parser");
const { rangeToTreeSitterRangeSpec } = require("./parse-ranges");

// Advance parents before children. Only yield when a parse or an injection
// update is actually pending, so a synchronous edit can settle in the same turn.
function advanceUnchangedLayers(mode) {
  const revision = mode.buffer.getTextRevision();
  const layers = mode.getAllInjectionLayers().sort((a, b) => a.depth - b.depth);
  const advance = (index) => {
    for (; index < layers.length; index++) {
      if (mode.destroyed || revision !== mode.buffer.getTextRevision()) return;
      const layer = layers[index];
      if (layer.destroyed) continue;
      const adoption = layer.highlightAdoption;
      if (
        adoption?.revision === revision &&
        adoption.epoch === mode.getSyntaxRequestEpoch() &&
        adoption.pending
      )
        return adoption.pending.then(() => advance(index));
      if (layer.tree?.revision === revision) continue;
      if (layer.currentParsePromise) return layer.currentParsePromise.then(() => advance(index));
      const ranges = layer.currentParserRanges();
      const reused = layer.reuseUnchangedTree(ranges);
      if (reused) {
        const children = layer.adoptUnchangedTree(reused, ranges);
        if (children?.then) return children.then(() => advance(index + 1));
        continue;
      }
      const result = layer.update({ getRanges: () => ranges, rangesUnchanged: true });
      if (result?.then) return result.then(() => advance(index + 1));
    }
  };
  return advance(0);
}

function canAdoptUnchangedTree(layer, revision) {
  return (
    !layer.destroyed &&
    layer.tree &&
    layer.tree.revision !== revision &&
    layer.backgroundTree &&
    layer.backgroundTree.language === layer.language &&
    !layer.updating &&
    !layer.updateRequested &&
    !layer.injectionPopulationNeedsRetry &&
    !layer.injectionPopulationDrainPromise &&
    !layer.queryReloadPromise &&
    layer.marker?.parentLanguageLayer?.canHighlightRevision(revision)
  );
}

function currentParserRanges(layer) {
  return (layer.getCurrentRanges() ?? []).map((range) =>
    rangeToTreeSitterRangeSpec(range, layer.buffer),
  );
}

function reuseUnchangedTree(layer, ranges) {
  const { previous, text, revision, edits } = layer.languageMode.document.capture(
    layer.backgroundTree,
  );
  return (
    previous &&
    TreeSitterParser.reuseSnapshot(previous, text, {
      edits,
      revision,
      includedRanges: ranges,
    })
  );
}

function adoptUnchangedTree(layer, tree, ranges) {
  layer.languageMode.backgroundSnapshots.add(tree);
  layer.tree = layer.lastSyntaxTree = tree;
  layer.setBackgroundTree(tree);
  layer.treeIsDirty = false;
  layer.includedRangesAreCurrent = true;
  layer.lastIncludedRanges = ranges;
  layer.nodesToInvalidateOnChange.rebase();
  layer.foldNodesToInvalidateOnChange.rebase();
  layer.scopeResolver.reset();
  const editedRange = layer.editedRange;
  layer.editedRange = null;
  if (layer.hasInjectionDescendants())
    return layer._populateInjections(editedRange ?? layer.getExtent(), null);
  layer.markInjectionTopology();
}

module.exports = {
  advanceUnchangedLayers,
  canAdoptUnchangedTree,
  currentParserRanges,
  reuseUnchangedTree,
  adoptUnchangedTree,
};
