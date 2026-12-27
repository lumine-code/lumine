const mutateSelections = require("./multicursor");
const { canAdjustIndentation, handleIndentationErrors } = require("./auto-indent");
const { runCancellableGrammarOperation } = require("./syntax-operation");
const Range = require("../../text/range");
const { leadingIndentation } = require("../../text/text-source");

// Planning is read-only: expanding a live selection merely to copy it emits
// observable selection events and can destroy another cursor on the same row.
function copySelections(
  editor,
  {
    clipboard = editor.constructor.clipboard,
    cut = false,
    onlySelected = false,
    endOfLine,
    bypassReadOnly = false,
  } = {},
) {
  editor.commitSelectionPreview();
  const buffer = editor.getBuffer();
  const isCurrent = editor.captureTextMutationGuard({ bypassReadOnly: !cut || bypassReadOnly });
  const revision = buffer.getTextRevision();
  const source = buffer.getTextSnapshot();
  const plans = [];
  for (const selection of editor.getSelections()) {
    let range = selection.getBufferRange(),
      fullLine = false;
    if (onlySelected && range.isEmpty()) continue;
    if (range.isEmpty()) {
      if (endOfLine === "screen")
        range = new Range(
          range.start,
          editor.bufferPositionForScreenPosition([selection.cursor.getScreenRow(), Infinity]),
        );
      else if (endOfLine === "buffer")
        range = new Range(range.start, buffer.clipPosition([range.start.row, Infinity]));
      else {
        range = editor.bufferRangeForBufferRow(range.start.row, { includeNewline: true });
        fullLine = true;
      }
    }
    if (!range.isEmpty())
      plans.push({
        selection,
        range,
        start: source.offsetAt(range.start),
        end: source.offsetAt(range.end),
        fullLine,
      });
  }
  if (!plans.length) return;
  const groups = [];
  for (const plan of plans.slice().sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = groups.at(-1);
    if (previous && (plan.start < previous.end || (cut && plan.start === previous.end))) {
      previous.end = Math.max(previous.end, plan.end);
      previous.range = previous.range.union(plan.range);
      previous.fullLine &&= plan.fullLine;
    } else groups.push({ ...plan });
  }
  let units = groups.length - 1;
  for (const { start, end } of groups) units += end - start;
  if (units > require("node:buffer").constants.MAX_STRING_LENGTH)
    throw Object.assign(
      new RangeError(
        "The selected text exceeds the clipboard string limit. Copy a smaller range or save the document to a file.",
      ),
      { code: "ERR_CLIPBOARD_TEXT_LIMIT" },
    );
  const entries = groups.map(({ range, start, end, fullLine }) => ({
    text: source.slice(start, end),
    indentBasis: leadingIndentation(
      source,
      source.lineStart(range.start.row),
      start,
      editor.getTabLength(),
    ).level,
    fullLine,
  }));
  const metadata = { indentBasis: entries[0].indentBasis, fullLine: entries[0].fullLine };
  if (entries.length > 1) metadata.selections = entries;
  const memory = editor.constructor.clipboard.createMemoryClipboard(clipboard);
  if (!isCurrent()) return false;
  memory.write(entries.map((entry) => entry.text).join("\n"), metadata);
  const finish = () => {
    if (!cut) return;
    if (!isCurrent()) return false;
    return editor.transact(() =>
      editor.mergeIntersectingSelections(() => {
        buffer.setTextInIndependentRanges(
          groups.map(({ range }) => ({ range, text: "" })),
          { expectedRevision: revision },
        );
        const after = buffer.getTextSnapshot();
        let removed = 0,
          groupIndex = 0;
        for (const plan of plans.slice().sort((a, b) => a.start - b.start)) {
          while (groupIndex < groups.length && plan.start >= groups[groupIndex].end) {
            removed += groups[groupIndex].end - groups[groupIndex].start;
            groupIndex++;
          }
          const group = groups[groupIndex];
          const offset = group ? Math.min(plan.start, group.start) - removed : plan.start - removed;
          const point = after.positionAt(offset);
          plan.selection.setBufferRange([point, point], { autoscroll: false });
        }
      }),
    );
  };
  const flushed = memory.flush?.();
  return flushed && typeof flushed.then === "function" ? flushed.then(finish) : finish();
}

