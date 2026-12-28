"use strict";

const { sameRanges } = require("../parse-ranges");
const MAX_MOVE_RANGES = 128;
const MAX_MOVE_EDITS = 32;
const MAX_MOVE_LAYERS = 32;

// An intact line transfer has one deletion and one insertion of equal
// length. This is a scheduling hint only. The parser still receives every
// physical UTF-16 edit and discovers the draft's syntax independently.
function wholeLineMoves(edits) {
  if (!edits.length || edits.length > MAX_MOVE_EDITS || edits.length % 2 !== 0) return false;
  let units = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (
      (edit.startPosition ?? edit.oldRange?.start)?.column !== 0 ||
      (edit.oldEndPosition ?? edit.oldRange?.end)?.column !== 0 ||
      (edit.newEndPosition ?? edit.newRange?.end)?.column !== 0 ||
      (edit.startIndex !== edit.oldEndIndex && edit.startIndex !== edit.newEndIndex)
    )
      return false;
    const delta = edit.newEndIndex - edit.oldEndIndex;
    if (!delta || (i % 2 && delta !== edits[i - 1].oldEndIndex - edits[i - 1].newEndIndex))
      return false;
    units += Math.abs(delta);
  }
  return units <= 64 * 1024;
}

// When a held key overtakes the live parser, an earlier clean root and its
// exact journal can seed a fresh private parse. Rebase normally after an
// indentation repair, an incomplete journal or a change in language owners.
function pendingMoveInput({ mode, epoch, source, draftRevision }, changes) {
  const root = mode.rootLanguageLayer;
  const previous = root?.backgroundTree;
  if (
    !previous ||
    root.backgroundHasErrors !== false ||
    mode.lastTransactionParseError ||
    root.rootRangesRestricted ||
    root.childLayerMarkers.size > MAX_MOVE_LAYERS ||
    mode.grammarRegistry.rootLanguageRangesByBuffer.has(mode.buffer) ||
    mode.getSyntaxRequestEpoch() !== epoch ||
    root.grammarGeneration !== root.grammar.queryLoadGeneration ||
    changes?.length !== 2 ||
    !wholeLineMoves(changes)
  )
    return null;
  // Match the indentation-only snapshot. Annotations such as TODO have
  // no indentation rules or injections and need no warm parent parse.
  for (const marker of root.childLayerMarkers) {
    const layer = marker.languageLayer;
    if (!layer || layer.destroyed || mode.grammarCanAffectIndentation(layer.grammar)) return null;
  }
  const live = mode.document.capture(previous);
  if (live.text !== source || live.previous !== previous || !wholeLineMoves(live.edits))
    return null;
  return {
    grammar: root.grammar,
    generation: root.grammarGeneration,
    draftRevision,
    previous,
    edits: live.edits,
  };
}

function captureMoveInput(mode, layer) {
  const seed = mode.initialMoveInput;
  mode.initialMoveInput = null;
  if (
    !mode.indentationOnly ||
    layer.grammar !== seed.grammar ||
    layer.grammar.queryLoadGeneration !== seed.generation ||
    layer.grammar.getLanguageSync() !== seed.previous.language ||
    layer.rootRangesRestricted
  )
    return null;
  const draft = mode.document.capture({ revision: seed.draftRevision });
  if (!draft.previous || !wholeLineMoves(draft.edits)) return null;
  return {
    ...draft,
    previous: seed.previous,
    edits: Object.freeze([...seed.edits, ...draft.edits]),
  };
}

// A temporarily misplaced line can leave a large combined child in error.
// The parser cannot safely resume from an errored tree after a slice expires.
// Retain the last clean base only for short transfers inside one parser range.
function withinIncludedRange(ranges, edits) {
  return ranges.some(({ startIndex, endIndex }) => {
    let end = endIndex;
    for (const edit of edits) {
      if (edit.startIndex <= startIndex || edit.oldEndIndex >= end) return false;
      end += edit.newEndIndex - edit.oldEndIndex;
    }
    return true;
  });
}

function moveCheckpoint(layer, tree) {
  const { languageMode: mode, backgroundTree, grammar } = layer;
  if (
    mode.indentationOnly ||
    !layer.marker?.combinedInjectionGroup ||
    !mode.isLargeBuffer() ||
    layer.lastIncludedRanges?.length > MAX_MOVE_RANGES ||
    mode.hasExternalInjectionContent ||
    mode.rootLanguageLayer.rootRangesRestricted ||
    layer.grammarGeneration !== grammar.queryLoadGeneration ||
    !tree.rootNode.hasError
  )
    return null;
  // Only bridge one broken publication. A sustained syntax error must
  // not pay for a second, unsuccessful recovery at every key repeat.
  const previous = backgroundTree;
  if (
    previous.rootNode.hasError ||
    tree.language !== previous.language ||
    tree.revision - previous.revision > MAX_MOVE_EDITS
  )
    return null;
  const { edits } = mode.document.capture(previous);
  if (!wholeLineMoves(edits)) return null;
  const ranges = previous.getIncludedRanges();
  if (
    ranges.length > MAX_MOVE_RANGES ||
    !sameRanges(ranges, tree.getIncludedRanges()) ||
    !withinIncludedRange(ranges, edits)
  )
    return null;
  return {
    epoch: mode.getSyntaxRequestEpoch(),
    generation: grammar.queryLoadGeneration,
    previous,
    edits,
  };
}

// A private draft owns its own revision numbers. Its copied current tree
// has exactly the source at the end of the checkpoint's live journal.
function recoverCombinedMove(layer, capture, ranges) {
  const { languageMode: mode, moveCheckpoint: base } = layer;
  if (
    !base ||
    !ranges?.length ||
    ranges.length > MAX_MOVE_RANGES ||
    !layer.marker?.combinedInjectionGroup ||
    !capture.previous ||
    capture.previous !== layer.backgroundTree ||
    capture.previous.language !== base.previous.language ||
    base.epoch !== mode.getSyntaxRequestEpoch() ||
    layer.grammar.queryLoadGeneration !== base.generation ||
    mode.hasExternalInjectionContent ||
    mode.rootLanguageLayer.rootRangesRestricted ||
    !wholeLineMoves(capture.edits)
  )
    return null;
  const edits = [...base.edits, ...capture.edits];
  if (
    !wholeLineMoves(edits) ||
    !sameRanges(base.previous.getIncludedRanges(), ranges) ||
    !withinIncludedRange(ranges, edits)
  )
    return null;
  return { ...capture, previous: base.previous, edits: Object.freeze(edits) };
}

module.exports = {
  MAX_MOVE_RANGES,
  wholeLineMoves,
  pendingMoveInput,
  captureMoveInput,
  moveCheckpoint,
  recoverCombinedMove,
};
