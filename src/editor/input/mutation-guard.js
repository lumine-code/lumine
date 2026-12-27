"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const { runCancellableGrammarOperation } = require("../operations/syntax-operation");
const { inputFor } = require("./input-lifecycle");

// A deferred operation owns the captured document revision and, except for
// explicit row operations, its original selection objects and positions.
function captureTextMutationGuard(editor, options, selections) {
  const buffer = editor.buffer;
  const revision = buffer.getTextRevision();
  const bypassReadOnly = options?.bypassReadOnly;
  const intent = editor.selectionIntent;
  let currentSelections;
  if (selections) {
    if (selections !== editor.selections && selections.some((selection) => selection.destroyed))
      return () => false;
    const count = editor.getCursorCount();
    const targets = selections.map((selection) => [selection, selection.getBufferRange()]);
    currentSelections = editor.cacheSelectionCheck(
      () =>
        editor.selections.length === count &&
        targets.every(
          ([selection, range]) =>
            !selection.destroyed && selection.marker.matchesBufferRange(range),
        ),
    );
  }
  return () =>
    !editor.isDestroyed() &&
    !buffer.isDestroyed() &&
    editor.buffer === buffer &&
    (bypassReadOnly || !editor.isReadOnly()) &&
    buffer.getTextRevision() === revision &&
    (!currentSelections || (editor.selectionIntent === intent && currentSelections()));
}

// Cancellation here only retires the waiter. The input itself can still commit.
function whenPendingTextInputSettled(editor, signal) {
  if (editor.isDestroyed() || signal?.aborted) return Promise.resolve(false);
  const input = inputFor(editor);
  const queued = input.pendingCommand;
  const textTask = input.pendingPreparation;
  if (!queued && !editor.hasPendingIndentation())
    return Promise.resolve(!editor.isDestroyed() && !signal?.aborted);
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const version = input.version,
    mode = editor.buffer.getLanguageMode();
  const cancel = () => controller.abort();
  const belongsToPendingInput = () =>
    input.publishing ||
    editor.isApplyingAutomaticIndentation() ||
    (input.activeVersion != null && input.activeVersion <= version);
  const subscriptions = new CompositeDisposable(
    input.observeInput(cancel),
    editor.onDidChangeReadOnly(cancel),
    editor.buffer.onDidChangePath(cancel),
    editor.onDidAddCursor(() => {
      if (!belongsToPendingInput()) cancel();
    }),
    editor.onDidRemoveCursor(() => {
      if (!belongsToPendingInput()) cancel();
    }),
    editor.onDidChangeSelectionBufferRange((event) => {
      if (!belongsToPendingInput() && !event.oldBufferRange.isEqual(event.newBufferRange)) cancel();
    }),
    editor.buffer.onDidApplyChanges(() => {
      if (!belongsToPendingInput()) cancel();
    }),
  );
  return runCancellableGrammarOperation(editor, mode, signal, false, async () => {
    const results = await Promise.all([queued, textTask]);
    if (results.includes(false)) return false;
    if (signal.aborted || input.version !== version) return false;
    return editor.whenGrammarSettled({ signal });
  }).finally(() => subscriptions.dispose());
}

module.exports = { captureTextMutationGuard, whenPendingTextInputSettled };
