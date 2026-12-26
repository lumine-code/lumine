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

function expandSyntaxSelectionAsync(editor, languageMode) {
  const previous = editor.pendingSyntaxSelection;
  if (previous?.isCurrent()) {
    previous.remaining++;
    return previous.promise;
  }
  previous?.controller.abort();
  const controller = new AbortController();
  const epoch = languageMode.getSyntaxRequestEpoch?.();
  // Selecting syntax is allowed in a read-only editor.
  let currentSelection = editor.captureTextMutationGuard({ bypassReadOnly: true });
  const intent = {
    controller,
    remaining: 1,
    applying: false,
    isCurrent: () =>
      !controller.signal.aborted &&
      editor.pendingSyntaxSelection === intent &&
      currentSelection() &&
      editor.buffer.getLanguageMode() === languageMode &&
      languageMode.getSyntaxRequestEpoch?.() === epoch,
  };
  editor.pendingSyntaxSelection = intent;
  const subscriptions = new CompositeDisposable(
    editor.buffer.onDidApplyChanges(() => controller.abort()),
    editor.onDidChangeSelectionBufferRange(() => {
      if (!intent.applying && !intent.isCurrent()) controller.abort();
    }),
  );
  intent.promise = runCancellableGrammarOperation(
    editor,
    languageMode,
    controller.signal,
    undefined,
    async () => {
      while (intent.remaining > 0 && intent.isCurrent()) {
        const selections = editor.getSelections().map((selection) => ({
          selection,
          range: selection.getBufferRange(),
        }));
        const ranges = await languageMode.syntaxSelectionRanges(
          selections.map(({ range }) => range),
          { signal: controller.signal },
        );
        if (!intent.isCurrent()) return;
        if (!selections.some(({ range }, i) => ranges[i] && !ranges[i].isEqual(range))) return;
        intent.remaining--;
        const planned = new Map(
          selections.map(({ selection, range }, i) => [selection, { range, next: ranges[i] }]),
        );
        intent.applying = true;
        try {
          editor.expandSelectionsForward((selection) => {
            const { next } = planned.get(selection);
            if (!next) return;
            selection.expandSyntaxRange(next, languageMode);
          });
        } finally {
          intent.applying = false;
        }
        // A package can move a selection from its change observer. That
        // movement supersedes queued growth just like a later key press.
        if (
          editor.getSelections().some((selection) => {
            const target = planned.get(selection);
            return !target || !selection.getBufferRange().isEqual(target.next ?? target.range);
          })
        )
          return;
        currentSelection = editor.captureTextMutationGuard({ bypassReadOnly: true });
      }
    },
  )
    .catch((error) => {
      if (error.name !== "AbortError") throw error;
    })
    .finally(() => {
      subscriptions.dispose();
      controller.abort();
      if (editor.pendingSyntaxSelection === intent) editor.pendingSyntaxSelection = null;
    });
  return intent.promise;
}

function whenGrammarSettled(editor, signal) {
  if (editor.isDestroyed() || signal?.aborted) return Promise.resolve(false);

  const languageMode = editor.buffer.getLanguageMode();
  if (languageMode.syntaxAvailability?.available === false) return Promise.resolve(false);
  const atGrammarSettlement = languageMode.atGrammarSettlement;
  const ready = typeof atGrammarSettlement === "function" ? null : languageMode.ready;
  const atTransactionEnd = languageMode.atTransactionEnd;
  if (
    typeof atGrammarSettlement !== "function" &&
    typeof ready?.then !== "function" &&
    typeof atTransactionEnd !== "function" &&
    !editor.autoIndentAtTransactionEndPromise &&
    !editor.pendingIndentationPromises?.size
  ) {
    return Promise.resolve(true);
  }

  const controller = new AbortController();
  const settle = async (complete, fail) => {
    try {
      if (typeof ready?.then === "function") await ready;
      while (!controller.signal.aborted) {
        const transaction =
          typeof atGrammarSettlement === "function"
            ? await atGrammarSettlement.call(languageMode, controller.signal)
            : typeof atTransactionEnd === "function"
              ? await atTransactionEnd.call(languageMode)
              : null;
        if (controller.signal.aborted || transaction?.parseError) return complete(false);
        const pending = [...(editor.pendingIndentationPromises ?? [])];
        if (editor.autoIndentAtTransactionEndPromise)
          pending.push(editor.autoIndentAtTransactionEndPromise);
        if (!pending.length) return complete(true);
        await Promise.all(pending);
      }
    } catch (error) {
      fail(error);
    }
  };
  return startGrammarOperation(editor, languageMode, signal, false, settle, () =>
    controller.abort(),
  );
}

module.exports = {
  runCancellableGrammarOperation,
  startGrammarOperation,
  resolveSyntaxResult,
  expandSyntaxSelectionAsync,
  whenGrammarSettled,
};
