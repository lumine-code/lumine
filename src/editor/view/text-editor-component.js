const updateCycle = require("./rendering/update-cycle");
const screenLines = require("./rendering/screen-lines");
const decorationProjection = require("./rendering/decoration-projection");
const blockDecorations = require("./measurement/block-decorations");
const dimensions = require("./measurement/dimensions");
const clipboardEvents = require("./input/clipboard-events");
const textInput = require("./input/text-input");
const scrollAnchors = require("./scrolling/scroll-anchors");
const autoscrollOperations = require("./scrolling/autoscroll");
const decorationLayout = require("./overlays/decoration-layout");
const {
  measureHorizontalPositionsOnLine,
  screenPositionForPixelPosition,
} = require("./measurement/line-measurement");
const {
  allowMiddleClickScroll,
  didMouseDownOnContent,
  didMouseDownOnLineNumberGutter,
  handleMouseDragUntilMouseUp,
  autoscrollOnMouseDrag,
} = require("./input/mouse-selection");
const { syncLineTiles } = require("./rendering/line-tiles");
const { prepareModelUpdate, finishModelUpdate } = require("./rendering/model-update");
const debounce = require("../../base/debounce");
const Range = require("../../text/range");
const LineTopIndex = require("./measurement/line-top-index");
const TextEditor = require("../text-editor");
const PendingScrollAnchor = require("../state/pending-scroll-anchor");
const ScrollAnimator = require("../../ui/scroll/scroll-animator");
const WheelInput = require("../../ui/scroll/wheel-input");
const KeyboardScroll = require("../../ui/scroll/keyboard-scroll");
const { originForOffset, physicalExtent } = require("./scrolling/scroll-coordinate-space");
const inputActivity = require("../../ui/input-activity");
const NativeScroll = require("./scrolling/native-scroll");
const observeScrollPreferences = require("./scrolling/scroll-preferences");
const { idleDisposals } = require("../../base/idle-disposal-queue");
const NodePool = require("./rendering/node-pool");
const EditorScrollbarComponent = require("./scrolling/scrollbar-component");
const { ScrollbarActivity, scrollbarPresentation } = require("../../ui/scroll/overlay-scrollbar");
const GutterContainerComponent = require("./rendering/gutter-container-component");
const CursorsAndInputComponent = require("./input/cursors-and-input-component");
const HighlightsComponent = require("./overlays/highlights-component");
const { onDidEndLayoutResize, isMoveResizeDeferred } = require("../../ui/layout-resize");
const {
  roundToPhysicalPixelBoundary,
  ceilToPhysicalPixelBoundary,
  UPDATE_MODE_NORMAL,
  UPDATE_MODE_SCROLL_TILES,
} = require("./component-helpers");
const DEFAULT_ROWS_PER_TILE = 6;
const NORMAL_WIDTH_CHARACTER = "x";
const DOUBLE_WIDTH_CHARACTER = "我";
const HALF_WIDTH_CHARACTER = "ﾊ";
const KOREAN_CHARACTER = "세";
const CURSOR_BLINK_RESUME_DELAY = 500;
const CURSOR_BLINK_PERIOD = 800;

