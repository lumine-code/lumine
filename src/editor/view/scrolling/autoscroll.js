"use strict";

const Range = require("../../../text/range");

module.exports = {
  didRequestAutoscroll(view, autoscroll, target) {
    view.takeOverScroll();
    view.pendingScrollLeftColumn = null;
    const position = target?.bufferPosition;
    const tracker = position && view.props.model.getBuffer().trackTransactionPosition(position);
    const direction = target?.cursor ? view.keyboardScroll.direction : 0;
    view.pendingAutoscroll = { ...autoscroll, target, tracker, direction };
    if (view.scrollAnimator.isAnimating() && view.keyboardScroll.pin?.direction !== direction)
      view.scrollAnimator.cancel();
    view.scheduleUpdate();
  },

  clearPendingAutoscroll(view) {
    view.pendingAutoscroll?.tracker?.dispose();
    view.pendingAutoscroll = null;
  },

  getAutoscrollScreenRange(view, { screenRange, target, tracker }) {
    if (tracker) {
      const position = view.props.model.screenPositionForBufferPosition(tracker.position);
      return Range(position, position);
    }
    const owner = target?.cursor ?? target?.selection;
    if (!owner) return screenRange;
    if (owner.marker.isDestroyed()) return null;
    return owner.getScreenRange();
  },

  getAutoscrollScreenPosition(view) {
    if (!view.pendingAutoscroll) return;
    const { screenRange, options } = view.pendingAutoscroll;
    return options?.reversed === false ? screenRange?.end : screenRange?.start;
  },

  takeOverScroll(view, { horizontalOnly = false, native = false, verticalOnly = false } = {}) {
    if (verticalOnly) view.nativeScroll?.overrideAxis(false);
    else if (!native && !view.props.model.isDestroyed()) view.nativeScroll?.interruptWheel();
    view.clearPendingAutoscroll();
    if (horizontalOnly) {
      view.pendingScrollLeftColumn = null;
      return;
    }
    view.scrollIntentVersion++;
    view.pendingScrollAnchor = null;
    view.pendingScrollTopRow = null;
    view.pendingReflowScrollAnchor = null;
    view.settlingScrollAnchor = null;
  },

  isCurrentScrollIntent(view, model, version) {
    return (
      view.props.model === model && view.scrollIntentVersion === version && !model.isDestroyed()
    );
  },

  flushPendingLogicalScrollPosition(view) {
    const { model } = view.props;
    let changedScrollTop = false;
    if (view.pendingScrollAnchor) {
      // May decline (and stay pending) while the container has no real height;
      // updateSyncBeforeMeasuringContent retries once the layout is real.
      changedScrollTop = view.flushPendingCopyScrollAnchor();
      if (!changedScrollTop && view.pendingScrollAnchor) {
        // Still pending: position provisionally (without consuming the anchor)
        // so any frame painted before the layout settles already shows the
        // right region instead of the top of the buffer. A row anchor doesn't
        // depend on the viewport height, so this is usually already exact; the
        // authoritative restore corrects any residue before the next paint.
        changedScrollTop = view.restoreScrollAnchor(view.pendingScrollAnchorState.snapshot());
      }
    } else if (view.pendingScrollTopRow > 0) {
      const row = view.pendingScrollTopRow;
      view.pendingScrollTopRow = null;
      changedScrollTop = view.setScrollTopRow(row, false);
    }

    // The row callback may have selected a different document with its
    // own initial position, or explicitly revealed a newer column.
    if (view.props.model !== model || model.isDestroyed()) return;
    let changedScrollLeft = false;
    if (view.pendingScrollLeftColumn > 0) {
      const column = view.pendingScrollLeftColumn;
      view.pendingScrollLeftColumn = null;
      changedScrollLeft = view.setScrollLeftColumn(column, false);
    }

    if (view.props.model === model && (changedScrollTop || changedScrollLeft)) {
      view.updateSync();
    }
  },

  autoscrollVertically(view, screenRange, options) {
    if (view.pendingAutoscroll) view.pendingAutoscroll.animatedTop = null;
    const screenRangeTop = view.pixelPositionAfterBlocksForRow(screenRange.start.row);
    const screenRangeBottom =
      view.pixelPositionAfterBlocksForRow(screenRange.end.row) + view.getLineHeight();
    const verticalScrollMargin = view.getVerticalAutoscrollMargin();

    view.autoscrollVerticallyIntoZone(
      screenRangeTop,
      screenRangeBottom,
      options?.mode ?? [0, 100],
      verticalScrollMargin,
      options?.reversed !== false,
    );
    return false;
  },

  // Brings the range to rest somewhere inside a caller-defined band of the
  // viewport. The two percentages say where the range lands after it leaves the
  // band through the top and after it leaves through the bottom; between them
  // they also describe the band, so nothing moves while the range is already
  // inside it. Ordered, they name the edge the range just crossed, which moves
  // it the least. Inverted, they name the opposite edge, which throws it across
  // the viewport and leaves the most room ahead of it. Equal, there is no band
  // left and the range is pinned to that one spot.
  //
  // A percentage measures the signed travel the range has between the two
  // autoscroll margins, so 0 rests its start against the top margin and 100
  // rests its end against the bottom one. When the range is taller than that
  // space, the travel is negative and no resting band can contain it; the
  // active end then chooses which landing percentage wins. This makes
  // `[0, 100]` precisely the default behaviour and `50` precisely `center` for
  // ranges of every height.
  autoscrollVerticallyIntoZone(
    view,
    rangeTop,
    rangeBottom,
    [afterLeavingTop, afterLeavingBottom],
    margin,
    reversed,
  ) {
    const travel = view.getContentViewportHeight() - 2 * margin - (rangeBottom - rangeTop);
    const offsetForPercentage = (percentage) => margin + travel * (percentage / 100);
    const topOffset = offsetForPercentage(afterLeavingTop);
    const bottomOffset = offsetForPercentage(afterLeavingBottom);

    if (travel < 0) {
      view.setAutoscrollTop(rangeTop - (reversed ? topOffset : bottomOffset));
      return;
    }

    const relativeTop = rangeTop - view.getScrollTop();

    if (relativeTop < Math.min(topOffset, bottomOffset)) {
      view.setAutoscrollTop(rangeTop - topOffset, margin);
    } else if (relativeTop > Math.max(topOffset, bottomOffset)) {
      view.setAutoscrollTop(rangeTop - bottomOffset, margin);
    }
  },

  setAutoscrollTop(view, top, margin = 0) {
    const request = view.pendingAutoscroll;
    if (
      request?.direction &&
      view.visible &&
      top >= 0 &&
      Math.round(top) <= view.getMaxScrollTop()
    ) {
      const distance = (top - view.getScrollTop()) * request.direction;
      // Keep the real insertion row on screen even during a burst of input.
      if (distance > 0 && distance <= margin) {
        request.animatedTop = top;
        return;
      }
    }
    return view.setScrollTop(top);
  },

  pinCursor(view, row, y) {
    view.refs.cursorsAndInput.pinCursor(
      view.refs,
      view.lineComponentForRow(row),
      y,
      view.getLineHeight(),
    );
  },

  releaseCursorPin(view) {
    if (!view.refs.cursorsAndInput.releasePin()) return;
    // A pending reveal or a measurement in progress already owns the next pass.
    if (
      view.measuredContent &&
      !view.pendingAutoscroll &&
      view.attached &&
      view.visible &&
      !view.suppressUpdates &&
      !view.props.model.isDestroyed()
    )
      view.updateSync();
  },

  autoscrollHorizontally(view, screenRange, options, target) {
    const horizontalScrollMargin = view.getHorizontalAutoscrollMargin();
    const gutterContainerWidth = view.getGutterContainerWidth();
    const { start, end } = screenRange;
    let left = view.pixelLeftForRowAndColumn(start.row, start.column);
    let right = view.pixelLeftForRowAndColumn(end.row, end.column);
    let preferLeft = options?.reversed !== false;
    if (target?.cursor) {
      const measured = view.measuredInputCursorAnchor;
      const caret =
        measured?.row === start.row && measured.column === start.column
          ? measured.left
          : view.pixelLeftForCursorAnchor(view.renderedScreenLineForRow(start.row), start.column);
      if (caret != null) {
        left = caret;
        right = caret + view.getBaseCharacterWidth();
      }
    }
    if (left > right) {
      // Document order and horizontal order can differ across rows. The
      // requested active end still wins when both ends cannot fit.
      [left, right] = [right, left];
      preferLeft = !preferLeft;
    }
    const min =
      right == null
        ? -Infinity
        : Math.min(view.getScrollWidth(), right + horizontalScrollMargin + gutterContainerWidth) -
          view.getContentViewportWidth();
    const max = left == null ? Infinity : Math.max(0, left - horizontalScrollMargin);
    const scrollLeft = view.getScrollLeft();
    const targetScrollLeft = preferLeft
      ? Math.min(Math.max(scrollLeft, min), max)
      : Math.max(Math.min(scrollLeft, max), min);
    if (scrollLeft !== 0 || targetScrollLeft !== 0) view.setScrollLeft(targetScrollLeft);
  },

  getVerticalAutoscrollMargin(view) {
    const maxMarginInLines = Math.floor(
      (view.getContentViewportHeight() / view.getLineHeight() - 1) / 2,
    );
    const marginInLines = Math.min(view.props.model.verticalScrollMargin, maxMarginInLines);
    return marginInLines * view.getLineHeight();
  },

  getHorizontalAutoscrollMargin(view) {
    const maxMarginInBaseCharacters = Math.floor(
      (view.getContentViewportWidth() / view.getBaseCharacterWidth() - 1) / 2,
    );
    const marginInBaseCharacters = Math.min(
      view.props.model.horizontalScrollMargin,
      maxMarginInBaseCharacters,
    );
    return marginInBaseCharacters * view.getBaseCharacterWidth();
  },
};