function pasteText(editor, options = {}) {
  editor.commitSelectionPreview();
  if (!editor.ensureWritable("parseText", options)) return;
  const isCurrent = editor.captureTextMutationGuard(options);
  const clipboard = options.clipboard || editor.constructor.clipboard;
  options = Object.assign({}, options);
  delete options.clipboard;
  const paste = ({ text: clipboardText, metadata }) => {
    if (!editor.emitWillInsertTextEvent(clipboardText)) return false;
    let languageMode = editor.buffer.getLanguageMode();

    if (!metadata) metadata = {};
    if (options.autoIndent == null) options.autoIndent = editor.shouldAutoIndentOnPaste();

    const preparedPaste = require("./prepared-indent");
    if (preparedPaste.applies(languageMode, { text: clipboardText, metadata }, options))
      return editor.trackIndentation(
        preparedPaste.paste(editor, { text: clipboardText, metadata }, options),
      );

    const pendingIndents = [];
    try {
      const pasteSelection = (selection, index) => {
        let fullLine, indentBasis, text, insertedSource;
        if (metadata.selections && metadata.selections.length === editor.getCursorCount()) {
          ({ text, indentBasis, fullLine } = metadata.selections[index]);
        } else {
          ({ indentBasis, fullLine } = metadata);
          text = clipboardText;
        }

        if (
          indentBasis != null &&
          (text.includes("\n") || !selection.cursor.hasPrecedingCharactersOnLine())
        ) {
          options.indentBasis = indentBasis;
        } else {
          options.indentBasis = null;
        }

        const pasteStart = selection.getBufferRange().start;
        const indentPastedText =
          (fullLine && selection.isEmpty()) ||
          require("../../text/text-source").rangeIsBlank(
            editor.buffer.getTextSnapshot(),
            editor.buffer.characterIndexForPosition([pasteStart.row, 0]),
            editor.buffer.characterIndexForPosition(pasteStart),
          );
        // Blank pasted text has no syntax to reindent. A later correction
        // would recreate trailing spaces an insertion observer just removed.
        const autoIndent = options.autoIndent && /\S/.test(text);
        const insertionOptions = autoIndent ? options : { ...options, autoIndent: false };
        let range;
        if (fullLine && selection.isEmpty()) {
          const oldPosition = selection.getBufferRange().start;
          selection.setBufferRange([
            [oldPosition.row, 0],
            [oldPosition.row, 0],
          ]);
          range = selection.insertText(text, insertionOptions);
          const newPosition = oldPosition.translate([1, 0]);
          selection.setBufferRange([newPosition, newPosition]);
        } else {
          range = selection.insertText(text, insertionOptions);
        }

        if (
          languageMode.shouldParseSynchronously?.() &&
          indentPastedText &&
          autoIndent &&
          text.includes("\n")
        ) {
          const marker = editor.markBufferRange(range);
          try {
            const endRow = range.end.row - (range.end.column === 0 ? 1 : 0);
            editor.autoIndentBufferRows(range.start.row, endRow, {
              ...options,
              isPastedText: true,
            });
            range = marker.getBufferRange();
            insertedSource = editor.buffer.getTextSnapshotInRange(range);
          } finally {
            marker.destroy();
          }
        } else if (
          languageMode.atTransactionEnd &&
          indentPastedText &&
          autoIndent &&
          text.includes("\n")
        ) {
          // The `autoIndent` option as passed to `Selection#insertText` has no
          // effect in `TreeSitterLanguageMode` because it asks what the
          // right indent level would be for the given text _before_ inserting
          // it, and that question can't be answered because the text isn't part
          // of the buffer yet and can't be parsed.
          //
          // The good news is that we can wait until the transaction's done;
          // we'll know the extent of the buffer involved in the paste, so we can
          // auto-indent those rows once they're in the buffer and reflected in
          // the parse tree. Notify insertion now: cancellation or a failed
          // indentation query must not hide an edit that already happened.
          //
          // We can also use this technique to format text as required by the
          // `editor:paste-without-reformatting` command. Instead of
          // getting the suggested indent level for each row of the pasted text,
          // we get the suggested indent level of the first row, then alter each
          // succeeding row's level by the same amount.
          //
          pendingIndents.push({
            marker: editor.markBufferRange(range),
            options: { ...options, isPastedText: true },
          });
        }
        const event = insertedSource
          ? require("./snapshots").insertedSourceEvent(insertedSource, range)
          : { text, range };
        editor.emitWillPublishTextInsertion(event);
        editor.emitter.emit("did-insert-text", event);
      };
      mutateSelections(editor, pasteSelection, 0, { text: clipboardText, metadata, options });
    } catch (error) {
      for (const { marker } of pendingIndents) marker.destroy();
      throw error;
    }
    if (pendingIndents.length) return editor.adjustPastedIndentation(pendingIndents, languageMode);
  };

  const clipboardData = clipboard.readWithMetadata();
  if (typeof clipboardData?.then !== "function") return paste(clipboardData);
  const publish = require("../input/input-queue").capturePublication(editor);
  return clipboardData.then((data) => {
    if (isCurrent()) return publish(() => paste(data));
  });
}

