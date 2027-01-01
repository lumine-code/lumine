"use strict";

const { boundingClientRectForTextNodes } = require("../measurement/dom-measurement");
const { collectTextDecoration, renderTextDecorations } = require("./text-decorations");

module.exports = {
  queryScreenLinesToRender(view) {
    const layer = view.props.model.displayLayer;
    const startRow = view.getRenderedStartRow();
    const endRow = view.getRenderedEndRow();
    // Choosing a window can hit-test shaped text. Keep that measurement local
    // to this pass so syntax and paint use the same columns, even during reveal.
    const { mappingGeneration, windowGeneration } = layer;
    let windows;
    layer.prepareHighlightingForScreenRows(startRow, endRow, layer, {
      columnsForRow: (row, length) => {
        const range = view.viewportWindowRange(row, length);
        (windows ??= new Map()).set(row, range);
        return range;
      },
    });
    // Preparing scopes may synchronously invalidate the previous screen lines.
    if (
      mappingGeneration !== layer.mappingGeneration ||
      windowGeneration !== layer.windowGeneration
    )
      windows = undefined;
    view.renderedScreenLines = view.screenLinesForRendering(startRow, endRow, windows);
    view.renderedScreenLinesStartRow = startRow;
    view.renderedRowGeometryVersion = view.rowGeometryVersion;
    if (layer.softWrapColumn === Infinity) {
      // A batch can retire the cached width of an unchanged visible line.
      // Use the rendered text to pick one candidate without measuring the
      // entire buffer, or even every row in the viewport.
      let widest = layer.getApproximateRightmostScreenPosition().column;
      let candidate;
      for (let i = 0; i < view.renderedScreenLines.length; i++) {
        const length = view.renderedScreenLines[i].lineText.length;
        if (length > widest) {
          widest = length;
          candidate = startRow + i;
        }
      }
      if (candidate != null) layer.lineLengthForScreenRow(candidate);
    }
  },

  screenLinesForRendering(view, startRow, endRow, windows) {
    const layer = view.props.model.displayLayer;
    if (!windows?.size && layer.rendersWholeScreenRows()) {
      return layer.screenLineBuilder.buildScreenLines(startRow, endRow);
    }
    const lines = [];
    let batchStart = startRow;
    for (let row = startRow; row < endRow; row++) {
      const prepared = windows?.get(row);
      if (!prepared && !layer.requiresScreenLineWindow(row)) continue;
      if (batchStart < row)
        lines.push(...layer.screenLineBuilder.buildScreenLines(batchStart, row));
      const range = prepared ?? view.viewportWindowRange(row);
      lines.push(view.renderScreenLineWindow(row, range, layer));
      batchStart = row + 1;
    }
    if (batchStart < endRow)
      lines.push(...layer.screenLineBuilder.buildScreenLines(batchStart, endRow));
    return lines;
  },

  queryLongestLine(view) {
    const { model } = view.props;

    const longestLineRow = model.getApproximateLongestScreenRow();
    const length = model.lineLengthForScreenRow(longestLineRow);
    if (model.displayLayer.requiresScreenLineWindow(longestLineRow, length)) {
      // Equal-length edits can change glyph widths outside the rendered
      // window. Keep a measured line end only while its estimate is current.
      const estimate =
        model.displayLayer.getUnwrappedRowPixelGeometry(longestLineRow).pixelLength *
        view.getBaseCharacterWidth();
      if (view.longestWindowLength !== length || view.longestWindowEstimate !== estimate) {
        view.measurements.longestLineWidth = estimate;
        view.longestWindowLength = length;
        view.longestWindowEstimate = estimate;
      }
      const line =
        view.renderedScreenLineForRow(longestLineRow) ||
        view.screenLineForRendering(longestLineRow);
      if (line.startScreenColumn + line.lineText.length >= length) {
        view.requestLineToMeasure(longestLineRow, line);
        view.longestLineToMeasure = line;
      } else view.longestLineToMeasure = null;
      return;
    }
    view.longestWindowLength = null;
    view.longestWindowEstimate = null;
    const longestLine = model.screenLineForScreenRow(longestLineRow);
    // A deferred width can be requested while the row is outside the
    // current tiles. Keep the measurement row mounted across refills.
    if (
      longestLine !== view.previousLongestLine ||
      view.remeasureCharacterDimensions ||
      longestLine === view.deferredWidthLine
    ) {
      view.requestLineToMeasure(longestLineRow, longestLine);
      view.longestLineToMeasure = longestLine;
      view.previousLongestLine = longestLine;
    }
  },

  screenLineForRendering(view, row, preferredColumn) {
    const layer = view.props.model.displayLayer;
    const length = layer.lineLengthForScreenRow(row);
    if (length == null) return null;
    if (!layer.requiresScreenLineWindow(row, length)) return layer.getScreenLine(row, layer);
    return view.renderScreenLineWindow(
      row,
      view.screenLineWindowRange(row, preferredColumn, length),
    );
  },

  renderScreenLineWindow(view, row, range, highlightingOwner) {
    const layer = view.props.model.displayLayer;
    const { cache, previous, generation, correction, start, end, key } = range;
    if (previous?.key === key) return previous.line;
    const line = layer.getScreenLineWindow(row, start, end, highlightingOwner);
    line.startPixelColumn += correction;
    if (previous?.generation === generation) {
      const oldLine = previous.line;
      const oldComponent = view.lineComponentsByScreenLineId.get(oldLine.id);
      const overlapStart = Math.max(oldLine.startScreenColumn, line.startScreenColumn);
      const overlapEnd = Math.min(
        oldLine.startScreenColumn + oldLine.lineText.length,
        line.startScreenColumn + line.lineText.length,
      );
      if (oldComponent && overlapEnd > overlapStart) {
        const anchorColumn = layer.clipScreenPosition([
          row,
          Math.floor((overlapStart + overlapEnd) / 2),
        ]).column;
        const positions = new Map();
        view.measureHorizontalPositionsOnLine(
          oldComponent.element,
          oldComponent.textNodes,
          [anchorColumn],
          positions,
          oldLine,
          row,
        );
        line.horizontalAnchor = { column: anchorColumn, pixel: positions.get(anchorColumn) };
      }
    }
    cache.delete(row);
    cache.set(row, { key, generation, line });
    while (cache.size > 256) cache.delete(cache.keys().next().value);
    return line;
  },

  viewportWindowRange(view, row, length) {
    const target = view.getAutoscrollScreenPosition();
    const preferredColumn = target?.row === row ? target.column : undefined;
    return view.screenLineWindowRange(row, preferredColumn, length);
  },

  screenLineWindowRange(view, row, preferredColumn, length) {
    const layer = view.props.model.displayLayer;
    length ??= layer.lineLengthForScreenRow(row);
    const left = view.getScrollLeft();
    const characterWidth = view.getBaseCharacterWidth() || 1;
    const cache = (view.screenLineWindows ??= new Map());
    const previous = cache.get(row);
    const generation = `${layer.mappingGeneration}:${layer.windowGeneration}`;
    const correction =
      previous?.generation === generation
        ? previous.line.startPixelColumn -
          layer.pixelColumnForScreenColumn(row, previous.line.startScreenColumn)
        : 0;
    let column = preferredColumn;
    if (
      column == null &&
      previous?.generation === generation &&
      view.renderedScreenLineForRow(row) === previous.line
    ) {
      const oldComponent = view.lineComponentsByScreenLineId.get(previous.line.id);
      if (oldComponent) {
        const bounds = boundingClientRectForTextNodes(oldComponent.textNodes);
        const target =
          view.refs.lineTiles.getBoundingClientRect().left + left - (view.renderOriginLeft || 0);
        // A small scroll stays within already-shaped text. Use that measured
        // geometry to choose the next window, including joined emoji and
        // proportional advances that a prefix estimate cannot predict.
        if (target >= bounds.left && target <= bounds.right) {
          column = view.screenPositionForPixelPosition({
            top: view.pixelPositionAfterBlocksForRow(row),
            left: left,
          }).column;
        }
      }
    }
    column ??= layer.screenColumnForPixelColumn(row, left / characterWidth - correction);
    const count = Math.max(
      4096,
      Math.ceil(view.getScrollContainerClientWidth() / characterWidth) + 2048,
    );
    const start = Math.max(0, Math.min(length - count, Math.floor(column / 1024) * 1024 - 1024));
    const end = Math.min(length, start + count);
    const key = `${generation}:${start}:${end}`;
    return { cache, previous, generation, correction, start, end, key };
  },

  stabilizeHorizontalWindows(view) {
    const lines = [...view.renderedScreenLines, ...view.extraRenderedScreenLines.values()];
    for (const line of lines) {
      const anchor = line.horizontalAnchor;
      if (!anchor || !Number.isFinite(anchor.pixel)) continue;
      const component = view.lineComponentsByScreenLineId.get(line.id);
      if (!component) continue;
      const positions = new Map();
      view.measureHorizontalPositionsOnLine(
        component.element,
        component.textNodes,
        [anchor.column],
        positions,
        line,
        component.props.screenRow,
      );
      const correction = anchor.pixel - positions.get(anchor.column);
      if (Number.isFinite(correction) && correction !== 0) {
        line.startPixelColumn += correction / view.getBaseCharacterWidth();
        component.updateHorizontalPosition({});
        view.horizontalPixelPositionsByScreenLineId.delete(line.id);
      }
      delete line.horizontalAnchor;
    }
  },

  horizontalWindowMissesViewport(view) {
    if (
      !view.canScrollHorizontally() ||
      !view.renderedScreenLines.some((line) => line.startScreenColumn != null)
    )
      return false;
    if (view.horizontalRefinementTarget !== view.getScrollLeft()) {
      view.horizontalRefinementTarget = view.getScrollLeft();
      view.horizontalRefinementCount = 0;
    }
    const origin = view.refs.lineTiles.getBoundingClientRect().left;
    for (const line of view.renderedScreenLines) {
      if (line.startScreenColumn == null) continue;
      const component = view.lineComponentsByScreenLineId.get(line.id);
      if (!component) continue;
      const bounds = boundingClientRectForTextNodes(component.textNodes);
      const left = bounds.left - origin + (view.renderOriginLeft || 0);
      const right = bounds.right - origin + (view.renderOriginLeft || 0);
      if (
        (line.startScreenColumn > 0 && left > view.getScrollLeft()) ||
        (line.startScreenColumn + line.lineText.length < line.totalScreenLineLength &&
          right < view.getScrollRight())
      ) {
        // Broken/zero-advance custom fonts must not turn a refinement into an
        // unbounded synchronous render loop. Subsequent input can remeasure.
        return ++view.horizontalRefinementCount <= 3;
      }
    }
    view.horizontalRefinementCount = 0;
    return false;
  },

  queryExtraScreenLinesToRender(view) {
    // Wrapping a dense line can alternate the width measurement between
    // the edited line and one distant line. Keep that one DOM measurement
    // while typing in place. Its decoration and width are still read afresh.
    const previous = view.widthProbe;
    view.widthProbe = null;
    view.extraRenderedScreenLines.clear();
    view.extraLineDecorations.clear();
    if (!previous && !view.linesToMeasure.size) return;
    const start = view.getRenderedStartRow();
    const end = view.getRenderedEndRow();
    const editing = view.focused && !view.cursorsBlinking && !view.nativeScroll?.active;
    const include = (row, line) => {
      view.extraRenderedScreenLines.set(row, line);
      const decorations = view.queryExtraLineDecorations(row);
      if (decorations) view.extraLineDecorations.set(row, decorations);
    };
    view.linesToMeasure.forEach((screenLine, row) => {
      if (row < start || row >= end) {
        if (
          editing &&
          screenLine === view.longestLineToMeasure &&
          screenLine.tags.length >= 64 &&
          screenLine.tags.length <= 1024 &&
          screenLine.lineText.length <= 1024 &&
          screenLine.startScreenColumn == null
        )
          view.widthProbe = { row, line: screenLine, start };
        include(row, screenLine);
      }
    });
    if (
      editing &&
      previous &&
      !view.widthProbe &&
      previous.start === start &&
      !view.extraRenderedScreenLines.has(previous.row) &&
      (previous.row < start || previous.row >= end) &&
      view.props.model.displayLayer.cachedScreenLines.get(previous.row) === previous.line
    ) {
      view.widthProbe = previous;
      include(previous.row, previous.line);
    }
  },

  queryExtraLineDecorations(view, row) {
    // Measure the requested row in the same font and inline styles it will
    // have in a tile. The gap between it and the viewport is never rendered.
    const decorationsByMarker =
      view.props.model.decorationManager.decorationPropertiesByMarkerForScreenRowRange(
        row,
        row + 1,
      );
    let target;
    for (const [marker, decorations] of decorationsByMarker) {
      let screenRange;
      for (const decoration of decorations) {
        const { type } = decoration;
        const line = type === "line" || (Array.isArray(type) && type.includes("line"));
        const text = type === "text" || (Array.isArray(type) && type.includes("text"));
        if (!line && !text) continue;
        target ??= {
          startRow: row,
          endRow: row + 1,
          lines: [],
          text: [],
          byMarker: new Map(),
          boundaries: [],
          cursorAnchors: new Map(),
        };
        screenRange ??= marker.getScreenRange();
        if (line) {
          view.addLineDecorationToRender(
            "line",
            decoration,
            screenRange,
            marker.isReversed(),
            target,
          );
        }
        if (text) collectTextDecoration(target, decoration, screenRange, marker);
      }
    }
    if (target?.boundaries.length) renderTextDecorations(view, target);
    if (target) {
      return { lineDecoration: target.lines[0], textDecorations: target.text[0] };
    }
  },

  queryLineNumbersToRender(view) {
    const { model } = view.props;
    view.lineNumberMapping = null;
    if (!model.anyLineNumberGutterVisible()) return;
    if (view.showLineNumbers !== model.doesShowLineNumbers()) {
      view.remeasureGutterDimensions = true;
      view.showLineNumbers = model.doesShowLineNumbers();
    }

    view.queryMaxLineNumberDigits();

    const startRow = view.getRenderedStartRow();
    const endRow = view.getRenderedEndRow();
    const renderedRowCount = view.getRenderedRowCount();

    const display = model.displayLayer;
    const { layoutState, mappingGeneration } = display;
    const bufferRows = model.bufferRowsForScreenRows(startRow, endRow);
    const screenRows = new Array(renderedRowCount);
    const keys = new Array(renderedRowCount);
    const foldableFlags = new Array(renderedRowCount);
    const softWrappedFlags = new Array(renderedRowCount);

    let previousBufferRow = startRow > 0 ? model.bufferRowForScreenRow(startRow - 1) : -1;
    let softWrapCount = 0;
    for (let row = startRow; row < endRow; row++) {
      const i = row - startRow;
      const bufferRow = bufferRows[i];
      if (bufferRow === previousBufferRow) {
        softWrapCount++;
        softWrappedFlags[i] = true;
        keys[i] = bufferRow + "-" + softWrapCount;
      } else {
        softWrapCount = 0;
        softWrappedFlags[i] = false;
        keys[i] = bufferRow;
      }

      const nextBufferRow = bufferRows[i + 1];
      if (bufferRow !== nextBufferRow) {
        foldableFlags[i] = model.isFoldableAtBufferRowForRendering(bufferRow);
      } else {
        foldableFlags[i] = false;
      }

      screenRows[i] = row;
      previousBufferRow = bufferRow;
    }

    // Delete extra buffer row at the end because it's not currently on screen.
    bufferRows.pop();

    view.lineNumbersToRender.bufferRows = bufferRows;
    view.lineNumbersToRender.screenRows = screenRows;
    view.lineNumbersToRender.keys = keys;
    view.lineNumbersToRender.foldableFlags = foldableFlags;
    view.lineNumbersToRender.softWrappedFlags = softWrappedFlags;
    // Computing foldability can reenter layout. Only publish the gutter's
    // row mapping to decoration projection if the whole pass is current.
    view.lineNumberMapping =
      display.layoutState === layoutState && display.mappingGeneration === mappingGeneration
        ? { display, layoutState, mappingGeneration }
        : null;
  },

  queryMaxLineNumberDigits(view) {
    const { model } = view.props;
    if (model.anyLineNumberGutterVisible()) {
      const maxDigits = Math.max(2, model.getLineCount().toString().length);
      if (maxDigits !== view.lineNumbersToRender.maxDigits) {
        view.remeasureGutterDimensions = true;
        view.lineNumbersToRender.maxDigits = maxDigits;
      }
    }
  },
};
