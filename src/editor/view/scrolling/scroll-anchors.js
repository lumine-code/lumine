"use strict";

const Point = require("../../../text/point");
const { Disposable } = require("@lumine-code/event-kit");
const PendingScrollAnchor = require("../../state/pending-scroll-anchor");

module.exports = {
  // Called by the model just before the display layer resets its screen-row
  // geometry. Records where the viewport is anchored (in buffer coordinates)
  // while the old geometry is still fully populated and queryable, so the next
  // update can put the same content back under the viewport after re-wrapping.
  willResetDisplayLayer(view) {
    if (view.pendingAutoscroll) return;
    // A copy's inherited anchor hasn't been applied yet; there is no viewport
    // state worth capturing, and the pending anchor is restored later anyway.
    if (view.pendingScrollAnchor) return;
    // A single reflow can reset the display layer more than once (e.g.
    // updateModelSoftWrapColumn relays the width twice around a scrollbar
    // measurement). Only capture on the first reset of a cycle so the anchor
    // reflects the settled pre-reflow geometry rather than a half-reset,
    // not-yet-restored intermediate state.
    if (view.pendingReflowScrollAnchor) return;
    // While a freshly copied editor's layout is still settling, re-apply its
    // exact source anchor across each reflow instead of re-capturing (which
    // would drift with the transient width and placeholder height).
    const anchor = view.settlingScrollAnchor || view.captureScrollAnchor();
    view.pendingReflowScrollAnchor = anchor;
    return anchor;
  },

  getScrollAnchorForState(view) {
    return (
      view.pendingScrollAnchorState?.snapshot() ??
      view.reflowScrollAnchor?.snapshot() ??
      view.captureScrollAnchor()
    );
  },

  flushPendingReflowScrollAnchor(view) {
    if (!view.pendingReflowScrollAnchor || !view.hasInitialMeasurements) return false;
    const anchor = view.reflowScrollAnchor.snapshot();
    view.pendingReflowScrollAnchor = null;
    return view.restoreScrollAnchor(anchor);
  },

  captureEditScrollAnchor(view, insertionPoint, { anchorTextBoundary = true } = {}) {
    if (
      !view.hasInitialMeasurements ||
      view.pendingScrollAnchor ||
      view.pendingReflowScrollAnchor ||
      view.pendingAutoscroll ||
      (insertionPoint && view.focused)
    )
      return null;
    const scrollTop = view.scrollTop;
    const row = view.rowForPixelPosition(scrollTop);
    const bufferPosition = view.props.model.displayLayer.bufferPositionForPreviousScreenPosition(
      Point(row, 0),
      { indexedOnly: true },
    );
    if (!bufferPosition || (insertionPoint && !insertionPoint.isEqual(bufferPosition))) return null;
    const rowEdge = view.rowEdgeForPixelPosition(row, scrollTop, { anchorTextBoundary });
    return {
      type: "row",
      bufferPosition,
      rowEdge,
      offset: view.pixelPositionForRowEdge(row, rowEdge) - scrollTop,
      scrollIntentVersion: view.scrollIntentVersion,
    };
  },

  pinScrollAnchorToBlockDecoration(view, decoration) {
    view.scrollAnchorBlockDecoration = decoration;
    return new Disposable(() => {
      // Only if it is still ours: a second gesture that started before this one
      // was disposed owns the pin, and must not have it taken away.
      if (view.scrollAnchorBlockDecoration === decoration) {
        view.scrollAnchorBlockDecoration = null;
      }
    });
  },

  // Records a viewport anchor in buffer coordinates that survives a soft-wrap
  // reflow. A block decoration pinned by a resize gesture wins outright; failing
  // that the last cursor is anchored whenever it is on-screen, regardless of how
  // the viewport last moved; otherwise the row at the vertical midpoint of the
  // viewport is anchored. With `anchorTop` — the block-geometry path — the
  // cursor never decides and the first (partially) visible row is anchored
  // instead of the midpoint. The row edge distinguishes text from the blocks
  // around it so rewrapping or remeasurement can restore the same pixel offset.
  captureScrollAnchor(view, { anchorTop = false } = {}) {
    if (!view.hasInitialMeasurements) return null;

    const { model } = view.props;
    const scrollTop = view.getScrollTop();
    const preserveScrollExtent = view.preservedScrollTop > 0;
    anchorTop ||= preserveScrollExtent;

    let screenRow = null;
    let bufferPosition = null;
    let rowEdge;

    const pinned = view.scrollAnchorBlockDecoration;
    if (pinned && !pinned.isDestroyed()) {
      const marker = pinned.getMarker();
      if (marker.isValid()) {
        bufferPosition = marker.getStartBufferPosition();
        screenRow = model.screenPositionForBufferPosition(bufferPosition).row;
      }
    }

    if (screenRow === null && !anchorTop) {
      const cursorRow = model.getCursorScreenPosition().row;
      const cursorTop = view.pixelPositionAfterBlocksForRow(cursorRow);
      if (
        cursorTop < scrollTop + view.getContentViewportHeight() &&
        cursorTop + view.getLineHeight() > scrollTop
      ) {
        screenRow = cursorRow;
        // A caret at the unadorned viewport edge shares the origin with a
        // block that may be measured in this reflow. Keep that block visible.
        rowEdge =
          cursorTop === scrollTop
            ? view.rowEdgeForPixelPosition(cursorRow, cursorTop)
            : "text-start";
        // Anchor the cursor's actual buffer position, not column 0 of its
        // current wrapped screen row. After the width changes, that wrapped
        // segment may start at a different buffer column; anchoring its old
        // start would therefore preserve the wrong visual row.
        bufferPosition = model.getCursorBufferPosition();
      }
    }
    if (screenRow === null) {
      const referencePixel = anchorTop
        ? scrollTop
        : scrollTop + view.getContentViewportHeight() / 2;
      // The block path never takes the bottom anchor: scrollPastEnd caps the
      // scroll three lines above the content bottom, so a first visible row
      // always exists, and anchoring it lets a block at the end grow into the
      // past-end gap instead of scrolling the text up to preserve the gap.
      if (!anchorTop && referencePixel > view.getContentHeight()) {
        // Scrolled more than half a screen past the end (scrollPastEnd): anchor
        // the distance from the maximum scroll so the empty past-end gap below
        // the content keeps its size. This is relative to the scroll extent
        // rather than a buffer position, so it survives a reflow that wraps to a
        // different height (where a content-relative anchor drifts, since the
        // content height is only approximate for the unrendered rows).
        return {
          type: "bottom",
          bottomOffset: Math.max(0, view.getMaxScrollTop() - scrollTop),
        };
      }
      screenRow = view.rowForPixelPosition(referencePixel);
      rowEdge = view.rowEdgeForPixelPosition(screenRow, referencePixel);
    }

    if (bufferPosition === null) {
      bufferPosition = model.bufferPositionForScreenPosition(Point(screenRow, 0));
    }
    const rowPixel = view.pixelPositionForRowEdge(screenRow, rowEdge);
    const anchor = {
      type: "row",
      bufferPosition,
      offset: rowPixel - scrollTop,
    };
    if (rowEdge) anchor.rowEdge = rowEdge;
    if (preserveScrollExtent) anchor.preserveScrollExtent = true;
    return anchor;
  },

  pixelPositionForRowEdge(view, row, edge) {
    if (edge === "text-start") return view.pixelPositionAfterBlocksForRow(row);
    if (edge === "text-end") return view.pixelPositionAfterBlocksForRow(row) + view.getLineHeight();
    return view.pixelPositionBeforeBlocksForRow(row);
  },

  rowEdgeForPixelPosition(view, row, pixel, { anchorTextBoundary = false } = {}) {
    const textTop = view.pixelPositionAfterBlocksForRow(row);
    if (pixel < textTop) return;
    if (pixel >= textTop + view.getLineHeight() && view.heightForBlockDecorationsAfterRow(row) > 0)
      return "text-end";
    // At an unadorned row boundary a newly inserted block should be visible.
    if (anchorTextBoundary || pixel > view.pixelPositionBeforeBlocksForRow(row))
      return "text-start";
  },

  // Queue an externally supplied buffer-based anchor for restoration once the
  // editor's current layout has been measured. It stays authoritative through
  // the reflows of a newly attached or resized pane, just like an anchor
  // inherited by TextEditor::copy.
  setScrollAnchor(view, anchor, { trackBufferPosition = false } = {}) {
    view.takeOverScroll();
    const buffer = trackBufferPosition ? view.props.model.getBuffer() : null;
    view.pendingScrollAnchorState = anchor ? new PendingScrollAnchor(anchor, buffer) : null;
    view.scheduleUpdate();
  },

  holdScrollAnchor(view, anchor) {
    // Two consumers may apply the very same snapshot. Each acquisition needs
    // its own identity so a late disposal cannot cancel its replacement.
    const owned = { ...anchor };
    if (owned.type === "row" && Number.isFinite(owned.offset)) {
      owned.bufferPosition = view.props.model.clipBufferPosition(owned.bufferPosition).copy();
    } else if (owned.type !== "bottom" || !Number.isFinite(owned.bottomOffset)) {
      throw new TypeError("Expected a row or bottom scroll anchor");
    }
    view.setScrollAnchor(owned);
    const isActive = () =>
      view.pendingScrollAnchor === owned ||
      view.settlingScrollAnchor === owned ||
      view.pendingReflowScrollAnchor === owned;
    return {
      isActive,
      restore: () => {
        if (!isActive()) return false;
        view.restoreScrollAnchor(owned);
        return isActive();
      },
      dispose: () => {
        if (view.pendingScrollAnchor === owned) view.pendingScrollAnchor = null;
        if (view.settlingScrollAnchor === owned) view.settlingScrollAnchor = null;
        if (view.pendingReflowScrollAnchor === owned) view.pendingReflowScrollAnchor = null;
      },
    };
  },

  // Returns whether the scroll position changed.
  restoreScrollAnchor(view, anchor) {
    if (!anchor || !view.hasInitialMeasurements) return false;

    let changed;
    if (anchor.type === "bottom") {
      // Populate the spatial index through the end of the buffer so
      // getMaxScrollTop reflects the real wrapped height rather than the
      // approximation derived from the rows indexed so far. A bottom anchor
      // means the viewport is at the very end, so this work is needed to
      // render there anyway.
      const { model } = view.props;
      model.screenPositionForBufferPosition(model.getBuffer().getEndPosition());
      view.derivedDimensionsCache = {};
      const target = view.getMaxScrollTop() - anchor.bottomOffset;
      changed = view.setScrollTop(target);
      return changed;
    }

    const screenPosition = view.props.model.screenPositionForBufferPosition(anchor.bufferPosition);
    let target = view.pixelPositionForRowEdge(screenPosition.row, anchor.rowEdge) - anchor.offset;
    if (anchor.preserveScrollExtent) {
      target = Math.min(target, view.getContentHeight());
      view.preservedScrollTop = Math.max(0, target);
      view.derivedDimensionsCache = {};
    }
    changed = view.setScrollTop(target);
    return changed;
  },

  // Keep the first visible content through the edit and its publication.
  preserveScrollPosition(view, callback) {
    const { model } = view.props;
    if (!view.hasInitialMeasurements || model.getAutoHeight() || model.isMini()) return callback();

    const buffer = model.getBuffer();
    const source = buffer.getTextSnapshot();
    const revision = buffer.getTextRevision();
    const scrollIntentVersion = view.scrollIntentVersion;
    const displayLayer = model.displayLayer;
    const pendingChanges = displayLayer.hasPendingChanges();
    const scrollTop = pendingChanges ? view.scrollTop : view.getScrollTop();
    const row = view.rowForPixelPosition(scrollTop);
    const rowEdge = view.rowEdgeForPixelPosition(row, scrollTop, { anchorTextBoundary: true });
    const offset = view.pixelPositionForRowEdge(row, rowEdge) - scrollTop;
    const screenPosition = Point(row, 0);
    const bufferPosition = pendingChanges
      ? displayLayer.bufferPositionForPreviousScreenPosition(screenPosition)
      : model.bufferPositionForScreenPosition(screenPosition);
    const tracker = buffer.trackTransactionPosition(bufferPosition);
    const restore = () => {
      const currentPosition = tracker.position;
      tracker.dispose();
      if (currentPosition && view.isCurrentScrollIntent(model, scrollIntentVersion)) {
        // Keep enough scroll extent at EOF even when rows below disappear.
        view.restoreScrollAnchor({
          type: "row",
          bufferPosition: currentPosition,
          rowEdge,
          offset,
          preserveScrollExtent: true,
        });
        view.scheduleUpdate();
      }
    };
    const finish = (changed) => {
      if (!changed || view.pendingEditScrollRestoration === buffer) {
        tracker.dispose();
        return;
      }
      if (
        buffer.deferTransactionCompletion((committed) => {
          if (view.pendingEditScrollRestoration === buffer)
            view.pendingEditScrollRestoration = null;
          if (committed) restore();
          else tracker.dispose();
        })
      ) {
        // Keep the first anchor across multiple operations in the same edit.
        // Each subsequent splice already moves that marker through the buffer.
        view.pendingEditScrollRestoration = buffer;
      } else {
        restore();
      }
    };
    let result;
    try {
      result = callback();
    } catch (error) {
      finish(buffer.getTextRevision() !== revision && !buffer.getTextSnapshot().equals(source));
      throw error;
    }
    finish(buffer.getTextRevision() !== revision);
    return result;
  },

  // Runs a synchronous spatial-index mutation while preserving the editor's
  // current visual anchor. Explicit cursor autoscroll remains authoritative:
  // pending autoscroll is applied later in the same update after block
  // decoration measurements have settled.
  withScrollAnchor(view, callback) {
    const { model } = view.props;
    if (model.isDestroyed()) return callback();
    if (view.shouldDeferBlockProjection()) {
      if (!view.blockProjectionPending) {
        view.pendingReflowScrollAnchor ??= view.captureEditScrollAnchor(null, {
          anchorTextBoundary: false,
        });
        view.blockProjectionPending = true;
      }
      return callback();
    }

    // Block geometry changed in place — content resized itself underneath the
    // user, no gesture of theirs caused it — so the top edge of the viewport
    // is what holds still, never the cursor: which row a stale caret happens
    // to sit on must not decide where the viewport lands.
    const version = view.scrollIntentVersion;
    const anchor = view.captureScrollAnchor({ anchorTop: true });
    try {
      return callback();
    } finally {
      if (view.isCurrentScrollIntent(model, version)) view.restoreScrollAnchor(anchor);
    }
  },

  // Applies the viewport anchor inherited from the editor this one was copied
  // from, restoring the source's visual position through this editor's own
  // (possibly different) soft-wrap geometry. Declines while the scroll
  // container has no real height yet — a freshly split pane is measured before
  // the layout settles, and an anchor restored (and later re-captured) against
  // that placeholder geometry drifts the viewport away from the source.
  flushPendingCopyScrollAnchor(view) {
    if (!view.pendingScrollAnchor || !view.hasInitialMeasurements) return false;
    if (view.getScrollContainerClientHeight() <= 0) return false;

    const anchor = view.pendingScrollAnchorState.snapshot();
    view.pendingScrollAnchor = null;
    view.pendingScrollTopRow = null;
    // Keep re-applying this anchor across the reflows a new split pane goes
    // through while the panes resize into place; drop any reflow anchor
    // captured from the transient geometry before this authoritative restore.
    view.settlingScrollAnchor = anchor;
    view.pendingReflowScrollAnchor = null;
    return view.restoreScrollAnchor(anchor);
  },
};
