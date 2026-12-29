const LinesTileComponent = require("./lines-tile-component");
const LineComponent = require("./line-component");
const { UPDATE_MODE_SCROLL_TILES } = require("../component-helpers");

// Keep a bounded return path during one native gesture. Syntax publication
// can refresh unrelated lines in the meantime, so validate the screen-line
// identities and decoration slices again before restoring any saved tile.
const MAX_RECENT_ROWS = 144;

// Keep the regular grid for the gutter, block widgets and viewport limits.
// Between edits a plain text tile can start up to one tile before its grid
// point. Each tile still contains its grid point and ends where the next
// starts. This keeps whole runs of unchanged highlighted lines in their DOM
// parents instead of moving a row through every tile on each Enter or undo.
const shiftedStarts = new WeakMap();

function canShift(tile, view) {
  return (
    !tile.updating &&
    !tile.props.blockDecorations &&
    tile.props.displayLayer === view.props.model.displayLayer &&
    tile.element.isConnected &&
    tile.element.parentNode === view.refs.lineTiles &&
    tile.props.screenLines.length === tile.lineComponents.length &&
    tile.element.childNodes.length === tile.lineComponents.length &&
    !tile.element.contains(tile.element.ownerDocument.activeElement) &&
    tile.lineComponents.every(
      (line, i) =>
        !line.destroyed &&
        !line.cursorLinePinned &&
        line.ownsElement() &&
        line.element === tile.element.childNodes[i] &&
        line.props.screenLine === tile.props.screenLines[i] &&
        view.lineComponentsByScreenLineId.get(line.props.screenLine.id) === line,
    )
  );
}

// A normal keystroke or syntax refresh can replace a screen line. Only a
// surviving object at a different row is evidence of a shift. Sample once
// per tile, since a local edit within one tile already keeps its own rows.
function rowsShifted(view, startRow, rows) {
  for (let i = 0; i < view.renderedScreenLines.length; i += rows) {
    const screenLine = view.renderedScreenLines[i];
    const previous = view.lineComponentsByScreenLineId.get(screenLine.id)?.props;
    if (
      previous?.screenLine === screenLine &&
      !previous.offScreen &&
      previous.screenRow !== startRow + i
    )
      return true;
  }
  return false;
}

function tileStarts(view, startRow, updateMode) {
  const previous = shiftedStarts.get(view);
  if (view.measuredContent) return previous?.starts;
  const rows = view.getRowsPerTile();
  // An invalidated block still belongs to the view and can return before
  // the next measure pass. Keep the text and gutter grids aligned while
  // such an owner has no corresponding element to position.
  if (
    view.decorationsToRender.blocks.size ||
    view.blockDecorationStates.size !== view.blockDecorationElements.size ||
    (previous && previous.rows !== rows)
  ) {
    shiftedStarts.delete(view);
    return;
  }
  const { renderedScreenLines, lineTileComponentsById: tiles, idsByTileStartRow: ids } = view;
  const starts = previous?.starts;
  if (updateMode === UPDATE_MODE_SCROLL_TILES || !tiles.size || !rowsShifted(view, startRow, rows))
    return starts;

  const positions = new Map();
  for (let i = 0; i < renderedScreenLines.length; i++)
    positions.set(renderedScreenLines[i], startRow + i);
  const available = new Set(ids.values());
  const assigned = new Map();
  const next = new Map();
  for (const tile of tiles.values()) {
    if (!canShift(tile, view)) return starts;
    const first = positions.get(tile.props.screenLines[0]);
    if (first == null) continue;
    const slot = Math.ceil(first / rows) * rows;
    const id = ids.get(slot);
    if (!available.delete(id)) continue;
    assigned.set(tile, id);
    if (first !== slot) next.set(slot, first);
  }
  // Preserve insertion order. Moving a connected tile to a new sibling
  // position would invalidate the styles of all of its descendants.
  const ordered = [...tiles.values()];
  // A selection replacement can shrink the native wheel reserve in the
  // same frame that later lines shift. Assign live slots first. Retired
  // IDs let the ordinary cleanup release all unmatched tiles exactly once.
  if (tiles.size > ids.size) {
    const current = new Set(ids.values());
    for (const id of tiles.keys()) if (!current.has(id)) available.add(id);
  }
  const spare = available.values();
  tiles.clear();
  for (const tile of ordered) tiles.set(assigned.get(tile) ?? spare.next().value, tile);
  if (next.size) shiftedStarts.set(view, { rows, starts: next });
  else shiftedStarts.delete(view);
  return next;
}

