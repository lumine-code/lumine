"use strict";

const { sameRanges } = require("../parse-ranges");
const MAX_MOVE_RANGES = 128;
const MAX_MOVE_EDITS = 32;
// A held key can produce a transfer and an indentation repair per step.
// Keep at most 32 such steps, below the parser's bulk edit cutoff.
const MAX_ROOT_MOVE_EDITS = 96;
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

function movesDown([first, second]) {
  // The buffer can publish an insertion followed by a deletion. A private
  // draft can report the same transfer in the opposite order.
  return first.startIndex === first.oldEndIndex
    ? first.startIndex > second.startIndex
    : first.startIndex < second.startIndex;
}

// When a held key overtakes the live parser, an earlier clean root and its
// exact journal can seed a fresh private parse. Leading whitespace is part
// of a transfer only in the same transaction. An independent edit, a missing
// batch or a change in language owners must still wait for a fresh baseline.
function pendingMoveInput({ mode, epoch, source, draftRevision }, changes) {
  const root = mode.rootLanguageLayer;
  const current = root?.backgroundTree;
  const checkpoint = root?.backgroundHasErrors ? root.moveCheckpoint : null;
  const previous = checkpoint?.previous ?? current;
  if (
    !previous ||
    !current ||
    (root.backgroundHasErrors !== false &&
      (!checkpoint ||
        checkpoint.epoch !== epoch ||
        checkpoint.generation !== root.grammarGeneration)) ||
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
  const live = mode.document.capture(current);
  if (live.text !== source || live.previous !== current) return null;
  if (live.edits.length && !wholeLineMoves(live.edits)) {
    // On a reversal we can avoid waiting for a corrected block to parse
    // twice. For continued travel keep the newer baseline: replaying a
    // growing sequence of repairs at each step costs more than waiting.
    if (
      live.edits.length > MAX_MOVE_EDITS ||
      !completeMoveBatches(mode.document, live) ||
      movesDown(mode.document.batches.at(-1).changes) === movesDown(changes)
    )
      return null;
  }
  const edits = checkpoint ? [...checkpoint.edits, ...live.edits] : live.edits;
  if (!moveJournal([...edits, ...changes])) return null;
  return {
    grammar: root.grammar,
    generation: root.grammarGeneration,
    draftRevision,
    previous,
    edits,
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

// Read backwards from the current revision, matching the exact number of
// parser edits in each transaction. Coalescing can lose these boundaries.
function completeMoveBatches(document, { previous, revision, edits }) {
  let end = edits.length;
  for (let i = document.batches.length - 1; i >= 0 && end > 0; i--) {
    const batch = document.batches[i];
    const start = end - batch.changes.length;
    if (batch.afterRevision !== revision || start < 0 || !moveJournal(edits.slice(start, end)))
      return false;
    end = start;
    revision = batch.beforeRevision;
  }
  return end === 0 && revision === previous.revision;
}

// A block move can adjust leading whitespace on several rows.
// The journal, including any adjustment, always goes to the parser verbatim.
function moveJournal(edits) {
  if (!edits.length || edits.length > MAX_ROOT_MOVE_EDITS) return false;
  let units = 0;
  for (let i = 0; i < edits.length;) {
    if (i + 1 === edits.length || !wholeLineMoves([edits[i], edits[i + 1]])) return false;
    units += 2 * Math.abs(edits[i].newEndIndex - edits[i].oldEndIndex);
    i += 2;
    let next = edits[i];
    while (
      next?.startPosition &&
      next.startPosition.row === next.oldEndPosition?.row &&
      next.startPosition.row === next.newEndPosition?.row
    ) {
      const { startPosition, startIndex, oldEndIndex, newEndIndex, newText } = next;
      if (
        startPosition.column !== 0 ||
        oldEndIndex - startIndex > 1024 ||
        newEndIndex - startIndex > 1024 ||
        newText?.length !== newEndIndex - startIndex ||
        !/^[ \t]*$/.test(newText.slice(0, newText.length))
      )
        return false;
      units += oldEndIndex - startIndex + (newEndIndex - startIndex);
      next = edits[++i];
    }
    if (units > 64 * 1024) return false;
  }
  return true;
}

// An erroneous tree cannot safely resume an incremental parse after the
// first slice. Keep one clean root for a short run of line moves so a
// private indentation draft need not start the entire document again.
function rootMoveCheckpoint(layer, tree) {
  const { languageMode: mode, backgroundTree, grammar, moveCheckpoint: base } = layer;
  // A later keystroke at column zero can look exactly like the optional
  // adjustment. A new transfer always arrives as at least two splices.
  const last = mode.document.batches.at(-1);
  const count = last?.changes.length ?? 0;
  if (
    count < 2 ||
    count > MAX_MOVE_EDITS ||
    mode.indentationOnly ||
    !mode.useAsyncParsing ||
    layer.rootRangesRestricted ||
    mode.hasExternalInjectionContent ||
    layer.childLayerMarkers.size > MAX_MOVE_LAYERS ||
    layer.grammarGeneration !== grammar.queryLoadGeneration ||
    mode.grammarRegistry.rootLanguageRangesByBuffer.has(mode.buffer)
  )
    return null;
  const epoch = mode.getSyntaxRequestEpoch();
  const generation = grammar.queryLoadGeneration;
  let previous = backgroundTree;
  if (layer.backgroundHasErrors) {
    if (!base || base.epoch !== epoch || base.generation !== generation) return null;
    previous = base.previous;
  }
  if (
    tree.language !== previous.language ||
    tree.revision - previous.revision > MAX_ROOT_MOVE_EDITS ||
    previous.rootNode.hasError
  )
    return null;
  // Compose consecutive journals. A capture from the first revision
  // can compact adjacent edits into a replacement and lose their boundaries.
  const journal = mode.document.capture(backgroundTree);
  if (!journal.previous || journal.revision !== tree.revision || !moveJournal(journal.edits))
    return null;
  if (
    last.beforeRevision !== backgroundTree.revision &&
    !completeMoveBatches(mode.document, journal)
  )
    return null;
  const edits = layer.backgroundHasErrors
    ? Object.freeze([...base.edits, ...journal.edits])
    : journal.edits;
  if (edits !== journal.edits && !moveJournal(edits)) return null;
  return { epoch, generation, previous, edits };
}

function recoverRootMove(layer, capture, ranges) {
  const { languageMode: mode, moveCheckpoint: base } = layer;
  // Only use the hint restored with this draft's exact source snapshot.
  // Live highlighting still compares against the intervening document.
  if (
    !mode.indentationOnly ||
    !base ||
    ranges?.length ||
    !capture.previous ||
    capture.previous !== layer.backgroundTree ||
    capture.previous.language !== base.previous.language ||
    base.epoch !== mode.getSyntaxRequestEpoch() ||
    layer.grammar.queryLoadGeneration !== base.generation ||
    mode.hasExternalInjectionContent ||
    layer.rootRangesRestricted ||
    !wholeLineMoves(capture.edits)
  )
    return null;
  const edits = [...base.edits, ...capture.edits];
  if (!moveJournal(edits)) return null;
  return { ...capture, previous: base.previous, edits: Object.freeze(edits) };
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
  rootMoveCheckpoint,
  recoverRootMove,
  moveCheckpoint,
  recoverCombinedMove,
};
