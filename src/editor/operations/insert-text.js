const mutateSelections = require("./multicursor");
const { inputFor } = require("../input/input-lifecycle");

function isPromise(value) {
  return value != null && typeof value.then === "function";
}

function insertText(editor, text, options = {}) {
  editor.commitSelectionPreview();
  if (!editor.ensureWritable("insertText", options)) return;
  options = { ...options };
  const input = inputFor(editor);
  input.notifyInput();
  const pendingInput = input.preparing;
  const mode = editor.buffer.getLanguageMode();
  const newline = text === "\n" || text === "\r\n";
  let editedCanChange =
    !newline && /\S/.test(text) && (options.autoDecreaseIndent ?? editor.shouldAutoIndent());
  if (editedCanChange && !pendingInput && mode.mayIndentEditedText) {
    editedCanChange = editor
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
  ) {
    return editor.transactWithAutoIndentation(
      (editor) => editor.insertText(text, options),
      options,
    );
  }
  if (!editor.emitWillInsertTextEvent(text)) return false;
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
