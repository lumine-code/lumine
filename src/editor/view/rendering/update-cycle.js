"use strict";

const { UPDATE_MODE_NORMAL, UPDATE_MODE_SCROLL_TILES } = require("../component-helpers");
const { originForOffset } = require("../scrolling/scroll-coordinate-space");
const AnimationFrame = require("../../../ui/animation-frame");
const rootClassIsUnused = require("./selection-styles");

// The document scheduler used to batch DOM reads and writes across editor
// updates. In a Lumine window this is the view registry (`lumine.views`),
// installed at window initialization. Standalone component usage outside a
// full editor environment falls back to etch's default scheduler — the module
// is loaded in every window anyway for the dock and several bundled packages.
let scheduler = null;

function getScheduler() {
  if (!scheduler) scheduler = require("@lumine-code/etch").getScheduler();
  return scheduler;
}

// A worker can return colors and fold markers for dozens of embedded editors
// in one turn. Reconcile one offscreen editor per frame in each window. A
// reveal or a regular update consumes its latest results immediately.
const syntaxQueues = new WeakMap();

function scheduleOffscreenSyntax(view) {
  if (
    view.visible ||
    !view.attached ||
    view.updatedSynchronously ||
    view.suppressUpdates ||
    !view.props.model.getAutoHeight() ||
    !view.props.model.isReadOnly() ||
    !view.lineTileComponentsById.size
  )
    return false;
  if (view.syntaxQueue) return true;
  const owner = view.window;
  if (!owner || owner.closed) return false;
  let queue = syntaxQueues.get(owner);
  if (!queue) {
    const views = new Set();
    const frame = new AnimationFrame();
    const flush = () => {
      const next = views.values().next().value;
      cancelOffscreenSyntax(next);
      if (views.size) frame.schedule(owner, flush);
      next.updateSync();
    };
    queue = { views, frame, flush };
    syntaxQueues.set(owner, queue);
  }
  if (!queue.views.size) queue.frame.schedule(owner, queue.flush);
  queue.views.add(view);
  view.syntaxQueue = queue;
  return true;
}

function canDeferLineWidth(view) {
  const { model } = view.props;
  return (
    view.longestLineToMeasure != null &&
    model.isReadOnly() &&
    model.getAutoHeight() &&
    !model.getAutoWidth() &&
    view.softWrapFitsViewport()
  );
}

// The logical offset can outlive horizontal overflow after an edit, resize
// or font change. Clamp after resolving the new extent. When wrapping fits,
// the viewport supplies it without forcing a deferred width measurement.
function clampScrollLeft(view) {
  const left = view.getScrollLeft();
  if (left > 0) view.setScrollLeft(left);
}

function cancelOffscreenSyntax(view) {
  const queue = view.syntaxQueue;
  if (!queue) return;
  view.syntaxQueue = null;
  queue.views.delete(view);
  if (!queue.views.size) queue.frame.cancel();
}

function retireHiddenPane(view) {
  if (!view.visible || !view.isHiddenPaneItem()) return;
  // Reactivation without focus can restore the same box before the browser
  // observes a size change. Request a pre-paint notification even then.
  view.resizeObserver.unobserve(view.element);
  view.resizeObserver.observe(view.element);
  view.didHide();
}

function cancelQueuedWrite(view) {
  const request = view.queuedEditorWrite;
  if (!request) return;
  view.queuedEditorWrite = null;
  request.registration?.dispose?.();
}

function cancelScheduledRender(view) {
  // A queued first write still settles callers that start waiting after
  // hide, and can size an offscreen auto-height editor. Retire only a
  // render that has already started measuring or publishing its rows.
  if (!view.scheduledRender) return;
  cancelQueuedWrite(view);
  view.scheduledRender = null;
  view.updateScheduled = false;
  view.resolveNextUpdatePromise?.();
}

// Another writer may hide this pane before the read, or another reader may
// hide it before the final write. Never measure a covered token tree.
function ownsScheduledRender(view, render) {
  if (view.scheduledRender !== render) return false;
  if (view.props.model.isDestroyed()) cancelScheduledRender(view);
  else retireHiddenPane(view);
  return view.scheduledRender === render;
}

