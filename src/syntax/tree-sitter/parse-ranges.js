const Point = require("../../text/point");
const Range = require("../../text/range");

// Parse boundaries subdivide existing ranges without changing which text belongs
// to the language. Sparse cuts prevent repeated edits from retaining tiny pieces.
const MINIMUM_BOUNDARY_DISTANCE = 1024;
const MAX_INDEX = 0x7fffffff;

const DOCUMENT_RANGE = Object.freeze({
  startIndex: 0,
  startPosition: Object.freeze({ row: 0, column: 0 }),
  endIndex: MAX_INDEX,
  endPosition: Object.freeze({ row: MAX_INDEX, column: MAX_INDEX }),
});

function sameRanges(before, after) {
  if (after == null)
    return before.length === 1 && before[0].startIndex === 0 && before[0].endIndex === MAX_INDEX;
  return (
    before.length === after.length &&
    before.every((a, i) => {
      const b = after[i];
      return (
        a.startIndex === b.startIndex &&
        a.endIndex === b.endIndex &&
        a.startPosition.row === b.startPosition.row &&
        a.startPosition.column === b.startPosition.column &&
        a.endPosition.row === b.endPosition.row &&
        a.endPosition.column === b.endPosition.column
      );
    })
  );
}

// A parser endpoint can fall between CR and LF. Editor markers clip it to
// the visible end of the line. Remember that distinction on the individual
// marker so it survives shifts, reordering and mixed line endings.
const clippedLineBreaks = new WeakMap();

function trackParserRange(buffer, markers, range, existing) {
  // Finish all buffer reads before allocating or retargeting the marker.
  // The caller can only register it for rollback once this function returns.
  const clipped = buffer.clipRange(range);
  const start = clipped !== range && afterCarriageReturn(buffer, range.start, clipped.start);
  const end = clipped !== range && afterCarriageReturn(buffer, range.end, clipped.end);
  const marker = existing ?? markers.markRange(clipped);
  if (existing) marker.setRange(clipped);
  if (start || end) clippedLineBreaks.set(marker, { buffer, start, end });
  else if (existing) clippedLineBreaks.delete(marker);
  return marker;
}

function afterCarriageReturn(buffer, raw, clipped) {
  return (
    raw.column === clipped.column + 1 &&
    raw.row === clipped.row &&
    buffer.lineEndingForRow(raw.row) === "\r\n"
  );
}

function restoreColumn(buffer, point) {
  return buffer.lineLengthForRow(point.row) === point.column &&
    buffer.lineEndingForRow(point.row) === "\r\n"
    ? new Point(point.row, point.column + 1)
    : point;
}

function parserMarkerRange(marker) {
  const range = marker.getRange();
  const clipped = clippedLineBreaks.get(marker);
  if (!clipped) return range;
  return new Range(
    clipped.start ? restoreColumn(clipped.buffer, range.start) : range.start,
    clipped.end ? restoreColumn(clipped.buffer, range.end) : range.end,
  );
}

function rangeToTreeSitterRangeSpec(range, buffer) {
  // Tree-sitter positions can end between CR and LF. Buffer point clipping
  // would drop that CR, so preserve raw UTF-16 columns relative to row starts.
  let startIndex = buffer.characterIndexForPosition([range.start.row, 0]) + range.start.column;
  let endIndex = buffer.characterIndexForPosition([range.end.row, 0]) + range.end.column;
  let startPosition = { row: range.start.row, column: range.start.column };
  let endPosition = { row: range.end.row, column: range.end.column };

  return { startIndex, startPosition, endIndex, endPosition };
}

function splitIncludedRanges(
  includedRanges,
  boundaries,
  minimumDistance = MINIMUM_BOUNDARY_DISTANCE,
) {
  if (!boundaries.length || includedRanges?.length === 0) return includedRanges;
  const cuts = boundaries
    .filter(
      ({ index, position }) =>
        Number.isSafeInteger(index) &&
        index > 0 &&
        index < MAX_INDEX &&
        Number.isSafeInteger(position?.row) &&
        position.row >= 0 &&
        Number.isSafeInteger(position?.column) &&
        position.column >= 0,
    )
    .sort((left, right) => left.index - right.index);
  const ranges = includedRanges ?? [DOCUMENT_RANGE];
  const result = [];
  let cursor = 0;
  let changed = false;
  for (const range of ranges) {
    let startIndex = range.startIndex;
    let startPosition = range.startPosition;
    while (cursor < cuts.length && cuts[cursor].index <= startIndex) cursor++;
    while (cursor < cuts.length && cuts[cursor].index < range.endIndex) {
      const cut = cuts[cursor++];
      if (cut.index - startIndex < minimumDistance) continue;
      result.push({ startIndex, startPosition, endIndex: cut.index, endPosition: cut.position });
      startIndex = cut.index;
      startPosition = cut.position;
      changed = true;
    }
    result.push({
      startIndex,
      startPosition,
      endIndex: range.endIndex,
      endPosition: range.endPosition,
    });
  }
  return changed ? result : includedRanges;
}

function smallFragmentRegions(fragments) {
  const result = [];
  let first = null;
  let previous = null;
  let count = 0;
  for (const fragment of fragments) {
    const length = fragment.endIndex - fragment.startIndex;
    if (
      !Number.isSafeInteger(fragment.startIndex) ||
      !Number.isSafeInteger(fragment.endIndex) ||
      length <= 0 ||
      length >= MINIMUM_BOUNDARY_DISTANCE
    ) {
      first = previous = null;
      count = 0;
      continue;
    }
    if (
      !first ||
      previous.endIndex !== fragment.startIndex ||
      fragment.endIndex - first.startIndex > 4 * MINIMUM_BOUNDARY_DISTANCE
    ) {
      first = fragment;
      count = 0;
    }
    previous = fragment;
    if (++count === 64) {
      result.push({
        startIndex: first.startIndex,
        oldEndIndex: fragment.endIndex,
        newEndIndex: fragment.endIndex,
        startPosition: first.startPosition,
        oldEndPosition: fragment.endPosition,
        newEndPosition: fragment.endPosition,
      });
      if (result.length === 8) break;
      first = previous = null;
      count = 0;
    }
  }
  return result;
}

module.exports = {
  MINIMUM_BOUNDARY_DISTANCE,
  trackParserRange,
  parserMarkerRange,
  sameRanges,
  rangeToTreeSitterRangeSpec,
  smallFragmentRegions,
  splitIncludedRanges,
};
