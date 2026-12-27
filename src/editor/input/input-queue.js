const pending = new WeakMap();
const textInputs = new WeakMap();
const prepared = require("../operations/prepared-indent");

function isApplyingTextInput(editor) {
  return (
    textInputs.has(editor) &&
    (prepared.activeInput(editor) != null ||
      prepared.isPublishing(editor) ||
      editor.isApplyingAutomaticIndentation())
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
  if (textInputs.has(editor)) return operation();
  // Publication and queue ordering belong to the input even when no package
  // needs the change payload. Nested advice shares the outer input's identity.
  const settleEvent = observeTextInput(editor, input);
  textInputs.set(editor, {});
  const finish = (result) => {
    textInputs.delete(editor);
    settleEvent?.(true);
    return result;
  };
  const fail = (error) => {
    textInputs.delete(editor);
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
  if (prepared.activeInput(editor) != null) return invoke();
  const version = prepared.notifyInput(editor);
  const previous = pending.get(editor);
  const dispatch = () => prepared.withInput(editor, version, invoke);
  // Failed preparation cancels the keys already queued for those targets.
  // An input that arrived after a new gesture belongs to the new targets.
  const resume = (result) => (result === false && previous.intent === intent ? false : dispatch());
  const result = previous ? previous.task.then(resume, () => resume(false)) : dispatch();
  if (!result?.then) return result;
  const task = Promise.resolve(result).finally(() => {
    if (pending.get(editor)?.task === task) pending.delete(editor);
  });
  pending.set(editor, { task, intent });
  task.catch(() => {});
  return task;
}
dispatchEditorInput.pendingFor = (editor) =>
  prepared.activeInput(editor) == null ? pending.get(editor)?.task : null;
dispatchEditorInput.isApplyingTextInput = isApplyingTextInput;
dispatchEditorInput.capturePublication = (editor) => {
  const input = textInputs.get(editor);
  const version = prepared.activeInput(editor);
  return (publish) =>
    input && input === textInputs.get(editor) && version != null
      ? prepared.withInput(editor, version, publish)
      : publish();
};
module.exports = dispatchEditorInput;