function adjustPastedIndentation(editor, pastes, languageMode) {
  const buffer = editor.buffer;
  const permissions = { bypassReadOnly: pastes.every(({ options }) => options.bypassReadOnly) };
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const epoch = languageMode.getSyntaxRequestEpoch?.();
  const controller = new AbortController();
  let revision = buffer.getTextRevision();
  let applying = false,
    appliedBatches = 0;
  const isCurrent = () =>
    !controller.signal.aborted &&
    canAdjustIndentation(editor, buffer, languageMode, permissions) &&
    buffer.getTextRevision() === revision &&
    languageMode.getSyntaxRequestEpoch?.() === epoch &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs;
  const changes = buffer.onDidApplyChanges(() => {
    // Accept our whitespace batch, but not a reentrant edit from an observer.
    if (!applying || ++appliedBatches > 1) controller.abort();
  });
  const adjustment = runCancellableGrammarOperation(
    editor,
    languageMode,
    controller.signal,
    undefined,
    async () => {
      if (languageMode.suggestedIndentForPastedRanges) {
        if (!isCurrent()) return;
        await (languageMode.atGrammarSettlement?.() ?? languageMode.atTransactionEnd());
        if (!isCurrent() || pastes.some(({ marker }) => marker.isDestroyed() || !marker.isValid()))
          return;
        const ranges = pastes.map(({ marker, options }) => {
          const range = marker.getBufferRange();
          return {
            startRow: range.start.row,
            endRow: range.end.row - (range.end.column === 0 ? 1 : 0),
            options,
          };
        });
        const indents = await languageMode.suggestedIndentForPastedRanges(ranges, tabLength, {
          signal: controller.signal,
        });
        if (!isCurrent() || pastes.some(({ marker }) => marker.isDestroyed() || !marker.isValid()))
          return;
        applying = true;
        appliedBatches = 0;
        try {
          editor.transact(() => {
            const combined = new Map();
            const combine = ranges.every(({ options }) => !options.preserveLeadingWhitespace);
            for (const { startRow, endRow, options } of ranges) {
              const owned = new Map();
              for (let row = startRow; row <= endRow; row++)
                if (indents?.has(row)) owned.set(row, indents.get(row));
              if (combine) {
                for (const [row, indent] of owned) combined.set(row, indent);
              } else editor.applyIndentationLevels(owned, options);
            }
            if (combined.size) editor.applyIndentationLevels(combined);
          });
        } finally {
          applying = false;
        }
        if (controller.signal.aborted) return;
        if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
        return;
      }
      for (const { marker, options } of pastes) {
        if (!isCurrent()) return;
        await (languageMode.atGrammarSettlement?.() ?? languageMode.atTransactionEnd());
        if (!isCurrent() || marker.isDestroyed() || !marker.isValid()) return;
        const range = marker.getBufferRange();
        const endRow = range.end.row - (range.end.column === 0 ? 1 : 0);
        const indents = await languageMode.suggestedIndentForBufferRows?.(
          range.start.row,
          endRow,
          tabLength,
          options,
          { signal: controller.signal },
        );
        if (!isCurrent() || marker.isDestroyed() || !marker.isValid()) return;
        const owned =
          indents &&
          new Map([...indents].filter(([row]) => row >= range.start.row && row <= endRow));
        applying = true;
        appliedBatches = 0;
        try {
          editor.applyIndentationLevels(owned, options);
        } finally {
          applying = false;
        }
        if (controller.signal.aborted) return;
        if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
        revision = buffer.getTextRevision();
      }
    },
  );
  return editor.trackIndentation(
    handleIndentationErrors(adjustment, isCurrent).finally(() => {
      changes.dispose();
      controller.abort();
      for (const { marker } of pastes) marker.destroy();
    }),
  );
}

module.exports = { pasteText, adjustPastedIndentation, copySelections };
