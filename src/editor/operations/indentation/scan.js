"use strict";

const { autoIndentRanges, mergeRanges } = require("../auto-indent");
const { canPrepareInputIndentation } = require("../../../syntax/worker/protocol");

// Keep independent pastes independent, but never reindent the same row twice.
function rowRanges(records) {
  const ranges = [];
  for (const { marker, indent } of records) if (indent) ranges.push(marker.getBufferRange());
  ranges.sort((a, b) => a.start.compare(b.start));
  const result = [];
  for (const range of ranges) {
    const start = range.start.row,
      end = range.end.row - (range.end.column === 0 ? 1 : 0);
    if (end < start) continue;
    const last = result.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

function affectedRows(staged, data, { mutation, records }) {
  if (mutation) return mutation.ranges;
  if (data.move)
    return mergeRanges(
      staged
        .getSelectionsOrderedByBufferPosition()
        .map((selection) => selection.getBufferRowRange()),
    );
  return rowRanges(records);
}

// The history stores original coordinates. The worker applies each change to
// the result of its predecessor, so its offsets include the running delta.
function changesForWorker(draft, checkpoint, source) {
  let delta = 0;
  return draft.getChangesSinceCheckpoint(checkpoint).map((change) => {
    const start = source.offsetAt(change.oldRange.start),
      end = source.offsetAt(change.oldRange.end);
    const inserted = change.newTextSource ?? change.newText;
    const result = {
      oldRange: change.oldRange,
      startIndex: start + delta,
      oldEndIndex: end + delta,
      newTextSource: inserted,
    };
    delta += inserted.length - (end - start);
    return result;
  });
}

function scanDraft(staged, ranges, data, options, request, { draft, mutation, checkpoint }) {
  const { mode, source, softTabs, tabLength, check, signal, isCurrent } = request;
  const changes = changesForWorker(draft, checkpoint, source);
  const indentationOptions = {
    softTabs,
    isPastedText: !data.move && !mutation,
    rowOptions: mutation?.rowOptions,
    preserveLeadingWhitespace: options.preserveLeadingWhitespace,
    insertedIndentLengths: options.insertedIndentLengths,
  };
  const inputIndentation =
    mutation &&
    typeof mode.prepareInputIndentation === "function" &&
    canPrepareInputIndentation(changes, ranges);
  // Input planning has one complete, bounded answer. Large mutations,
  // moves and pastes keep their cooperative range stream. Both answers
  // pass through the same validation and private-buffer application.
  const scanOptions = { ...indentationOptions, signal, isCurrent };
  draft.getLanguageMode().scanSuggestedIndentation = inputIndentation
    ? async function* () {
        const result = await mode.prepareInputIndentation({
          changes,
          ranges,
          tabLength,
          options: indentationOptions,
          signal,
          isCurrent,
        });
        check();
        if (result?.kind !== "ready" || !Array.isArray(result.levels))
          throw new TypeError("Invalid prepared input indentation result");
        yield result.levels;
      }
    : () =>
        typeof mode.scanPreparedIndentation === "function"
          ? mode.scanPreparedIndentation(changes, ranges, tabLength, scanOptions)
          : mode.scanDraftIndentation(draft, ranges, tabLength, scanOptions);
  return autoIndentRanges(
    staged,
    ranges,
    {
      ...options,
      signal,
      isPastedText: !data.move && !mutation,
      rowOptions: mutation?.rowOptions,
    },
    { boundedDraft: inputIndentation },
  );
}

module.exports = { affectedRows, scanDraft };
