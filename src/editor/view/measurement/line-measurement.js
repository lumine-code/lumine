const Point = require("../../../text/point");
const { mayReorderText } = require("../../../text/unicode");
const { roundToPhysicalPixelBoundary } = require("../component-helpers");
const {
  boundingClientRectForTextNodes,
  clientRectForRange,
  closestCaretColumnForTextNodes,
  columnForTextNodeAndOffset,
  columnForUnidirectionalTextNodes,
} = require("./dom-measurement");

const bidirectionalScreenLines = new WeakMap();

function measureHorizontalPositionsOnLine(
  view,
  lineNode,
  textNodes,
  columnsToMeasure,
  positions,
  screenLine,
  screenRow,
) {
  // A retired/rebuilt line or an external renderer may temporarily have no
  // text nodes. There is no glyph geometry to cache until its DOM is ready.
  if (!lineNode || !textNodes?.length) return;
  let lineNodeClientLeft;
  const startColumn = screenLine?.startScreenColumn || 0;
  let textNodeStartColumn = startColumn;
  let textNodesIndex = 0;
  let lastTextNodeRight = null;

  columnLoop: for (let columnsIndex = 0; columnsIndex < columnsToMeasure.length; columnsIndex++) {
    const nextColumnToMeasure = columnsToMeasure[columnsIndex];
    if (columnsIndex && nextColumnToMeasure === columnsToMeasure[columnsIndex - 1]) continue;
    if (
      screenLine?.startScreenColumn != null &&
      (nextColumnToMeasure < startColumn ||
        nextColumnToMeasure > startColumn + screenLine.lineText.length)
    ) {
      if (!view.props.model.displayLayer.requiresScreenLineWindow(screenRow)) continue;
      positions.set(
        nextColumnToMeasure,
        view.props.model.displayLayer.pixelColumnForScreenColumn(screenRow, nextColumnToMeasure) *
          view.getBaseCharacterWidth(),
      );
      continue;
    }
    while (textNodesIndex < textNodes.length) {
      const textNode = textNodes[textNodesIndex];
      const textNodeEndColumn = textNodeStartColumn + textNode.length;

      if (nextColumnToMeasure < textNodeEndColumn) {
        // We grab a zero-width `DOMRect` at this position. This ensures we
        // won't span any directional shifts in the text (LTR to RTL or vice
        // versa), meaning we'll get a proper measurement for where this
        // character starts.
        //
        // (If the line starts with RTL text, column 0 may not correspond to
        // an X-axis pixel position of 0.)
        let rect = clientRectForRange(
          textNode,
          nextColumnToMeasure - textNodeStartColumn,
          nextColumnToMeasure - textNodeStartColumn,
        );
        let clientPixelPosition = rect.left;
        if (lineNodeClientLeft == null) {
          lineNodeClientLeft = lineNode.getBoundingClientRect().left;
        }

        // Snap to the physical (device) pixel grid rather than whole CSS
        // pixels. On scaled displays this keeps cursors and selection edges
        // on the true glyph boundary (up to half a CSS pixel closer on
        // fractional-advance fonts) while staying aligned to hardware pixels
        // so carets render crisp. At a device pixel ratio of 1 this is
        // identical to Math.round, preserving the integer invariants the
        // width specs rely on.
        positions.set(
          nextColumnToMeasure,
          roundToPhysicalPixelBoundary(
            clientPixelPosition - lineNodeClientLeft + (view.renderOriginLeft || 0),
            view.window.devicePixelRatio,
          ),
        );
        continue columnLoop;
      } else {
        textNodesIndex++;
        textNodeStartColumn = textNodeEndColumn;
      }
    }

    if (lastTextNodeRight == null) {
      const lastTextNode = textNodes[textNodes.length - 1];
      lastTextNodeRight = clientRectForRange(lastTextNode, 0, lastTextNode.length).right;
    }

    if (lineNodeClientLeft == null) {
      lineNodeClientLeft = lineNode.getBoundingClientRect().left;
    }

    positions.set(
      nextColumnToMeasure,
      roundToPhysicalPixelBoundary(
        lastTextNodeRight - lineNodeClientLeft + (view.renderOriginLeft || 0),
        view.window.devicePixelRatio,
      ),
    );
  }
}

function screenRowForPixelPosition(view, top) {
  view.flushBlockProjection();
  return Math.min(
    view.rowForPixelPosition(top),
    view.props.model.getApproximateScreenLineCount() - 1,
  );
}

