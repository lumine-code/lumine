"use strict";

const { collectTextDecoration, renderTextDecorations } = require("./text-decorations");
const Point = require("../../../text/point");
const Range = require("../../../text/range");
const TextEditor = require("../../text-editor");

// A drag changes the selection on nearly every frame. When the remaining
// decorations are stable text styles, keep a single projection of their
// current window. Check them *after* processing the preceding decorations:
// a cursor or overlay callback can move a later marker synchronously.
const textWindows = new WeakMap();

const stableStyles = new WeakSet();

// Reuse only immutable CSS data. Even a frozen accessor can return a new
// value on every paint. Mutable declarations must still be read each time.
function stableStyle(style) {
  if (stableStyles.has(style)) return true;
  if (typeof style !== "object" || !Object.isFrozen(style)) return false;
  for (const key of Reflect.ownKeys(style)) {
    const { value } = Object.getOwnPropertyDescriptor(style, key);
    if (typeof value !== "string" && typeof value !== "number") return false;
  }
  stableStyles.add(style);
  return true;
}

function splitTextSuffix(view, decorations) {
  const display = view.props.model.displayLayer;
  if (decorations.size < 32 || decorations.size > 4096) {
    textWindows.delete(display);
    return;
  }
  const previous = textWindows.get(display);
  const revision = display.buffer.getTextRevision();
  // The first pass of a new edit cannot reuse screen positions. Only
  // allocate new stamps if that revision actually gets another pass.
  if (previous && previous.revision !== revision) {
    textWindows.set(display, { revision });
    return;
  }
  // An overlay after the text markers can prevent a reusable suffix from
  // forming at all. Remember the attempt so the next edit skips this scan.
  if (!previous) textWindows.set(display, { revision });
  if (
    !display.hasStandardCharacterWidth() ||
    !display.hasStandardWrapBoundary() ||
    view.renderedScreenLines.some((line) => line.startScreenColumn != null)
  )
    return;

  const prefix = new Map();
  const suffix = new Map();
  for (const [marker, props] of decorations) {
    if (props.length === 1 && props[0].type === "text") {
      if (props[0].cursorAnchor) return;
      suffix.set(marker, props);
    } else {
      if (suffix.size || prefix.size >= 32 || props.some(({ type }) => Array.isArray(type))) return;
      prefix.set(marker, props);
    }
  }
  if (suffix.size >= 32) return { prefix, suffix };
}

function textWindow(view, decorations) {
  const display = view.props.model.displayLayer;
  if (
    view.textDecorationState.cursorAnchors.size ||
    !display.hasStandardCharacterWidth() ||
    !display.hasStandardWrapBoundary() ||
    view.renderedScreenLines.some((line) => line.startScreenColumn != null)
  )
    return;
  const start = view.getRenderedStartRow();
  const end = view.getRenderedEndRow();
  const revision = display.buffer.getTextRevision();
  const previous = textWindows.get(display);
  let matches =
    previous &&
    previous.start === start &&
    previous.end === end &&
    previous.count === decorations.size &&
    previous.layout === display.layoutState &&
    previous.mapping === display.mappingGeneration &&
    previous.atomic === display.atomicSoftTabs &&
    previous.ratio === display.ratioForCharacter &&
    previous.wrap === display.isWrapBoundary &&
    previous.revision === revision;

  // Diagnostics can decorate a single marker as both text and a gutter
  // number. They have already been projected in source order. Check their
  // actual endpoints too, since earlier callbacks can move them.
  const { boundaries, byMarker } = view.textDecorationState;
  if (boundaries.length !== byMarker.size) return;
  matches = matches && previous.prefixSize === byMarker.size;
  const groups = [byMarker, decorations];
  let index = 0;
  for (const group of groups) {
    for (const [marker, properties] of group) {
      const props = properties[0];
      if (
        properties.length !== 1 ||
        marker.hasChangeObservers ||
        marker.layer.projectionOptions ||
        marker.isDestroyed() ||
        props.type !== "text" ||
        props.cursorAnchor ||
        (props.style && !stableStyle(props.style)) ||
        typeof props.class !== "string"
      )
        return;
      if (matches) {
        const old = previous.markers.get(marker);
        matches =
          old?.index === index &&
          old.className === props.class &&
          old.style === props.style &&
          old.marker === marker.bufferMarker.positionGeneration &&
          old.buffer === marker.layer.bufferMarkerPositionGeneration &&
          old.screen === marker.layer.screenPositionGeneration;
        if (matches && group === byMarker) {
          const { start: left, end: right } = boundaries[index];
          matches =
            old.startRow === left.row &&
            old.startColumn === left.column &&
            old.endRow === right.row &&
            old.endColumn === right.column;
        }
      }
      index++;
    }
  }
  if (matches) return previous;

  // A bulk layer clear must not keep retired markers alive. Stamp before
  // requesting any range so that reentrant geometry changes miss on reuse.
  const markers = new WeakMap();
  index = 0;
  for (const group of groups) {
    for (const [marker, [props]] of group) {
      const stamp = {
        index,
        className: props.class,
        style: props.style,
        marker: marker.bufferMarker.positionGeneration,
        buffer: marker.layer.bufferMarkerPositionGeneration,
        screen: marker.layer.screenPositionGeneration,
      };
      if (group === byMarker) {
        const { start: left, end: right } = boundaries[index];
        stamp.startRow = left.row;
        stamp.startColumn = left.column;
        stamp.endRow = right.row;
        stamp.endColumn = right.column;
      }
      markers.set(marker, stamp);
      index++;
    }
  }
  return {
    start,
    end,
    revision,
    count: decorations.size,
    prefixSize: byMarker.size,
    markers,
    layout: display.layoutState,
    mapping: display.mappingGeneration,
    atomic: display.atomicSoftTabs,
    ratio: display.ratioForCharacter,
    wrap: display.isWrapBoundary,
  };
}

