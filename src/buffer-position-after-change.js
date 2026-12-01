const { compare, traverse, traversal } = require("./point-helpers");

module.exports = function bufferPositionAfterChange(position, change, projectionEdits) {
  if (Array.isArray(projectionEdits)) {
    for (const { oldStart, oldEnd, newEnd } of projectionEdits) {
      if (compare(position, oldStart) < 0) break;
      position = positionThroughEdit(position, oldStart, oldEnd, newEnd);
    }
    return position;
  }
  if (projectionEdits) return projectionEdits.mapPoint(position, true);
  return positionThroughEdit(
    position,
    change.oldRange.start,
    change.oldRange.end,
    change.newRange.end,
  );
};

// Unlike the sequential edits above, these edits also retain the original
// coordinates. Their sorted starts are an index for finding the last splice
// that can affect a point, without walking the unchanged prefix per tracker.
module.exports.indexIndependentEdits = function indexIndependentEdits(changes) {
  let touchingEnds;
  return {
    mapPoint(position) {
      if (compare(position, changes[0].oldStart) < 0) return position;
      let low = 1;
      let high = changes.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (compare(changes[middle].oldStart, position) <= 0) low = middle + 1;
        else high = middle;
      }

      const index = low - 1;
      const { oldEnd, newEnd } = changes[index];
      if (compare(position, oldEnd) >= 0) return traverse(newEnd, traversal(position, oldEnd));
      const cachedEnd = touchingEnds?.get(index);
      if (cachedEnd) return cachedEnd;
      const next = changes[index + 1];
      if (!next || compare(oldEnd, next.oldStart) !== 0) return newEnd;

      // Clamping inside a replaced span lands at its right edge. Each
      // touching splice also sees that point at its start and moves it again.
      return cacheRightEndOfTouchingEdits(changes, index, (touchingEnds ??= new Map()));
    },
  };
};

function cacheRightEndOfTouchingEdits(changes, first, ends) {
  let last = first + 1;
  while (
    !ends.has(last) &&
    last + 1 < changes.length &&
    compare(changes[last].oldEnd, changes[last + 1].oldStart) === 0
  ) {
    last++;
  }
  const end = ends.get(last) ?? changes[last].newEnd;
  for (let index = first; index < last; index++) ends.set(index, end);
  return end;
}

function positionThroughEdit(position, start, oldEnd, newEnd) {
  if (compare(position, start) < 0) return position;
  if (compare(position, oldEnd) < 0) return newEnd;
  return traverse(newEnd, traversal(position, oldEnd));
}
