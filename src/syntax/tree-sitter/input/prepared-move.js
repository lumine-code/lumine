"use strict";

const { sameRanges } = require("../parse-ranges");
const Parser = require("../parser");
const { MAX_MOVE_RANGES, wholeLineMoves } = require("./pending-move");

function discard(mode) {
  if (!mode?.preparedMove) return;
  clearTimeout(mode.preparedMove.timeout);
  mode.preparedMove = null;
}

// A small line move usually needs no indentation repair. Keep just the
// immutable parse results until the immediately following edit. If the
// client cancels after receiving its answer there may never be an edit.
function remember(mode, draft) {
  discard(mode);
  const root = draft?.rootLanguageLayer;
  const changes = draft?.document?.batches.at(-1)?.changes;
  // Large single roots already coalesce live work and replay pending
  // journals. Finishing each intermediate tree early can trigger a full
  // round of highlighting between consecutive moves.
  if (mode.isLargeBuffer() && !mode.rootLanguageLayer?.childLayerMarkers.size) return;
  if (
    !root ||
    !draft.indentationOnly ||
    draft.publicationPending ||
    draft.lastTransactionParseError ||
    draft.hasExternalInjectionContent ||
    mode.hasExternalInjectionContent ||
    mode.grammar !== draft.grammar ||
    mode.rootLanguageLayer?.rootRangesRestricted ||
    root.rootRangesRestricted ||
    root.childLayerMarkers.size > 8 ||
    changes?.length !== 2 ||
    !wholeLineMoves(changes)
  )
    return;
  const text = draft.buffer.getTextSnapshot();
  const trees = [];
  for (const layer of [root, ...Array.from(root.childLayerMarkers, (m) => m.languageLayer)]) {
    const tree = layer?.backgroundTree;
    if (
      !tree ||
      layer.destroyed ||
      layer.treeIsDirty ||
      layer.lastIncludedRanges?.length > MAX_MOVE_RANGES ||
      layer.grammarGeneration !== layer.grammar.queryLoadGeneration ||
      tree.revision !== draft.buffer.getTextRevision() ||
      tree.rootNode.hasError ||
      Parser.sourceForTree(tree) !== text
    ) {
      if (layer === root) return;
      continue;
    }
    trees.push({
      tree,
      grammar: layer.grammar,
      generation: layer.grammarGeneration,
      depth: layer.depth,
    });
  }
  mode.preparedMove = {
    epoch: mode.getSyntaxRequestEpoch(),
    before: mode.buffer.getTextRevision(),
    text,
    trees,
    timeout: setTimeout(discard, 1000, mode),
  };
  mode.preparedMove.timeout.unref?.();
}

// The draft journal and the physical edit can use opposite splice orders.
// Validate the exact final UTF-16 snapshot once. Each live layer discovers
// its own parser ranges and keeps its normal publication and invalidation.
function claim(mode, layer, capture, ranges) {
  const move = mode.preparedMove;
  if (!move || !layer || capture.revision === move.before) return;
  const { previous, revision, text } = capture;
  if (
    move.epoch !== mode.getSyntaxRequestEpoch() ||
    !mode.document.isCurrent(capture) ||
    !previous ||
    ranges?.length > MAX_MOVE_RANGES ||
    previous.rootNode.hasError ||
    !wholeLineMoves(capture.edits) ||
    revision !== move.before + 2 ||
    layer.rootRangesRestricted ||
    mode.hasExternalInjectionContent
  ) {
    discard(mode);
    return;
  }
  if (move.verified !== text) {
    if (layer.depth !== 0 || !move.text.equals(text)) {
      discard(mode);
      return;
    }
    move.verified = text;
  }
  const index = move.trees.findIndex(
    ({ tree, grammar, generation, depth }) =>
      layer.depth === depth &&
      layer.grammar === grammar &&
      generation === grammar.queryLoadGeneration &&
      tree.language === previous.language &&
      sameRanges(tree.getIncludedRanges(), ranges),
  );
  if (index < 0) {
    if (layer.depth === 0) discard(mode);
    return;
  }
  const [{ tree }] = move.trees.splice(index, 1);
  if (!move.trees.length) discard(mode);
  return tree;
}

module.exports = { remember, claim, discard };