// The gutter has already mapped the mounted rows. Only the first fragment
// of an unfolded, tab-free row has the same columns as its source text.
function simpleRows(view, display, markerCount) {
  const mapping = view.lineNumberMapping;
  if (
    mapping?.display !== display ||
    mapping.mappingGeneration !== display.mappingGeneration ||
    mapping.layoutState !== display.layoutState ||
    display.invisibles.space ||
    !display.hasStableUnfoldedRows()
  )
    return;
  const { bufferRows, screenRows, softWrappedFlags } = view.lineNumbersToRender;
  // Avoid scanning a very tall viewport for only a few decorated rows.
  if (bufferRows.length > markerCount * 2 || bufferRows[0] === bufferRows.at(-1)) return;
  const rows = new Map();
  for (let i = 0; i < screenRows.length; i++) {
    const row = screenRows[i];
    if (softWrappedFlags[i] || display.tabCounts.get(row) !== 0) continue;
    const line = display.cachedScreenLines.get(row);
    if (!line || line.startScreenColumn != null) continue;
    rows.set(bufferRows[i], {
      row,
      text: line.lineText,
      length: display.screenLineLengths.get(row),
      wrapped: line.softWrapIndent >= 0,
    });
  }
  return rows;
}

// ASCII cannot end a paired character. A space after a non-space cannot
// be inside a leading soft tab. Leave other boundaries to the full mapper.
function plainColumn({ text, length }, column) {
  if (column === 0 || column === length) return true;
  const code = text.charCodeAt(column);
  return code < 128 && (code !== 32 || text.charCodeAt(column - 1) !== 32);
}

function projectDecorations(view, projected) {
  const { model } = view.props;
  const batch = view.getUnobservedDecorationScreenRanges(projected);

  projected.forEach((decorations, marker) => {
    const selectionMarker = view.columnPreview && marker.layer === model.selectionsMarkerLayer;
    const entry = batch?.ranges.get(marker);
    const displayLayer = view.props.model.displayLayer;
    const canUseBatch =
      entry &&
      !marker.hasChangeObservers &&
      !marker.isDestroyed() &&
      displayLayer.mappingGeneration === batch.mappingGeneration &&
      displayLayer.layoutState === batch.layoutState &&
      displayLayer.ratioForCharacter === batch.ratioForCharacter &&
      displayLayer.isWrapBoundary === batch.isWrapBoundary &&
      displayLayer.atomicSoftTabs === batch.atomicSoftTabs &&
      marker.layer.screenPositionGeneration === entry.screenGeneration &&
      marker.layer.bufferMarkerPositionGeneration === entry.bufferGeneration &&
      marker.bufferMarker.positionGeneration === entry.markerGeneration;
    const screenRange = canUseBatch ? entry.range : marker.getScreenRange();
    const reversed = marker.isReversed();
    for (let i = 0; i < decorations.length; i++) {
      const decoration = decorations[i];
      if (selectionMarker) {
        if (decoration.type === "line" && decoration.class === "cursor-line") continue;
        if (
          decoration.type === "cursor" ||
          (decoration.type === "highlight" && decoration.class === "selection")
        )
          continue;
      }
      view.addDecorationToRender(decoration.type, decoration, marker, screenRange, reversed);
    }
  });
}

