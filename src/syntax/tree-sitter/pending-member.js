"use strict";

// Only keep a parse which is already reading the start of a member. This
// is a scheduling hint, not proof that the parser will produce an identifier.
function start(layer, capture) {
  if (!capture.previous || capture.edits.length !== 1) return null;
  const { text, revision } = capture;
  const { startIndex, oldEndIndex, newEndIndex } = capture.edits[0];
  if (
    startIndex < 1 ||
    oldEndIndex !== startIndex ||
    newEndIndex <= startIndex ||
    newEndIndex - startIndex > 256 ||
    text.charCodeAt(startIndex - 1) !== ".".charCodeAt(0) ||
    !/^[A-Za-z_][A-Za-z_0-9]*$/.test(text.slice(startIndex, newEndIndex)) ||
    (newEndIndex !== text.length && !/^[\r\n]/.test(text.slice(newEndIndex, newEndIndex + 1)))
  )
    return null;
  return {
    epoch: layer.languageMode.getSyntaxRequestEpoch(),
    generation: layer.grammar.queryLoadGeneration,
    base: capture.previous,
    revision,
    start: startIndex,
    end: newEndIndex,
    tree: null,
  };
}

function current(layer, pending) {
  return (
    pending.base === layer.backgroundTree &&
    pending.epoch === layer.languageMode.getSyntaxRequestEpoch() &&
    pending.generation === layer.grammar.queryLoadGeneration
  );
}

function extend(layer, batch) {
  const pending = layer.pendingMember;
  const [change] = batch.changes;
  if (
    batch.origin !== "syntax-sync" ||
    batch.changes.length !== 1 ||
    batch.beforeRevision !== pending.revision ||
    change.startIndex !== pending.end ||
    change.oldEndIndex !== pending.end ||
    !Number.isSafeInteger(change.newEndIndex) ||
    change.newEndIndex <= pending.end ||
    change.newEndIndex - pending.start > 256 ||
    !current(layer, pending) ||
    !/^[A-Za-z_0-9]+$/.test(layer.buffer.getTextSnapshot().slice(pending.end, change.newEndIndex))
  )
    return false;
  pending.revision = batch.afterRevision;
  pending.end = change.newEndIndex;
  return true;
}

module.exports = { start, extend, current };
