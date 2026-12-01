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

function positionThroughEdit(position, start, oldEnd, newEnd) {
  if (compare(position, start) < 0) return position;
  if (compare(position, oldEnd) < 0) return newEnd;
  return traverse(newEnd, traversal(position, oldEnd));
}
