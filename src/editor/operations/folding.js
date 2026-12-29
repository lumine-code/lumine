const Point = require("../../text/point");
const Range = require("../../text/range");
const { QueryBudgetExceeded } = require("../../syntax/tree-sitter/query/query-budget");
const { runCancellableGrammarOperation, resolveSyntaxResult } = require("./syntax-operation");

const operationsByEditor = new WeakMap();

function foldOperationsFor(editor) {
  let operations = operationsByEditor.get(editor);
  if (!operations) {
    operations = new FoldOperations(editor);
    operationsByEditor.set(editor, operations);
  }
  return operations;
}

class FoldOperations {
  #editor;
  #exclusiveRequest = null;
  requestVersion;
  pendingControllers = new Set();
  pendingToggles = new Map();

  constructor(editor) {
    this.#editor = editor;
  }

  #invalidate() {
    this.requestVersion = (this.requestVersion ?? 0) + 1;
    for (const controller of [...this.pendingControllers]) controller.abort();
  }

  foldCurrentRow() {
    const editor = this.#editor;
    const cursor = editor.getLastCursor();
    const position = cursor.getBufferPosition();
    const { row } = position;
    return this.#withCurrentSyntax(
      (languageMode, isCurrent, signal) => {
        const range = languageMode.getFoldableRangeContainingPoint?.(
          Point(row, Infinity),
          editor.getTabLength(),
          { signal },
        );
        return resolveSyntaxResult(range, (range) => {
          if (
            range &&
            isCurrent() &&
            editor.getLastCursor() === cursor &&
            cursor.getBufferPosition().isEqual(position)
          )
            return editor.displayLayer.foldBufferRange(range);
        });
      },
      { independent: true },
    );
  }

  unfoldCurrentRow() {
    const editor = this.#editor;
    this.#invalidate();
    const { row } = editor.getCursorBufferPosition();
    return editor.displayLayer.destroyFoldsContainingBufferPositions([Point(row, Infinity)], false);
  }

  foldBufferRow(bufferRow, signal, onlyThisRow = false) {
    const editor = this.#editor;
    return this.#withCurrentSyntax(
      (languageMode, isCurrent, signal) => {
        const fold = (position) => {
          const foldableRange =
            onlyThisRow && languageMode.getFoldRangeForRow
              ? languageMode.getFoldRangeForRow(bufferRow, editor.getTabLength(), { signal })
              : languageMode.getFoldableRangeContainingPoint?.(position, editor.getTabLength(), {
                  signal,
                });
          return resolveSyntaxResult(foldableRange, (foldableRange) => {
            if (!isCurrent() || (onlyThisRow && foldableRange?.start.row !== bufferRow)) return;
            if (foldableRange) {
              const existingFolds = editor.displayLayer.foldsIntersectingBufferRange(
                Range(foldableRange.start, foldableRange.start),
              );
              if (existingFolds.length === 0) {
                editor.displayLayer.foldBufferRange(foldableRange);
              } else if (!onlyThisRow) {
                const firstExistingFoldRange = editor.displayLayer.bufferRangeForFold(
                  existingFolds[0],
                );
                if (firstExistingFoldRange.start.isLessThan(position)) {
                  return fold(Point(firstExistingFoldRange.start.row, 0));
                }
              }
            }
          });
        };
        return fold(Point(bufferRow, Infinity));
      },
      { independent: true, signal },
    );
  }

  #withCurrentSyntax(operation, { independent = false, signal } = {}) {
    const editor = this.#editor;
    if (editor.isDestroyed() || signal?.aborted) return;
    // Row folds can finish independently. A replacement (fold-all) supersedes
    // earlier work, and a later row action supersedes an unfinished replacement.
    this.requestVersion ??= 0;
    if (!independent || this.#exclusiveRequest?.version === this.requestVersion) {
      this.#invalidate();
    }
    const version = this.requestVersion;
    const controller = new AbortController();
    signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.pendingControllers.add(controller);
    const changes = editor.buffer.onDidApplyChanges(() => controller.abort());
    const exclusive = independent ? null : { version };
    this.#exclusiveRequest = exclusive;
    const finish = () => {
      changes.dispose();
      this.pendingControllers.delete(controller);
      controller.abort();
      if (this.#exclusiveRequest === exclusive) this.#exclusiveRequest = null;
    };
    const mode = editor.buffer.getLanguageMode();
    const revision = editor.buffer.getTextRevision();
    const epoch = mode.getSyntaxRequestEpoch?.();
    const tabLength = editor.getTabLength();
    const isCurrent = () =>
      !editor.isDestroyed() &&
      !signal.aborted &&
      version === this.requestVersion &&
      editor.buffer.getLanguageMode() === mode &&
      revision === editor.buffer.getTextRevision() &&
      epoch === mode.getSyntaxRequestEpoch?.() &&
      tabLength === editor.getTabLength() &&
      !mode.publicationPending;
    const perform = (result) => {
      if (!isCurrent() || result?.parseError) return;
      try {
        return operation(mode, isCurrent, signal);
      } catch (error) {
        if (!(error instanceof QueryBudgetExceeded) || error.reason !== "timeout") throw error;
        // An inline query can lose a slice to a scheduler pause. Give the
        // current command one more exact attempt after yielding to the event loop.
        return new Promise((resolve) => setImmediate(resolve)).then(() => {
          if (isCurrent()) return operation(mode, isCurrent, signal);
        });
      }
    };
    try {
      const result =
        mode.publicationPending && mode.atGrammarSettlement
          ? mode.atGrammarSettlement().then(perform)
          : perform();
      if (result?.then)
        return runCancellableGrammarOperation(editor, mode, signal, undefined, () => result)
          .catch((error) => {
            if (error.name !== "AbortError") throw error;
          })
          .finally(finish);
      finish();
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  }

  unfoldBufferRow(bufferRow) {
    const editor = this.#editor;
    this.#invalidate();
    const position = Point(bufferRow, Infinity);
    return editor.displayLayer.destroyFoldsContainingBufferPositions([position]);
  }

  foldAll() {
    return this.#replaceAll(
      (languageMode, signal) =>
        languageMode.getFoldableRanges &&
        languageMode.getFoldableRanges(this.#editor.getTabLength(), { signal }),
    );
  }

  unfoldAll() {
    const editor = this.#editor;
    this.#invalidate();
    const result = editor.displayLayer.destroyAllFolds();
    if (result.length > 0) editor.scrollToCursorPosition();
    return result;
  }

  foldAllAtIndentLevel(level) {
    return this.#replaceAll(
      (languageMode, signal) =>
        languageMode.getFoldableRangesAtIndentLevel &&
        languageMode.getFoldableRangesAtIndentLevel(level, this.#editor.getTabLength(), { signal }),
    );
  }

  #replaceAll(query) {
    return this.#withCurrentSyntax((languageMode, isCurrent, signal) =>
      resolveSyntaxResult(query(languageMode, signal), (ranges) => {
        if (isCurrent()) this.#editor.displayLayer.replaceFoldRanges(ranges ?? [], isCurrent);
      }),
    );
  }

  toggleFoldAtBufferRow(bufferRow, fromGutter = false) {
    const editor = this.#editor;
    const folded = editor.isFoldedAtBufferRow(bufferRow);
    const pending = this.pendingToggles.get(bufferRow);
    if (pending) {
      const current = pending.isCurrent();
      pending.controller.abort();
      this.pendingToggles.delete(bufferRow);
      if (current && !folded) return;
    }
    if (folded) {
      return editor.unfoldBufferRow(bufferRow);
    }
    const controller = new AbortController();
    const mode = editor.buffer.getLanguageMode();
    const epoch = mode.getSyntaxRequestEpoch?.();
    const revision = editor.buffer.getTextRevision();
    const tabLength = editor.getTabLength();
    const request = {
      controller,
      isCurrent: () =>
        !controller.signal.aborted &&
        request.version === this.requestVersion &&
        !editor.isDestroyed() &&
        editor.buffer.getLanguageMode() === mode &&
        mode.getSyntaxRequestEpoch?.() === epoch &&
        editor.buffer.getTextRevision() === revision &&
        editor.getTabLength() === tabLength,
    };
    this.pendingToggles.set(bufferRow, request);
    const finish = () => {
      controller.abort();
      if (this.pendingToggles.get(bufferRow) === request) this.pendingToggles.delete(bufferRow);
    };
    try {
      // Another edit can comment out a heading before the gutter receives
      // its new markers. Clicking its old icon must never fold the parent.
      const result = fromGutter
        ? this.foldBufferRow(bufferRow, controller.signal, true)
        : editor.foldBufferRow(bufferRow, { signal: controller.signal });
      request.version = this.requestVersion;
      if (result?.then) return result.finally(finish);
      finish();
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  }
}

function scrollAfterFold(editor, result) {
  const operations = foldOperationsFor(editor);
  const version = operations.requestVersion;
  const mode = editor.getBuffer().getLanguageMode();
  const epoch = mode.getSyntaxRequestEpoch?.();
  const revision = editor.getBuffer().getTextRevision();
  const position = editor.getCursorBufferPosition();
  const scroll = () => {
    if (
      !editor.isDestroyed() &&
      operations.requestVersion === version &&
      editor.getBuffer().getLanguageMode() === mode &&
      mode.getSyntaxRequestEpoch?.() === epoch &&
      editor.getBuffer().getTextRevision() === revision &&
      editor.getCursorBufferPosition().isEqual(position)
    )
      return editor.scrollToCursorPosition();
  };
  return result?.then ? result.then(scroll) : scroll();
}

module.exports = { foldOperationsFor, scrollAfterFold };
