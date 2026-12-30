"use strict";

const { inputFor } = require("./input-lifecycle");

function isApplyingTextInput(editor) {
  const state = inputFor(editor);
  return Boolean(
    state.textInput &&
    (state.activeVersion != null || state.publishing || editor.isApplyingAutomaticIndentation()),
  );
}

function observeTextInput(editor, input) {
  if (!editor.emitter.listenerCountForEventName("did-settle-text-input")) return;
  const buffer = editor.getBuffer();
  const beforeRevision = buffer.getTextRevision();
  const changes = [];
  let interrupted = false;
  const subscription = buffer.onDidChangeText((event) => {
    if (event.origin === "edit" && isApplyingTextInput(editor)) {
      for (const change of event.changes) changes.push(change);
    } else {
      interrupted = true;
    }
  });
  return (succeeded) => {
    subscription.dispose();
    if (succeeded && !interrupted && !editor.isDestroyed() && changes.length) {
      editor.emitter.emit("did-settle-text-input", {
        ...input,
        beforeRevision,
        afterRevision: buffer.getTextRevision(),
        changes,
      });
    }
  };
}

// A second Enter at the same caret can move the already indented suffix
// down unchanged. A cursor gesture, undo or a different command starts over.
function nextNewlineGuard(editor, version) {
  const current = editor.captureTextMutationGuard();
  const marker = editor.getLastSelection().marker.bufferMarker;
  const position = marker.positionGeneration;
  // This guard can outlive a grammar switch while the editor is idle.
  const mode = new WeakRef(editor.getBuffer().getLanguageMode());
  const epoch = mode.deref().getSyntaxRequestEpoch?.();
  const tabLength = editor.getTabLength();
  const softTabs = editor.getSoftTabs();
  return (next) =>
    next === version + 1 &&
    current() &&
    marker.positionGeneration === position &&
    editor.getBuffer().getLanguageMode() === mode.deref() &&
    mode.deref().getSyntaxRequestEpoch?.() === epoch &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs;
}

function newlineInput(editor, { activeVersion, nextNewline }) {
  const start = editor.getCursorBufferPosition();
  return {
    get repeatedNewline() {
      return nextNewline?.(activeVersion) ? start : null;
    },
    // Capture the prepared result before insertion observers can change
    // the suffix or move the caret, even if they move it straight back.
    didPublishNewline() {
      if (
        editor.isDestroyed() ||
        editor.getCursorCount() !== 1 ||
        !editor.getLastSelection().isEmpty()
      )
        return;
      const { row, column } = editor.getCursorBufferPosition();
      if (row === start.row + 1 && editor.getBuffer().lineLengthForRow(row) > column)
        this.nextNewline = nextNewlineGuard(editor, activeVersion);
    },
  };
}

function runTextInput(editor, input, operation) {
  dispatchEditorInput.hasHandledTextInput = true;
  const state = inputFor(editor);
  if (state.textInput) return operation();
  // Publication and queue ordering belong to the input even when no package
  // needs the change payload. Nested advice shares the outer input's identity.
  const settleEvent = observeTextInput(editor, input);
  const pending =
    input.kind === "insert" &&
    input.text === "\n" &&
    editor.getBuffer().getLanguageMode().asynchronousSyntax &&
    editor.getCursorCount() === 1 &&
    editor.getLastSelection().isEmpty() &&
    editor.shouldAutoIndent()
      ? newlineInput(editor, state)
      : {};
  state.textInput = pending;
  state.nextNewline = null;
  const finish = (result) => {
    state.textInput = null;
    if (result !== false) state.nextNewline = pending.nextNewline;
    settleEvent?.(true);
    return result;
  };
  const fail = (error) => {
    state.textInput = null;
    settleEvent?.(false);
    throw error;
  };
  const settle = (result) => {
    const indentation = editor.autoIndentAtTransactionEndPromise;
    return indentation ? indentation.then(() => finish(result), fail) : finish(result);
  };
  let result;
  try {
    result = operation();
  } catch (error) {
    fail(error);
  }
  return result?.then ? Promise.resolve(result).then(settle, fail) : settle(result);
}

// Input events must reach package advice in order, after earlier asynchronous
// edits have published. Otherwise Enter followed by typing/backspace operates
// on the old cursor and cancels the still-preparing newline.
function dispatchEditorInput(editor, operation, input) {
  // Package advice and overtype inspect the targets before insertText runs.
  editor.commitSelectionPreview?.();
  const intent = editor.selectionIntent;
  const invoke = () => {
    if (editor.isDestroyed?.() || editor.selectionIntent !== intent) return false;
    return input ? runTextInput(editor, input, operation) : operation();
  };
  const state = inputFor(editor);
  if (state.activeVersion != null) return invoke();
  const version = state.notifyInput();
  const previous = state.command;
  const dispatch = () => state.withInput(version, invoke);
  // Failed preparation cancels the keys already queued for those targets.
  // An input that arrived after a new gesture belongs to the new targets.
  const resume = (result) => (result === false && previous.intent === intent ? false : dispatch());
  const result = previous ? previous.task.then(resume, () => resume(false)) : dispatch();
  if (!result?.then) return result;
  const task = Promise.resolve(result).finally(() => {
    if (state.command?.task === task) state.command = null;
  });
  state.command = { task, intent };
  task.catch(() => {});
  return task;
}
dispatchEditorInput.hasHandledTextInput = false;
dispatchEditorInput.pendingFor = (editor) => inputFor(editor).pendingCommand;
dispatchEditorInput.isApplyingTextInput = isApplyingTextInput;
dispatchEditorInput.capturePublication = (editor) => {
  const state = inputFor(editor);
  const input = state.textInput;
  const version = state.activeVersion;
  return (publish) =>
    input && input === state.textInput && version != null
      ? state.withInput(version, publish)
      : publish();
};
module.exports = dispatchEditorInput;
