const { CompositeDisposable } = require("@lumine-code/event-kit");

function runCancellableGrammarOperation(editor, languageMode, signal, cancelledValue, operation) {
  if (editor.isDestroyed() || signal?.aborted || editor.buffer.getLanguageMode() !== languageMode) {
    return Promise.resolve(cancelledValue);
  }

  return new Promise((resolve, reject) => {
    let completed = false;
    const subscriptions = new CompositeDisposable();
    const cleanup = () => {
      subscriptions.dispose();
      signal?.removeEventListener?.("abort", cancel);
    };
    const finish = (callback) => {
      if (completed) return;
      completed = true;
      cleanup();
      callback();
    };
    const complete = (value) => finish(() => resolve(value));
    const fail = (error) => finish(() => reject(error));
    const cancel = () => complete(cancelledValue);
    const isCurrent = () =>
      !editor.isDestroyed() && !signal?.aborted && editor.buffer.getLanguageMode() === languageMode;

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

    let result;
    try {
      result = operation();
    } catch (error) {
      if (isCurrent()) fail(error);
      else cancel();
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        if (isCurrent()) complete(value);
        else cancel();
      },
      (error) => {
        if (isCurrent()) fail(error);
        else cancel();
      },
    );
  });
}

function resolveSyntaxResult(result, apply) {
  return result?.then ? Promise.resolve(result).then(apply) : apply(result);
}

module.exports = { runCancellableGrammarOperation, resolveSyntaxResult };
