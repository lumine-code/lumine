const Point = require("../../text/point");
const { comparePoints } = require("./node-helpers");
const createTree = require("./rb-tree");

// A comparison function for a red-black tree that uses a point/range tuple as
// its key.
//
// We use this for folds. The primary indexing method of a fold is by point,
// but that point is one end of a range; and when two folds share a boundary,
// we need to be able to break the tie somehow.
function comparePointAndRangeBundles(bundleA, bundleB) {
  let [pointA, rangeA] = bundleA;
  let [pointB, rangeB] = bundleB;
  let pointComparison = comparePoints(pointA, pointB);
  if (pointComparison !== 0) {
    return pointComparison;
  }

  let aIsEnd = rangeA.end.isEqual(pointA);
  let bIsEnd = rangeB.end.isEqual(pointB);

  // If one range ends at the given point and the other starts at the given
  // point, then the one that ends should be handled earlier.
  if (aIsEnd !== bIsEnd) {
    return aIsEnd ? -1 : 1;
  }

  // Otherwise, the larger of the two ranges should be considered to begin
  // first and end last. (This comparison function does not envision ranges
  // that overlap but where one is not contained by the other; it's up to the
  // author of a `folds.scm` file to avoid those unusual scenarios, since they
  // break the mental model of how folds work.)
  if (rangeA.containsRange(rangeB)) {
    return aIsEnd ? 1 : -1;
  } else if (rangeB.containsRange(rangeA)) {
    return bIsEnd ? -1 : 1;
  }
  return 0;
}

function* foldsAtLevel(folds, goalLevel) {
  let boundaries = createTree(comparePointAndRangeBundles);
  let processed = 0;
  for (const fold of folds) {
    boundaries = boundaries.insert([fold.start, fold], { start: fold });
    boundaries = boundaries.insert([fold.end, fold], { end: fold });
    if (++processed % 256 === 0) yield;
  }

  const result = [];
  let level = 0;
  const iterator = boundaries.begin;
  while (iterator.key) {
    const { start, end } = iterator.value;
    if (start) {
      if (level === goalLevel) result.push(start);
      level++;
    } else if (end) {
      level--;
    }
    iterator.next();
    if (++processed % 256 === 0) yield;
  }
  return result;
}

function buildFoldRangeIndex(layers) {
  const entries = [];
  for (const layer of layers) {
    for (const range of layer.foldResolver.getAllFoldRanges()) {
      entries.push({ range, depth: layer.depth });
    }
  }
  entries.sort((a, b) => {
    return a.range.start.compare(b.range.start) || b.depth - a.depth;
  });

  let greatestEnd = Point.ZERO;
  for (const entry of entries) {
    greatestEnd = Point.max(greatestEnd, entry.range.end);
    entry.greatestEndThroughHere = greatestEnd;
  }
  return entries;
}

function foldContainingPoint(entries, point) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (entries[middle].range.start.row < point.row) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  let best = null;
  for (let i = low - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.greatestEndThroughHere.isLessThan(point)) break;
    if (!entry.range.containsPoint(point)) continue;
    if (
      !best ||
      entry.range.start.row > best.range.start.row ||
      (entry.range.start.row === best.range.start.row && entry.depth > best.depth)
    ) {
      best = entry;
    }
    if (best && i > 0 && entries[i - 1].range.start.row < best.range.start.row) break;
  }
  return best?.range ?? null;
}

module.exports = { foldsAtLevel, buildFoldRangeIndex, foldContainingPoint };
