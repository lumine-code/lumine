"use strict";

const { autoIndentRanges, mergeRanges } = require("../auto-indent");
const draftIndentation = require("../../../syntax/indentation/draft-indentation");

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

function scanDraft(staged, ranges, data, options, request, { draft, mutation, checkpoint }) {
  const { mode, source, softTabs, tabLength, check, signal, isCurrent } = request;
  const isPastedText = !data.move && !mutation;
  const rowOptions = mutation?.rowOptions;
  const draftPlan = draftIndentation(mode, {
    draft,
    checkpoint,
    source,
    ranges,
    tabLength,
    interactive: Boolean(mutation),
    signal,
    isCurrent,
    check,
    options: {
      softTabs,
      isPastedText,
      rowOptions,
      preserveLeadingWhitespace: options.preserveLeadingWhitespace,
      insertedIndentLengths: options.insertedIndentLengths,
    },
  });
  if (!draftPlan) return;
  return autoIndentRanges(
    staged,
    ranges,
    { ...options, signal, isPastedText, rowOptions },
    { draftPlan },
  );
}

module.exports = { affectedRows, scanDraft };
