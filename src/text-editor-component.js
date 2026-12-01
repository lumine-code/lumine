const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { Point, Range } = require("./text-buffer");
const LineTopIndex = require("./line-top-index");
const TextEditor = require("./text-editor");
const ScrollAnimator = require("./scroll-animator");
const { originForOffset, physicalExtent } = require("./scroll-coordinate-space");
const { idleDisposals } = require("./idle-disposal-queue");
const { isPairedCharacter, hasRtlText } = require("./text-utils");
const NodePool = require("./node-pool");
const EditorScrollbarComponent = require("./editor-scrollbar-component");
const { ScrollbarActivity, scrollbarSize, scrollbarPresentation } = require("./overlay-scrollbar");
const GutterContainerComponent = require("./gutter-container-component");
const CursorsAndInputComponent = require("./cursors-and-input-component");
const LinesTileComponent = require("./lines-tile-component");
const LineComponent = require("./line-component");
const HighlightsComponent = require("./highlights-component");
const OverlayComponent = require("./overlay-component");
const { isLayoutResizeActive, onDidEndLayoutResize } = require("./layout-resize");
const {
  roundToPhysicalPixelBoundary,
  ceilToPhysicalPixelBoundary,
  floorToPhysicalPixelBoundary,
  UPDATE_MODE_NORMAL,
  UPDATE_MODE_SCROLL_TILES,
} = require("./text-editor-component-helpers");

let TextEditorElement;

const DEFAULT_ROWS_PER_TILE = 6;
const NORMAL_WIDTH_CHARACTER = "x";
// PRIMARY updates happen on every selection gesture, without an explicit Copy
// command. Bound their materialization and IPC cost to one Mi UTF-16 units.
const MAX_SELECTION_CLIPBOARD_LENGTH = 1024 * 1024;

function isPromise(value) {
  return value != null && typeof value.then === "function";
}
const DOUBLE_WIDTH_CHARACTER = "我";
const HALF_WIDTH_CHARACTER = "ﾊ";
const KOREAN_CHARACTER = "세";
const MOUSE_DRAG_AUTOSCROLL_MARGIN = 40;
const CURSOR_BLINK_RESUME_DELAY = 300;
const CURSOR_BLINK_PERIOD = 800;

function scaleMouseDragAutoscrollDelta(delta) {
  return Math.pow(delta / 3, 3) / 280;
}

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

