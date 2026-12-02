const Point = require("./point");
const { rangeForNode } = require("./tree-sitter-node-helpers");
const { rangeToTreeSitterRangeSpec } = require("./tree-sitter-parse-ranges");

/**
 * Resolves the parts of a parent language layer that an injected parser can
 * consume. Save node coordinates so the ranges can outlive their syntax tree.
 *
 * @private
 */
class NodeRangeSet {
  constructor(previous, nodes, injectionPoint) {
    this.previous = previous;
    this.previousVersion = previous?.version;
    this.rootRangeSet = previous?.isRootLanguageRangeSet ? previous : previous?.rootRangeSet;
    this.newlinesBetween = injectionPoint.newlinesBetween;
    this.includeAdjacentWhitespace = injectionPoint.includeAdjacentWhitespace;
    this.includeChildren = injectionPoint.includeChildren;
    this.excludeChildrenLines = injectionPoint.excludeChildrenLines;

    // We shouldn't retain references to nodes here because the tree might get
    // disposed of later. Let's compile the information we need now while we're
    // sure the tree is fresh.
    this.nodeSpecs = [];
    for (let node of nodes) {
      this.nodeSpecs.push(this.getNodeSpec(node, !this.includeChildren));
    }
    this.nodeSpecs.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);
  }

  // Extracts the information we need from fresh tree nodes so that it's
  // guaranteed to survive even if the tree is destroyed.
  getNodeSpec(node, getChildren) {
    let { startIndex, endIndex, startPosition, endPosition } = node;
    let result = { startIndex, endIndex, startPosition, endPosition };
    if (getChildren && node.childCount > 0) {
      result.children = [];
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        result.children.push(this.getNodeSpec(child, false));
      }
    }
    return result;
  }

  getRanges(buffer) {
    const previousRanges = this.previous?.getRanges(buffer);
    let result = [];

    for (let node of this.nodeSpecs) {
      // An injection point isn't given the point at which the buffer ends, so
      // it's free to return an `endIndex` of `Infinity` here and rely on us to
      // clip it to the boundary of the buffer.
      if (node.endIndex === Infinity) {
        node = this._clipRange(node, buffer);
      }
      let position = node.startPosition,
        index = node.startIndex;

      if (node.children && !this.includeChildren) {
        // If `includeChildren` is `false`, we're effectively collecting all
        // the disjoint text nodes that are direct descendants of this node.
        let children = node.children;
        if (this.excludeChildrenLines) {
          children = [];
          for (const child of node.children) {
            if (child.endIndex <= child.startIndex) continue;
            const startPosition = Point.max(
              node.startPosition,
              new Point(child.startPosition.row, 0),
            );
            const nextRow = child.endPosition.row + (child.endPosition.column === 0 ? 0 : 1);
            const endPosition = Point.min(node.endPosition, buffer.clipPosition([nextRow, 0]));
            const startIndex = Math.max(
              node.startIndex,
              buffer.characterIndexForPosition(startPosition),
            );
            const endIndex = Math.min(node.endIndex, buffer.characterIndexForPosition(endPosition));
            if (endIndex <= startIndex) continue;
            const previous = children.at(-1);
            if (previous && startIndex <= previous.endIndex) {
              if (endIndex > previous.endIndex) {
                previous.endIndex = endIndex;
                previous.endPosition = endPosition;
              }
            } else children.push({ startIndex, endIndex, startPosition, endPosition });
          }
        }
        for (const child of children) {
          const nextIndex = child.startIndex;
          if (nextIndex > index) {
            this._pushRange(buffer, previousRanges, result, {
              startIndex: index,
              endIndex: nextIndex,
              startPosition: position,
              endPosition: child.startPosition,
            });
          }
          position = child.endPosition;
          index = child.endIndex;
        }
      }

      if (node.endIndex > index) {
        this._pushRange(buffer, previousRanges, result, {
          startIndex: index,
          endIndex: node.endIndex,
          startPosition: position,
          endPosition: node.endPosition,
        });
      }
    }

    if (this.includeAdjacentWhitespace && result.length > 1) {
      const rangesWithWhitespace = [result[0]];
      // Look at the region between each pair of results. If it's entirely
      // whitespace, include it in the range.
      for (let i = 1; i < result.length; i++) {
        let current = result[i],
          previous = result[i - 1];
        if (current.startIndex !== previous.endIndex) {
          let pseudoRange = {
            startPosition: previous.endPosition,
            startIndex: previous.endIndex,
            endPosition: current.startPosition,
            endIndex: current.startIndex,
          };
          if (
            require("./text-source-helpers").rangeIsBlank(
              buffer.getTextSnapshot(),
              previous.endIndex,
              current.startIndex,
            )
          ) {
            rangesWithWhitespace.push(pseudoRange);
          }
        }
        rangesWithWhitespace.push(current);
      }
      result = rangesWithWhitespace;
    }
    if (this.rootRangeSet && (this.newlinesBetween || this.includeAdjacentWhitespace)) {
      const clipped = [];
      const rootRanges = this.rootRangeSet.getRanges(buffer);
      for (const range of result) this._pushRange(buffer, rootRanges, clipped, range, false);
      result = clipped;
    }
    return this._consolidateRanges(result);
  }

  _clipRange(range, buffer) {
    // Convert this range spec to an actual `Range`, clip it, then convert it
    // back to a range spec with accurate `startIndex` and `endIndex` values.
    let clippedRange = buffer.clipRange(rangeForNode(range));
    return rangeToTreeSitterRangeSpec(clippedRange, buffer);
  }

  // Combine adjacent ranges to minimize the number of boundaries.
  _consolidateRanges(ranges) {
    if (ranges.length === 1) {
      return ranges;
    }
    let consolidated = [];
    let candidate;
    let lastIndex = ranges.length - 1;
    for (let i = 0; i < ranges.length; i++) {
      let range = ranges[i];
      if (!candidate) {
        candidate = range;
        continue;
      }
      if (candidate.endIndex === range.startIndex) {
        // Keep enlarging the last node for as long as subsequent nodes are
        // adjacent to it.
        candidate = {
          startIndex: candidate.startIndex,
          startPosition: candidate.startPosition,
          endIndex: range.endIndex,
          endPosition: range.endPosition,
        };
        if (i === lastIndex) {
          consolidated.push(candidate);
        }
      } else {
        // We found a disjoint range, so push our candidate into the result set
        // and promote a new candidate (unless we're at the end).
        consolidated.push(candidate);
        if (i === lastIndex) {
          consolidated.push(range);
        } else {
          candidate = range;
        }
      }
    }

    return consolidated;
  }

  _pushRange(buffer, previousRanges, newRanges, newRange, allowNewline = true) {
    if (!previousRanges) {
      if (allowNewline && this.newlinesBetween) {
        const { startIndex, startPosition } = newRange;
        this._ensureNewline(buffer, newRanges, startIndex, startPosition);
      }
      newRanges.push(newRange);
      return;
    }

    let low = 0;
    let high = previousRanges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (previousRanges[middle].endIndex <= newRange.startIndex) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    for (let i = low; i < previousRanges.length; i++) {
      const previousRange = previousRanges[i];
      if (previousRange.endIndex <= newRange.startIndex) continue;
      if (previousRange.startIndex >= newRange.endIndex) break;
      const startIndex = Math.max(previousRange.startIndex, newRange.startIndex);
      const endIndex = Math.min(previousRange.endIndex, newRange.endIndex);
      const startPosition = Point.max(previousRange.startPosition, newRange.startPosition);
      const endPosition = Point.min(previousRange.endPosition, newRange.endPosition);
      if (allowNewline && this.newlinesBetween) {
        this._ensureNewline(buffer, newRanges, startIndex, startPosition);
      }
      newRanges.push({ startIndex, endIndex, startPosition, endPosition });
    }
  }

  // For injection points with `newlinesBetween` enabled, ensure that a
  // newline is included between each disjoint range.
  _ensureNewline(buffer, newRanges, startIndex, startPosition) {
    const lastRange = newRanges[newRanges.length - 1];
    if (lastRange && lastRange.endPosition.row < startPosition.row) {
      const newlineStart = new Point(
        startPosition.row - 1,
        buffer.lineLengthForRow(startPosition.row - 1),
      );
      const newlineIndex = buffer.characterIndexForPosition(newlineStart);
      const overlapsPrevious = lastRange.endIndex > newlineIndex;
      newRanges.push({
        startPosition: overlapsPrevious ? lastRange.endPosition : newlineStart,
        endPosition: new Point(startPosition.row, 0),
        // Include CRLF exactly once, even when the previous node already owns CR.
        startIndex: Math.max(lastRange.endIndex, newlineIndex),
        endIndex: startIndex - startPosition.column,
      });
    }
  }
}

module.exports = NodeRangeSet;