function syncLineTiles(view, updateMode) {
  const lineTilesElement = view.refs.lineTiles;
  const orderedElements = [view.highlightsComponent.element];
  const seenTileIds = new Set();
  const seenExtraLineKeys = new Set();

  if (view.hasInitialMeasurements) {
    const startRow = view.getRenderedStartRow();
    const endRow = view.getRenderedEndRow();
    const scroll = view.nativeScroll;
    const recent =
      scroll?.verticalActive && !view.measuredContent && updateMode === UPDATE_MODE_SCROLL_TILES
        ? scroll.recentTiles
        : null;
    const starts = tileStarts(view, startRow, updateMode);
    syncVisibleTiles(view, startRow, endRow, seenTileIds, starts, recent);
    view.lineTileComponentsById.forEach((tile, id) => {
      if (seenTileIds.has(id)) orderedElements.push(tile.element);
    });
    // Evict after all incoming rows have had a chance to reclaim their
    // tiles, even if a single frame replaced a full screen.
    if (recent?.size) {
      const rows = view.getRowsPerTile();
      let retainedRows = 0;
      for (const tile of recent.values())
        retainedRows += Math.max(rows, tile.lineComponents.length);
      for (const [row, tile] of recent) {
        if (retainedRows <= MAX_RECENT_ROWS) break;
        retainedRows -= Math.max(rows, tile.lineComponents.length);
        tile.destroy();
        recent.delete(row);
      }
    }
    if (starts && !view.measuredContent) {
      for (const row of starts.keys()) {
        if (row === startRow || (!view.idsByTileStartRow.has(row) && !recent?.has(row)))
          starts.delete(row);
      }
      if (!starts.size) shiftedStarts.delete(view);
    }
    syncMeasurementLines(view, startRow, endRow, seenExtraLineKeys, orderedElements);
  }

  discardUnused(view.lineTileComponentsById, seenTileIds);
  discardUnused(view.extraLineComponentsByKey, seenExtraLineKeys);
  syncPlaceholder(view, orderedElements);
  orderedElements.push(view.refs.cursorsAndInput.element);

  orderChildren(lineTilesElement, orderedElements);
}

function syncVisibleTiles(view, startRow, endRow, seenTileIds, starts, recent) {
  const { lineComponentsByScreenLineId } = view;

  const rowsPerTile = view.getRowsPerTile();
  const tileWidth = view.getPhysicalScrollWidth();

  for (let i = 0; i < view.renderedTileStartRows.length; i++) {
    const slot = view.renderedTileStartRows[i];
    const tileStartRow = slot === startRow ? startRow : (starts?.get(slot) ?? slot);
    const next = slot + rowsPerTile;
    const tileEndRow = next >= endRow ? endRow : (starts?.get(next) ?? next);
    const tileHeight =
      view.pixelPositionBeforeBlocksForRow(tileEndRow) -
      view.pixelPositionBeforeBlocksForRow(tileStartRow);
    const tileId = view.idsByTileStartRow.get(slot);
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
      slot,
      tileStartRow,
      tileEndRow,
      screenLines: null,
      lineDecorations: null,
      textDecorations: null,
      blockDecorations: view.decorationsToRender.blocks.get(slot),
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
    if (
      recent &&
      tileComponent &&
      tileComponent.props.slot !== slot &&
      (recent.has(slot) || !tileComponent.hasSimilarMarkup(view.renderedScreenLines, from, to)) &&
      tileComponent.detachForScroll()
    ) {
      const previous = tileComponent.props.slot;
      recent.get(previous)?.destroy();
      recent.set(previous, tileComponent);
      view.lineTileComponentsById.delete(tileId);
      tileComponent = null;
    }
    const saved = !tileComponent ? recent?.get(slot) : null;
    if (saved) recent.delete(slot);
    const candidate = tileComponent ?? saved;
    // Most tiles survive a scroll or the second pass after measurements.
    // Compare their rows in place before allocating three new arrays.
    if (
      candidate?.canReuseRows(
        tileProps,
        view.renderedScreenLines,
        view.decorationsToRender,
        from,
        to,
      ) &&
      (!saved || saved.restoreAfterScroll())
    ) {
      if (saved) view.lineTileComponentsById.set(tileId, saved);
      continue;
    }
    saved?.destroy();
    tileProps.screenLines = view.renderedScreenLines.slice(from, to);
    tileProps.lineDecorations = view.decorationsToRender.lines.slice(from, to);
    tileProps.textDecorations = view.decorationsToRender.text.slice(from, to);
    if (tileComponent) {
      tileComponent.update(tileProps);
    } else {
      tileComponent = new LinesTileComponent(tileProps);
      view.lineTileComponentsById.set(tileId, tileComponent);
    }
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
