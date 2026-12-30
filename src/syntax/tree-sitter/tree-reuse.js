"use strict";

const TreeSitterParser = require("./parser");
const { rangeToTreeSitterRangeSpec } = require("./parse-ranges");
const REUSE_SLICE_MS = 1;

// Unless a callback explicitly depends only on its node, it may read the
// rest of the buffer. A complete negative scan rules it out as well.
const emptyCallbackScans = new WeakMap();

function recordEmptyCallbackScan(tree, version) {
  emptyCallbackScans.set(tree, version);
}

// A layer following an insertion moves even though none of its bytes changed.
// Check each intermediate extent so replacing and reinserting equal text, or
// touching either delimiter, never qualifies as a pure translation.
function untouchedInput(layer, tree, previous, before, after) {
  let { startIndex, endIndex } = before;
  if (layer.editedRange || layer.treeIsDirty) {
    const snapshot = layer.languageMode.document.capture(previous);
    if (!snapshot.previous || snapshot.revision !== tree.revision) return false;
    for (const edit of snapshot.edits) {
      if (edit.startIndex > endIndex) continue;
      if (edit.oldEndIndex >= startIndex) return false;
      const shift = edit.newEndIndex - edit.oldEndIndex;
      startIndex += shift;
      endIndex += shift;
    }
  }
  return startIndex === after.startIndex && endIndex === after.endIndex;
}

function retainsChildOwners(layer, tree, ranges) {
  const previous = layer.tree;
  if (
    !previous ||
    previous !== layer.backgroundTree ||
    previous !== layer.injectionTopologyTree ||
    layer.injectionTopologyVersion !== layer.injectionPointVersion ||
    layer.rootRangePolicyNeedsUpdate ||
    !canAdoptUnchangedTree(layer, tree.revision) ||
    layer.grammarGeneration !== layer.grammar.queryLoadGeneration ||
    layer.languageMode.hasExternalInjectionContent ||
    layer.languageMode.rootLanguageLayer.rootRangesRestricted ||
    layer.marker.combinedInjectionGroup ||
    layer.combinedInjectionGroups.size ||
    ranges.length !== 1 ||
    layer.lastIncludedRanges?.length !== 1
  )
    return false;
  // reuseSnapshot already verified the content and the new native ranges.
  if (!untouchedInput(layer, tree, previous, layer.lastIncludedRanges[0], ranges[0])) return false;
  if (emptyCallbackScans.get(previous) === layer.injectionPointVersion) {
    recordEmptyCallbackScan(tree, layer.injectionPointVersion);
    return true;
  }
  // The entire parent input has already been verified, including the
  // translation of its native range. Fixed, node-local content moves with
  // that input. Arbitrary language and grouping callbacks still run.
  return Object.values(layer.grammar.injectionPointsByType).every((points) =>
    points.every(
      (point) =>
        point.contentDependsOnlyOnNode === true &&
        typeof point.language === "string" &&
        !point.combined &&
        typeof point.languageScope !== "function",
    ),
  );
}

// A newer edit needs the root update to retry before the next input message.
// Waiting for the scheduled background turn can leave that input without a
// current root and force a full parse of its private copy.
async function yieldForReuse(mode, revision) {
  const { promise, resolve } = Promise.withResolvers();
  const wake = () => {
    if (mode.destroyed || mode.buffer.getTextRevision() !== revision) resolve();
  };
  mode.wakeLayerReuse = wake;
  try {
    await Promise.race([mode._yieldForInjectionReconcile(), promise]);
  } finally {
    if (mode.wakeLayerReuse === wake) mode.wakeLayerReuse = null;
  }
}

