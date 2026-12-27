const { CompositeDisposable } = require("@lumine-code/event-kit");
const { runCancellableGrammarOperation, resolveSyntaxResult } = require("./syntax-operation");
const { rowBounds } = require("../../text/indentation");
const RowOperations = require("./rows");
const { PieceTree } = require("../../text/model/text-model");
const { inspectRows, indentSource } = require("../../text/indentation");

const pause = () => new Promise((resolve) => setImmediate(resolve));

function mergeRanges(ranges) {
  const result = [];
  for (const [start, end] of ranges) {
    const last = result.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

async function equalPrefix(source, start, length, text, check) {
  if (length !== text.length) return false;
  if (!length) return true;
  const actual = source.subtext(start, start + length);
  const expected = typeof text === "string" ? new PieceTree(text) : text;
  const left = actual.reader(4096),
    right = expected.reader(4096);
  let deadline = performance.now() + 4;
  for (let offset = 0; offset < length;) {
    check();
    const a = left(offset),
      b = right(offset);
    const size = Math.min(a.length, b.length, length - offset);
    if (!size || a.slice(0, size) !== b.slice(0, size)) return false;
    offset += size;
    if (performance.now() >= deadline) {
      await pause();
      deadline = performance.now() + 4;
    }
  }
  return true;
}

async function autoIndentRanges(
  editor,
  ranges,
  options = {},
  { selections = null, draftPlan = null } = {},
) {
  if (!ranges.length) return;
  const buffer = editor.getBuffer(),
    mode = buffer.getLanguageMode();
  const source = buffer.getTextSnapshot(),
    expectedRevision = buffer.getTextRevision();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const current = editor.captureTextMutationGuard(options, selections);
  const isCurrent = () =>
    current() &&
    buffer.getLanguageMode() === mode &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs;
  const check = () => {
    if (options.signal?.aborted || !isCurrent())
      throw Object.assign(new Error("Indentation cancelled"), { name: "AbortError" });
  };
  check();
  if (mode.publicationPending && mode.atGrammarSettlement) await mode.atGrammarSettlement();
  check();
  if (!draftPlan && typeof mode.scanSuggestedIndentation !== "function")
    throw Object.assign(new Error("The language mode does not support streamed indentation"), {
      code: "ERR_INDENTATION_STREAM_UNAVAILABLE",
    });
  const inspect = inspectRows(source, tabLength, check);
  const planned = draftPlan
    ? draftPlan.scan()
    : mode.scanSuggestedIndentation(ranges, tabLength, {
        ...options,
        batchSize: 256,
        isCurrent,
        softTabs,
      });
  async function* edits() {
    let rangeIndex = 0,
      nextRow = ranges[0][0],
      deadline;
    for await (const batch of planned) {
      check();
      if (!Array.isArray(batch) || batch.length > 4096)
        throw new TypeError("Invalid streamed indentation batch");
      const changes = [];
      for (const entry of batch) {
        // Waiting for the first worker reply consumes no renderer CPU budget.
        // Keep the same deadline across later batches to preserve fairness.
        deadline ??= performance.now() + 4;
        if (!Array.isArray(entry) || entry.length !== 2)
          throw new TypeError("Invalid streamed indentation entry");
        const [row, level] = entry;
        if (
          !Number.isSafeInteger(row) ||
          row !== nextRow ||
          (level !== null &&
            (!Number.isFinite(level) ||
              level < 0 ||
              !Number.isSafeInteger(Math.ceil(level * tabLength))))
        )
          throw new RangeError("Indentation stream must cover every requested row in order");
        if (++nextRow > ranges[rangeIndex][1]) nextRow = ranges[++rangeIndex]?.[0];
        if (level !== null) {
          let info = inspect(row);
          if (info?.then) info = await info;
          const rowOptions = options.rowOptions?.get(row) ?? options;
          const endColumn = rowOptions.preserveLeadingWhitespace
            ? (rowOptions.insertedIndentLengths?.get(row) ?? 0)
            : info.contentStart - info.start;
          if (
            !Number.isSafeInteger(endColumn) ||
            endColumn < 0 ||
            endColumn > info.contentStart - info.start
          )
            throw new RangeError("Inserted indentation must stay within the whitespace prefix");
          const text = indentSource(editor, level);
          if (!(await equalPrefix(source, info.start, endColumn, text, check)))
            changes.push({
              range: [
                [row, 0],
                [row, endColumn],
              ],
              text,
            });
        }
        if (performance.now() >= deadline) {
          await pause();
          check();
          deadline = performance.now() + 4;
        }
      }
      if (changes.length) yield changes;
    }
    if (rangeIndex !== ranges.length) throw new RangeError("Incomplete indentation stream");
  }
  if (draftPlan?.bounded) {
    // Interactive input has one bounded reply and a private draft. Validate
    // the full plan before editing it, using the in-memory batch operation.
    const changes = [];
    for await (const batch of edits()) changes.push(...batch);
    check();
    const changed = editor.withAutomaticIndentation(() =>
      buffer.setTextInIndependentRanges(changes, { expectedRevision }),
    );
    return { changed, revision: buffer.getTextRevision() };
  }
  let committedRevision;
  const changed = await buffer.applyTextEdits(edits(), {
    expectedRevision,
    isCurrent,
    signal: options.signal,
    didCommit: () => {
      committedRevision = buffer.getTextRevision();
    },
    withCommit: (publish) =>
      editor.withAutomaticIndentation(() => {
        publish();
        if (options.groupWithPrevious && buffer.getTextRevision() === committedRevision)
          buffer.groupLastChanges();
      }),
  });
  return { changed: Boolean(changed), revision: buffer.getTextRevision() };
}

function canAdjustIndentation(editor, buffer, languageMode, options) {
  return (
    !editor.isDestroyed() &&
    (options?.bypassReadOnly || !editor.isReadOnly()) &&
    editor.buffer === buffer &&
    !buffer.isDestroyed() &&
    buffer.getLanguageMode() === languageMode &&
    !languageMode.destroyed
  );
}

function handleIndentationErrors(promise, isCurrent) {
  const adjustment = promise.catch((error) => {
    if (!isCurrent()) return;
    console.error("Failed to adjust editor indentation", error);
    throw error;
  });
  adjustment.catch(() => {});
  return adjustment;
}

function adjustNewlineIndentation(
  editor,
  markers,
  languageMode,
  baselines = new Map(),
  inputOptions = {},
) {
  const buffer = editor.buffer;
  const revision = buffer.getTextRevision();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const options = {
    preserveLeadingWhitespace: true,
    skipBlankLines: false,
    comparisonRowIndents: new Map(),
    bypassReadOnly: inputOptions.bypassReadOnly,
  };
  const isCurrent = () =>
    canAdjustIndentation(editor, buffer, languageMode, options) &&
    buffer.getTextRevision() === revision &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs &&
    !inputOptions.signal?.aborted;
  const cleanup = () => {
    for (const marker of markers) marker.destroy();
  };
  const apply = () => {
    if (!isCurrent()) return;
    const rows = [
      ...new Set(
        markers
          .filter((marker) => marker.isValid())
          .map((marker) => marker.getHeadBufferPosition().row),
      ),
    ].sort((a, b) => a - b);
    if (!rows.length) return;
    for (const marker of markers) {
      if (marker.isValid() && baselines.has(marker))
        options.comparisonRowIndents.set(marker.getHeadBufferPosition().row, baselines.get(marker));
    }
    const contextualInput =
      rows.length > 1 && typeof languageMode.suggestedIndentForInputRows === "function";
    // Query one projected pre-edit forest, retaining syntax relationships
    // while every cursor's proposed split is visible to row predicates.
    const planned = contextualInput
      ? languageMode.suggestedIndentForInputRows(rows, tabLength, {
          ...options,
          softTabs,
          inputSnapshot: inputOptions.inputSnapshot,
          inputChanges: inputOptions.inputChanges,
          signal: inputOptions.signal,
          isCurrent,
          rowOptions: new Map(
            rows.map((row) => [
              row,
              {
                preserveLeadingWhitespace: true,
                skipBlankLines: false,
                comparisonRowIndent: options.comparisonRowIndents.get(row),
                comparisonRowIndentCaptured: options.comparisonRowIndents.has(row),
              },
            ]),
          ),
        })
      : languageMode.suggestedIndentForBufferRowsAtRows(rows, tabLength, options);
    return resolveSyntaxResult(planned, (indents) => {
      if (!indents || !isCurrent()) return;
      editor.applyIndentationLevels(indents, options);
      if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
    });
  };
  let adjustment;
  try {
    adjustment =
      !languageMode.publicationPending && !languageMode.asynchronousSyntax
        ? apply()
        : Promise.resolve(languageMode.atGrammarSettlement()).then(apply);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (typeof adjustment?.then !== "function") {
    cleanup();
    return adjustment;
  }
  let pending;
  pending = handleIndentationErrors(adjustment, isCurrent).finally(() => {
    cleanup();
    if (editor.autoIndentAtTransactionEndPromise === pending)
      editor.autoIndentAtTransactionEndPromise = null;
  });
  editor.autoIndentAtTransactionEndPromise = pending;
  pending.catch(() => {});
  return pending;
}

function indentSelections(editor, selections, options) {
  selections = [...selections];
  options = { ...options };
  const previous = editor.pendingTabIndentIntent;
  if (
    previous?.isCurrent() &&
    previous.options.autoIndent === options.autoIndent &&
    previous.options.bypassReadOnly === options.bypassReadOnly &&
    selections.length === previous.selections.length &&
    selections.every((selection, index) => selection === previous.selections[index])
  ) {
    previous.repeats++;
    return previous.promise;
  }
  previous?.controller.abort();
  const buffer = editor.buffer,
    mode = buffer.getLanguageMode();
  const revision = buffer.getTextRevision(),
    epoch = mode.getSyntaxRequestEpoch?.();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const count = editor.getCursorCount();
  const ranges = new Map(selections.map((selection) => [selection, selection.getBufferRange()]));
  let intent, controller;
  const isCurrent = () =>
    canAdjustIndentation(editor, buffer, mode, options) &&
    !controller?.signal.aborted &&
    (!intent || editor.pendingTabIndentIntent === intent) &&
    buffer.getTextRevision() === revision &&
    mode.getSyntaxRequestEpoch?.() === epoch &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs &&
    editor.getCursorCount() === count &&
    selections.every(
      (selection) =>
        !selection.destroyed && selection.getBufferRange().isEqual(ranges.get(selection)),
    );
  const rows = [
    ...new Set(
      selections
        .filter((selection) => selection.canAutoIndentAtCursor())
        .map((selection) => ranges.get(selection).start.row),
    ),
  ].sort((a, b) => a - b);
  const plan = () => {
    if (mode.suggestedIndentForBufferRowsAtRows)
      return mode.suggestedIndentForBufferRowsAtRows(rows, tabLength, { isReindenting: false });
    const hints = new Map();
    for (const row of rows) {
      if (!isCurrent()) return null;
      hints.set(row, mode.suggestedIndentForBufferRow?.(row, tabLength));
    }
    return [...hints.values()].some((hint) => hint?.then)
      ? Promise.all([...hints].map(async ([row, hint]) => [row, await hint])).then(
          (entries) => new Map(entries),
        )
      : hints;
  };
  const planned =
    mode.publicationPending && !mode.asynchronousSyntax
      ? Promise.resolve(mode.atGrammarSettlement()).then(() => (isCurrent() ? plan() : null))
      : plan();
  const apply = (indents) => {
    if (!isCurrent() || !editor.ensureWritable("indent", options)) return;
    return editor.transact(() => {
      for (let repeat = 0; repeat < (intent?.repeats ?? 1); repeat++) {
        editor.mutateSelectedText((selection) => {
          const range = ranges.get(selection);
          if (range)
            return selection.indent({
              ...options,
              suggestedIndent: indents?.get(range.start.row),
            });
        });
      }
    });
  };
  if (!planned?.then) return apply(planned);
  controller = new AbortController();
  const subscriptions = new CompositeDisposable(
    buffer.onDidApplyChanges(() => controller.abort()),
    editor.onDidChangeSelectionBufferRange(() => {
      if (!isCurrent()) controller.abort();
    }),
  );
  intent = { selections, options, isCurrent, controller, repeats: 1 };
  editor.pendingTabIndentIntent = intent;
  const adjustment = runCancellableGrammarOperation(
    editor,
    mode,
    controller.signal,
    null,
    () => planned,
  )
    .then((indents) => {
      subscriptions.dispose();
      return apply(indents);
    })
    .catch((error) => {
      if (error.name !== "AbortError") throw error;
    });
  intent.promise = editor.trackIndentation(
    handleIndentationErrors(adjustment, isCurrent).finally(() => {
      subscriptions.dispose();
      if (editor.pendingTabIndentIntent === intent) editor.pendingTabIndentIntent = null;
    }),
  );
  return intent.promise;
}

function autoIndentBufferRow(editor, bufferRow, options) {
  const buffer = editor.buffer;
  const requestedRevision = buffer.getTextRevision();
  const languageMode = buffer.getLanguageMode();
  const isCurrent = () => canAdjustIndentation(editor, buffer, languageMode, options);
  const indentLevel = editor.suggestedIndentForBufferRow(bufferRow, options);
  if (indentLevel?.then) {
    // The language mode may go async if it can't answer our question
    // immediately. If it fulfills with a number, that's our indent level. If
    // it fulfills with `undefined`, it means it couldn't give us an answer
    // because of further changes in the same transaction, meaning we should
    // schedule an auto-indent for the entire range affected by the
    // transaction.
    return editor.trackIndentation(
      handleIndentationErrors(
        Promise.resolve(indentLevel).then((indentLevel) => {
          if (!isCurrent() || buffer.getTextRevision() !== requestedRevision) return;
          if (Number.isFinite(indentLevel) && indentLevel >= 0) {
            const revision = buffer.getTextRevision();
            const range = editor.withAutomaticIndentation(() =>
              editor.setIndentationForBufferRow(bufferRow, indentLevel, options),
            );
            if (isCurrent() && buffer.getTextRevision() !== revision) buffer.groupLastChanges();
            return range;
          } else if (indentLevel === undefined) {
            editor.scheduleIndentAdjustment(true, options);
          }
        }),
        isCurrent,
      ),
      languageMode,
    );
  } else if (Number.isFinite(indentLevel) && indentLevel >= 0) {
    return editor.withAutomaticIndentation(() =>
      editor.setIndentationForBufferRow(bufferRow, indentLevel, options),
    );
  }
}

function autoIndentBufferRows(editor, startRow, endRow, options = {}) {
  const buffer = editor.buffer;
  const languageMode = buffer.getLanguageMode();
  const revision = buffer.getTextRevision();
  startRow = Math.max(0, startRow);
  endRow = Math.min(buffer.getLastRow(), endRow);
  if (
    endRow - startRow + 1 >= RowOperations.BULK_ROWS ||
    buffer.characterIndexForPosition([endRow, Infinity]) -
      buffer.characterIndexForPosition([startRow, 0]) >
      1024 * 1024
  )
    return editor.trackIndentation(
      autoIndentRanges(editor, [[startRow, endRow]], options),
      languageMode,
    );
  if (
    languageMode.publicationPending &&
    !languageMode.shouldParseSynchronously?.() &&
    languageMode.atGrammarSettlement
  ) {
    const isCurrent = () =>
      canAdjustIndentation(editor, buffer, languageMode, options) &&
      buffer.getTextRevision() === revision;
    return editor.trackIndentation(
      handleIndentationErrors(
        Promise.resolve(languageMode.atGrammarSettlement()).then(() => {
          if (isCurrent()) return editor.autoIndentBufferRows(startRow, endRow, options);
        }),
        isCurrent,
      ),
      languageMode,
    );
  }
  if (languageMode.suggestedIndentForBufferRows) {
    // In tree-sitter mode, we are fortunate that this command will only ever
    // be called at the ends of transactions, when the parse tree is clean.
    // But that's also why we should try to auto-indent this whole range
    // atomically. Compared to the naive version below, on a hypothetical
    // ten-line range, this will result in only one tree re-parse (after
    // we're done) rather than ten.
    const planned = languageMode.suggestedIndentForBufferRows(
      startRow,
      endRow,
      editor.getTabLength(),
      options,
    );

    const apply = (indents) => {
      // The language mode may not be able to indent the whole block
      // atomically. If not, we'll indent as much as we're able, then fall back
      // to the costlier approach.
      if (
        !canAdjustIndentation(editor, buffer, languageMode, options) ||
        buffer.getTextRevision() !== revision ||
        indents == null
      )
        return;
      const valid = new Map(
        [...indents].filter(
          ([row, indent]) =>
            row >= startRow &&
            row <= endRow &&
            Number.isInteger(row) &&
            Number.isFinite(indent) &&
            indent >= 0,
        ),
      );
      editor.withAutomaticIndentation(() =>
        editor.transact(() => {
          editor.applyIndentationLevels(valid, options);
          if (options.isPastedText) return;
          for (let row = startRow; row <= endRow; row++) {
            if (!indents.has(row)) editor.autoIndentBufferRow(row, options);
          }
        }),
      );
      return {
        changed: buffer.getTextRevision() !== revision,
        revision: buffer.getTextRevision(),
      };
    };
    if (planned?.then) {
      const isCurrent = () =>
        canAdjustIndentation(editor, buffer, languageMode, options) &&
        buffer.getTextRevision() === revision;
      return editor.trackIndentation(
        handleIndentationErrors(Promise.resolve(planned).then(apply), isCurrent),
        languageMode,
      );
    }
    return apply(planned);
  }
  let row = startRow;
  while (row <= endRow) {
    editor.autoIndentBufferRow(row, options);
    row++;
  }
}

function autoIndentBufferRowsAtRows(editor, rows, options = {}) {
  if (!editor.ensureWritable("autoIndentBufferRowsAtRows", options)) return;
  const buffer = editor.buffer;
  const mode = buffer.getLanguageMode();
  const revision = buffer.getTextRevision();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  rows = [...new Set(rows)]
    .filter((row) => Number.isInteger(row) && row >= 0 && row <= buffer.getLastRow())
    .sort((a, b) => a - b);
  if (!rows.length) return;
  if (
    rows.length >= RowOperations.BULK_ROWS ||
    rows.some((row) => buffer.lineLengthForRow(row) > 1024 * 1024)
  ) {
    return editor.trackIndentation(
      autoIndentRanges(editor, mergeRanges(rows.map((row) => [row, row])), options),
      mode,
    );
  }
  if (!mode.suggestedIndentForBufferRowsAtRows) {
    if (!canAdjustIndentation(editor, buffer, mode, options)) return;
    // Plain text derives each row from its predecessor, including the
    // indentation applied earlier in this same sparse operation.
    editor.withAutomaticIndentation(() =>
      editor.transact(() => {
        for (const row of rows) editor.autoIndentBufferRow(row, options);
      }),
    );
    const changed = buffer.getTextRevision() !== revision;
    if (changed && options.groupWithPrevious) buffer.groupLastChanges();
    return { changed, revision: buffer.getTextRevision() };
  }
  const wanted = new Set(rows);
  const isCurrent = () =>
    canAdjustIndentation(editor, buffer, mode, options) &&
    buffer.getTextRevision() === revision &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs;
  const apply = (indents) => {
    if (!indents || !isCurrent()) return;
    const valid = new Map([...indents].filter(([row]) => wanted.has(row)));
    editor.withAutomaticIndentation(() =>
      editor.transact(() => editor.applyIndentationLevels(valid, options)),
    );
    const changed = buffer.getTextRevision() !== revision;
    if (changed && options.groupWithPrevious) buffer.groupLastChanges();
    return { changed, revision: buffer.getTextRevision() };
  };
  const plan = () => mode.suggestedIndentForBufferRowsAtRows(rows, tabLength, options);
  const planned =
    mode.publicationPending && !mode.asynchronousSyntax
      ? Promise.resolve(mode.atGrammarSettlement()).then(() => (isCurrent() ? plan() : null))
      : plan();
  return planned?.then
    ? editor.trackIndentation(
        handleIndentationErrors(Promise.resolve(planned).then(apply), isCurrent),
        mode,
      )
    : apply(planned);
}

function applyIndentationLevels(
  editor,
  indents,
  { preserveLeadingWhitespace = false, insertedIndentLengths } = {},
) {
  if (!indents) return false;
  const buffer = editor.buffer;
  const revision = buffer.getTextRevision();
  const source = buffer.getTextSnapshot();
  const edits = [];
  const indentStrings = new Map();
  for (const [row, indent] of indents) {
    if (!Number.isInteger(row) || !Number.isFinite(indent) || indent < 0) continue;
    if (row < 0 || row >= source.lineCount) continue;
    const { start, end } = rowBounds(source, row);
    const endColumn = preserveLeadingWhitespace
      ? (insertedIndentLengths?.get(row) ?? 0)
      : RowOperations.leadingWhitespaceLength(source, start, end);
    if (!indentStrings.has(indent)) indentStrings.set(indent, indentSource(editor, indent));
    const text = indentStrings.get(indent);
    if (
      endColumn !== text.length ||
      !source
        .subtext(start, start + endColumn)
        .equals(typeof text === "string" ? new PieceTree(text) : text)
    )
      edits.push({
        range: [
          [row, 0],
          [row, endColumn],
        ],
        text,
      });
  }
  return editor.withAutomaticIndentation(() =>
    buffer.setTextInIndependentRanges(edits, { expectedRevision: revision }),
  );
}

function autoDecreaseIndentForBufferRow(editor, bufferRow, options = {}) {
  const buffer = editor.buffer;
  const requestedRevision = buffer.getTextRevision();
  const languageMode = buffer.getLanguageMode();
  const tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const epoch = languageMode.getSyntaxRequestEpoch?.();
  const isCurrent = () =>
    canAdjustIndentation(editor, buffer, languageMode, options) &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs &&
    languageMode.getSyntaxRequestEpoch?.() === epoch;
  const changesLevel = (level) =>
    Number.isFinite(level) && level >= 0 && level !== editor.indentationForBufferRow(bufferRow);
  if (!languageMode.suggestedIndentForEditedBufferRow) {
    return;
  }
  let indentLevel = languageMode.suggestedIndentForEditedBufferRow(
    bufferRow,
    editor.getTabLength(),
  );
  if (indentLevel?.then) {
    return editor.trackIndentation(
      handleIndentationErrors(
        Promise.resolve(indentLevel).then((indentLevel) => {
          if (!isCurrent() || buffer.getTextRevision() !== requestedRevision) return;
          // We have a stricter contract than `autoIndentBufferRow`: if
          // `suggestedIndentForEditedBufferRow` doesn't return a number, we
          // should ignore it. Otherwise we run the risk of dedenting something
          // that the user doesn't want dedented.
          if (changesLevel(indentLevel)) {
            const revision = buffer.getTextRevision();
            const range = editor.withAutomaticIndentation(() =>
              editor.setIndentationForBufferRow(bufferRow, indentLevel),
            );
            if (isCurrent() && buffer.getTextRevision() !== revision) buffer.groupLastChanges();
            return range;
          }
        }),
        isCurrent,
      ),
      languageMode,
    );
  } else {
    if (changesLevel(indentLevel))
      editor.withAutomaticIndentation(() =>
        editor.setIndentationForBufferRow(bufferRow, indentLevel),
      );
  }
}

function scheduleIndentAdjustment(editor, force = false, options = {}) {
  // Ensure that we schedule only one indent adjustment per
  // between-transaction interval. It might have already been done, in which
  // case we don't even need to try to schedule it.
  if (editor.didAdjustIndent) return;

  // If we're forcing this to run, replace the existing promise, because
  // there's no guarantee that the existing promise won't bail early.
  if (editor.autoIndentAtTransactionEndPromise && !force) return;

  const buffer = editor.buffer;
  const languageMode = buffer.getLanguageMode();
  if (!languageMode.atTransactionEnd) return;
  if (!force && languageMode.shouldParseSynchronously?.()) return;
  if (!force && languageMode.hasPendingIndentRequests && !languageMode.hasPendingIndentRequests())
    return;
  if (!languageMode.useAsyncParsing || !languageMode.useAsyncIndent) return;

  let pending;
  const isCurrent = () =>
    editor.autoIndentAtTransactionEndPromise === pending &&
    canAdjustIndentation(editor, buffer, languageMode, options);
  const adjustment = handleIndentationErrors(
    Promise.resolve(languageMode.atTransactionEnd()).then(async ({ range, autoIndentRequests }) => {
      if (!isCurrent() || !range || editor.didAdjustIndent) return;
      // When `force` is not `true`, will only try to auto-indent this
      // transaction's range if the language mode reports that one of its
      // suggested-indent methods was called during the transaction.
      if (autoIndentRequests === 0 && !force) return;

      const outcome = await editor.autoIndentBufferRows(range.start.row, range.end.row, {
        isReindenting: false,
        ...(options.bypassReadOnly ? { bypassReadOnly: true } : {}),
      });
      if (!isCurrent()) return;
      if (outcome?.changed && outcome.revision === buffer.getTextRevision())
        buffer.groupLastChanges();
      if (isCurrent()) editor.didAdjustIndent = true;
    }),
    isCurrent,
  );
  pending = runCancellableGrammarOperation(
    editor,
    languageMode,
    null,
    undefined,
    () => adjustment,
  ).finally(() => {
    if (editor.autoIndentAtTransactionEndPromise === pending) {
      editor.autoIndentAtTransactionEndPromise = null;
      editor.didAdjustIndent = false;
    }
  });
  editor.autoIndentAtTransactionEndPromise = pending;
  // Insertion callers do not await background indentation. Keep its actual
  // failure observable above without creating an unhandled rejection here.
  pending.catch(() => {});
  return pending;
}

module.exports = {
  canAdjustIndentation,
  handleIndentationErrors,
  adjustNewlineIndentation,
  indentSelections,
  autoIndentBufferRow,
  autoIndentBufferRows,
  autoIndentBufferRowsAtRows,
  applyIndentationLevels,
  autoDecreaseIndentForBufferRow,
  scheduleIndentAdjustment,
  mergeRanges,
  autoIndentRanges,
};