function screenPositionForPixelPosition(view, { top, left }, options) {
  const row = screenRowForPixelPosition(view, top);
  const { model } = view.props;

  let screenLine = view.renderedScreenLineForRow(row);
  if (!screenLine) {
    const preferredColumn = model.displayLayer.requiresScreenLineWindow(row)
      ? model.displayLayer.screenColumnForPixelColumn(
          row,
          left / (view.getBaseCharacterWidth() || 1),
        )
      : undefined;
    view.requestLineToMeasure(row, view.screenLineForRendering(row, preferredColumn));
    const autoscroll = view.updateSyncBeforeMeasuringContent();
    view.measureContentDuringUpdateSync(autoscroll);
    screenLine = view.renderedScreenLineForRow(row);
  }
  const rowLength = model.lineLengthForScreenRow(row);
  if (!rowLength) return Point(row, 0);

  const estimatedPosition = () =>
    Point(
      row,
      model.displayLayer.screenColumnForPixelColumn(
        row,
        left / (view.getBaseCharacterWidth() || 1),
      ),
    );
  const lineComponent = screenLine && view.lineComponentsByScreenLineId.get(screenLine.id);
  const textNodes = lineComponent?.textNodes;
  // The row may have been retired during a synchronous measurement update.
  if (!textNodes?.length) {
    return model.displayLayer.requiresScreenLineWindow(row) ? estimatedPosition() : Point(row, 0);
  }

  const startColumn = screenLine.startScreenColumn || 0;
  const endColumn = Math.min(rowLength, startColumn + screenLine.lineText.length);
  const linesClientRect = view.refs.lineTiles.getBoundingClientRect();
  const targetClientLeft = linesClientRect.left + Math.max(0, left) - (view.renderOriginLeft || 0);
  let mayBeBidirectional = bidirectionalScreenLines.get(screenLine);
  if (mayBeBidirectional === undefined) {
    mayBeBidirectional = mayReorderText(screenLine.lineText);
    bidirectionalScreenLines.set(screenLine, mayBeBidirectional);
  }

  let bounds;
  if (!mayBeBidirectional) {
    // A drag often crosses shorter lines. Use the character count only
    // to decide when to try the cheaper range measurement. The actual
    // bounds still decide where tabs and wider glyphs end.
    if (
      view.extendSelectionOnScroll &&
      endColumn === rowLength &&
      left > rowLength * view.getBaseCharacterWidth()
    ) {
      bounds = boundingClientRectForTextNodes(textNodes);
      if (targetClientLeft > bounds.right) return Point(row, rowLength);
    }
    // The native hit test is the fast path for visible, unidirectional text.
    const targetClientTop = linesClientRect.top + Math.max(0, top) - view.renderOriginTop;
    const range = view.document.caretRangeFromPoint(targetClientLeft, targetClientTop);
    if (range && textNodes.includes(range.startContainer)) {
      const { top, bottom } = range.getBoundingClientRect();
      if (targetClientTop >= top && targetClientTop <= bottom) {
        const column = columnForTextNodeAndOffset(
          range.startContainer,
          range.startOffset,
          textNodes,
        );
        return Point(row, Math.min(endColumn, startColumn + column));
      }
    }
  }

  bounds ??= boundingClientRectForTextNodes(textNodes);
  const beforeText = targetClientLeft < bounds.left;
  const afterText = targetClientLeft > bounds.right;
  // A windowed row only contains a slice of the text. Keep the display
  // layer's estimate for points toward parts of the row absent from the DOM.
  if (
    ((beforeText && startColumn > 0) || (afterText && endColumn < rowLength)) &&
    model.displayLayer.requiresScreenLineWindow(row, rowLength)
  ) {
    return estimatedPosition();
  }

  if (mayBeBidirectional) {
    const renderOrigin = view.renderOriginLeft || 0;
    const lineClientLeft = lineComponent.element.getBoundingClientRect().left;
    const devicePixelRatio = view.window.devicePixelRatio;
    const snap = (clientLeft) =>
      lineClientLeft +
      roundToPhysicalPixelBoundary(clientLeft - lineClientLeft + renderOrigin, devicePixelRatio) -
      renderOrigin;
    // Exclude synthetic tab cells and offsets the display layer clips out
    // of paired characters. Only test candidates that could win.
    const canUse = (column) => {
      column += startColumn;
      const clipped = model.clipScreenPosition([row, column], options);
      return clipped.row === row && clipped.column === column;
    };
    const column = closestCaretColumnForTextNodes(
      textNodes,
      targetClientLeft,
      endColumn - startColumn,
      lineComponent.cursorAnchors,
      snap,
      canUse,
    );
    return Point(row, startColumn + (column ?? 0));
  }

  if (beforeText) return Point(row, 0);
  if (afterText) return Point(row, rowLength);
  const column = columnForUnidirectionalTextNodes(textNodes, targetClientLeft);
  return Point(row, Math.min(endColumn, startColumn + column));
}

module.exports = {
  measureHorizontalPositionsOnLine,
  screenRowForPixelPosition,
  screenPositionForPixelPosition,
};