function constrainRangeToRows(range, startRow, endRow) {
  if (range.start.row < startRow || range.end.row >= endRow) {
    range = range.copy();
    if (range.start.row < startRow) {
      range.start.row = startRow;
      range.start.column = 0;
    }
    if (range.end.row >= endRow) {
      range.end.row = endRow;
      range.end.column = 0;
    }
  }
  return range;
}

module.exports = {
  queryDecorationsToRender(view) {
    const previouslyRenderedBlockDecorationElements = view.renderedBlockDecorationElements;
    view.renderedBlockDecorationElements = new Set();
    view.blockDecorationSelectionRanges = null;
    view.decorationsToRender.lineNumbers.clear();
    view.decorationsToRender.lines = [];
    view.decorationsToRender.overlays.length = 0;
    view.decorationsToRender.customGutter.clear();
    view.decorationsToRender.blocks = new Map();
    const previousText = view.decorationsToRender.text;
    view.decorationsToRender.text = [];
    view.decorationsToMeasure.highlights.length = 0;
    view.decorationsToMeasure.cursors.clear();
    view.textDecorationState.byMarker.clear();
    view.textDecorationState.boundaries.length = 0;
    view.textDecorationState.cursorAnchors.clear();

    const { model } = view.props;
    const session = model.columnSelection;
    view.columnPreview = session?.end
      ? session.screenEntries(view.getRenderedStartRow(), view.getRenderedEndRow() - 1)
      : null;
    const decorationsByMarker =
      model.decorationManager.decorationPropertiesByMarkerForScreenRowRange(
        view.getRenderedStartRow(),
        view.getRenderedEndRow(),
      );
    const groups = splitTextSuffix(view, decorationsByMarker);
    let projection;
    if (groups) {
      projectDecorations(view, groups.prefix);
      projection = textWindow(view, groups.suffix);
      if (!projection?.text) projectDecorations(view, groups.suffix);
    } else projectDecorations(view, decorationsByMarker);
    view.lineNumberMapping = null;

    if (view.columnPreview) {
      let index = 0;
      for (const { screenRange, reversed } of view.columnPreview) {
        const key = "column-" + index++;
        view.addHighlightDecorationToMeasure({ class: "selection" }, screenRange, key);
        view.addCursorDecorationToMeasure({}, key, screenRange, reversed);
      }
    }

    for (const element of previouslyRenderedBlockDecorationElements) {
      if (!view.renderedBlockDecorationElements.has(element)) {
        element.removeAttribute("data-block-decoration-selected");
      }
    }

    // Overlays contend for the sides of a line, so the order they are resolved
    // in has to be decided rather than inherited: the markers arrive in spatial
    // order, which shifts as they move past one another. Ascending priority,
    // ties broken on the decoration's monotonic id — a total order, which is
    // what lets each placement depend only on the ones resolved before it and
    // settle in a single pass. Ascending is also the order the DOM wants, since
    // a later sibling paints over an earlier one.
    if (view.decorationsToRender.overlays.length > 1) {
      view.decorationsToRender.overlays.sort((a, b) => a.priority - b.priority || a.id - b.id);
    }

    if (projection?.text) view.decorationsToRender.text = projection.text;
    else {
      renderTextDecorations(view, undefined, previousText);
      if (projection) {
        projection.text = view.decorationsToRender.text;
        textWindows.set(model.displayLayer, projection);
      }
    }
  },

  getUnobservedDecorationScreenRanges(view, decorationsByMarker) {
    const displayLayer = view.props.model.displayLayer;
    if (
      decorationsByMarker.size < 32 ||
      !displayLayer.hasStandardCharacterWidth() ||
      !displayLayer.hasStandardWrapBoundary() ||
      displayLayer.spatialIndex.getChangeCount() === 0
    )
      return null;

    let batch;
    let points;
    let rows;
    decorationsByMarker.forEach((_decorations, marker) => {
      if (marker.hasChangeObservers || marker.isDestroyed() || marker.layer.projectionOptions)
        return;
      // Cached-only decoration sets need neither iterator-result objects nor
      // empty arrays/maps. Stamp the first uncached read before calling it.
      if (!batch) {
        batch = {
          ranges: new Map(),
          layoutState: displayLayer.layoutState,
          mappingGeneration: displayLayer.mappingGeneration,
          ratioForCharacter: displayLayer.ratioForCharacter,
          isWrapBoundary: displayLayer.isWrapBoundary,
          atomicSoftTabs: displayLayer.atomicSoftTabs,
        };
        points = [];
        rows = simpleRows(view, displayLayer, decorationsByMarker.size);
      }
      const { start, end } = marker.getBufferRange();
      const entry = {
        range: null,
        screenGeneration: marker.layer.screenPositionGeneration,
        bufferGeneration: marker.layer.bufferMarkerPositionGeneration,
        markerGeneration: marker.bufferMarker.positionGeneration,
      };
      batch.ranges.set(marker, entry);
      const line = rows?.get(start.row);
      if (
        line &&
        start.row === end.row &&
        (end.column < line.length || (!line.wrapped && end.column === line.length)) &&
        plainColumn(line, start.column) &&
        plainColumn(line, end.column)
      ) {
        entry.range = Range(Point(line.row, start.column), Point(line.row, end.column));
      } else points.push(start, end);
    });
    if (!batch || batch.ranges.size < 32) return null;
    if (!points.length) return batch;
    const positions = displayLayer.translateBufferPositions(points);
    let index = 0;
    for (const entry of batch.ranges.values()) {
      if (entry.range) continue;
      entry.range = Range(positions[index], positions[index + 1]);
      index += 2;
    }
    return batch;
  },

  addDecorationToRender(view, type, decoration, marker, screenRange, reversed) {
    if (Array.isArray(type)) {
      for (let i = 0, length = type.length; i < length; i++) {
        view.addDecorationToRender(type[i], decoration, marker, screenRange, reversed);
      }
    } else {
      switch (type) {
        case "line":
        case "line-number":
          view.addLineDecorationToRender(type, decoration, screenRange, reversed);
          break;
        case "highlight":
          view.addHighlightDecorationToMeasure(decoration, screenRange, marker.id);
          break;
        case "cursor":
          view.addCursorDecorationToMeasure(decoration, marker, screenRange, reversed);
          break;
        case "overlay":
          view.addOverlayDecorationToRender(decoration, marker);
          break;
        case "gutter":
          view.addCustomGutterDecorationToRender(decoration, screenRange);
          break;
        case "block":
          view.addBlockDecorationToRender(decoration, screenRange, reversed);
          break;
        case "text":
          collectTextDecoration(view.textDecorationState, decoration, screenRange, marker);
          break;
      }
    }
  },

  addLineDecorationToRender(view, type, decoration, screenRange, reversed, target) {
    let decorationsToRender;
    if (type === "line") {
      decorationsToRender = target?.lines ?? view.decorationsToRender.lines;
    } else {
      const gutterName = decoration.gutterName || "line-number";
      decorationsToRender = view.decorationsToRender.lineNumbers.get(gutterName);
      if (!decorationsToRender) {
        decorationsToRender = [];
        view.decorationsToRender.lineNumbers.set(gutterName, decorationsToRender);
      }
    }

    let omitLastRow = false;
    if (screenRange.isEmpty()) {
      if (decoration.onlyNonEmpty) return;
    } else {
      if (decoration.onlyEmpty) return;
      if (decoration.omitEmptyLastRow !== false) {
        omitLastRow = screenRange.end.column === 0;
      }
    }

    const renderedStartRow = target?.startRow ?? view.getRenderedStartRow();
    const renderedEndRow = target?.endRow ?? view.getRenderedEndRow();
    let rangeStartRow = screenRange.start.row;
    let rangeEndRow = screenRange.end.row;

    if (decoration.onlyHead) {
      if (reversed) {
        rangeEndRow = rangeStartRow;
      } else {
        rangeStartRow = rangeEndRow;
      }
      // The head is a position, not a span: a forward selection ending at column 0
      // still has its head on that row, so the empty-last-row rule does not apply.
      omitLastRow = false;
    }

    rangeStartRow = Math.max(rangeStartRow, renderedStartRow);
    rangeEndRow = Math.min(rangeEndRow, renderedEndRow - 1);

    for (let row = rangeStartRow; row <= rangeEndRow; row++) {
      if (omitLastRow && row === screenRange.end.row) break;
      const currentClassName = decorationsToRender[row - renderedStartRow];
      const newClassName = currentClassName
        ? currentClassName + " " + decoration.class
        : decoration.class;
      decorationsToRender[row - renderedStartRow] = newClassName;
    }
  },

  addHighlightDecorationToMeasure(view, decoration, screenRange, key) {
    screenRange = constrainRangeToRows(
      screenRange,
      view.getRenderedStartRow(),
      view.getRenderedEndRow(),
    );
    if (screenRange.isEmpty()) return;

    const { class: className, flashRequested, flashClass, flashDuration } = decoration;
    decoration.flashRequested = false;
    view.decorationsToMeasure.highlights.push({
      screenRange,
      key,
      className,
      groupHighlights: decoration.groupHighlights === true,
      flashRequested,
      flashClass,
      flashDuration,
    });
    // Highlights read DOM ranges directly, including multiple rectangles
    // for bidirectional text. Only a clipped endpoint outside the mounted
    // rows needs an extra line. Neither endpoint needs a caret measurement.
    if (screenRange.end.row >= view.getRenderedEndRow()) {
      const row = screenRange.end.row;
      const line = view.screenLineForRendering(row);
      if (line) view.requestLineToMeasure(row, line);
    }
  },

  addCursorDecorationToMeasure(view, decoration, marker, screenRange, reversed) {
    const { model } = view.props;

    let decorationToMeasure = view.decorationsToMeasure.cursors.get(marker);
    if (!decorationToMeasure) {
      const isLastCursor = model.getLastCursor().getMarker() === marker;
      const rawScreenPosition = reversed ? screenRange.start : screenRange.end;
      const { row } = rawScreenPosition;
      let { column } = rawScreenPosition;

      if (row < view.getRenderedStartRow() || row >= view.getRenderedEndRow()) return;

      // Clamp column to line length to prevent cursor rendering at invalid
      // positions due to intermittent timing issues with display layer updates
      const lineLength = model.lineLengthForScreenRow(row);
      if (column > lineLength) {
        column = lineLength;
      }

      const screenPosition = { row, column };
      view.requestHorizontalMeasurement(row, column);
      let columnWidth = 0;
      if (lineLength > column) {
        columnWidth = 1;
        view.requestHorizontalMeasurement(row, column + 1);
      }
      decorationToMeasure = { screenPosition, columnWidth, isLastCursor };
      view.decorationsToMeasure.cursors.set(marker, decorationToMeasure);
    }

    if (decoration.class) {
      if (decorationToMeasure.className) {
        decorationToMeasure.className += " " + decoration.class;
      } else {
        decorationToMeasure.className = decoration.class;
      }
    }

    if (decoration.style) {
      if (decorationToMeasure.style) {
        Object.assign(decorationToMeasure.style, decoration.style);
      } else {
        decorationToMeasure.style = Object.assign({}, decoration.style);
      }
    }
  },

  addOverlayDecorationToRender(view, decoration, marker) {
    const {
      class: className,
      item,
      position,
      avoidOverflow,
      side,
      lockSide,
      priority,
      id,
    } = decoration;
    const element = TextEditor.viewForItem(item);
    const overlayComponent = view.overlayComponentsByElement.get(element);
    const screenPosition =
      position === "tail" ? marker.getTailScreenPosition() : marker.getHeadScreenPosition();

    view.requestHorizontalMeasurement(screenPosition.row, screenPosition.column);
    view.decorationsToRender.overlays.push({
      className,
      element,
      avoidOverflow,
      screenPosition,
      side: side === "above" ? "above" : "below",
      lockSide: lockSide === true,
      // A new decoration may reuse the same content element before the old
      // wrapper is removed. Its first placement still gets a fresh choice.
      lockedSide:
        lockSide === true && overlayComponent?.props.id === id
          ? overlayComponent.props.lockedSide
          : null,
      priority: priority || 0,
      id,
    });
  },

  addCustomGutterDecorationToRender(view, decoration, screenRange) {
    let decorations = view.decorationsToRender.customGutter.get(decoration.gutterName);
    if (!decorations) {
      decorations = [];
      view.decorationsToRender.customGutter.set(decoration.gutterName, decorations);
    }
    const top = view.pixelPositionAfterBlocksForRow(screenRange.start.row);
    const height = view.pixelPositionBeforeBlocksForRow(screenRange.end.row + 1) - top;

    decorations.push({
      className: "decoration" + (decoration.class ? " " + decoration.class : ""),
      element: decoration.item == null ? null : TextEditor.viewForItem(decoration.item),
      top,
      height,
    });
  },

  addBlockDecorationToRender(view, decoration, screenRange, reversed) {
    const { row } = reversed ? screenRange.start : screenRange.end;
    if (row < view.getRenderedStartRow() || row >= view.getRenderedEndRow()) return;

    const tileStartRow = view.tileStartRowForRow(row);
    const screenLine = view.renderedScreenLines[row - view.getRenderedStartRow()];
    const element = TextEditor.viewForItem(decoration.item);
    // A horizontally windowed line exposes only the painted slice. The
    // block still follows the end of the complete screen row.
    const lineLength = screenLine.totalScreenLineLength ?? screenLine.lineText.length;
    element.toggleAttribute(
      "data-block-decoration-selected",
      view.isBlockDecorationSelected(decoration, row, lineLength),
    );
    view.renderedBlockDecorationElements.add(element);

    let decorationsByScreenLine = view.decorationsToRender.blocks.get(tileStartRow);
    if (!decorationsByScreenLine) {
      decorationsByScreenLine = new Map();
      view.decorationsToRender.blocks.set(tileStartRow, decorationsByScreenLine);
    }

    let decorations = decorationsByScreenLine.get(screenLine.id);
    if (!decorations) {
      decorations = [];
      decorationsByScreenLine.set(screenLine.id, decorations);
    }
    decorations.push(decoration);

    // Order block decorations by increasing values of their "order" property. Break ties with "id", which mirrors
    // their creation sequence.
    decorations.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id - b.id));
  },

  isBlockDecorationSelected(view, decoration, screenRow, lineLength) {
    const after = decoration.position === "after";
    const boundary = Point(screenRow, after ? lineLength : 0);
    const ranges = view.getBlockDecorationSelectionRanges();

    // A "before" block is immediately before the row-start position, whereas
    // an "after" block is immediately after the row-end position. The strict
    // side of each comparison keeps a selection beginning or ending on the
    // far side of that block from claiming it.
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const comparison = ranges[middle].start.compare(boundary);
      if (comparison < 0 || (after && comparison === 0)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    const range = ranges[low - 1];
    if (!range) return false;
    const endComparison = range.end.compare(boundary);
    return endComparison > 0 || (!after && endComparison === 0);
  },

  getBlockDecorationSelectionRanges(view) {
    if (view.blockDecorationSelectionRanges) return view.blockDecorationSelectionRanges;

    const { model } = view.props;
    model.createLastSelectionIfNeeded();
    const ranges = [];
    if (view.columnPreview) {
      for (const { screenRange } of view.columnPreview) {
        if (!screenRange.isEmpty()) ranges.push(screenRange);
      }
    } else {
      for (const selection of model.selections) {
        if (!selection.isEmpty()) ranges.push(selection.getScreenRange());
      }
    }
    view.blockDecorationSelectionRanges = ranges;
    if (ranges.length < 2) return ranges;
    ranges.sort(
      (rangeA, rangeB) => rangeA.start.compare(rangeB.start) || rangeA.end.compare(rangeB.end),
    );

    // Compact the render-local list without copying or sorting the model's selections.
    let count = 1;
    for (let index = 1; index < ranges.length; index++) {
      const range = ranges[index];
      const previousRange = ranges[count - 1];
      if (range.start.compare(previousRange.end) <= 0) {
        if (range.end.compare(previousRange.end) > 0) {
          ranges[count - 1] = new Range(previousRange.start, range.end);
        }
      } else {
        ranges[count++] = range;
      }
    }

    ranges.length = count;
    return ranges;
  },
};
