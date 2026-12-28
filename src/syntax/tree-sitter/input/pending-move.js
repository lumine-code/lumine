"use strict";

// An intact line transfer has one deletion and one insertion of equal
// length. This is a scheduling hint only. The parser still receives every
// physical UTF-16 edit and discovers the draft's syntax independently.
function wholeLineMoves(edits) {
  if (!edits.length || edits.length > 32 || edits.length % 2 !== 0) return false;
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
    root.childLayerMarkers.size ||
    mode.grammarRegistry.rootLanguageRangesByBuffer.has(mode.buffer) ||
    mode.getSyntaxRequestEpoch() !== epoch ||
    root.grammarGeneration !== root.grammar.queryLoadGeneration ||
    changes?.length !== 2 ||
    !wholeLineMoves(changes)
  )
    return null;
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

module.exports = { wholeLineMoves, pendingMoveInput, captureMoveInput };
