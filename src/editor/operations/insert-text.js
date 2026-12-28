const mutateSelections = require("./multicursor");
const { inputFor } = require("../input/input-lifecycle");

function isPromise(value) {
  return value != null && typeof value.then === "function";
}

// A null result requires a private indentation draft. Keep the requested
// options intact in case a will-insert observer redirects the insertion.
function directOptions(editor, text, options, pendingInput) {
  const mode = editor.buffer.getLanguageMode();
  const newline = text === "\n" || text === "\r\n";
  let editedCanChange =
    !newline && /\S/.test(text) && (options.autoDecreaseIndent ?? editor.shouldAutoIndent());
  if (editedCanChange && !pendingInput && mode.mayIndentEditedText) {
    editedCanChange =
      editor.hasMultipleCursors() && mode.mayIndentEditedRanges
        ? mode.mayIndentEditedRanges(
            editor.getSelectedBufferRanges(),
            text,
            editor.hasDistinctPointSelections(),
          )
        : editor
            .getSelections()
            .some((selection) => mode.mayIndentEditedText(selection.getBufferRange(), text));
    if (!editedCanChange) options = { ...options, autoDecreaseIndent: false };
  }
  if (
    typeof mode.scanPreparedIndentation === "function" &&
    (pendingInput ||
      (newline && (options.autoIndentNewline ?? editor.shouldAutoIndent())) ||
      (options.autoIndent && text.includes("\n")) ||
      editedCanChange)
  )
    return null;
  return options;
}

function insertText(editor, text, options = {}) {
  editor.commitSelectionPreview();
  if (!editor.ensureWritable("insertText", options)) return;
  if (editor.isDestroyed() || options.signal?.aborted || options.isCurrent?.() === false)
    return false;
  options = { ...options };
  const input = inputFor(editor);
  input.notifyInput();
  let direct = directOptions(editor, text, options, input.preparing);
  if (!direct)
    return editor.transactWithAutoIndentation((draft) => draft.insertText(text, options), options);
  if (editor.emitter.listenerCountForEventName("will-insert-text")) {
    const buffer = editor.buffer;
    const revision = buffer.getTextRevision();
    const mode = buffer.getLanguageMode();
    const epoch = mode.getSyntaxRequestEpoch?.();
    const autoIndent = editor.shouldAutoIndent();
    const intent = editor.selectionIntent;
    // Invalidate on any selection change without copying every cursor.
    const unchanged = editor.cacheSelectionCheck(() => false);
    if (
      !editor.emitWillInsertTextEvent(text) ||
      options.signal?.aborted ||
      options.isCurrent?.() === false ||
      editor.isDestroyed() ||
      buffer.isDestroyed() ||
      editor.buffer !== buffer ||
      editor.selectionIntent !== intent ||
      (!options.bypassReadOnly && editor.isReadOnly())
    )
      return false;
    if (
      !unchanged() ||
      buffer.getTextRevision() !== revision ||
      buffer.getLanguageMode() !== mode ||
      mode.getSyntaxRequestEpoch?.() !== epoch ||
      mode.syntaxConfigurationPending ||
      autoIndent !== editor.shouldAutoIndent() ||
      input.preparing
    ) {
      direct = directOptions(editor, text, options, input.preparing);
      // The observer has accepted this input exactly once, even if its new
      // target now requires asynchronous indentation.
      if (!direct)
        return editor.transactWithAutoIndentation(
          (draft) => insertAccepted(draft, text, { ...options }),
          options,
        );
    }
  } else if (!editor.emitWillInsertTextEvent(text)) {
    // Private drafts forward the event to the live editor.
    return false;
  }
  return insertAccepted(editor, text, direct);
}

function insertAccepted(editor, text, options) {
  let groupLastChanges = false;
  if (options.undo === "skip") {
    options = Object.assign({}, options);
    delete options.undo;
    groupLastChanges = true;
  }

  const groupingInterval = options.groupUndo ? editor.undoGroupingInterval : 0;
  if (options.autoIndentNewline == null) options.autoIndentNewline = editor.shouldAutoIndent();
  if (options.autoDecreaseIndent == null) options.autoDecreaseIndent = editor.shouldAutoIndent();
  const languageMode = editor.buffer.getLanguageMode();
  const batchNewlineIndent =
    (text === "\n" || text === "\r\n") &&
    options.autoIndentNewline &&
    (editor.hasMultipleCursors() || languageMode.asynchronousSyntax) &&
    languageMode.suggestedIndentForBufferRowsAtRows;
  const insertionOptions = batchNewlineIndent
    ? { ...options, autoIndent: false, autoIndentNewline: false }
    : options;
  const indentMarkers = [];
  const indentBaselines = new Map();
  const inputSnapshot = batchNewlineIndent
    ? languageMode.captureSyntaxSnapshot?.({ indentationOnly: true })
    : null;
  const inputChanges = [];
  const observeInputChanges = inputSnapshot
    ? editor.buffer.onDidApplyChanges((batch) => inputChanges.push(...batch.changes))
    : null;
  let result;
  try {
    const insert = (selection) => {
      const range = selection.insertText(text, insertionOptions);
      if (batchNewlineIndent) {
        const marker = editor.markBufferPosition(range.end);
        indentMarkers.push(marker);
        // Insertion observers may remove whitespace from the previous blank
        // row. Preserve the same baseline that a single cursor sees before
        // those callbacks, while still planning against the final syntax.
        const previousRow = range.end.row - 1;
        if (editor.buffer.isRowBlank(previousRow))
          indentBaselines.set(marker, editor.indentationForBufferRow(previousRow));
      }
      const didInsertEvent = { text, range };
      editor.emitWillPublishTextInsertion(didInsertEvent);
      editor.emitter.emit("did-insert-text", didInsertEvent);
      return range;
    };
    result = mutateSelections(editor, insert, groupingInterval, {
      text,
      options: insertionOptions,
    });
  } catch (error) {
    for (const marker of indentMarkers) marker.destroy();
    throw error;
  } finally {
    observeInputChanges?.dispose();
  }
  if (groupLastChanges) editor.buffer.groupLastChanges();

  if (batchNewlineIndent) {
    const adjustment = editor.adjustNewlineIndentation(
      indentMarkers,
      languageMode,
      indentBaselines,
      {
        ...options,
        inputSnapshot,
        inputChanges,
      },
    );
    if (isPromise(adjustment)) return adjustment.then(() => result);
  } else if (
    typeof languageMode.scanPreparedIndentation !== "function" &&
    (options.autoIndent || options.autoIndentNewline || options.autoDecreaseIndent)
  ) {
    editor.scheduleIndentAdjustment(false, options);
  }
  return result;
}

module.exports = insertText;
