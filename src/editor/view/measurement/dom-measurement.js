const { isPairedCharacter } = require("../../../text/unicode");

// Each range belongs to the document that owns the measured nodes.
const measurementRanges = new WeakMap();

function measurementRange(node) {
  const ownerDocument = node?.ownerDocument ?? globalThis.document;
  let range = measurementRanges.get(ownerDocument);
  if (!range) {
    range = ownerDocument.createRange();
    measurementRanges.set(ownerDocument, range);
  }
  return range;
}
function clientRectForRange(textNode, startIndex, endIndex) {
  const rangeForMeasurement = measurementRange(textNode);
  rangeForMeasurement.setStart(textNode, startIndex);
  rangeForMeasurement.setEnd(textNode, endIndex);
  return rangeForMeasurement.getBoundingClientRect();
}

function clientRectsForTextNode(textNode, startIndex = null, endIndex = null) {
  const rangeForMeasurement = measurementRange(textNode);
  if (startIndex === null) {
    rangeForMeasurement.setStartBefore(textNode);
  } else {
    rangeForMeasurement.setStart(textNode, startIndex);
  }
  if (endIndex === null) {
    rangeForMeasurement.setEndAfter(textNode);
  } else {
    rangeForMeasurement.setEnd(textNode, endIndex);
  }
  return rangeForMeasurement.getClientRects();
}

function boundingClientRectForTextNodes(textNodes) {
  const rangeForMeasurement = measurementRange(textNodes[0]);
  rangeForMeasurement.setStartBefore(textNodes[0]);
  rangeForMeasurement.setEndAfter(textNodes[textNodes.length - 1]);
  return rangeForMeasurement.getBoundingClientRect();
}

function columnForUnidirectionalTextNodes(textNodes, targetClientLeft) {
  // Programmatic or drag queries can hit text outside the viewport. Inline
  // decorations also create gaps without text; search the nearest real edge.
  let nearestNode;
  let startColumn = 0;
  let nearestNodeStart = 0;
  let nearestLeft = targetClientLeft;
  let distance = Infinity;
  for (const node of textNodes) {
    if (!node.length) continue;
    for (const rect of clientRectsForTextNode(node)) {
      const edge = Math.max(rect.left, Math.min(rect.right, targetClientLeft));
      const delta = Math.abs(edge - targetClientLeft);
      if (delta < distance) {
        nearestNode = node;
        nearestNodeStart = startColumn;
        nearestLeft = edge;
        distance = delta;
      }
    }
    if (distance === 0) break;
    startColumn += node.length;
  }
  if (!nearestNode) return 0;

  // Unidirectional text has monotonically increasing glyph coordinates,
  // even when a font or decoration changes the width of those glyphs.
  let low = 0;
  let high = nearestNode.length - 1;
  const text = nearestNode.data;
  let offset = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const next = middle + (isPairedCharacter(text, middle) ? 2 : 1);
    const rect = clientRectForRange(nearestNode, middle, next);
    if (nearestLeft < rect.left) {
      high = middle - 1;
      offset = high;
    } else if (nearestLeft > rect.right) {
      low = next;
      offset = next;
    } else {
      offset = nearestLeft <= (rect.left + rect.right) / 2 ? middle : next;
      break;
    }
  }
  return nearestNodeStart + Math.max(0, offset);
}

// Search for a logical column using the same single visual position the editor
// uses to draw its caret. At a BiDi boundary Blink's pointer hit can choose a
// different affinity for the same column.
function closestCaretColumnForTextNodes(textNodes, target, lastColumn, anchors, snap, canUse) {
  let closestColumn;
  let closestDistance = Infinity;

  function canImprove(column, distance) {
    return distance < closestDistance || (distance === closestDistance && column < closestColumn);
  }

  function consider(column, left) {
    const distance = Math.abs(snap(left) - target);
    if (canImprove(column, distance) && canUse(column)) {
      closestColumn = column;
      closestDistance = distance;
    }
  }

  function considerOffset(node, startColumn, offset) {
    const column = startColumn + offset;
    if (anchors?.has(column)) return;
    const rect = clientRectForRange(node, offset, offset);
    if (rect.height > 0) consider(column, rect.left);
  }

  function distanceToInterior(node, start, end) {
    if (end - start < 2) return Infinity;
    // Both glyphs adjacent to an interior caret are inside this DOM range.
    // Keep its individual rects so gaps between visual runs can be pruned.
    // The endpoints must be tested separately because they can have another
    // affinity outside the range, at a directional boundary.
    let distance = Infinity;
    for (const rect of clientRectsForTextNode(node, start, end)) {
      const nearest = Math.max(snap(rect.left), Math.min(snap(rect.right), target));
      distance = Math.min(distance, Math.abs(nearest - target));
      if (distance === 0) break;
    }
    return distance;
  }

  function searchInterior(node, startColumn, start, end, distance) {
    if (!canImprove(startColumn + start + 1, distance)) return;
    const middle = Math.floor((start + end) / 2);
    considerOffset(node, startColumn, middle);
    const first = distanceToInterior(node, start, middle);
    const second = distanceToInterior(node, middle, end);
    // Visit the nearer fragment first so its caret limits the search in the
    // other fragment, even when the fragments reverse visual order.
    if (first <= second) {
      searchInterior(node, startColumn, start, middle, first);
      searchInterior(node, startColumn, middle, end, second);
    } else {
      searchInterior(node, startColumn, middle, end, second);
      searchInterior(node, startColumn, start, middle, first);
    }
  }

  // An explicit caret anchor can be outside the text ranges that enclose
  // other carets, for example on the far edge of an inline label.
  for (const [column, anchor] of anchors ?? []) {
    if (column <= lastColumn) consider(column, anchor.getBoundingClientRect().left);
  }

  let startColumn = 0;
  let lastNode;
  for (const node of textNodes) {
    if (!node.length) continue;
    if (startColumn > lastColumn) break;
    const end = Math.min(node.length, lastColumn - startColumn);
    considerOffset(node, startColumn, 0);
    if (end > 0 && end < node.length) considerOffset(node, startColumn, end);
    searchInterior(node, startColumn, 0, end, distanceToInterior(node, 0, end));
    startColumn += node.length;
    lastNode = node;
  }
  // Between text nodes the caret uses the next node's start. At the end
  // of the DOM text it uses the right edge, as in forward caret measurement.
  if (lastNode && startColumn <= lastColumn && !anchors?.has(startColumn)) {
    const rect = clientRectForRange(lastNode, 0, lastNode.length);
    if (rect.height > 0) consider(startColumn, rect.right);
  }

  return closestColumn;
}

