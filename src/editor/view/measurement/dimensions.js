"use strict";

const { scrollbarSize } = require("../../../ui/scroll/overlay-scrollbar");
const { roundToPhysicalPixelBoundary } = require("../component-helpers");
const { isLayoutResizeActive } = require("../../../ui/layout-resize");

module.exports = {
  // This method exists because it existed in the previous implementation and some
  // package tests relied on it
  measureDimensions(view) {
    view.updateScrollbarPresentation();
    view.measureCharacterDimensions();
    view.measureGutterDimensions();
    view.measureClientContainerHeight();
    view.measureClientContainerWidth();
    view.measureScrollbarDimensions();
    // Derived dimensions computed before these measurements existed are
    // garbage: the constructor's initial renderSync caches a NaN
    // firstVisibleRow (scroll top 0 divided by the line-top index's default
    // line height of 0), and NaN passes the `== null` cache check forever.
    // The first reveal reads that cache before updateSyncBeforeMeasuringContent
    // resets it - measureBlockDecorations anchors the viewport through
    // captureScrollAnchor - so the anchor built Point(NaN, 0) and threw.
    view.derivedDimensionsCache = {};
    view.hasInitialMeasurements = true;
  },

  measureCharacterDimensions(view) {
    view.measurements.lineHeight = Math.max(
      1,
      // Each of the four characters below exists inside its own block-level
      // element, but each of those containers should have the same height. We
      // don't need to check more than one.
      view.refs.normalWidthCharacterSpan.parentNode.getBoundingClientRect().height,
    );

    view.measurements.baseCharacterWidth =
      view.refs.normalWidthCharacterSpan.getBoundingClientRect().width;
    view.measurements.doubleWidthCharacterWidth =
      view.refs.doubleWidthCharacterSpan.getBoundingClientRect().width;
    view.measurements.halfWidthCharacterWidth =
      view.refs.halfWidthCharacterSpan.getBoundingClientRect().width;
    view.measurements.koreanCharacterWidth =
      view.refs.koreanCharacterSpan.getBoundingClientRect().width;

    view.props.model.setLineHeightInPixels(view.measurements.lineHeight);
    view.props.model.setDefaultCharWidth(
      view.measurements.baseCharacterWidth,
      view.measurements.doubleWidthCharacterWidth,
      view.measurements.halfWidthCharacterWidth,
      view.measurements.koreanCharacterWidth,
    );
    view.lineTopIndex.setDefaultLineHeight(view.measurements.lineHeight);
  },

  measureGutterDimensions(view) {
    let dimensionsChanged = false;

    if (view.refs.gutterContainer) {
      const gutterContainerWidth = view.refs.gutterContainer.element.offsetWidth;
      if (gutterContainerWidth !== view.measurements.gutterContainerWidth) {
        dimensionsChanged = true;
        view.measurements.gutterContainerWidth = gutterContainerWidth;
      }
    } else {
      view.measurements.gutterContainerWidth = 0;
    }

    if (view.refs.gutterContainer && view.refs.gutterContainer.refs.lineNumberGutter) {
      const lineNumberGutterWidth =
        view.refs.gutterContainer.refs.lineNumberGutter.element.offsetWidth;
      if (lineNumberGutterWidth !== view.measurements.lineNumberGutterWidth) {
        dimensionsChanged = true;
        view.measurements.lineNumberGutterWidth = lineNumberGutterWidth;
      }
    } else {
      view.measurements.lineNumberGutterWidth = 0;
    }

    return dimensionsChanged;
  },

  measureClientContainerHeight(view) {
    const clientContainerHeight = view.refs.clientContainer.offsetHeight;
    if (clientContainerHeight !== view.measurements.clientContainerHeight) {
      view.measurements.clientContainerHeight = clientContainerHeight;
      return true;
    } else {
      return false;
    }
  },

  measureClientContainerWidth(view) {
    const clientContainerWidth = view.refs.clientContainer.offsetWidth;
    if (clientContainerWidth !== view.measurements.clientContainerWidth) {
      view.measurements.clientContainerWidth = clientContainerWidth;
      return true;
    } else {
      return false;
    }
  },

  measureScrollbarDimensions(view) {
    if (view.props.model.isMini()) {
      view.measurements.verticalScrollbarWidth = 0;
      view.measurements.horizontalScrollbarHeight = 0;
    } else {
      const thickness = scrollbarSize(view.element, true);
      view.measurements.verticalScrollbarWidth = thickness;
      view.measurements.horizontalScrollbarHeight = thickness;
    }
  },

  measureLongestLineWidth(view) {
    if (view.longestLineToMeasure) {
      const line = view.longestLineToMeasure;
      view.longestLineToMeasure = null;
      const lineComponent = view.lineComponentsByScreenLineId.get(line.id);
      const content = lineComponent?.element?.firstChild;
      // A gutter teardown or reflow can retire a queued line between rendering
      // and measurement. Keep the last valid width and let the next query
      // request the current line again instead of poisoning every later frame.
      if (!content?.getBoundingClientRect) {
        if (view.previousLongestLine === line) view.previousLongestLine = null;
        return;
      }
      // This width must live on the same pixel grid as the horizontal
      // positions (see measureHorizontalPositionsOnLine): `.lines` width is
      // derived from it and the width specs assert it against the measured
      // position of the longest line's end, so the two paths must quantize
      // identically. Snapping the fractional bounding-box width to the
      // physical pixel grid guarantees that at every device pixel ratio; at a
      // ratio of 1 it equals the old integer `offsetWidth`. Do not mix grids
      // here (raw fractional or plain offsetWidth) — that desyncs the paths
      // and shifts `getContentWidth` by a pixel.
      view.measurements.longestLineWidth = roundToPhysicalPixelBoundary(
        content.getBoundingClientRect().width +
          (line.startPixelColumn || 0) * view.getBaseCharacterWidth(),
        view.window.devicePixelRatio,
      );
    }
  },

  // This method is called at the beginning of a frame render to relay any
  // potential changes in the editor's width into the model before proceeding.
  updateModelSoftWrapColumn(view) {
    const { model } = view.props;
    const newEditorWidthInChars = view.getScrollContainerClientWidthInBaseCharacters();
    if (newEditorWidthInChars === model.getEditorWidthInChars()) {
      view.flushingSoftWrapColumn = false;
      return;
    }

    // A continuous resize moves the width once per frame, so re-wrapping in the
    // callback that reports the change spends a full reflow on a width the next
    // frame abandons. A one-shot width change (a dock toggle, a pane split,
    // a copy's pane settling, a package resizing the client container)
    // re-wraps on the frame it happens, exactly as it does with the debounce
    // turned off. Pausing still re-wraps once the width has held for the
    // interval; ending the session flushes at once, in didEndLayoutResize.
    const debounceInterval = model.getSoftWrapDebounceInterval();
    if (
      debounceInterval > 0 &&
      view.hasInitialMeasurements &&
      !view.flushingSoftWrapColumn &&
      model.isSoftWrapped() &&
      isLayoutResizeActive()
    ) {
      clearTimeout(view.softWrapDebounceTimer);
      view.softWrapDebounceTimer = setTimeout(() => {
        view.softWrapDebounceTimer = null;
        view.flushingSoftWrapColumn = true;
        view.scheduleUpdate();
      }, debounceInterval);
      return;
    }
    view.flushingSoftWrapColumn = false;

    view.suppressUpdates = true;

    const renderedStartRow = view.getRenderedStartRow();
    view.props.model.setEditorWidthInChars(newEditorWidthInChars);

    // Relaying a change in to the editor's client width may cause the
    // vertical scrollbar to appear or disappear, which causes the editor's
    // client width to change *again*. Make sure the display layer is fully
    // populated for the visible area before recalculating the editor's
    // width in characters. Then update the display layer *again* just in
    // case a change in scrollbar visibility causes lines to wrap
    // differently. We capture the renderedStartRow before resetting the
    // display layer because once it has been reset, we can't compute the
    // rendered start row accurately. 😥
    view.populateVisibleRowRange(renderedStartRow);
    view.props.model.setEditorWidthInChars(view.getScrollContainerClientWidthInBaseCharacters());
    view.derivedDimensionsCache = {};

    view.suppressUpdates = false;
  },
};
