"use strict";

const { rectRelativeToOrigin, clientRectsForTextNodes } = require("../measurement/dom-measurement");
const { roundToPhysicalPixelBoundary, UPDATE_MODE_SCROLL_TILES } = require("../component-helpers");
const { updateOverlaysToRender } = require("./overlay-layout");
const OverlayComponent = require("./overlay-component");
const WheelInput = require("../../../ui/scroll/wheel-input");

// Keep a small return path for grouped word marks. Never retain their DOM
// nodes after a row leaves the mounted window.
const MAX_RECENT_MARKS = 512;

function needsPlacement(component, next) {
  const { props } = component;
  return (
    component.resolveNextUpdatePromise ||
    props.pixelTop !== next.pixelTop ||
    props.pixelLeft !== next.pixelLeft ||
    props.flipped !== next.flipped ||
    props.displaced !== next.displaced ||
    props.anchorOffset !== next.anchorOffset ||
    props.marginLeft !== next.marginLeft ||
    props.lockedSide !== next.lockedSide
  );
}

module.exports = {
  // A fixed overlay is a sibling of the native scrollport. Chromium cannot
  // chain a wheel into that sibling. The original path survives a tooltip
  // dismissing itself during capture. Leave controls and inner lists alone.
  overlayWheelTarget(view, event) {
    const path = event.composedPath?.();
    if (!path) return;
    const overlay = path.indexOf(view.element) - 1;
    if (path[overlay]?.localName !== "lumine-overlay") return;
    for (let i = 0; i < overlay; i++) {
      const node = path[i];
      if (!node.matches) continue;
      if (
        WheelInput.isEditingHost(node) ||
        node.matches("[data-lumine-scrollable], input, textarea, select")
      )
        return false;
      // Custom content may have no shared scrollbar or may still be awaiting
      // its first measurement. Only inspect CSS if something overflows.
      const x = node.scrollWidth > node.clientWidth;
      const y = node.scrollHeight > node.clientHeight;
      if (!x && !y) continue;
      const style = view.window.getComputedStyle(node);
      if ((x && /auto|scroll/.test(style.overflowX)) || (y && /auto|scroll/.test(style.overflowY)))
        return false;
    }
    return true;
  },

  updateAbsolutePositionedDecorations(view, updateMode) {
    view.updateHighlightsToRender(updateMode);
    view.updateCursorsToRender();
    view.updateOverlaysToRender();
  },

  updateHighlightsToRender(view, updateMode) {
    // HighlightsComponent compares against the previous list. Publish a new
    // list per measurement so both render passes can share it safely.
    const previous = view.decorationsToRender.highlights;
    view.decorationsToRender.highlights = [];
    let retained;
    if (updateMode !== UPDATE_MODE_SCROLL_TILES) {
      view.recentHighlightRects = null;
    } else if (previous.length) {
      const first = view.getRenderedStartRow();
      const end = view.getRenderedEndRow();
      for (const item of previous) {
        if (!item.groupHighlights || !item.measuredLine) continue;
        const row = item.screenRange.start.row;
        if (row >= first && row < end) {
          (retained ??= new Map()).set(item.key, item);
        } else if (item.reusableRun && item.startRects.length <= 8) {
          const recent = (view.recentHighlightRects ??= new Map());
          recent.set(item.key, {
            line: item.measuredLine,
            range: item.screenRange,
            decoration: item.lineDecoration,
            rects: item.startRects,
          });
          if (recent.size > MAX_RECENT_MARKS) recent.delete(recent.keys().next().value);
        }
      }
    }
    if (view.decorationsToMeasure.highlights.length === 0) return;
    let originRect, lastMeasured;
    const lineHeight = view.getLineHeight();
    const relativeRect = (rect) => rectRelativeToOrigin(rect, originRect);
    for (let i = 0; i < view.decorationsToMeasure.highlights.length; i++) {
      const highlight = view.decorationsToMeasure.highlights[i];
      const { start, end } = highlight.screenRange;

      // To know where to draw the selection highlights, we'll inspect the text
      // nodes themselves and get some `ClientRects`.
      const singleRow = start.row === end.row;
      const screenLineStart = view.renderedScreenLineForRow(start.row);
      const screenLineEnd = singleRow ? screenLineStart : view.renderedScreenLineForRow(end.row);
      // A buffer change between measuring and rendering (e.g. a suggestion's
      // text edit inserting a newline) can shift screen lines so the marked
      // rows are no longer rendered. Skip the highlight for this frame; the
      // next update sees consistent state.
      const startComponent =
        screenLineStart && view.lineComponentsByScreenLineId.get(screenLineStart.id);
      const endComponent = singleRow
        ? startComponent
        : screenLineEnd && view.lineComponentsByScreenLineId.get(screenLineEnd.id);
      if (!startComponent || !endComponent) continue;
      // Only a scroll-only refill guarantees that the retained text has
      // the same layout. A normal render remeasures after edits, font or
      // decoration changes. Block positions always come from this pass.
      if (highlight.groupHighlights && singleRow) {
        highlight.measuredLine = screenLineStart;
        highlight.measuredElement = startComponent.element;
        highlight.lineDecoration = startComponent.props.lineDecoration;
        highlight.reusableRun =
          screenLineStart.startScreenColumn == null &&
          screenLineStart.lineText.length <= 1024 &&
          screenLineStart.tags.length < 8 &&
          startComponent.cachedTextNodes?.length === 1 &&
          !startComponent.props.textDecorations?.length &&
          !startComponent.cursorLinePinned;
        const old = retained?.get(highlight.key);
        const recent =
          !old && highlight.reusableRun && view.recentHighlightRects?.get(highlight.key);
        if (recent) view.recentHighlightRects.delete(highlight.key);
        if (
          (old &&
            old.measuredLine === screenLineStart &&
            old.measuredElement === startComponent.element &&
            old.screenRange.isEqual(highlight.screenRange)) ||
          (recent &&
            recent.line === screenLineStart &&
            recent.decoration === highlight.lineDecoration &&
            recent.range.isEqual(highlight.screenRange))
        ) {
          highlight.startRects = old ? old.startRects : recent.rects;
          highlight.endRects = null;
          highlight.startPixelTop = view.pixelPositionAfterBlocksForRow(start.row);
          highlight.endPixelTop = highlight.startPixelTop + lineHeight;
          view.decorationsToRender.highlights.push(highlight);
          continue;
        }
      }
      // Several marks may cover the same characters, especially after
      // clipping at viewport edges or folds. Share only a fresh DOM read
      // from this pass, never a previous frame or a cached scroll result.
      if (lastMeasured && lastMeasured.screenRange.isEqual(highlight.screenRange)) {
        highlight.startRects = lastMeasured.startRects;
        highlight.endRects = lastMeasured.endRects;
        highlight.startPixelTop = lastMeasured.startPixelTop;
        highlight.endPixelTop = lastMeasured.endPixelTop;
        view.decorationsToRender.highlights.push(highlight);
        continue;
      }
      originRect ??= view.refs.lineTiles.getBoundingClientRect();
      const { textNodes: startTextNodes } = startComponent;
      const { textNodes: endTextNodes } = endComponent;

      let startClientRects;
      let endClientRects = null;
      const startColumn = Math.max(0, start.column - (screenLineStart.startScreenColumn || 0));
      const endColumn = Math.max(0, end.column - (screenLineEnd.startScreenColumn || 0));
      if (!singleRow) {
        startClientRects = clientRectsForTextNodes(
          startTextNodes,
          Math.min(startColumn, screenLineStart.lineText.length),
          Math.max(0, screenLineStart.lineText.length),
        );
        endClientRects = clientRectsForTextNodes(
          endTextNodes,
          0,
          Math.min(endColumn, screenLineEnd.lineText.length),
        );
      } else {
        startClientRects = clientRectsForTextNodes(
          startTextNodes,
          Math.min(startColumn, screenLineStart.lineText.length),
          Math.min(endColumn, screenLineStart.lineText.length),
        );
      }

      highlight.startPixelTop = view.pixelPositionAfterBlocksForRow(start.row);
      // We use these `ClientRect`s for their X-axis coordinates;
      // `startPixelTop` above tells us where to start the highlight on the
      // Y-axis.
      highlight.startRects = startClientRects.map(relativeRect);
      const endTop = singleRow
        ? highlight.startPixelTop
        : view.pixelPositionAfterBlocksForRow(end.row);
      highlight.endPixelTop = endTop + lineHeight;
      highlight.endRects = endClientRects ? endClientRects.map(relativeRect) : null;
      lastMeasured = highlight;

      view.decorationsToRender.highlights.push(highlight);
    }
  },

  updateCursorsToRender(view) {
    view.decorationsToRender.cursors.length = 0;
    // A cursor outside the rendered range has no input anchor this frame.
    // Keeping its old position can make browser focus reveal an obsolete row
    // after a bulk edit, even beyond the newly shortened content.
    view.hiddenInputPosition = null;
    view.measuredInputCursorAnchor = null;

    view.decorationsToMeasure.cursors.forEach((cursor) => {
      const { screenPosition, className, style } = cursor;
      const { row, column } = screenPosition;
      const windowLine = view.renderedScreenLineForRow(row);
      if (
        windowLine?.startScreenColumn != null &&
        (column < windowLine.startScreenColumn ||
          column > windowLine.startScreenColumn + windowLine.lineText.length)
      )
        return;

      const pixelTop = view.pixelPositionAfterBlocksForRow(row);
      const pixelLeft = view.pixelLeftForRowAndColumn(row, column);
      // A buffer change between measuring and rendering can shift screen lines
      // so this row's horizontal position was never measured. Skip the cursor
      // for this frame (as highlights do) rather than pushing a NaN pixelLeft/
      // pixelWidth; the next update sees consistent state.
      if (pixelLeft == null) return;
      let pixelWidth;
      if (cursor.columnWidth === 0) {
        pixelWidth = view.getBaseCharacterWidth();
      } else {
        const nextPixelLeft = view.pixelLeftForRowAndColumn(row, column + 1);
        pixelWidth =
          nextPixelLeft == null ? view.getBaseCharacterWidth() : nextPixelLeft - pixelLeft;
      }

      const anchorLeft = view.pixelLeftForCursorAnchor(windowLine, column);
      const cursorPosition = {
        pixelTop,
        pixelLeft: anchorLeft ?? pixelLeft,
        pixelWidth,
        className,
        style,
      };
      view.decorationsToRender.cursors.push(cursorPosition);
      if (cursor.isLastCursor) {
        view.hiddenInputPosition = cursorPosition;
        if (anchorLeft != null && view.pendingAutoscroll?.target?.cursor) {
          view.measuredInputCursorAnchor = { row, column, left: anchorLeft };
        }
      }
    });
  },

  pixelLeftForCursorAnchor(view, screenLine, column) {
    if (
      !screenLine ||
      (!view.textDecorationState.cursorAnchors.size && !view.extraLineDecorations.size)
    )
      return;
    const line = view.lineComponentsByScreenLineId.get(screenLine.id);
    const anchor = line?.cursorAnchors?.get(column - (screenLine.startScreenColumn || 0));
    if (!anchor) return;

    // Glyph measurements still describe the real text shifted by the
    // decoration. Only the caret and its native input share this boundary.
    return roundToPhysicalPixelBoundary(
      anchor.getBoundingClientRect().left -
        line.element.getBoundingClientRect().left +
        (view.renderOriginLeft || 0),
      view.window.devicePixelRatio,
    );
  },

  updateOverlaysToRender(view) {
    return updateOverlaysToRender(view);
  },

  // An overlay whose content settled to a new size may no longer fit the side
  // it was given, and the side it vacates may be what another overlay wanted,
  // so the whole pass runs again rather than this one overlay being re-placed
  // against a picture that has moved on. Safe here: `decorationsToRender` is
  // cleared only at the start of the next frame, so it still describes this
  // one, and the observer that reported the resize is disconnected until the
  // next tick.
  didResizeOverlay(view, resizedComponent) {
    view.updateOverlayPositions(resizedComponent);
  },

  updateOverlayPositions(view, resizedComponent) {
    if (view.updatingOverlays || view.decorationsToRender.overlays.length === 0) return;
    view.updatingOverlays = true;
    try {
      view.updateOverlaysToRender();
      for (const overlayProps of view.decorationsToRender.overlays) {
        const component = view.overlayComponentsByElement.get(overlayProps.element);
        if (!component) continue;
        // The overlay that reported the resize is always updated, even when it
        // did not move: it is waiting on the update promise that resolves.
        // The rest are left alone unless their placement changed or they are
        // awaiting this update (fractional motion may round to the same pixel) —
        // their own observers are still connected, and writing to them for no
        // reason is how a resize in one becomes a resize in another.
        if (component === resizedComponent || needsPlacement(component, overlayProps)) {
          component.update(overlayProps);
        }
      }
    } finally {
      view.updatingOverlays = false;
    }
  },

  // Reconciles overlay decoration components, keyed by their content element,
  // as children of the root element following the client container.
  syncOverlayDecorations(view) {
    if (view.decorationsToRender.overlays.length === 0) {
      if (!view.overlayComponentsByElement.size) return;
      // Removing a custom element can synchronously rebind the editor and
      // mount new overlays. Retire only the old owners before touching DOM.
      const stale = [...view.overlayComponentsByElement.values()];
      view.overlayComponentsByElement.clear();
      for (const overlay of stale) overlay.destroy();
      for (const overlay of stale) overlay.element.remove();
      return;
    }
    // Typing often keeps a single completion popup mounted. The first
    // write publishes its current marker and class. After measurement only
    // the placement can change, and the wrapper is already in DOM order.
    if (
      view.decorationsToRender.overlays.length === 1 &&
      view.overlayComponentsByElement.size === 1
    ) {
      const next = view.decorationsToRender.overlays[0];
      const current = view.overlayComponentsByElement.get(next.element);
      if (current && current.element === view.element.lastChild) {
        if (!view.measuredContent || needsPlacement(current, next)) current.update(next);
        return;
      }
    }
    const seenOverlayElements = new Set();
    const orderedElements = [];

    for (let i = 0; i < view.decorationsToRender.overlays.length; i++) {
      const overlayProps = view.decorationsToRender.overlays[i];
      seenOverlayElements.add(overlayProps.element);

      const componentProps = Object.assign(
        {
          overlayComponents: view.overlayComponents,
          didResize: view.didResizeOverlay,
        },
        overlayProps,
      );

      let overlayComponent = view.overlayComponentsByElement.get(overlayProps.element);
      if (overlayComponent) {
        overlayComponent.update(componentProps);
      } else {
        overlayComponent = new OverlayComponent(componentProps);
        view.overlayComponentsByElement.set(overlayProps.element, overlayComponent);
      }
      orderedElements.push(overlayComponent.element);
    }

    view.overlayComponentsByElement.forEach((overlayComponent, element) => {
      if (!seenOverlayElements.has(element)) {
        overlayComponent.destroy();
        overlayComponent.element.remove();
        view.overlayComponentsByElement.delete(element);
      }
    });

    let nextElement = null;
    for (let i = orderedElements.length - 1; i >= 0; i--) {
      const element = orderedElements[i];
      if (element.parentNode !== view.element || element.nextSibling !== nextElement) {
        view.element.insertBefore(element, nextElement);
      }
      nextElement = element;
    }
  },
};