// Given the `TextNodes` that make up a screen line and a starting and ending
// column on that screen line, returns the `DOMRect`s that make up that
// range.
function clientRectsForTextNodes(textNodes, startColumn, endColumn) {
  const rangeForMeasurement = measurementRange(textNodes[0]);
  let [startTextNode, startOffset] = textNodeAndOffsetForColumn(textNodes, startColumn);
  let [endTextNode, endOffset] = textNodeAndOffsetForColumn(textNodes, endColumn);

  if (
    startTextNode === undefined ||
    endTextNode === undefined ||
    startOffset === undefined ||
    endOffset === undefined
  ) {
    return [];
  }

  rangeForMeasurement.setStart(startTextNode, startOffset);
  rangeForMeasurement.setEnd(endTextNode, endOffset);
  return consolidateClientRects(rangeForMeasurement.getClientRects());
}

// Returns whether two `DOMRect`s overlap. `epsilon` widens the comparison so
// rects separated by a sub-pixel seam still count; fonts with fractional
// glyph advances (common on Windows) produce adjacent inline boxes whose
// edges don't line up exactly.
function rectsOverlap(rectA, rectB, epsilon = 0) {
  if (rectA.right + epsilon < rectB.left) return false;
  if (rectA.left > rectB.right + epsilon) return false;
  if (rectA.top > rectB.bottom) return false;
  if (rectA.bottom < rectB.top) return false;
  return true;
}

function mergeOverlappingRects(rectA, rectB) {
  let x = Math.min(rectA.x, rectB.x);
  let y = Math.min(rectA.top, rectB.top);
  let left = Math.min(rectA.left, rectB.left);
  let right = Math.max(rectA.right, rectB.right);
  let width = right - left;
  let top = Math.min(rectA.top, rectB.top);
  let bottom = Math.max(rectA.bottom, rectB.bottom);
  let height = bottom - top;

  return { x, y, left, right, width, top, bottom, height };
}

// Given any number of `DOMRect`s that might overlap, consolidate them into
// a discrete number of `DOMRect`s that do not overlap. Rects within a pixel
// of one another are treated as contiguous so sub-pixel seams between inline
// boxes don't split a highlight; genuinely separate runs (e.g. RTL segments)
// sit much further apart.
function consolidateClientRects(clientRects) {
  let results = [];
  for (let i = 0; i < clientRects.length; i++) {
    let rect = clientRects[i];
    let previousRect = results[results.length - 1];
    if (previousRect && rectsOverlap(previousRect, rect, 1)) {
      results[results.length - 1] = mergeOverlappingRects(previousRect, rect);
    } else {
      results.push(rect);
    }
  }
  return results;
}

// Given the `TextNode`s that make up a line and a column offset, returns the
// correct `TextNode` and its internal offset suitable for bringing into
// `Range::setStart` or `Range::setEnd`.
function textNodeAndOffsetForColumn(textNodes, column) {
  let prev = 0;
  if (column === 0) return [textNodes[0], 0];

  for (let node of textNodes) {
    if (prev + node.length >= column) {
      return [node, column - prev];
    }
    // Not in this text node.
    prev += node.length;
  }
  return [undefined, undefined];
}

// Reverses the logic above; given a text node and an offset (and a collection
// of text nodes for a given line), figures out the correct column.
function columnForTextNodeAndOffset(activeTextNode, offset, allTextNodes) {
  if (allTextNodes.length === 1 && activeTextNode === allTextNodes[0]) return offset;

  let delta = 0;
  for (let i = 0; i < allTextNodes.length; i++) {
    if (allTextNodes[i] === activeTextNode) {
      return delta + offset;
    }
    delta += allTextNodes[i].length;
  }
  return -1;
}

// Given two `DOMRect`s, returns a `DOMRect`ish object that adjusts the
// coordinates of the first to be relative to the second.
function rectRelativeToOrigin(rect, origin) {
  return {
    left: rect.left - origin.left,
    top: rect.top - origin.top,
    width: rect.width,
    height: rect.height,
    bottom: rect.bottom - origin.top,
    right: rect.right - origin.left,
  };
}

module.exports = {
  boundingClientRectForTextNodes,
  clientRectForRange,
  clientRectsForTextNodes,
  closestCaretColumnForTextNodes,
  columnForTextNodeAndOffset,
  columnForUnidirectionalTextNodes,
  rectRelativeToOrigin,
};
