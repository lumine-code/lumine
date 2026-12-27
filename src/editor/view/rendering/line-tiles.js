const LinesTileComponent = require("./lines-tile-component");
const LineComponent = require("./line-component");

function syncLineTiles(view) {
  const lineTilesElement = view.refs.lineTiles;
  const orderedElements = [view.highlightsComponent.element];
  const seenTileIds = new Set();
  const seenExtraLineKeys = new Set();

  if (view.hasInitialMeasurements) {
    const startRow = view.getRenderedStartRow();
    const endRow = view.getRenderedEndRow();
    syncVisibleTiles(view, startRow, endRow, seenTileIds, orderedElements);
    syncMeasurementLines(view, startRow, endRow, seenExtraLineKeys, orderedElements);
  }

  discardUnused(view.lineTileComponentsById, seenTileIds);
  discardUnused(view.extraLineComponentsByKey, seenExtraLineKeys);
  syncPlaceholder(view, orderedElements);
  orderedElements.push(view.refs.cursorsAndInput.element);

  orderChildren(lineTilesElement, orderedElements);
}

function syncVisibleTiles(view, startRow, endRow, seenTileIds, orderedElements) {
  const { lineComponentsByScreenLineId } = view;

  const rowsPerTile = view.getRowsPerTile();
  const tileWidth = view.getPhysicalScrollWidth();

  for (let i = 0; i < view.renderedTileStartRows.length; i++) {
    const tileStartRow = view.renderedTileStartRows[i];
    const tileEndRow = Math.min(endRow, tileStartRow + rowsPerTile);
    const tileHeight =
      view.pixelPositionBeforeBlocksForRow(tileEndRow) -
      view.pixelPositionBeforeBlocksForRow(tileStartRow);
    const tileId = view.idsByTileStartRow.get(tileStartRow);
    seenTileIds.add(tileId);

    const tileProps = {
      measuredContent: view.measuredContent,
      height: tileHeight,
      width: tileWidth,
      top: view.pixelPositionBeforeBlocksForRow(tileStartRow) - view.renderOriginTop,
      lineHeight: view.getLineHeight(),
      renderOriginLeft: view.renderOriginLeft,
      baseCharacterWidth: view.getBaseCharacterWidth(),
      renderedStartRow: startRow,
      tileStartRow,
      tileEndRow,
      screenLines: null,
      lineDecorations: null,
      textDecorations: null,
      blockDecorations: view.decorationsToRender.blocks.get(tileStartRow),
      displayLayer: view.props.model.displayLayer,
      nodePool: view.lineNodesPool,
      lineComponentsByScreenLineId,
      horizontalPixelPositionsByScreenLineId: view.horizontalPixelPositionsByScreenLineId,
      shapingUpdates: view.shapingUpdates,
      geometryUpdates: view.lineGeometryUpdates,
    };

    let tileComponent = view.lineTileComponentsById.get(tileId);
    const from = tileStartRow - startRow;
    const to = tileEndRow - startRow;
    // Most tiles survive a scroll or the second pass after measurements.
    // Compare their rows in place before allocating three new arrays.
    if (
      tileComponent?.canReuseRows(
        tileProps,
        view.renderedScreenLines,
        view.decorationsToRender,
        from,
        to,
      )
    ) {
      orderedElements.push(tileComponent.element);
      continue;
    }
    tileProps.screenLines = view.renderedScreenLines.slice(from, to);
    tileProps.lineDecorations = view.decorationsToRender.lines.slice(from, to);
    tileProps.textDecorations = view.decorationsToRender.text.slice(from, to);
    if (tileComponent) {
      tileComponent.update(tileProps);
    } else {
      tileComponent = new LinesTileComponent(tileProps);
      view.lineTileComponentsById.set(tileId, tileComponent);
    }
    orderedElements.push(tileComponent.element);
  }
}

function syncMeasurementLines(view, startRow, endRow, seenExtraLineKeys, orderedElements) {
  const { lineComponentsByScreenLineId } = view;
  view.extraRenderedScreenLines.forEach((screenLine, screenRow) => {
    if (screenRow < startRow || screenRow >= endRow) {
      const key = "extra-" + screenLine.id;
      seenExtraLineKeys.add(key);
      const decorations = view.extraLineDecorations.get(screenRow);

      const lineProps = {
        offScreen: true,
        renderOriginLeft: view.renderOriginLeft,
        baseCharacterWidth: view.getBaseCharacterWidth(),
        screenLine,
        screenRow,
        lineDecoration: decorations?.lineDecoration,
        textDecorations: decorations?.textDecorations,
        displayLayer: view.props.model.displayLayer,
        nodePool: view.lineNodesPool,
        lineComponentsByScreenLineId,
        horizontalPixelPositionsByScreenLineId: view.horizontalPixelPositionsByScreenLineId,
        shapingUpdates: view.shapingUpdates,
        geometryUpdates: view.lineGeometryUpdates,
      };

      let lineComponent = view.extraLineComponentsByKey.get(key);
      if (lineComponent) {
        lineComponent.update(lineProps);
      } else {
        lineComponent = new LineComponent(lineProps);
        view.extraLineComponentsByKey.set(key, lineComponent);
      }
      orderedElements.push(lineComponent.element);
    }
  });
}

function discardUnused(components, retained) {
  components.forEach((component, key) => {
    if (!retained.has(key)) {
      component.destroy();
      components.delete(key);
    }
  });
}

function syncPlaceholder(view, orderedElements) {
  const { model } = view.props;
  let placeholderText = null;
  if (model.isEmpty()) {
    placeholderText = model.getPlaceholderText();
  }
  if (placeholderText != null) {
    if (!view.placeholderTextElement) {
      view.placeholderTextElement = view.document.createElement("div");
      view.placeholderTextElement.className = "placeholder-text";
    }
    if (placeholderText !== view.lastPlaceholderText) {
      view.placeholderTextElement.textContent = placeholderText;
      view.lastPlaceholderText = placeholderText;
    }
    orderedElements.push(view.placeholderTextElement);
  } else if (view.placeholderTextElement) {
    view.placeholderTextElement.remove();
    view.placeholderTextElement = null;
    view.lastPlaceholderText = null;
  }
}

function orderChildren(lineTilesElement, orderedElements) {
  // Walk backwards so each element can be positioned before its successor
  // with a single insertBefore when it is new or out of order.
  let nextElement = null;
  for (let i = orderedElements.length - 1; i >= 0; i--) {
    const element = orderedElements[i];
    if (element.parentNode !== lineTilesElement || element.nextSibling !== nextElement) {
      // insertBefore detaches a connected element before re-inserting it,
      // and detaching the subtree that holds the focused hidden input
      // silently drops focus on `body`. That is not hypothetical: a package
      // that appends its own overlay into `.lines` (color-inline does) leaves
      // `cursorsAndInput` with a trailing sibling, so this walk repositions
      // it on the next render -- while it holds focus. moveBefore
      // repositions a connected node atomically, keeping focus intact.
      if (element.isConnected && lineTilesElement.isConnected) {
        lineTilesElement.moveBefore(element, nextElement);
      } else {
        lineTilesElement.insertBefore(element, nextElement);
      }
    }
    nextElement = element;
  }
}

module.exports = { syncLineTiles };