// A pass over existing markers can lose a race with the next edit. Remember
// its origin on this exact range set, since a queued owner update may replace
// the ranges while the layer is parsing.
function leafAdvance(layer, revision) {
  const { languageMode: mode, marker, injectionPoint } = layer;
  const root = mode.rootLanguageLayer;
  if (
    !mode.highlightRangeWaiters ||
    !marker ||
    marker.parentLanguageLayer !== root ||
    marker.combinedInjectionGroup ||
    !Number.isInteger(injectionPoint?.patternIndex) ||
    !injectionPoint.languageName ||
    !layer.lastIncludedRanges?.length ||
    !canAdoptUnchangedTree(layer, revision)
  )
    return;
  return {
    marker,
    tree: root.tree,
    version: root.injectionPointVersion,
    epoch: mode.getSyntaxRequestEpoch(),
  };
}

// The root is still waiting for this pass. Its next revision will discover
// edits to the owner, then revisit the remaining markers in depth order.
// Leave dirty flags and ranges intact. First parses, nested owners and
// independent requests still need ordinary parent reconciliation.
function canRetryWithNextRoot(layer, advance) {
  if (!advance) return false;
  const { languageMode: mode, marker } = layer;
  const root = mode.rootLanguageLayer;
  return (
    root?.updating &&
    root.tree === advance.tree &&
    root.tree.revision < mode.buffer.getTextRevision() &&
    root.injectionPointVersion === advance.version &&
    mode.getSyntaxRequestEpoch() === advance.epoch &&
    !root.rootRangesRestricted &&
    !mode.hasExternalInjectionContent &&
    marker === advance.marker &&
    marker.parentLanguageLayer === root &&
    root.childLayerMarkers.has(marker) &&
    !marker.isDestroyed() &&
    layer.tree != null &&
    layer.tree === layer.backgroundTree &&
    layer.grammarGeneration === layer.grammar.queryLoadGeneration &&
    !layer.hasInjectionDescendants() &&
    !layer.updateRequested &&
    !layer.pendingNodeRangeSet &&
    !layer.injectionPopulationNeedsRetry &&
    !layer.injectionPopulationDrainPromise &&
    !layer.queryReloadPromise
  );
}

// Advance parents before children. A worker can acknowledge the edit and
// service new input between slices. The ordinary settlement barrier still
// covers the whole walk and inline language modes retain synchronous updates.
function advanceUnchangedLayers(mode) {
  const revision = mode.buffer.getTextRevision();
  const layers = mode.getAllInjectionLayers().sort((a, b) => a.depth - b.depth);
  const budgeted = Boolean(mode.highlightRangeWaiters);
  let deadline = budgeted ? performance.now() + REUSE_SLICE_MS : Infinity;
  let progressed = false;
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
      if (budgeted && progressed && performance.now() >= deadline) {
        return yieldForReuse(mode, revision).then(() => {
          deadline = performance.now() + REUSE_SLICE_MS;
          progressed = false;
          return advance(index);
        });
      }
      progressed = true;
      const ranges = layer.currentParserRanges();
      const reused = layer.reuseUnchangedTree(ranges);
      if (reused) {
        const children = layer.adoptUnchangedTree(reused, ranges);
        if (children?.then) return children.then(() => advance(index + 1));
        continue;
      }
      // The marker ranges can have moved since the last native tree. A fresh
      // parse must also replace the cached coordinates used by later forks.
      const result = layer.update({
        leafAdvance: leafAdvance(layer, revision),
        getRanges: () => ranges,
        rangesUnchanged: layer.includedRangesAreCurrent && ranges === layer.lastIncludedRanges,
      });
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
  if (
    layer.includedRangesAreCurrent &&
    layer.lastIncludedRanges &&
    !layer.languageMode.hasExternalInjectionContent
  )
    return layer.lastIncludedRanges;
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
  const discover = layer.hasInjectionDescendants() && !retainsChildOwners(layer, tree, ranges);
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
  if (discover) return layer._populateInjections(editedRange ?? layer.getExtent(), null);
  layer.markInjectionTopology();
}

module.exports = {
  recordEmptyCallbackScan,
  advanceUnchangedLayers,
  canRetryWithNextRoot,
  canAdoptUnchangedTree,
  currentParserRanges,
  reuseUnchangedTree,
  adoptUnchangedTree,
};