module.exports = class TextEditorComponent {
  get document() {
    return this.element?.ownerDocument ?? globalThis.document;
  }

  get window() {
    return this.document.defaultView;
  }
  static setScheduler(newScheduler) {
    updateCycle.setScheduler(newScheduler);
  }

  static getScheduler() {
    return updateCycle.getScheduler();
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

  static createForModel(model) {
    const element = document.createElement("lumine-text-editor");
    return new TextEditorComponent({
      model,
      element,
      updatedSynchronously: element.updatedSynchronously,
      initialScrollTopRow: model.initialScrollTopRow,
      initialScrollLeftColumn: model.initialScrollLeftColumn,
    });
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

    this.element = props.element ?? document.createElement("lumine-text-editor");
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
    this.scheduledRender = null;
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
    this.pendingScrollAnchorState = this.props.model.takeInitialScrollAnchor();
    this.tabIndex =
      this.props.element && this.props.element.tabIndex ? this.props.element.tabIndex : -1;

    this.measuredContent = false;
    this.scrollAnimator = new ScrollAnimator(this);
    this.wheelInput = new WheelInput();
    this.keyboardScroll = new KeyboardScroll(this);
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
      this.stopDragging?.();
      if (this.props.model !== previousProps.model) return;
      textInput.cancelComposition(this);
      if (this.props.model !== previousProps.model) return;
      this.endScrollbarDrags();
      this.keyboardScroll.blur();
      if (this.props.model !== previousProps.model) return;
      // Scroll-end observers can replace the editor themselves. Retire
      // motion in the old coordinate space before transferring ownership.
      this.scrollAnimator.cancel();
      if (this.props.model !== previousProps.model) return;
      this.disableNativeScroll(true);
      if (this.props.model !== previousProps.model) return;
      this.destroyBlockDecorations();
      // A nested same-model update is a no-op. Only a real replacement with
      // fresh ownership supersedes the model change currently being applied.
      if (this.props.model !== previousProps.model || this.blockDecorationOwner) return;
      this.takeOverScroll();
      updateCycle.cancelOffscreenSyntax(this);
      updateCycle.cancelScheduledRender(this);
      this.preparingOffscreenLines = false;
      previousProps.model.component = null;
      previousProps.model.setVisible(false);
      if (this.props.model !== previousProps.model || this.blockDecorationOwner) return;
      props.model.component = this;
      this.props = props;
      // A replacement model starts a new coordinate space, even if the
      // element stays visible and will not receive another didShow.
      this.scrollTop = this.scrollLeft = 0;
      this.scrollTopPending = this.scrollLeftPending = true;
      this.derivedDimensionsCache = {};
      this.pendingScrollTopRow = props.model.initialScrollTopRow;
      this.pendingScrollLeftColumn = props.model.initialScrollLeftColumn;
      this.pendingScrollAnchorState = props.model.takeInitialScrollAnchor();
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
      if (this.props.model !== props.model) return;
      if (this.visible && (this.pendingScrollTopRow > 0 || this.pendingScrollLeftColumn > 0)) {
        this.updateSync();
        if (this.props.model !== props.model) return;
        this.flushPendingLogicalScrollPosition();
        if (this.props.model !== props.model) return;
      }
      this.element.emitter.emit("did-change-model", previousProps.model);
    } else {
      this.props = props;
    }
    this.scheduleUpdate();
  }

  prepareModelUpdate(params) {
    return prepareModelUpdate(this, params);
  }

  cancelModelReset({ anchor }) {
    if (anchor && this.pendingReflowScrollAnchor === anchor) this.pendingReflowScrollAnchor = null;
  }

  finishModelUpdate(previous) {
    return finishModelUpdate(this, previous);
  }

  didChangeReadOnly(value) {
    this.nativeScroll?.clearRecentTiles();
    this.element.toggleAttribute("readonly", Boolean(value));
    this.scheduleUpdate();
  }

  didChangeGrammar(grammar) {
    this.nativeScroll?.clearRecentTiles();
    const scope = grammar?.scopeName;
    if (scope) this.element.dataset.grammar = scope.replace(/\./g, " ");
    else delete this.element.dataset.grammar;
    this.scheduleUpdate();
  }

  releaseModel(model) {
    if (this.props.model === model && this.element.component === this)
      this.element.component = null;
  }

  getScrollIntent() {
    return { version: this.scrollIntentVersion, pendingReveal: this.pendingAutoscroll != null };
  }

  getRenderedBufferRanges() {
    if (!this.attached || !this.visible || !this.hasInitialMeasurements) return [];
    return this.props.model.displayLayer
      .highlightingWindows(this.getRenderedStartRow(), this.getRenderedEndRow(), {
        columnsForRow: (row, length) => this.viewportWindowRange(row, length),
      })
      .map(({ start, end }) => new Range(start, end));
  }

  pixelPositionForScreenPosition({ row, column }) {
    if (
      this.preparingOffscreenLines ||
      this.nativeScroll?.direct ||
      this.nativeScroll?.shapingPending
    )
      this.updateShapingBoundaries();
    this.flushBlockProjection();
    const pending = this.hasPendingRowChanges();
    let left = pending ? undefined : this.pixelLeftForRowAndColumn(row, column);
    if (left == null) {
      // Measure the requested column in the same pass that consumes the edit.
      this.requestHorizontalMeasurement(row, column, pending);
      this.updateSync();
      left = this.pixelLeftForRowAndColumn(row, column);
    }
    return { top: this.pixelPositionAfterBlocksForRow(row), left };
  }

  scheduleUpdate(nextUpdateOnlyBlinksCursors) {
    return updateCycle.scheduleUpdate(this, nextUpdateOnlyBlinksCursors);
  }

  updateSync(options) {
    return updateCycle.updateSync(this, options);
  }

  get pendingScheduledUpdates() {
    return this.scheduledRender ? 1 : 0;
  }

  prepareOffscreenLines() {
    return updateCycle.prepareOffscreenLines(this);
  }

  canMeasureOffscreenAutoHeight() {
    return (
      this.attached && this.props.model.getAutoHeight() && this.element.getClientRects().length > 0
    );
  }

  updateOffscreenAutoHeightLayout() {
    return updateCycle.updateOffscreenAutoHeightLayout(this);
  }

  updateScrollAnimationFrame({ horizontal, vertical }) {
    if (this.extendSelectionOnScroll) {
      const model = this.props.model;
      this.extendSelectionOnScroll();
      if (this.props.model !== model || model.isDestroyed() || !this.attached || !this.visible)
        return false;
    }
    return this.renderScrollFrame(horizontal, vertical);
  }

  // Edge drags have already extended the selection. Share the position-only
  // path without processing that pointer again as an incoming wheel event.
  // Moving the head or changing a decoration schedules a normal render.
  renderScrollFrame(horizontal, vertical) {
    // Keyboard navigation, edge drags and scrollbar thumbs can move the
    // editor without a wheel event. A native tail can outlive that event.
    inputActivity.noteScroll(this.window);
    if (!this.canUpdateForScrollOnly(horizontal, vertical)) {
      this.updateSync({ updateMode: UPDATE_MODE_NORMAL });
      return false;
    }
    if (!this.mountedTilesCoverViewport()) {
      this.updateSync({ updateMode: UPDATE_MODE_SCROLL_TILES });
      return false;
    }

    this.nativeScroll?.syncPosition();
    this.updateContentScrollTransform();
    if (this.keyboardScroll.pin) this.refs.cursorsAndInput.positionPin(this.renderedScrollTop);
    if (vertical) {
      this.refs.gutterContainer.updateScrollTop(this.nativeScroll?.origin ?? this.getScrollTop());
      this.refs.verticalScrollbar.updateScrollPosition(this.getScrollTop());
      this.scrollTopPending = false;
    }
    if (horizontal) {
      this.refs.horizontalScrollbar.updateScrollPosition(this.getScrollLeft());
      this.scrollLeftPending = false;
    }
    this.updateOverlayPositions();
    this.emitVisibleLineLayout();
    return true;
  }

  canUpdateScrollPositionOnly(horizontal, vertical) {
    return this.canUpdateForScrollOnly(horizontal, vertical) && this.mountedTilesCoverViewport();
  }

  mountedTilesCoverViewport() {
    return (
      !this.nativeScroll?.refill &&
      this.getRenderedStartRow() === this.mountedTileStartRow &&
      this.getFirstVisibleRow() >= this.mountedTileStartRow &&
      this.getLastVisibleRow() < this.mountedTileEndRow
    );
  }

  // A smooth-scroll frame may recycle the mounted row tiles only when scrolling
  // is the sole pending editor change. If anything else needs attention, the
  // normal update path must refresh every retained tile as well.
  canUpdateForScrollOnly(horizontal, vertical) {
    if (
      !this.attached ||
      !this.visible ||
      this.suppressUpdates ||
      this.props.model.isDestroyed() ||
      !this.hasInitialMeasurements ||
      !this.measuredContent ||
      originForOffset(this.nativeScroll?.base ?? this.getScrollTop()) !==
        (this.renderOriginTop || 0) ||
      originForOffset(this.getScrollLeft()) !== (this.renderOriginLeft || 0) ||
      (horizontal && this.renderedScreenLines.some((line) => line.startScreenColumn != null)) ||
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
    return blockDecorations.measureBlockDecorations(this);
  }

  updateSyncBeforeMeasuringContent(updateMode) {
    return updateCycle.updateSyncBeforeMeasuringContent(this, updateMode);
  }

  measureContentDuringUpdateSync(autoscroll, updateMode) {
    return updateCycle.measureContentDuringUpdateSync(this, autoscroll, updateMode);
  }

  queueMountedShapingUpdates() {
    this.nativeScroll?.clearRecentTiles();
    return updateCycle.queueMountedShapingUpdates(this);
  }

  queueShapingForRootClassChange() {
    return updateCycle.queueShapingForRootClassChange(this);
  }

  updateShapingBoundaries() {
    return updateCycle.updateShapingBoundaries(this);
  }

  updateSyncAfterMeasuringContent(updateMode) {
    return updateCycle.updateSyncAfterMeasuringContent(this, updateMode);
  }

  emitVisibleLineLayout() {
    return updateCycle.emitVisibleLineLayout(this);
  }

  emitScrollGeometryChange() {
    return updateCycle.emitScrollGeometryChange(this);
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
    // NativeScroll switches this to a passive listener for ordinary gestures.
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
    // The client box clips both text and gutters. NativeScroll can promote
    // it to the common scrollport once document geometry is known.
    style.overflow = "clip";
    style.backgroundColor = "inherit";
    this.refs.clientContainer = clientContainer;
    this.element.appendChild(clientContainer);

    const scrollContainer = this.document.createElement("div");
    scrollContainer.className = "scroll-view";
    style = scrollContainer.style;
    style.position = "absolute";
    style.contain = "strict";
    // This box clips even when the shared client container scrolls. A second
    // offset here would shear text away from the gutter during input focus.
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
    this.pendingPaneReveal?.();
    this.nativeScroll?.prepare();
    this.renderOriginTop = originForOffset(this.nativeScroll?.base ?? this.getScrollTop());
    this.renderOriginLeft = originForOffset(this.getScrollLeft());
    this.syncScrollbars(true);
    this.updateRootElement();
    this.updateClientContainerElement();
    this.syncGutterContainer(updateMode);
    this.updateScrollContainerElement();
    this.updateContentElement();
    this.updateLineTilesElement();
    this.highlightsComponent.update(this.buildHighlightsProps());
    this.syncLineTiles(updateMode);
    if (this.keyboardScroll.pin) {
      const row = this.props.model.getLastCursor().getScreenRow();
      this.refs.cursorsAndInput.movePinToLine(this.lineComponentForRow(row));
    }
    if (this.measuredContent) {
      this.refs.cursorsAndInput.update(this.buildCursorsAndInputProps());
      if (this.keyboardScroll.pin) this.refs.cursorsAndInput.positionPin(this.renderedScrollTop);
    }
    this.updateBlockDecorationMeasurementArea();
    this.syncScrollbars();
    this.nativeScroll?.sync();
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
        scrollTop: this.nativeScroll?.origin ?? this.getScrollTop(),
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
        gutterContainerComponent.element.addEventListener("mousedown", (event) => {
          if (event.button === 1 && !event.defaultPrevented) allowMiddleClickScroll(this, event);
        });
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

  pixelScrollTop(top = this.getScrollTop()) {
    const scale = this.window.devicePixelRatio;
    const sample = this.nativeScroll?.lastPaintedTop;
    return sample?.logical === top && sample.scale === scale
      ? sample.pixel
      : roundToPhysicalPixelBoundary(top, scale);
  }

  pixelScrollLeft(left = this.getScrollLeft()) {
    const scale = this.window.devicePixelRatio;
    const sample = this.nativeScroll?.lastPaintedLeft;
    return sample?.logical === left && sample.scale === scale
      ? sample.pixel
      : roundToPhysicalPixelBoundary(left, scale);
  }

  updateContentScrollTransform() {
    if (this.hasInitialMeasurements) {
      const cache = this.contentCache;
      const scrollLeft = this.pixelScrollLeft();
      const scrollTop = this.pixelScrollTop();
      if (this.nativeScroll?.clipValue && scrollLeft !== this.renderedScrollLeft)
        this.nativeScroll.clearPaintWindow();
      const offset = this.nativeScroll?.origin ?? scrollTop;
      const transform = `translate(${(this.renderOriginLeft || 0) - scrollLeft}px, ${(this.renderOriginTop || 0) - offset}px)`;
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
      highlightDecorations: this.decorationsToRender.highlights,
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
      cursorsBlinking: this.cursorsBlinking,
      cursorsBlinkedOff: this.cursorsBlinkedOff,
      hiddenInputPosition: this.hiddenInputPosition,
      tabIndex: this.tabIndex,
    };
  }

  // Reconciles the children of the .lines container: the highlights layer,
  // one LinesTileComponent per rendered tile (keyed by tile id), off-screen
  // measurement lines (keyed by screen line id), the placeholder text, and
  // the cursors layer, in that DOM order.
  syncLineTiles(updateMode) {
    return syncLineTiles(this, updateMode);
  }

  updateBlockDecorationMeasurementArea() {
    const width = this.getScrollWidth() + "px";
    if (width !== this.lastBlockDecorationMeasurementAreaWidth) {
      this.refs.blockDecorationMeasurementArea.style.width = width;
      this.lastBlockDecorationMeasurementAreaWidth = width;
    }
  }

  // The rail pair always projects logical editor state, even if a native
  // scrollport uses a different physical range for wheel sensitivity.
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

  syncOverlayDecorations() {
    return decorationLayout.syncOverlayDecorations(this);
  }

  // Imperatively manipulate the class list of the root element to avoid
  // clearing classes assigned by package authors.
  updateClassList() {
    const { model } = this.props;

    const oldClassList = this.classList;
    const newClassList = ["editor"];
    if (this.focused || this.revealingFocus) newClassList.push("is-focused");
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
    return screenLines.queryScreenLinesToRender(this);
  }

  screenLinesForRendering(startRow, endRow, windows) {
    return screenLines.screenLinesForRendering(this, startRow, endRow, windows);
  }

  queryLongestLine() {
    return screenLines.queryLongestLine(this);
  }

  screenLineForRendering(row, preferredColumn) {
    return screenLines.screenLineForRendering(this, row, preferredColumn);
  }

  renderScreenLineWindow(row, range, highlightingOwner) {
    return screenLines.renderScreenLineWindow(this, row, range, highlightingOwner);
  }

  viewportWindowRange(row, length) {
    return screenLines.viewportWindowRange(this, row, length);
  }

  screenLineWindowRange(row, preferredColumn, length) {
    return screenLines.screenLineWindowRange(this, row, preferredColumn, length);
  }

  stabilizeHorizontalWindows() {
    return screenLines.stabilizeHorizontalWindows(this);
  }

  horizontalWindowMissesViewport() {
    return screenLines.horizontalWindowMissesViewport(this);
  }

  queryExtraScreenLinesToRender() {
    return screenLines.queryExtraScreenLinesToRender(this);
  }

  queryExtraLineDecorations(row) {
    return screenLines.queryExtraLineDecorations(this, row);
  }

  queryLineNumbersToRender() {
    return screenLines.queryLineNumbersToRender(this);
  }

  queryMaxLineNumberDigits() {
    return screenLines.queryMaxLineNumberDigits(this);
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
    return decorationProjection.queryDecorationsToRender(this);
  }

  getUnobservedDecorationScreenRanges(decorationsByMarker) {
    return decorationProjection.getUnobservedDecorationScreenRanges(this, decorationsByMarker);
  }

  addDecorationToRender(type, decoration, marker, screenRange, reversed) {
    return decorationProjection.addDecorationToRender(
      this,
      type,
      decoration,
      marker,
      screenRange,
      reversed,
    );
  }

  addLineDecorationToRender(type, decoration, screenRange, reversed, target) {
    return decorationProjection.addLineDecorationToRender(
      this,
      type,
      decoration,
      screenRange,
      reversed,
      target,
    );
  }

  addHighlightDecorationToMeasure(decoration, screenRange, key) {
    return decorationProjection.addHighlightDecorationToMeasure(this, decoration, screenRange, key);
  }

  addCursorDecorationToMeasure(decoration, marker, screenRange, reversed) {
    // An unfocused read-only example has no visible caret. Measuring its
    // endpoints would flush layout after every syntax repaint. Focus and
    // selection changes project their own decorations on the next update.
    const { model } = this.props;
    if (
      !this.focused &&
      model.isReadOnly() &&
      !model.isKeyboardInputEnabled() &&
      model.getAutoHeight() &&
      !decoration.class &&
      !decoration.style &&
      marker === model.getLastCursor().getMarker()
    )
      return;
    return decorationProjection.addCursorDecorationToMeasure(
      this,
      decoration,
      marker,
      screenRange,
      reversed,
    );
  }

  addOverlayDecorationToRender(decoration, marker) {
    return decorationProjection.addOverlayDecorationToRender(this, decoration, marker);
  }

  addCustomGutterDecorationToRender(decoration, screenRange) {
    return decorationProjection.addCustomGutterDecorationToRender(this, decoration, screenRange);
  }

  addBlockDecorationToRender(decoration, screenRange, reversed) {
    return decorationProjection.addBlockDecorationToRender(this, decoration, screenRange, reversed);
  }

  isBlockDecorationSelected(decoration, screenRow, lineLength) {
    return decorationProjection.isBlockDecorationSelected(this, decoration, screenRow, lineLength);
  }

  getBlockDecorationSelectionRanges() {
    return decorationProjection.getBlockDecorationSelectionRanges(this);
  }

  updateAbsolutePositionedDecorations(updateMode) {
    return decorationLayout.updateAbsolutePositionedDecorations(this, updateMode);
  }

  updateHighlightsToRender(updateMode) {
    return decorationLayout.updateHighlightsToRender(this, updateMode);
  }

  updateCursorsToRender() {
    return decorationLayout.updateCursorsToRender(this);
  }

  pixelLeftForCursorAnchor(screenLine, column) {
    return decorationLayout.pixelLeftForCursorAnchor(this, screenLine, column);
  }

  updateOverlaysToRender() {
    return decorationLayout.updateOverlaysToRender(this);
  }

  didResizeOverlay(resizedComponent) {
    return decorationLayout.didResizeOverlay(this, resizedComponent);
  }

  updateOverlayPositions(resizedComponent) {
    return decorationLayout.updateOverlayPositions(this, resizedComponent);
  }

  didAttach() {
    if (!this.attached) {
      this.attached = true;
      this.scrollPreferences = observeScrollPreferences(this);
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
    if (!isMoveResizeDeferred(this.element)) this.didResize();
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
    if (this.syntaxQueue) {
      updateCycle.cancelOffscreenSyntax(this);
      this.resolveNextUpdatePromise?.();
    }
    this.preparingOffscreenLines = false;
    const { model } = this.props;
    this.keyboardScroll.blur();
    if (model.isDestroyed()) this.takeOverScroll();
    this.disposeScrollbarActivity();
    if (this.attached) {
      this.scrollPreferences?.remove(this);
      this.scrollPreferences = null;
      this.scrollAnimator.cancel();
      this.endScrollbarDrags();
      this.highlightsComponent?.cancelFlashes();
      this.stopDragging?.();
      this.focused = false;
      if (this.softWrapDebounceTimer) {
        clearTimeout(this.softWrapDebounceTimer);
        this.softWrapDebounceTimer = null;
      }
      this.intersectionObserver.disconnect();
      this.rootClassObserver.disconnect();
      this.rootClassObserver = null;
      this.resizeVerificationScheduled = false;
      this.resumeResizeObservation = null;
      this.resizeObserver.disconnect();
      if (this.gutterContainerResizeObserver) this.gutterContainerResizeObserver.disconnect();
      if (this.layoutResizeSubscription) {
        this.layoutResizeSubscription.dispose();
        this.layoutResizeSubscription = null;
      }
      this.overlayComponents.forEach((component) => component.didDetach());

      this.didHide({ detaching: true });
      this.attached = false;
      this.constructor.attachedComponents.delete(this);
    }
    // A live pane can reattach, but a destroyed editor never renders another
    // frame to unlink its overlays, even if the pane was already detached.
    if (this.props.model === model && model.isDestroyed()) {
      this.decorationsToRender.overlays.length = 0;
      this.syncOverlayDecorations();
    }
  }

  // An evicted tab can still own the old viewport's rows. Reading the tab
  // strip or focusing the host would lay out all of them before we even
  // know the new pane height. Measure the fixed client box independently
  // and unlock its contents in the first render, before any text reads.
  preparePaneReveal() {
    const port = this.refs.clientContainer;
    if (
      this.visible ||
      !this.attached ||
      !this.nativeScrollFrame ||
      this.remeasureCharacterDimensions ||
      this.blockDecorationStates.size ||
      this.props.model.getAutoHeight() ||
      this.props.model.getAutoWidth() ||
      port.style.contentVisibility
    )
      return;
    port.style.contentVisibility = "hidden";
    const release = () => {
      if (this.pendingPaneReveal !== release) return;
      this.pendingPaneReveal = null;
      if (port.style.contentVisibility === "hidden") port.style.contentVisibility = "";
    };
    this.pendingPaneReveal = release;
    // Focus can stay in a different pane, or a listener may interrupt
    // activation. Never carry the temporary state into a paint.
    queueMicrotask(release);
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
        if (this.measureClientContainerWidth()) this.remeasureAllBlockDecorations = true;
        this.measureClientContainerHeight();
      }
      this.preparingOffscreenLines = false;
      this.visible = true;
      if (this.focused) {
        this.setInputActivity(true);
        this.debouncedResumeCursorBlinking();
      }
      this.props.model.setVisible(true);
      // Dispatched marker changes can add a widget while the model wakes.
      // Its dimensions and font probes are needed before the first render.
      if (this.blockDecorationStates.size || this.remeasureCharacterDimensions)
        this.pendingPaneReveal?.();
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

  isHiddenPaneItem() {
    return (
      (this.element.style.display === "none" ||
        this.element.hasAttribute("data-pane-layout-inactive")) &&
      this.element.parentElement?.classList.contains("item-views")
    );
  }

  didHide({ detaching = false } = {}) {
    // Reparenting every highlighted token when a tab returns forces another
    // layout during focus. Keep just the four wrappers while the pane hides
    // this document. The gesture, listeners and animations still end now.
    const retainFrame = !detaching && this.isHiddenPaneItem();
    // An end-of-scroll observer can synchronously ask for a fresh render.
    // It must see the hidden state before the old controller is released.
    const wasVisible = this.visible;
    this.visible = false;
    this.setInputActivity(false);
    this.stopCursorBlinking();
    this.debouncedResumeCursorBlinking.cancel();
    if (wasVisible || detaching || retainFrame) updateCycle.cancelScheduledRender(this);
    this.disableNativeScroll(retainFrame);
    this.endScrollbarDrags();
    this.stopDragging?.();
    this.keyboardScroll.blur();
    if (wasVisible && !this.visible) {
      this.props.model.setVisible(false);
      this.scrollAnimator.finish();
      if (!this.visible) this.element.emitter.emit("did-change-visibility", false);
    }
    this.updateScrollbarActivity();
    if (this.visible) return;
    const displayLayer = this.props.model.displayLayer;
    displayLayer.buffer.getLanguageMode().requestHighlighting?.(displayLayer, [], false);
  }

  // Called by TextEditorElement so that focus events can be handled before
  // the element is attached to the DOM.
  didFocus() {
    let renderedFocus = false;
    if (!this.visible) {
      // A visibility observer can deliberately focus another field or
      // switch documents before this event reaches the editor input.
      const { model } = this.props;
      const root = this.element.getRootNode();
      const redirecting = root.activeElement === this.element;
      // The hidden editor may still have its last focused styling. Avoid
      // dropping it for one render as focus passes through the host.
      this.revealingFocus = redirecting && this.element.classList.contains("is-focused");
      try {
        this.didShow();
        renderedFocus = this.revealingFocus && this.visible;
      } finally {
        if (this.revealingFocus) {
          this.revealingFocus = false;
          if (
            root.activeElement !== this.element &&
            !this.focused &&
            this.props.model === model &&
            this.element.component === this &&
            !model.isDestroyed()
          )
            this.updateClassList();
        }
      }
      if (
        this.props.model !== model ||
        model.isDestroyed() ||
        this.element.component !== this ||
        (redirecting && root.activeElement !== this.element)
      )
        return;
    }

    if (!this.focused) {
      this.focused = true;
      this.debouncedResumeCursorBlinking();
      // A focused tab can return with the caret and focus styling already
      // drawn by didShow. Keep any update requested during that render.
      if (
        renderedFocus &&
        this.nativeScroll &&
        this.nextUpdateOnlyBlinksCursors == null &&
        !this.resolveNextUpdatePromise
      )
        this.nativeScroll.scheduleReserve();
      else this.scheduleUpdate();
    }

    try {
      this.getHiddenInput().focus({ preventScroll: true });
    } finally {
      // If the input declined focus, the host cannot keep its caret pause.
      if (this.activeInputBody?.ownerDocument.activeElement === this.element)
        this.setInputActivity(false);
    }
  }

  // Called by TextEditorElement so that this function is always the first
  // listener to be fired, even if other listeners are bound before creating
  // the component.
  didBlur(event) {
    if (event.relatedTarget === this.getHiddenInput()) {
      event.stopImmediatePropagation();
    } else this.setInputActivity(false);
  }

  didBlurHiddenInput(event) {
    // On a pointer press Chromium can focus the host, which immediately
    // forwards focus to this same input. Keep the pause across that round trip.
    if (event.relatedTarget !== this.element) this.setInputActivity(false);
    this.keyboardScroll.blur();
    if (this.element !== event.relatedTarget && !this.element.contains(event.relatedTarget)) {
      this.focused = false;
      this.stopCursorBlinking();
      this.debouncedResumeCursorBlinking.cancel();
      this.scheduleUpdate();
      this.element.dispatchEvent(new FocusEvent(event.type, event));
    }
  }

  didFocusHiddenInput() {
    // The inner viewport must never scroll separately from the gutter,
    // including on browser-initiated focus (window refocus, IME, execCommand).
    this.refs.scrollContainer.scrollTop = 0;
    this.refs.scrollContainer.scrollLeft = 0;

    if (!this.focused) {
      this.focused = true;
      this.debouncedResumeCursorBlinking();
      this.scheduleUpdate();
    }
    this.setInputActivity(!this.cursorsBlinking);
  }

  // Report focus and caret changes without a body:has() query over editor lines.
  setInputActivity(active) {
    const input = active && this.visible && this.getHiddenInput();
    const body =
      input && input.ownerDocument.activeElement === input ? input.ownerDocument.body : null;
    inputActivity.setFocusedEditor(this, this.activeInputBody, body);
    this.activeInputBody = body;
  }

  didMouseWheel(event, blocking = true) {
    if (event.defaultPrevented || (!event.deltaX && !event.deltaY)) return;
    if (
      event.isTrusted &&
      event.timeStamp < this.selectionReleaseTime &&
      this.selectionReleaseOrigin === this.window?.performance.timeOrigin
    ) {
      if (blocking && event.cancelable !== false) event.preventDefault();
      return;
    }
    const { nativeScroll } = this;
    // A cancellable blocking pulse has not moved the port yet. Consume any
    // earlier native offset before a modified or competing gesture takes over.
    if (
      nativeScroll &&
      blocking &&
      event.isTrusted &&
      event.cancelable &&
      nativeScroll.port.contains(event.target) &&
      nativeScroll.onScroll() === false
    ) {
      event.preventDefault();
      return;
    }
    const { scrollIntentVersion } = this;
    const mode = nativeScroll?.wheelMode(event, blocking);
    // Taking over a native gesture can synchronously publish scroll-end.
    // A replacement viewport or a reveal from that observer owns the next frame.
    if (
      nativeScroll &&
      (this.nativeScroll !== nativeScroll || this.scrollIntentVersion !== scrollIntentVersion)
    ) {
      if (blocking && event.cancelable !== false) event.preventDefault();
      return;
    }
    if (mode === "editor" || (!nativeScroll && this.overlayComponents.size)) {
      const overlay = decorationLayout.overlayWheelTarget(this, event);
      if (overlay === false || (!blocking && !overlay)) return;
    }
    if (mode === "native") {
      this.keyboardScroll.interrupt();
      idleDisposals.didInteract();
      return;
    }
    // Visibility notifications are asynchronous. Input on the live editor
    // must reconcile a stale hidden state before scrolling its viewport,
    // just as focus does, so the model and rendered lines advance together.
    if (!this.visible) this.didShow();
    const { x, y, distanceScale, direct } = this.normalizedWheelDeltas(event);
    if (
      this.applyWheelScroll(x, y, event.timeStamp, direct || mode === "direct", distanceScale, mode)
    ) {
      idleDisposals.didInteract();
      if (blocking && event.cancelable !== false) event.preventDefault();
    }
  }

  // Converts a `wheel` event into pixel deltas, applying
  // delta-mode normalization, Shift redirection of vertical input outside macOS, and the alt speed
  // multiplier. Both axes are preserved so diagonal trackpad gestures pan
  // smoothly instead of locking to the dominant axis per event. distanceScale
  // records the gain already applied to those deltas for animation timing.
  normalizedWheelDeltas(event) {
    return this.wheelInput.read(
      event,
      this.element,
      this.hasInitialMeasurements ? this.getLineHeight() : 16,
      this.props.model.getAltWheelScrollMultiplier(),
      this.getPlatform(),
    );
  }

  // Ending motion calls scroll observers synchronously. Finish the incoming
  // gesture only if it still targets the same document and viewport.
  interruptScrollForInput(source) {
    const { model } = this.props;
    const { window: ownerWindow, visible, scrollIntentVersion } = this;
    if (source === "keyboard") this.keyboardScroll.interrupt();
    else this.scrollAnimator.cancel();
    return (
      this.window === ownerWindow &&
      this.visible === visible &&
      this.isCurrentScrollIntent(model, scrollIntentVersion)
    );
  }

  // Applies the configured wheel multiplier to pixel deltas, animating when
  // smooth scrolling is enabled. Returns whether the scroll was accepted, so wheel
  // events can chain to outer scroll containers when the editor is at an edge.
  applyWheelScroll(x, y, timestamp, direct = false, distanceScale = 1, mode) {
    const jump = mode === "jump";
    // A linked glide already has a frame queued. A second animator would
    // lose its first delta when that earlier frame synchronizes the pair.
    if (!jump && !x && y && this.nativeScroll && !this.scrollAnimator.isAnimating()) {
      const leader = this.element.scrollLink?.continuingWheel(this);
      if (leader) return leader.applyWheelScroll(x, y, timestamp, direct, distanceScale);
    }
    if ((x || y) && !this.interruptScrollForInput("keyboard")) return true;
    const model = this.props.model;
    const wheelScrollMultiplier = model.getWheelScrollMultiplier();
    const smooth = !jump && model.getSmoothScrolling() && !model.isMini();
    let dx = x * wheelScrollMultiplier;
    let dy = y * wheelScrollMultiplier;
    if (this.nativeScroll && !jump && (dx || dy)) {
      const transfer = this.nativeScroll.takeWheel(dx, dy);
      if (!transfer || this.props.model !== model || model.isDestroyed()) return true;
      dx = transfer.x;
      dy = transfer.y;
    }
    return this.applyScrollDelta(dx, dy, {
      smooth,
      keepTarget: mode === "recover",
      duration: smooth
        ? WheelInput.durationFor(model.getWheelScrollDuration(), x, y, distanceScale)
        : undefined,
      direct: direct || (smooth && this.wheelInput.reducedMotion(this.window)),
      timestamp,
      distanceScale,
    });
  }

  stopSmoothScrolling() {
    if (this.pendingAutoscroll?.direction) this.pendingAutoscroll.direction = 0;
    if (this.keyboardScroll.pin) this.scrollAnimator.finish();
    else if (this.scrollAnimator.isAnimating()) this.scrollAnimator.cancel();
  }

  updateNativeScroll() {
    if (!NativeScroll.eligible(this)) return this.disableNativeScroll();
    if (!this.nativeScroll) {
      this.nativeScroll = new NativeScroll(this);
      this.derivedDimensionsCache = {};
    }
  }

  disableNativeScroll(retainFrame = false) {
    if (!this.nativeScroll) {
      if (!retainFrame) NativeScroll.releaseFrame(this);
      return;
    }
    const scroll = this.nativeScroll;
    this.nativeScroll = null;
    scroll.dispose(retainFrame);
    this.derivedDimensionsCache = {};
  }

  // A delta belongs to the reading position in the new geometry. Restoring
  // an anchor may synchronously trigger a newer reveal or replace the view.
  settleScrollAnchor() {
    const {
      scrollIntentVersion,
      props: { model },
    } = this;
    if (this.pendingScrollAnchor) this.flushPendingCopyScrollAnchor();
    else this.flushPendingReflowScrollAnchor();
    return this.isCurrentScrollIntent(model, scrollIntentVersion);
  }

  applyScrollDelta(x, y, { smooth, page, ...animation }) {
    if (x === 0 && y === 0) return false;
    if (page && this.scrollAnimator.isAnimating() && !this.interruptScrollForInput("animation"))
      return true;
    if (
      y !== 0 &&
      (this.pendingScrollAnchor || this.pendingReflowScrollAnchor) &&
      !this.settleScrollAnchor()
    )
      return true;
    if (smooth) {
      const request = this.pendingAutoscroll;
      const intent = this.scrollIntentVersion;
      const accepted = page
        ? this.keyboardScroll.startPage(page, y)
        : this.scrollAnimator.scrollBy({ x, y, ...animation });
      // Starting a glide can synchronously notify observers. A newer reveal
      // from that notification owns the viewport by the time we return here.
      if (accepted && request === this.pendingAutoscroll && intent === this.scrollIntentVersion)
        this.takeOverScroll({ horizontalOnly: y === 0 });
      return accepted;
    }

    const canScrollVertically = this.scrollAnimator.canScrollBy(0, y);
    if (!canScrollVertically && !this.scrollAnimator.canScrollBy(x, 0)) return false;
    this.takeOverScroll({ horizontalOnly: !canScrollVertically });
    const { model } = this.props;
    const intent = this.scrollIntentVersion;
    const scrollLeftChanged = x !== 0 && this.setScrollLeft(this.getScrollLeft() + x);
    if (x !== 0 && !this.isCurrentScrollIntent(model, intent)) return true;
    const scrollTopChanged = y !== 0 && this.setScrollTop(this.getScrollTop() + y);
    if (scrollLeftChanged || scrollTopChanged) {
      if (!this.isCurrentScrollIntent(model, intent)) return true;
      this.updateScrollAnimationFrame({
        horizontal: scrollLeftChanged,
        vertical: scrollTopChanged,
      });
      return true;
    }
    return false;
  }

  didResize() {
    // A tab can become active while focus stays on a toolbar or another
    // pane. Refresh its retained lines in the pre-paint resize delivery:
    // waiting for IntersectionObserver can expose the previous buffer text
    // for a frame. Embedded editors keep their normal visibility policy.
    if (
      this.attached &&
      !this.visible &&
      this.element.hasAttribute("data-active-pane-item") &&
      !this.props.model.getAutoHeight() &&
      !this.props.model.isDestroyed()
    ) {
      // A pane outside the viewport also receives resize notifications,
      // but it has no imminent paint and must stay suspended.
      const { left, top, right, bottom } = this.element.getBoundingClientRect();
      if (
        right > 0 &&
        bottom > 0 &&
        left < this.window.innerWidth &&
        top < this.window.innerHeight
      ) {
        this.didShow();
        return;
      }
    }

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

        const observer = this.resizeObserver;
        observer.disconnect();
        const resume = () => {
          if (this.resumeResizeObservation !== resume) return;
          this.resumeResizeObservation = null;
          if (this.attached && this.resizeObserver === observer) this.observeResizeTargets();
        };
        this.resumeResizeObservation = resume;
        // Keep the observer recoverable if a synchronous view callback fails.
        process.nextTick(resume);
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
        if (this.attached && this.resizeObserver === observer) this.scheduleResizeVerification();
      }
    }
  }

  scheduleResizeVerification() {
    if (this.resizeVerificationScheduled) return;
    this.resizeVerificationScheduled = true;
    const observer = this.resizeObserver;
    updateCycle.getScheduler().updateDocument(() => {
      if (this.resizeObserver !== observer) return;
      this.resizeVerificationScheduled = false;
      // A Chromium frame can precede the Node tick. Without the observer
      // a second resize after this check would go unnoticed until later.
      this.resumeResizeObservation?.();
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
      // Changing a gutter consumes text width just like resizing a pane.
      this.remeasureAllBlockDecorations = true;
      this.updateSyncWithGutterObserverPaused();
    }
  }

  // The gutter spans the document height. Changing a deeper block also
  // resizes that ancestor, which cannot receive another notification in
  // this observer delivery. Only its width is an input to editor layout.
  updateSyncWithGutterObserverPaused() {
    const observer = this.gutterContainerResizeObserver;
    observer?.disconnect();
    try {
      this.updateSync();
    } finally {
      if (observer)
        process.nextTick(() => {
          if (this.attached && this.gutterContainerResizeObserver === observer)
            observer.observe(this.refs.gutterContainer.element);
        });
    }
  }

  endScrollbarDrags() {
    this.refs.verticalScrollbar?.scrollbar.endDrag();
    this.refs.horizontalScrollbar?.scrollbar.endDrag();
  }

  didDragScrollbar({ dragging, orientation }) {
    this.syncScrollbarVisibility();
    if (!dragging) {
      // Large thumb jumps leave ligature checks queued while the temporary
      // rows pass through. Finish the last viewport even without another move.
      if (
        this.visible &&
        orientation === "vertical" &&
        this.nativeScroll &&
        !this.props.model.isDestroyed()
      ) {
        if (this.deferredWidthLine) this.measureLongestLineWidth();
        else if (this.shapingUpdates.size) this.updateShapingBoundaries();
      }
      return;
    }
    this.takeOverScrollbar(orientation);
  }

  takeOverScrollbar(orientation) {
    if (!this.interruptScrollForInput("keyboard")) return false;
    this.takeOverScroll({ horizontalOnly: orientation === "horizontal" });
    return this.interruptScrollForInput("animation");
  }

  didScrollScrollbar({ orientation, position }) {
    if (!this.takeOverScrollbar(orientation)) return;
    const { model } = this.props;
    const intent = this.scrollIntentVersion;
    let scrollPositionChanged = false;
    if (orientation === "vertical") {
      const maximum = this.refs?.verticalScrollbar?.scrollbar.maximum;
      scrollPositionChanged = this.setScrollTop(
        position > 0 && position >= maximum ? Infinity : position,
      );
    } else if (orientation === "horizontal") {
      scrollPositionChanged = this.setScrollLeft(position);
    }
    if (scrollPositionChanged && this.isCurrentScrollIntent(model, intent))
      this.updateScrollAnimationFrame({
        horizontal: orientation === "horizontal",
        vertical: orientation === "vertical",
      });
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
    return clipboardEvents.copySelectedText(this);
  }

  copyOnlySelectedText() {
    return clipboardEvents.copyOnlySelectedText(this);
  }

  cutSelectedText() {
    return clipboardEvents.cutSelectedText(this);
  }

  pasteText(options, commandEvent) {
    return clipboardEvents.pasteText(this, options, commandEvent);
  }

  handlePasteProviders(options) {
    return clipboardEvents.handlePasteProviders(this, options);
  }

  performClipboardOperation(type, onlySelectedText) {
    return clipboardEvents.performClipboardOperation(this, type, onlySelectedText);
  }

  didCopy(event) {
    return clipboardEvents.didCopy(this, event);
  }

  didCut(event) {
    return clipboardEvents.didCut(this, event);
  }

  writeClipboardEvent(event, isCut) {
    return clipboardEvents.writeClipboardEvent(this, event, isCut);
  }

  didPaste(event) {
    return clipboardEvents.didPaste(this, event);
  }

  didTextInput(event) {
    return textInput.didTextInput(this, event);
  }

  didKeydown(event) {
    return textInput.didKeydown(this, event);
  }

  didKeypress(_event) {
    return textInput.didKeypress(this, _event);
  }

  didKeyup(event) {
    return textInput.didKeyup(this, event);
  }

  didCompositionStart() {
    return textInput.didCompositionStart(this);
  }

  didCompositionUpdate(event) {
    return textInput.didCompositionUpdate(this, event);
  }

  didCompositionEnd(event) {
    return textInput.didCompositionEnd(this, event);
  }

  didMouseDownOnContent(event) {
    return didMouseDownOnContent(this, event);
  }

  didMouseDownOnLineNumberGutter(event) {
    return didMouseDownOnLineNumberGutter(this, event);
  }

  handleMouseDragUntilMouseUp(handlers) {
    return handleMouseDragUntilMouseUp(this, handlers);
  }

  autoscrollOnMouseDrag(event, verticalOnly = false, elapsed) {
    return autoscrollOnMouseDrag(this, event, verticalOnly, elapsed);
  }

  screenPositionForMouseEvent(event) {
    return this.screenPositionForPixelPosition(this.pixelPositionForMouseEvent(event));
  }

  // An edit or undo can replace the rows between input and the next paint.
  // Finish that queued write before reading offsets or hit-testing shaped
  // text. Selection changes leave row geometry intact, and a render already
  // measuring its own horizontal window has consumed its write.
  hasPendingRowChanges() {
    return (
      !!this.queuedEditorWrite &&
      this.renderedRowGeometryVersion !== this.rowGeometryVersion &&
      this.visible &&
      !this.suppressUpdates
    );
  }

  pixelPositionForMouseEvent({ clientX, clientY }) {
    if (this.hasPendingRowChanges()) this.updateSync();
    const nativeMotion =
      this.nativeScroll && (this.nativeScroll.active || this.extendSelectionOnScroll);
    const viewport = nativeMotion ? this.refs.contentViewport : this.refs.scrollContainer;
    const scrollContainerRect = viewport.getBoundingClientRect();
    clientX = Math.min(scrollContainerRect.right, Math.max(scrollContainerRect.left, clientX));
    clientY = Math.min(scrollContainerRect.bottom, Math.max(scrollContainerRect.top, clientY));
    // During a native gesture the animated band can still show the previous
    // transform, or already have advanced before its scroll event. Project
    // the pointer once from the stationary viewport into document pixels.
    if (nativeMotion) {
      const pending = this.nativeScroll.pendingPosition();
      return {
        top:
          clientY -
          scrollContainerRect.top +
          this.pixelScrollTop(pending?.top ?? this.getScrollTop()),
        left:
          clientX -
          scrollContainerRect.left +
          this.pixelScrollLeft(pending?.left ?? this.getScrollLeft()),
      };
    }
    const linesRect = this.refs.lineTiles.getBoundingClientRect();
    // Drag autoscroll mutates the logical viewport before its caller updates
    // the DOM. Project through that pending movement on the same physical-pixel
    // grid as the content transform so hit-testing already sees the new viewport.
    const pendingScrollLeft = this.pixelScrollLeft() - this.renderedScrollLeft;
    const pendingScrollTop = this.pixelScrollTop() - this.renderedScrollTop;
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
    if (this.cursorsBlinking) this.setInputActivity(true);
    this.stopCursorBlinking();
    if (this.focused && this.visible) this.debouncedResumeCursorBlinking();
  }

  resumeCursorBlinking() {
    // Focus and input both start with a solid caret. The first idle tick
    // fades it out, then one interval drives every cursor in this view.
    if (!this.focused || !this.attached || !this.visible || this.cursorsBlinking) return;
    this.cursorsBlinkedOff = true;
    this.startCursorBlinking();
    this.scheduleUpdate(true);
  }

  // Focus, blur and selection changes already request a complete update.
  // Starting or stopping the clock must not publish an intermediate layout.
  stopCursorBlinking() {
    if (this.cursorsBlinking) {
      this.cursorsBlinkedOff = false;
      this.cursorsBlinking = false;
      this.cursorBlinkWindow.clearInterval(this.cursorBlinkIntervalHandle);
      this.cursorBlinkWindow = null;
      this.cursorBlinkIntervalHandle = null;
    }
  }

  startCursorBlinking() {
    if (!this.cursorsBlinking) {
      this.setInputActivity(false);
      this.cursorBlinkWindow = this.window;
      this.cursorBlinkIntervalHandle = this.cursorBlinkWindow.setInterval(
        () => {
          this.cursorsBlinkedOff = !this.cursorsBlinkedOff;
          this.scheduleUpdate(true);
        },
        (this.props.cursorBlinkPeriod || CURSOR_BLINK_PERIOD) / 2,
      );
      this.cursorsBlinking = true;
    }
  }

  didRequestAutoscroll(autoscroll, target) {
    return autoscrollOperations.didRequestAutoscroll(this, autoscroll, target);
  }

  clearPendingAutoscroll() {
    return autoscrollOperations.clearPendingAutoscroll(this);
  }

  getAutoscrollScreenRange(options) {
    return autoscrollOperations.getAutoscrollScreenRange(this, options);
  }

  getAutoscrollScreenPosition() {
    return autoscrollOperations.getAutoscrollScreenPosition(this);
  }

  takeOverScroll(options) {
    return autoscrollOperations.takeOverScroll(this, options);
  }

  isCurrentScrollIntent(model, version) {
    return autoscrollOperations.isCurrentScrollIntent(this, model, version);
  }

  // Keep the anchor's identity until release. A tracked position is resolved
  // only when using the anchor.
  get pendingScrollAnchor() {
    return this.pendingScrollAnchorState?.anchor ?? null;
  }

  set pendingScrollAnchor(anchor) {
    if (this.pendingScrollAnchor === anchor) return;
    this.pendingScrollAnchorState?.dispose();
    this.pendingScrollAnchorState = anchor ? new PendingScrollAnchor(anchor) : null;
  }

  flushPendingLogicalScrollPosition() {
    return autoscrollOperations.flushPendingLogicalScrollPosition(this);
  }

  flushPendingCopyScrollAnchor() {
    return scrollAnchors.flushPendingCopyScrollAnchor(this);
  }

  autoscrollVertically(screenRange, options) {
    return autoscrollOperations.autoscrollVertically(this, screenRange, options);
  }

  autoscrollVerticallyIntoZone(rangeTop, rangeBottom, zone, margin, reversed) {
    return autoscrollOperations.autoscrollVerticallyIntoZone(
      this,
      rangeTop,
      rangeBottom,
      zone,
      margin,
      reversed,
    );
  }

  setAutoscrollTop(top, margin) {
    return autoscrollOperations.setAutoscrollTop(this, top, margin);
  }

  lineComponentForRow(row) {
    const screenLine = this.renderedScreenLineForRow(row);
    return this.lineComponentsByScreenLineId.get(screenLine?.id);
  }

  pinCursor(row, y) {
    return autoscrollOperations.pinCursor(this, row, y);
  }

  releaseCursorPin() {
    return autoscrollOperations.releaseCursorPin(this);
  }

  autoscrollHorizontally(screenRange, options, target) {
    return autoscrollOperations.autoscrollHorizontally(this, screenRange, options, target);
  }

  getVerticalAutoscrollMargin() {
    return autoscrollOperations.getVerticalAutoscrollMargin(this);
  }

  getHorizontalAutoscrollMargin() {
    return autoscrollOperations.getHorizontalAutoscrollMargin(this);
  }

  updateModelSoftWrapColumn() {
    return dimensions.updateModelSoftWrapColumn(this);
  }

  measureDimensions() {
    return dimensions.measureDimensions(this);
  }

  measureCharacterDimensions() {
    return dimensions.measureCharacterDimensions(this);
  }

  measureGutterDimensions() {
    return dimensions.measureGutterDimensions(this);
  }

  measureClientContainerHeight() {
    return dimensions.measureClientContainerHeight(this);
  }

  measureClientContainerWidth() {
    return dimensions.measureClientContainerWidth(this);
  }

  measureScrollbarDimensions() {
    return dimensions.measureScrollbarDimensions(this);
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
    if (this.preparingOffscreenLines || this.deferredWidthLine) this.updateShapingBoundaries();
    this.deferredWidthLine = null;
    return dimensions.measureLongestLineWidth(this);
  }

  requestLineToMeasure(row, screenLine) {
    this.linesToMeasure.set(row, screenLine);
  }

  requestHorizontalMeasurement(row, column, refresh = false) {
    const screenLine = refresh
      ? this.screenLineForRendering(row, column)
      : this.renderedScreenLineForRow(row) || this.screenLineForRendering(row);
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
        const screenLine = this.renderedScreenLineForRow(row);
        const lineComponent = screenLine && this.lineComponentsByScreenLineId.get(screenLine.id);

        // Skip rows whose screen line or line component is not currently
        // rendered. Measurements can be queued for non-rendered rows by calls
        // to pixelPositionForScreenPosition or pendingAutoscroll when block
        // decorations shift lines outside the rendered range. Because clear()
        // runs after the forEach, throwing here prevents it from ever being
        // reached, poisoning horizontalPositionsToMeasure permanently and
        // causing an infinite error loop on every subsequent animation frame.
        if (!lineComponent) {
          if (lumine.window.isDevMode()) {
            console.warn("measureHorizontalPositions: skipped non-rendered row", row);
          }
          return;
        }

        // Check the cache after shaping and decoration changes have had a
        // chance to invalidate it. A hit need not materialize any text nodes.
        let positionsForLine = this.horizontalPixelPositionsByScreenLineId.get(screenLine.id);
        if (positionsForLine == null) {
          positionsForLine = new Map();
          this.horizontalPixelPositionsByScreenLineId.set(screenLine.id, positionsForLine);
        } else {
          let missing = 0;
          for (const column of columnsToMeasure) {
            if (!positionsForLine.has(column)) columnsToMeasure[missing++] = column;
          }
          if (!missing) return;
          columnsToMeasure.length = missing;
        }

        if (columnsToMeasure.length > 1) columnsToMeasure.sort((a, b) => a - b);
        this.measureHorizontalPositionsOnLine(
          lineComponent.element,
          lineComponent.textNodes,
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
    return measureHorizontalPositionsOnLine(
      this,
      lineNode,
      textNodes,
      columnsToMeasure,
      positions,
      screenLine,
      screenRow,
    );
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
          column > screenLine.startScreenColumn + screenLine.lineText.length) &&
        this.props.model.displayLayer.requiresScreenLineWindow(row)
      )
        return (
          this.props.model.displayLayer.pixelColumnForScreenColumn(row, column) *
          this.getBaseCharacterWidth()
        );
    }
  }

  screenPositionForPixelPosition(position, options) {
    if (this.hasPendingRowChanges()) this.updateSync();
    if (
      this.preparingOffscreenLines ||
      this.nativeScroll?.direct ||
      this.nativeScroll?.shapingPending
    )
      this.updateShapingBoundaries();
    return screenPositionForPixelPosition(this, position, options);
  }

  willResetDisplayLayer() {
    this.nativeScroll?.clearRecentTiles();
    return scrollAnchors.willResetDisplayLayer(this);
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
    return this.reflowScrollAnchor?.anchor ?? null;
  }

  set pendingReflowScrollAnchor(anchor) {
    if (this.pendingReflowScrollAnchor === anchor) return;
    this.reflowScrollAnchor?.dispose();
    // Keep the anchor object stable for callers that cancel it by identity.
    // Inherited anchors can pin a pixel offset while a pane settles.
    const buffer =
      anchor && anchor !== this.settlingScrollAnchor ? this.props.model.getBuffer() : null;
    this.reflowScrollAnchor = anchor ? new PendingScrollAnchor(anchor, buffer) : null;
  }

  getScrollAnchorForState() {
    return scrollAnchors.getScrollAnchorForState(this);
  }

  flushPendingReflowScrollAnchor() {
    return scrollAnchors.flushPendingReflowScrollAnchor(this);
  }

  captureEditScrollAnchor(insertionPoint, options) {
    return scrollAnchors.captureEditScrollAnchor(this, insertionPoint, options);
  }

  refreshMountedHighlighting(changes) {
    // Scrolling can expose rows before their colors arrive. Repaint their
    // scopes without changing the current viewport or its decorations.
    // After an edit the mounted rows still belong to the previous text.
    // Let the pending write pick up the colors along with the new caret,
    // gutters and decorations instead of patching the old tiles in between.
    if (
      !this.attached ||
      (!this.visible && !this.preparingOffscreenLines) ||
      (this.updateScheduled &&
        !this.updatedSynchronously &&
        !this.suppressUpdates &&
        this.renderedRowGeometryVersion !== this.rowGeometryVersion) ||
      !this.hasInitialMeasurements
    )
      return;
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
    // The scheduled measurement reads foreground colors after all pending
    // writes. Only a synchronous view needs its shaping markers here.
    if (this.updatedSynchronously || this.suppressUpdates) this.updateShapingBoundaries();
  }

  didChangeFoldability(rows) {
    // Fold controls are gutter state, not a syntax repaint. Keep cached screen
    // lines and text DOM intact.
    if (
      this.lineNumbersToRender.bufferRows.some((row) => rows.has(row)) &&
      !updateCycle.scheduleOffscreenSyntax(this)
    )
      this.scheduleUpdate();
  }

  didChangeDisplayLayer(changes) {
    if (changes.some((change) => change.origin !== "highlight")) {
      this.nativeScroll?.clearRecentTiles();
      this.rowGeometryVersion++;
    }
    if (changes.length && changes.every((change) => change.origin === "highlight")) {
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
        if (updateCycle.scheduleOffscreenSyntax(this)) return;
        if (this.props.model.getBuffer().getLanguageMode().asynchronousSyntax)
          this.refreshMountedHighlighting(changes);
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
    if (editAnchor !== undefined && !editAnchor?.preserveBlockProjection) {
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
    return scrollAnchors.pinScrollAnchorToBlockDecoration(this, decoration);
  }

  captureScrollAnchor(options) {
    return scrollAnchors.captureScrollAnchor(this, options);
  }

  pixelPositionForRowEdge(row, edge) {
    return scrollAnchors.pixelPositionForRowEdge(this, row, edge);
  }

  rowEdgeForPixelPosition(row, pixel, options) {
    return scrollAnchors.rowEdgeForPixelPosition(this, row, pixel, options);
  }

  setScrollAnchor(anchor, options) {
    return scrollAnchors.setScrollAnchor(this, anchor, options);
  }

  holdScrollAnchor(anchor) {
    return scrollAnchors.holdScrollAnchor(this, anchor);
  }

  restoreScrollAnchor(anchor) {
    return scrollAnchors.restoreScrollAnchor(this, anchor);
  }

  preserveScrollPosition(callback) {
    return scrollAnchors.preserveScrollPosition(this, callback);
  }

  withScrollAnchor(callback) {
    return scrollAnchors.withScrollAnchor(this, callback);
  }

  didChangeSelectionRange(event) {
    return clipboardEvents.didChangeSelectionRange(this, event);
  }

  observeBlockDecorations() {
    return blockDecorations.observeBlockDecorations(this);
  }

  bindBlockDecorationLifetime() {
    return blockDecorations.bindBlockDecorationLifetime(this);
  }

  ownsBlockDecoration(decoration, state) {
    return blockDecorations.ownsBlockDecoration(this, decoration, state);
  }

  addBlockDecoration(decoration) {
    return blockDecorations.addBlockDecoration(this, decoration);
  }

  updateBlockDecoration(decoration, state) {
    return blockDecorations.updateBlockDecoration(this, decoration, state);
  }

  removeBlockDecorationGeometry(decoration, state) {
    return blockDecorations.removeBlockDecorationGeometry(this, decoration, state);
  }

  removeBlockDecoration(decoration, state) {
    return blockDecorations.removeBlockDecoration(this, decoration, state);
  }

  destroyBlockDecorations() {
    return blockDecorations.destroyBlockDecorations(this);
  }

  didResizeBlockDecorations(entries) {
    return blockDecorations.didResizeBlockDecorations(this, entries);
  }

  invalidateBlockDecorationDimensions(decoration) {
    return blockDecorations.invalidateBlockDecorationDimensions(this, decoration);
  }

  shouldDeferBlockProjection() {
    return blockDecorations.shouldDeferBlockProjection(this);
  }

  resetBlockProjection() {
    return blockDecorations.resetBlockProjection(this);
  }

  flushBlockProjection() {
    return blockDecorations.flushBlockProjection(this);
  }

  spliceLineTopIndex(startRow, oldExtent, newExtent) {
    return blockDecorations.spliceLineTopIndex(this, startRow, oldExtent, newExtent);
  }

  // An editor sized from its own content in both directions has no size until
  // it has measured itself, so its first measurement cannot be gated on
  // having one — it would wait for a size only the measurement can produce.
  // Being in the document is the whole test until then; every later call
  // answers from the size, which by that point is real.
  isVisible() {
    if (this.element.hasAttribute("data-pane-layout-inactive")) return false;
    // An evicted tab can still receive resize notifications. Its pane
    // already hid it, so neither dimension needs a layout read.
    if (
      this.element.style.display === "none" &&
      this.element.parentElement?.classList.contains("item-views")
    )
      return false;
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
    if (this.deferredWidthLine && this.deferredWidthLine === this.longestLineToMeasure)
      this.measureLongestLineWidth();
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
      const first = this.tileStartRowForRow(this.getFirstVisibleRow());
      const rows = this.getRowsPerTile();
      const mounted = this.mountedTileStartRow;
      // Reuse the partial tile at the leading edge for a reversal, without
      // querying extra lines on rapid scrolls. A resized viewport may have
      // fewer tiles than the previous frame, so check both extents. Keep at
      // least two full tiles between the two partial edges.
      this.derivedDimensionsCache.renderedStartRow = this.nativeScroll
        ? this.nativeScroll.startRow(first, rows, mounted)
        : mounted != null &&
            first === mounted + rows &&
            this.getVisibleTileCount() > 3 &&
            this.getLastVisibleRow() <
              Math.min(this.mountedTileEndRow, mounted + rows * this.getVisibleTileCount())
          ? mounted
          : first;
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
      this.derivedDimensionsCache.visibleTileCount =
        Math.ceil(editorHeightInTiles) + 1 + 2 * (this.nativeScroll?.extra ?? 0);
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
    // Only an explicit end request needs an exact extent. Until background
    // wrapping catches up, a short prefix can badly misestimate the
    // number of rows in a document. Keep partial scrolls local to the view.
    if (scrollTop === Infinity && this.props.model.displayLayer.softWrapColumn !== Infinity) {
      this.props.model.getScreenLineCount();
      this.derivedDimensionsCache = {};
    }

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
      this.nativeScroll?.willMove(this.scrollTop, scrollTop);
      // Include every animation frame and scrollbar drag, not only wheel
      // events: a native tree destructor can outlast an entire scroll frame.
      idleDisposals.didInteract();
      // A scroll that doesn't originate from the animator's own frame means
      // something else took over the viewport; stop the glide where it is.
      if (
        this.scrollAnimator?.isAnimating() &&
        !this.scrollAnimator.applyingFrame &&
        !this.interruptScrollForInput("animation")
      )
        return false;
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
        this.scrollAnimator?.isAnimating() &&
        !this.scrollAnimator.applyingFrame &&
        !this.interruptScrollForInput("animation")
      )
        return false;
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