module.exports = {
  getScheduler,
  scheduleOffscreenSyntax,
  cancelOffscreenSyntax,
  cancelScheduledRender,

  setScheduler(newScheduler) {
    scheduler = newScheduler;
  },

  scheduleUpdate(view, nextUpdateOnlyBlinksCursors = false) {
    // These bail-outs resolve any pending update promise for the same reason
    // the mirrored ones in `updateSync` do: no update is going to happen, so a
    // caller already awaiting `getNextUpdatePromise()` would hang forever.
    const { model } = view.props;
    if (
      (!view.visible && (!view.attached || !model.getAutoHeight())) ||
      view.suppressUpdates ||
      model.isDestroyed()
    ) {
      // A destroyed editor must never render. Destroying an attached editor
      // emits synchronous marker and decoration events mid-teardown; rendering
      // from those would repopulate the destroyed display layer's spatial index
      // and read a buffer whose native resources may already be released.
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      return;
    }

    view.nextUpdateOnlyBlinksCursors =
      view.nextUpdateOnlyBlinksCursors !== false && nextUpdateOnlyBlinksCursors === true;

    if (view.updatedSynchronously) {
      view.updateSync();
    } else if (!view.updateScheduled) {
      view.updateScheduled = true;
      const request = (view.queuedEditorWrite = {});
      try {
        request.registration = getScheduler().updateDocument(() => {
          // A synchronous measurement may already have consumed this edit.
          // A copied callback must not take the next edit's place in the queue.
          if (view.queuedEditorWrite !== request) return;
          view.queuedEditorWrite = null;
          view.updateSync({ useScheduler: true });
        });
      } catch (error) {
        if (view.queuedEditorWrite === request) {
          view.queuedEditorWrite = null;
          view.updateScheduled = false;
          if (!view.scheduledRender) view.resolveNextUpdatePromise?.();
        }
        throw error;
      }
    }
  },

  updateSync(view, { useScheduler = false, updateMode = UPDATE_MODE_NORMAL } = {}) {
    cancelQueuedWrite(view);
    cancelOffscreenSyntax(view);
    // The pane can hide a tab between blur and its queued write. Retire
    // it before measuring the hidden token tree. A later intersection
    // notification is harmless and didShow renders any intervening edits.
    if (useScheduler) retireHiddenPane(view);
    // Don't proceed if the model was destroyed (see scheduleUpdate; an
    // already-scheduled update can also land after a synchronous destroy).
    if (view.props.model.isDestroyed()) {
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      view.updateScheduled = false;
      return;
    }

    // An auto-height editor contributes its content height to its parent's
    // layout even outside the viewport. Keep that geometry current without
    // marking it visible or starting its language mode's visible work. A
    // display:none ancestor has no layout box and still suppresses updates.
    // Resolve rather than leak an update promise when no update can happen.
    if (!view.visible && !view.canMeasureOffscreenAutoHeight()) {
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      view.updateScheduled = false;
      return;
    }

    // A collapsed ancestor can conceal the editor during didAttach. The
    // first resize after it expands may arrive while the editor remains
    // outside the viewport, before IntersectionObserver ever calls didShow.
    if (!view.hasInitialMeasurements) view.measureDimensions();
    const scrollbarPresentationChanged = view.updateScrollbarPresentation();

    // Don't proceed if we have to pay for a measurement anyway and detect
    // that we are no longer visible.
    if (
      (view.remeasureCharacterDimensions || view.remeasureAllBlockDecorations) &&
      !view.isVisible()
    ) {
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      view.updateScheduled = false;
      return;
    }

    const onlyBlinkingCursors = view.nextUpdateOnlyBlinksCursors;
    view.nextUpdateOnlyBlinksCursors = null;
    if (useScheduler && onlyBlinkingCursors && !scrollbarPresentationChanged) {
      view.refs.cursorsAndInput.updateCursorBlinkSync(view);
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      view.updateScheduled = false;
      return;
    }

    if (view.remeasureCharacterDimensions) {
      view.screenLineWindows?.clear();
      const originalLineHeight = view.getLineHeight();
      const originalBaseCharacterWidth = view.getBaseCharacterWidth();
      const scrollIntentVersion = view.scrollIntentVersion;
      const scrollAnchor =
        view.settlingScrollAnchor ?? view.captureScrollAnchor({ anchorTop: true });
      const scrollLeftColumn = view.getScrollLeftColumn();

      view.measureCharacterDimensions();
      view.measureGutterDimensions();
      view.queryLongestLine();

      const characterWidthChanged = view.getBaseCharacterWidth() !== originalBaseCharacterWidth;
      if (
        (view.getLineHeight() !== originalLineHeight || characterWidthChanged) &&
        view.scrollIntentVersion === scrollIntentVersion &&
        !view.pendingScrollAnchor &&
        !view.pendingAutoscroll
      ) {
        // A font change can rewrap the text in this same pass. Restore the
        // original reference once both character metrics and wrapping agree.
        view.pendingReflowScrollAnchor ??= scrollAnchor;
      }
      if (characterWidthChanged && view.scrollIntentVersion === scrollIntentVersion) {
        view.setScrollLeftColumn(scrollLeftColumn);
      }
      view.remeasureCharacterDimensions = false;
    }

    if (!view.visible && !view.preparingOffscreenLines && view.updateOffscreenAutoHeightLayout()) {
      if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
      view.updateScheduled = false;
      return;
    }

    if (
      (view.remeasureAllBlockDecorations || view.blockDecorationsToMeasure.size > 0) &&
      view.isVisible()
    )
      view.measureBlockDecorations();

    // Both phases consume the most recent render's shared rows and requests.
    // Claim them before mounting decorations, which can hide or rebind the
    // editor synchronously. A newer render takes over the existing waiter.
    const render = (view.scheduledRender = useScheduler === true ? {} : null);
    let autoscroll;
    try {
      autoscroll = view.updateSyncBeforeMeasuringContent(updateMode);
    } catch (error) {
      if (view.scheduledRender === render) cancelScheduledRender(view);
      throw error;
    }
    if (view.scheduledRender !== render) return;
    if (autoscroll === false) {
      cancelScheduledRender(view);
      view.updateScheduled = false;
      return;
    }
    if (useScheduler === true) {
      const documentScheduler = getScheduler();
      documentScheduler.readDocument(() => {
        let queuedWriter = false;
        try {
          if (!ownsScheduledRender(view, render)) return;
          const restartFrame = view.measureContentDuringUpdateSync(autoscroll);
          if (view.scheduledRender !== render) return;
          documentScheduler.updateDocument(() => {
            try {
              if (!ownsScheduledRender(view, render)) return;
              if (restartFrame) {
                view.updateSync({ useScheduler: true, updateMode });
              } else {
                view.updateSyncAfterMeasuringContent(updateMode);
              }
            } finally {
              if (view.scheduledRender === render) view.scheduledRender = null;
            }
          });
          queuedWriter = true;
        } finally {
          if (!queuedWriter && view.scheduledRender === render) view.scheduledRender = null;
        }
      });
    } else {
      const restartFrame = view.measureContentDuringUpdateSync(autoscroll, updateMode);
      if (restartFrame) {
        view.updateSync({ updateMode });
      } else {
        view.updateSyncAfterMeasuringContent(updateMode);
      }
    }

    view.updateScheduled = false;
    if (view.pendingAutoscroll && view.pendingAutoscroll !== autoscroll?.request)
      view.scheduleUpdate();
  },

  updateOffscreenAutoHeightLayout(view) {
    const { model } = view.props;
    if (model.getAutoWidth() || view.blockDecorationElements.size > 0) return false;
    // ResizeObserver sees newly opened search fields before their first
    // intersection. A fresh, empty mini editor already owns its placeholder
    // and has no scrollbar or gutter to size. Give it its full line height
    // now, leaving text and caret measurement to didShow (also on focus).
    const emptyInput =
      model.isMini() &&
      !model.usesBoundedAutoSize() &&
      !view.focused &&
      !view.pendingAutoscroll &&
      !view.lineTileComponentsById.size &&
      model.isEmpty() &&
      view.placeholderTextElement &&
      view.lastPlaceholderText === model.getPlaceholderText();
    // Wrapping within the viewport needs no longest-line DOM measurement or
    // horizontal scrollbar space. A minimum/fixed column wider than the view
    // retains the full measurement path, including its horizontal rail.
    if (!emptyInput && !model.isSoftWrapped()) return false;

    view.queryMaxLineNumberDigits();
    view.queryGuttersToRender();
    // A gutter's width changes the wrapping width. Reconcile its measurement
    // placeholder through the full path when its digits or configuration
    // change; ordinary offscreen sizing keeps the existing gutter shell.
    if (
      view.remeasureGutterDimensions ||
      view.showLineNumbers !== model.doesShowLineNumbers() ||
      view.guttersToRender.some(
        (gutter) => gutter !== model.getLineNumberGutter() && gutter.isVisible(),
      )
    ) {
      return false;
    }

    view.derivedDimensionsCache = {};
    view.updateModelSoftWrapColumn();
    if (!emptyInput && !view.softWrapFitsViewport()) return false;
    // Auto-height is part of the parent's layout, so its full wrapped extent
    // must be exact even though none of its lines needs to paint yet.
    model.getScreenLineCount();
    view.derivedDimensionsCache = {};
    clampScrollLeft(view);
    view.updateRootElement();
    view.updateClientContainerElement();
    view.updateScrollContainerElement();
    view.updateContentElement();
    view.updateLineTilesElement();
    view.syncScrollbars();
    view.emitScrollGeometryChange();
    return true;
  },

  updateSyncBeforeMeasuringContent(view, updateMode = UPDATE_MODE_NORMAL) {
    view.measuredContent = false;
    if (view.remeasureScrollbars) {
      view.measureScrollbarDimensions();
      view.remeasureScrollbars = false;
    }
    view.derivedDimensionsCache = {};
    view.updateModelSoftWrapColumn();
    view.flushBlockProjection();
    view.updateNativeScroll();
    const request = view.pendingAutoscroll;
    const screenRange = request && view.getAutoscrollScreenRange(request);
    let autoscroll;
    if (screenRange) {
      const { options } = request;
      autoscroll = {
        request,
        screenRange,
        generation: view.props.model.displayLayer.mappingGeneration,
      };
      request.screenRange = screenRange;
      view.autoscrollVertically(screenRange, options);
    } else if (request) {
      view.clearPendingAutoscroll();
    }
    if (autoscroll && request === view.pendingAutoscroll) {
      const layer = view.props.model.displayLayer;
      const target = view.getAutoscrollScreenPosition();
      if (layer.requiresScreenLineWindow(target.row)) {
        const width = view.getBaseCharacterWidth();
        view.measurements.longestLineWidth = Math.max(
          view.measurements.longestLineWidth,
          layer.getUnwrappedRowPixelGeometry(target.row).pixelLength * width,
        );
        view.derivedDimensionsCache = {};
        const left = layer.pixelColumnForScreenColumn(target.row, target.column) * width;
        if (left < view.getScrollLeft() || left > view.getScrollRight()) {
          view.setScrollLeft(Math.max(0, left - view.getScrollContainerClientWidth() / 2));
        }
      }
    }
    if (autoscroll) view.nativeScroll?.trimForReveal();
    view.populateVisibleRowRange(view.getRenderedStartRow());
    view.populateVisibleTiles();
    // Now that the visible rows are indexed again, apply a copy's inherited
    // anchor once the layout is real, or re-apply the anchor captured before a
    // display-layer reset (soft-wrap toggle, resize, tab width, etc.). Scroll
    // geometry is trustworthy here, so a past-end/bottom anchor lands
    // correctly. If it moved the viewport, repopulate for the corrected range.
    const anchorRestored = view.pendingScrollAnchor
      ? view.flushPendingCopyScrollAnchor()
      : view.flushPendingReflowScrollAnchor();
    if (anchorRestored) {
      view.populateVisibleRowRange(view.getRenderedStartRow());
      view.populateVisibleTiles();
    }
    view.queryScreenLinesToRender();
    // Measure against the destination tiles. A distant reveal would otherwise
    // build a separate window for the target before its row reaches the view.
    if (autoscroll && request === view.pendingAutoscroll) {
      view.requestHorizontalMeasurement(screenRange.start.row, screenRange.start.column);
      view.requestHorizontalMeasurement(screenRange.end.row, screenRange.end.column);
    }
    view.queryLongestLine();
    view.queryLineNumbersToRender();
    view.queryGuttersToRender();
    view.queryDecorationsToRender();
    view.queryExtraScreenLinesToRender();
    view.renderSync(updateMode);
    view.updateClassList();
    view.didMeasureVisibleBlockDecoration = false;
    return autoscroll;
  },

  measureContentDuringUpdateSync(view, autoscroll, updateMode = UPDATE_MODE_NORMAL) {
    // Keep the full token DOM during rapid wheel and thumb jumps. Reading computed
    // colors to split ligatures forces layout even for rows that disappear
    // next frame. The reserve reset measures surviving rows at rest, and
    // an explicit geometry request can flush the queue sooner.
    const dragging = view.refs.verticalScrollbar?.scrollbar.drag;
    const wrappedDrag =
      dragging &&
      view.nativeScroll &&
      !autoscroll &&
      !view.remeasureGutterDimensions &&
      !view.props.model.getAutoWidth() &&
      view.softWrapFitsViewport();
    const jumping =
      view.nativeScroll?.direct &&
      (view.nativeScroll.wheelTimer != null || dragging) &&
      !autoscroll &&
      !view.longestLineToMeasure;
    const deferShaping =
      !view.updatedSynchronously &&
      !view.horizontalPositionsToMeasure.size &&
      !view.decorationsToMeasure.highlights.length &&
      (jumping ||
        wrappedDrag ||
        (updateMode === UPDATE_MODE_SCROLL_TILES &&
          !autoscroll &&
          !view.longestLineToMeasure &&
          view.nativeScroll?.deferScrollShaping()) ||
        (view.preparingOffscreenLines &&
          !view.focused &&
          !view.props.model.isKeyboardInputEnabled() &&
          canDeferLineWidth(view)));
    if (!deferShaping) view.updateShapingBoundaries();
    for (const {
      props: { screenLine },
    } of view.lineGeometryUpdates) {
      if (view.previousLongestLine === screenLine) view.longestLineToMeasure = screenLine;
    }
    view.lineGeometryUpdates.clear();

    let gutterDimensionsChanged = false;
    if (view.remeasureGutterDimensions) {
      gutterDimensionsChanged = view.measureGutterDimensions();
      view.remeasureGutterDimensions = false;
    }
    const wasHorizontalScrollbarVisible =
      view.canScrollHorizontally() && view.getHorizontalScrollbarHeight() > 0;

    view.stabilizeHorizontalWindows();
    // Wrapped examples and vertical thumb drags can take their scroll
    // width from the viewport. Measuring a changing longest line would
    // force layout for transient rows on every jump. An explicit width
    // read, horizontal overflow or releasing the thumb flushes the work.
    if ((wrappedDrag && deferShaping) || canDeferLineWidth(view)) {
      view.deferredWidthLine = view.longestLineToMeasure;
    } else {
      view.measureLongestLineWidth();
    }
    clampScrollLeft(view);
    view.measureHorizontalPositions();
    view.updateAbsolutePositionedDecorations(updateMode);

    const isHorizontalScrollbarVisible =
      view.canScrollHorizontally() && view.getHorizontalScrollbarHeight() > 0;

    let retryAutoscroll = false;
    let remeasureCursor = false;
    if (autoscroll && autoscroll.request === view.pendingAutoscroll) {
      view.derivedDimensionsCache = {};
      const { request, screenRange, generation } = autoscroll;
      retryAutoscroll = generation !== view.props.model.displayLayer.mappingGeneration;
      if (!retryAutoscroll) {
        view.autoscrollHorizontally(screenRange, request.options, request.target);
        if (
          request === view.pendingAutoscroll &&
          !wasHorizontalScrollbarVisible &&
          isHorizontalScrollbarVisible
        ) {
          view.autoscrollVertically(screenRange, request.options);
        }
        if (request === view.pendingAutoscroll) {
          view.clearPendingAutoscroll();
          // A horizontal correction can cancel an animation. Retarget only
          // after both axes have settled and the request is still current.
          if (request.animatedTop != null) {
            view.keyboardScroll.followCursor(request, screenRange.start.row);
            // Pinning the line can change its CSS after the horizontal pass.
            remeasureCursor = view.lineGeometryUpdates.size > 0;
          }
        }
      }
    }

    view.linesToMeasure.clear();
    view.measuredContent = true;

    return (
      gutterDimensionsChanged ||
      remeasureCursor ||
      retryAutoscroll ||
      (wasHorizontalScrollbarVisible !== isHorizontalScrollbarVisible &&
        !view.nativeScroll?.canFinishOverlayResize()) ||
      originForOffset(view.getScrollLeft()) !== (view.renderOriginLeft || 0) ||
      view.horizontalWindowMissesViewport()
    );
  },

  queueMountedShapingUpdates(view) {
    for (const line of view.lineComponentsByScreenLineId.values()) line.queueShapingUpdate();
  },

  updateShapingBoundaries(view) {
    if (view.nativeScroll) view.nativeScroll.shapingPending = false;
    if (view.shapingUpdates.size === 0) return;
    const colors = new Map();
    const updates = [];
    // Resolve the CSS cascade on the mounted rows. Collect every read before
    // writing so later rows don't trigger additional style recalculations.
    for (const line of view.shapingUpdates) {
      if (!line.destroyed && line.ownsElement() && line.element.isConnected) {
        const boundaries = line.readShapingBoundaries(colors);
        if (boundaries.length || line.shapingBoundaries) updates.push({ line, boundaries });
      }
    }
    view.shapingUpdates.clear();
    for (const { line, boundaries } of updates) line.applyShapingBoundaries(boundaries);
  },

  updateSyncAfterMeasuringContent(view, updateMode = UPDATE_MODE_NORMAL) {
    view.derivedDimensionsCache = {};
    view.renderSync(updateMode);

    view.currentFrameLineNumberGutterProps = null;
    view.scrollTopPending = false;
    view.scrollLeftPending = false;

    view.mountedTileStartRow = view.getRenderedStartRow();
    view.mountedTileEndRow = view.getRenderedEndRow();
    view.derivedDimensionsCache = {};
    view.emitScrollGeometryChange();
    if (view.resolveNextUpdatePromise) view.resolveNextUpdatePromise();
    view.emitVisibleLineLayout();
  },

  emitVisibleLineLayout(view) {
    if (
      !view.visible ||
      !view.hasInitialMeasurements ||
      view.emittingLineLayout ||
      !view.element.emitter.listenerCountForEventName("did-layout-visible-lines")
    )
      return;
    // A listener can request a synchronous pixel measurement. Keep that
    // nested update from recursively notifying the same overlay.
    view.emittingLineLayout = true;
    try {
      view.element.emitter.emit(
        "did-layout-visible-lines",
        Object.freeze({
          firstScreenRow: view.getFirstVisibleRow(),
          lastScreenRow: view.getLastVisibleRow(),
          scrollTop: view.getScrollTop(),
          scrollLeft: view.getScrollLeft(),
        }),
      );
    } finally {
      view.emittingLineLayout = false;
    }
  },

  emitScrollGeometryChange(view) {
    if (!view.hasInitialMeasurements) return;
    const geometry = {
      layout: view.getScrollbarLayout(),
      viewportWidth: view.getScrollContainerClientWidth(),
      viewportHeight: view.getScrollContainerClientHeight(),
      scrollWidth: view.getScrollWidth(),
      scrollHeight: view.getScrollHeight(),
      verticalSize: view.getVerticalScrollbarWidth(),
      horizontalSize: view.getHorizontalScrollbarHeight(),
      scrollEndInset: view.getScrollEndInset(),
      verticalTrackSize: Math.max(0, view.getScrollContainerHeight()),
      horizontalTrackSize: Math.max(
        0,
        view.getScrollContainerWidth() - view.getHorizontalScrollbarTrackInset(),
      ),
      rowGeometryVersion: view.getRowGeometryVersion(),
    };
    if (
      view.lastScrollGeometry &&
      Object.keys(geometry).every((key) => geometry[key] === view.lastScrollGeometry[key])
    )
      return;
    view.lastScrollGeometry = Object.freeze(geometry);
    view.element.emitter.emit("did-change-scroll-geometry", view.lastScrollGeometry);
  },

  // A read-only example can prepare its tiles and receive syntax results
  // before the first reveal. It remains hidden to visibility subscribers.
  prepareOffscreenLines(view) {
    const { model } = view.props;
    if (
      view.visible ||
      view.preparingOffscreenLines ||
      model.isDestroyed() ||
      !model.isReadOnly() ||
      !view.canMeasureOffscreenAutoHeight()
    )
      return false;
    view.preparingOffscreenLines = true;
    // The first pass establishes real text and gutter geometry. When an
    // existing tile just left the viewport, its paint may already be queued.
    if (!view.syntaxQueue) view.updateSync();
    return true;
  },

  queueShapingForRootClassChange(view) {
    const className = view.element.className;
    if (className === view.shapingClassName) return false;
    const previous = view.shapingClassName;
    view.shapingClassName = className;
    if (!rootClassIsUnused(view, previous, className)) view.queueMountedShapingUpdates();
    return view.shapingUpdates.size > 0;
  },
};