module.exports = class TextEditorComponent {
  get document() {
    return this.element?.ownerDocument ?? globalThis.document;
  }

  get window() {
    return this.document.defaultView;
  }
  static setScheduler(newScheduler) {
    scheduler = newScheduler;
  }

  static getScheduler() {
    return getScheduler();
  }

  static didUpdateStyles() {
    if (this.attachedComponents) {
      this.attachedComponents.forEach((component) => {
        component.didUpdateStyles();
      });
    }
  }

  static didUpdateScrollbarStyles() {
    if (this.attachedComponents) {
      this.attachedComponents.forEach((component) => {
        component.didUpdateScrollbarStyles();
      });
    }
  }

  constructor(props) {
    this.props = props;

    if (!props.model) {
      const editorParams = {
        mini: props.mini,
        readOnly: props.readOnly,
      };
      props.model = globalThis.lumine?.workspace?.buildTextEditor
        ? globalThis.lumine.workspace.buildTextEditor(editorParams)
        : new TextEditor(editorParams);
    }
    this.props.model.component = this;

    if (props.element) {
      this.element = props.element;
    } else {
      if (!TextEditorElement) TextEditorElement = require("./text-editor-element");
      this.element = TextEditorElement.createTextEditorElement();
    }
    this.element.initialize(this);
    this.refs = {};
    this.scrollbarPresentation = scrollbarPresentation(this.element);

    this.updateSync = this.updateSync.bind(this);
    this.didBlurHiddenInput = this.didBlurHiddenInput.bind(this);
    this.didFocusHiddenInput = this.didFocusHiddenInput.bind(this);
    this.didCopy = this.didCopy.bind(this);
    this.didCut = this.didCut.bind(this);
    this.didPaste = this.didPaste.bind(this);
    this.didTextInput = this.didTextInput.bind(this);
    this.didKeydown = this.didKeydown.bind(this);
    this.didKeyup = this.didKeyup.bind(this);
    this.didKeypress = this.didKeypress.bind(this);
    this.didCompositionStart = this.didCompositionStart.bind(this);
    this.didCompositionUpdate = this.didCompositionUpdate.bind(this);
    this.didCompositionEnd = this.didCompositionEnd.bind(this);

    this.updatedSynchronously = this.props.updatedSynchronously;
    this.didScrollScrollbar = this.didScrollScrollbar.bind(this);
    this.didDragScrollbar = this.didDragScrollbar.bind(this);
    this.didResizeOverlay = this.didResizeOverlay.bind(this);
    this.didMouseDownOnContent = this.didMouseDownOnContent.bind(this);
    this.didMouseWheel = this.didMouseWheel.bind(this);
    this.debouncedResumeCursorBlinking = debounce(
      this.resumeCursorBlinking.bind(this),
      this.props.cursorBlinkResumeDelay || CURSOR_BLINK_RESUME_DELAY,
    );
    this.lineTopIndex = new LineTopIndex();
    this.rowGeometryVersion = 0;
    this.lineNodesPool = new NodePool();
    this.updateScheduled = false;
    this.suppressUpdates = false;
    this.hasInitialMeasurements = false;
    this.pendingNativePasteOperation = null;
    this.measurements = {
      lineHeight: 0,
      baseCharacterWidth: 0,
      doubleWidthCharacterWidth: 0,
      halfWidthCharacterWidth: 0,
      koreanCharacterWidth: 0,
      gutterContainerWidth: 0,
      lineNumberGutterWidth: 0,
      clientContainerHeight: 0,
      clientContainerWidth: 0,
      verticalScrollbarWidth: 0,
      horizontalScrollbarHeight: 0,
      longestLineWidth: 0,
    };
    this.derivedDimensionsCache = {};
    this.observingClientContainer = false;
    this.resizeVerificationScheduled = false;
    this.visible = false;
    this.cursorsBlinking = false;
    this.cursorsBlinkedOff = false;
    this.nextUpdateOnlyBlinksCursors = null;
    this.linesToMeasure = new Map();
    this.extraRenderedScreenLines = new Map();
    this.extraLineDecorations = new Map();
    this.horizontalPositionsToMeasure = new Map(); // Keys are rows with positions we want to measure, values are arrays of columns to measure
    this.horizontalPixelPositionsByScreenLineId = new Map(); // Values are maps from column to horizontal pixel positions
    this.blockDecorationsToMeasure = new Set();
    this.blockDecorationsByElement = new WeakMap();
    this.blockDecorationSentinel = this.document.createElement("div");
    this.blockDecorationSentinel.style.height = "1px";
    this.heightsByBlockDecoration = new WeakMap();
    this.blockDecorationElements = new Set();
    this.blockDecorationWindow = this.window;
    this.blockDecorationResizeObserver = new this.window.ResizeObserver(
      this.didResizeBlockDecorations.bind(this),
    );
    this.blockDecorationStates = new Map();
    this.blockProjectionPending = false;
    this.bindBlockDecorationLifetime();
    this.lineComponentsByScreenLineId = new Map();
    this.shapingUpdates = new Set();
    this.lineGeometryUpdates = new Set();
    this.overlayComponents = new Set();
    this.remeasureScrollbars = false;
    this.pendingAutoscroll = null;
    this.scrollIntentVersion = 0;
    this.pendingScheduledUpdates = 0;
    this.scrollTopPending = false;
    this.scrollLeftPending = false;
    this.scrollTop = 0;
    this.preservedScrollTop = 0;
    this.scrollLeft = 0;
    this.renderedScrollTop = 0;
    this.renderedScrollLeft = 0;
    // A viewport anchor captured just before a display-layer reset, to be
    // re-applied on the next update once the spatial index has been repopulated.
    // The restore is deferred (rather than run inside didResetDisplayLayer)
    // because the reset clears the spatial index, so scroll geometry read
    // synchronously there (e.g. getMaxScrollTop, which falls back to the
    // unwrapped buffer height while indexedBufferRowCount is 0) would be wrong.
    this.pendingReflowScrollAnchor = null;
    // The anchor inherited from the editor this one was copied from, kept
    // around after its first application. A new split pane passes through
    // several transient layouts (placeholder height, width still settling);
    // re-capturing an anchor from those would drift the viewport away from the
    // source position, so reflows re-apply this anchor instead until the user
    // scrolls, moves the cursor, or edits.
    this.settlingScrollAnchor = null;
    // A block decoration the user is dragging the size of, which outranks
    // captureScrollAnchor's usual choices for as long as the gesture lasts.
    // See pinScrollAnchorToBlockDecoration.
    this.scrollAnchorBlockDecoration = null;
    // Coalesces width-driven soft-wrap reflows during continuous layout
    // resizing, when softWrapDebounceInterval > 0.
    this.softWrapDebounceTimer = null;
    this.flushingSoftWrapColumn = false;
    this.layoutResizeSubscription = null;
    this.previousScrollWidth = 0;
    this.previousScrollHeight = 0;
    this.lastKeydown = null;
    this.lastKeydownBeforeKeypress = null;
    this.accentedCharacterMenuIsOpen = false;
    this.remeasureGutterDimensions = false;
    this.guttersToRender = [this.props.model.getLineNumberGutter()];
    this.guttersVisibility = [this.guttersToRender[0].visible];
    this.idsByTileStartRow = new Map();
    this.nextTileId = 0;
    this.renderedTileStartRows = [];
    this.renderedScreenLines = [];
    // Keep the array's origin independent of the logical viewport, which can
    // advance during drag autoscroll before these lines are queried again.
    this.renderedScreenLinesStartRow = 0;
    // The row range represented by the DOM after the most recent complete
    // update. Smooth scrolling can move within this window without querying
    // and reconciling the same tiles again.
    this.mountedTileStartRow = null;
    this.mountedTileEndRow = null;
    this.showLineNumbers = this.props.model.doesShowLineNumbers();
    this.lineNumbersToRender = {
      maxDigits: 2,
      bufferRows: [],
      screenRows: [],
      keys: [],
      softWrappedFlags: [],
      foldableFlags: [],
    };
    this.decorationsToRender = {
      lineNumbers: new Map(),
      lines: null,
      highlights: [],
      cursors: [],
      overlays: [],
      customGutter: new Map(),
      blocks: new Map(),
      text: [],
    };
    this.decorationsToMeasure = {
      highlights: [],
      cursors: new Map(),
    };
    this.renderedBlockDecorationElements = new Set();
    this.textDecorationState = {
      byMarker: new Map(),
      boundaries: [],
      cursorAnchors: new Map(),
    };
    this.pendingScrollTopRow = this.props.initialScrollTopRow;
    this.pendingScrollLeftColumn = this.props.initialScrollLeftColumn;
    // A buffer-based scroll anchor (from a copied editor) takes precedence over
    // pendingScrollTopRow so the visual position survives a different width.
    this.pendingScrollAnchor = this.props.initialScrollAnchor;
    this.tabIndex =
      this.props.element && this.props.element.tabIndex ? this.props.element.tabIndex : -1;

    this.measuredContent = false;
    this.scrollAnimator = new ScrollAnimator(this);
    this.queryGuttersToRender();
    this.queryMaxLineNumberDigits();
    this.observeBlockDecorations();
    this.updateClassList();
    this.buildShell();
    this.renderSync();
  }

  update(props) {
    if (props.model !== this.props.model) {
      const previousProps = this.props;
      this.destroyBlockDecorations();
      // A nested same-model update is a no-op. Only a real replacement with
      // fresh ownership supersedes the model change currently being applied.
      if (this.props.model !== previousProps.model || this.blockDecorationOwner) return;
      this.takeOverScroll();
      this.pendingScrollLeftColumn = null;
      previousProps.model.component = null;
      previousProps.model.setVisible(false);
      props.model.component = this;
      this.props = props;
      this.preservedScrollTop = 0;
      this.bindBlockDecorationLifetime();
      this.observeBlockDecorations();
      if (this.props.model === props.model && !props.model.isDestroyed())
        props.model.setVisible(this.visible);
      // Destruction detaches the component before notifying listeners. A
      // listener can bind a new model while the element is still in the DOM.
      if (!this.attached && this.element.isConnected && !this.props.model.isDestroyed()) {
        this.didAttach();
      }
    } else {
      this.props = props;
    }
    this.scheduleUpdate();
  }

  pixelPositionForScreenPosition({ row, column }) {
    this.flushBlockProjection();
    const top = this.pixelPositionAfterBlocksForRow(row);
    let left = this.pixelLeftForRowAndColumn(row, column);
    if (left == null) {
      this.requestHorizontalMeasurement(row, column);
      this.updateSync();
      left = this.pixelLeftForRowAndColumn(row, column);
    }
    return { top, left };
  }

  scheduleUpdate(nextUpdateOnlyBlinksCursors = false) {
    // These bail-outs resolve any pending update promise for the same reason
    // the mirrored ones in `updateSync` do: no update is going to happen, so a
    // caller already awaiting `getNextUpdatePromise()` would hang forever.
    const { model } = this.props;
    if (
      (!this.visible && (!this.attached || !model.getAutoHeight())) ||
      this.suppressUpdates ||
      model.isDestroyed()
    ) {
      // A destroyed editor must never render. Destroying an attached editor
      // emits synchronous marker and decoration events mid-teardown; rendering
      // from those would repopulate the destroyed display layer's spatial index
      // and read a buffer whose native resources may already be released.
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      return;
    }

    this.nextUpdateOnlyBlinksCursors =
      this.nextUpdateOnlyBlinksCursors !== false && nextUpdateOnlyBlinksCursors === true;

    if (this.updatedSynchronously) {
      this.updateSync();
    } else if (!this.updateScheduled) {
      this.updateScheduled = true;
      getScheduler().updateDocument(() => {
        if (this.updateScheduled) this.updateSync({ useScheduler: true });
      });
    }
  }

  updateSync({ useScheduler = false, updateMode = UPDATE_MODE_NORMAL } = {}) {
    // Don't proceed if the model was destroyed (see scheduleUpdate; an
    // already-scheduled update can also land after a synchronous destroy).
    if (this.props.model.isDestroyed()) {
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      this.updateScheduled = false;
      return;
    }

    // An auto-height editor contributes its content height to its parent's
    // layout even outside the viewport. Keep that geometry current without
    // marking it visible or starting its language mode's visible work. A
    // display:none ancestor has no layout box and still suppresses updates.
    // Resolve rather than leak an update promise when no update can happen.
    if (!this.visible && !this.canMeasureOffscreenAutoHeight()) {
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      this.updateScheduled = false;
      return;
    }

    // A collapsed ancestor can conceal the editor during didAttach. The
    // first resize after it expands may arrive while the editor remains
    // outside the viewport, before IntersectionObserver ever calls didShow.
    if (!this.hasInitialMeasurements) this.measureDimensions();
    const scrollbarPresentationChanged = this.updateScrollbarPresentation();

    // Don't proceed if we have to pay for a measurement anyway and detect
    // that we are no longer visible.
    if (
      (this.remeasureCharacterDimensions || this.remeasureAllBlockDecorations) &&
      !this.isVisible()
    ) {
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      this.updateScheduled = false;
      return;
    }

    const onlyBlinkingCursors = this.nextUpdateOnlyBlinksCursors;
    this.nextUpdateOnlyBlinksCursors = null;
    if (useScheduler && onlyBlinkingCursors && !scrollbarPresentationChanged) {
      this.refs.cursorsAndInput.updateCursorBlinkSync(this.cursorsBlinkedOff);
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      this.updateScheduled = false;
      return;
    }

    if (this.remeasureCharacterDimensions) {
      this.screenLineWindows?.clear();
      const originalLineHeight = this.getLineHeight();
      const originalBaseCharacterWidth = this.getBaseCharacterWidth();
      const scrollIntentVersion = this.scrollIntentVersion;
      const scrollAnchor =
        this.settlingScrollAnchor ?? this.captureScrollAnchor({ anchorTop: true });
      const scrollLeftColumn = this.getScrollLeftColumn();

      this.measureCharacterDimensions();
      this.measureGutterDimensions();
      this.queryLongestLine();

      const characterWidthChanged = this.getBaseCharacterWidth() !== originalBaseCharacterWidth;
      if (
        (this.getLineHeight() !== originalLineHeight || characterWidthChanged) &&
        this.scrollIntentVersion === scrollIntentVersion &&
        !this.pendingScrollAnchor &&
        !this.pendingAutoscroll
      ) {
        // A font change can rewrap the text in this same pass. Restore the
        // original reference once both character metrics and wrapping agree.
        this.pendingReflowScrollAnchor ??= scrollAnchor;
      }
      if (characterWidthChanged && this.scrollIntentVersion === scrollIntentVersion) {
        this.setScrollLeftColumn(scrollLeftColumn);
      }
      this.remeasureCharacterDimensions = false;
    }

    if (!this.visible && this.updateOffscreenAutoHeightLayout()) {
      if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
      this.updateScheduled = false;
      return;
    }

    if (
      (this.remeasureAllBlockDecorations || this.blockDecorationsToMeasure.size > 0) &&
      this.isVisible()
    )
      this.measureBlockDecorations();

    const autoscroll = this.updateSyncBeforeMeasuringContent(updateMode);
    if (autoscroll === false) {
      this.updateScheduled = false;
      return;
    }
    if (useScheduler === true) {
      const documentScheduler = getScheduler();
      this.pendingScheduledUpdates++;
      documentScheduler.readDocument(() => {
        // The scheduler flushes on a later animation frame, so the editor can
        // be destroyed between scheduling and this read. A destroyed editor
        // must never render (see scheduleUpdate); resolve rather than leak the
        // pending update promise, as every other bail-out in this method does.
        let queuedWriter = false;
        try {
          if (this.props.model.isDestroyed()) {
            if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
            return;
          }
          const restartFrame = this.measureContentDuringUpdateSync(autoscroll);
          documentScheduler.updateDocument(() => {
            try {
              // Another writer can destroy the editor after the read above.
              if (this.props.model.isDestroyed()) {
                if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
                return;
              }
              if (restartFrame) {
                this.updateSync({ useScheduler: true, updateMode });
              } else {
                this.updateSyncAfterMeasuringContent(updateMode);
              }
            } finally {
              this.pendingScheduledUpdates--;
            }
          });
          queuedWriter = true;
        } finally {
          if (!queuedWriter) this.pendingScheduledUpdates--;
        }
      });
    } else {
      const restartFrame = this.measureContentDuringUpdateSync(autoscroll);
      if (restartFrame) {
        this.updateSync({ updateMode });
      } else {
        this.updateSyncAfterMeasuringContent(updateMode);
      }
    }

    this.updateScheduled = false;
    if (this.pendingAutoscroll && this.pendingAutoscroll !== autoscroll?.request)
      this.scheduleUpdate();
  }

  canMeasureOffscreenAutoHeight() {
    return (
      this.attached && this.props.model.getAutoHeight() && this.element.getClientRects().length > 0
    );
  }

  updateOffscreenAutoHeightLayout() {
    const { model } = this.props;
    // Wrapping within the viewport needs no longest-line DOM measurement or
    // horizontal scrollbar space. A minimum/fixed column wider than the view
    // retains the full measurement path, including its horizontal rail.
    if (!model.isSoftWrapped() || model.getAutoWidth() || this.blockDecorationElements.size > 0) {
      return false;
    }

    this.queryMaxLineNumberDigits();
    this.queryGuttersToRender();
    // A gutter's width changes the wrapping width. Reconcile its measurement
    // placeholder through the full path when its digits or configuration
    // change; ordinary offscreen sizing keeps the existing gutter shell.
    if (
      this.remeasureGutterDimensions ||
      this.showLineNumbers !== model.doesShowLineNumbers() ||
      this.guttersToRender.some(
        (gutter) => gutter !== model.getLineNumberGutter() && gutter.isVisible(),
      )
    ) {
      return false;
    }

    this.derivedDimensionsCache = {};
    this.updateModelSoftWrapColumn();
    if (!this.softWrapFitsViewport()) return false;
    // Auto-height is part of the parent's layout, so its full wrapped extent
    // must be exact even though none of its lines needs to paint yet.
    model.getScreenLineCount();
    this.derivedDimensionsCache = {};
    this.updateRootElement();
    this.updateClientContainerElement();
    this.updateScrollContainerElement();
    this.updateContentElement();
    this.updateLineTilesElement();
    this.syncScrollbars();
    this.emitScrollGeometryChange();
    return true;
  }

  // Smooth scrolling normally changes only the viewport position. If the
  // mounted tiles still cover that viewport and no other editor work is
  // pending, update the three position-dependent DOM regions directly.
  // Everything else retains the complete update path as its correctness
  // fallback.
  updateScrollAnimationFrame({ horizontal, vertical }) {
    if (!this.canUpdateForScrollOnly(horizontal, vertical)) {
      this.updateSync({ updateMode: UPDATE_MODE_NORMAL });
      return false;
    }
    if (!this.mountedTilesCoverViewport()) {
      this.updateSync({ updateMode: UPDATE_MODE_SCROLL_TILES });
      return false;
    }

    this.updateContentScrollTransform();
    if (vertical) {
      this.refs.gutterContainer.updateScrollTop(this.getScrollTop());
      this.refs.verticalScrollbar.updateScrollPosition(this.getScrollTop());
      this.scrollTopPending = false;
    }
    if (horizontal) {
      this.refs.horizontalScrollbar.updateScrollPosition(this.getScrollLeft());
      this.scrollLeftPending = false;
    }
    this.updateOverlayPositions();
    return true;
  }

  canUpdateScrollPositionOnly(horizontal, vertical) {
    return this.canUpdateForScrollOnly(horizontal, vertical) && this.mountedTilesCoverViewport();
  }

  mountedTilesCoverViewport() {
    const firstVisibleRow = this.rowForPixelPosition(this.getScrollTop());
    const lastVisibleRow = Math.min(
      this.props.model.getApproximateScreenLineCount() - 1,
      this.rowForPixelPosition(this.getScrollBottom()),
    );
    return (
      this.tileStartRowForRow(firstVisibleRow) === this.mountedTileStartRow &&
      firstVisibleRow >= this.mountedTileStartRow &&
      lastVisibleRow < this.mountedTileEndRow
    );
  }

  // A smooth-scroll frame may recycle the mounted row tiles only when scrolling
  // is the sole pending editor change. If anything else needs attention, the
  // normal update path must refresh every retained tile as well.
  canUpdateForScrollOnly(horizontal, vertical) {
    if (
      originForOffset(this.getScrollTop()) !== (this.renderOriginTop || 0) ||
      originForOffset(this.getScrollLeft()) !== (this.renderOriginLeft || 0) ||
      (horizontal && this.renderedScreenLines.some((line) => line.startScreenColumn != null)) ||
      !this.attached ||
      !this.visible ||
      this.suppressUpdates ||
      this.props.model.isDestroyed() ||
      !this.hasInitialMeasurements ||
      !this.measuredContent ||
      this.updateScheduled ||
      this.pendingAutoscroll ||
      this.pendingScrollAnchor ||
      this.pendingReflowScrollAnchor ||
      this.remeasureCharacterDimensions ||
      this.remeasureAllBlockDecorations ||
      this.remeasureGutterDimensions ||
      this.remeasureScrollbars ||
      this.linesToMeasure.size > 0 ||
      this.horizontalPositionsToMeasure.size > 0 ||
      this.blockDecorationsToMeasure.size > 0 ||
      this.mountedTileStartRow == null ||
      this.mountedTileEndRow == null ||
      (vertical && (!this.refs.gutterContainer || !this.refs.verticalScrollbar)) ||
      (horizontal && !this.refs.horizontalScrollbar)
    ) {
      return false;
    }
    return this.canUpdateOverlayPositionsOnly();
  }

  canUpdateOverlayPositionsOnly() {
    if (this.updatingOverlays) return false;
    const overlays = this.decorationsToRender.overlays;
    if (overlays.length !== this.overlayComponents.size) return false;
    for (const decoration of overlays) {
      const component = this.overlayComponentsByElement.get(decoration.element);
      const position = decoration.screenPosition;
      if (
        !component ||
        !component.attached ||
        component.destroyed ||
        !position ||
        !this.renderedScreenLineForRow(position.row) ||
        this.pixelLeftForRowAndColumn(position.row, position.column) == null
      ) {
        return false;
      }
    }
    return true;
  }

  measureBlockDecorations() {
    if (this.remeasureAllBlockDecorations) {
      this.remeasureAllBlockDecorations = false;

      const decorations = this.props.model.getDecorations();
      for (let i = 0; i < decorations.length; i++) {
        const decoration = decorations[i];
        const marker = decoration.getMarker();
        if (marker.isValid() && decoration.isType("block")) {
          this.blockDecorationsToMeasure.add(decoration);
        }
      }

      // Update the width of the line tiles to ensure block decorations are
      // measured with the most recent width.
      if (this.blockDecorationsToMeasure.size > 0) {
        this.updateSyncBeforeMeasuringContent();
      }
    }

    if (this.blockProjectionPending) {
      this.updateModelSoftWrapColumn();
      this.flushBlockProjection();
    }

    if (this.blockDecorationsToMeasure.size > 0) {
      const { blockDecorationMeasurementArea } = this.refs;
      const sentinelElements = new Set();

      blockDecorationMeasurementArea.appendChild(this.document.createElement("div"));
      this.blockDecorationsToMeasure.forEach((decoration) => {
        const { item } = decoration.getProperties();
        const decorationElement = TextEditor.viewForItem(item);
        if (this.document.contains(decorationElement)) {
          const parentElement = decorationElement.parentElement;

          if (!decorationElement.previousSibling) {
            const sentinelElement = this.blockDecorationSentinel.cloneNode();
            parentElement.insertBefore(sentinelElement, decorationElement);
            sentinelElements.add(sentinelElement);
          }

          if (!decorationElement.nextSibling) {
            const sentinelElement = this.blockDecorationSentinel.cloneNode();
            parentElement.appendChild(sentinelElement);
            sentinelElements.add(sentinelElement);
          }

          this.didMeasureVisibleBlockDecoration = true;
        } else {
          blockDecorationMeasurementArea.appendChild(this.blockDecorationSentinel.cloneNode());
          blockDecorationMeasurementArea.appendChild(decorationElement);
          blockDecorationMeasurementArea.appendChild(this.blockDecorationSentinel.cloneNode());
        }
      });

      if (this.resizeBlockDecorationMeasurementsArea) {
        this.resizeBlockDecorationMeasurementsArea = false;
        const width = this.getScrollWidth() + "px";
        this.refs.blockDecorationMeasurementArea.style.width = width;
        this.lastBlockDecorationMeasurementAreaWidth = width;
      }

      const measurements = [];
      let heightsChanged = false;
      this.blockDecorationsToMeasure.forEach((decoration) => {
        const { item } = decoration.getProperties();
        const decorationElement = TextEditor.viewForItem(item);
        const { previousSibling, nextSibling } = decorationElement;
        const height =
          nextSibling.getBoundingClientRect().top - previousSibling.getBoundingClientRect().bottom;
        if (height !== this.heightsByBlockDecoration.get(decoration)) {
          heightsChanged = true;
        }
        measurements.push([decoration, height]);
      });

      // Apply every height measured in this frame under one viewport anchor.
      // New block decorations enter the index at height 0, and rich content can
      // resize repeatedly after it renders; neither should push a visible
      // cursor (or the viewport fallback anchor) around the screen.
      this.withScrollAnchor(() => {
        for (const [decoration, height] of measurements) {
          this.heightsByBlockDecoration.set(decoration, height);
          this.lineTopIndex.resizeBlock(decoration, height);
        }
      });

      sentinelElements.forEach((sentinelElement) => sentinelElement.remove());
      while (blockDecorationMeasurementArea.firstChild) {
        blockDecorationMeasurementArea.firstChild.remove();
      }
      this.blockDecorationsToMeasure.clear();

      // A measured height is decoration state like any other: a consumer
      // projecting rows to pixels — a scrollbar map, a minimap — reads it, and
      // an off-screen decoration growing is invisible to every observer that
      // consumer could arm itself. Announce the change like the mutation
      // paths do, so those projections redraw without waiting for a scroll to
      // re-render the range.
      if (heightsChanged) {
        this.props.model.decorationManager.didMeasureBlockDecorations();
      }
    }
  }

  updateSyncBeforeMeasuringContent(updateMode = UPDATE_MODE_NORMAL) {
    this.measuredContent = false;
    if (this.remeasureScrollbars) {
      this.measureScrollbarDimensions();
      this.remeasureScrollbars = false;
    }
    this.derivedDimensionsCache = {};
    this.updateModelSoftWrapColumn();
    this.flushBlockProjection();
    const request = this.pendingAutoscroll;
    const screenRange = request && this.getAutoscrollScreenRange(request);
    let autoscroll;
    if (screenRange) {
      const { options } = request;
      autoscroll = {
        request,
        screenRange,
        generation: this.props.model.displayLayer.mappingGeneration,
      };
      request.screenRange = screenRange;
      this.autoscrollVertically(screenRange, options);
    } else if (request) {
      this.clearPendingAutoscroll();
    }
    if (autoscroll && request === this.pendingAutoscroll) {
      const { options } = request;
      const target = options?.reversed === false ? screenRange.end : screenRange.start;
      const length = this.props.model.lineLengthForScreenRow(target.row);
      if (this.props.model.displayLayer.softWrapColumn === Infinity && length > 10000) {
        const width = this.getBaseCharacterWidth();
        this.measurements.longestLineWidth = Math.max(
          this.measurements.longestLineWidth,
          this.props.model.displayLayer.getUnwrappedRowPixelGeometry(target.row).pixelLength *
            width,
        );
        this.derivedDimensionsCache = {};
        const left =
          this.props.model.displayLayer.pixelColumnForScreenColumn(target.row, target.column) *
          width;
        if (left < this.getScrollLeft() || left > this.getScrollRight()) {
          this.setScrollLeft(Math.max(0, left - this.getScrollContainerClientWidth() / 2));
        }
      }
      this.requestHorizontalMeasurement(screenRange.start.row, screenRange.start.column);
      this.requestHorizontalMeasurement(screenRange.end.row, screenRange.end.column);
    }
    this.populateVisibleRowRange(this.getRenderedStartRow());
    this.populateVisibleTiles();
    // Now that the visible rows are indexed again, apply a copy's inherited
    // anchor once the layout is real, or re-apply the anchor captured before a
    // display-layer reset (soft-wrap toggle, resize, tab width, etc.). Scroll
    // geometry is trustworthy here, so a past-end/bottom anchor lands
    // correctly. If it moved the viewport, repopulate for the corrected range.
    const anchorRestored = this.pendingScrollAnchor
      ? this.flushPendingCopyScrollAnchor()
      : this.flushPendingReflowScrollAnchor();
    if (anchorRestored) {
      this.populateVisibleRowRange(this.getRenderedStartRow());
      this.populateVisibleTiles();
    }
    this.queryScreenLinesToRender();
    this.queryLongestLine();
    this.queryLineNumbersToRender();
    this.queryGuttersToRender();
    this.queryDecorationsToRender();
    this.queryExtraScreenLinesToRender();
    this.renderSync(updateMode);
    this.updateClassList();
    this.didMeasureVisibleBlockDecoration = false;
    return autoscroll;
  }

  measureContentDuringUpdateSync(autoscroll) {
    this.updateShapingBoundaries();
    for (const {
      props: { screenLine },
    } of this.lineGeometryUpdates) {
      if (this.previousLongestLine === screenLine) this.longestLineToMeasure = screenLine;
    }
    this.lineGeometryUpdates.clear();

    let gutterDimensionsChanged = false;
    if (this.remeasureGutterDimensions) {
      gutterDimensionsChanged = this.measureGutterDimensions();
      this.remeasureGutterDimensions = false;
    }
    const wasHorizontalScrollbarVisible =
      this.canScrollHorizontally() && this.getHorizontalScrollbarHeight() > 0;

    this.stabilizeHorizontalWindows();
    this.measureLongestLineWidth();
    // Fixed/minimum wrapping can outlive the horizontal overflow that allowed
    // scrolling. A wider viewport need not reset its unchanged text geometry.
    if (this.props.model.isSoftWrapped() && this.getScrollLeft() > 0)
      this.setScrollLeft(this.getScrollLeft());
    this.measureHorizontalPositions();
    this.updateAbsolutePositionedDecorations();

    const isHorizontalScrollbarVisible =
      this.canScrollHorizontally() && this.getHorizontalScrollbarHeight() > 0;

    let retryAutoscroll = false;
    if (autoscroll && autoscroll.request === this.pendingAutoscroll) {
      this.derivedDimensionsCache = {};
      const { request, screenRange, generation } = autoscroll;
      retryAutoscroll = generation !== this.props.model.displayLayer.mappingGeneration;
      if (!retryAutoscroll) {
        this.autoscrollHorizontally(screenRange, request.options, request.target);
        if (
          request === this.pendingAutoscroll &&
          !wasHorizontalScrollbarVisible &&
          isHorizontalScrollbarVisible
        ) {
          this.autoscrollVertically(screenRange, request.options);
        }
        if (request === this.pendingAutoscroll) this.clearPendingAutoscroll();
      }
    }

    this.linesToMeasure.clear();
    this.measuredContent = true;

    return (
      gutterDimensionsChanged ||
      retryAutoscroll ||
      wasHorizontalScrollbarVisible !== isHorizontalScrollbarVisible ||
      originForOffset(this.getScrollLeft()) !== (this.renderOriginLeft || 0) ||
      this.horizontalWindowMissesViewport()
    );
  }

  queueMountedShapingUpdates() {
    for (const line of this.lineComponentsByScreenLineId.values()) line.queueShapingUpdate();
  }

  queueShapingForRootClassChange() {
    const className = this.element.className;
    if (className === this.shapingClassName) return false;
    this.shapingClassName = className;
    this.queueMountedShapingUpdates();
    return this.shapingUpdates.size > 0;
  }

  updateShapingBoundaries() {
    if (this.shapingUpdates.size === 0) return;
    const colors = new Map();
    const updates = [];
    // Resolve the CSS cascade on the mounted rows. Collect every read before
    // writing so later rows don't trigger additional style recalculations.
    for (const line of this.shapingUpdates) {
      if (!line.destroyed && line.ownsElement() && line.element.isConnected) {
        const boundaries = line.readShapingBoundaries(colors);
        if (boundaries.length || line.shapingBoundaries) updates.push({ line, boundaries });
      }
    }
    this.shapingUpdates.clear();
    for (const { line, boundaries } of updates) line.applyShapingBoundaries(boundaries);
  }

  updateSyncAfterMeasuringContent(updateMode = UPDATE_MODE_NORMAL) {
    this.derivedDimensionsCache = {};
    this.renderSync(updateMode);

    this.currentFrameLineNumberGutterProps = null;
    this.scrollTopPending = false;
    this.scrollLeftPending = false;

    this.mountedTileStartRow = this.getRenderedStartRow();
    this.mountedTileEndRow = this.getRenderedEndRow();
    this.derivedDimensionsCache = {};
    this.emitScrollGeometryChange();
    if (this.resolveNextUpdatePromise) this.resolveNextUpdatePromise();
  }

  emitScrollGeometryChange() {
    if (!this.hasInitialMeasurements) return;
    const geometry = {
      layout: this.getScrollbarLayout(),
      viewportWidth: this.getScrollContainerClientWidth(),
      viewportHeight: this.getScrollContainerClientHeight(),
      scrollWidth: this.getScrollWidth(),
      scrollHeight: this.getScrollHeight(),
      verticalSize: this.getVerticalScrollbarWidth(),
      horizontalSize: this.getHorizontalScrollbarHeight(),
      scrollEndInset: this.getScrollEndInset(),
      verticalTrackSize: Math.max(0, this.getScrollContainerHeight()),
      horizontalTrackSize: Math.max(
        0,
        this.getScrollContainerWidth() - this.getHorizontalScrollbarTrackInset(),
      ),
      rowGeometryVersion: this.getRowGeometryVersion(),
    };
    if (
      this.lastScrollGeometry &&
      Object.keys(geometry).every((key) => geometry[key] === this.lastScrollGeometry[key])
    )
      return;
    this.lastScrollGeometry = Object.freeze(geometry);
    this.element.emitter.emit("did-change-scroll-geometry", this.lastScrollGeometry);
  }

  // Builds the static DOM shell once, at construction. All dynamic
  // attributes, styles, and child component lifecycles are handled by
  // renderSync. The class name of the root element is managed separately by
  // this.updateClassList().
  buildShell() {
    this.rootCache = {};
    this.clientContainerCache = {};
    this.scrollContainerCache = {};
    this.contentCache = {};
    this.lineTilesCache = {};
    this.lineTileComponentsById = new Map();
    this.extraLineComponentsByKey = new Map();
    this.overlayComponentsByElement = new Map();
    this.placeholderTextElement = null;
    this.lastPlaceholderText = null;
    this.lastBlockDecorationMeasurementAreaWidth = null;

    this.element.tabIndex = -1;
    // Non-passive on purpose: an accepted wheel scroll calls preventDefault so
    // the page cannot also scroll, and a rejected one chains out to whatever
    // scrollable holds this editor. Declared explicitly — Chromium logs a
    // console violation for every editor mount otherwise, and overlays such as
    // hover tooltips mount editors for their code blocks all the time.
    this.element.addEventListener("wheel", this.didMouseWheel, { passive: false });

    const clientContainer = this.document.createElement("div");
    let style = clientContainer.style;
    style.position = "relative";
    style.contain = "strict";
    // Give the stationary, opaque viewport its own compositor layer. Without
    // this boundary every scroll transform below it re-layerizes paint chunks
    // across sibling editors and docks. Bound the layer to the viewport, not
    // the document; keeping the moving text off a will-change layer also
    // preserves its subpixel antialiasing.
    style.transform = "translateZ(0)";
    // The client box clips both text and gutters. Revealing the focused input must not move this box
    // independently of the editor's transform-based scroll position.
    style.overflow = "clip";
    style.backgroundColor = "inherit";
    this.refs.clientContainer = clientContainer;
    this.element.appendChild(clientContainer);

    const scrollContainer = this.document.createElement("div");
    scrollContainer.className = "scroll-view";
    style = scrollContainer.style;
    style.position = "absolute";
    style.contain = "strict";
    // This viewport only clips; logical scrolling is applied to `content` with
    // a transform. `hidden` would still make it a programmatically scrollable
    // box, so Chromium could give it a native offset while revealing the
    // focused hidden input and shear the text away from its separate gutter.
    style.overflow = "clip";
    style.top = 0;
    style.bottom = 0;
    style.backgroundColor = "inherit";
    this.refs.scrollContainer = scrollContainer;
    clientContainer.appendChild(scrollContainer);

    // Keep the clip in viewport coordinates while the content below moves.
    // Embedded editors reserve this box's right/bottom edges for their rails.
    const contentViewport = this.document.createElement("div");
    contentViewport.className = "editor-content-viewport";
    style = contentViewport.style;
    style.position = "absolute";
    style.inset = "0";
    style.overflow = "clip";
    style.contain = "strict";
    style.backgroundColor = "inherit";
    this.refs.contentViewport = contentViewport;
    scrollContainer.appendChild(contentViewport);

    const content = this.document.createElement("div");
    content.addEventListener("mousedown", this.didMouseDownOnContent);
    style = content.style;
    style.contain = "strict";
    style.overflow = "hidden";
    style.backgroundColor = "inherit";
    this.refs.content = content;
    contentViewport.appendChild(content);

    const lineTiles = this.document.createElement("div");
    lineTiles.className = "lines";
    style = lineTiles.style;
    style.position = "absolute";
    style.contain = "strict";
    style.overflow = "hidden";
    this.refs.lineTiles = lineTiles;
    content.appendChild(lineTiles);

    this.highlightsComponent = new HighlightsComponent(this.buildHighlightsProps());
    lineTiles.appendChild(this.highlightsComponent.element);

    const cursorsAndInputComponent = new CursorsAndInputComponent(this.buildCursorsAndInputProps());
    this.refs.cursorsAndInput = cursorsAndInputComponent;
    lineTiles.appendChild(cursorsAndInputComponent.element);

    const blockDecorationMeasurementArea = this.document.createElement("div");
    style = blockDecorationMeasurementArea.style;
    style.contain = "strict";
    style.position = "absolute";
    style.visibility = "hidden";
    this.refs.blockDecorationMeasurementArea = blockDecorationMeasurementArea;
    content.appendChild(blockDecorationMeasurementArea);

    content.appendChild(this.buildCharacterMeasurementLine());
  }

  buildCharacterMeasurementLine() {
    const characterMeasurementLine = this.document.createElement("div");
    characterMeasurementLine.className = "line dummy";
    characterMeasurementLine.style.position = "absolute";
    characterMeasurementLine.style.visibility = "hidden";
    this.refs.characterMeasurementLine = characterMeasurementLine;

    // We used to put each of these characters inside the same block-level
    // element, but that resulted in different, less-accurate measurements
    // than when they each exist in isolation.
    const measurementSpans = [
      ["normalWidthCharacterSpan", NORMAL_WIDTH_CHARACTER],
      ["doubleWidthCharacterSpan", DOUBLE_WIDTH_CHARACTER],
      ["halfWidthCharacterSpan", HALF_WIDTH_CHARACTER],
      ["koreanCharacterSpan", KOREAN_CHARACTER],
    ];
    for (const [ref, character] of measurementSpans) {
      const wrapper = this.document.createElement("div");
      const span = this.document.createElement("span");
      span.textContent = character;
      this.refs[ref] = span;
      wrapper.appendChild(span);
      characterMeasurementLine.appendChild(wrapper);
    }

    return characterMeasurementLine;
  }

  // Flushes the editor's state to the DOM: the manual equivalent of the
  // virtual-DOM diff this component previously performed. Regions are visited
  // in the same top-down order the diff used so that event and lifecycle
  // timing are unchanged.
  renderSync(updateMode = UPDATE_MODE_NORMAL) {
    this.renderOriginTop = originForOffset(this.getScrollTop());
    this.renderOriginLeft = originForOffset(this.getScrollLeft());
    this.syncScrollbars(true);
    this.updateRootElement();
    this.updateClientContainerElement();
    this.syncGutterContainer(updateMode);
    this.updateScrollContainerElement();
    this.updateContentElement();
    this.updateLineTilesElement();
    this.highlightsComponent.update(this.buildHighlightsProps());
    this.syncLineTiles();
    this.refs.cursorsAndInput.update(this.buildCursorsAndInputProps());
    this.updateBlockDecorationMeasurementArea();
    this.syncScrollbars();
    this.syncOverlayDecorations();
  }

  updateRootElement() {
    const { model } = this.props;
    const cache = this.rootCache;

    const contain = !model.getAutoHeight() && !model.getAutoWidth() ? "size" : "";
    if (contain !== cache.contain) {
      this.element.style.contain = contain;
      cache.contain = contain;
    }

    // In auto-width mode the root width is pinned to min-content. Otherwise
    // the width is left alone: the previous virtual-DOM diff fed the current
    // inline width back into itself, i.e. a no-op.
    if (this.hasInitialMeasurements && model.getAutoWidth() && cache.width !== "min-content") {
      this.element.style.width = "min-content";
      cache.width = "min-content";
    }

    const mini = model.isMini();
    if (mini !== cache.mini) {
      if (mini) this.element.setAttribute("mini", "");
      else this.element.removeAttribute("mini");
      cache.mini = mini;
    }

    const readOnly = model.isReadOnly();
    if (readOnly !== cache.readOnly) {
      if (readOnly) this.element.setAttribute("readonly", "");
      else this.element.removeAttribute("readonly");
      cache.readOnly = readOnly;
    }

    const encoding = model.getEncoding();
    if (encoding !== cache.encoding) {
      this.element.dataset.encoding = encoding;
      cache.encoding = encoding;
    }

    const grammar = model.getGrammar();
    const grammarClass =
      grammar && grammar.scopeName ? grammar.scopeName.replace(/\./g, " ") : null;
    if (grammarClass !== cache.grammar) {
      if (grammarClass == null) delete this.element.dataset.grammar;
      else this.element.dataset.grammar = grammarClass;
      cache.grammar = grammarClass;
    }
  }

  updateClientContainerElement() {
    const { model } = this.props;
    const cache = this.clientContainerCache;

    let clientContainerHeight = "100%";
    let clientContainerWidth = "100%";
    if (this.hasInitialMeasurements) {
      // Scrollbar space is added only when the scrollbar can actually appear.
      // An auto-width editor can never scroll horizontally and an auto-height
      // one can never scroll vertically, so reserving the space
      // unconditionally left a permanent scrollbar-sized blank strip on
      // auto-sized editors — the code blocks in hover tooltips, for one.
      if (model.getAutoHeight()) {
        const scrollbarHeight = this.canScrollHorizontally()
          ? this.getHorizontalScrollbarHeight()
          : 0;
        clientContainerHeight = this.getAutoSizedContentHeight() + scrollbarHeight + "px";
      }
      if (model.getAutoWidth()) {
        const scrollbarWidth = this.canScrollVertically() ? this.getVerticalScrollbarWidth() : 0;
        clientContainerWidth =
          this.getGutterContainerWidth() + this.getAutoSizedContentWidth() + scrollbarWidth + "px";
      }
    }

    const style = this.refs.clientContainer.style;
    if (clientContainerHeight !== cache.height) {
      style.height = clientContainerHeight;
      cache.height = clientContainerHeight;
    }
    if (clientContainerWidth !== cache.width) {
      style.width = clientContainerWidth;
      cache.width = clientContainerWidth;
    }

    // An editor can be switched to and from auto sizing at any time.
    this.updateClientContainerObservation();
  }

  syncGutterContainer(updateMode = UPDATE_MODE_NORMAL) {
    if (this.props.model.isMini()) {
      if (this.refs.gutterContainer) {
        this.refs.gutterContainer.element.remove();
        delete this.refs.gutterContainer;
      }
    } else {
      const gutterContainerProps = {
        rootComponent: this,
        hasInitialMeasurements: this.hasInitialMeasurements,
        measuredContent: this.measuredContent,
        scrollTop: this.getScrollTop(),
        scrollHeight: this.getPhysicalScrollHeight(),
        renderOriginTop: this.renderOriginTop,
        lineNumberGutterWidth: this.getLineNumberGutterWidth(),
        lineHeight: this.getLineHeight(),
        renderedStartRow: this.getRenderedStartRow(),
        renderedEndRow: this.getRenderedEndRow(),
        rowsPerTile: this.getRowsPerTile(),
        guttersToRender: this.guttersToRender,
        decorationsToRender: this.decorationsToRender,
        isLineNumberGutterVisible: this.props.model.isLineNumberGutterVisible(),
        showLineNumbers: this.showLineNumbers,
        activeBufferRow: this.props.model.getLastCursor()?.getBufferPosition().row ?? null,
        lineNumbersToRender: this.lineNumbersToRender,
        didMeasureVisibleBlockDecoration: this.didMeasureVisibleBlockDecoration,
        updateMode,
      };

      if (this.refs.gutterContainer) {
        this.refs.gutterContainer.update(gutterContainerProps);
      } else {
        const gutterContainerComponent = new GutterContainerComponent(gutterContainerProps);
        this.refs.gutterContainer = gutterContainerComponent;
        this.refs.clientContainer.insertBefore(
          gutterContainerComponent.element,
          this.refs.scrollContainer,
        );
      }
    }
  }

  updateScrollContainerElement() {
    const cache = this.scrollContainerCache;
    const presentation = this.scrollbarPresentation;
    const overlay = presentation.layout === "overlay";
    const dock = overlay && !!this.element.closest("lumine-dock");
    const classes = this.refs.scrollContainer.classList;
    classes.toggle("is-overlay", overlay);
    classes.toggle("is-gutter", !overlay);
    classes.toggle("is-document", overlay && presentation.kind === "document");
    classes.toggle("is-dock", dock);
    classes.toggle("is-persistent", presentation.policy === "always");
    classes.toggle("is-hover", presentation.policy === "hover");
    this.updateScrollbarActivity();

    let left = null;
    let width = null;
    let right = null;
    if (this.hasInitialMeasurements) {
      left = this.getGutterContainerWidth() + "px";
      if (this.props.model.getAutoWidth()) {
        width = this.getScrollContainerWidth() + "px";
      } else {
        // Pin to the live right edge instead of a measured pixel width so the
        // overlay scrollbars stay attached while the editor is resized;
        // measurements only catch up on the next scheduled update.
        right = "0px";
      }
    }

    const style = this.refs.scrollContainer.style;
    if (left !== cache.left) {
      style.left = left == null ? "" : left;
      cache.left = left;
    }
    if (width !== cache.width) {
      style.width = width == null ? "" : width;
      cache.width = width;
    }
    if (right !== cache.right) {
      style.right = right == null ? "" : right;
      cache.right = right;
    }

    const contentRight = overlay
      ? "0px"
      : Math.max(0, this.getScrollContainerWidth() - this.getScrollContainerClientWidth()) + "px";
    const contentBottom = overlay
      ? "0px"
      : Math.max(0, this.getScrollContainerHeight() - this.getScrollContainerClientHeight()) + "px";
    const viewportStyle = this.refs.contentViewport.style;
    if (viewportStyle.right !== contentRight) viewportStyle.right = contentRight;
    if (viewportStyle.bottom !== contentBottom) viewportStyle.bottom = contentBottom;
  }

  updateContentElement() {
    if (this.hasInitialMeasurements) {
      const cache = this.contentCache;
      const style = this.refs.content.style;

      const width =
        ceilToPhysicalPixelBoundary(this.getPhysicalScrollWidth(), this.window.devicePixelRatio) +
        "px";
      const height =
        ceilToPhysicalPixelBoundary(this.getPhysicalScrollHeight(), this.window.devicePixelRatio) +
        "px";

      if (width !== cache.width) {
        style.width = width;
        cache.width = width;
      }
      if (height !== cache.height) {
        style.height = height;
        cache.height = height;
      }
      // Deliberately no `will-change: transform` here. It would promote the
      // content to its own compositing layer, and Chromium refuses subpixel
      // (ClearType) antialiasing on such a layer — a `will-change` layer may be
      // given an arbitrary transform at any time, so an opaque background does
      // not buy it back. The editor's text would then render grayscale-
      // antialiased while the rest of the UI renders with ClearType, which
      // reads as thin and blurry on Windows. Scrolling a full-window
      // 5000-line editor holds the display's refresh rate either way, because
      // the translate here only moves already-rasterized tiles.
      this.updateContentScrollTransform();
    }
  }

  updateContentScrollTransform() {
    if (this.hasInitialMeasurements) {
      const cache = this.contentCache;
      const scrollLeft = roundToPhysicalPixelBoundary(
        this.getScrollLeft(),
        this.window.devicePixelRatio,
      );
      const scrollTop = roundToPhysicalPixelBoundary(
        this.getScrollTop(),
        this.window.devicePixelRatio,
      );
      const transform = `translate(${(this.renderOriginLeft || 0) - scrollLeft}px, ${(this.renderOriginTop || 0) - scrollTop}px)`;
      if (transform !== cache.transform) {
        this.refs.content.style.transform = transform;
        this.contentCache.transform = transform;
      }
      this.renderedScrollLeft = scrollLeft;
      this.renderedScrollTop = scrollTop;
    }
  }

  updateLineTilesElement() {
    if (this.hasInitialMeasurements) {
      const cache = this.lineTilesCache;
      const style = this.refs.lineTiles.style;
      const width = this.getPhysicalScrollWidth() + "px";
      const height = this.getPhysicalScrollHeight() + "px";
      if (width !== cache.width) {
        style.width = width;
        cache.width = width;
      }
      if (height !== cache.height) {
        style.height = height;
        cache.height = height;
      }
    }
  }

  buildHighlightsProps() {
    return {
      hasInitialMeasurements: this.hasInitialMeasurements,
      highlightDecorations: this.decorationsToRender.highlights.slice(),
      width: this.getPhysicalScrollWidth(),
      height: this.getPhysicalScrollHeight(),
      renderOriginTop: this.renderOriginTop,
      lineHeight: this.getLineHeight(),
    };
  }

  buildCursorsAndInputProps() {
    return {
      didBlurHiddenInput: this.didBlurHiddenInput,
      didFocusHiddenInput: this.didFocusHiddenInput,
      didCopy: this.didCopy,
      didCut: this.didCut,
      didTextInput: this.didTextInput,
      didPaste: this.didPaste,
      didKeydown: this.didKeydown,
      didKeyup: this.didKeyup,
      didKeypress: this.didKeypress,
      didCompositionStart: this.didCompositionStart,
      didCompositionUpdate: this.didCompositionUpdate,
      didCompositionEnd: this.didCompositionEnd,
      measuredContent: this.measuredContent,
      lineHeight: this.getLineHeight(),
      scrollHeight: this.getPhysicalScrollHeight(),
      renderOriginTop: this.renderOriginTop,
      renderOriginLeft: this.renderOriginLeft,
      scrollWidth: this.getPhysicalScrollWidth(),
      decorationsToRender: this.decorationsToRender,
      cursorsBlinkedOff: this.cursorsBlinkedOff,
      hiddenInputPosition: this.hiddenInputPosition,
      tabIndex: this.tabIndex,
    };
  }

  // Reconciles the children of the .lines container: the highlights layer,
  // one LinesTileComponent per rendered tile (keyed by tile id), off-screen
  // measurement lines (keyed by screen line id), the placeholder text, and
  // the cursors layer, in that DOM order.
  syncLineTiles() {
    const lineTilesElement = this.refs.lineTiles;
    const orderedElements = [this.highlightsComponent.element];
    const seenTileIds = new Set();
    const seenExtraLineKeys = new Set();

    if (this.hasInitialMeasurements) {
      const { lineComponentsByScreenLineId } = this;

      const startRow = this.getRenderedStartRow();
      const endRow = this.getRenderedEndRow();
      const rowsPerTile = this.getRowsPerTile();
      const tileWidth = this.getPhysicalScrollWidth();

      for (let i = 0; i < this.renderedTileStartRows.length; i++) {
        const tileStartRow = this.renderedTileStartRows[i];
        const tileEndRow = Math.min(endRow, tileStartRow + rowsPerTile);
        const tileHeight =
          this.pixelPositionBeforeBlocksForRow(tileEndRow) -
          this.pixelPositionBeforeBlocksForRow(tileStartRow);
        const tileId = this.idsByTileStartRow.get(tileStartRow);
        seenTileIds.add(tileId);

        const tileProps = {
          measuredContent: this.measuredContent,
          height: tileHeight,
          width: tileWidth,
          top: this.pixelPositionBeforeBlocksForRow(tileStartRow) - this.renderOriginTop,
          lineHeight: this.getLineHeight(),
          renderOriginLeft: this.renderOriginLeft,
          baseCharacterWidth: this.getBaseCharacterWidth(),
          renderedStartRow: startRow,
          tileStartRow,
          tileEndRow,
          screenLines: this.renderedScreenLines.slice(
            tileStartRow - startRow,
            tileEndRow - startRow,
          ),
          lineDecorations: this.decorationsToRender.lines.slice(
            tileStartRow - startRow,
            tileEndRow - startRow,
          ),
          textDecorations: this.decorationsToRender.text.slice(
            tileStartRow - startRow,
            tileEndRow - startRow,
          ),
          blockDecorations: this.decorationsToRender.blocks.get(tileStartRow),
          displayLayer: this.props.model.displayLayer,
          nodePool: this.lineNodesPool,
          lineComponentsByScreenLineId,
          horizontalPixelPositionsByScreenLineId: this.horizontalPixelPositionsByScreenLineId,
          shapingUpdates: this.shapingUpdates,
          geometryUpdates: this.lineGeometryUpdates,
        };

        let tileComponent = this.lineTileComponentsById.get(tileId);
        if (tileComponent) {
          tileComponent.update(tileProps);
        } else {
          tileComponent = new LinesTileComponent(tileProps);
          this.lineTileComponentsById.set(tileId, tileComponent);
        }
        orderedElements.push(tileComponent.element);
      }

      this.extraRenderedScreenLines.forEach((screenLine, screenRow) => {
        if (screenRow < startRow || screenRow >= endRow) {
          const key = "extra-" + screenLine.id;
          seenExtraLineKeys.add(key);
          const decorations = this.extraLineDecorations.get(screenRow);

          const lineProps = {
            offScreen: true,
            renderOriginLeft: this.renderOriginLeft,
            baseCharacterWidth: this.getBaseCharacterWidth(),
            screenLine,
            screenRow,
            lineDecoration: decorations?.lineDecoration,
            textDecorations: decorations?.textDecorations,
            displayLayer: this.props.model.displayLayer,
            nodePool: this.lineNodesPool,
            lineComponentsByScreenLineId,
            horizontalPixelPositionsByScreenLineId: this.horizontalPixelPositionsByScreenLineId,
            shapingUpdates: this.shapingUpdates,
            geometryUpdates: this.lineGeometryUpdates,
          };

          let lineComponent = this.extraLineComponentsByKey.get(key);
          if (lineComponent) {
            lineComponent.update(lineProps);
          } else {
            lineComponent = new LineComponent(lineProps);
            this.extraLineComponentsByKey.set(key, lineComponent);
          }
          orderedElements.push(lineComponent.element);
        }
      });
    }

    this.lineTileComponentsById.forEach((tileComponent, tileId) => {
      if (!seenTileIds.has(tileId)) {
        tileComponent.destroy();
        this.lineTileComponentsById.delete(tileId);
      }
    });

    this.extraLineComponentsByKey.forEach((lineComponent, key) => {
      if (!seenExtraLineKeys.has(key)) {
        lineComponent.destroy();
        this.extraLineComponentsByKey.delete(key);
      }
    });

    const { model } = this.props;
    let placeholderText = null;
    if (model.isEmpty()) {
      placeholderText = model.getPlaceholderText();
    }
    if (placeholderText != null) {
      if (!this.placeholderTextElement) {
        this.placeholderTextElement = this.document.createElement("div");
        this.placeholderTextElement.className = "placeholder-text";
      }
      if (placeholderText !== this.lastPlaceholderText) {
        this.placeholderTextElement.textContent = placeholderText;
        this.lastPlaceholderText = placeholderText;
      }
      orderedElements.push(this.placeholderTextElement);
    } else if (this.placeholderTextElement) {
      this.placeholderTextElement.remove();
      this.placeholderTextElement = null;
      this.lastPlaceholderText = null;
    }

    orderedElements.push(this.refs.cursorsAndInput.element);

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

  updateBlockDecorationMeasurementArea() {
    const width = this.getScrollWidth() + "px";
    if (width !== this.lastBlockDecorationMeasurementAreaWidth) {
      this.refs.blockDecorationMeasurementArea.style.width = width;
      this.lastBlockDecorationMeasurementAreaWidth = width;
    }
  }

  // The rail pair projects logical editor state without a native scroller.
  // Primary panels use overlays; embedded editors reserve their own gutter.
  syncScrollbars(positionsOnly = false) {
    if (!this.props.model.isMini()) {
      let scrollHeight, scrollTop, horizontalScrollbarHeight;
      let scrollWidth, scrollLeft, verticalScrollbarWidth;
      let canScrollHorizontally, canScrollVertically;

      if (this.hasInitialMeasurements) {
        scrollHeight = this.getScrollHeight();
        scrollWidth = this.getScrollWidth();
        scrollTop = this.getScrollTop();
        scrollLeft = this.getScrollLeft();
        canScrollHorizontally = this.canScrollHorizontally();
        canScrollVertically = this.canScrollVertically();
        horizontalScrollbarHeight = canScrollHorizontally ? this.getHorizontalScrollbarHeight() : 0;
        verticalScrollbarWidth = this.getHorizontalScrollbarTrackInset();
      }

      const verticalScrollbarProps = {
        document: this.document,
        layout: this.getScrollbarLayout(),
        orientation: "vertical",
        viewportExtent: this.getScrollContainerClientHeight(),
        trackExtent: this.getScrollContainerHeight(),
        didScroll: this.didScrollScrollbar,
        didDragChange: this.didDragScrollbar,
        canScroll: canScrollVertically,
        scrollHeight,
        scrollTop,
        horizontalScrollbarHeight,
        verticalScrollbarWidth: this.getVerticalScrollbarWidth(),
      };
      const horizontalScrollbarProps = {
        document: this.document,
        layout: this.getScrollbarLayout(),
        orientation: "horizontal",
        viewportExtent: this.getScrollContainerClientWidth(),
        trackExtent: this.getScrollContainerWidth(),
        didScroll: this.didScrollScrollbar,
        didDragChange: this.didDragScrollbar,
        canScroll: canScrollHorizontally,
        scrollWidth,
        scrollLeft,
        verticalScrollbarWidth,
        horizontalScrollbarHeight: this.getHorizontalScrollbarHeight(),
      };

      if (positionsOnly) {
        this.refs.verticalScrollbar?.updatePositionBeforeRender(verticalScrollbarProps);
        this.refs.horizontalScrollbar?.updatePositionBeforeRender(horizontalScrollbarProps);
        return;
      }

      if (this.refs.verticalScrollbar) {
        this.refs.verticalScrollbar.update(verticalScrollbarProps);
        this.refs.horizontalScrollbar.update(horizontalScrollbarProps);
      } else {
        const verticalScrollbar = new EditorScrollbarComponent(verticalScrollbarProps);
        const horizontalScrollbar = new EditorScrollbarComponent(horizontalScrollbarProps);

        this.refs.verticalScrollbar = verticalScrollbar;
        this.refs.horizontalScrollbar = horizontalScrollbar;
        this.refs.scrollContainer.appendChild(verticalScrollbar.element);
        this.refs.scrollContainer.appendChild(horizontalScrollbar.element);
      }
    } else if (!positionsOnly && this.refs.verticalScrollbar) {
      this.refs.verticalScrollbar.destroy();
      this.refs.horizontalScrollbar.destroy();
      delete this.refs.verticalScrollbar;
      delete this.refs.horizontalScrollbar;
    }
  }

  // Reconciles overlay decoration components, keyed by their content element,
  // as children of the root element following the client container.
  syncOverlayDecorations() {
    const seenOverlayElements = new Set();
    const orderedElements = [];

    for (let i = 0; i < this.decorationsToRender.overlays.length; i++) {
      const overlayProps = this.decorationsToRender.overlays[i];
      seenOverlayElements.add(overlayProps.element);

      const componentProps = Object.assign(
        {
          overlayComponents: this.overlayComponents,
          didResize: this.didResizeOverlay,
        },
        overlayProps,
      );

      let overlayComponent = this.overlayComponentsByElement.get(overlayProps.element);
      if (overlayComponent) {
        overlayComponent.update(componentProps);
      } else {
        overlayComponent = new OverlayComponent(componentProps);
        this.overlayComponentsByElement.set(overlayProps.element, overlayComponent);
      }
      orderedElements.push(overlayComponent.element);
    }

    this.overlayComponentsByElement.forEach((overlayComponent, element) => {
      if (!seenOverlayElements.has(element)) {
        overlayComponent.destroy();
        overlayComponent.element.remove();
        this.overlayComponentsByElement.delete(element);
      }
    });

    let nextElement = null;
    for (let i = orderedElements.length - 1; i >= 0; i--) {
      const element = orderedElements[i];
      if (element.parentNode !== this.element || element.nextSibling !== nextElement) {
        this.element.insertBefore(element, nextElement);
      }
      nextElement = element;
    }
  }

  // Imperatively manipulate the class list of the root element to avoid
  // clearing classes assigned by package authors.
  updateClassList() {
    const { model } = this.props;

    const oldClassList = this.classList;
    const newClassList = ["editor"];
    if (this.focused) newClassList.push("is-focused");
    if (model.isMini()) newClassList.push("mini");
    for (var i = 0; i < model.selections.length; i++) {
      if (!model.selections[i].isEmpty()) {
        newClassList.push("has-selection");
        break;
      }
    }

    if (oldClassList) {
      for (let i = 0; i < oldClassList.length; i++) {
        const className = oldClassList[i];
        if (!newClassList.includes(className)) {
          this.element.classList.remove(className);
        }
      }
    }

    for (let i = 0; i < newClassList.length; i++) {
      // Adding an existing token still publishes an attribute mutation. Avoid
      // waking document observers on every scroll, while repairing core classes
      // if a package replaced className since the last render.
      const className = newClassList[i];
      if (!this.element.classList.contains(className)) {
        this.element.classList.add(className);
      }
    }

    this.classList = newClassList;
    this.queueShapingForRootClassChange();
  }

  queryScreenLinesToRender() {
    const { model } = this.props;
    const startRow = this.getRenderedStartRow();
    const endRow = this.getRenderedEndRow();
    model.displayLayer.prepareHighlightingForScreenRows(
      startRow,
      endRow,
      model.displayLayer,
      this.highlightingOptions(),
    );
    this.renderedScreenLines = this.screenLinesForRendering(startRow, endRow);
    this.renderedScreenLinesStartRow = startRow;
  }

  screenLinesForRendering(startRow, endRow) {
    const layer = this.props.model.displayLayer;
    if (layer.softWrapColumn !== Infinity) {
      return layer.screenLineBuilder.buildScreenLines(startRow, endRow);
    }
    const lines = [];
    let batchStart = startRow;
    for (let row = startRow; row < endRow; row++) {
      if (!layer.requiresScreenLineWindow(row)) continue;
      if (batchStart < row)
        lines.push(...layer.screenLineBuilder.buildScreenLines(batchStart, row));
      let preferredColumn;
      if (this.pendingAutoscroll?.screenRange) {
        const { screenRange, options } = this.pendingAutoscroll;
        const target = options?.reversed === false ? screenRange.end : screenRange.start;
        if (target.row === row) preferredColumn = target.column;
      }
      const line = this.screenLineForRendering(row, preferredColumn);
      if (line) lines.push(line);
      batchStart = row + 1;
    }
    if (batchStart < endRow)
      lines.push(...layer.screenLineBuilder.buildScreenLines(batchStart, endRow));
    return lines;
  }

  queryLongestLine() {
    const { model } = this.props;

    const longestLineRow = model.getApproximateLongestScreenRow();
    const length = model.lineLengthForScreenRow(longestLineRow);
    if (model.displayLayer.requiresScreenLineWindow(longestLineRow)) {
      if (this.longestWindowLength !== length) {
        this.measurements.longestLineWidth =
          model.displayLayer.getUnwrappedRowPixelGeometry(longestLineRow).pixelLength *
          this.getBaseCharacterWidth();
        this.longestWindowLength = length;
      }
      const line =
        this.renderedScreenLineForRow(longestLineRow) ||
        this.screenLineForRendering(longestLineRow);
      if (line.startScreenColumn + line.lineText.length >= length) {
        this.requestLineToMeasure(longestLineRow, line);
        this.longestLineToMeasure = line;
      } else this.longestLineToMeasure = null;
      return;
    }
    this.longestWindowLength = null;
    const longestLine = model.screenLineForScreenRow(longestLineRow);
    if (longestLine !== this.previousLongestLine || this.remeasureCharacterDimensions) {
      this.requestLineToMeasure(longestLineRow, longestLine);
      this.longestLineToMeasure = longestLine;
      this.previousLongestLine = longestLine;
    }
  }

  screenLineForRendering(row, preferredColumn) {
    const layer = this.props.model.displayLayer;
    const length = layer.lineLengthForScreenRow(row);
    if (length == null) return null;
    if (!layer.requiresScreenLineWindow(row)) return layer.getScreenLine(row, layer);
    const { cache, previous, generation, correction, start, end, key } = this.screenLineWindowRange(
      row,
      preferredColumn,
    );
    if (previous?.key === key) return previous.line;
    const line = layer.getScreenLineWindow(row, start, end);
    line.startPixelColumn += correction;
    if (previous?.generation === generation) {
      const oldLine = previous.line;
      const oldComponent = this.lineComponentsByScreenLineId.get(oldLine.id);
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
        this.measureHorizontalPositionsOnLine(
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
  }

  highlightingOptions(left) {
    return { columnsForRow: (row) => this.screenLineWindowRange(row, undefined, left) };
  }

  screenLineWindowRange(row, preferredColumn, left = this.getScrollLeft()) {
    const layer = this.props.model.displayLayer;
    const length = layer.lineLengthForScreenRow(row);
    const characterWidth = this.getBaseCharacterWidth() || 1;
    const cache = (this.screenLineWindows ??= new Map());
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
      this.renderedScreenLineForRow(row) === previous.line
    ) {
      const oldComponent = this.lineComponentsByScreenLineId.get(previous.line.id);
      if (oldComponent) {
        const bounds = boundingClientRectForTextNodes(oldComponent.textNodes);
        const target =
          this.refs.lineTiles.getBoundingClientRect().left + left - (this.renderOriginLeft || 0);
        // A small scroll stays within already-shaped text. Use that measured
        // geometry to choose the next window, including joined emoji and
        // proportional advances that a prefix estimate cannot predict.
        if (target >= bounds.left && target <= bounds.right) {
          column = this.screenPositionForPixelPosition({
            top: this.pixelPositionAfterBlocksForRow(row),
            left: left,
          }).column;
        }
      }
    }
    column ??= layer.screenColumnForPixelColumn(row, left / characterWidth - correction);
    const count = Math.max(
      4096,
      Math.ceil(this.getScrollContainerClientWidth() / characterWidth) + 2048,
    );
    const start = Math.max(0, Math.min(length - count, Math.floor(column / 1024) * 1024 - 1024));
    const end = Math.min(length, start + count);
    const key = `${generation}:${start}:${end}`;
    return { cache, previous, generation, correction, start, end, key };
  }

  stabilizeHorizontalWindows() {
    const lines = [...this.renderedScreenLines, ...this.extraRenderedScreenLines.values()];
    for (const line of lines) {
      const anchor = line.horizontalAnchor;
      if (!anchor || !Number.isFinite(anchor.pixel)) continue;
      const component = this.lineComponentsByScreenLineId.get(line.id);
      if (!component) continue;
      const positions = new Map();
      this.measureHorizontalPositionsOnLine(
        component.element,
        component.textNodes,
        [anchor.column],
        positions,
        line,
        component.props.screenRow,
      );
      const correction = anchor.pixel - positions.get(anchor.column);
      if (Number.isFinite(correction) && correction !== 0) {
        line.startPixelColumn += correction / this.getBaseCharacterWidth();
        component.updateHorizontalPosition({});
        this.horizontalPixelPositionsByScreenLineId.delete(line.id);
      }
      delete line.horizontalAnchor;
    }
  }

  horizontalWindowMissesViewport() {
    if (
      !this.canScrollHorizontally() ||
      !this.renderedScreenLines.some((line) => line.startScreenColumn != null)
    )
      return false;
    if (this.horizontalRefinementTarget !== this.getScrollLeft()) {
      this.horizontalRefinementTarget = this.getScrollLeft();
      this.horizontalRefinementCount = 0;
    }
    const origin = this.refs.lineTiles.getBoundingClientRect().left;
    for (const line of this.renderedScreenLines) {
      if (line.startScreenColumn == null) continue;
      const component = this.lineComponentsByScreenLineId.get(line.id);
      if (!component) continue;
      const bounds = boundingClientRectForTextNodes(component.textNodes);
      const left = bounds.left - origin + (this.renderOriginLeft || 0);
      const right = bounds.right - origin + (this.renderOriginLeft || 0);
      if (
        (line.startScreenColumn > 0 && left > this.getScrollLeft()) ||
        (line.startScreenColumn + line.lineText.length < line.totalScreenLineLength &&
          right < this.getScrollRight())
      ) {
        // Broken/zero-advance custom fonts must not turn a refinement into an
        // unbounded synchronous render loop. Subsequent input can remeasure.
        return ++this.horizontalRefinementCount <= 3;
      }
    }
    this.horizontalRefinementCount = 0;
    return false;
  }

  queryExtraScreenLinesToRender() {
    this.extraRenderedScreenLines.clear();
    this.extraLineDecorations.clear();
    this.linesToMeasure.forEach((screenLine, row) => {
      if (row < this.getRenderedStartRow() || row >= this.getRenderedEndRow()) {
        this.extraRenderedScreenLines.set(row, screenLine);
        const decorations = this.queryExtraLineDecorations(row);
        if (decorations) this.extraLineDecorations.set(row, decorations);
      }
    });
  }

  queryExtraLineDecorations(row) {
    // Measure the requested row in the same font and inline styles it will
    // have in a tile. The gap between it and the viewport is never rendered.
    const decorationsByMarker =
      this.props.model.decorationManager.decorationPropertiesByMarkerForScreenRowRange(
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
          this.addLineDecorationToRender(
            "line",
            decoration,
            screenRange,
            marker.isReversed(),
            target,
          );
        }
        if (text) this.addTextDecorationToRender(decoration, screenRange, marker, target);
      }
    }
    if (target?.boundaries.length) this.populateTextDecorationsToRender(target);
    if (target) {
      return { lineDecoration: target.lines[0], textDecorations: target.text[0] };
    }
  }

  queryLineNumbersToRender() {
    const { model } = this.props;
    if (!model.anyLineNumberGutterVisible()) return;
    if (this.showLineNumbers !== model.doesShowLineNumbers()) {
      this.remeasureGutterDimensions = true;
      this.showLineNumbers = model.doesShowLineNumbers();
    }

    this.queryMaxLineNumberDigits();

    const startRow = this.getRenderedStartRow();
    const endRow = this.getRenderedEndRow();
    const renderedRowCount = this.getRenderedRowCount();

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

    this.lineNumbersToRender.bufferRows = bufferRows;
    this.lineNumbersToRender.screenRows = screenRows;
    this.lineNumbersToRender.keys = keys;
    this.lineNumbersToRender.foldableFlags = foldableFlags;
    this.lineNumbersToRender.softWrappedFlags = softWrappedFlags;
  }

  queryMaxLineNumberDigits() {
    const { model } = this.props;
    if (model.anyLineNumberGutterVisible()) {
      const maxDigits = Math.max(2, model.getLineCount().toString().length);
      if (maxDigits !== this.lineNumbersToRender.maxDigits) {
        this.remeasureGutterDimensions = true;
        this.lineNumbersToRender.maxDigits = maxDigits;
      }
    }
  }

  renderedScreenLineForRow(row) {
    return (
      this.renderedScreenLines[row - this.renderedScreenLinesStartRow] ||
      this.extraRenderedScreenLines.get(row)
    );
  }

  queryGuttersToRender() {
    const oldGuttersToRender = this.guttersToRender;
    const oldGuttersVisibility = this.guttersVisibility;
    this.guttersToRender = this.props.model.getGutters();
    this.guttersVisibility = this.guttersToRender.map((g) => g.visible);

    if (!oldGuttersToRender || oldGuttersToRender.length !== this.guttersToRender.length) {
      this.remeasureGutterDimensions = true;
    } else {
      for (let i = 0, length = this.guttersToRender.length; i < length; i++) {
        if (
          this.guttersToRender[i] !== oldGuttersToRender[i] ||
          this.guttersVisibility[i] !== oldGuttersVisibility[i]
        ) {
          this.remeasureGutterDimensions = true;
          break;
        }
      }
    }
  }

  queryDecorationsToRender() {
    const previouslyRenderedBlockDecorationElements = this.renderedBlockDecorationElements;
    this.renderedBlockDecorationElements = new Set();
    this.blockDecorationSelectionRanges = null;
    this.decorationsToRender.lineNumbers.clear();
    this.decorationsToRender.lines = [];
    this.decorationsToRender.overlays.length = 0;
    this.decorationsToRender.customGutter.clear();
    this.decorationsToRender.blocks = new Map();
    this.decorationsToRender.text = [];
    this.decorationsToMeasure.highlights.length = 0;
    this.decorationsToMeasure.cursors.clear();
    this.textDecorationState.byMarker.clear();
    this.textDecorationState.boundaries.length = 0;
    this.textDecorationState.cursorAnchors.clear();

    const decorationsByMarker =
      this.props.model.decorationManager.decorationPropertiesByMarkerForScreenRowRange(
        this.getRenderedStartRow(),
        this.getRenderedEndRow(),
      );
    const batch = this.getUnobservedDecorationScreenRanges(decorationsByMarker);

    decorationsByMarker.forEach((decorations, marker) => {
      const entry = batch?.ranges.get(marker);
      const displayLayer = this.props.model.displayLayer;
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
        this.addDecorationToRender(decoration.type, decoration, marker, screenRange, reversed);
      }
    });

    for (const element of previouslyRenderedBlockDecorationElements) {
      if (!this.renderedBlockDecorationElements.has(element)) {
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
    if (this.decorationsToRender.overlays.length > 1) {
      this.decorationsToRender.overlays.sort((a, b) => a.priority - b.priority || a.id - b.id);
    }

    this.populateTextDecorationsToRender();
  }

  getUnobservedDecorationScreenRanges(decorationsByMarker) {
    const displayLayer = this.props.model.displayLayer;
    if (
      decorationsByMarker.size < 32 ||
      !displayLayer.hasStandardCharacterWidth() ||
      !displayLayer.hasStandardWrapBoundary() ||
      displayLayer.spatialIndex.getChangeCount() === 0
    )
      return null;

    let batch;
    let markers;
    let points;
    decorationsByMarker.forEach((_decorations, marker) => {
      if (marker.hasChangeObservers || marker.isDestroyed()) return;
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
        markers = [];
        points = [];
      }
      const range = marker.getBufferRange();
      markers.push(marker);
      points.push(range.start, range.end);
      batch.ranges.set(marker, {
        screenGeneration: marker.layer.screenPositionGeneration,
        bufferGeneration: marker.layer.bufferMarkerPositionGeneration,
        markerGeneration: marker.bufferMarker.positionGeneration,
      });
    });
    if (!batch || points.length < 64) return null;
    const positions = displayLayer.translateBufferPositions(points);
    for (let index = 0; index < markers.length; index++) {
      const marker = markers[index];
      batch.ranges.get(marker).range = Range(positions[index * 2], positions[index * 2 + 1]);
    }
    return batch;
  }

  addDecorationToRender(type, decoration, marker, screenRange, reversed) {
    if (Array.isArray(type)) {
      for (let i = 0, length = type.length; i < length; i++) {
        this.addDecorationToRender(type[i], decoration, marker, screenRange, reversed);
      }
    } else {
      switch (type) {
        case "line":
        case "line-number":
          this.addLineDecorationToRender(type, decoration, screenRange, reversed);
          break;
        case "highlight":
          this.addHighlightDecorationToMeasure(decoration, screenRange, marker.id);
          break;
        case "cursor":
          this.addCursorDecorationToMeasure(decoration, marker, screenRange, reversed);
          break;
        case "overlay":
          this.addOverlayDecorationToRender(decoration, marker);
          break;
        case "gutter":
          this.addCustomGutterDecorationToRender(decoration, screenRange);
          break;
        case "block":
          this.addBlockDecorationToRender(decoration, screenRange, reversed);
          break;
        case "text":
          this.addTextDecorationToRender(decoration, screenRange, marker);
          break;
      }
    }
  }

  addLineDecorationToRender(type, decoration, screenRange, reversed, target) {
    let decorationsToRender;
    if (type === "line") {
      decorationsToRender = target?.lines ?? this.decorationsToRender.lines;
    } else {
      const gutterName = decoration.gutterName || "line-number";
      decorationsToRender = this.decorationsToRender.lineNumbers.get(gutterName);
      if (!decorationsToRender) {
        decorationsToRender = [];
        this.decorationsToRender.lineNumbers.set(gutterName, decorationsToRender);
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

    const renderedStartRow = target?.startRow ?? this.getRenderedStartRow();
    const renderedEndRow = target?.endRow ?? this.getRenderedEndRow();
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
  }

  addHighlightDecorationToMeasure(decoration, screenRange, key) {
    screenRange = constrainRangeToRows(
      screenRange,
      this.getRenderedStartRow(),
      this.getRenderedEndRow(),
    );
    if (screenRange.isEmpty()) return;

    const { class: className, flashRequested, flashClass, flashDuration } = decoration;
    decoration.flashRequested = false;
    this.decorationsToMeasure.highlights.push({
      screenRange,
      key,
      className,
      flashRequested,
      flashClass,
      flashDuration,
    });
    this.requestHorizontalMeasurement(screenRange.start.row, screenRange.start.column);
    this.requestHorizontalMeasurement(screenRange.end.row, screenRange.end.column);
  }

  addCursorDecorationToMeasure(decoration, marker, screenRange, reversed) {
    const { model } = this.props;

    let decorationToMeasure = this.decorationsToMeasure.cursors.get(marker);
    if (!decorationToMeasure) {
      const isLastCursor = model.getLastCursor().getMarker() === marker;
      const rawScreenPosition = reversed ? screenRange.start : screenRange.end;
      const { row } = rawScreenPosition;
      let { column } = rawScreenPosition;

      if (row < this.getRenderedStartRow() || row >= this.getRenderedEndRow()) return;

      // Clamp column to line length to prevent cursor rendering at invalid
      // positions due to intermittent timing issues with display layer updates
      const lineLength = model.lineLengthForScreenRow(row);
      if (column > lineLength) {
        column = lineLength;
      }

      const screenPosition = { row, column };
      this.requestHorizontalMeasurement(row, column);
      let columnWidth = 0;
      if (lineLength > column) {
        columnWidth = 1;
        this.requestHorizontalMeasurement(row, column + 1);
      }
      decorationToMeasure = { screenPosition, columnWidth, isLastCursor };
      this.decorationsToMeasure.cursors.set(marker, decorationToMeasure);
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
  }

  addOverlayDecorationToRender(decoration, marker) {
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
    const overlayComponent = this.overlayComponentsByElement.get(element);
    const screenPosition =
      position === "tail" ? marker.getTailScreenPosition() : marker.getHeadScreenPosition();

    this.requestHorizontalMeasurement(screenPosition.row, screenPosition.column);
    this.decorationsToRender.overlays.push({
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
  }

  addCustomGutterDecorationToRender(decoration, screenRange) {
    let decorations = this.decorationsToRender.customGutter.get(decoration.gutterName);
    if (!decorations) {
      decorations = [];
      this.decorationsToRender.customGutter.set(decoration.gutterName, decorations);
    }
    const top = this.pixelPositionAfterBlocksForRow(screenRange.start.row);
    const height = this.pixelPositionBeforeBlocksForRow(screenRange.end.row + 1) - top;

    decorations.push({
      className: "decoration" + (decoration.class ? " " + decoration.class : ""),
      element: decoration.item == null ? null : TextEditor.viewForItem(decoration.item),
      top,
      height,
    });
  }

  addBlockDecorationToRender(decoration, screenRange, reversed) {
    const { row } = reversed ? screenRange.start : screenRange.end;
    if (row < this.getRenderedStartRow() || row >= this.getRenderedEndRow()) return;

    const tileStartRow = this.tileStartRowForRow(row);
    const screenLine = this.renderedScreenLines[row - this.getRenderedStartRow()];
    const element = TextEditor.viewForItem(decoration.item);
    element.toggleAttribute(
      "data-block-decoration-selected",
      this.isBlockDecorationSelected(decoration, row, screenLine.lineText.length),
    );
    this.renderedBlockDecorationElements.add(element);

    let decorationsByScreenLine = this.decorationsToRender.blocks.get(tileStartRow);
    if (!decorationsByScreenLine) {
      decorationsByScreenLine = new Map();
      this.decorationsToRender.blocks.set(tileStartRow, decorationsByScreenLine);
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
  }

  isBlockDecorationSelected(decoration, screenRow, lineLength) {
    const after = decoration.position === "after";
    const boundary = Point(screenRow, after ? lineLength : 0);
    const ranges = this.getBlockDecorationSelectionRanges();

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
  }

  getBlockDecorationSelectionRanges() {
    if (this.blockDecorationSelectionRanges) return this.blockDecorationSelectionRanges;

    const ranges = [];
    for (const selection of this.props.model.getSelections()) {
      if (!selection.isEmpty()) ranges.push(selection.getScreenRange());
    }
    ranges.sort(
      (rangeA, rangeB) => rangeA.start.compare(rangeB.start) || rangeA.end.compare(rangeB.end),
    );

    const mergedRanges = [];
    for (const range of ranges) {
      const previousRange = mergedRanges[mergedRanges.length - 1];
      if (previousRange && range.start.compare(previousRange.end) <= 0) {
        if (range.end.compare(previousRange.end) > 0) {
          mergedRanges[mergedRanges.length - 1] = new Range(previousRange.start, range.end);
        }
      } else {
        mergedRanges.push(range);
      }
    }

    this.blockDecorationSelectionRanges = mergedRanges;
    return mergedRanges;
  }

  addTextDecorationToRender(decoration, screenRange, marker, state = this.textDecorationState) {
    if (screenRange.isEmpty()) return;

    const { cursorAnchor } = decoration;
    if (cursorAnchor === "start" || cursorAnchor === "end") {
      const { row, column } = screenRange[cursorAnchor];
      const anchorsByRow = state.cursorAnchors;
      let anchors = anchorsByRow.get(row);
      if (!anchors) anchorsByRow.set(row, (anchors = new Map()));
      // An anchor inside the preceding span comes before generated content
      // attached to either side of the boundary.
      if (cursorAnchor === "end" || !anchors.has(column)) anchors.set(column, cursorAnchor);
    }

    let decorationsForMarker = state.byMarker.get(marker);
    if (!decorationsForMarker) {
      decorationsForMarker = [];
      state.byMarker.set(marker, decorationsForMarker);
      state.boundaries.push({
        position: screenRange.start,
        starting: [marker],
      });
      state.boundaries.push({
        position: screenRange.end,
        ending: [marker],
      });
    }
    decorationsForMarker.push(decoration);
  }

  populateTextDecorationsToRender(target) {
    const { boundaries, byMarker } = target ?? this.textDecorationState;
    // Sort all boundaries in ascending order of position
    boundaries.sort((a, b) => a.position.compare(b.position));

    // Combine adjacent boundaries with the same position
    for (let i = 0; i < boundaries.length;) {
      const boundary = boundaries[i];
      const nextBoundary = boundaries[i + 1];
      if (nextBoundary && nextBoundary.position.isEqual(boundary.position)) {
        if (nextBoundary.starting) {
          if (boundary.starting) {
            boundary.starting.push(...nextBoundary.starting);
          } else {
            boundary.starting = nextBoundary.starting;
          }
        }

        if (nextBoundary.ending) {
          if (boundary.ending) {
            boundary.ending.push(...nextBoundary.ending);
          } else {
            boundary.ending = nextBoundary.ending;
          }
        }

        boundaries.splice(i + 1, 1);
      } else {
        i++;
      }
    }

    const renderedStartRow = target?.startRow ?? this.getRenderedStartRow();
    const renderedEndRow = target?.endRow ?? this.getRenderedEndRow();
    const containingMarkers = [];

    // Iterate over boundaries to build up text decorations.
    for (let i = 0; i < boundaries.length; i++) {
      const boundary = boundaries[i];

      // If multiple markers start here, sort them by order of nesting (markers ending later come first)
      if (boundary.starting && boundary.starting.length > 1) {
        boundary.starting.sort((a, b) => a.compare(b));
      }

      // If multiple markers start here, sort them by order of nesting (markers starting earlier come first)
      if (boundary.ending && boundary.ending.length > 1) {
        boundary.ending.sort((a, b) => b.compare(a));
      }

      // Remove markers ending here from containing markers array
      if (boundary.ending) {
        for (let j = boundary.ending.length - 1; j >= 0; j--) {
          containingMarkers.splice(containingMarkers.lastIndexOf(boundary.ending[j]), 1);
        }
      }
      // Add markers starting here to containing markers array
      if (boundary.starting) containingMarkers.push(...boundary.starting);

      // Determine desired className and style based on containing markers
      let className, style;
      for (let j = 0; j < containingMarkers.length; j++) {
        const marker = containingMarkers[j];
        const decorations = byMarker.get(marker);
        for (let k = 0; k < decorations.length; k++) {
          const decoration = decorations[k];
          if (decoration.class) {
            if (className) {
              className += " " + decoration.class;
            } else {
              className = decoration.class;
            }
          }
          if (decoration.style) {
            if (style) {
              Object.assign(style, decoration.style);
            } else {
              style = Object.assign({}, decoration.style);
            }
          }
        }
      }

      // Add decoration start with className/style for current position's column,
      // and also for the start of every row up until the next decoration boundary
      if (boundary.position.row >= renderedStartRow && boundary.position.row < renderedEndRow) {
        this.addTextDecorationStart(
          boundary.position.row,
          boundary.position.column,
          className,
          style,
          target,
        );
      }
      const nextBoundary = boundaries[i + 1];
      if (nextBoundary) {
        let row = Math.max(boundary.position.row + 1, renderedStartRow);
        const endRow = Math.min(nextBoundary.position.row, renderedEndRow);
        for (; row < endRow; row++) {
          this.addTextDecorationStart(row, 0, className, style, target);
        }

        if (
          row < renderedEndRow &&
          row === nextBoundary.position.row &&
          nextBoundary.position.column !== 0
        ) {
          this.addTextDecorationStart(row, 0, className, style, target);
        }
      }
    }
  }

  addTextDecorationStart(row, column, className, style, target) {
    const renderedStartRow = target?.startRow ?? this.getRenderedStartRow();
    const text = target?.text ?? this.decorationsToRender.text;
    let decorationStarts = text[row - renderedStartRow];
    if (!decorationStarts) {
      decorationStarts = [];
      text[row - renderedStartRow] = decorationStarts;
    }
    const { cursorAnchors } = target ?? this.textDecorationState;
    let cursorAnchor = cursorAnchors.get(row)?.get(column);
    const line = this.renderedScreenLineForRow(row);
    if (line?.startScreenColumn != null) {
      column -= line.startScreenColumn;
      if (column > line.lineText.length) return;
      if (column < 0 || (column === 0 && cursorAnchor === "end")) cursorAnchor = undefined;
      column = Math.max(0, column);
      if (decorationStarts.at(-1)?.column === column) decorationStarts.pop();
    }
    const start = { column, className, style };
    if (cursorAnchor) start.cursorAnchor = cursorAnchor;
    decorationStarts.push(start);
  }

  updateAbsolutePositionedDecorations() {
    this.updateHighlightsToRender();
    this.updateCursorsToRender();
    this.updateOverlaysToRender();
  }

  updateHighlightsToRender() {
    this.decorationsToRender.highlights.length = 0;
    if (this.decorationsToMeasure.highlights.length === 0) return;
    let originRect = this.refs.lineTiles.getBoundingClientRect();
    for (let i = 0; i < this.decorationsToMeasure.highlights.length; i++) {
      const highlight = this.decorationsToMeasure.highlights[i];
      const { start, end } = highlight.screenRange;

      // To know where to draw the selection highlights, we'll inspect the text
      // nodes themselves and get some `ClientRects`.
      let screenLineStart = this.renderedScreenLineForRow(start.row);
      let screenLineEnd = this.renderedScreenLineForRow(end.row);
      // A buffer change between measuring and rendering (e.g. a suggestion's
      // text edit inserting a newline) can shift screen lines so the marked
      // rows are no longer rendered. Skip the highlight for this frame; the
      // next update sees consistent state.
      let startComponent =
        screenLineStart && this.lineComponentsByScreenLineId.get(screenLineStart.id);
      let endComponent = screenLineEnd && this.lineComponentsByScreenLineId.get(screenLineEnd.id);
      if (!startComponent || !endComponent) continue;
      let { textNodes: startTextNodes } = startComponent;
      let { textNodes: endTextNodes } = endComponent;

      let startClientRects;
      let endClientRects = null;
      const startColumn = Math.max(0, start.column - (screenLineStart.startScreenColumn || 0));
      const endColumn = Math.max(0, end.column - (screenLineEnd.startScreenColumn || 0));
      if (start.row !== end.row) {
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

      highlight.startPixelTop = this.pixelPositionAfterBlocksForRow(start.row);
      // We use these `ClientRect`s for their X-axis coordinates;
      // `startPixelTop` above tells us where to start the highlight on the
      // Y-axis.
      highlight.startRects = [...startClientRects].map((r) => rectRelativeToOrigin(r, originRect));
      highlight.endPixelTop = this.pixelPositionAfterBlocksForRow(end.row) + this.getLineHeight();
      highlight.endRects = endClientRects
        ? [...endClientRects].map((r) => rectRelativeToOrigin(r, originRect))
        : null;

      this.decorationsToRender.highlights.push(highlight);
    }
  }

  updateCursorsToRender() {
    this.decorationsToRender.cursors.length = 0;
    // A cursor outside the rendered range has no input anchor this frame.
    // Keeping its old position can make browser focus reveal an obsolete row
    // after a bulk edit, even beyond the newly shortened content.
    this.hiddenInputPosition = null;
    this.measuredInputCursorAnchor = null;

    this.decorationsToMeasure.cursors.forEach((cursor) => {
      const { screenPosition, className, style } = cursor;
      const { row, column } = screenPosition;
      const windowLine = this.renderedScreenLineForRow(row);
      if (
        windowLine?.startScreenColumn != null &&
        (column < windowLine.startScreenColumn ||
          column > windowLine.startScreenColumn + windowLine.lineText.length)
      )
        return;

      const pixelTop = this.pixelPositionAfterBlocksForRow(row);
      const pixelLeft = this.pixelLeftForRowAndColumn(row, column);
      // A buffer change between measuring and rendering can shift screen lines
      // so this row's horizontal position was never measured. Skip the cursor
      // for this frame (as highlights do) rather than pushing a NaN pixelLeft/
      // pixelWidth; the next update sees consistent state.
      if (pixelLeft == null) return;
      let pixelWidth;
      if (cursor.columnWidth === 0) {
        pixelWidth = this.getBaseCharacterWidth();
      } else {
        const nextPixelLeft = this.pixelLeftForRowAndColumn(row, column + 1);
        pixelWidth =
          nextPixelLeft == null ? this.getBaseCharacterWidth() : nextPixelLeft - pixelLeft;
      }

      const anchorLeft = this.pixelLeftForCursorAnchor(windowLine, column);
      const cursorPosition = {
        pixelTop,
        pixelLeft: anchorLeft ?? pixelLeft,
        pixelWidth,
        className,
        style,
      };
      this.decorationsToRender.cursors.push(cursorPosition);
      if (cursor.isLastCursor) {
        this.hiddenInputPosition = cursorPosition;
        if (anchorLeft != null && this.pendingAutoscroll?.target?.cursor) {
          this.measuredInputCursorAnchor = { row, column, left: anchorLeft };
        }
      }
    });
  }

  pixelLeftForCursorAnchor(screenLine, column) {
    if (
      !screenLine ||
      (!this.textDecorationState.cursorAnchors.size && !this.extraLineDecorations.size)
    )
      return;
    const line = this.lineComponentsByScreenLineId.get(screenLine.id);
    const anchor = line?.cursorAnchors?.get(column - (screenLine.startScreenColumn || 0));
    if (!anchor) return;

    // Glyph measurements still describe the real text shifted by the
    // decoration. Only the caret and its native input share this boundary.
    return roundToPhysicalPixelBoundary(
      anchor.getBoundingClientRect().left -
        line.element.getBoundingClientRect().left +
        (this.renderOriginLeft || 0),
      this.window.devicePixelRatio,
    );
  }

  // Places one overlay, and returns the box it took — or null when it takes
  // none, which is what an overlay that opted out of overflow avoidance or has
  // no size does. `claimedBoxes` holds what the overlays resolved before this
  // one have already taken; since those were resolved without reference to this
  // one, the pass settles in a single sweep and cannot oscillate between frames.
  updateOverlayToRender(
    decoration,
    contentClientRect = this.refs.content.getBoundingClientRect(),
    windowInnerHeight = this.getWindowInnerHeight(),
    windowInnerWidth = this.getWindowInnerWidth(),
    claimedBoxes = [],
  ) {
    const { element, screenPosition, avoidOverflow } = decoration;
    const { row, column } = screenPosition;
    const belowWrapperTop =
      contentClientRect.top +
      this.pixelPositionAfterBlocksForRow(row) -
      this.renderOriginTop +
      this.getLineHeight();
    let wrapperTop = belowWrapperTop;
    let wrapperLeft =
      contentClientRect.left +
      this.pixelLeftForRowAndColumn(row, column) -
      (this.renderOriginLeft || 0);
    const clientRect = element.getBoundingClientRect();

    const anchorLeft = wrapperLeft;
    let flipped = false;
    let displaced = false;
    let marginLeft = 0;
    let claim = null;

    if (avoidOverflow !== false) {
      const computedStyle = this.window.getComputedStyle(element);
      marginLeft = parseInt(computedStyle.marginLeft) || 0;
      const marginTop = parseInt(computedStyle.marginTop) || 0;
      const marginBottom = parseInt(computedStyle.marginBottom) || 0;
      const height = clientRect.height;
      // The wrapper is the item's margin box: `lumine-overlay` is both fixed and
      // layout-contained, so the item's margins cannot collapse through it.
      const wrapperHeight = marginTop + height + marginBottom;

      // Horizontal first. It is the same on either side of the line, so the
      // side decision below is made against a box already at its final left.
      const elementLeft = wrapperLeft + marginLeft;
      const elementRight = elementLeft + clientRect.width;
      if (elementLeft < 0) {
        wrapperLeft -= elementLeft;
      } else if (elementRight > windowInnerWidth) {
        wrapperLeft -= elementRight - windowInnerWidth;
      }

      // Below hangs from the line's bottom edge; above is the same box lifted
      // clear of the line. Each side is only checked against the edge it can
      // actually run out of — an overlay too tall to fit below has always been
      // allowed to overhang the top, and the converse.
      const topForSide = {
        below: belowWrapperTop,
        above: belowWrapperTop - this.getLineHeight() - wrapperHeight,
      };
      const fits = (side, top) =>
        side === "below" ? top + marginTop + height <= windowInnerHeight : top + marginTop >= 0;

      // Vertically the wrapper's margin box, because those margins are the
      // deliberate standoff from the line; horizontally the item's own box,
      // because an item may carry a negative left margin to aim itself at a
      // word, which would make the wrapper narrower than what is drawn. Rounded
      // outward, since the position itself lands on a whole pixel: a claim a
      // shade too large costs an eager sidestep, one a shade too small shows.
      const boxAt = (top) => ({
        top: Math.floor(top),
        bottom: Math.ceil(top + wrapperHeight),
        left: Math.floor(wrapperLeft + marginLeft),
        right: Math.ceil(wrapperLeft + marginLeft + clientRect.width),
      });
      const blockerFor = (box) =>
        claimedBoxes.find(
          (other) =>
            box.top < other.bottom &&
            other.top < box.bottom &&
            box.left < other.right &&
            other.left < box.right,
        );
      // Pushed clear of everything already placed, in the direction of its own
      // side: an overlay that cannot have the space beside the line takes the
      // space beyond whatever holds it. `top` only ever moves one way, so each
      // obstacle is met at most once and the loop is bounded by their number.
      const displaceFrom = (side, top) => {
        for (let i = 0; i < claimedBoxes.length; i++) {
          const blocker = blockerFor(boxAt(top));
          if (!blocker) break;
          top = side === "below" ? blocker.bottom : blocker.top - wrapperHeight;
        }
        return top;
      };

      const requested = decoration.lockedSide ?? (decoration.side === "above" ? "above" : "below");
      const sides = decoration.lockedSide
        ? [decoration.lockedSide]
        : requested === "above"
          ? ["above", "below"]
          : ["below", "above"];
      let chosen = null;
      // 1. A side that fits the window with nothing already on it.
      for (const side of sides) {
        if (fits(side, topForSide[side]) && !blockerFor(boxAt(topForSide[side]))) {
          chosen = { side, top: topForSide[side], displaced: false };
          break;
        }
      }
      // 2. Failing that, pushed clear of what is on it, rather than sat on it.
      if (!chosen) {
        for (const side of sides) {
          const top = displaceFrom(side, topForSide[side]);
          if (fits(side, top)) {
            chosen = { side, top, displaced: true };
            break;
          }
        }
      }
      // 3. Failing that, overlapping but on screen. Half an overlay can still
      //    be read; one past the window edge cannot.
      if (!chosen) {
        for (const side of sides) {
          if (fits(side, topForSide[side])) {
            chosen = { side, top: topForSide[side], displaced: false };
            break;
          }
        }
      }
      // 4. Nothing fits at all; stay where the decoration asked to be.
      if (!chosen) chosen = { side: requested, top: topForSide[requested], displaced: false };

      wrapperTop = chosen.top;
      flipped = chosen.side === "above";
      displaced = chosen.displaced;
      // An overlay with no size blocks nothing, whatever its margins claim.
      if (clientRect.width > 0 && height > 0) {
        claim = boxAt(wrapperTop);
        // Empty content often receives its real dimensions only after mounting.
        // Keep choosing normally until that first visible box can be measured.
        if (decoration.lockSide) decoration.lockedSide = chosen.side;
      }
    }

    decoration.pixelTop = Math.round(wrapperTop);
    decoration.pixelLeft = Math.round(wrapperLeft);
    // Which side of the line the overlay ended up on, and where the position
    // it annotates now falls inside its own box — a margin of its own moved
    // it, the window edges may have moved it again, and an overlay drawing a
    // pointer at that position has no other way to know where it went. The
    // margin is reported too: the anchor offset is in the item's coordinates,
    // and a pointer drawn on the wrapper instead — because the item clips its
    // overflow — needs the distance between the two boxes, which the margin is.
    // `displaced` says the overlay was pushed off its line to clear another,
    // and so is no longer touching the position it annotates: a pointer drawn
    // at that position would aim at the overlay in between, not at the word.
    decoration.flipped = flipped;
    decoration.displaced = displaced;
    decoration.anchorOffset = Math.round(anchorLeft - (wrapperLeft + marginLeft));
    decoration.marginLeft = Math.round(marginLeft);
    return claim;
  }

  updateOverlaysToRender() {
    const overlayCount = this.decorationsToRender.overlays.length;
    if (overlayCount === 0) return null;

    // These are constant across every overlay this frame; read them once rather
    // than re-measuring the content rect (a layout read) per overlay.
    const contentClientRect = this.refs.content.getBoundingClientRect();
    const windowInnerHeight = this.getWindowInnerHeight();
    const windowInnerWidth = this.getWindowInnerWidth();

    // Backwards, because the array is sorted by ascending priority for the DOM:
    // the overlay that should choose its side first is the one at the end.
    const claimedBoxes = [];
    for (let i = overlayCount - 1; i >= 0; i--) {
      const decoration = this.decorationsToRender.overlays[i];
      const claim = this.updateOverlayToRender(
        decoration,
        contentClientRect,
        windowInnerHeight,
        windowInnerWidth,
        claimedBoxes,
      );
      if (claim) claimedBoxes.push(claim);
    }
  }

  // An overlay whose content settled to a new size may no longer fit the side
  // it was given, and the side it vacates may be what another overlay wanted,
  // so the whole pass runs again rather than this one overlay being re-placed
  // against a picture that has moved on. Safe here: `decorationsToRender` is
  // cleared only at the start of the next frame, so it still describes this
  // one, and the observer that reported the resize is disconnected until the
  // next tick.
  didResizeOverlay(resizedComponent) {
    this.updateOverlayPositions(resizedComponent);
  }

  updateOverlayPositions(resizedComponent) {
    if (this.updatingOverlays || this.decorationsToRender.overlays.length === 0) return;
    this.updatingOverlays = true;
    try {
      this.updateOverlaysToRender();
      for (const overlayProps of this.decorationsToRender.overlays) {
        const component = this.overlayComponentsByElement.get(overlayProps.element);
        if (!component) continue;
        // The overlay that reported the resize is always updated, even when it
        // did not move: it is waiting on the update promise that resolves.
        // The rest are left alone unless their placement changed or they are
        // awaiting this update (fractional motion may round to the same pixel) —
        // their own observers are still connected, and writing to them for no
        // reason is how a resize in one becomes a resize in another.
        if (
          component === resizedComponent ||
          component.resolveNextUpdatePromise ||
          component.props.pixelTop !== overlayProps.pixelTop ||
          component.props.pixelLeft !== overlayProps.pixelLeft ||
          component.props.flipped !== overlayProps.flipped ||
          component.props.displaced !== overlayProps.displaced ||
          component.props.anchorOffset !== overlayProps.anchorOffset ||
          component.props.marginLeft !== overlayProps.marginLeft
        ) {
          component.update(overlayProps);
        }
      }
    } finally {
      this.updatingOverlays = false;
    }
  }

  didAttach() {
    if (!this.attached) {
      this.attached = true;
      this.updateScrollbarPresentation();
      if (this.blockDecorationWindow !== this.window) {
        this.blockDecorationResizeObserver.disconnect();
        this.blockDecorationWindow = this.window;
        this.blockDecorationResizeObserver = new this.window.ResizeObserver(
          this.didResizeBlockDecorations.bind(this),
        );
        for (const element of this.blockDecorationElements)
          this.blockDecorationResizeObserver.observe(element);
      }
      this.observeVisibility();

      // Packages can change the editor's classes without scheduling a render.
      // The sync update records the same class name and consumes its mutations.
      this.rootClassObserver = new this.window.MutationObserver((_records, observer) => {
        if (observer === this.rootClassObserver && this.queueShapingForRootClassChange()) {
          this.scheduleUpdate();
        }
      });
      this.rootClassObserver.observe(this.element, {
        attributes: true,
        attributeFilter: ["class"],
      });

      this.resizeObserver = new this.window.ResizeObserver(this.didResize.bind(this));
      this.observeResizeTargets();

      this.layoutResizeSubscription = onDidEndLayoutResize(this.didEndLayoutResize.bind(this));

      if (this.refs.gutterContainer) {
        this.gutterContainerResizeObserver = new this.window.ResizeObserver(
          this.didResizeGutterContainer.bind(this),
        );
        this.gutterContainerResizeObserver.observe(this.refs.gutterContainer.element);
      }

      this.overlayComponents.forEach((component) => component.didAttach());

      if (this.isVisible()) {
        this.didShow();

        if (this.refs.verticalScrollbar) this.refs.verticalScrollbar.flushScrollPosition();
        if (this.refs.horizontalScrollbar) this.refs.horizontalScrollbar.flushScrollPosition();
      } else {
        this.didHide();
      }
      if (!this.constructor.attachedComponents) {
        this.constructor.attachedComponents = new Set();
      }
      this.constructor.attachedComponents.add(this);
    }
  }

  observeVisibility() {
    this.intersectionObserver = new this.window.IntersectionObserver((entries, observer) => {
      // Disconnecting stops observation but leaves already-queued entries.
      // A pane collapse reparents this editor and creates a new observer;
      // the old observer must not hide that newly attached view afterwards.
      if (!this.attached || observer !== this.intersectionObserver) return;
      const { intersectionRect } = entries[entries.length - 1];
      if (intersectionRect.width > 0 || intersectionRect.height > 0) {
        this.didShow();
      } else {
        this.didHide();
      }
    });
    this.intersectionObserver.observe(this.element);
  }

  didMove() {
    if (!this.attached) return;
    this.intersectionObserver.disconnect();
    this.observeVisibility();
    this.didResize();
  }

  // Observes the boxes whose size the component's measurements depend on.
  //
  // The client container is observed alongside the editor element because it is the box that is
  // actually measured, and a package can resize it on its own: the minimap attaches as a flex
  // sibling of the client container and takes a tenth of the editor's width without the element
  // itself ever changing size. Auto-sized editors are left out, since there the component writes
  // that box on every update and would only measure back the size it just set.
  observeResizeTargets() {
    this.resizeObserver.observe(this.element);
    this.observingClientContainer = false;
    this.updateClientContainerObservation();
  }

  updateClientContainerObservation() {
    if (!this.attached) return;

    const { model } = this.props;
    const shouldObserve = !model.getAutoHeight() && !model.getAutoWidth();
    if (shouldObserve === this.observingClientContainer) return;

    if (shouldObserve) {
      this.resizeObserver.observe(this.refs.clientContainer);
    } else {
      this.resizeObserver.unobserve(this.refs.clientContainer);
    }
    this.observingClientContainer = shouldObserve;
  }

  didDetach() {
    if (this.props.model.isDestroyed()) {
      this.clearPendingAutoscroll();
      this.pendingReflowScrollAnchor = null;
    }
    this.disposeScrollbarActivity();
    if (this.attached) {
      this.scrollAnimator.cancel();
      this.refs.verticalScrollbar?.scrollbar.endDrag();
      this.refs.horizontalScrollbar?.scrollbar.endDrag();
      this.highlightsComponent?.cancelFlashes();
      this.stopDragging?.call(this);
      this.focused = false;
      this.stopCursorBlinking();
      this.debouncedResumeCursorBlinking.cancel();
      if (this.softWrapDebounceTimer) {
        clearTimeout(this.softWrapDebounceTimer);
        this.softWrapDebounceTimer = null;
      }
      this.intersectionObserver.disconnect();
      this.rootClassObserver.disconnect();
      this.rootClassObserver = null;
      this.resizeObserver.disconnect();
      if (this.gutterContainerResizeObserver) this.gutterContainerResizeObserver.disconnect();
      if (this.layoutResizeSubscription) {
        this.layoutResizeSubscription.dispose();
        this.layoutResizeSubscription = null;
      }
      this.overlayComponents.forEach((component) => component.didDetach());

      this.didHide();
      this.attached = false;
      this.constructor.attachedComponents.delete(this);
    }
  }

  didShow() {
    if (!this.visible && this.isVisible()) {
      if (!this.hasInitialMeasurements) {
        this.measureDimensions();
      } else {
        // The pane may have changed size while the editor was hidden or
        // detached (e.g. a tab dragged into a split lands in a narrower
        // pane); refresh the container measurements so the reveal frame
        // renders at the real size instead of flashing the stale one.
        this.measureClientContainerWidth();
        this.measureClientContainerHeight();
      }
      this.visible = true;
      this.props.model.setVisible(true);
      this.queueMountedShapingUpdates();
      this.resizeBlockDecorationMeasurementsArea = true;
      // A newly opened editor or one returning from a background pane must
      // wrap at its real width on the reveal paint; the debounce only
      // coalesces width changes that happen while the editor stays visible.
      if (this.softWrapDebounceTimer) {
        clearTimeout(this.softWrapDebounceTimer);
        this.softWrapDebounceTimer = null;
      }
      this.flushingSoftWrapColumn = true;
      this.updateSync();
      this.flushPendingLogicalScrollPosition();
      if (this.visible) this.element.emitter.emit("did-change-visibility", true);
    }
  }

  didHide() {
    if (this.visible) {
      this.visible = false;
      this.props.model.setVisible(false);
      this.scrollAnimator.finish();
      if (!this.visible) this.element.emitter.emit("did-change-visibility", false);
    }
    this.updateScrollbarActivity();
    const displayLayer = this.props.model.displayLayer;
    displayLayer.buffer.getLanguageMode().requestHighlighting?.(displayLayer, [], false);
  }

  // Called by TextEditorElement so that focus events can be handled before
  // the element is attached to the DOM.
  didFocus() {
    if (!this.visible) this.didShow();

    if (!this.focused) {
      this.focused = true;
      this.startCursorBlinking();
      this.scheduleUpdate();
    }

    this.getHiddenInput().focus({ preventScroll: true });
  }

  // Called by TextEditorElement so that this function is always the first
  // listener to be fired, even if other listeners are bound before creating
  // the component.
  didBlur(event) {
    if (event.relatedTarget === this.getHiddenInput()) {
      event.stopImmediatePropagation();
    }
  }

  didBlurHiddenInput(event) {
    if (this.element !== event.relatedTarget && !this.element.contains(event.relatedTarget)) {
      this.focused = false;
      this.stopCursorBlinking();
      this.scheduleUpdate();
      this.element.dispatchEvent(new FocusEvent(event.type, event));
    }
  }

  didFocusHiddenInput() {
    // The clipping viewport prevents Chromium from scrolling to reveal this
    // input, but retain the reset as a defense against browser-initiated focus
    // paths (window refocus, IME, execCommand). Any native offset would shear
    // the transform-scrolled lines away from their separate gutter.
    this.refs.scrollContainer.scrollTop = 0;
    this.refs.scrollContainer.scrollLeft = 0;

    if (!this.focused) {
      this.focused = true;
      this.startCursorBlinking();
      this.scheduleUpdate();
    }
  }

  didMouseWheel(event) {
    // Visibility notifications are asynchronous. Input on the live editor
    // must reconcile a stale hidden state before scrolling its viewport,
    // just as focus does, so the model and rendered lines advance together.
    if (!this.visible) this.didShow();
    const { x, y, distanceScale } = this.normalizedWheelDeltas(event);
    if (this.applyWheelScroll(x, y, event.timeStamp, event.momentum, distanceScale)) {
      idleDisposals.didInteract();
      event.preventDefault();
    }
  }

  // Converts a `wheel` event into pixel deltas, applying
  // delta-mode normalization, the non-darwin shift swap, and the alt speed
  // multiplier. Both axes are preserved so diagonal trackpad gestures pan
  // smoothly instead of locking to the dominant axis per event. distanceScale
  // records the gain already applied to those deltas for animation timing.
  normalizedWheelDeltas(event) {
    let deltaX = event.deltaX || 0;
    let deltaY = event.deltaY || 0;

    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
      // Fall back to a nominal line height if the wheel event arrives before
      // the initial measurement.
      const lineHeight = this.hasInitialMeasurements ? this.getLineHeight() : 16;
      deltaX *= lineHeight;
      deltaY *= lineHeight;
    } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
      deltaX *= this.element.offsetWidth;
      deltaY *= this.element.offsetHeight;
    }

    if (this.getPlatform() !== "darwin" && event.shiftKey) {
      const temp = deltaX;
      deltaX = deltaY;
      deltaY = temp;
    }

    const distanceScale = event.altKey ? this.props.model.getAltWheelScrollMultiplier() : 1;
    if (distanceScale !== 1) {
      deltaX *= distanceScale;
      deltaY *= distanceScale;
    }

    return { x: deltaX, y: deltaY, distanceScale };
  }

  // Applies the configured wheel multiplier to pixel deltas, animating when
  // smooth scrolling is enabled. Returns whether the scroll was accepted, so wheel
  // events can chain to outer scroll containers when the editor is at an edge.
  applyWheelScroll(x, y, timestamp, momentum = false, distanceScale = 1) {
    const model = this.props.model;
    const wheelScrollMultiplier = model.getWheelScrollMultiplier();
    const smooth = model.getSmoothScrolling() && !model.isMini();
    return this.applyScrollDelta(x * wheelScrollMultiplier, y * wheelScrollMultiplier, {
      smooth,
      duration: smooth ? model.getWheelScrollDuration() : undefined,
      momentum,
      timestamp,
      distanceScale,
    });
  }

  applyScrollDelta(x, y, { smooth, ...animation }) {
    if (x === 0 && y === 0) return false;
    if (y !== 0 && (this.pendingScrollAnchor || this.pendingReflowScrollAnchor)) {
      // The delta is relative to the reading position in the new geometry.
      // Settle that position before taking over from the pending anchor.
      const intent = this.scrollIntentVersion;
      if (this.pendingScrollAnchor) this.flushPendingCopyScrollAnchor();
      else this.flushPendingReflowScrollAnchor();
      if (intent !== this.scrollIntentVersion) return true;
    }
    if (smooth) {
      const request = this.pendingAutoscroll;
      const intent = this.scrollIntentVersion;
      const accepted = this.scrollAnimator.scrollBy({ x, y, ...animation });
      // Starting a glide can synchronously notify observers. A newer reveal
      // from that notification owns the viewport by the time we return here.
      if (accepted && request === this.pendingAutoscroll && intent === this.scrollIntentVersion)
        this.takeOverScroll({ horizontalOnly: y === 0 });
      return accepted;
    }

    const canScrollVertically = this.scrollAnimator.canScrollBy(0, y);
    if (!canScrollVertically && !this.scrollAnimator.canScrollBy(x, 0)) return false;
    this.takeOverScroll({ horizontalOnly: !canScrollVertically });
    const scrollLeftChanged = x !== 0 && this.setScrollLeft(this.getScrollLeft() + x);
    const scrollTopChanged = y !== 0 && this.setScrollTop(this.getScrollTop() + y);
    if (scrollLeftChanged || scrollTopChanged) {
      this.updateSync();
      return true;
    }
    return false;
  }

  didResize() {
    // Prevent the component from measuring the client container dimensions when
    // getting spurious resize events.
    if (this.isVisible()) {
      const presentationChanged = this.updateScrollbarPresentation();
      const clientContainerWidthChanged = this.measureClientContainerWidth();
      const clientContainerHeightChanged = this.measureClientContainerHeight();
      if (presentationChanged || clientContainerWidthChanged || clientContainerHeightChanged) {
        if (clientContainerWidthChanged) {
          this.remeasureAllBlockDecorations = true;
        }

        this.resizeObserver.disconnect();
        // ResizeObserver fires after layout but before paint, so an immediate
        // update renders the new size (and applies a copy's inherited scroll
        // anchor) without flashing a stale frame — a scheduled update would
        // run at the next frame's rAF, after this frame painted.
        this.updateSync();
        // Pane trees can change shape several times in one layout operation.
        // We temporarily disconnect the observer above to avoid a synchronous
        // resize loop, so a later step in that same operation can otherwise
        // leave the component holding an intermediate size indefinitely. Check
        // once more on the next document frame, after the whole pane layout has
        // settled. A changed size schedules one further check; an unchanged one
        // stops the chain.
        this.scheduleResizeVerification();
        process.nextTick(() => {
          if (this.attached) this.observeResizeTargets();
        });
      }
    }
  }

  scheduleResizeVerification() {
    if (this.resizeVerificationScheduled) return;
    this.resizeVerificationScheduled = true;
    getScheduler().updateDocument(() => {
      this.resizeVerificationScheduled = false;
      if (this.attached) this.didResize();
    });
  }

  // The final animation callback or mouseup may precede ResizeObserver's last
  // delivery. Measure the real final viewport before flushing deferred wrap,
  // so the settled frame never uses an intermediate cached width.
  didEndLayoutResize() {
    const pending = Boolean(this.softWrapDebounceTimer);
    if (pending) {
      clearTimeout(this.softWrapDebounceTimer);
      this.softWrapDebounceTimer = null;
    }
    if (!this.attached) return;
    this.flushingSoftWrapColumn = true;
    try {
      this.didResize();
      if (pending && this.flushingSoftWrapColumn && this.isVisible()) this.updateSync();
    } finally {
      this.flushingSoftWrapColumn = false;
    }
  }

  didResizeGutterContainer() {
    // Prevent the component from measuring the gutter dimensions when getting
    // spurious resize events.
    if (this.isVisible() && this.measureGutterDimensions()) {
      this.gutterContainerResizeObserver.disconnect();
      this.scheduleUpdate();
      process.nextTick(() => {
        this.gutterContainerResizeObserver.observe(this.refs.gutterContainer.element);
      });
    }
  }

  didDragScrollbar({ dragging, orientation }) {
    this.syncScrollbarVisibility();
    if (!dragging) return;
    this.takeOverScroll({ horizontalOnly: orientation === "horizontal" });
    this.scrollAnimator.cancel();
  }

  didScrollScrollbar({ orientation, position }) {
    this.takeOverScroll({ horizontalOnly: orientation === "horizontal" });
    this.scrollAnimator.cancel();
    let scrollPositionChanged = false;
    if (orientation === "vertical") {
      scrollPositionChanged = this.setScrollTop(position);
    } else if (orientation === "horizontal") {
      scrollPositionChanged = this.setScrollLeft(position);
    }
    if (scrollPositionChanged) this.updateSync();
  }

  didUpdateStyles() {
    this.remeasureCharacterDimensions = true;
    this.horizontalPixelPositionsByScreenLineId.clear();
    this.queueMountedShapingUpdates();
    this.scheduleUpdate();
  }

  didUpdateScrollbarStyles() {
    if (!this.props.model.isMini()) {
      this.remeasureScrollbars = true;
      this.scheduleUpdate();
    }
  }

  copySelectedText() {
    return this.performClipboardOperation("copy", false);
  }

  copyOnlySelectedText() {
    return this.performClipboardOperation("copy", true);
  }

  cutSelectedText() {
    return this.performClipboardOperation("cut", false);
  }

  pasteText(options = {}, commandEvent = null) {
    if (
      commandEvent?.originalEvent?.type === "keydown" &&
      typeof commandEvent.abortKeyBinding === "function"
    ) {
      const nativeOperation = { options };
      this.pendingNativePasteOperation = nativeOperation;
      commandEvent.abortKeyBinding();
      setTimeout(() => {
        if (this.pendingNativePasteOperation === nativeOperation) {
          this.pendingNativePasteOperation = null;
        }
      }, 0);
      return;
    }

    // Renderer-initiated `execCommand("paste")` never fires a ClipboardEvent
    // (Chromium reserves paste for native keystrokes and menu actions), so a
    // paste command that did not arrive as a keystroke reads the clipboard
    // directly. Metadata copied in another window is unavailable here.
    const { skipPasteProviders, ...editorOptions } = options;
    const model = this.props.model;
    return model.dispatchTextInput({ kind: "paste" }, () => {
      const publish = require("./text-editor-input-queue").capturePublication(model);
      return model.transact(model.getUndoGroupingInterval(), () => {
        const handledByProvider =
          !skipPasteProviders &&
          this.handlePasteProviders({
            clipboard: model.constructor.clipboard,
            options: editorOptions,
          });
        const pasteDefault = (handled) =>
          handled ? true : publish(() => model.pasteText(editorOptions));
        return isPromise(handledByProvider)
          ? handledByProvider.then(pasteDefault)
          : pasteDefault(handledByProvider);
      });
    });
  }

  handlePasteProviders({ clipboard, clipboardData = null, options = {} }) {
    const { model } = this.props;
    const registry = model.constructor.pasteProviderRegistry;
    if (!registry) return false;

    return registry.handlePaste({
      target: { type: "text-editor", editor: model },
      clipboard,
      clipboardData,
      options,
    });
  }

  performClipboardOperation(type, onlySelectedText) {
    const operation = { type, onlySelectedText, handled: false };
    this.pendingClipboardOperation = operation;

    try {
      this.getHiddenInput().focus({ preventScroll: true });
      const { ownerDocument } = this.element;
      if (typeof ownerDocument.execCommand === "function") ownerDocument.execCommand(type);
    } catch {
      // Fall through to the existing direct clipboard implementation below.
    } finally {
      this.pendingClipboardOperation = null;
    }

    if (!operation.handled) {
      if (type === "cut") {
        return this.props.model.cutSelectedText();
      } else if (onlySelectedText) {
        return this.props.model.copyOnlySelectedText();
      } else {
        return this.props.model.copySelectedText();
      }
    }
  }

  didCopy(event) {
    this.writeClipboardEvent(event, false);
  }

  didCut(event) {
    this.writeClipboardEvent(event, true);
  }

  writeClipboardEvent(event, isCut) {
    if (!event.clipboardData) return;

    const clipboard = this.props.model.constructor.clipboard.createDataTransferClipboard(
      event.clipboardData,
    );
    const operation = this.pendingClipboardOperation;

    const result = require("./settle-editor-command")(
      () => {
        if (isCut) return this.props.model.cutSelectedText({ clipboard });
        if (operation?.onlySelectedText) return this.props.model.copyOnlySelectedText(clipboard);
        return this.props.model.copySelectedText(clipboard);
      },
      lumine.notifications,
      isCut ? "core:cut" : "core:copy",
    );

    const matchesPendingOperation = operation && operation.type === (isCut ? "cut" : "copy");
    if (clipboard.didWrite() || matchesPendingOperation || result === false || isPromise(result)) {
      event.preventDefault();
      if (matchesPendingOperation) operation.handled = true;
    }
    return result;
  }

  didPaste(event) {
    const nativeOperation = this.pendingNativePasteOperation;
    this.pendingNativePasteOperation = null;
    if (event.clipboardData && (this.getPlatform() !== "linux" || nativeOperation)) {
      const clipboard = this.props.model.constructor.clipboard.createDataTransferClipboard(
        event.clipboardData,
      );
      const options = nativeOperation?.options || {};
      const { skipPasteProviders, ...editorOptions } = options;
      const handledByProvider =
        !skipPasteProviders &&
        this.handlePasteProviders({
          clipboard,
          clipboardData: event.clipboardData,
          options: editorOptions,
        });
      event.preventDefault();
      const pasteDefault = (handled) => {
        if (!handled) {
          const model = this.props.model;
          return model.dispatchTextInput({ kind: "paste" }, () =>
            model.pasteText({ ...editorOptions, clipboard }),
          );
        }
      };
      if (isPromise(handledByProvider)) handledByProvider.then(pasteDefault);
      else pasteDefault(handledByProvider);
    } else if (this.getPlatform() === "linux") {
      // Chromium translates a middle-button mouse click into a mousedown and a
      // paste event on Linux. Preserve Lumine's existing suppression unless the
      // paste event was explicitly requested by the editor command above.
      event.preventDefault();
    }
  }

  didTextInput(event) {
    const kind = this.compositionCheckpoint ? "composition" : "insert";
    if (this.compositionCheckpoint) {
      this.props.model.revertToCheckpoint(this.compositionCheckpoint);
      this.compositionCheckpoint = null;
    }

    if (this.isInputEnabled()) {
      event.stopPropagation();

      // Prevent the default insertion into the hidden input for every
      // character, space included. The space exemption this branch used to
      // carry (a cancelled space fell back to the spacebar's page-scroll
      // action, while an un-cancelled one made the browser force-scroll the
      // scroll container to reveal the off-screen input — see
      // https://github.com/atom/atom/issues/16046) no longer reproduces on
      // Electron 43, verified with trusted `webContents.sendInputEvent`
      // input; see the hidden-input spec. Preventing space also keeps it
      // from scrolling scrollable ancestors outside the editor to reveal
      // the input, which no other character does.
      event.preventDefault();

      // If the input event is fired while the accented character menu is open it
      // means that the user has chosen one of the accented alternatives. Thus, we
      // will replace the original non accented character with the selected
      // alternative.
      if (this.accentedCharacterMenuIsOpen) {
        this.props.model.selectLeft();
      }

      // In overtype mode, expand empty selections over the following character
      // so the typed text overwrites it instead of being inserted before it.
      const model = this.props.model;
      const text = event.data;
      model.dispatchTextInput({ kind, text }, () => {
        model.applyOvertype();
        return model.insertText(text, { groupUndo: true });
      });
    }
  }

  // We need to get clever to detect when the accented character menu is
  // opened on macOS. Usually, every keydown event that could cause input is
  // followed by a corresponding keypress. However, pressing and holding
  // long enough to open the accented character menu causes additional keydown
  // events to fire that aren't followed by their own keypress and textInput
  // events.
  //
  // Therefore, we assume the accented character menu has been deployed if,
  // before observing any keyup event, we observe events in the following
  // sequence:
  //
  // keydown(code: X), keypress, keydown(code: X)
  //
  // The code X must be the same in the keydown events that bracket the
  // keypress, meaning we're *holding* the _same_ key we initially pressed.
  // Got that?
  didKeydown(event) {
    // Stop dragging when user interacts with the keyboard. This prevents
    // unwanted selections in the case edits are performed while selecting text
    // at the same time. Modifier keys are exempt to preserve the ability to
    // add selections, shift-scroll horizontally while selecting.
    if (
      this.stopDragging &&
      event.key !== "Control" &&
      event.key !== "Alt" &&
      event.key !== "Meta" &&
      event.key !== "Shift"
    ) {
      this.stopDragging();
    }

    if (this.lastKeydownBeforeKeypress != null) {
      if (this.lastKeydownBeforeKeypress.code === event.code) {
        this.accentedCharacterMenuIsOpen = true;
      }

      this.lastKeydownBeforeKeypress = null;
    }

    this.lastKeydown = event;
  }

  didKeypress(_event) {
    this.lastKeydownBeforeKeypress = this.lastKeydown;

    // This cancels the accented character behavior if we type a key normally
    // with the menu open.
    this.accentedCharacterMenuIsOpen = false;
  }

  didKeyup(event) {
    if (this.lastKeydownBeforeKeypress && this.lastKeydownBeforeKeypress.code === event.code) {
      this.lastKeydownBeforeKeypress = null;
    }
  }

  // The IME composition events work like this:
  //
  // User types 's', chromium pops up the completion helper
  //   1. compositionstart fired
  //   2. compositionupdate fired; event.data == 's'
  // User hits arrow keys to move around in completion helper
  //   3. compositionupdate fired; event.data == 's' for each arry key press
  // User escape to cancel OR User chooses a completion
  //   4. compositionend fired
  //   5. textInput fired; event.data == the completion string
  didCompositionStart() {
    // Workaround for Chromium not preventing composition events when
    // preventDefault is called on the keydown event that precipitated them.
    if (this.lastKeydown && this.lastKeydown.defaultPrevented) {
      this.getHiddenInput().disabled = true;
      process.nextTick(() => {
        // Disabling the hidden input makes it lose focus as well, so we have to
        // re-enable and re-focus it.
        this.getHiddenInput().disabled = false;
        this.getHiddenInput().focus({ preventScroll: true });
      });
      return;
    }

    this.compositionCheckpoint = this.props.model.createCheckpoint();
    if (this.accentedCharacterMenuIsOpen) {
      this.props.model.selectLeft();
    }
  }

  didCompositionUpdate(event) {
    require("./text-editor-input-queue")(this.props.model, () =>
      this.props.model.insertText(event.data, { select: true }),
    );
  }

  didCompositionEnd(event) {
    event.target.value = "";
  }

  didMouseDownOnContent(event) {
    const { model } = this.props;
    const { target, button, detail, ctrlKey, shiftKey, metaKey } = event;
    const platform = this.getPlatform();

    // Ignore clicks on block decorations.
    if (target) {
      let element = target;
      while (element && element !== this.element) {
        if (this.blockDecorationsByElement.has(element)) {
          return;
        }

        element = element.parentElement;
      }
    }

    const screenPosition = this.screenPositionForMouseEvent(event);

    if (button === 1) {
      model.setCursorScreenPosition(screenPosition, { autoscroll: false });

      // On Linux, pasting happens on middle click. Electron 44 exposes the
      // primary selection asynchronously, so insert it when the main-process
      // read finishes.
      if (
        platform === "linux" &&
        this.isInputEnabled() &&
        lumine.config.get("editor.selectionClipboard")
      ) {
        const didRead = model.constructor.clipboard.readSelectionText();
        const paste = (text) =>
          model.dispatchTextInput({ kind: "paste" }, () => model.insertText(text));
        if (isPromise(didRead)) didRead.then(paste).catch(() => {});
        else paste(didRead);
      }
      return;
    }

    if (button !== 0) return;

    // Ctrl-click brings up the context menu on macOS
    if (platform === "darwin" && ctrlKey) return;

    if (target && target.matches(".fold-marker")) {
      const bufferPosition = model.bufferPositionForScreenPosition(screenPosition);
      model.destroyFoldsContainingBufferPositions([bufferPosition], false);
      return;
    }

    const allowMultiCursor = lumine.config.get("editor.multiCursorOnClick");
    const addOrRemoveSelection =
      allowMultiCursor && (metaKey || (ctrlKey && platform !== "darwin"));

    switch (detail) {
      case 1:
        if (addOrRemoveSelection) {
          const existingSelection = model.getSelectionAtScreenPosition(screenPosition);
          if (existingSelection) {
            if (model.hasMultipleCursors()) existingSelection.destroy();
          } else {
            model.addCursorAtScreenPosition(screenPosition, {
              autoscroll: false,
            });
          }
        } else {
          if (shiftKey) {
            model.selectToScreenPosition(screenPosition, { autoscroll: false });
          } else {
            model.setCursorScreenPosition(screenPosition, {
              autoscroll: false,
            });
          }
        }
        break;
      case 2:
        if (addOrRemoveSelection)
          model.addCursorAtScreenPosition(screenPosition, {
            autoscroll: false,
          });
        model.getLastSelection().selectWord({ autoscroll: false });
        break;
      case 3:
        if (addOrRemoveSelection)
          model.addCursorAtScreenPosition(screenPosition, {
            autoscroll: false,
          });
        model.getLastSelection().selectLine(null, { autoscroll: false });
        break;
    }

    this.handleMouseDragUntilMouseUp({
      didDrag: (event) => {
        this.autoscrollOnMouseDrag(event);
        const screenPosition = this.screenPositionForMouseEvent(event);
        model.selectToScreenPosition(screenPosition, {
          suppressSelectionMerge: true,
          autoscroll: false,
        });
        this.updateSync();
      },
      didStopDragging: () => {
        model.finalizeSelections();
        model.mergeIntersectingSelections();
        this.updateSync();
      },
    });
  }

  didMouseDownOnLineNumberGutter(event) {
    const { model } = this.props;
    const { target, button, ctrlKey, shiftKey, metaKey } = event;

    // Only handle mousedown events for left mouse button
    if (button !== 0) return;

    const clickedScreenRow = this.screenPositionForMouseEvent(event).row;
    const startBufferRow = model.bufferPositionForScreenPosition([clickedScreenRow, 0]).row;

    if (
      target &&
      (target.matches(".foldable .icon-right") || target.matches(".folded .icon-right"))
    ) {
      model.toggleFoldAtBufferRow(startBufferRow);
      return;
    }

    const addOrRemoveSelection = metaKey || (ctrlKey && this.getPlatform() !== "darwin");
    const endBufferRow = model.bufferPositionForScreenPosition([clickedScreenRow, Infinity]).row;
    const clickedLineBufferRange = Range(Point(startBufferRow, 0), Point(endBufferRow + 1, 0));

    let initialBufferRange;
    if (shiftKey) {
      const lastSelection = model.getLastSelection();
      initialBufferRange = lastSelection.getBufferRange();
      lastSelection.setBufferRange(initialBufferRange.union(clickedLineBufferRange), {
        reversed: clickedScreenRow < lastSelection.getScreenRange().start.row,
        autoscroll: false,
        preserveFolds: true,
        suppressSelectionMerge: true,
      });
    } else {
      initialBufferRange = clickedLineBufferRange;
      if (addOrRemoveSelection) {
        model.addSelectionForBufferRange(clickedLineBufferRange, {
          autoscroll: false,
          preserveFolds: true,
        });
      } else {
        model.setSelectedBufferRange(clickedLineBufferRange, {
          autoscroll: false,
          preserveFolds: true,
        });
      }
    }

    const initialScreenRange = model.screenRangeForBufferRange(initialBufferRange);
    this.handleMouseDragUntilMouseUp({
      didDrag: (event) => {
        this.autoscrollOnMouseDrag(event, true);
        const dragRow = this.screenPositionForMouseEvent(event).row;
        const draggedLineScreenRange = Range(Point(dragRow, 0), Point(dragRow + 1, 0));
        model.getLastSelection().setScreenRange(draggedLineScreenRange.union(initialScreenRange), {
          reversed: dragRow < initialScreenRange.start.row,
          autoscroll: false,
          preserveFolds: true,
        });
        this.updateSync();
      },
      didStopDragging: () => {
        model.mergeIntersectingSelections();
        this.updateSync();
      },
    });
  }

  handleMouseDragUntilMouseUp({ didDrag, didStopDragging }) {
    let dragging = false;
    let lastMousemoveEvent;

    const animationFrameLoop = () => {
      this.window.requestAnimationFrame(() => {
        if (dragging && this.visible) {
          // IntersectionObserver reports visibility changes asynchronously. A
          // pane can therefore lose its layout while `visible` is still true;
          // avoid hit-testing text nodes whose client rects have disappeared.
          if (this.isVisible()) didDrag(lastMousemoveEvent);
          animationFrameLoop();
        }
      });
    };

    function didMouseMove(event) {
      lastMousemoveEvent = event;
      if (!dragging) {
        dragging = true;
        animationFrameLoop();
      }
    }

    const dragWindow = this.window;
    function didMouseUp() {
      this.stopDragging = null;
      dragWindow.removeEventListener("mousemove", didMouseMove);
      dragWindow.removeEventListener("mouseup", didMouseUp, { capture: true });
      if (dragging) {
        dragging = false;
        didStopDragging();
      }
    }

    dragWindow.addEventListener("mousemove", didMouseMove);
    dragWindow.addEventListener("mouseup", didMouseUp, { capture: true });
    this.stopDragging = didMouseUp;
  }

  autoscrollOnMouseDrag({ clientX, clientY }, verticalOnly = false) {
    let { top, bottom, left, right } = this.refs.scrollContainer.getBoundingClientRect(); // Using var to avoid deopt on += assignments below
    top += MOUSE_DRAG_AUTOSCROLL_MARGIN;
    bottom -= MOUSE_DRAG_AUTOSCROLL_MARGIN;
    left += MOUSE_DRAG_AUTOSCROLL_MARGIN;
    right -= MOUSE_DRAG_AUTOSCROLL_MARGIN;

    let yDelta, yDirection;
    if (clientY < top) {
      yDelta = top - clientY;
      yDirection = -1;
    } else if (clientY > bottom) {
      yDelta = clientY - bottom;
      yDirection = 1;
    }

    let xDelta, xDirection;
    if (clientX < left) {
      xDelta = left - clientX;
      xDirection = -1;
    } else if (clientX > right) {
      xDelta = clientX - right;
      xDirection = 1;
    }

    let scrolled = false;
    if (yDelta != null) {
      let scaledDelta = scaleMouseDragAutoscrollDelta(yDelta) * yDirection;
      // Snap the delta to physical pixels, but do so in the direction of the
      // scroll. Err on the side of moving more in that direction rather than
      // less.
      scaledDelta =
        yDirection === 1
          ? ceilToPhysicalPixelBoundary(scaledDelta, this.window.devicePixelRatio)
          : floorToPhysicalPixelBoundary(scaledDelta, this.window.devicePixelRatio);
      scrolled = this.setScrollTop(this.getScrollTop() + scaledDelta) || scrolled;
    }

    if (!verticalOnly && xDelta != null) {
      let scaledDelta = scaleMouseDragAutoscrollDelta(xDelta) * xDirection;
      // Snap the delta to physical pixels, but do so in the direction of the
      // scroll. Err on the side of moving more in that direction rather than
      // less.
      scaledDelta =
        xDirection === 1
          ? ceilToPhysicalPixelBoundary(scaledDelta, this.window.devicePixelRatio)
          : floorToPhysicalPixelBoundary(scaledDelta, this.window.devicePixelRatio);
      scrolled = this.setScrollLeft(this.getScrollLeft() + scaledDelta) || scrolled;
    }

    return scrolled;
  }

  screenPositionForMouseEvent(event) {
    return this.screenPositionForPixelPosition(this.pixelPositionForMouseEvent(event));
  }

  pixelPositionForMouseEvent({ clientX, clientY }) {
    const scrollContainerRect = this.refs.scrollContainer.getBoundingClientRect();
    clientX = Math.min(scrollContainerRect.right, Math.max(scrollContainerRect.left, clientX));
    clientY = Math.min(scrollContainerRect.bottom, Math.max(scrollContainerRect.top, clientY));
    const linesRect = this.refs.lineTiles.getBoundingClientRect();
    // Drag autoscroll mutates the logical viewport before its caller updates
    // the DOM. Project through that pending movement on the same physical-pixel
    // grid as the content transform so hit-testing already sees the new viewport.
    const pendingScrollLeft =
      roundToPhysicalPixelBoundary(this.getScrollLeft(), this.window.devicePixelRatio) -
      this.renderedScrollLeft;
    const pendingScrollTop =
      roundToPhysicalPixelBoundary(this.getScrollTop(), this.window.devicePixelRatio) -
      this.renderedScrollTop;
    return {
      top: clientY - linesRect.top + pendingScrollTop + this.renderOriginTop,
      left: clientX - linesRect.left + pendingScrollLeft + (this.renderOriginLeft || 0),
    };
  }

  didUpdateSelections() {
    this.pauseCursorBlinking();
    this.scheduleUpdate();
  }

  pauseCursorBlinking() {
    this.stopCursorBlinking();
    this.debouncedResumeCursorBlinking();
  }

  resumeCursorBlinking() {
    // Typing pauses the blink and schedules this resume on a debounce that
    // nothing cancels, so by the time it fires the editor may have blurred or
    // left the DOM — and blurring already stopped the blink. Restarting the
    // interval here would tick it forever on an editor nobody is looking at.
    // Focusing the editor again starts it through didFocus.
    if (!this.focused || !this.attached) return;
    this.cursorsBlinkedOff = true;
    this.startCursorBlinking();
  }

  stopCursorBlinking() {
    if (this.cursorsBlinking) {
      this.cursorsBlinkedOff = false;
      this.cursorsBlinking = false;
      this.cursorBlinkWindow.clearInterval(this.cursorBlinkIntervalHandle);
      this.cursorBlinkWindow = null;
      this.cursorBlinkIntervalHandle = null;
      this.scheduleUpdate();
    }
  }

  startCursorBlinking() {
    if (!this.cursorsBlinking) {
      this.cursorBlinkWindow = this.window;
      this.cursorBlinkIntervalHandle = this.cursorBlinkWindow.setInterval(
        () => {
          this.cursorsBlinkedOff = !this.cursorsBlinkedOff;
          this.scheduleUpdate(true);
        },
        (this.props.cursorBlinkPeriod || CURSOR_BLINK_PERIOD) / 2,
      );
      this.cursorsBlinking = true;
      this.scheduleUpdate(true);
    }
  }

  didRequestAutoscroll(autoscroll, target) {
    this.takeOverScroll();
    this.pendingScrollLeftColumn = null;
    const position = target?.bufferPosition;
    const tracker = position && this.props.model.getBuffer().trackTransactionPosition(position);
    this.pendingAutoscroll = { ...autoscroll, target, tracker };
    if (this.scrollAnimator.isAnimating()) this.scrollAnimator.cancel();
    this.scheduleUpdate();
  }

  clearPendingAutoscroll() {
    this.pendingAutoscroll?.tracker?.dispose();
    this.pendingAutoscroll = null;
  }

  getAutoscrollScreenRange({ screenRange, target, tracker }) {
    if (tracker) {
      const position = this.props.model.screenPositionForBufferPosition(tracker.position);
      return Range(position, position);
    }
    const owner = target?.cursor ?? target?.selection;
    if (!owner) return screenRange;
    if (owner.marker.isDestroyed()) return null;
    return owner.getScreenRange();
  }

  takeOverScroll({ horizontalOnly = false } = {}) {
    this.clearPendingAutoscroll();
    if (horizontalOnly) {
      this.pendingScrollLeftColumn = null;
      return;
    }
    this.scrollIntentVersion++;
    this.pendingScrollAnchor = null;
    this.pendingScrollTopRow = null;
    this.pendingReflowScrollAnchor = null;
    this.settlingScrollAnchor = null;
  }

  flushPendingLogicalScrollPosition() {
    let changedScrollTop = false;
    if (this.pendingScrollAnchor) {
      // May decline (and stay pending) while the container has no real height;
      // updateSyncBeforeMeasuringContent retries once the layout is real.
      changedScrollTop = this.flushPendingCopyScrollAnchor();
      if (!changedScrollTop && this.pendingScrollAnchor) {
        // Still pending: position provisionally (without consuming the anchor)
        // so any frame painted before the layout settles already shows the
        // right region instead of the top of the buffer. A row anchor doesn't
        // depend on the viewport height, so this is usually already exact; the
        // authoritative restore corrects any residue before the next paint.
        changedScrollTop = this.restoreScrollAnchor(this.pendingScrollAnchor);
      }
    } else if (this.pendingScrollTopRow > 0) {
      changedScrollTop = this.setScrollTopRow(this.pendingScrollTopRow, false);
      this.pendingScrollTopRow = null;
    }

    let changedScrollLeft = false;
    if (this.pendingScrollLeftColumn > 0) {
      changedScrollLeft = this.setScrollLeftColumn(this.pendingScrollLeftColumn, false);
      this.pendingScrollLeftColumn = null;
    }

    if (changedScrollTop || changedScrollLeft) {
      this.updateSync();
    }
  }

  // Applies the viewport anchor inherited from the editor this one was copied
  // from, restoring the source's visual position through this editor's own
  // (possibly different) soft-wrap geometry. Declines while the scroll
  // container has no real height yet — a freshly split pane is measured before
  // the layout settles, and an anchor restored (and later re-captured) against
  // that placeholder geometry drifts the viewport away from the source.
  flushPendingCopyScrollAnchor() {
    if (!this.pendingScrollAnchor || !this.hasInitialMeasurements) return false;
    if (this.getScrollContainerClientHeight() <= 0) return false;

    const anchor = this.pendingScrollAnchor;
    this.pendingScrollAnchor = null;
    this.pendingScrollTopRow = null;
    // Keep re-applying this anchor across the reflows a new split pane goes
    // through while the panes resize into place; drop any reflow anchor
    // captured from the transient geometry before this authoritative restore.
    this.settlingScrollAnchor = anchor;
    this.pendingReflowScrollAnchor = null;
    return this.restoreScrollAnchor(anchor);
  }

  autoscrollVertically(screenRange, options) {
    const screenRangeTop = this.pixelPositionAfterBlocksForRow(screenRange.start.row);
    const screenRangeBottom =
      this.pixelPositionAfterBlocksForRow(screenRange.end.row) + this.getLineHeight();
    const verticalScrollMargin = this.getVerticalAutoscrollMargin();

    this.autoscrollVerticallyIntoZone(
      screenRangeTop,
      screenRangeBottom,
      options?.mode ?? [0, 100],
      verticalScrollMargin,
      options?.reversed !== false,
    );
    return false;
  }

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
    rangeTop,
    rangeBottom,
    [afterLeavingTop, afterLeavingBottom],
    margin,
    reversed,
  ) {
    const travel = this.getContentViewportHeight() - 2 * margin - (rangeBottom - rangeTop);
    const offsetForPercentage = (percentage) => margin + travel * (percentage / 100);
    const topOffset = offsetForPercentage(afterLeavingTop);
    const bottomOffset = offsetForPercentage(afterLeavingBottom);

    if (travel < 0) {
      this.setAutoscrollTop(rangeTop - (reversed ? topOffset : bottomOffset));
      return;
    }

    const relativeTop = rangeTop - this.getScrollTop();

    if (relativeTop < Math.min(topOffset, bottomOffset)) {
      this.setAutoscrollTop(rangeTop - topOffset);
    } else if (relativeTop > Math.max(topOffset, bottomOffset)) {
      this.setAutoscrollTop(rangeTop - bottomOffset);
    }
  }

  setAutoscrollTop(top) {
    return this.setScrollTop(top);
  }

  autoscrollHorizontally(screenRange, options, target) {
    const horizontalScrollMargin = this.getHorizontalAutoscrollMargin();
    const gutterContainerWidth = this.getGutterContainerWidth();
    const { start, end } = screenRange;
    let left = this.pixelLeftForRowAndColumn(start.row, start.column);
    let right = this.pixelLeftForRowAndColumn(end.row, end.column);
    let preferLeft = options?.reversed !== false;
    if (target?.cursor) {
      const measured = this.measuredInputCursorAnchor;
      const caret =
        measured?.row === start.row && measured.column === start.column
          ? measured.left
          : this.pixelLeftForCursorAnchor(this.renderedScreenLineForRow(start.row), start.column);
      if (caret != null) {
        left = caret;
        right = caret + this.getBaseCharacterWidth();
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
        : Math.min(this.getScrollWidth(), right + horizontalScrollMargin + gutterContainerWidth) -
          this.getContentViewportWidth();
    const max = left == null ? Infinity : Math.max(0, left - horizontalScrollMargin);
    const scrollLeft = this.getScrollLeft();
    const targetScrollLeft = preferLeft
      ? Math.min(Math.max(scrollLeft, min), max)
      : Math.max(Math.min(scrollLeft, max), min);
    if (scrollLeft !== 0 || targetScrollLeft !== 0) this.setScrollLeft(targetScrollLeft);
  }

  getVerticalAutoscrollMargin() {
    const maxMarginInLines = Math.floor(
      (this.getContentViewportHeight() / this.getLineHeight() - 1) / 2,
    );
    const marginInLines = Math.min(this.props.model.verticalScrollMargin, maxMarginInLines);
    return marginInLines * this.getLineHeight();
  }

  getHorizontalAutoscrollMargin() {
    const maxMarginInBaseCharacters = Math.floor(
      (this.getContentViewportWidth() / this.getBaseCharacterWidth() - 1) / 2,
    );
    const marginInBaseCharacters = Math.min(
      this.props.model.horizontalScrollMargin,
      maxMarginInBaseCharacters,
    );
    return marginInBaseCharacters * this.getBaseCharacterWidth();
  }

  // This method is called at the beginning of a frame render to relay any
  // potential changes in the editor's width into the model before proceeding.
  updateModelSoftWrapColumn() {
    const { model } = this.props;
    const newEditorWidthInChars = this.getScrollContainerClientWidthInBaseCharacters();
    if (newEditorWidthInChars === model.getEditorWidthInChars()) {
      this.flushingSoftWrapColumn = false;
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
      this.hasInitialMeasurements &&
      !this.flushingSoftWrapColumn &&
      model.isSoftWrapped() &&
      isLayoutResizeActive()
    ) {
      clearTimeout(this.softWrapDebounceTimer);
      this.softWrapDebounceTimer = setTimeout(() => {
        this.softWrapDebounceTimer = null;
        this.flushingSoftWrapColumn = true;
        this.scheduleUpdate();
      }, debounceInterval);
      return;
    }
    this.flushingSoftWrapColumn = false;

    this.suppressUpdates = true;

    const renderedStartRow = this.getRenderedStartRow();
    this.props.model.setEditorWidthInChars(newEditorWidthInChars);

    // Relaying a change in to the editor's client width may cause the
    // vertical scrollbar to appear or disappear, which causes the editor's
    // client width to change *again*. Make sure the display layer is fully
    // populated for the visible area before recalculating the editor's
    // width in characters. Then update the display layer *again* just in
    // case a change in scrollbar visibility causes lines to wrap
    // differently. We capture the renderedStartRow before resetting the
    // display layer because once it has been reset, we can't compute the
    // rendered start row accurately. 😥
    this.populateVisibleRowRange(renderedStartRow);
    this.props.model.setEditorWidthInChars(this.getScrollContainerClientWidthInBaseCharacters());
    this.derivedDimensionsCache = {};

    this.suppressUpdates = false;
  }

  // This method exists because it existed in the previous implementation and some
  // package tests relied on it
  measureDimensions() {
    this.updateScrollbarPresentation();
    this.measureCharacterDimensions();
    this.measureGutterDimensions();
    this.measureClientContainerHeight();
    this.measureClientContainerWidth();
    this.measureScrollbarDimensions();
    // Derived dimensions computed before these measurements existed are
    // garbage: the constructor's initial renderSync caches a NaN
    // firstVisibleRow (scroll top 0 divided by the line-top index's default
    // line height of 0), and NaN passes the `== null` cache check forever.
    // The first reveal reads that cache before updateSyncBeforeMeasuringContent
    // resets it - measureBlockDecorations anchors the viewport through
    // captureScrollAnchor - so the anchor built Point(NaN, 0) and threw.
    this.derivedDimensionsCache = {};
    this.hasInitialMeasurements = true;
  }

  measureCharacterDimensions() {
    this.measurements.lineHeight = Math.max(
      1,
      // Each of the four characters below exists inside its own block-level
      // element, but each of those containers should have the same height. We
      // don't need to check more than one.
      this.refs.normalWidthCharacterSpan.parentNode.getBoundingClientRect().height,
    );

    this.measurements.baseCharacterWidth =
      this.refs.normalWidthCharacterSpan.getBoundingClientRect().width;
    this.measurements.doubleWidthCharacterWidth =
      this.refs.doubleWidthCharacterSpan.getBoundingClientRect().width;
    this.measurements.halfWidthCharacterWidth =
      this.refs.halfWidthCharacterSpan.getBoundingClientRect().width;
    this.measurements.koreanCharacterWidth =
      this.refs.koreanCharacterSpan.getBoundingClientRect().width;

    this.props.model.setLineHeightInPixels(this.measurements.lineHeight);
    this.props.model.setDefaultCharWidth(
      this.measurements.baseCharacterWidth,
      this.measurements.doubleWidthCharacterWidth,
      this.measurements.halfWidthCharacterWidth,
      this.measurements.koreanCharacterWidth,
    );
    this.lineTopIndex.setDefaultLineHeight(this.measurements.lineHeight);
  }

  measureGutterDimensions() {
    let dimensionsChanged = false;

    if (this.refs.gutterContainer) {
      const gutterContainerWidth = this.refs.gutterContainer.element.offsetWidth;
      if (gutterContainerWidth !== this.measurements.gutterContainerWidth) {
        dimensionsChanged = true;
        this.measurements.gutterContainerWidth = gutterContainerWidth;
      }
    } else {
      this.measurements.gutterContainerWidth = 0;
    }

    if (this.refs.gutterContainer && this.refs.gutterContainer.refs.lineNumberGutter) {
      const lineNumberGutterWidth =
        this.refs.gutterContainer.refs.lineNumberGutter.element.offsetWidth;
      if (lineNumberGutterWidth !== this.measurements.lineNumberGutterWidth) {
        dimensionsChanged = true;
        this.measurements.lineNumberGutterWidth = lineNumberGutterWidth;
      }
    } else {
      this.measurements.lineNumberGutterWidth = 0;
    }

    return dimensionsChanged;
  }

  measureClientContainerHeight() {
    const clientContainerHeight = this.refs.clientContainer.offsetHeight;
    if (clientContainerHeight !== this.measurements.clientContainerHeight) {
      this.measurements.clientContainerHeight = clientContainerHeight;
      return true;
    } else {
      return false;
    }
  }

  measureClientContainerWidth() {
    const clientContainerWidth = this.refs.clientContainer.offsetWidth;
    if (clientContainerWidth !== this.measurements.clientContainerWidth) {
      this.measurements.clientContainerWidth = clientContainerWidth;
      return true;
    } else {
      return false;
    }
  }

  measureScrollbarDimensions() {
    if (this.props.model.isMini()) {
      this.measurements.verticalScrollbarWidth = 0;
      this.measurements.horizontalScrollbarHeight = 0;
    } else {
      const thickness = scrollbarSize(this.element, true);
      this.measurements.verticalScrollbarWidth = thickness;
      this.measurements.horizontalScrollbarHeight = thickness;
    }
  }

  updateScrollbarPresentation() {
    const next = scrollbarPresentation(this.element);
    const previous = this.scrollbarPresentation;
    const dock = !!this.element.closest("lumine-dock");
    const previousDock = this.scrollbarInDock;
    this.scrollbarInDock = dock;
    this.scrollbarPresentation = next;
    if (
      previous?.layout === next.layout &&
      previous.kind === next.kind &&
      previous.policy === next.policy &&
      previous.focusOwner === next.focusOwner &&
      previous.primary === next.primary &&
      previousDock === dock
    )
      return false;
    this.derivedDimensionsCache = {};
    return true;
  }

  getScrollbarLayout() {
    return this.scrollbarPresentation.layout;
  }

  updateScrollbarActivity() {
    const presentation = this.scrollbarPresentation;
    const window = this.window;
    const enabled =
      this.attached &&
      this.visible &&
      window &&
      !this.props.model.isMini() &&
      presentation.layout === "overlay" &&
      presentation.policy === "hover" &&
      (this.canScrollVertically() || this.canScrollHorizontally());
    if (this.scrollbarActivity && (!enabled || this.scrollbarActivityWindow !== window)) {
      this.disposeScrollbarActivity();
    }
    if (enabled && !this.scrollbarActivity) {
      this.scrollbarActivityWindow = window;
      this.scrollbarActivity = new ScrollbarActivity({
        window,
        onChange: () => this.syncScrollbarVisibility(),
      });
    }
    this.syncScrollbarVisibility();
  }

  disposeScrollbarActivity() {
    const previous = this.scrollbarActivity;
    this.scrollbarActivity = null;
    this.scrollbarActivityWindow = null;
    previous?.dispose();
    this.syncScrollbarVisibility();
  }

  syncScrollbarVisibility() {
    const container = this.refs.scrollContainer;
    if (!container) return;
    const visible = !!(
      this.scrollbarActivity &&
      (this.scrollbarActivity.active ||
        this.refs.verticalScrollbar?.scrollbar.drag ||
        this.refs.horizontalScrollbar?.scrollbar.drag)
    );
    if (container.classList.contains("is-revealed") !== visible)
      container.classList.toggle("is-revealed", visible);
  }

  revealScrollbars() {
    if (!this.attached || !this.visible || !this.scrollbarActivity) return false;
    this.scrollbarActivity.reveal();
    return true;
  }

  getHorizontalScrollbarTrackInset() {
    const { layout, kind } = this.scrollbarPresentation;
    return this.canScrollVertically() || (layout === "overlay" && kind === "document")
      ? this.getVerticalScrollbarWidth()
      : 0;
  }

  measureLongestLineWidth() {
    if (this.longestLineToMeasure) {
      const line = this.longestLineToMeasure;
      this.longestLineToMeasure = null;
      const lineComponent = this.lineComponentsByScreenLineId.get(line.id);
      const content = lineComponent?.element?.firstChild;
      // A gutter teardown or reflow can retire a queued line between rendering
      // and measurement. Keep the last valid width and let the next query
      // request the current line again instead of poisoning every later frame.
      if (!content?.getBoundingClientRect) {
        if (this.previousLongestLine === line) this.previousLongestLine = null;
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
      this.measurements.longestLineWidth = roundToPhysicalPixelBoundary(
        content.getBoundingClientRect().width +
          (line.startPixelColumn || 0) * this.getBaseCharacterWidth(),
        this.window.devicePixelRatio,
      );
    }
  }

  requestLineToMeasure(row, screenLine) {
    this.linesToMeasure.set(row, screenLine);
  }

  requestHorizontalMeasurement(row, column) {
    const screenLine = this.renderedScreenLineForRow(row) || this.screenLineForRendering(row);
    if (screenLine) {
      this.requestLineToMeasure(row, screenLine);

      let columns = this.horizontalPositionsToMeasure.get(row);
      if (columns == null) {
        columns = [];
        this.horizontalPositionsToMeasure.set(row, columns);
      }
      columns.push(column);
    }
  }

  measureHorizontalPositions() {
    try {
      this.horizontalPositionsToMeasure.forEach((columnsToMeasure, row) => {
        columnsToMeasure.sort((a, b) => a - b);

        const screenLine = this.renderedScreenLineForRow(row);

        // Skip rows whose screen line or line component is not currently
        // rendered. Measurements can be queued for non-rendered rows by calls
        // to pixelPositionForScreenPosition or pendingAutoscroll when block
        // decorations shift lines outside the rendered range. Because clear()
        // runs after the forEach, throwing here prevents it from ever being
        // reached, poisoning horizontalPositionsToMeasure permanently and
        // causing an infinite error loop on every subsequent animation frame.
        if (!screenLine || !this.lineComponentsByScreenLineId.get(screenLine.id)) {
          if (lumine.window.isDevMode()) {
            console.warn("measureHorizontalPositions: skipped non-rendered row", row);
          }
          return;
        }

        const lineComponent = this.lineComponentsByScreenLineId.get(screenLine.id);

        const lineNode = lineComponent.element;
        const textNodes = lineComponent.textNodes;
        let positionsForLine = this.horizontalPixelPositionsByScreenLineId.get(screenLine.id);
        if (positionsForLine == null) {
          positionsForLine = new Map();
          this.horizontalPixelPositionsByScreenLineId.set(screenLine.id, positionsForLine);
        }

        this.measureHorizontalPositionsOnLine(
          lineNode,
          textNodes,
          columnsToMeasure,
          positionsForLine,
          screenLine,
          row,
        );
      });
    } finally {
      this.horizontalPositionsToMeasure.clear();
    }
  }

  measureHorizontalPositionsOnLine(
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
    let lineNodeClientLeft = -1;
    const startColumn = screenLine?.startScreenColumn || 0;
    let textNodeStartColumn = startColumn;
    let textNodesIndex = 0;
    let lastTextNodeRight = null;

    columnLoop: for (let columnsIndex = 0; columnsIndex < columnsToMeasure.length; columnsIndex++) {
      const nextColumnToMeasure = columnsToMeasure[columnsIndex];
      if (
        screenLine?.startScreenColumn != null &&
        (nextColumnToMeasure < startColumn ||
          nextColumnToMeasure > startColumn + screenLine.lineText.length)
      ) {
        positions.set(
          nextColumnToMeasure,
          this.props.model.displayLayer.pixelColumnForScreenColumn(screenRow, nextColumnToMeasure) *
            this.getBaseCharacterWidth(),
        );
        continue;
      }
      while (textNodesIndex < textNodes.length) {
        if (positions.has(nextColumnToMeasure)) continue columnLoop;
        const textNode = textNodes[textNodesIndex];
        const textNodeEndColumn = textNodeStartColumn + textNode.textContent.length;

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
          if (lineNodeClientLeft === -1) {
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
              clientPixelPosition - lineNodeClientLeft + (this.renderOriginLeft || 0),
              this.window.devicePixelRatio,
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
        lastTextNodeRight = clientRectForRange(
          lastTextNode,
          0,
          lastTextNode.textContent.length,
        ).right;
      }

      if (lineNodeClientLeft === -1) {
        lineNodeClientLeft = lineNode.getBoundingClientRect().left;
      }

      positions.set(
        nextColumnToMeasure,
        roundToPhysicalPixelBoundary(
          lastTextNodeRight - lineNodeClientLeft + (this.renderOriginLeft || 0),
          this.window.devicePixelRatio,
        ),
      );
    }
  }

  rowForPixelPosition(pixelPosition) {
    return Math.max(0, this.lineTopIndex.rowForPixelPosition(pixelPosition));
  }

  heightForBlockDecorationsBeforeRow(row) {
    return this.pixelPositionAfterBlocksForRow(row) - this.pixelPositionBeforeBlocksForRow(row);
  }

  heightForBlockDecorationsAfterRow(row) {
    const currentRowBottom = this.pixelPositionAfterBlocksForRow(row) + this.getLineHeight();
    const nextRowTop = this.pixelPositionBeforeBlocksForRow(row + 1);
    return nextRowTop - currentRowBottom;
  }

  pixelPositionBeforeBlocksForRow(row) {
    return this.lineTopIndex.pixelPositionBeforeBlocksForRow(row);
  }

  pixelPositionAfterBlocksForRow(row) {
    return this.lineTopIndex.pixelPositionAfterBlocksForRow(row);
  }

  getRowGeometryVersion() {
    return this.lineTopIndex.geometryVersion + this.rowGeometryVersion;
  }

  pixelLeftForRowAndColumn(row, column) {
    const screenLine = this.renderedScreenLineForRow(row);
    if (screenLine) {
      const horizontalPositionsByColumn = this.horizontalPixelPositionsByScreenLineId.get(
        screenLine.id,
      );
      if (horizontalPositionsByColumn) {
        let result = horizontalPositionsByColumn.get(column);
        if (result != null) return result;
      }
      if (
        screenLine.startScreenColumn != null &&
        (column < screenLine.startScreenColumn ||
          column > screenLine.startScreenColumn + screenLine.lineText.length)
      )
        return (
          this.props.model.displayLayer.pixelColumnForScreenColumn(row, column) *
          this.getBaseCharacterWidth()
        );
    }
  }

  screenPositionForPixelPosition({ top, left }) {
    this.flushBlockProjection();
    const { model } = this.props;
    const row = Math.min(this.rowForPixelPosition(top), model.getApproximateScreenLineCount() - 1);

    let screenLine = this.renderedScreenLineForRow(row);
    if (!screenLine) {
      const preferredColumn = model.displayLayer.requiresScreenLineWindow(row)
        ? model.displayLayer.screenColumnForPixelColumn(
            row,
            left / (this.getBaseCharacterWidth() || 1),
          )
        : undefined;
      this.requestLineToMeasure(row, this.screenLineForRendering(row, preferredColumn));
      const autoscroll = this.updateSyncBeforeMeasuringContent();
      this.measureContentDuringUpdateSync(autoscroll);
      screenLine = this.renderedScreenLineForRow(row);
    }
    let rowLength = model.lineLengthForScreenRow(row);
    const startColumn = screenLine.startScreenColumn || 0;

    let { textNodes } = this.lineComponentsByScreenLineId.get(screenLine.id);

    let linesClientRect = this.refs.lineTiles.getBoundingClientRect();
    let targetClientLeft = linesClientRect.left + Math.max(0, left) - (this.renderOriginLeft || 0);
    let targetClientTop = linesClientRect.top + Math.max(0, top) - this.renderOriginTop;

    // STRATEGY 1:
    //
    // If the user actually clicked on a place where we can put a cursor, we
    // can look up the DOM `Range` using Chromium’s nonstandard
    // `caretRangeFromPoint` API.
    //
    // This should work wherever the point in question is rendered and visible
    // within the viewport — e.g., anywhere the user clicks.
    let inherentRange = this.document.caretRangeFromPoint(targetClientLeft, targetClientTop);

    if (inherentRange && textNodes.includes(inherentRange.startContainer)) {
      // The range identified a text node on this line. Now we can convert the
      // range start offset to a screen column by adding the lengths of all the
      // previous nodes.
      let column = columnForTextNodeAndOffset(
        inherentRange.startContainer,
        inherentRange.startOffset,
        textNodes,
      );

      // As a final sanity check, grab this range's bounding DOMRect and ensure
      // it actually contains the point in question.
      //
      // TODO: `caretRangeFromPoint` is incredibly convenient, but this sanity
      // check is required in order to work around a strange behavior that
      // produced a test suite failure. If any further quirks emerge, it might
      // eventually be worth it to skip `caretRangeFromPoint` and go straight
      // to the fallback approach.
      let { top, bottom } = inherentRange.getBoundingClientRect();
      if (targetClientTop >= top && targetClientTop <= bottom) {
        return Point(row, startColumn + column);
      }
    }

    // SECOND STRATEGY:
    //
    // We need this if the point on screen isn't visible. This can happen if a
    // package calls `screenPositionForPixelPosition` programmatically for a
    // point that is not currently in view.
    //
    // A multi-stage drill-down:
    //
    // * First we find the single text node that contains the position we want.
    // * Next, if necessary, we divide the line further into fragments so that
    //   each fragment is highly likely to have exactly one `DOMRect`; this
    //   tells us that we can assume a single direction of text across that
    //   fragment.
    // * Do a binary search within that fragment until we drill down to the
    //   exact character.
    //
    // Find the text node that contains the position we want.
    {
      let boundingClientRect = boundingClientRectForTextNodes(textNodes);
      // Weed out cases where the pixel position is outside the left and right
      // bounds of the text nodes’ bounding box. These should be clamped, in
      // effect, to the beginning and end of the line.
      if (targetClientLeft < boundingClientRect.left) {
        return Point(
          row,
          screenLine.startScreenColumn == null
            ? 0
            : Math.max(
                0,
                Math.min(
                  rowLength,
                  Math.round(
                    model.displayLayer.screenColumnForPixelColumn(
                      row,
                      left / this.getBaseCharacterWidth(),
                    ),
                  ),
                ),
              ),
        );
      }
      if (targetClientLeft > boundingClientRect.right) {
        return Point(
          row,
          screenLine.startScreenColumn == null
            ? rowLength
            : Math.max(
                0,
                Math.min(
                  rowLength,
                  Math.round(
                    model.displayLayer.screenColumnForPixelColumn(
                      row,
                      left / this.getBaseCharacterWidth(),
                    ),
                  ),
                ),
              ),
        );
      }

      // Inline decorations can occupy space without owning text (inlay hints,
      // padding, pseudo-elements). The union's bounding box includes those
      // gaps, whereas the individual text rects do not. Use the nearest real
      // text edge there; adjacent source fragments share the same column.
      // This also handles fractional gaps without inventing a glyph width.
      let containingTextNode;
      let nearestLeft = targetClientLeft;
      let distance = Infinity;
      for (const node of textNodes) {
        if (!node.length) continue;
        for (const rect of clientRectsForTextNode(node)) {
          const edge = Math.max(rect.left, Math.min(rect.right, targetClientLeft));
          const delta = Math.abs(edge - targetClientLeft);
          if (delta < distance) {
            containingTextNode = node;
            nearestLeft = edge;
            distance = delta;
          }
        }
        if (distance === 0) break;
      }
      // A package may hide all of a line's text. There is no rendered caret
      // to measure in that case, so use its first available source boundary.
      if (!containingTextNode) return Point(row, startColumn);
      targetClientLeft = nearestLeft;

      let containingTextNodeIndex = textNodes.indexOf(containingTextNode);
      let characterIndex;

      // The space we will search will be either a full text node or some
      // subset of it. We will ensure that this range of the text node has
      // exactly one text direction.
      let containingTextNodeBounds;
      let containingText;

      if (clientRectsForTextNode(containingTextNode).length === 1) {
        // The whole text node is a single-directional fragment. Great!
        containingText = containingTextNode.textContent;
        containingTextNodeBounds = [0, containingText.length - 1];
      } else {
        // There are multiple `DOMRect`s used to draw this text range. Since
        // this is a single screen line, it won't be because of text wrapping;
        // hence it's almost certainly because we're drawing text in two
        // different directions.
        //
        // Let's divide this text node up along the likely boundaries of RTL
        // text divisions.
        let { textContent } = containingTextNode;

        // Detect unbroken strings of RTL text. These will help us divide the
        // string into fragments, each of which will be considered
        // individually. We use a pattern designed to detect Arabic, Hebrew,
        // and Persian characters in their standard unicode ranges.

        // This pattern describes any number of RTL characters separated only
        // by strings.
        let textMatches = Array.from(
          textContent.matchAll(
            /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]+(?:\s+[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]+)*/g,
          ),
        );

        // These matches identify the RTL sections. Using them, we'll divide
        // the entire line up into fragments, each of which is unidrectional.
        let fragments = [];
        let lastMatchIndex = textMatches.length - 1;

        for (let [i, match] of Array.from(textMatches).entries()) {
          let { index } = match;
          let matchLength = match[0].length;
          if (fragments.length === 0 && index > 0) {
            // The first match doesn't start the line, so add a fragment to
            // represent everything until the first match.
            fragments.push([0, index]);
          }
          let lastFragmentEnd = fragments.length > 0 ? fragments[fragments.length - 1][1] : 0;
          if (lastFragmentEnd < index) {
            // A gap exists between the last fragment we added and this match,
            // so add another fragment to represent the gap.
            fragments.push([lastFragmentEnd, index]);
          }
          // Add a fragment for this match.
          fragments.push([index, index + matchLength]);

          if (i === lastMatchIndex && index + matchLength < textContent.length - 1) {
            // This is the last match, but there's text on the line after this
            // match, so we'll add one final fragment to represent that text.
            fragments.push([index + matchLength, textContent.length - 1]);
          }
        }

        for (let [index, endIndex] of fragments) {
          let fragmentText = textContent.substring(index, endIndex);
          let rects = Array.from(clientRectsForRange(containingTextNode, index, endIndex));
          if (rects.some((r) => targetClientLeft >= r.left && targetClientLeft <= r.right)) {
            containingTextNodeBounds = [index, endIndex];
            containingText = fragmentText;
            break;
          }
        }

        if (!containingTextNodeBounds) {
          // The browser's bidi runs don't have to line up with the RTL ranges
          // the pattern above can detect (bidi controls, misdecoded binary
          // bytes), so the point can fall in none of the fragments. Fall back
          // to the whole node and let the word split below narrow it down.
          containingText = textContent;
          containingTextNodeBounds = [0, textContent.length - 1];
        }

        let clientRects = clientRectsForTextNode(
          containingTextNode,
          containingTextNodeBounds[0],
          containingTextNodeBounds[1],
        );
        if (clientRects.length > 1) {
          // We've still got a bidirectional fragment somehow. Split the whole
          // thing into individual words. This is a more aggressive way to
          // ensure unidirectionality within a text.
          let words = containingText.split(/\b/);
          let textNodeStart = containingTextNodeBounds[0];
          let wordStart = 0;
          let found = false;
          let targetClientRects;
          for (let word of words) {
            let boundaries = [textNodeStart + wordStart, textNodeStart + wordStart + word.length];
            let clientRects = Array.from(
              clientRectsForTextNode(containingTextNode, boundaries[0], boundaries[1]),
            );
            if (
              clientRects.some((r) => targetClientLeft >= r.left && targetClientLeft <= r.right)
            ) {
              found = true;
              targetClientRects = clientRects;
              containingTextNodeBounds = boundaries;
              // `boundaries` indexes the text node; `containingText` is the
              // fragment, which starts at `textNodeStart`.
              containingText = containingText.substring(wordStart, wordStart + word.length);
              break;
            }
            wordStart += word.length;
          }
          // At this point, if we can't find one — or if we can't isolate it to
          // a single contiguous `DOMRect` — then we should give up.
          if (!found || targetClientRects.length > 1) {
            console.error(
              `Error: could not find a valid cursor position for coordinates: (${left}, ${top}) within the editor.`,
            );
            // Declare defeat and fall back to the 0th column.
            return Point(row, 0);
          }
        }
      }

      if (!containingTextNodeBounds) {
        console.error(
          `Error: could not find a valid cursor position for coordinates: (${left}, ${top}) within the editor.`,
        );
        // Declare defeat and fall back to the 0th column.
        return Point(row, 0);
      }

      let mode = hasRtlText(containingText) ? "rtl" : "ltr";

      characterIndex = -1;
      {
        let low = containingTextNodeBounds[0];
        let high = containingTextNodeBounds[1];
        while (low <= high) {
          let charIndex = low + ((high - low) >> 1);
          const nextCharIndex = isPairedCharacter(containingTextNode.textContent, charIndex)
            ? charIndex + 2
            : charIndex + 1;

          const rangeRect = clientRectForRange(containingTextNode, charIndex, nextCharIndex);

          if (
            (mode === "ltr" && targetClientLeft < rangeRect.left) ||
            (mode === "rtl" && targetClientLeft > rangeRect.right)
          ) {
            high = charIndex - 1;
            characterIndex = Math.max(0, charIndex - 1);
          } else if (
            (mode === "ltr" && targetClientLeft > rangeRect.right) ||
            (mode === "rtl" && targetClientLeft < rangeRect.left)
          ) {
            low = nextCharIndex;
            characterIndex = Math.min(containingTextNode.textContent.length, nextCharIndex);
          } else {
            let mid = (rangeRect.left + rangeRect.right) / 2;
            if (
              (mode === "ltr" && targetClientLeft <= mid) ||
              (mode === "rtl" && targetClientLeft >= mid)
            ) {
              characterIndex = charIndex;
            } else {
              characterIndex = nextCharIndex;
            }
            break;
          }
        }
        let textNodeStartColumn = 0;
        for (let i = 0; i < containingTextNodeIndex; i++) {
          textNodeStartColumn += textNodes[i].length;
        }
        const column = textNodeStartColumn + characterIndex;
        return Point(row, startColumn + column);
      }
    }
  }

  // Called by the model just before the display layer resets its screen-row
  // geometry. Records where the viewport is anchored (in buffer coordinates)
  // while the old geometry is still fully populated and queryable, so the next
  // update can put the same content back under the viewport after re-wrapping.
  willResetDisplayLayer() {
    if (this.pendingAutoscroll) return;
    // A copy's inherited anchor hasn't been applied yet; there is no viewport
    // state worth capturing, and the pending anchor is restored later anyway.
    if (this.pendingScrollAnchor) return;
    // A single reflow can reset the display layer more than once (e.g.
    // updateModelSoftWrapColumn relays the width twice around a scrollbar
    // measurement). Only capture on the first reset of a cycle so the anchor
    // reflects the settled pre-reflow geometry rather than a half-reset,
    // not-yet-restored intermediate state.
    if (this.pendingReflowScrollAnchor) return;
    // While a freshly copied editor's layout is still settling, re-apply its
    // exact source anchor across each reflow instead of re-capturing (which
    // would drift with the transient width and placeholder height).
    const anchor = this.settlingScrollAnchor || this.captureScrollAnchor();
    this.pendingReflowScrollAnchor = anchor;
    return anchor;
  }

  didResetDisplayLayer() {
    this.resetBlockProjection();
    // Defer the restore: the reset just cleared the spatial index, so scroll
    // geometry is not yet trustworthy here. flushPendingReflowScrollAnchor
    // re-applies the anchor on the next update, once the visible rows have been
    // repopulated. Restoring synchronously here would read a bogus
    // getMaxScrollTop (the un-indexed layer reports its unwrapped height) and
    // snap a past-end viewport to the wrong place.
    this.scheduleUpdate();
  }

  get pendingReflowScrollAnchor() {
    return this.reflowScrollAnchor;
  }

  set pendingReflowScrollAnchor(anchor) {
    if (this.reflowScrollAnchor === anchor) return;
    this.reflowScrollAnchorTracker?.dispose();
    this.reflowScrollAnchor = anchor;
    // Keep the anchor object stable for callers that cancel it by identity.
    // Inherited anchors can pin a pixel offset while a pane settles.
    this.reflowScrollAnchorTracker =
      anchor?.type === "row" && anchor !== this.settlingScrollAnchor
        ? this.props.model
            .getBuffer()
            .trackTransactionPosition(Point.fromObject(anchor.bufferPosition))
        : null;
  }

  getPendingReflowScrollAnchor() {
    const anchor = this.pendingReflowScrollAnchor;
    const position = this.reflowScrollAnchorTracker?.position;
    return position && position !== anchor.bufferPosition
      ? { ...anchor, bufferPosition: position }
      : anchor;
  }

  getScrollAnchorForState() {
    return (
      this.pendingScrollAnchor ?? this.getPendingReflowScrollAnchor() ?? this.captureScrollAnchor()
    );
  }

  flushPendingReflowScrollAnchor() {
    if (!this.pendingReflowScrollAnchor || !this.hasInitialMeasurements) return false;
    const anchor = this.getPendingReflowScrollAnchor();
    this.pendingReflowScrollAnchor = null;
    return this.restoreScrollAnchor(anchor);
  }

  captureEditScrollAnchor(insertionPoint, { anchorTextBoundary = true } = {}) {
    if (
      !this.hasInitialMeasurements ||
      this.pendingScrollAnchor ||
      this.pendingReflowScrollAnchor ||
      this.pendingAutoscroll ||
      (insertionPoint && this.focused)
    )
      return null;
    const scrollTop = this.scrollTop;
    const row = this.rowForPixelPosition(scrollTop);
    const bufferPosition = this.props.model.displayLayer.bufferPositionForPreviousScreenPosition(
      Point(row, 0),
      { indexedOnly: true },
    );
    if (!bufferPosition || (insertionPoint && !insertionPoint.isEqual(bufferPosition))) return null;
    const rowEdge = this.rowEdgeForPixelPosition(row, scrollTop, { anchorTextBoundary });
    return {
      type: "row",
      bufferPosition,
      rowEdge,
      offset: this.pixelPositionForRowEdge(row, rowEdge) - scrollTop,
      scrollIntentVersion: this.scrollIntentVersion,
    };
  }

  refreshMountedHighlighting(changes) {
    // Scrolling can expose rows before their colors arrive. Repaint their
    // scopes without changing the current viewport or its decorations.
    if (!this.attached || !this.visible || !this.hasInitialMeasurements) return;
    for (const tile of this.lineTileComponentsById.values()) {
      const { tileStartRow, tileEndRow } = tile.props;
      if (
        !changes.some(
          ({ newRange }) => newRange.start.row < tileEndRow && newRange.end.row > tileStartRow,
        )
      )
        continue;
      const screenLines = this.screenLinesForRendering(tileStartRow, tileEndRow);
      tile.update({ ...tile.props, measuredContent: false, screenLines });
      for (let row = tileStartRow; row < tileEndRow; row++)
        this.renderedScreenLines[row - this.renderedScreenLinesStartRow] =
          screenLines[row - tileStartRow];
    }
    this.updateShapingBoundaries();
  }

  didChangeFoldability(rows) {
    // Fold controls are gutter state, not a syntax repaint. Keep cached screen
    // lines and text DOM intact.
    if (this.lineNumbersToRender.bufferRows.some((row) => rows.has(row))) this.scheduleUpdate();
  }

  didChangeDisplayLayer(changes) {
    if (changes.some((change) => change.origin !== "highlight")) this.rowGeometryVersion++;
    if (changes.length && changes.every((change) => change.origin === "highlight")) {
      if (this.props.model.getBuffer().getLanguageMode().asynchronousSyntax)
        this.refreshMountedHighlighting(changes);
      // Prepared colors do not change row geometry. Offscreen prefetch only
      // invalidates the display cache; it must not rebuild the visible editor
      // or interrupt the scroll-only path on every worker packet.
      if (
        this.mountedTileStartRow == null ||
        changes.some(
          ({ newRange }) =>
            newRange.start.row < this.mountedTileEndRow &&
            newRange.end.row > this.mountedTileStartRow,
        )
      ) {
        this.scheduleUpdate();
      }
      return;
    }
    // An edit means the settling window is over (and the anchor's buffer
    // position may no longer point at the same content); resume normal
    // capture-on-reflow behavior.
    if (changes.length > 0) this.settlingScrollAnchor = null;
    const editAnchor = changes.editScrollAnchor;
    const restoreEditAnchor =
      editAnchor && editAnchor.scrollIntentVersion === this.scrollIntentVersion;
    if (restoreEditAnchor && (!this.visible || this.blockProjectionPending))
      this.pendingReflowScrollAnchor = editAnchor;
    if (editAnchor !== undefined && !editAnchor?.passiveInsertion) {
      // Automatic wrap changes replace the coordinate space itself. Rebuild
      // the block index and restore the translated buffer point instead of
      // applying a screen-row difference across the two projections.
      this.resetBlockProjection();
      this.derivedDimensionsCache = {};
      if (restoreEditAnchor && this.visible && !this.blockProjectionPending) {
        this.pendingReflowScrollAnchor = null;
        this.restoreScrollAnchor(editAnchor);
      }
      this.scheduleUpdate();
      return;
    }
    // Screen-row changes entirely above the viewport shift every visible row by
    // the same amount. Compensate scrollTop by that delta so the visible
    // content stays put. This keeps unfocused split editors on the same buffer
    // stable while another editor inserts or removes lines above their
    // viewport. The focused editor's own edits are usually at (or below) its
    // cursor, so they don't trigger compensation and native behavior is kept.
    // The model already has its new height. Reading getScrollTop here would
    // clamp the old offset before we can translate it through the edits.
    const scrollTop = this.scrollTop;
    const firstVisibleRow = this.hasInitialMeasurements
      ? this.rowForPixelPosition(scrollTop)
      : null;
    const hasBlocks =
      firstVisibleRow !== null && !this.blockProjectionPending && !this.lineTopIndex.isEmpty();
    const rowEdge = hasBlocks
      ? this.rowEdgeForPixelPosition(firstVisibleRow, scrollTop, { anchorTextBoundary: true })
      : undefined;
    const previousTop = hasBlocks ? this.pixelPositionForRowEdge(firstVisibleRow, rowEdge) : 0;
    let screenRowDelta = 0;

    for (let i = 0; i < changes.length; i++) {
      const { oldRange, newRange } = changes[i];
      if (firstVisibleRow !== null && oldRange.start.row < firstVisibleRow) {
        const oldRows = oldRange.end.row - oldRange.start.row;
        const newRows = newRange.end.row - newRange.start.row;
        // All old ranges refer to the viewport before the transaction. A
        // deletion below it can have a new start above it after earlier edits.
        // Display changes include the following unchanged row. Map that
        // suffix by the row delta, clamping a deleted top row to the start.
        screenRowDelta += Math.max(newRows - oldRows, oldRange.start.row - firstVisibleRow);
      }
      this.spliceLineTopIndex(
        newRange.start.row,
        oldRange.end.row - oldRange.start.row,
        newRange.end.row - newRange.start.row,
      );
    }

    if (editAnchor) {
      if (restoreEditAnchor && this.visible && !this.blockProjectionPending)
        this.restoreScrollAnchor(editAnchor);
    } else if (hasBlocks) {
      const currentTop = this.pixelPositionForRowEdge(firstVisibleRow + screenRowDelta, rowEdge);
      if (currentTop !== previousTop) this.setScrollTop(scrollTop + currentTop - previousTop);
    } else if (screenRowDelta !== 0) {
      const lineHeight = this.getLineHeight();
      if (lineHeight) this.setScrollTop(scrollTop + screenRowDelta * lineHeight);
    }

    this.scheduleUpdate();
  }

  /**
   * Pins the viewport to a block decoration for the duration of a gesture that
   * resizes it, and returns a Disposable that ends the pin.
   *
   * A block decoration whose height changes displaces everything after it, and
   * the measure pass answers that by holding the anchor captured below still —
   * the cursor's row, or the viewport midpoint. Both are the right answer for
   * content that resized itself: a plot finishing its layout should not shove
   * the line you are reading around. Neither is the right answer for a hand on
   * a resize handle. The decoration is then the one thing on screen that must
   * not move, and anchoring anywhere else moves it: pinning a row below it
   * slides the whole decoration by whatever the drag just added, so the handle
   * climbs out from under the pointer at exactly twice the speed it is dragged.
   *
   * The row the decoration is attached to is what gets anchored, and its offset
   * is measured before that row's blocks — which is the decoration's own top
   * edge for a `before` decoration, and above the line it follows for an `after`
   * one. Either way the top edge holds still and the decoration grows downward,
   * which is what a hand on the bottom-right corner is asking for.
   *
   * @private
   *
   * @param {Decoration} decoration a block decoration being interactively sized
   * @returns {Disposable}
   */
  pinScrollAnchorToBlockDecoration(decoration) {
    this.scrollAnchorBlockDecoration = decoration;
    return new Disposable(() => {
      // Only if it is still ours: a second gesture that started before this one
      // was disposed owns the pin, and must not have it taken away.
      if (this.scrollAnchorBlockDecoration === decoration) {
        this.scrollAnchorBlockDecoration = null;
      }
    });
  }

  // Records a viewport anchor in buffer coordinates that survives a soft-wrap
  // reflow. A block decoration pinned by a resize gesture wins outright; failing
  // that the last cursor is anchored whenever it is on-screen, regardless of how
  // the viewport last moved; otherwise the row at the vertical midpoint of the
  // viewport is anchored. With `anchorTop` — the block-geometry path — the
  // cursor never decides and the first (partially) visible row is anchored
  // instead of the midpoint. The row edge distinguishes text from the blocks
  // around it so rewrapping or remeasurement can restore the same pixel offset.
  captureScrollAnchor({ anchorTop = false } = {}) {
    if (!this.hasInitialMeasurements) return null;

    const { model } = this.props;
    const scrollTop = this.getScrollTop();
    const preserveScrollExtent = this.preservedScrollTop > 0;
    anchorTop ||= preserveScrollExtent;

    let screenRow = null;
    let bufferPosition = null;
    let rowEdge;

    const pinned = this.scrollAnchorBlockDecoration;
    if (pinned && !pinned.isDestroyed()) {
      const marker = pinned.getMarker();
      if (marker.isValid()) {
        bufferPosition = marker.getStartBufferPosition();
        screenRow = model.screenPositionForBufferPosition(bufferPosition).row;
      }
    }

    if (screenRow === null && !anchorTop) {
      const cursorRow = model.getCursorScreenPosition().row;
      const cursorTop = this.pixelPositionAfterBlocksForRow(cursorRow);
      if (
        cursorTop < scrollTop + this.getContentViewportHeight() &&
        cursorTop + this.getLineHeight() > scrollTop
      ) {
        screenRow = cursorRow;
        // A caret at the unadorned viewport edge shares the origin with a
        // block that may be measured in this reflow. Keep that block visible.
        rowEdge =
          cursorTop === scrollTop
            ? this.rowEdgeForPixelPosition(cursorRow, cursorTop)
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
        : scrollTop + this.getContentViewportHeight() / 2;
      // The block path never takes the bottom anchor: scrollPastEnd caps the
      // scroll three lines above the content bottom, so a first visible row
      // always exists, and anchoring it lets a block at the end grow into the
      // past-end gap instead of scrolling the text up to preserve the gap.
      if (!anchorTop && referencePixel > this.getContentHeight()) {
        // Scrolled more than half a screen past the end (scrollPastEnd): anchor
        // the distance from the maximum scroll so the empty past-end gap below
        // the content keeps its size. This is relative to the scroll extent
        // rather than a buffer position, so it survives a reflow that wraps to a
        // different height (where a content-relative anchor drifts, since the
        // content height is only approximate for the unrendered rows).
        return {
          type: "bottom",
          bottomOffset: Math.max(0, this.getMaxScrollTop() - scrollTop),
        };
      }
      screenRow = this.rowForPixelPosition(referencePixel);
      rowEdge = this.rowEdgeForPixelPosition(screenRow, referencePixel);
    }

    if (bufferPosition === null) {
      bufferPosition = model.bufferPositionForScreenPosition(Point(screenRow, 0));
    }
    const rowPixel = this.pixelPositionForRowEdge(screenRow, rowEdge);
    const anchor = {
      type: "row",
      bufferPosition,
      offset: rowPixel - scrollTop,
    };
    if (rowEdge) anchor.rowEdge = rowEdge;
    if (preserveScrollExtent) anchor.preserveScrollExtent = true;
    return anchor;
  }

  pixelPositionForRowEdge(row, edge) {
    if (edge === "text-start") return this.pixelPositionAfterBlocksForRow(row);
    if (edge === "text-end") return this.pixelPositionAfterBlocksForRow(row) + this.getLineHeight();
    return this.pixelPositionBeforeBlocksForRow(row);
  }

  rowEdgeForPixelPosition(row, pixel, { anchorTextBoundary = false } = {}) {
    const textTop = this.pixelPositionAfterBlocksForRow(row);
    if (pixel < textTop) return;
    if (pixel >= textTop + this.getLineHeight() && this.heightForBlockDecorationsAfterRow(row) > 0)
      return "text-end";
    // At an unadorned row boundary a newly inserted block should be visible.
    if (anchorTextBoundary || pixel > this.pixelPositionBeforeBlocksForRow(row))
      return "text-start";
  }

  // Queue an externally supplied buffer-based anchor for restoration once the
  // editor's current layout has been measured. It stays authoritative through
  // the reflows of a newly attached or resized pane, just like an anchor
  // inherited by TextEditor::copy.
  setScrollAnchor(anchor) {
    this.takeOverScroll();
    this.pendingScrollAnchor = anchor;
    this.scheduleUpdate();
  }

  // Returns whether the scroll position changed.
  restoreScrollAnchor(anchor) {
    if (!anchor || !this.hasInitialMeasurements) return false;

    let changed;
    if (anchor.type === "bottom") {
      // Populate the spatial index through the end of the buffer so
      // getMaxScrollTop reflects the real wrapped height rather than the
      // approximation derived from the rows indexed so far. A bottom anchor
      // means the viewport is at the very end, so this work is needed to
      // render there anyway.
      const { model } = this.props;
      model.screenPositionForBufferPosition(model.getBuffer().getEndPosition());
      this.derivedDimensionsCache = {};
      const target = this.getMaxScrollTop() - anchor.bottomOffset;
      changed = this.setScrollTop(target);
      return changed;
    }

    const screenPosition = this.props.model.screenPositionForBufferPosition(anchor.bufferPosition);
    let target = this.pixelPositionForRowEdge(screenPosition.row, anchor.rowEdge) - anchor.offset;
    if (anchor.preserveScrollExtent) {
      target = Math.min(target, this.getContentHeight());
      this.preservedScrollTop = Math.max(0, target);
      this.derivedDimensionsCache = {};
    }
    changed = this.setScrollTop(target);
    return changed;
  }

  // Keep the first visible content through the edit and its publication.
  preserveScrollPosition(callback) {
    const { model } = this.props;
    if (!this.hasInitialMeasurements || model.getAutoHeight() || model.isMini()) return callback();

    const buffer = model.getBuffer();
    const source = buffer.getTextSnapshot();
    const revision = buffer.getTextRevision();
    const scrollIntentVersion = this.scrollIntentVersion;
    const displayLayer = model.displayLayer;
    const pendingChanges = displayLayer.hasPendingChanges();
    const scrollTop = pendingChanges ? this.scrollTop : this.getScrollTop();
    const row = this.rowForPixelPosition(scrollTop);
    const rowEdge = this.rowEdgeForPixelPosition(row, scrollTop, { anchorTextBoundary: true });
    const offset = this.pixelPositionForRowEdge(row, rowEdge) - scrollTop;
    const screenPosition = Point(row, 0);
    const bufferPosition = pendingChanges
      ? displayLayer.bufferPositionForPreviousScreenPosition(screenPosition)
      : model.bufferPositionForScreenPosition(screenPosition);
    const tracker = buffer.trackTransactionPosition(bufferPosition);
    const restore = () => {
      const currentPosition = tracker.position;
      tracker.dispose();
      if (
        !model.isDestroyed() &&
        this.props.model === model &&
        this.scrollIntentVersion === scrollIntentVersion &&
        currentPosition
      ) {
        // Keep enough scroll extent at EOF even when rows below disappear.
        this.restoreScrollAnchor({
          type: "row",
          bufferPosition: currentPosition,
          rowEdge,
          offset,
          preserveScrollExtent: true,
        });
        this.scheduleUpdate();
      }
    };
    const finish = (changed) => {
      if (!changed || this.pendingEditScrollRestoration === buffer) {
        tracker.dispose();
        return;
      }
      if (
        buffer.deferTransactionCompletion((committed) => {
          if (this.pendingEditScrollRestoration === buffer)
            this.pendingEditScrollRestoration = null;
          if (committed) restore();
          else tracker.dispose();
        })
      ) {
        // Keep the first anchor across multiple operations in the same edit.
        // Each subsequent splice already moves that marker through the buffer.
        this.pendingEditScrollRestoration = buffer;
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
  }

  // Runs a synchronous spatial-index mutation while preserving the editor's
  // current visual anchor. Explicit cursor autoscroll remains authoritative:
  // pending autoscroll is applied later in the same update after block
  // decoration measurements have settled.
  withScrollAnchor(callback) {
    if (this.props.model.isDestroyed()) return callback();
    if (this.shouldDeferBlockProjection()) {
      if (!this.blockProjectionPending) {
        this.pendingReflowScrollAnchor ??= this.captureEditScrollAnchor(null, {
          anchorTextBoundary: false,
        });
        this.blockProjectionPending = true;
      }
      return callback();
    }

    // Block geometry changed in place — content resized itself underneath the
    // user, no gesture of theirs caused it — so the top edge of the viewport
    // is what holds still, never the cursor: which row a stale caret happens
    // to sit on must not decide where the viewport lands.
    const anchor = this.captureScrollAnchor({ anchorTop: true });
    try {
      return callback();
    } finally {
      this.restoreScrollAnchor(anchor);
    }
  }

  didChangeSelectionRange(event) {
    const { model } = this.props;

    if (this.getPlatform() === "linux") {
      // Buffer edits move selections to follow their text; they are not a new
      // selection gesture and must not replace the user's PRIMARY clipboard.
      if (event?.textChanged || event?.origin === "reload") return;

      if (this.selectionClipboardImmediateId) {
        clearImmediate(this.selectionClipboardImmediateId);
        this.selectionClipboardImmediateId = null;
      }

      // Match getSelectedText's last-selection contract. Cancel an older
      // pending gesture even when the new selection cannot be copied cheaply.
      const range = model.getSelectedBufferRange();
      const buffer = model.getBuffer();
      const length =
        buffer.characterIndexForPosition(range.end) - buffer.characterIndexForPosition(range.start);
      if (length === 0 || length > MAX_SELECTION_CLIPBOARD_LENGTH) return;

      // Capture the selection gesture's text now. A reload can arrive before
      // the deferred write without changing what the user selected.
      const selectedText = model.getSelectedText();

      this.selectionClipboardImmediateId = setImmediate(() => {
        this.selectionClipboardImmediateId = null;

        if (model.isDestroyed()) return;

        if (selectedText) {
          // Fire and forget: a selection change must not wait for a
          // main-process round trip while the user is dragging.
          const didWrite = model.constructor.clipboard.writeSelectionText(selectedText);
          if (isPromise(didWrite)) didWrite.catch(() => {});
        }
      });
    }
  }

  observeBlockDecorations() {
    const { model } = this.props;
    const decorations = model.getDecorations().filter((decoration) => decoration.isType("block"));
    for (let i = 0; i < decorations.length; i++) {
      this.addBlockDecoration(decorations[i]);
    }
  }

  bindBlockDecorationLifetime() {
    const owner = { model: this.props.model, retired: false };
    this.blockDecorationOwner = owner;
    owner.lifetime = owner.model.onDidDestroy(() => {
      if (this.blockDecorationOwner === owner) this.destroyBlockDecorations();
    });
    this.blockDecorationLifetime = owner.lifetime;
  }

  ownsBlockDecoration(decoration, state) {
    return (
      !state.owner.retired &&
      this.blockDecorationOwner === state.owner &&
      this.props.model === state.owner.model &&
      this.blockDecorationStates.get(decoration) === state
    );
  }

  addBlockDecoration(decoration) {
    const owner = this.blockDecorationOwner;
    if (
      !owner ||
      owner.retired ||
      decoration.decorationManager.editor !== owner.model ||
      this.props.model.isDestroyed() ||
      this.blockDecorationStates.has(decoration) ||
      decoration.isDestroyed()
    )
      return;
    const marker = decoration.getMarker();
    const state = { owner, element: null, after: false, subscriptions: new CompositeDisposable() };
    this.blockDecorationStates.set(decoration, state);
    const owns = () => this.ownsBlockDecoration(decoration, state);
    state.subscriptions.add(
      marker.bufferMarker.onDidChange(({ textChanged }) => {
        if (!owns()) return;
        const active = marker.isValid() && decoration.isType("block");
        if (Boolean(state.element) !== active) {
          this.updateBlockDecoration(decoration, state);
        } else if (state.element && !textChanged) {
          this.withScrollAnchor(() => {
            if (
              !this.blockProjectionPending &&
              owns() &&
              state.element &&
              marker.isValid() &&
              decoration.isType("block")
            ) {
              this.lineTopIndex.moveBlock(decoration, marker.getHeadScreenPosition().row);
            }
          });
          this.scheduleUpdate();
        }
      }),
      decoration.onDidChangeProperties(() => {
        if (owns()) this.updateBlockDecoration(decoration, state);
      }),
      decoration.onDidDestroy(() => this.removeBlockDecoration(decoration, state)),
    );
    this.updateBlockDecoration(decoration, state);
  }

  updateBlockDecoration(decoration, state) {
    const marker = decoration.getMarker();
    const properties = decoration.getProperties();
    const active = marker.isValid() && decoration.isType("block");
    const element = active ? TextEditor.viewForItem(properties.item) : null;
    const after = properties.position === "after";
    if (
      !this.ownsBlockDecoration(decoration, state) ||
      decoration.isDestroyed() ||
      decoration.getProperties() !== properties ||
      active !== (marker.isValid() && decoration.isType("block"))
    )
      return;
    if (element === state.element && (!element || after === state.after)) return;
    const height =
      element === state.element ? (this.heightsByBlockDecoration.get(decoration) ?? 0) : 0;
    const row =
      element && !this.shouldDeferBlockProjection() ? marker.getHeadScreenPosition().row : null;
    if (
      !this.ownsBlockDecoration(decoration, state) ||
      decoration.isDestroyed() ||
      decoration.getProperties() !== properties ||
      active !== (marker.isValid() && decoration.isType("block"))
    )
      return;

    this.withScrollAnchor(() => {
      this.removeBlockDecorationGeometry(decoration, state);
      // Item resolution and selection attributes can invoke package elements.
      // A nested property change or retirement owns the resulting state.
      if (
        !this.ownsBlockDecoration(decoration, state) ||
        decoration.isDestroyed() ||
        !marker.isValid() ||
        !decoration.isType("block") ||
        decoration.getProperties() !== properties ||
        state.element ||
        !element
      )
        return;
      state.element = element;
      state.after = after;
      if (row !== null && !this.blockProjectionPending)
        this.lineTopIndex.insertBlock(decoration, row, height, after);
      this.heightsByBlockDecoration.set(decoration, height);
      this.blockDecorationsToMeasure.add(decoration);
      this.blockDecorationsByElement.set(element, decoration);
      this.blockDecorationElements.add(element);
      this.blockDecorationResizeObserver.observe(element);
    });
    this.scheduleUpdate();
  }

  removeBlockDecorationGeometry(decoration, state) {
    const element = state.element;
    if (!element) return;
    state.element = null;
    state.after = false;
    this.blockDecorationsToMeasure.delete(decoration);
    this.heightsByBlockDecoration.delete(decoration);
    this.blockDecorationsByElement.delete(element);
    this.blockDecorationResizeObserver.unobserve(element);
    this.blockDecorationElements.delete(element);
    if (this.lineTopIndex.hasBlock(decoration)) this.lineTopIndex.removeBlock(decoration);
    element.removeAttribute("data-block-decoration-selected");
  }

  removeBlockDecoration(decoration, state = this.blockDecorationStates.get(decoration)) {
    if (!state || this.blockDecorationStates.get(decoration) !== state) return;
    this.blockDecorationStates.delete(decoration);
    state.subscriptions.dispose();
    this.withScrollAnchor(() => this.removeBlockDecorationGeometry(decoration, state));
    this.scheduleUpdate();
  }

  destroyBlockDecorations() {
    const owner = this.blockDecorationOwner;
    if (!owner || owner.retired) return;
    owner.retired = true;
    this.blockDecorationOwner = null;
    this.blockDecorationLifetime = null;
    owner.lifetime.dispose();
    for (const [decoration, state] of [...this.blockDecorationStates]) {
      if (state.owner === owner) this.removeBlockDecoration(decoration, state);
    }
    if (!this.blockDecorationOwner) {
      this.blockProjectionPending = false;
      this.blockDecorationResizeObserver.disconnect();
    }
  }

  didResizeBlockDecorations(entries) {
    // Auto-height blocks still size their parent outside the viewport. The
    // observer must preserve that geometry when asynchronous content grows.
    if (!this.visible && !this.canMeasureOffscreenAutoHeight()) return;

    for (let i = 0; i < entries.length; i++) {
      const { target, contentRect } = entries[i];
      const decoration = this.blockDecorationsByElement.get(target);
      if (this.blockDecorationStates.get(decoration)?.element !== target) continue;
      const previousHeight = this.heightsByBlockDecoration.get(decoration);
      if (this.element.contains(target) && contentRect.height !== previousHeight) {
        this.invalidateBlockDecorationDimensions(decoration);
      }
    }
  }

  invalidateBlockDecorationDimensions(decoration) {
    this.blockDecorationsToMeasure.add(decoration);
    this.scheduleUpdate();
  }

  shouldDeferBlockProjection() {
    return this.blockProjectionPending || (!this.visible && !this.canMeasureOffscreenAutoHeight());
  }

  resetBlockProjection() {
    if (this.shouldDeferBlockProjection()) {
      this.blockProjectionPending ||= !this.lineTopIndex.isEmpty();
    } else {
      this.spliceLineTopIndex(0, Infinity, Infinity);
    }
  }

  flushBlockProjection() {
    if (!this.blockProjectionPending) return;
    this.blockProjectionPending = false;
    this.lineTopIndex.clearBlocks();
    for (const [decoration, state] of this.blockDecorationStates) {
      const marker = decoration.getMarker();
      if (!state.element || !marker.isValid()) continue;
      this.lineTopIndex.insertBlock(
        decoration,
        marker.getHeadScreenPosition().row,
        this.heightsByBlockDecoration.get(decoration),
        state.after,
      );
    }
    this.derivedDimensionsCache = {};
  }

  spliceLineTopIndex(startRow, oldExtent, newExtent) {
    if (this.blockProjectionPending) return;
    const invalidatedBlockDecorations = this.lineTopIndex.splice(startRow, oldExtent, newExtent);
    invalidatedBlockDecorations.forEach((decoration) => {
      const newPosition = decoration.getMarker().getHeadScreenPosition();
      this.lineTopIndex.moveBlock(decoration, newPosition.row);
    });
  }

  // An editor sized from its own content in both directions has no size until
  // it has measured itself, so its first measurement cannot be gated on
  // having one — it would wait for a size only the measurement can produce.
  // Being in the document is the whole test until then; every later call
  // answers from the size, which by that point is real.
  isVisible() {
    const { model } = this.props;
    if (!this.hasInitialMeasurements && model.getAutoWidth() && model.getAutoHeight()) {
      return this.element.isConnected;
    }
    return this.element.offsetWidth > 0 || this.element.offsetHeight > 0;
  }

  getWindowInnerHeight() {
    return this.window.innerHeight;
  }

  getWindowInnerWidth() {
    return this.window.innerWidth;
  }

  getLineHeight() {
    return this.measurements.lineHeight;
  }

  getBaseCharacterWidth() {
    return this.measurements.baseCharacterWidth;
  }

  getLongestLineWidth() {
    return this.measurements.longestLineWidth;
  }

  getClientContainerHeight() {
    return this.measurements.clientContainerHeight;
  }

  getClientContainerWidth() {
    return this.measurements.clientContainerWidth;
  }

  getScrollContainerWidth() {
    if (this.props.model.getAutoWidth()) {
      // Mirrors updateClientContainerElement: the container grows by the
      // scrollbar's width only when a vertical scrollbar can appear.
      const scrollbarWidth = this.canScrollVertically() ? this.getVerticalScrollbarWidth() : 0;
      return this.getAutoSizedContentWidth() + scrollbarWidth;
    } else {
      return this.getClientContainerWidth() - this.getGutterContainerWidth();
    }
  }

  getScrollContainerHeight() {
    if (this.props.model.getAutoHeight()) {
      // Mirrors updateClientContainerElement: the container grows by the
      // scrollbar's height only when a horizontal scrollbar can appear.
      const scrollbarHeight = this.canScrollHorizontally()
        ? this.getHorizontalScrollbarHeight()
        : 0;
      return this.getAutoSizedContentHeight() + scrollbarHeight;
    } else {
      return this.getClientContainerHeight();
    }
  }

  getScrollContainerClientWidth() {
    if (this.getScrollbarLayout() === "gutter") {
      if (this.props.model.getAutoWidth()) return this.getAutoSizedContentWidth();
      return Math.max(0, this.getScrollContainerWidth() - this.getVerticalScrollbarWidth());
    }
    return this.getScrollContainerWidth();
  }

  getScrollContainerClientHeight() {
    if (this.getScrollbarLayout() === "gutter") {
      if (this.props.model.getAutoHeight()) return this.getAutoSizedContentHeight();
      const inset = this.canScrollHorizontally() ? this.getHorizontalScrollbarHeight() : 0;
      return Math.max(0, this.getScrollContainerHeight() - inset);
    }
    return this.getScrollContainerHeight();
  }

  getContentViewportWidth() {
    if (this.getScrollbarLayout() === "gutter") return this.getScrollContainerClientWidth();
    if (this.props.model.getAutoWidth()) return this.getAutoSizedContentWidth();
    return Math.max(0, this.getScrollContainerClientWidth() - this.getVerticalScrollbarWidth());
  }

  getContentViewportHeight() {
    if (this.getScrollbarLayout() === "gutter") return this.getScrollContainerClientHeight();
    if (this.props.model.getAutoHeight()) return this.getAutoSizedContentHeight();
    const inset = this.canScrollHorizontally() ? this.getHorizontalScrollbarHeight() : 0;
    return Math.max(0, this.getScrollContainerClientHeight() - inset);
  }

  canScrollVertically() {
    const { model } = this.props;
    if ((model.isMini() || model.getAutoHeight()) && !model.usesBoundedAutoSize()) return false;
    // Compare against getScrollHeight(), not getContentHeight(), so the
    // scroll-past-end padding counts as scrollable area. Otherwise a file
    // shorter than the viewport with scrollPastEnd enabled is scrollable
    // (getMaxScrollTop > 0) yet the scrollbar thumb stays hidden.
    return this.getScrollHeight() > this.getScrollContainerClientHeight();
  }

  canScrollHorizontally() {
    const { model } = this.props;
    if ((model.isMini() || model.getAutoWidth()) && !model.usesBoundedAutoSize()) return false;
    if (this.softWrapFitsViewport()) return false;
    return this.getContentWidth() > this.getContentViewportWidth();
  }

  softWrapFitsViewport() {
    return (
      this.props.model.isSoftWrapped() &&
      this.props.model.getSoftWrapColumn() <=
        Math.max(1, this.getScrollContainerClientWidthInBaseCharacters())
    );
  }

  getAutoSizedContentHeight() {
    const height = this.getContentHeight();
    return this.props.model.usesBoundedAutoSize()
      ? Math.min(height, Math.max(this.getLineHeight(), Math.min(400, this.window.innerHeight / 2)))
      : height;
  }

  getAutoSizedContentWidth() {
    const width = this.getContentWidth();
    return this.props.model.usesBoundedAutoSize()
      ? Math.min(width, Math.max(1, Math.min(1024, this.window.innerWidth)))
      : width;
  }

  getPhysicalScrollHeight() {
    return physicalExtent(this.getScrollHeight(), this.renderOriginTop || 0);
  }

  getPhysicalScrollWidth() {
    return physicalExtent(this.getScrollWidth(), this.renderOriginLeft || 0);
  }

  getScrollEndInset() {
    return this.getScrollbarLayout() === "overlay" && this.canScrollHorizontally()
      ? this.getHorizontalScrollbarHeight()
      : 0;
  }

  getScrollHeight() {
    const endInset = this.getScrollEndInset();
    let scrollHeight;
    if (this.props.model.getScrollPastEnd()) {
      scrollHeight =
        this.getContentHeight() +
        Math.max(
          3 * this.getLineHeight(),
          this.getContentViewportHeight() - 3 * this.getLineHeight(),
        ) +
        endInset;
    } else if (this.props.model.getAutoHeight()) {
      scrollHeight = this.getContentHeight() + endInset;
    } else {
      scrollHeight = Math.max(
        this.getContentHeight() + endInset,
        this.getScrollContainerClientHeight(),
      );
    }
    if (this.preservedScrollTop > 0 && !this.props.model.getAutoHeight()) {
      // getMaxScrollTop rounds to whole pixels; its limit must not round below
      // the exact fractional position being preserved.
      const preservedHeight =
        Math.ceil(this.preservedScrollTop) + this.getScrollContainerClientHeight();
      if (scrollHeight >= preservedHeight) this.preservedScrollTop = 0;
      else scrollHeight = preservedHeight;
    }
    return scrollHeight;
  }

  getScrollWidth() {
    const { model } = this.props;

    // Auto-width has no external client width to wrap against: the client is
    // defined by the rendered content itself. Give it precedence over soft
    // wrap and keep the two width getters independent.
    if (model.getAutoWidth()) {
      const inset =
        this.getScrollbarLayout() === "overlay" && this.canScrollVertically()
          ? this.getVerticalScrollbarWidth()
          : 0;
      return this.getContentWidth() + inset;
    } else if (this.softWrapFitsViewport()) {
      return this.getScrollContainerClientWidth();
    } else {
      const inset = this.getScrollbarLayout() === "overlay" ? this.getVerticalScrollbarWidth() : 0;
      return Math.max(this.getContentWidth() + inset, this.getScrollContainerClientWidth());
    }
  }

  getContentHeight() {
    return this.pixelPositionAfterBlocksForRow(this.props.model.getApproximateScreenLineCount());
  }

  getContentWidth() {
    return Math.ceil(this.getLongestLineWidth() + this.getBaseCharacterWidth());
  }

  getScrollContainerClientWidthInBaseCharacters() {
    return Math.floor(this.getContentViewportWidth() / this.getBaseCharacterWidth());
  }

  getGutterContainerWidth() {
    return this.measurements.gutterContainerWidth;
  }

  getLineNumberGutterWidth() {
    return this.measurements.lineNumberGutterWidth;
  }

  getVerticalScrollbarWidth() {
    return this.measurements.verticalScrollbarWidth;
  }

  getHorizontalScrollbarHeight() {
    return this.measurements.horizontalScrollbarHeight;
  }

  getRowsPerTile() {
    return this.props.rowsPerTile || DEFAULT_ROWS_PER_TILE;
  }

  tileStartRowForRow(row) {
    return row - (row % this.getRowsPerTile());
  }

  getRenderedStartRow() {
    if (this.derivedDimensionsCache.renderedStartRow == null) {
      this.derivedDimensionsCache.renderedStartRow = this.tileStartRowForRow(
        this.getFirstVisibleRow(),
      );
    }

    return this.derivedDimensionsCache.renderedStartRow;
  }

  getRenderedEndRow() {
    if (this.derivedDimensionsCache.renderedEndRow == null) {
      this.derivedDimensionsCache.renderedEndRow = Math.min(
        this.props.model.getApproximateScreenLineCount(),
        this.getRenderedStartRow() + this.getVisibleTileCount() * this.getRowsPerTile(),
      );
    }

    return this.derivedDimensionsCache.renderedEndRow;
  }

  getRenderedRowCount() {
    if (this.derivedDimensionsCache.renderedRowCount == null) {
      this.derivedDimensionsCache.renderedRowCount = Math.max(
        0,
        this.getRenderedEndRow() - this.getRenderedStartRow(),
      );
    }

    return this.derivedDimensionsCache.renderedRowCount;
  }

  getRenderedTileCount() {
    if (this.derivedDimensionsCache.renderedTileCount == null) {
      this.derivedDimensionsCache.renderedTileCount = Math.ceil(
        this.getRenderedRowCount() / this.getRowsPerTile(),
      );
    }

    return this.derivedDimensionsCache.renderedTileCount;
  }

  getFirstVisibleRow() {
    if (this.derivedDimensionsCache.firstVisibleRow == null) {
      this.derivedDimensionsCache.firstVisibleRow = this.rowForPixelPosition(this.getScrollTop());
    }

    return this.derivedDimensionsCache.firstVisibleRow;
  }

  getLastVisibleRow() {
    if (this.derivedDimensionsCache.lastVisibleRow == null) {
      this.derivedDimensionsCache.lastVisibleRow = Math.min(
        this.props.model.getApproximateScreenLineCount() - 1,
        this.rowForPixelPosition(this.getScrollBottom()),
      );
    }

    return this.derivedDimensionsCache.lastVisibleRow;
  }

  // We may render more tiles than needed if some contain block decorations,
  // but keeping this calculation simple ensures the number of tiles remains
  // fixed for a given editor height, which eliminates situations where a
  // tile is repeatedly added and removed during scrolling in certain
  // combinations of editor height and line height.
  getVisibleTileCount() {
    if (this.derivedDimensionsCache.visibleTileCount == null) {
      const editorHeightInTiles =
        this.getScrollContainerHeight() / this.getLineHeight() / this.getRowsPerTile();
      this.derivedDimensionsCache.visibleTileCount = Math.ceil(editorHeightInTiles) + 1;
    }
    return this.derivedDimensionsCache.visibleTileCount;
  }

  getFirstVisibleColumn() {
    return Math.floor(this.getScrollLeft() / this.getBaseCharacterWidth());
  }

  getScrollTop() {
    const scrollTop = Math.min(this.getMaxScrollTop(), this.scrollTop);
    // Text observers may read the new bounds before the display layer has
    // published its changes. Keep the old position for row compensation.
    if (scrollTop !== this.scrollTop && !this.props.model.displayLayer.hasPendingChanges()) {
      this.scrollTop = scrollTop;
    }
    return scrollTop;
  }

  setScrollTop(scrollTop) {
    if (Number.isNaN(scrollTop) || scrollTop == null) return false;

    // The stored position is exact; only outputs quantize (the content
    // transform and the gutter each snap to the physical grid themselves).
    // Rounding the state was a feedback loop: the scroll anchor restores an
    // exact fractional target, the store quantized it, and the next capture
    // adopted the moved position as its baseline — and since block heights
    // repeat, the targets hit the same rounding ties every pass, so every
    // deterministic tie rule leaked in one direction and a long run-all
    // walked the viewport a quarter screen, half a pixel per measure pass.
    scrollTop = Math.max(0, Math.min(this.getMaxScrollTop(), scrollTop));
    // Consume the temporary EOF space as the viewport moves upward. Once it
    // is gone, scrolling down cannot bring the old empty gap back.
    this.preservedScrollTop = Math.min(this.preservedScrollTop, scrollTop);
    if (scrollTop !== this.scrollTop) {
      // Include every animation frame and scrollbar drag, not only wheel
      // events: a native tree destructor can outlast an entire scroll frame.
      idleDisposals.didInteract();
      // A scroll that doesn't originate from the animator's own frame means
      // something else took over the viewport; stop the glide where it is.
      if (
        this.scrollAnimator &&
        this.scrollAnimator.isAnimating() &&
        !this.scrollAnimator.applyingFrame
      ) {
        this.scrollAnimator.cancel();
      }
      this.derivedDimensionsCache = {};
      this.scrollTopPending = true;
      this.scrollTop = scrollTop;
      this.element.emitter.emit("did-change-scroll-top", scrollTop);
      return true;
    } else {
      return false;
    }
  }

  getMaxScrollTop() {
    return Math.round(Math.max(0, this.getScrollHeight() - this.getScrollContainerClientHeight()));
  }

  getScrollBottom() {
    return this.getScrollTop() + this.getScrollContainerClientHeight();
  }

  setScrollBottom(scrollBottom) {
    return this.setScrollTop(scrollBottom - this.getScrollContainerClientHeight());
  }

  getScrollLeft() {
    return this.scrollLeft;
  }

  setScrollLeft(scrollLeft) {
    if (Number.isNaN(scrollLeft) || scrollLeft == null) return false;

    // Exact for the same reason as setScrollTop; outputs quantize.
    scrollLeft = Math.max(0, Math.min(this.getMaxScrollLeft(), scrollLeft));
    if (scrollLeft !== this.scrollLeft) {
      idleDisposals.didInteract();
      // A scroll that doesn't originate from the animator's own frame means
      // something else took over the viewport; stop the glide where it is.
      if (
        this.scrollAnimator &&
        this.scrollAnimator.isAnimating() &&
        !this.scrollAnimator.applyingFrame
      ) {
        this.scrollAnimator.cancel();
      }
      this.scrollLeftPending = true;
      this.scrollLeft = scrollLeft;
      this.element.emitter.emit("did-change-scroll-left", scrollLeft);
      return true;
    } else {
      return false;
    }
  }

  getMaxScrollLeft() {
    return Math.round(Math.max(0, this.getScrollWidth() - this.getScrollContainerClientWidth()));
  }

  getScrollRight() {
    return this.getScrollLeft() + this.getScrollContainerClientWidth();
  }

  setScrollRight(scrollRight) {
    return this.setScrollLeft(scrollRight - this.getScrollContainerClientWidth());
  }

  setScrollTopRow(scrollTopRow, scheduleUpdate = true) {
    if (this.hasInitialMeasurements) {
      const didScroll = this.setScrollTop(this.pixelPositionBeforeBlocksForRow(scrollTopRow));
      if (didScroll && scheduleUpdate) {
        this.scheduleUpdate();
      }
      return didScroll;
    } else {
      this.pendingScrollTopRow = scrollTopRow;
      return false;
    }
  }

  getScrollTopRow() {
    if (this.hasInitialMeasurements) {
      return this.rowForPixelPosition(this.getScrollTop());
    } else {
      return this.pendingScrollTopRow || 0;
    }
  }

  setScrollLeftColumn(scrollLeftColumn, scheduleUpdate = true) {
    if (this.hasInitialMeasurements && this.getLongestLineWidth() != null) {
      const didScroll = this.setScrollLeft(scrollLeftColumn * this.getBaseCharacterWidth());
      if (didScroll && scheduleUpdate) {
        this.scheduleUpdate();
      }
      return didScroll;
    } else {
      this.pendingScrollLeftColumn = scrollLeftColumn;
      return false;
    }
  }

  getScrollLeftColumn() {
    if (this.hasInitialMeasurements && this.getLongestLineWidth() != null) {
      return Math.round(this.getScrollLeft() / this.getBaseCharacterWidth());
    } else {
      return this.pendingScrollLeftColumn || 0;
    }
  }

  // Ensure the spatial index is populated with rows that are currently visible
  populateVisibleRowRange(renderedStartRow) {
    const { model } = this.props;
    const previousScreenLineCount = model.getApproximateScreenLineCount();

    const renderedEndRow = renderedStartRow + this.getVisibleTileCount() * this.getRowsPerTile();
    this.props.model.displayLayer.populateSpatialIndexIfNeeded(Infinity, renderedEndRow);

    // If the approximate screen line count changes, previously-cached derived
    // dimensions could now be out of date.
    if (model.getApproximateScreenLineCount() !== previousScreenLineCount) {
      this.derivedDimensionsCache = {};
    }
  }

  populateVisibleTiles() {
    const startRow = this.getRenderedStartRow();
    const endRow = this.getRenderedEndRow();
    const freeTileIds = [];
    for (let i = 0; i < this.renderedTileStartRows.length; i++) {
      const tileStartRow = this.renderedTileStartRows[i];
      if (tileStartRow < startRow || tileStartRow >= endRow) {
        const tileId = this.idsByTileStartRow.get(tileStartRow);
        freeTileIds.push(tileId);
        this.idsByTileStartRow.delete(tileStartRow);
      }
    }

    const rowsPerTile = this.getRowsPerTile();
    this.renderedTileStartRows.length = this.getRenderedTileCount();
    for (
      let tileStartRow = startRow, i = 0;
      tileStartRow < endRow;
      tileStartRow = tileStartRow + rowsPerTile, i++
    ) {
      this.renderedTileStartRows[i] = tileStartRow;
      if (!this.idsByTileStartRow.has(tileStartRow)) {
        if (freeTileIds.length > 0) {
          this.idsByTileStartRow.set(tileStartRow, freeTileIds.shift());
        } else {
          this.idsByTileStartRow.set(tileStartRow, this.nextTileId++);
        }
      }
    }

    this.renderedTileStartRows.sort(
      (a, b) => this.idsByTileStartRow.get(a) - this.idsByTileStartRow.get(b),
    );
  }

  getNextUpdatePromise() {
    if (!this.nextUpdatePromise) {
      this.nextUpdatePromise = new Promise((resolve) => {
        this.resolveNextUpdatePromise = () => {
          this.nextUpdatePromise = null;
          this.resolveNextUpdatePromise = null;
          resolve();
        };
      });
    }
    return this.nextUpdatePromise;
  }

  setInputEnabled(inputEnabled) {
    this.props.model.update({ keyboardInputEnabled: inputEnabled });
  }

  isInputEnabled() {
    return !this.props.model.isReadOnly() && this.props.model.isKeyboardInputEnabled();
  }

  getHiddenInput() {
    return this.refs.cursorsAndInput.refs.hiddenInput;
  }

  getPlatform() {
    return this.props.platform || process.platform;
  }

  getChromeVersion() {
    return this.props.chromeVersion || parseInt(process.versions.chrome);
  }
};

const measurementRanges = new WeakMap();
function measurementRange(node) {
  const ownerDocument = node?.ownerDocument ?? globalThis.document;
  let range = measurementRanges.get(ownerDocument);
  if (!range) {
    range = ownerDocument.createRange();
    measurementRanges.set(ownerDocument, range);
  }
  return range;
}
function clientRectForRange(textNode, startIndex, endIndex) {
  const rangeForMeasurement = measurementRange(textNode);
  rangeForMeasurement.setStart(textNode, startIndex);
  rangeForMeasurement.setEnd(textNode, endIndex);
  return rangeForMeasurement.getBoundingClientRect();
}

function clientRectsForRange(textNode, startIndex, endIndex) {
  const rangeForMeasurement = measurementRange(textNode);
  rangeForMeasurement.setStart(textNode, startIndex);
  rangeForMeasurement.setEnd(textNode, endIndex);
  return rangeForMeasurement.getClientRects();
}

function clientRectsForTextNode(textNode, startIndex = null, endIndex = null) {
  const rangeForMeasurement = measurementRange(textNode);
  if (startIndex === null) {
    rangeForMeasurement.setStartBefore(textNode);
  } else {
    rangeForMeasurement.setStart(textNode, startIndex);
  }
  if (endIndex === null) {
    rangeForMeasurement.setEndAfter(textNode);
  } else {
    rangeForMeasurement.setEnd(textNode, endIndex);
  }
  return rangeForMeasurement.getClientRects();
}

function boundingClientRectForTextNodes(textNodes) {
  const rangeForMeasurement = measurementRange(textNodes[0]);
  rangeForMeasurement.setStartBefore(textNodes[0]);
  rangeForMeasurement.setEndAfter(textNodes[textNodes.length - 1]);
  return rangeForMeasurement.getBoundingClientRect();
}

// Given the `TextNodes` that make up a screen line and a starting and ending
// column on that screen line, returns the `DOMRect`s that make up that
// range.
function clientRectsForTextNodes(textNodes, startColumn, endColumn) {
  const rangeForMeasurement = measurementRange(textNodes[0]);
  let [startTextNode, startOffset] = textNodeAndOffsetForColumn(textNodes, startColumn);
  let [endTextNode, endOffset] = textNodeAndOffsetForColumn(textNodes, endColumn);

  if (
    startTextNode === undefined ||
    endTextNode === undefined ||
    startOffset === undefined ||
    endOffset === undefined
  ) {
    return [];
  }

  rangeForMeasurement.setStart(startTextNode, startOffset);
  rangeForMeasurement.setEnd(endTextNode, endOffset);
  return consolidateClientRects(rangeForMeasurement.getClientRects());
}

// Returns whether two `DOMRect`s overlap. `epsilon` widens the comparison so
// rects separated by a sub-pixel seam still count; fonts with fractional
// glyph advances (common on Windows) produce adjacent inline boxes whose
// edges don't line up exactly.
function rectsOverlap(rectA, rectB, epsilon = 0) {
  if (rectA.right + epsilon < rectB.left) return false;
  if (rectA.left > rectB.right + epsilon) return false;
  if (rectA.top > rectB.bottom) return false;
  if (rectA.bottom < rectB.top) return false;
  return true;
}

function mergeOverlappingRects(rectA, rectB) {
  let x = Math.min(rectA.x, rectB.x);
  let y = Math.min(rectA.top, rectB.top);
  let left = Math.min(rectA.left, rectB.left);
  let right = Math.max(rectA.right, rectB.right);
  let width = right - left;
  let top = Math.min(rectA.top, rectB.top);
  let bottom = Math.max(rectA.bottom, rectB.bottom);
  let height = bottom - top;

  return { x, y, left, right, width, top, bottom, height };
}

// Given any number of `DOMRect`s that might overlap, consolidate them into
// a discrete number of `DOMRect`s that do not overlap. Rects within a pixel
// of one another are treated as contiguous so sub-pixel seams between inline
// boxes don't split a highlight; genuinely separate runs (e.g. RTL segments)
// sit much further apart.
function consolidateClientRects(clientRects) {
  let results = [];
  for (let i = 0; i < clientRects.length; i++) {
    let rect = clientRects[i];
    let previousRect = results[results.length - 1];
    if (previousRect && rectsOverlap(previousRect, rect, 1)) {
      results[results.length - 1] = mergeOverlappingRects(previousRect, rect);
    } else {
      results.push(rect);
    }
  }
  return results;
}

// Given the `TextNode`s that make up a line and a column offset, returns the
// correct `TextNode` and its internal offset suitable for bringing into
// `Range::setStart` or `Range::setEnd`.
function textNodeAndOffsetForColumn(textNodes, column) {
  let prev = 0;
  if (column === 0) return [textNodes[0], 0];

  for (let node of textNodes) {
    if (prev + node.length >= column) {
      return [node, column - prev];
    }
    // Not in this text node.
    prev += node.length;
  }
  return [undefined, undefined];
}

// Reverses the logic above; given a text node and an offset (and a collection
// of text nodes for a given line), figures out the correct column.
function columnForTextNodeAndOffset(activeTextNode, offset, allTextNodes) {
  if (allTextNodes.length === 1 && activeTextNode === allTextNodes[0]) return offset;

  let delta = 0;
  for (let i = 0; i < allTextNodes.length; i++) {
    if (allTextNodes[i] === activeTextNode) {
      return delta + offset;
    }
    delta += allTextNodes[i].length;
  }
  return -1;
}

// Given two `DOMRect`s, returns a `DOMRect`ish object that adjusts the
// coordinates of the first to be relative to the second.
function rectRelativeToOrigin(rect, origin) {
  return {
    left: rect.left - origin.left,
    top: rect.top - origin.top,
    width: rect.width,
    height: rect.height,
    bottom: rect.bottom - origin.top,
    right: rect.right - origin.left,
  };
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

function debounce(fn, wait) {
  let timestamp, timeout;

  function later() {
    const last = Date.now() - timestamp;
    if (last < wait && last >= 0) {
      timeout = setTimeout(later, wait - last);
    } else {
      timeout = null;
      fn();
    }
  }

  const debounced = function () {
    timestamp = Date.now();
    if (!timeout) timeout = setTimeout(later, wait);
  };
  debounced.cancel = function () {
    clearTimeout(timeout);
    timeout = null;
  };
  return debounced;
}
