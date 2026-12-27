"use strict";

// Each end may lie on either side of an insertion. Reconciliation checks the
// actual ranges reported by the new parser, including combined injections.
function variants(startLeft, startRight, endLeft, endRight) {
  const result = [];
  const add = (startIndex, endIndex) => {
    if (endIndex > startIndex) result.push({ startIndex, endIndex });
  };
  add(startLeft, endLeft);
  if (endRight !== endLeft) add(startLeft, endRight);
  if (startRight !== startLeft) {
    add(startRight, endLeft);
    if (endRight !== endLeft) add(startRight, endRight);
  }
  return result;
}

function mapOffset(offset, edit, right) {
  const { startIndex, oldEndIndex, newEndIndex } = edit;
  if (oldEndIndex > startIndex && offset === startIndex) return startIndex;
  if (offset < startIndex || (offset === startIndex && !right)) return offset;
  if (oldEndIndex > startIndex && offset === oldEndIndex) return newEndIndex;
  if (offset <= oldEndIndex) return right ? newEndIndex : startIndex;
  return offset + newEndIndex - oldEndIndex;
}

function sequential(edits) {
  return ({ startIndex, endIndex }) => {
    if (endIndex <= startIndex) return [];
    let startLeft = startIndex,
      startRight = startIndex;
    let endLeft = endIndex,
      endRight = endIndex;
    for (const edit of edits) {
      // Replacing an entire owner does not preserve its identity, even if the
      // new owner happens to have exactly the same range and grammar.
      if (
        edit.oldEndIndex > edit.startIndex &&
        edit.startIndex <= startLeft &&
        edit.oldEndIndex >= endRight
      )
        return [];
      startLeft = mapOffset(startLeft, edit, false);
      startRight = mapOffset(startRight, edit, true);
      endLeft = mapOffset(endLeft, edit, false);
      endRight = mapOffset(endRight, edit, true);
    }
    return variants(startLeft, startRight, endLeft, endRight);
  };
}

// The journal uses successive coordinates. For strictly separated edits the
// last edit starting before an endpoint accounts for every preceding shift.
// Touching edits can affect the same boundary twice and need exact replay.
module.exports = function snapshotRangeMapper(edits) {
  if (edits.length < 2) return sequential(edits);
  const starts = [];
  let delta = 0,
    previousEnd = -1;
  for (const edit of edits) {
    if (edit.startIndex <= previousEnd) return sequential(edits);
    starts.push(edit.startIndex - delta);
    delta += edit.newEndIndex - edit.oldEndIndex;
    previousEnd = edit.newEndIndex;
  }
  function preceding(offset) {
    let low = 0,
      high = starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (starts[middle] <= offset) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }
  function mapped(offset, index, right) {
    if (index < 0) return offset;
    const edit = edits[index];
    return mapOffset(offset + edit.startIndex - starts[index], edit, right);
  }
  return ({ startIndex, endIndex }) => {
    if (endIndex <= startIndex) return [];
    const first = preceding(startIndex);
    const last = preceding(endIndex);
    // A separating gap survives, so only a single replacement can remove
    // the whole owner. Compare its old extent in the original coordinates.
    if (
      first >= 0 &&
      first === last &&
      endIndex - starts[first] <= edits[first].oldEndIndex - edits[first].startIndex
    )
      return [];
    return variants(
      mapped(startIndex, first, false),
      mapped(startIndex, first, true),
      mapped(endIndex, last, false),
      mapped(endIndex, last, true),
    );
  };
};
