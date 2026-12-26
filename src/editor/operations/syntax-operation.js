const { CompositeDisposable } = require("@lumine-code/event-kit");

function runCancellableGrammarOperation(editor, languageMode, signal, cancelledValue, operation) {
  return startGrammarOperation(editor, languageMode, signal, cancelledValue, (complete, fail) => {
    Promise.resolve(operation()).then(complete, fail);
  });
}

// Register the lifetime before starting work. A grammar hook can replace its
// own mode synchronously, and a settlement loop must be able to finish in the
// same turn as its last transaction, before a later cancellation arrives.
function startGrammarOperation(editor, languageMode, signal, cancelledValue, start, onCancel) {
  if (editor.isDestroyed() || signal?.aborted || editor.buffer.getLanguageMode() !== languageMode) {
    return Promise.resolve(cancelledValue);
  }

  return new Promise((resolve, reject) => {
    let completed = false;
    const subscriptions = new CompositeDisposable();
    const finish = (settle, value) => {
      if (completed) return;
      completed = true;
      subscriptions.dispose();
      signal?.removeEventListener?.("abort", cancel);
      settle(value);
    };
    const cancel = () => {
      if (completed) return;
      finish(resolve, cancelledValue);
      onCancel?.();
    };
    const isCurrent = () =>
      !completed &&
      !editor.isDestroyed() &&
      !signal?.aborted &&
      editor.buffer.getLanguageMode() === languageMode;
    const complete = (value) => (isCurrent() ? finish(resolve, value) : cancel());
    const fail = (error) => (isCurrent() ? finish(reject, error) : cancel());

    subscriptions.add(editor.onDidDestroy(cancel));
    subscriptions.add(
      editor.buffer.onDidChangeLanguageMode((newLanguageMode) => {
        if (newLanguageMode !== languageMode) cancel();
      }),
    );
    signal?.addEventListener?.("abort", cancel, { once: true });
    if (!isCurrent()) {
      cancel();
      return;
    }

    try {
      start(complete, fail);
    } catch (error) {
      fail(error);
    }
  });
}

function resolveSyntaxResult(result, apply) {
  return result?.then ? Promise.resolve(result).then(apply) : apply(result);
}

module.exports = { runCancellableGrammarOperation, startGrammarOperation, resolveSyntaxResult };
