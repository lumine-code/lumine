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

function runTextInput(editor, input, operation) {
  const state = inputFor(editor);
  if (state.textInput) return operation();
  // Publication and queue ordering belong to the input even when no package
  // needs the change payload. Nested advice shares the outer input's identity.
  const settleEvent = observeTextInput(editor, input);
  state.textInput = {};
  const finish = (result) => {
    state.textInput = null;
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
