const _ = require("@lumine-code/underscore-plus");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const { CompositeDisposable, Disposable, Emitter } = require("@lumine-code/event-kit");
const TextBuffer = require("./text-buffer");
const { PieceTree } = require("./text-model");
const { constants: bufferConstants } = require("node:buffer");
const documentCostPolicy = require("./document-cost-policy");
const { Point, Range } = TextBuffer;
const PendingScrollAnchor = require("./pending-scroll-anchor");
const DecorationManager = require("./decoration-manager");
const Cursor = require("./cursor");
const Selection = require("./selection");
const mergeRanges = require("./selection-merge");
const mutateSelections = require("./text-editor-multicursor");
const RowOperations = require("./text-editor-row-operations");
const { leadingIndentation } = require("./text-source-helpers");
const NullGrammar = require("./null-grammar");
const ScopeDescriptor = require("./scope-descriptor");
const { selectorMatchesAnyScope } = require("./selectors");
const { foldOperationsFor } = require("./text-editor-fold-operations");
const {
  runCancellableGrammarOperation,
  startGrammarOperation,
  resolveSyntaxResult,
} = require("./text-editor-syntax-operation");
const {
  setTimeout: scheduleBackgroundWork,
  clearTimeout: cancelBackgroundWork,
} = require("node:timers");

const GutterContainer = require("./gutter-container");
let TextEditorComponent = null;
let TextEditorElement = null;
const {
  isDoubleWidthCharacter,
  isHalfWidthCharacter,
  isKoreanCharacter,
  isWrapBoundary,
} = require("./text-utils");

const SERIALIZATION_VERSION = 1;

function isPromise(value) {
  return value != null && typeof value.then === "function";
}

function isSyntaxSizeTransition(newMode, oldMode) {
  return (
    oldMode != null &&
    newMode.grammar === oldMode.grammar &&
    (newMode.syntaxAvailability?.reason === "size" || oldMode.syntaxAvailability?.reason === "size")
  );
}

const ZERO_WIDTH_NBSP = "\ufeff";
let nextId = 0;

const DEFAULT_NON_WORD_CHARACTERS = "/\\()\"':,.;<>~!@#$%^&*|+=[]{}`?-…";

// Display-layer indexing belongs to the shared model. A presentation's idle
// queue can stop when its window is hidden, even while another window edits it.
function requestBackgroundWork(callback) {
  return scheduleBackgroundWork(() => {
    const end = performance.now() + 5;
    callback({ didTimeout: false, timeRemaining: () => Math.max(0, end - performance.now()) });
  }, 0);
}

/**
 * @public
 * @status essential
 *
 * This class represents all essential editing state for a single
 * {@link TextBuffer}, including cursor and selection positions, folds, and soft wraps.
 * If you're manipulating the state of an editor, use this class.
 *
 * A single {@link TextBuffer} can belong to multiple editors. For example, if the
 * same file is open in two different panes, Lumine creates a separate editor for
 * each pane. If the buffer is manipulated the changes are reflected in both
 * editors, but each maintains its own cursor position, folded lines, etc.
 *
 * ## Accessing TextEditor Instances
 *
 * The easiest way to get hold of `TextEditor` objects is by registering a callback
 * with `::observeTextEditors` on the `lumine.workspace` global. Your callback will
 * then be called with all current editor instances and also when any editor is
 * created in the future.
 *
 * ```js
 * lumine.workspace.observeTextEditors(editor => {
 *   editor.insertText('Hello World')
 * })
 * ```
 *
 * ## Buffer vs. Screen Coordinates
 *
 * Because editors support folds and soft-wrapping, the lines on screen don't
 * always match the lines in the buffer. For example, a long line that soft wraps
 * twice renders as three lines on screen, but only represents one line in the
 * buffer. Similarly, if rows 5-10 are folded, then row 6 on screen corresponds
 * to row 11 in the buffer.
 *
 * Your choice of coordinates systems will depend on what you're trying to
 * achieve. For example, if you're writing a command that jumps the cursor up or
 * down by 10 lines, you'll want to use screen coordinates because the user
 * probably wants to skip lines *on screen*. However, if you're writing a package
 * that jumps between method definitions, you'll want to work in buffer
 * coordinates.
 *
 * **When in doubt, just default to buffer coordinates**, then experiment with
 * soft wraps and folds to ensure your code interacts with them correctly.
 */
module.exports = class TextEditor {
  static setClipboard(clipboard) {
    this.clipboard = clipboard;
  }

  static setPasteProviderRegistry(pasteProviderRegistry) {
    this.pasteProviderRegistry = pasteProviderRegistry;
  }

  static setScheduler(scheduler) {
    if (TextEditorComponent == null) {
      TextEditorComponent = require("./text-editor-component");
    }
    return TextEditorComponent.setScheduler(scheduler);
  }

  static didUpdateStyles() {
    if (TextEditorComponent == null) {
      TextEditorComponent = require("./text-editor-component");
    }
    return TextEditorComponent.didUpdateStyles();
  }

  static didUpdateScrollbarStyles() {
    if (TextEditorComponent == null) {
      TextEditorComponent = require("./text-editor-component");
    }
    return TextEditorComponent.didUpdateScrollbarStyles();
  }

  static viewForItem(item) {
    return item.element || item;
  }

  static deserialize(state, lumineEnvironment) {
    if (state.version !== SERIALIZATION_VERSION) return null;
    if (state.bufferId == null) return null;

    const bufferId = state.bufferId;

    try {
      state.buffer = lumineEnvironment.project.bufferForIdSync(bufferId);
      if (!state.buffer) return null;
    } catch (error) {
      if (error.syscall === "read") {
        return; // Error reading the file, don't deserialize an editor for it
      } else {
        throw error;
      }
    }

    state.assert = lumineEnvironment.assert.bind(lumineEnvironment);

    // Semantics of the readOnly flag have changed since its introduction.
    // Only respect readOnly2, which has been set with the current readOnly semantics.
    delete state.readOnly;
    state.readOnly = state.readOnly2;
    delete state.readOnly2;

    // Indent guides moved from the editor core to the indent-guide package.
    delete state.showIndentGuide;

    // Older states omitted this setting. Apply it before the first measurement
    // can clamp a saved past-end position while scoped configuration catches up.
    if (state.scrollPastEnd == null) {
      state.scrollPastEnd = lumineEnvironment.config?.get("editor.scrollPastEnd", {
        scope: state.buffer.getLanguageMode().rootScopeDescriptor,
      });
    }

    const retained = lumineEnvironment.project.restoredBufferAliases?.get(bufferId);
    if (retained?.buffer === state.buffer) {
      // A dock keeps its live buffer across project changes. Saved layer IDs
      // belong to a discarded editor, or even another window, and may collide
      // with the dock's layers. Restore the center with independent layers.
      const savedDisplayLayer = retained.state.displayLayers?.[state.displayLayerId];
      const savedSelections = retained.state.markerLayers?.[state.selectionsMarkerLayerId];
      const savedFolds = retained.state.markerLayers?.[savedDisplayLayer?.foldsMarkerLayerId];
      const viewState = state.viewState || {
        selections: Object.values(savedSelections?.markersById || {}).map(
          ({ range, reversed }) => ({ range: Range.fromObject(range).serialize(), reversed }),
        ),
        scrollTopRow: state.initialScrollTopRow,
        scrollLeftColumn: state.initialScrollLeftColumn,
      };
      const folds =
        state.foldedBufferRanges ||
        Object.values(savedFolds?.markersById || {}).map(({ range }) => range);
      delete state.displayLayerId;
      delete state.selectionsMarkerLayerId;
      const editor = new TextEditor(state);
      const sameText =
        retained.state.textSnapshot != null
          ? editor
              .getBuffer()
              .getTextSnapshot()
              .equals(require("./serialized-text").deserializeText(retained.state.textSnapshot))
          : retained.state.text != null
            ? editor.getBuffer().getTextSnapshot().equals(retained.state.text)
            : retained.state.fileState === "unmodified" &&
              editor.getFileState() === "unmodified" &&
              retained.state.digestWhenLastPersisted === editor.buffer.digestWhenLastPersisted;
      if (sameText) {
        for (const range of folds) editor.foldBufferRange(range);
      }
      editor.restoreViewState(viewState);
      return editor;
    }

    // Marker layers already restore selections and folds. Carry the viewport
    // anchor separately so its pixel offset survives the first layout pass.
    state.initialScrollAnchor = normalizeSerializedScrollAnchor(state.viewState?.scrollAnchor);
    return new TextEditor(state);
  }

  constructor(params = {}) {
    if (this.constructor.clipboard == null) {
      throw new Error(
        "Must call TextEditor.setClipboard at least once before creating TextEditor instances",
      );
    }

    this.id = params.id != null ? params.id : nextId++;
    if (this.id >= nextId) {
      // Ensure that new editors get unique ids:
      nextId = this.id + 1;
    }
    this.initialScrollTopRow = params.initialScrollTopRow;
    this.initialScrollLeftColumn = params.initialScrollLeftColumn;
    this.decorationManager = params.decorationManager;
    this.selectionsMarkerLayer = params.selectionsMarkerLayer;
    this.mini = params.mini != null ? params.mini : false;
    this.keyboardInputEnabled =
      params.keyboardInputEnabled != null ? params.keyboardInputEnabled : true;
    this.readOnly = params.readOnly != null ? params.readOnly : false;
    this.placeholderText = params.placeholderText;
    this.showLineNumbers = params.showLineNumbers;
    this.assert = params.assert || ((condition) => condition);
    this.showInvisibles = params.showInvisibles != null ? params.showInvisibles : true;
    this.autoHeight = params.autoHeight;
    this.autoWidth = params.autoWidth;
    this.scrollPastEnd = params.scrollPastEnd != null ? params.scrollPastEnd : false;
    this.wheelScrollMultiplier =
      params.wheelScrollMultiplier != null ? params.wheelScrollMultiplier : 0.5;
    // A null override lets editors outside TextEditorFactory, including
    // embedded package views, follow the global animation settings.
    this.smoothScrolling = params.smoothScrolling != null ? params.smoothScrolling : null;
    this.wheelScrollDuration =
      params.wheelScrollDuration != null ? params.wheelScrollDuration : null;
    this.commandScrollDuration =
      params.commandScrollDuration != null ? params.commandScrollDuration : null;
    this.altWheelScrollMultiplier =
      params.altWheelScrollMultiplier != null ? params.altWheelScrollMultiplier : 8;
    this.commandScrollDistance =
      params.commandScrollDistance != null ? params.commandScrollDistance : 0.25;
    this.softWrapDebounceInterval =
      params.softWrapDebounceInterval != null ? params.softWrapDebounceInterval : 0;
    this.editorWidthInChars = params.editorWidthInChars;
    this.invisibles = params.invisibles;
    this.softTabs = params.softTabs != null ? params.softTabs : true;
    this.autoIndent = params.autoIndent != null ? params.autoIndent : true;
    this.autoIndentOnPaste = params.autoIndentOnPaste != null ? params.autoIndentOnPaste : true;
    this.undoGroupingInterval =
      params.undoGroupingInterval != null ? params.undoGroupingInterval : 300;
    this.softWrapped = params.softWrapped != null ? params.softWrapped : false;
    this.softWrapMinColumn = params.softWrapMinColumn ?? 0;
    this.softWrapMaxColumn = params.softWrapMaxColumn ?? 0;
    this.preferredLineLength = params.preferredLineLength != null ? params.preferredLineLength : 80;
    this.unwrappedLineLengthLimit = params.unwrappedLineLengthLimit ?? 500;
    this.showLineNumbers = params.showLineNumbers != null ? params.showLineNumbers : true;
    this.overtypeMode = params.overtypeMode != null ? params.overtypeMode : false;
    const { tabLength = 2 } = params;

    this.alive = true;
    this.doBackgroundWork = this.doBackgroundWork.bind(this);
    this.serializationVersion = 1;
    this.suppressSelectionMerging = false;
    this.selectionFlashDuration = 500;
    this.gutterContainer = null;
    this.verticalScrollMargin = 2;
    this.horizontalScrollMargin = 6;
    this.lineHeightInPixels = null;
    this.defaultCharWidth = null;
    this.height = null;
    this.width = null;
    this.atomicSoftTabs = true;
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.cursors = [];
    this.cursorsByMarkerId = new Map();
    this.selections = [];
    this.selectionListGeneration = 0;
    this.selectionIntent = 0;
    this.batchedSelectionRemovals = null;
    this.hasTerminatedPendingState = false;

    if (params.buffer) {
      this.buffer = params.buffer;
    } else {
      this.buffer = new TextBuffer({ fileWatchClient: params.fileWatchClient });
    }

    this.largeFileOptimizations = params.largeFileOptimizations !== false;
    this.largeDocumentWrapEnabled = params.largeDocumentWrapEnabled === true;
    this.largeDocumentCostActive = documentCostPolicy.shouldUseLargeDocumentView(
      this.buffer,
      params.largeDocumentCostActive === true,
    );
    this.lastNotifiedSoftWrapped = this.softWrapEnabled(this.largeDocumentCostActive);

    const languageMode = this.buffer.getLanguageMode();
    this.languageModeSubscription = this.subscribeToLanguageMode(languageMode);
    if (this.languageModeSubscription) this.disposables.add(this.languageModeSubscription);

    if (params.displayLayer) {
      this.displayLayer = params.displayLayer;
      const ratioForCharacter = this.ratioForCharacter.bind(this);
      this.displayLayer.reset({
        ratioForCharacter,
        standardRatioForCharacter:
          this.ratioForCharacter === standardRatioForCharacter ? ratioForCharacter : null,
      });
    } else {
      const ratioForCharacter = this.ratioForCharacter.bind(this);
      const displayLayerParams = {
        resolveSoftWrapColumn: (size) => this.softWrapColumnForDocumentSize(size),
        invisibles: this.getInvisibles(),
        softWrapColumn: this.getSoftWrapColumn(),
        atomicSoftTabs: params.atomicSoftTabs != null ? params.atomicSoftTabs : true,
        tabLength,
        ratioForCharacter,
        standardRatioForCharacter:
          this.ratioForCharacter === standardRatioForCharacter ? ratioForCharacter : null,
        isWrapBoundary,
        foldCharacter: ZERO_WIDTH_NBSP,
        softWrapHangingIndent:
          params.softWrapHangingIndentLength != null ? params.softWrapHangingIndentLength : 0,
      };

      this.displayLayer = this.buffer.getDisplayLayer(params.displayLayerId);
      if (this.displayLayer) {
        this.displayLayer.reset(displayLayerParams);
        this.selectionsMarkerLayer = this.displayLayer.getMarkerLayer(
          params.selectionsMarkerLayerId,
        );
      } else {
        this.displayLayer = this.buffer.addDisplayLayer(displayLayerParams);
      }
    }

    // A copied/restored display layer belongs to this view's wrapping choice,
    // even when its persistent geometry is shared with another editor split.
    this.displayLayer.resolveSoftWrapColumn = (size) => this.softWrapColumnForDocumentSize(size);
    this.displayLayer.captureEditScrollAnchor = (insertionPoint) =>
      this.component?.captureEditScrollAnchor(insertionPoint);

    this.backgroundWorkHandle = requestBackgroundWork(this.doBackgroundWork);
    this.disposables.add(
      new Disposable(() => {
        if (this.backgroundWorkHandle != null)
          return cancelBackgroundWork(this.backgroundWorkHandle);
      }),
    );

    this.defaultMarkerLayer = this.displayLayer.addMarkerLayer();
    if (!this.selectionsMarkerLayer) {
      this.selectionsMarkerLayer = this.addMarkerLayer({
        maintainHistory: true,
        persistent: true,
        role: "selections",
      });
    }

    this.decorationManager = new DecorationManager(this);
    this.decorateMarkerLayer(this.selectionsMarkerLayer, { type: "cursor" });
    if (!this.isMini()) this.decorateCursorLine();

    this.decorateMarkerLayer(this.displayLayer.foldsMarkerLayer, {
      type: "line-number",
      class: "folded",
    });

    for (let marker of this.selectionsMarkerLayer.getMarkers()) {
      this.addSelection(marker);
    }

    this.subscribeToBuffer();
    this.subscribeToDisplayLayer();

    if (this.cursors.length === 0 && !params.suppressCursorCreation) {
      const initialLine = Math.max(parseInt(params.initialLine) || 0, 0);
      const initialColumn = Math.max(parseInt(params.initialColumn) || 0, 0);
      this.addCursorAtBufferPosition([initialLine, initialColumn]);
    }

    this.gutterContainer = new GutterContainer(this);
    this.lineNumberGutter = this.gutterContainer.addGutter({
      name: "line-number",
      type: "line-number",
      priority: 0,
      visible: params.lineNumberGutterVisible,
    });
    this.initialScrollAnchor = params.initialScrollAnchor
      ? new PendingScrollAnchor(params.initialScrollAnchor, this.buffer)
      : null;
  }

  get element() {
    return this.getElement();
  }

  get languageMode() {
    return this.buffer.getLanguageMode();
  }

  get rowsPerPage() {
    return this.getRowsPerPage();
  }

  // The gutter is deliberately not colored by the cursor or the selection. Both
  // are already on screen in the text itself, and every way of marking them on
  // the line number competed with the theme's own gutter colors instead of
  // adding to them.
  decorateCursorLine() {
    this.cursorLineDecorations = [
      this.decorateMarkerLayer(this.selectionsMarkerLayer, {
        type: "line",
        class: "cursor-line",
        onlyEmpty: true,
      }),
    ];
  }

  doBackgroundWork(deadline) {
    if (this.isDestroyed()) return;
    cancelBackgroundWork(this.backgroundWorkHandle);
    this.backgroundWorkHandle = null;
    const previousLongestRow = this.getApproximateLongestScreenRow();
    if (this.displayLayer.doBackgroundWork(deadline)) {
      this.backgroundWorkHandle = requestBackgroundWork(this.doBackgroundWork);
    } else {
      this.backgroundWorkHandle = null;
    }

    if (this.component && this.getApproximateLongestScreenRow() !== previousLongestRow) {
      this.component.scheduleUpdate();
    }
  }

  update(params) {
    const displayLayerParams = {};

    for (let param of Object.keys(params)) {
      const value = params[param];

      switch (param) {
        case "largeFileOptimizations":
          this.largeFileOptimizations = value !== false;
          displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
          this.notifySoftWrapState();
          break;
        case "autoIndent":
          this.updateAutoIndent(value, false);
          break;

        case "autoIndentOnPaste":
          this.updateAutoIndentOnPaste(value, false);
          break;

        case "undoGroupingInterval":
          this.updateUndoGroupingInterval(value, false);
          break;

        case "wheelScrollMultiplier":
          this.updateWheelScrollMultiplier(value, false);
          break;

        case "smoothScrolling":
          this.updateSmoothScrolling(value, false);
          break;

        case "wheelScrollDuration":
          this.updateWheelScrollDuration(value, false);
          break;

        case "commandScrollDuration":
          this.updateCommandScrollDuration(value, false);
          break;

        case "altWheelScrollMultiplier":
          this.updateAltWheelScrollMultiplier(value, false);
          break;

        case "commandScrollDistance":
          this.updateCommandScrollDistance(value, false);
          break;

        case "softWrapDebounceInterval":
          this.updateSoftWrapDebounceInterval(value, false);
          break;

        case "encoding":
          this.updateEncoding(value, false);
          break;

        case "softTabs":
          this.updateSoftTabs(value, false);
          break;

        case "atomicSoftTabs":
          this.updateAtomicSoftTabs(value, false, displayLayerParams);
          break;

        case "tabLength":
          this.updateTabLength(value, false, displayLayerParams);
          break;

        case "softWrapped":
          this.updateSoftWrapped(value, false, displayLayerParams);
          break;

        case "softWrapHangingIndentLength":
          this.updateSoftWrapHangingIndentLength(value, false, displayLayerParams);
          break;

        case "softWrapMinColumn":
          this.updateSoftWrapMinColumn(value, false, displayLayerParams);
          break;

        case "softWrapMaxColumn":
          this.updateSoftWrapMaxColumn(value, false, displayLayerParams);
          break;

        case "preferredLineLength":
          this.updatePreferredLineLength(value, false, displayLayerParams);
          break;

        case "unwrappedLineLengthLimit":
          this.updateUnwrappedLineLengthLimit(value, false, displayLayerParams);
          break;

        case "mini":
          this.updateMini(value, false, displayLayerParams);
          break;

        case "readOnly":
          this.updateReadOnly(value, false);
          break;

        case "keyboardInputEnabled":
          this.updateKeyboardInputEnabled(value, false);
          break;

        case "placeholderText":
          this.updatePlaceholderText(value, false);
          break;

        case "lineNumberGutterVisible":
          this.updateLineNumberGutterVisible(value, false);
          break;

        case "showLineNumbers":
          this.updateShowLineNumbers(value, false);
          break;

        case "showInvisibles":
          this.updateShowInvisibles(value, false, displayLayerParams);
          break;

        case "invisibles":
          this.updateInvisibles(value, false, displayLayerParams);
          break;

        case "editorWidthInChars":
          this.updateEditorWidthInChars(value, false, displayLayerParams);
          break;

        case "width":
          this.updateWidth(value, false, displayLayerParams);
          break;

        case "scrollPastEnd":
          this.updateScrollPastEnd(value, false);
          break;

        case "autoHeight":
          this.updateAutoHight(value, false, displayLayerParams);
          break;

        case "autoWidth":
          this.updateAutoWidth(value, false, displayLayerParams);
          break;

        default:
          if (param !== "ref" && param !== "key") {
            throw new TypeError(`Invalid TextEditor parameter: '${param}'`);
          }
      }
    }

    return this.finishUpdate(displayLayerParams);
  }

  finishUpdate(displayLayerParams = {}) {
    const componentBeforeReset = this.component;
    const pendingUpdatePromise = componentBeforeReset?.nextUpdatePromise;
    // Capture the anchor in the old screen-row geometry. Queue it before
    // reset listeners run so it follows any edits until the new layout paints.
    const changedParams = Object.keys(displayLayerParams);
    const wrapColumn = displayLayerParams.softWrapColumn;
    const normalizedWrapColumn = wrapColumn != null ? Math.max(1, wrapColumn) : Infinity;
    const canResetGeometry =
      changedParams.length > 0 &&
      (changedParams.length !== 1 ||
        changedParams[0] !== "softWrapColumn" ||
        normalizedWrapColumn !== this.displayLayer.softWrapColumn);
    const anchor = canResetGeometry && componentBeforeReset?.willResetDisplayLayer();
    if (
      !this.displayLayer.reset(displayLayerParams) &&
      anchor &&
      componentBeforeReset.pendingReflowScrollAnchor === anchor
    ) {
      componentBeforeReset.pendingReflowScrollAnchor = null;
    }

    if (this.component) {
      const component = this.component;
      const updatePromise = component.getNextUpdatePromise();
      // An unchanged wrapping column can leave the view entirely idle, and a
      // synchronous view may have completed its reset already. Keep the same
      // public next-update promise through this call stack, then settle it
      // without waiting for a frame unless another update has been scheduled.
      if (
        !component.updateScheduled &&
        !component.pendingScheduledUpdates &&
        updatePromise !== pendingUpdatePromise
      ) {
        queueMicrotask(() => {
          if (
            !component.updateScheduled &&
            !component.pendingScheduledUpdates &&
            component.nextUpdatePromise === updatePromise
          )
            component.resolveNextUpdatePromise();
        });
      }
      return updatePromise;
    } else {
      return Promise.resolve();
    }
  }

  updateAutoIndent(value, finish) {
    this.autoIndent = value;
    if (finish) this.finishUpdate();
  }

  updateAutoIndentOnPaste(value, finish) {
    this.autoIndentOnPaste = value;
    if (finish) this.finishUpdate();
  }

  updateUndoGroupingInterval(value, finish) {
    this.undoGroupingInterval = value;
    if (finish) this.finishUpdate();
  }

  updateWheelScrollMultiplier(value, finish) {
    this.wheelScrollMultiplier = value;
    if (finish) this.finishUpdate();
  }

  updateSmoothScrolling(value, finish) {
    this.smoothScrolling = value;
    if (this.component && !this.getSmoothScrolling()) this.component.stopSmoothScrolling();
    if (finish) this.finishUpdate();
  }

  updateWheelScrollDuration(value, finish) {
    this.wheelScrollDuration = value;
    if (finish) this.finishUpdate();
  }

  updateCommandScrollDuration(value, finish) {
    this.commandScrollDuration = value;
    if (finish) this.finishUpdate();
  }

  updateAltWheelScrollMultiplier(value, finish) {
    this.altWheelScrollMultiplier = value;
    if (finish) this.finishUpdate();
  }

  updateCommandScrollDistance(value, finish) {
    this.commandScrollDistance = value;
    if (finish) this.finishUpdate();
  }

  updateSoftWrapDebounceInterval(value, finish) {
    this.softWrapDebounceInterval = value;
    if (finish) this.finishUpdate();
  }

  updateEncoding(value, finish) {
    this.buffer.setEncoding(value);
    if (finish) this.finishUpdate();
  }

  updateSoftTabs(value, finish) {
    if (value !== this.softTabs) {
      require("./text-editor-prepared-indent").cancel(this);
      this.softTabs = value;
    }
    if (finish) this.finishUpdate();
  }

  updateAtomicSoftTabs(value, finish, displayLayerParams = {}) {
    if (value !== this.displayLayer.atomicSoftTabs) {
      displayLayerParams.atomicSoftTabs = value;
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateTabLength(value, finish, displayLayerParams = {}) {
    if (value > 0 && value !== this.displayLayer.tabLength) {
      require("./text-editor-prepared-indent").cancel(this);
      displayLayerParams.tabLength = value;
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateSoftWrapped(value, finish, displayLayerParams = {}) {
    if (value !== this.softWrapped) {
      this.softWrapped = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
      this.notifySoftWrapState();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateSoftWrapHangingIndentLength(value, finish, displayLayerParams = {}) {
    if (value !== this.displayLayer.softWrapHangingIndent) {
      displayLayerParams.softWrapHangingIndent = value;
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateSoftWrapMinColumn(value, finish, displayLayerParams = {}) {
    if (value !== this.softWrapMinColumn) {
      this.softWrapMinColumn = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateSoftWrapMaxColumn(value, finish, displayLayerParams = {}) {
    if (value !== this.softWrapMaxColumn) {
      this.softWrapMaxColumn = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updatePreferredLineLength(value, finish, displayLayerParams = {}) {
    if (value !== this.preferredLineLength) {
      this.preferredLineLength = value;
      this.emitter.emit("did-change-preferred-line-length", value);
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateUnwrappedLineLengthLimit(value, finish, displayLayerParams = {}) {
    if (value !== this.unwrappedLineLengthLimit) {
      this.unwrappedLineLengthLimit = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateMini(value, finish, displayLayerParams = {}) {
    if (value !== this.mini) {
      this.mini = value;
      this.emitter.emit("did-change-mini", value);
      displayLayerParams.invisibles = this.getInvisibles();
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
      if (this.mini) {
        for (let decoration of this.cursorLineDecorations) {
          decoration.destroy();
        }
        this.cursorLineDecorations = null;
      } else {
        this.decorateCursorLine();
      }
      if (this.component != null) {
        this.component.scheduleUpdate();
      }
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateReadOnly(value, finish) {
    if (value !== this.readOnly) {
      this.readOnly = value;
      if (this.component != null) {
        this.component.element.toggleAttribute("readonly", Boolean(value));
        this.component.scheduleUpdate();
      }
      this.emitter.emit("did-change-read-only", value);
    }
    if (finish) this.finishUpdate();
  }

  updateKeyboardInputEnabled(value, finish) {
    if (value !== this.keyboardInputEnabled) {
      this.keyboardInputEnabled = value;
      if (this.component != null) {
        this.component.scheduleUpdate();
      }
    }
    if (finish) this.finishUpdate();
  }

  updatePlaceholderText(value, finish) {
    if (value !== this.placeholderText) {
      this.placeholderText = value;
      this.emitter.emit("did-change-placeholder-text", value);
    }
    if (finish) this.finishUpdate();
  }

  updateLineNumberGutterVisible(value, finish) {
    if (value !== this.lineNumberGutterVisible) {
      if (value) {
        this.lineNumberGutter.show();
      } else {
        this.lineNumberGutter.hide();
      }
      this.emitter.emit("did-change-line-number-gutter-visible", this.lineNumberGutter.isVisible());
    }
    if (finish) this.finishUpdate();
  }

  updateShowLineNumbers(value, finish) {
    if (value !== this.showLineNumbers) {
      this.showLineNumbers = value;
      if (this.component != null) {
        this.component.scheduleUpdate();
      }
    }
    if (finish) this.finishUpdate();
  }

  updateShowInvisibles(value, finish, displayLayerParams = {}) {
    if (value !== this.showInvisibles) {
      this.showInvisibles = value;
      displayLayerParams.invisibles = this.getInvisibles();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateInvisibles(value, finish, displayLayerParams = {}) {
    if (!_.isEqual(value, this.invisibles)) {
      this.invisibles = value;
      displayLayerParams.invisibles = this.getInvisibles();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateEditorWidthInChars(value, finish, displayLayerParams = {}) {
    if (value > 0 && value !== this.editorWidthInChars) {
      this.editorWidthInChars = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateWidth(value, finish, displayLayerParams = {}) {
    if (value !== this.width) {
      this.width = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateScrollPastEnd(value, finish) {
    if (value !== this.scrollPastEnd) {
      this.scrollPastEnd = value;
      if (this.component) this.component.scheduleUpdate();
    }
    if (finish) this.finishUpdate();
  }

  updateAutoHight(value, finish, displayLayerParams = {}) {
    if (value !== this.autoHeight) {
      this.autoHeight = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
      this.notifySoftWrapState();
      this.scheduleComponentUpdate();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  updateAutoWidth(value, finish, displayLayerParams = {}) {
    if (value !== this.autoWidth) {
      this.autoWidth = value;
      displayLayerParams.softWrapColumn = this.getSoftWrapColumn();
      this.scheduleComponentUpdate();
    }
    if (finish) this.finishUpdate(displayLayerParams);
  }

  scheduleComponentUpdate() {
    if (this.component) this.component.scheduleUpdate();
  }

  serialize() {
    return {
      deserializer: "TextEditor",
      version: SERIALIZATION_VERSION,

      displayLayerId: this.displayLayer.id,
      selectionsMarkerLayerId: this.selectionsMarkerLayer.id,
      viewState: this.serializeViewState(),
      foldedBufferRanges: this.displayLayer.foldRangesSnapshot().map((range) => range.serialize()),

      initialScrollTopRow: this.getScrollTopRow(),
      initialScrollLeftColumn: this.getScrollLeftColumn(),

      tabLength: this.displayLayer.tabLength,
      atomicSoftTabs: this.displayLayer.atomicSoftTabs,
      softWrapHangingIndentLength: this.displayLayer.softWrapHangingIndent,

      id: this.id,
      bufferId: this.buffer.id,
      softTabs: this.softTabs,
      softWrapped: this.softWrapped,
      largeFileOptimizations: this.largeFileOptimizations,
      largeDocumentWrapEnabled: this.largeDocumentWrapEnabled,
      largeDocumentCostActive: this.largeDocumentCostActive,
      softWrapMinColumn: this.softWrapMinColumn,
      softWrapMaxColumn: this.softWrapMaxColumn,
      preferredLineLength: this.preferredLineLength,
      mini: this.mini,
      readOnly2: this.readOnly, // readOnly encompassed both readOnly and keyboardInputEnabled
      keyboardInputEnabled: this.keyboardInputEnabled,
      editorWidthInChars: this.editorWidthInChars,
      width: this.width,
      unwrappedLineLengthLimit: this.unwrappedLineLengthLimit,
      invisibles: this.invisibles,
      showInvisibles: this.showInvisibles,
      scrollPastEnd: this.scrollPastEnd,
      autoHeight: this.autoHeight,
      autoWidth: this.autoWidth,
    };
  }

  /**
   * @category View State
   */

  /**
   * @public
   * @status extended
   *
   * Capture the cursor, selection, and viewport state without references to
   * this editor's buffer or marker layers. The returned object can be passed
   * through JSON and restored on another editor for the same text.
   *
   * @returns {Object}
   */
  serializeViewState() {
    const state = {
      selections: this.getSelections().map((selection) => ({
        range: selection.getBufferRange().serialize(),
        reversed: selection.isReversed(),
      })),
      scrollTopRow: this.getScrollTopRow(),
      scrollLeftColumn: this.getScrollLeftColumn(),
    };
    const scrollAnchor = normalizeSerializedScrollAnchor(this.component?.getScrollAnchorForState());
    if (scrollAnchor) state.scrollAnchor = scrollAnchor;
    return state;
  }

  /**
   * @public
   * @status extended
   *
   * Restore state produced by {@link #serializeViewState}. Invalid portions
   * of the state are ignored.
   *
   * @param {Object} state - A portable editor view-state object.
   */
  restoreViewState(state) {
    if (!state || typeof state !== "object") return;

    if (Array.isArray(state.selections) && state.selections.length > 0) {
      const selections = state.selections.map((selection) => {
        const range = normalizeSerializedRange(selection?.range);
        return range ? { range, reversed: selection?.reversed === true } : null;
      });
      if (selections.every(Boolean)) {
        const options = (selection) => ({
          reversed: selection.reversed,
          preserveFolds: true,
          autoscroll: false,
        });
        this.setSelectedBufferRange(selections[0].range, options(selections[0]));
        for (const selection of selections.slice(1)) {
          this.addSelectionForBufferRange(selection.range, options(selection));
        }
      }
    }

    const scrollAnchor = normalizeSerializedScrollAnchor(state.scrollAnchor);
    if (scrollAnchor) {
      this.getElement().component.setScrollAnchor(scrollAnchor, { trackBufferPosition: true });
    } else if (isNonNegativeFiniteNumber(state.scrollTopRow)) {
      this.setScrollTopRow(state.scrollTopRow);
    }
    if (isNonNegativeFiniteNumber(state.scrollLeftColumn)) {
      this.setScrollLeftColumn(state.scrollLeftColumn);
    }
  }

  subscribeToBuffer() {
    this.buffer.retain();
    this.disposables.add(
      require("./text-buffer-marker-finalizers").register(this.buffer, () => {
        if (!this.isDestroyed() && !this.suppressSelectionMerging && this.selections.length > 1)
          this.mergeIntersectingSelections();
      }),
    );
    this.disposables.add(
      this.buffer.onDidChangeText(() => {
        this.notifySoftWrapState();
        this.notifySoftWrapColumn();
      }),
    );
    this.disposables.add(
      this.buffer.onDidChangeLanguageMode(this.handleLanguageModeChange.bind(this)),
    );
    this.disposables.add(
      this.buffer.onDidChangePath(() => {
        this.emitter.emit("did-change-title", this.getTitle());
        this.emitter.emit("did-change-path", this.getPath());
      }),
    );
    this.disposables.add(
      this.buffer.onDidChangeEncoding(() => {
        this.emitter.emit("did-change-encoding", this.getEncoding());
      }),
    );
    this.disposables.add(this.buffer.onDidDestroy(() => this.destroy()));
    this.disposables.add(
      this.buffer.onDidChangeFileState((fileState) => {
        if (!this.hasTerminatedPendingState && fileState !== "unmodified")
          this.terminatePendingState();
      }),
    );
  }

  terminatePendingState() {
    if (!this.hasTerminatedPendingState) this.emitter.emit("did-terminate-pending-state");
    this.hasTerminatedPendingState = true;
  }

  onDidTerminatePendingState(callback) {
    return this.emitter.on("did-terminate-pending-state", callback);
  }

  subscribeToDisplayLayer() {
    this.lastNotifiedSoftWrapColumn = this.displayLayer.softWrapColumn;
    this.disposables.add(
      this.displayLayer.onDidChange((changes) => {
        this.notifySoftWrapColumn();
        if (!changes.every((change) => change.origin === "highlight"))
          this.mergeIntersectingSelections();
        if (this.component) this.component.didChangeDisplayLayer(changes);
        this.emitter.emit(
          "did-change",
          changes.map((change) => new ChangeEvent(change)),
        );
      }),
    );
    this.disposables.add(
      this.displayLayer.onDidReset(() => {
        this.notifySoftWrapColumn();
        this.mergeIntersectingSelections();
        if (this.component) this.component.didResetDisplayLayer();
        this.emitter.emit("did-change", {});
      }),
    );
    this.disposables.add(
      this.selectionsMarkerLayer.onDidCreateMarker(this.addSelection.bind(this)),
    );
    return this.disposables.add(
      this.selectionsMarkerLayer.onDidUpdate(() => {
        this.restoreSelectionCreationOrder();
        if (this.component != null) this.component.didUpdateSelections();
      }),
    );
  }

  /**
   * @public
   * @status essential
   *
   * Destroy this editor, dispose its views and selections, and release its buffer.
   *
   * @category Lifecycle
   */

  destroy() {
    if (this.buffer.atomicEditContext) this.buffer.assertCanEdit();
    if (!this.alive) return;
    this.alive = false;
    if (this.columnSelection) {
      return require("./complete-cleanup")(
        [() => this.columnSelection.cancel(), () => this.#disposeEditor()],
        "Editor and column selection cleanup failed",
      );
    }
    this.#disposeEditor();
  }

  #disposeEditor() {
    this.takeInitialScrollAnchor()?.dispose();
    // Release the attached component while it is still reachable from the
    // element. DOM removal may happen later, after these references are cleared.
    this.component?.didDetach();
    this.disposables.dispose();
    this.displayLayer.destroy();
    for (let selection of this.selections.slice()) {
      selection.destroy();
    }
    this.buffer.release();
    this.gutterContainer.destroy();
    this.emitter.emit("did-destroy");
    this.emitter.clear();
    if (this.component) this.component.element.component = null;
    this.component = null;
    this.lineNumberGutter.element = null;
  }

  isAlive() {
    return this.alive;
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this editor has been destroyed.
   *
   * @returns {Boolean} Whether the editor has been destroyed.
   * @category Lifecycle
   */

  isDestroyed() {
    return !this.alive;
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when the buffer's title has changed.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when the buffer's path, and therefore title, has changed.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the callback synchronously when the display changes, including
   * text edits, folding, wrapping and prepared syntax highlighting. Subscribe
   * to {@link TextBuffer#onDidChangeText} for changes to source text only.
   *
   * Ranges reported for text changes carry the buffer's `origin`: `edit`,
   * `undo`, `redo`, `reload`, or `mixed`. Color-only display updates use `highlight`.
   * A complete display reset reports an empty object instead of range changes.
   * For buffer-coordinate transactions, subscribe to
   * {@link TextBuffer#onDidChange} on {@link #getBuffer} instead.
   *
   * Because observers are invoked synchronously, it's important not to perform
   * any expensive operations via this method. Consider {@link #onDidStopChanging} to
   * delay expensive operations until after changes stop occurring.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke `callback` when the buffer's contents change. It is
   * emit asynchronously 300ms after the last buffer change. This is a good place
   * to handle changes to the buffer without compromising typing performance.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStopChanging(callback) {
    return this.getBuffer().onDidStopChanging(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when a {@link Cursor} is moved. If there are
   * multiple cursors, your callback will be called for each cursor.
   *
   * @param {Function} callback
   * @param {Object} callback.event
   * @param {Point} callback.event.oldBufferPosition
   * @param {Point} callback.event.oldScreenPosition
   * @param {Point} callback.event.newBufferPosition
   * @param {Point} callback.event.newScreenPosition
   * @param {Boolean} callback.event.textChanged
   * @param {String} callback.event.origin - `edit`, `undo`, `redo`, `reload`, or `mixed`; identifies history replay and buffer reloads independently of `textChanged`.
   * @param {Cursor} callback.event.cursor - that triggered the event
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeCursorPosition(callback) {
    this.prepareSelectionScreenObservation();
    return this.emitter.on("did-change-cursor-position", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls the callback synchronously when a cursor moves in buffer coordinates.
   * This observer does not require the editor's screen geometry.
   *
   * @param {Function} callback
   * @param {Object} callback.event
   * @param {Point} callback.event.oldBufferPosition
   * @param {Point} callback.event.newBufferPosition
   * @param {Boolean} callback.event.textChanged - Whether a buffer edit moved the cursor.
   * @param {String} callback.event.origin - The origin of the marker change.
   * @param {Cursor} callback.event.cursor - The cursor that moved.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeCursorBufferPosition(callback) {
    return this.emitter.on("did-change-cursor-buffer-position", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when a selection's screen range changes.
   *
   * @param {Function} callback
   * @param {Object} callback.event
   * @param {Range} callback.event.oldBufferRange
   * @param {Range} callback.event.oldScreenRange
   * @param {Range} callback.event.newBufferRange
   * @param {Range} callback.event.newScreenRange
   * @param {Boolean} callback.event.textChanged - whether a buffer text change moved the selection.
   * @param {String} callback.event.origin - `edit`, `undo`, `redo`, `reload`, or `mixed`; identifies history replay and buffer reloads independently of `textChanged`.
   * @param {Selection} callback.event.selection - that triggered the event
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeSelectionRange(callback) {
    this.prepareSelectionScreenObservation();
    return this.emitter.on("did-change-selection-range", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls the callback synchronously when a selection's buffer range or validity changes.
   * Screen-only changes do not trigger this observer.
   *
   * @param {Function} callback
   * @param {Object} callback.event
   * @param {Range} callback.event.oldBufferRange
   * @param {Range} callback.event.newBufferRange
   * @param {Boolean} callback.event.textChanged - Whether a buffer edit moved the selection.
   * @param {String} callback.event.origin - The origin of the marker change.
   * @param {Selection} callback.event.selection - The selection that changed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeSelectionBufferRange(callback) {
    return this.emitter.on("did-change-selection-buffer-range", callback);
  }

  /**
   * @public
   * @status experimental
   *
   * Read the current drag geometry without enumerating selections. The
   * immutable anchor and head are screen positions, including virtual space.
   * bufferPosition is the moving head clipped to actual text. The rectangle
   * describes intent and can span rows too short to produce a selection.
   *
   * @returns {Object|null} A snapshot with kind, anchor, head, bufferPosition and preserve, or null outside a preview.
   */
  getSelectionPreview() {
    return this.selectionPreview ?? null;
  }

  /**
   * @public
   * @status experimental
   *
   * Observe preview changes before the selection list is materialized.
   * The final null follows publication or cancellation. A preview never
   * emits committed cursor events or changes the targets of editor queries.
   *
   * @param {Function} callback - Receives the current snapshot or null.
   * @returns {Disposable} Subscription to preview changes.
   */
  onDidChangeSelectionPreview(callback) {
    return this.emitter.on("did-change-selection-preview", callback);
  }

  /**
   * @public
   * @status experimental
   *
   * Get inclusive runs of rows that would receive cursors or selected text.
   * Skips short lines and includes retained selections. Buffer rows retain
   * repeated cursors on wrapped lines. The result is shared across observers.
   * @returns {Object|null} Immutable cursorRows and selectionRows in screen coordinates,
   * bufferRows in buffer coordinates, lastCursorRow and lastSelection on screen,
   * cursorCount, activeRange in buffer coordinates and reversed, or null
   * when the gesture leaves the current selection unchanged.
   */
  getSelectionPreviewRows() {
    return this.columnSelection?.previewRows() ?? null;
  }

  /**
   * @public
   * @status experimental
   *
   * Read the active selection and cursor count for a status display.
   * During a gesture this uses the same clipped ranges as publication.
   * @returns {Object} Buffer range, head, tail and cursorCount.
   */
  getDisplaySelection() {
    const preview = this.getSelectionPreviewRows();
    const selection = preview ? null : this.getLastSelection();
    const range = preview?.activeRange ?? selection.getBufferRange();
    const reversed = preview?.reversed ?? selection.isReversed();
    return {
      range,
      head: reversed ? range.start : range.end,
      tail: reversed ? range.end : range.start,
      cursorCount: preview?.cursorCount ?? this.getCursorCount(),
    };
  }

  /**
   * @public
   * @status experimental
   *
   * Observe both committed selections and temporary previews. Read the
   * latest display selection in the view's next scheduled update.
   * @param {Function} callback - Signals that the display needs an update.
   * @returns {Disposable} Subscription to both event sources.
   */
  onDidChangeDisplaySelection(callback) {
    return new CompositeDisposable(
      this.selectionsMarkerLayer.onDidUpdate(callback),
      this.onDidChangeSelectionPreview(callback),
    );
  }

  setSelectionPreview(preview) {
    this.selectionPreview = preview;
    if (this.isAlive()) this.emitter.emit("did-change-selection-preview", preview);
  }

  /**
   * @public
   * @status experimental
   *
   * Read the moving preview head or the last committed cursor for a view
   * that follows the current symbol or section.
   * @returns {Point} Buffer position of the displayed cursor.
   */
  getDisplayCursorBufferPosition() {
    return this.selectionPreview ? this.getDisplaySelection().head : this.getCursorBufferPosition();
  }

  /**
   * @public
   * @status experimental
   *
   * Follow one display position across preview and committed cursor changes.
   * While a block is being published its intermediate cursors are skipped.
   * @param {Function} callback - Receives the new buffer position.
   * @returns {Disposable} Subscription to display cursor changes.
   */
  onDidChangeDisplayCursorBufferPosition(callback) {
    let last = this.getDisplayCursorBufferPosition();
    const update = () => {
      if (!this.isAlive() || !this.cursors.length) return;
      const position = this.getDisplayCursorBufferPosition();
      if (last.isEqual(position)) return;
      last = position;
      callback(position);
    };
    return new CompositeDisposable(
      this.onDidChangeSelectionPreview(update),
      this.onDidChangeSelectionSet(update),
    );
  }

  /**
   * @public
   * @status experimental
   *
   * Observe the complete set of committed selections. Synchronous editor
   * transactions and decoration batches coalesce changes into one signal.
   * Individual cursor and selection events still fire in their original order.
   * @param {Function} callback - Receives textChanged (all changes followed
   * text edits) and rangesChanged (membership or unoriented ranges changed).
   * @returns {Disposable} Subscription to selection changes.
   */
  onDidChangeSelectionSet(callback) {
    return this.emitter.on("did-change-selection-set", callback);
  }

  batchSelectionChanges(fn) {
    if (this.selectionBatch) return fn();
    this.selectionBatch = true;
    try {
      return fn();
    } finally {
      this.selectionBatch = false;
      const change = this.pendingSelectionChange;
      this.pendingSelectionChange = null;
      if (change && this.isAlive()) this.emitter.emit("did-change-selection-set", change);
    }
  }

  selectionSetChanged(textChanged = false, rangesChanged = true) {
    if (!this.emitter.listenerCountForEventName("did-change-selection-set")) return;
    const change = this.pendingSelectionChange ?? { textChanged: true, rangesChanged: false };
    change.textChanged &&= textChanged;
    change.rangesChanged ||= rangesChanged;
    if (this.selectionBatch) this.pendingSelectionChange = change;
    else this.emitter.emit("did-change-selection-set", change);
  }

  hasSelectionScreenObservers() {
    return (
      this.emitter.listenerCountForEventName("did-change-cursor-position") > 0 ||
      this.emitter.listenerCountForEventName("did-change-selection-range") > 0
    );
  }

  prepareSelectionScreenObservation() {
    if (this.hasSelectionScreenObservers()) return;
    for (const selection of this.selections) selection.marker.refreshScreenChangeSnapshot();
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when soft wrap was enabled or disabled.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeSoftWrapped(callback) {
    return this.emitter.on("did-change-soft-wrapped", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the effective soft-wrap column changes, after
   * the display layer has adopted the new column. Unwrapped large documents
   * report `Infinity`.
   *
   * @param {Function} callback
   * @param {Number} callback.column - The new wrapping column.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeSoftWrapColumn(callback) {
    return this.emitter.on("did-change-soft-wrap-column", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the preferred formatting and guide column changes.
   *
   * @param {Function} callback
   * @param {Number} callback.column - The new preferred line length.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangePreferredLineLength(callback) {
    return this.emitter.on("did-change-preferred-line-length", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when overtype (overwrite) mode is enabled or
   * disabled for this editor.
   *
   * @param {Function} callback
   * @param {Boolean} callback.overtypeMode - indicating the new state.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeOvertypeMode(callback) {
    return this.emitter.on("did-change-overtype-mode", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the buffer's encoding has changed.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeEncoding(callback) {
    return this.emitter.on("did-change-encoding", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the grammar that interprets and
   * colorizes the text has been changed. Immediately calls your callback with
   * the current grammar.
   *
   * @param {Function} callback
   * @param {TreeSitterGrammar|Object} callback.grammar - A Tree-sitter grammar or the null grammar sentinel.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeGrammar(callback) {
    callback(this.getGrammar());
    return this.onDidChangeGrammar(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the grammar that interprets and
   * colorizes the text has been changed.
   *
   * @param {Function} callback
   * @param {TreeSitterGrammar|Object} callback.grammar - A Tree-sitter grammar or the null grammar sentinel.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeGrammar(callback) {
    return this.buffer.onDidChangeLanguageMode((newMode, oldMode) => {
      if (!isSyntaxSizeTransition(newMode, oldMode)) callback(newMode.grammar);
    });
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the value of {@link #getFileState} changes.
   *
   * @param {Function} callback - to be called with the new state string from {@link #getFileState}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeFileState(callback) {
    return this.getBuffer().onDidChangeFileState(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` before text has been inserted.
   *
   * @param {Function} callback
   * @param {Object} callback.event - event `Object`
   * @param {String} callback.event.text - text to be inserted
   * @param {Function} callback.event.cancel - Call to prevent the text from being inserted
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillInsertText(callback) {
    return this.emitter.on("will-insert-text", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` after text has been inserted.
   * Called once per published insertion. Worker-backed automatic indentation is
   * prepared before publication, including Enter, typing and multiline paste.
   * Cancelled preparation emits no insertion. Independent single-line multicursor
   * edits publish in buffer order after the whole batch has been applied.
   *
   * @param {Function} callback
   * @param {Object} callback.event - event `Object`
   * @param {String} callback.event.text - Inserted text; prepared source events materialize this lazily.
   * @param {Object} [callback.event.textSource] - Immutable inserted source on prepared source events.
   * @param {Range} callback.event.range - Range at notification time; later edits may move it.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidInsertText(callback) {
    return this.emitter.on("did-insert-text", callback);
  }

  /**
   * @public
   * @status experimental
   *
   * Observe an editor input after its text and automatic indentation are applied.
   * Programmatic buffer and editor mutations do not emit this event.
   * @param {Function} callback - Receives the input kind, optional text, buffer
   *   revisions before and after, and committed changes in application order.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidSettleTextInput(callback) {
    return this.emitter.on("did-settle-text-input", callback);
  }

  /**
   * @public
   * @status experimental
   *
   * Whether the editor is publishing text on behalf of a user input.
   * @returns {Boolean}
   */
  isApplyingTextInput() {
    return require("./text-editor-input-queue").isApplyingTextInput(this);
  }

  /**
   * @public
   * @status experimental
   *
   * Queue a user input from an editor surface and report its committed edits.
   * @param {Object} input - A `kind` of `insert`, `delete`, `paste` or
   *   `composition`, with optional `text` from the input event.
   * @param {Function} operation - An editor operation, possibly asynchronous.
   * @returns {*} The operation's result, or a promise for it.
   */
  dispatchTextInput(input, operation) {
    return require("./text-editor-input-queue")(this, operation, input);
  }

  /**
   * @public
   * @status experimental
   *
   * Contribute synchronous edits to an insertion before its final indentation
   * and publication. Edit only the supplied editor: worker-backed input uses a
   * private candidate. This hook also runs inside ordinary insertion transactions.
   *
   * @param {Function} callback - Synchronous callback; promises are rejected.
   * @param {Object} callback.event - The insertion being prepared.
   * @param {TextEditor} callback.event.editor - Editor to modify during this callback.
   * @param {Range} callback.event.range - Inserted range before callback edits.
   * @param {String} callback.event.text - Inserted text; source-backed events materialize lazily.
   * @param {Object} [callback.event.textSource] - Immutable inserted source; inspect its length before materializing.
   * @returns {Disposable} Subscription to insertion preparation.
   */
  onWillPublishTextInsertion(callback) {
    return this.emitter.on("will-publish-text-insertion", (event) => {
      const result = callback(event);
      if (result?.then) {
        Promise.resolve(result).catch(() => {});
        throw new TypeError("Insertion preparation callbacks must be synchronous");
      }
    });
  }

  emitWillPublishTextInsertion(event, target = this) {
    if (!this.emitter.listenerCountForEventName("will-publish-text-insertion")) return;
    // Ordinary string insertions only carry two data properties. Keep
    // descriptor copying for lazy, source-backed events.
    if (!("textSource" in event)) {
      this.emitter.emit(
        "will-publish-text-insertion",
        Object.defineProperty({ ...event }, "editor", { value: target, enumerable: true }),
      );
      return;
    }
    this.emitter.emit(
      "will-publish-text-insertion",
      Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(event),
          editor: { value: target, enumerable: true },
        },
      ),
    );
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback after the buffer is saved to disk.
   *
   * @param {Function} callback - to be called after the buffer is saved.
   * @param {Object} callback.event - with the following keys:
   * @param {String} callback.event.path - The path to which the buffer was saved.
   * @param {Boolean} [callback.event.autoSave] - Present and `true` when the save was marked as automatic.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidSave(callback) {
    return this.getBuffer().onDidSave(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the editor is destroyed.
   *
   * @param {Function} callback - to be called when the editor is destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    return this.emitter.once("did-destroy", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Cursor} is added to the editor.
   * Immediately calls your callback for each existing cursor.
   *
   * @param {Function} callback
   * @param {Cursor} callback.cursor - that was added
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeCursors(callback) {
    this.createLastSelectionIfNeeded();
    this.cursors.slice().forEach(callback);
    return this.onDidAddCursor(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Cursor} is added to the editor.
   *
   * @param {Function} callback
   * @param {Cursor} callback.cursor - that was added
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddCursor(callback) {
    return this.emitter.on("did-add-cursor", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Cursor} is removed from the editor.
   *
   * @param {Function} callback
   * @param {Cursor} callback.cursor - that was removed
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveCursor(callback) {
    return this.emitter.on("did-remove-cursor", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Selection} is added to the editor.
   * Immediately calls your callback for each existing selection.
   *
   * @param {Function} callback
   * @param {Selection} callback.selection - that was added
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeSelections(callback) {
    this.createLastSelectionIfNeeded();
    this.selections.slice().forEach(callback);
    return this.onDidAddSelection(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Selection} is added to the editor.
   *
   * @param {Function} callback
   * @param {Selection} callback.selection - that was added
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddSelection(callback) {
    return this.emitter.on("did-add-selection", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Selection} is removed from the editor.
   *
   * @param {Function} callback
   * @param {Selection} callback.selection - that was removed
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveSelection(callback) {
    return this.emitter.on("did-remove-selection", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` with each {@link Decoration} added to the editor.
   * Calls your `callback` immediately for any existing decorations.
   *
   * @param {Function} callback
   * @param {Decoration} callback.decoration
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeDecorations(callback) {
    return this.decorationManager.observeDecorations(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Decoration} is added to the editor.
   *
   * @param {Function} callback
   * @param {Decoration} callback.decoration - that was added
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddDecoration(callback) {
    return this.decorationManager.onDidAddDecoration(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when a {@link Decoration} is removed from the editor.
   *
   * @param {Function} callback
   * @param {Decoration} callback.decoration - that was removed
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveDecoration(callback) {
    return this.decorationManager.onDidRemoveDecoration(callback);
  }

  // Called by DecorationManager when a decoration is added.
  didAddDecoration(decoration) {
    if (this.component && decoration.isType("block")) {
      this.component.addBlockDecoration(decoration);
    }
  }

  /**
   * @public
   * @status extended
   *
   * Calls your `callback` when the placeholder text is changed.
   *
   * @param {Function} callback
   * @param {String|undefined} callback.placeholderText - new text
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangePlaceholderText(callback) {
    return this.emitter.on("did-change-placeholder-text", callback);
  }

  onDidRequestAutoscroll(callback) {
    return this.emitter.on("did-request-autoscroll", callback);
  }

  onDidChangeIcon(callback) {
    return this.emitter.on("did-change-icon", callback);
  }

  onDidUpdateDecorations(callback) {
    return this.decorationManager.onDidUpdateDecorations(callback);
  }

  // Retrieves the current buffer's URI.
  getURI() {
    return this.buffer.getUri();
  }

  // Create an {@link TextEditor} with its initial state based on this object
  copy() {
    const displayLayer = this.displayLayer.copy();
    const selectionsMarkerLayer = displayLayer.getMarkerLayer(
      this.buffer.getMarkerLayer(this.selectionsMarkerLayer.id).copy().id,
    );
    const softTabs = this.getSoftTabs();
    const initialScrollTopRow = this.getScrollTopRow();
    // Capture a buffer-based anchor so the copy shows the same visual position
    // even when it lands in a pane with a different width (and thus soft wrap).
    const initialScrollAnchor = this.component?.getScrollAnchorForState();
    return new TextEditor({
      buffer: this.buffer,
      selectionsMarkerLayer,
      softTabs,
      suppressCursorCreation: true,
      tabLength: this.getTabLength(),
      initialScrollTopRow,
      initialScrollLeftColumn: this.getScrollLeftColumn(),
      initialScrollAnchor,
      assert: this.assert,
      displayLayer,
      grammar: this.getGrammar(),
      editorWidthInChars: this.getEditorWidthInChars(),
      autoWidth: this.autoWidth,
      autoHeight: this.autoHeight,
      // Inherit scrollPastEnd so a copy scrolled into the past-end zone has the
      // room to restore the same visual position instead of clamping.
      scrollPastEnd: this.scrollPastEnd,
      // Inherit the soft-wrap state so the copy keeps the same screen geometry;
      // otherwise it would unwrap on first render and land at a wrong scroll
      // position even though the copied display layer was wrapped.
      softWrapped: this.softWrapped,
      softWrapMinColumn: this.softWrapMinColumn,
      softWrapMaxColumn: this.softWrapMaxColumn,
      largeFileOptimizations: this.largeFileOptimizations,
      largeDocumentWrapEnabled: this.largeDocumentWrapEnabled,
      largeDocumentCostActive: this.largeDocumentCostActive,
      unwrappedLineLengthLimit: this.unwrappedLineLengthLimit,
      preferredLineLength: this.preferredLineLength,
    });
  }

  // Controls visibility based on the given `Boolean`.
  setVisible(visible) {
    this.displayLayer.setScreenMarkerNotificationsDeferred(
      !visible && !this.component?.canMeasureOffscreenAutoHeight(),
    );
    if (visible) {
      const languageMode = this.buffer.getLanguageMode();
      if (languageMode.startTokenizing) languageMode.startTokenizing();
    }
  }

  setMini(mini) {
    this.updateMini(mini, true);
  }

  isMini() {
    return this.mini;
  }

  /**
   * @public
   * @status essential
   *
   * Enable or disable read-only mode for this editor.
   *
   * @param {Boolean} readOnly - Whether text mutations require an explicit bypass.
   * @category Editing Behavior
   */

  setReadOnly(readOnly) {
    this.updateReadOnly(readOnly, true);
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this editor rejects text changes without an explicit bypass.
   *
   * @returns {Boolean} Whether the editor is read-only.
   * @category Editing Behavior
   */

  isReadOnly() {
    return this.readOnly;
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback when this editor starts or stops rejecting text edits.
   * @param {Function} callback - Receives the current read-only Boolean.
   * @returns {Disposable} Removes the subscription.
   * @category Event Subscription
   */
  onDidChangeReadOnly(callback) {
    return this.emitter.on("did-change-read-only", callback);
  }

  enableKeyboardInput(enabled) {
    this.updateKeyboardInputEnabled(enabled, true);
  }

  isKeyboardInputEnabled() {
    return this.keyboardInputEnabled;
  }

  onDidChangeMini(callback) {
    return this.emitter.on("did-change-mini", callback);
  }

  setLineNumberGutterVisible(lineNumberGutterVisible) {
    this.updateLineNumberGutterVisible(lineNumberGutterVisible, true);
  }

  isLineNumberGutterVisible() {
    return this.lineNumberGutter.isVisible();
  }

  anyLineNumberGutterVisible() {
    return this.getGutters().some((gutter) => gutter.type === "line-number" && gutter.visible);
  }

  onDidChangeLineNumberGutterVisible(callback) {
    return this.emitter.on("did-change-line-number-gutter-visible", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when a {@link Gutter} is added to the editor.
   * Immediately calls your callback for each existing gutter.
   *
   * @param {Function} callback
   * @param {Gutter} callback.gutter - that currently exists/was added.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeGutters(callback) {
    return this.gutterContainer.observeGutters(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when a {@link Gutter} is added to the editor.
   *
   * @param {Function} callback
   * @param {Gutter} callback.gutter - that was added.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddGutter(callback) {
    return this.gutterContainer.onDidAddGutter(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Calls your `callback` when a {@link Gutter} is removed from the editor.
   *
   * @param {Function} callback
   * @param {String} callback.name - The name of the {@link Gutter} that was removed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveGutter(callback) {
    return this.gutterContainer.onDidRemoveGutter(callback);
  }

  // Set the number of characters that can be displayed horizontally in the
  // editor.
  //
  // * `editorWidthInChars` A `Number` representing the width of the
  // {@link TextEditorElement} in characters.
  setEditorWidthInChars(editorWidthInChars) {
    this.updateEditorWidthInChars(editorWidthInChars, true);
  }

  // Returns the editor width in characters.
  getEditorWidthInChars() {
    if (this.width != null && this.defaultCharWidth > 0) {
      return Math.max(0, Math.floor(this.width / this.defaultCharWidth));
    } else {
      return this.editorWidthInChars;
    }
  }

  /**
   * @category Buffer
   */

  /**
   * @public
   * @status essential
   *
   * Retrieves the current {@link TextBuffer}.
   * @returns {TextBuffer} The buffer shared by this editor.
   */
  getBuffer() {
    return this.buffer;
  }

  /**
   * @category File Details
   */

  /**
   * @public
   * @status essential
   *
   * Get the editor's title for display in other parts of the
   * UI such as the tabs.
   *
   * If the editor's buffer is saved, its title is the file name. If it is
   * unsaved, its title is "untitled".
   *
   * @returns {String}
   */
  getTitle() {
    return this.getFileName() || "untitled";
  }

  /**
   * @public
   * @status essential
   *
   * Get unique title for display in other parts of the UI, such as
   * the window title.
   *
   * If the editor's buffer is unsaved, its title is "untitled"
   * If the editor's buffer is saved, its unique title is formatted as one
   * of the following,
   * * `filename` when it is the only editing buffer with this file name.
   * * `filename — unique-dir-prefix` when other buffers have this file name.
   *
   * @returns {String}
   */
  getLongTitle() {
    if (!this.getPath()) return "untitled";
    // A long title is a property of the whole set of open editors \u2014 it says
    // what distinguishes this one from the others sharing its file name \u2014 so
    // the workspace computes them all together and hands them out. An editor
    // the workspace does not hold has nothing to be distinguished from.
    const longTitle = lumine.workspace?.getLongTitles?.().get(this);
    return longTitle ?? this.getFileName();
  }

  // Long titles for every editor given, as a Map. Editors are grouped by file
  // name, and within a group each one is labelled by the shortest tail of its
  // directory that no other member of the group shares.
  //
  // The number of leading segments to drop is derived from two per-position
  // facts about the group \u2014 how many members carry each value, and whether any
  // member's path ends there \u2014 rather than by comparing each member against
  // every other. Comparing pairwise is quadratic in the size of the group, and
  // the group can be every editor open: a project's worth of `LICENSE` files
  // is one group.
  static computeLongTitles(editors) {
    const groups = new Map();
    for (const editor of editors) {
      if (!editor.getPath()) continue;
      const fileName = editor.getFileName();
      let group = groups.get(fileName);
      if (group === undefined) groups.set(fileName, (group = []));
      group.push(editor);
    }

    const longTitles = new Map();
    for (const [fileName, group] of groups) {
      if (group.length === 1) {
        longTitles.set(group[0], fileName);
        continue;
      }

      const segmentsByEditor = group.map((editor) => editor.getTildifiedDirectorySegments());
      let deepest = 0;
      for (const segments of segmentsByEditor) deepest = Math.max(deepest, segments.length);

      // Per position: how many members carry each value, and whether any
      // member's path ends immediately after it.
      const countsByPosition = [];
      const endsAtPosition = new Array(deepest).fill(false);
      for (let position = 0; position < deepest; position++) countsByPosition.push(new Map());
      for (const segments of segmentsByEditor) {
        for (let position = 0; position < deepest; position++) {
          const counts = countsByPosition[position];
          const segment = segments[position];
          counts.set(segment, (counts.get(segment) ?? 0) + 1);
        }
        if (segments.length > 0) endsAtPosition[segments.length - 1] = true;
      }

      for (let index = 0; index < group.length; index++) {
        const mySegments = segmentsByEditor[index];
        let commonPathSegmentCount;
        for (let position = 0, { length } = mySegments; position < length; position++) {
          const sharedHere = countsByPosition[position].get(mySegments[position]) ?? 0;
          // Someone's path ends here, or someone differs from mine here.
          if (endsAtPosition[position] || sharedHere < group.length) {
            commonPathSegmentCount = position;
            break;
          }
        }
        longTitles.set(
          group[index],
          `${fileName} \u2014 ${path.join(...mySegments.slice(commonPathSegmentCount))}`,
        );
      }
    }

    return longTitles;
  }

  // This editor's directory as `~`-abbreviated path segments, remembered until
  // its path changes. Every editor sharing a file name recomputes these for
  // every other one each time a long title is asked for, so with many
  // same-named files open — a project's worth of `LICENSE`, say — the
  // conversion runs orders of magnitude more often than the paths change.
  getTildifiedDirectorySegments() {
    const directoryPath = this.getDirectoryPath();
    if (this.tildifiedSegmentsForPath !== directoryPath) {
      this.tildifiedSegmentsForPath = directoryPath;
      this.tildifiedSegments = fs.tildify(directoryPath).split(path.sep);
    }
    return this.tildifiedSegments;
  }

  /**
   * @public
   * @status essential
   *
   * Get the backing path of this editor's text buffer.
   *
   * @returns {String|undefined} The backing path, or undefined when the buffer has no backing file.
   */
  getPath() {
    return this.buffer.getPath();
  }

  getFileName() {
    const fullPath = this.getPath();
    if (fullPath) return path.basename(fullPath);
  }

  getDirectoryPath() {
    const fullPath = this.getPath();
    if (fullPath) return path.dirname(fullPath);
  }

  /**
   * @public
   * @status extended
   *
   * Get the character encoding used by this editor's text buffer.
   *
   * @returns {String} character set encoding of this editor's text buffer.
   */
  getEncoding() {
    return this.buffer.getEncoding();
  }

  /**
   * @public
   * @status extended
   *
   * Get structured metadata for the current text, including unsaved edits.
   * This implements the optional pane-item metadata protocol. File-system
   * properties belong to the inspector's shared file section.
   *
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels the metadata request.
   * @returns {Array<Object>} Sections with stable IDs, titles and scalar rows.
   * @category Metadata
   */
  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.isDestroyed()) return [];
    const grammar = this.getGrammar();
    const endings = this.buffer.getLineEndings();
    const lineEndings =
      endings.size > 1
        ? "Mixed (LF, CRLF)"
        : endings.has("\r\n")
          ? "CRLF"
          : endings.has("\n")
            ? "LF"
            : "None";
    return [
      {
        id: "text",
        title: "Text",
        rows: [
          { id: "encoding", label: "Encoding", value: this.getEncoding() },
          { id: "line-endings", label: "Line endings", value: lineEndings },
          { id: "grammar", label: "Grammar", value: grammar?.name ?? "Plain Text" },
          { id: "scope", label: "Grammar scope", value: grammar?.scopeName ?? null },
          { id: "lines", label: "Lines", value: this.getLineCount() },
          { id: "length", label: "UTF-16 code units", value: this.buffer.getLength() },
          { id: "state", label: "File state", value: this.getFileState() },
          { id: "read-only", label: "Read only", value: this.isReadOnly() },
        ],
      },
    ];
  }

  /**
   * @public
   * @status extended
   *
   * Notify when a previous metadata snapshot is no longer current. The
   * callback is an invalidation signal, not a new snapshot. Text changes are
   * coalesced through {@link #onDidStopChanging}.
   *
   * @param {Function} callback - Called without arguments after metadata changes.
   * @returns {Disposable} Dispose to stop observing metadata changes.
   * @category Metadata
   */
  onDidChangeMetadata(callback) {
    if (this.isDestroyed()) return new Disposable();
    const invalidate = () => callback();
    const subscriptions = new CompositeDisposable(
      this.onDidStopChanging(invalidate),
      this.onDidChangeEncoding(invalidate),
      this.onDidChangeGrammar(invalidate),
      this.onDidChangeFileState(invalidate),
      this.onDidChangeReadOnly(invalidate),
      this.onDidChangePath(invalidate),
      this.onDidSave(invalidate),
      this.buffer.onDidReload(invalidate),
    );
    subscriptions.add(this.onDidDestroy(() => subscriptions.dispose()));
    return subscriptions;
  }

  /**
   * @public
   * @status extended
   *
   * Set the character set encoding to use in this editor's text
   * buffer.
   *
   * @param {String} [encoding] - The `String` character set encoding name such as 'utf8'
   */
  setEncoding(encoding) {
    this.buffer.setEncoding(encoding);
  }

  /**
   * @public
   * @status essential
   *
   * Get the editor's mutually exclusive persistence state, as described by {@link TextBuffer#getFileState}.
   *
   * @returns {String} `"unmodified"`, `"modified"`, `"conflicted"`, or `"removed"`.
   */
  getFileState() {
    return this.buffer.getFileState();
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this editor contains no text.
   *
   * @returns {Boolean} `true` if this editor has no content.
   * @category Reading Text
   */
  isEmpty() {
    return this.buffer.isEmpty();
  }

  /**
   * @category File Operations
   */

  /**
   * @public
   * @status essential
   *
   * Saves the editor's text buffer.
   *
   * See {@link TextBuffer#save} for more details.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.autoSave] - Mark the completed save as automatic in {@link #onDidSave}.
   * @returns {Promise<TextBuffer>} Resolves to the saved text buffer or rejects with SaveCancelledError when the save is cancelled or superseded.
   */
  save(options = {}) {
    const window = globalThis.lumine?.workspace?.paneForItem(this)?.getContainer()?.getWindow();
    return this.buffer.save({ window, autoSave: options?.autoSave });
  }

  /**
   * @public
   * @status essential
   *
   * Saves the editor's text buffer as the given path.
   *
   * See {@link TextBuffer#saveAs} for more details.
   *
   * @param {String} filePath - A `String` path.
   * @param {Object} [options]
   * @param {Boolean} [options.autoSave] - Mark the completed save as automatic in {@link #onDidSave}.
   * @returns {Promise<TextBuffer>} Resolves to the saved text buffer or rejects with SaveCancelledError when the save is cancelled or superseded.
   */
  saveAs(filePath, options = {}) {
    const window = globalThis.lumine?.workspace?.paneForItem(this)?.getContainer()?.getWindow();
    return this.buffer.saveAs(filePath, { window, autoSave: options?.autoSave });
  }

  /**
   * @public
   * @status public
   *
   * Require an explicit decision before saving to this editor's current path.
   * The policy belongs to the shared buffer, survives session restoration, and
   * is cleared after a successful Save As to another path. Approval for the
   * session is shared with split editors and resets after restoration.
   * Setting an identical policy preserves its pending warning and decision.
   *
   * @param {Object|null} confirmation - The warning text, or null to clear it.
   * @param {String} confirmation.message - The question shown before saving.
   * @param {String} [confirmation.detail] - Additional plain-text context.
   * @category File Operations
   */
  setSaveConfirmation(confirmation) {
    this.buffer.setSaveConfirmation(confirmation);
  }

  /**
   * @public
   * @status public
   *
   * Return a copy of this editor's shared save-confirmation policy.
   *
   * @returns {Object|null} The message and optional detail, or null.
   * @category File Operations
   */
  getSaveConfirmation() {
    return this.buffer.getSaveConfirmation();
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this editor's current path can be saved automatically.
   * Editors without a policy and paths approved for the shared buffer's
   * session return true; policies awaiting approval return false.
   *
   * @returns {Boolean} Whether an automatic save may proceed.
   * @category File Operations
   */
  canSaveAutomatically() {
    return this.buffer.canSaveAutomatically();
  }

  // Determine whether the user should be prompted to save before closing
  // this editor.
  shouldPromptToSave({ windowCloseRequested, projectHasPaths, lastView } = {}) {
    if (!lumine.config.get("core.promptOnCloseDirtyBuffer")) {
      return false;
    }
    if (lastView === false) return false;

    if (windowCloseRequested && projectHasPaths && lumine.stateStore.isConnected()) {
      return this.getFileState() === "conflicted" || this.getFileState() === "removed";
    } else {
      return (
        this.getFileState() !== "unmodified" &&
        (lastView === true || !this.buffer.hasMultipleEditors())
      );
    }
  }

  // Returns an `Object` to configure dialog shown when this editor is saved
  // via {@link Pane#saveItemAs}.
  getSaveDialogOptions() {
    return {};
  }

  /**
   * @category Reading Text
   */

  /**
   * @public
   * @status essential
   *
   * Get the complete text of this editor.
   *
   * @returns {String} representing the entire contents of the editor.
   */
  getText() {
    return this.buffer.getText();
  }

  /**
   * @public
   * @status essential
   *
   * Get the text in the given {@link Range} in buffer coordinates.
   *
   * @param {Range|Array|Object} range - A {@link Range} or range-compatible `Array`.
   * @returns {String}
   */
  getTextInBufferRange(range) {
    return this.buffer.getTextInRange(range);
  }

  /**
   * @public
   * @status essential
   *
   * Get the number of buffer lines.
   *
   * @returns {Number} representing the number of lines in the buffer.
   */
  getLineCount() {
    return this.buffer.getLineCount();
  }

  /**
   * @public
   * @status essential
   *
   * Get the number of screen lines, accounting for folds and soft wrapping.
   *
   * @returns {Number} representing the number of screen lines in the editor. This accounts for folds.
   */
  getScreenLineCount() {
    return this.displayLayer.getScreenLineCount();
  }

  getApproximateScreenLineCount() {
    return this.displayLayer.getApproximateScreenLineCount();
  }

  /**
   * @public
   * @status essential
   *
   * Get the zero-indexed last buffer row.
   *
   * @returns {Number} representing the last zero-indexed buffer row number of the editor.
   */
  getLastBufferRow() {
    return this.buffer.getLastRow();
  }

  /**
   * @public
   * @status essential
   *
   * Get the zero-indexed last screen row.
   *
   * @returns {Number} representing the last zero-indexed screen row number of the editor.
   */
  getLastScreenRow() {
    return this.getScreenLineCount() - 1;
  }

  /**
   * @public
   * @status essential
   *
   * Get the text of a buffer row, excluding its line ending.
   *
   * @param {Number} bufferRow - A `Number` representing a zero-indexed buffer row.
   * @returns {String} representing the contents of the line at the given buffer row.
   */
  lineTextForBufferRow(bufferRow) {
    return this.buffer.lineForRow(bufferRow);
  }

  /**
   * @public
   * @status essential
   *
   * Get the displayed text of a screen row.
   *
   * @param {Number} screenRow - A `Number` representing a zero-indexed screen row.
   * @returns {String|undefined} The screen-line text, or undefined when the row is outside the rendered screen lines.
   */
  lineTextForScreenRow(screenRow) {
    const screenLine = this.screenLineForScreenRow(screenRow);
    if (screenLine) return screenLine.lineText;
  }

  logScreenLines(start = 0, end = this.getLastScreenRow()) {
    for (let row = start; row <= end; row++) {
      const line = this.lineTextForScreenRow(row);
      console.log(row, this.bufferRowForScreenRow(row), line, line.length);
    }
  }

  tokensForScreenRow(
    screenRow,
    { highlightingOwner, maxTokens = Infinity, maxColumns = Infinity } = {},
  ) {
    const tokens = [];
    maxColumns = normalizeMaxColumns(maxColumns);
    if (maxTokens <= 0 || maxColumns === 0) return tokens;
    let lineTextIndex = 0;
    const currentTokenScopes = [];
    const { lineText, tags } =
      Number.isFinite(maxColumns) && this.displayLayer.requiresScreenLineWindow(screenRow)
        ? this.displayLayer.getScreenLineWindow(screenRow, 0, maxColumns, highlightingOwner)
        : highlightingOwner
          ? this.displayLayer.getScreenLine(screenRow, highlightingOwner)
          : this.screenLineForScreenRow(screenRow);
    if (maxColumns < lineText.length)
      maxColumns = this.displayLayer.clipScreenPosition([screenRow, maxColumns], {
        clipDirection: "backward",
      }).column;
    if (maxColumns === 0) return tokens;
    for (const tag of tags) {
      if (this.displayLayer.isOpenTag(tag)) {
        currentTokenScopes.push(this.displayLayer.classNameForTag(tag));
      } else if (this.displayLayer.isCloseTag(tag)) {
        currentTokenScopes.pop();
      } else if (tag === 0) {
        // `tag` is not a tag, but rather a description of the number of
        // characters until the next boundary. In unusual circumstances, `0`
        // may be emitted here, but that's just an indication that we can
        // safely ignore this “tag,” because the next boundary will be at the
        // same position.
        continue;
      } else {
        tokens.push({
          text: lineText.substr(lineTextIndex, Math.min(tag, maxColumns - lineTextIndex)),
          scopes: currentTokenScopes.slice(),
        });
        lineTextIndex += tag;
        if (tokens.length >= maxTokens || lineTextIndex >= maxColumns) break;
      }
    }
    return tokens;
  }

  /**
   * @public
   * @status extended
   *
   * Request cached highlighting for a rendering surface's complete screen-row
   * window. Pass its stable owner to tokensForScreenRow while drawing. Empty
   * windows release that owner's request; completion emits highlighting changes.
   * @param {Object} owner - The rendering surface that owns this window.
   * @param {Number} startRow - Inclusive screen row.
   * @param {Number} endRow - Exclusive screen row.
   * @param {Object} [options] - Limits for auxiliary renderers.
   * @param {Number} [options.maxColumns] - Prefix to prepare on horizontally
   *   virtualized rows. Use the same limit when reading tokens.
   */
  requestHighlightingForScreenRows(owner, startRow, endRow, { maxColumns = Infinity } = {}) {
    if (this.isDestroyed()) return;
    maxColumns = normalizeMaxColumns(maxColumns);
    if (maxColumns === 0) endRow = startRow;
    const options = Number.isFinite(maxColumns) ? { maxColumns } : undefined;
    this.displayLayer.prepareHighlightingForScreenRows(startRow, endRow, owner, options);
  }

  screenLineForScreenRow(screenRow) {
    return this.displayLayer.getScreenLine(screenRow);
  }

  bufferRowForScreenRow(screenRow) {
    return this.displayLayer.translateScreenPosition(Point(screenRow, 0)).row;
  }

  bufferRowsForScreenRows(startScreenRow, endScreenRow) {
    return this.displayLayer.bufferRowsForScreenRows(startScreenRow, endScreenRow + 1);
  }

  screenRowForBufferRow(row) {
    return this.displayLayer.translateBufferPosition(Point(row, 0)).row;
  }

  getRightmostScreenPosition() {
    return this.displayLayer.getRightmostScreenPosition();
  }

  getApproximateRightmostScreenPosition() {
    return this.displayLayer.getApproximateRightmostScreenPosition();
  }

  getMaxScreenLineLength() {
    return this.getRightmostScreenPosition().column;
  }

  getLongestScreenRow() {
    return this.getRightmostScreenPosition().row;
  }

  getApproximateLongestScreenRow() {
    return this.getApproximateRightmostScreenPosition().row;
  }

  lineLengthForScreenRow(screenRow) {
    return this.displayLayer.lineLengthForScreenRow(screenRow);
  }

  // Returns the range for the given buffer row.
  //
  // * `row` A row `Number`.
  // * `options` (optional) An options object with an `includeNewline` key.
  //
  // Returns a {@link Range}.
  bufferRangeForBufferRow(row, options) {
    return this.buffer.rangeForRow(row, options && options.includeNewline);
  }

  // Get the text in the given {@link Range}.
  //
  // Returns a `String`.
  getTextInRange(range) {
    return this.buffer.getTextInRange(range);
  }

  // {Delegates to: TextBuffer.isRowBlank}
  isBufferRowBlank(bufferRow) {
    return this.buffer.isRowBlank(bufferRow);
  }

  // {Delegates to: TextBuffer.nextNonBlankRow}
  nextNonBlankBufferRow(bufferRow) {
    return this.buffer.nextNonBlankRow(bufferRow);
  }

  // {Delegates to: TextBuffer.getEndPosition}
  getEofBufferPosition() {
    return this.buffer.getEndPosition();
  }

  /**
   * @public
   * @status essential
   *
   * Get the inclusive buffer-row bounds of the paragraph surrounding the most
   * recently added cursor.
   *
   * @returns {Array<Number>|undefined|Promise<Array<Number>|undefined>} Inclusive paragraph row bounds, or undefined on a blank row. Worker syntax resolves asynchronously.
   */
  getCurrentParagraphBufferRange() {
    return this.getLastCursor().getCurrentParagraphBufferRange();
  }

  /**
   * @category Mutating Text
   */

  /**
   * @public
   * @status essential
   *
   * Replaces the entire contents of the buffer with the given `String`.
   *
   * @param {String} text - Text to replace the buffer contents with.
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @returns {Range|undefined} The range spanning the new contents, or undefined when a read-only editor refuses the edit.
   */
  setText(text, options = {}) {
    if (!this.ensureWritable("setText", options)) return;
    return this.buffer.setText(text);
  }

  /**
   * @public
   * @status essential
   *
   * Set the text in the given {@link Range} in buffer coordinates.
   *
   * @param {Range|Array|Object} range - A {@link Range} or range-compatible `Array`.
   * @param {String} text - A `String`
   * @param {Object} [options]
   * @param {Boolean} [options.normalizeLineEndings] - (default: true)
   * @param {String} [options.undo] - *Deprecated* The value `skip` groups this edit with the preceding change. Call {@link TextBuffer#groupLastChanges} afterward instead.
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   * @returns {Range|undefined} The inserted range, or undefined when a read-only editor refuses the edit.
   */
  setTextInBufferRange(range, text, options = {}) {
    if (!this.ensureWritable("setTextInBufferRange", options)) return;
    return this.getBuffer().setTextInRange(range, text, options);
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, replace the selected text with the given text.
   *
   * @param {String} text - A `String` representing the text to insert.
   * @param {Object} [options] - See {@link Selection#insertText}.
   * @param {Boolean} [options.groupUndo=false] - Group this insertion with recent edits within the editor's undo grouping interval.
   * @returns {Array<Range>|Boolean|undefined|Promise} The inserted range for each selection, or a promise when automatic indentation requires syntax preparation. Await it before reading the result or issuing dependent edits. Returns false on cancellation, or undefined when a read-only editor refuses the edit.
   */
  insertText(text, options = {}) {
    this.commitSelectionPreview();
    if (!this.ensureWritable("insertText", options)) return;
    options = { ...options };
    const prepared = require("./text-editor-prepared-indent");
    prepared.notifyInput(this);
    const pendingInput = prepared.isPending(this);
    const mode = this.buffer.getLanguageMode();
    const newline = text === "\n" || text === "\r\n";
    let editedCanChange =
      !newline && /\S/.test(text) && (options.autoDecreaseIndent ?? this.shouldAutoIndent());
    if (editedCanChange && !pendingInput && mode.mayIndentEditedText) {
      editedCanChange = this.getSelections().some((selection) =>
        mode.mayIndentEditedText(selection.getBufferRange(), text),
      );
      if (!editedCanChange) options = { ...options, autoDecreaseIndent: false };
    }
    if (
      typeof mode.scanPreparedIndentation === "function" &&
      (pendingInput ||
        (newline && (options.autoIndentNewline ?? this.shouldAutoIndent())) ||
        (options.autoIndent && text.includes("\n")) ||
        editedCanChange)
    ) {
      return this.transactWithAutoIndentation(
        (editor) => editor.insertText(text, options),
        options,
      );
    }
    if (!this.emitWillInsertTextEvent(text)) return false;
    let groupLastChanges = false;
    if (options.undo === "skip") {
      options = Object.assign({}, options);
      delete options.undo;
      groupLastChanges = true;
    }

    const groupingInterval = options.groupUndo ? this.undoGroupingInterval : 0;
    if (options.autoIndentNewline == null) options.autoIndentNewline = this.shouldAutoIndent();
    if (options.autoDecreaseIndent == null) options.autoDecreaseIndent = this.shouldAutoIndent();
    const languageMode = this.buffer.getLanguageMode();
    const batchNewlineIndent =
      (text === "\n" || text === "\r\n") &&
      options.autoIndentNewline &&
      (this.hasMultipleCursors() || languageMode.asynchronousSyntax) &&
      languageMode.suggestedIndentForBufferRowsAtRows;
    const insertionOptions = batchNewlineIndent
      ? { ...options, autoIndent: false, autoIndentNewline: false }
      : options;
    const indentMarkers = [];
    const indentBaselines = new Map();
    const inputSnapshot = batchNewlineIndent
      ? languageMode.captureSyntaxSnapshot?.({ indentationOnly: true })
      : null;
    const inputChanges = [];
    const observeInputChanges = inputSnapshot
      ? this.buffer.onDidApplyChanges((batch) => inputChanges.push(...batch.changes))
      : null;
    let result;
    try {
      const insert = (selection) => {
        const range = selection.insertText(text, insertionOptions);
        if (batchNewlineIndent) {
          const marker = this.markBufferPosition(range.end);
          indentMarkers.push(marker);
          // Insertion observers may remove whitespace from the previous blank
          // row. Preserve the same baseline that a single cursor sees before
          // those callbacks, while still planning against the final syntax.
          const previousRow = range.end.row - 1;
          if (this.buffer.isRowBlank(previousRow))
            indentBaselines.set(marker, this.indentationForBufferRow(previousRow));
        }
        const didInsertEvent = { text, range };
        this.emitWillPublishTextInsertion(didInsertEvent);
        this.emitter.emit("did-insert-text", didInsertEvent);
        return range;
      };
      result = mutateSelections(this, insert, groupingInterval, {
        text,
        options: insertionOptions,
      });
    } catch (error) {
      for (const marker of indentMarkers) marker.destroy();
      throw error;
    } finally {
      observeInputChanges?.dispose();
    }
    if (groupLastChanges) this.buffer.groupLastChanges();

    if (batchNewlineIndent) {
      const adjustment = this.adjustNewlineIndentation(
        indentMarkers,
        languageMode,
        indentBaselines,
        {
          ...options,
          inputSnapshot,
          inputChanges,
        },
      );
      if (isPromise(adjustment)) return adjustment.then(() => result);
    } else if (
      typeof languageMode.scanPreparedIndentation !== "function" &&
      (options.autoIndent || options.autoIndentNewline || options.autoDecreaseIndent)
    ) {
      this.scheduleIndentAdjustment(false, options);
    }
    return result;
  }

  adjustNewlineIndentation(markers, languageMode, baselines = new Map(), inputOptions = {}) {
    const buffer = this.buffer;
    const revision = buffer.getTextRevision();
    const tabLength = this.getTabLength(),
      softTabs = this.getSoftTabs();
    const options = {
      preserveLeadingWhitespace: true,
      skipBlankLines: false,
      comparisonRowIndents: new Map(),
      bypassReadOnly: inputOptions.bypassReadOnly,
    };
    const isCurrent = () =>
      canAdjustIndentation(this, buffer, languageMode, options) &&
      buffer.getTextRevision() === revision &&
      this.getTabLength() === tabLength &&
      this.getSoftTabs() === softTabs &&
      !inputOptions.signal?.aborted;
    const cleanup = () => {
      for (const marker of markers) marker.destroy();
    };
    const apply = () => {
      if (!isCurrent()) return;
      const rows = [
        ...new Set(
          markers
            .filter((marker) => marker.isValid())
            .map((marker) => marker.getHeadBufferPosition().row),
        ),
      ].sort((a, b) => a - b);
      if (!rows.length) return;
      for (const marker of markers) {
        if (marker.isValid() && baselines.has(marker))
          options.comparisonRowIndents.set(
            marker.getHeadBufferPosition().row,
            baselines.get(marker),
          );
      }
      const contextualInput =
        rows.length > 1 && typeof languageMode.suggestedIndentForInputRows === "function";
      // Query one projected pre-edit forest, retaining syntax relationships
      // while every cursor's proposed split is visible to row predicates.
      const planned = contextualInput
        ? languageMode.suggestedIndentForInputRows(rows, tabLength, {
            ...options,
            softTabs,
            inputSnapshot: inputOptions.inputSnapshot,
            inputChanges: inputOptions.inputChanges,
            signal: inputOptions.signal,
            isCurrent,
            rowOptions: new Map(
              rows.map((row) => [
                row,
                {
                  preserveLeadingWhitespace: true,
                  skipBlankLines: false,
                  comparisonRowIndent: options.comparisonRowIndents.get(row),
                  comparisonRowIndentCaptured: options.comparisonRowIndents.has(row),
                },
              ]),
            ),
          })
        : languageMode.suggestedIndentForBufferRowsAtRows(rows, tabLength, options);
      return resolveSyntaxResult(planned, (indents) => {
        if (!indents || !isCurrent()) return;
        this.applyIndentationLevels(indents, options);
        if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
      });
    };
    let adjustment;
    try {
      adjustment =
        !languageMode.publicationPending && !languageMode.asynchronousSyntax
          ? apply()
          : Promise.resolve(languageMode.atGrammarSettlement()).then(apply);
    } catch (error) {
      cleanup();
      throw error;
    }
    if (!isPromise(adjustment)) {
      cleanup();
      return adjustment;
    }
    let pending;
    pending = handleIndentationErrors(adjustment, isCurrent).finally(() => {
      cleanup();
      if (this.autoIndentAtTransactionEndPromise === pending)
        this.autoIndentAtTransactionEndPromise = null;
    });
    this.autoIndentAtTransactionEndPromise = pending;
    pending.catch(() => {});
    return pending;
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, replace the selected text with a newline.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  insertNewline(options = {}) {
    return this.insertText("\n", options);
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, if the selection is empty, delete the character
   * following the cursor. Otherwise delete the selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  delete(options = {}) {
    this.commitSelectionPreview();
    if (!this.ensureWritable("delete", options)) return;
    return mutateSelections(this, (selection) => selection.delete(options), 0, {
      step: 1,
      options,
    });
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, if the selection is empty, delete the character
   * preceding the cursor. Otherwise delete the selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  backspace(options = {}) {
    this.commitSelectionPreview();
    if (!this.ensureWritable("backspace", options)) return;
    return mutateSelections(this, (selection) => selection.backspace(options), 0, {
      step: -1,
      options,
    });
  }

  /**
   * @public
   * @status extended
   *
   * Mutate the text of all the selections in a single transaction.
   *
   * All the changes made inside the given `Function` can be reverted with a
   * single call to {@link #undo}.
   *
   * @param {Function} fn - A `Function` that will be called once for each {@link Selection}. The first argument will be a {@link Selection} and the second argument will be the `Number` index of that selection.
   * @param {Number} groupingInterval - Milliseconds during which this transaction can group with adjacent edits. Defaults to 0.
   * @returns {Array<*>|undefined} The callback result for each selection, or undefined when the transaction is aborted.
   */
  mutateSelectedText(fn, groupingInterval = 0) {
    return mutateSelections(this, fn, groupingInterval);
  }

  // Move lines intersecting the most recent selection or multiple selections
  // up by one row in screen coordinates.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  moveLineUp(options = {}) {
    if (!this.ensureWritable("moveLineUp", options)) return;
    if (this.shouldAutoIndent() && this.buffer.getLanguageMode().scanPreparedIndentation)
      return this.trackIndentation(
        require("./text-editor-prepared-indent").moveLines(this, "moveLineUp", options),
      );

    const selections = this.getSelectedBufferRanges().sort((a, b) => a.compare(b));

    if (selections[0].start.row === 0) return;
    if (
      selections[selections.length - 1].start.row === this.getLastBufferRow() &&
      this.buffer.lineLengthForRow(this.buffer.getLastRow()) === 0
    )
      return;

    this.transact(() => {
      const newSelectionRanges = [];

      while (selections.length > 0) {
        // Find selections spanning a contiguous set of lines
        const selection = selections.shift();
        const selectionsToMove = [selection];

        while (
          selection.end.row === (selections[0] != null ? selections[0].start.row : undefined)
        ) {
          selectionsToMove.push(selections[0]);
          selection.end.row = selections[0].end.row;
          selections.shift();
        }

        // Compute the buffer range spanned by all these selections, expanding it
        // so that it includes any folded region that intersects them.
        let startRow = selection.start.row;
        let endRow = selection.end.row;
        if (selection.end.row > selection.start.row && selection.end.column === 0) {
          // Don't move the last line of a multi-line selection if the selection ends at column 0
          endRow--;
        }

        startRow = this.displayLayer.findBoundaryPrecedingBufferRow(startRow);
        endRow = this.displayLayer.findBoundaryFollowingBufferRow(endRow + 1);
        const linesRange = new Range(Point(startRow, 0), Point(endRow, 0));

        // If selected line range is preceded by a fold, one line above on screen
        // could be multiple lines in the buffer.
        const precedingRow = this.displayLayer.findBoundaryPrecedingBufferRow(startRow - 1);
        const insertDelta = linesRange.start.row - precedingRow;

        // Any folds in the text that is moved will need to be re-created.
        // It includes the folds that were intersecting with the selection.
        const rangesToRefold = this.displayLayer
          .destroyFoldsIntersectingBufferRange(linesRange)
          .map((range) => range.translate([-insertDelta, 0]));

        // Delete lines spanned by selection and insert them on the preceding buffer row
        let lines = this.buffer.getTextSnapshotInRange(linesRange);
        if (lines.charCodeAt(lines.length - 1) !== 10) {
          lines = lines.replace(
            lines.length,
            lines.length,
            this.buffer.lineEndingForRow(linesRange.end.row - 2),
          );
        }
        const source = this.buffer.clipRange(linesRange);
        this.buffer.transact(
          {
            textTransfers: [
              { start: source.start, end: source.end, target: new Point(precedingRow, 0) },
            ],
          },
          () => {
            this.buffer.delete(linesRange);
            this.buffer.insert([precedingRow, 0], lines);
          },
        );

        // Restore folds that existed before the lines were moved
        for (let rangeToRefold of rangesToRefold) {
          this.displayLayer.foldBufferRange(rangeToRefold);
        }

        for (const selectionToMove of selectionsToMove) {
          newSelectionRanges.push(selectionToMove.translate([-insertDelta, 0]));
        }
      }

      this.setSelectedBufferRanges(newSelectionRanges, {
        autoscroll: false,
        preserveFolds: true,
      });
      if (this.shouldAutoIndent()) this.autoIndentSelectedRows();
      this.scrollToBufferPosition([newSelectionRanges[0].start.row, 0]);
    });
  }

  // Move lines intersecting the most recent selection or multiple selections
  // down by one row in screen coordinates.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  moveLineDown(options = {}) {
    if (!this.ensureWritable("moveLineDown", options)) return;
    if (this.shouldAutoIndent() && this.buffer.getLanguageMode().scanPreparedIndentation)
      return this.trackIndentation(
        require("./text-editor-prepared-indent").moveLines(this, "moveLineDown", options),
      );

    const selections = this.getSelectedBufferRanges();
    selections.sort((a, b) => b.compare(a));

    this.transact(() => {
      this.consolidateSelections();
      const newSelectionRanges = [];

      while (selections.length > 0) {
        // Find selections spanning a contiguous set of lines
        const selection = selections.shift();
        const selectionsToMove = [selection];

        // if the current selection start row matches the next selections' end row - make them one selection
        while (
          selection.start.row === (selections[0] != null ? selections[0].end.row : undefined)
        ) {
          selectionsToMove.push(selections[0]);
          selection.start.row = selections[0].start.row;
          selections.shift();
        }

        // Compute the buffer range spanned by all these selections, expanding it
        // so that it includes any folded region that intersects them.
        let startRow = selection.start.row;
        let endRow = selection.end.row;
        if (selection.end.row > selection.start.row && selection.end.column === 0) {
          // Don't move the last line of a multi-line selection if the selection ends at column 0
          endRow--;
        }

        startRow = this.displayLayer.findBoundaryPrecedingBufferRow(startRow);
        endRow = this.displayLayer.findBoundaryFollowingBufferRow(endRow + 1);
        const linesRange = new Range(Point(startRow, 0), Point(endRow, 0));

        // If selected line range is followed by a fold, one line below on screen
        // could be multiple lines in the buffer. But at the same time, if the
        // next buffer row is wrapped, one line in the buffer can represent many
        // screen rows.
        const followingRow = Math.min(
          this.buffer.getLineCount(),
          this.displayLayer.findBoundaryFollowingBufferRow(endRow + 1),
        );
        const insertDelta = followingRow - linesRange.end.row;

        // Any folds in the text that is moved will need to be re-created.
        // It includes the folds that were intersecting with the selection.
        const rangesToRefold = this.displayLayer
          .destroyFoldsIntersectingBufferRange(linesRange)
          .map((range) => range.translate([insertDelta, 0]));

        // Delete lines spanned by selection and insert them on the following correct buffer row
        let lines = this.buffer.getTextSnapshotInRange(linesRange);
        if (followingRow - 1 === this.buffer.getLastRow()) {
          lines = lines.replace(0, 0, "\n");
        }

        const source = this.buffer.clipRange(linesRange);
        this.buffer.transact(
          {
            textTransfers: [
              {
                start: source.start,
                end: source.end,
                target: new Point(startRow + insertDelta, 0),
              },
            ],
          },
          () => {
            this.buffer.insert([followingRow, 0], lines);
            this.buffer.delete(linesRange);
          },
        );

        // Restore folds that existed before the lines were moved
        for (let rangeToRefold of rangesToRefold) {
          this.displayLayer.foldBufferRange(rangeToRefold);
        }

        for (const selectionToMove of selectionsToMove) {
          newSelectionRanges.push(selectionToMove.translate([insertDelta, 0]));
        }
      }

      this.setSelectedBufferRanges(newSelectionRanges, {
        autoscroll: false,
        preserveFolds: true,
      });
      if (this.shouldAutoIndent()) this.autoIndentSelectedRows();
      this.scrollToBufferPosition([newSelectionRanges[0].start.row - 1, 0]);
    });
  }

  // Move any active selections one column to the left.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  moveSelectionLeft(options = {}) {
    if (!this.ensureWritable("moveSelectionLeft", options)) return;
    const selections = this.getSelectedBufferRanges();
    const noSelectionAtStartOfLine = selections.every((selection) => selection.start.column !== 0);

    const translationDelta = [0, -1];
    const translatedRanges = [];

    if (noSelectionAtStartOfLine) {
      this.transact(() => {
        for (let selection of selections) {
          const charToLeftOfSelection = new Range(
            selection.start.translate(translationDelta),
            selection.start,
          );
          const charTextToLeftOfSelection = this.buffer.getTextInRange(charToLeftOfSelection);

          this.buffer.transact(
            {
              textTransfers: [
                {
                  start: charToLeftOfSelection.start,
                  end: charToLeftOfSelection.end,
                  target: selection.end.translate(translationDelta),
                },
              ],
            },
            () => {
              this.buffer.insert(selection.end, charTextToLeftOfSelection);
              this.buffer.delete(charToLeftOfSelection);
            },
          );
          translatedRanges.push(selection.translate(translationDelta));
        }

        this.setSelectedBufferRanges(translatedRanges);
      });
    }
  }

  // Move any active selections one column to the right.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  moveSelectionRight(options = {}) {
    if (!this.ensureWritable("moveSelectionRight", options)) return;
    const selections = this.getSelectedBufferRanges();
    const noSelectionAtEndOfLine = selections.every((selection) => {
      return selection.end.column !== this.buffer.lineLengthForRow(selection.end.row);
    });

    const translationDelta = [0, 1];
    const translatedRanges = [];

    if (noSelectionAtEndOfLine) {
      this.transact(() => {
        for (let selection of selections) {
          const charToRightOfSelection = new Range(
            selection.end,
            selection.end.translate(translationDelta),
          );
          const charTextToRightOfSelection = this.buffer.getTextInRange(charToRightOfSelection);

          this.buffer.transact(
            {
              textTransfers: [
                {
                  start: charToRightOfSelection.start,
                  end: charToRightOfSelection.end,
                  target: selection.start,
                },
              ],
            },
            () => {
              this.buffer.delete(charToRightOfSelection);
              this.buffer.insert(selection.start, charTextToRightOfSelection);
            },
          );
          translatedRanges.push(selection.translate(translationDelta));
        }

        this.setSelectedBufferRanges(translatedRanges);
      });
    }
  }

  // Duplicate all lines containing active selections.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  duplicateLines(options = {}) {
    if (!this.ensureWritable("duplicateLines", options)) return;
    const prepared = require("./text-editor-duplicate-lines").duplicateWithNormalization(
      this,
      options,
    );
    if (prepared) return prepared;
    this.transact(() => {
      const selections = this.getSelectionsOrderedByBufferPosition();
      const previousSelectionRanges = [];

      let i = selections.length - 1;
      while (i >= 0) {
        const j = i;
        previousSelectionRanges[i] = selections[i].getBufferRange();
        if (selections[i].isEmpty()) {
          const { start } = selections[i].getScreenRange();
          selections[i].setScreenRange(
            [
              [start.row, 0],
              [start.row + 1, 0],
            ],
            {
              preserveFolds: true,
            },
          );
        }
        let [startRow, endRow] = selections[i].getBufferRowRange();
        endRow++;
        while (i > 0) {
          const [previousSelectionStartRow, previousSelectionEndRow] =
            selections[i - 1].getBufferRowRange();
          if (previousSelectionEndRow === startRow) {
            startRow = previousSelectionStartRow;
            previousSelectionRanges[i - 1] = selections[i - 1].getBufferRange();
            i--;
          } else {
            break;
          }
        }

        const intersectingFolds = this.displayLayer.foldsIntersectingBufferRange([
          [startRow, 0],
          [endRow, 0],
        ]);
        const sourceRange = this.buffer.clipRange([
          [startRow, 0],
          [endRow, 0],
        ]);
        let textToDuplicate = this.buffer.getTextSnapshotInRange(sourceRange);
        const appendNewline = endRow > this.getLastBufferRow();
        if (appendNewline) textToDuplicate = textToDuplicate.replace(0, 0, "\n");
        const transfer = {
          start: sourceRange.start,
          end: sourceRange.end,
          target: sourceRange.end,
          copy: true,
        };
        this.buffer.transact({ textTransfers: [transfer] }, () => {
          const insertedRange = this.buffer.insert([endRow, 0], textToDuplicate);
          transfer.target = appendNewline
            ? insertedRange.start.traverse([1, 0])
            : insertedRange.start;
        });

        const insertedRowCount = endRow - startRow;

        for (let k = i; k <= j; k++) {
          selections[k].setBufferRange(previousSelectionRanges[k].translate([insertedRowCount, 0]));
        }

        for (const fold of intersectingFolds) {
          const foldRange = this.displayLayer.bufferRangeForFold(fold);
          this.displayLayer.foldBufferRange(foldRange.translate([insertedRowCount, 0]));
        }

        i--;
      }
    });
  }

  replaceSelectedText(options, fn) {
    options ??= {};
    if (!this.ensureWritable("replaceSelectedText", options)) return;
    const current = this.captureTextMutationGuard(options);
    const source = this.buffer.getTextSnapshot();
    const plans = new Map();
    let inputLength = 0;
    const checkLength = (length) => {
      if (length > 8 * 1024 * 1024)
        throw Object.assign(
          new RangeError(
            "String-based selection callbacks are limited to 8 Mi UTF-16 units in total. Use getTextSnapshotInRange and applyTextEdits for larger transformations.",
          ),
          { code: "ERR_SYNCHRONOUS_TEXT_LIMIT" },
        );
    };
    for (const selection of this.getSelectionsOrderedByBufferPosition()) {
      let range = selection.getBufferRange();
      const selectWord = options?.selectWordIfEmpty && selection.isEmpty();
      if (selectWord) {
        // Match Selection.selectWord without changing any selection while
        // callbacks or budget validation can still reject the operation.
        const wordOptions = {};
        if (selection.cursor.isSurroundedByWhitespace()) wordOptions.wordRegex = /[\t ]*/;
        if (selection.cursor.isBetweenWordAndNonWord())
          wordOptions.includeNonWordCharacters = false;
        range = selection.cursor.getCurrentWordBufferRange(wordOptions);
      }
      const start = source.offsetAt(range.start),
        end = source.offsetAt(range.end);
      inputLength += end - start;
      checkLength(inputLength);
      plans.set(selection, { start, end, selectWord });
    }
    let outputLength = 0;
    for (const plan of plans.values()) {
      plan.text = fn(source.slice(plan.start, plan.end));
      if (typeof plan.text !== "string")
        throw new TypeError("A selection callback must return a string");
      outputLength += plan.text.length;
      checkLength(outputLength);
      if (!current())
        throw Object.assign(new Error("Selection callback changed its source or selections"), {
          code: "ERR_STALE_EDIT",
        });
    }
    this.mutateSelectedText((selection) => {
      const plan = plans.get(selection);
      if (plan.selectWord) selection.selectWord();
      const mutationOptions = { bypassReadOnly: options.bypassReadOnly };
      selection.deleteSelectedText(mutationOptions);
      const range = selection.insertText(plan.text, mutationOptions);
      selection.setBufferRange(range);
    });
  }

  // Split multi-line selections into one selection per line.
  //
  // Operates on all selections. This method breaks apart all multi-line
  // selections to create multiple single-line selections that cumulatively cover
  // the same original area.
  splitSelectionsIntoLines() {
    const count = this.getSelections().reduce((total, selection) => {
      const { start, end } = selection.getBufferRange();
      return total + Math.max(1, end.row - start.row + (end.column > 0 ? 1 : 0));
    }, 0);
    if (count > 2000)
      throw Object.assign(
        new RangeError(
          `Splitting this selection would create ${count} cursors (limit 2000). Use a range-based text operation instead.`,
        ),
        { code: "ERR_SELECTION_LIMIT" },
      );
    this.mergeIntersectingSelections(() => {
      for (const selection of this.getSelections()) {
        const range = selection.getBufferRange();
        if (range.isSingleLine()) continue;

        const { start, end } = range;
        this.addSelectionForBufferRange([start, [start.row, Infinity]]);
        let { row } = start;
        while (++row < end.row) {
          this.addSelectionForBufferRange([
            [row, 0],
            [row, Infinity],
          ]);
        }
        if (end.column !== 0)
          this.addSelectionForBufferRange([
            [end.row, 0],
            [end.row, end.column],
          ]);
        selection.destroy();
      }
    });
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, transpose the selected text.
   *
   * If the selection is empty, the characters preceding and following the cursor
   * are swapped. Otherwise, selected Unicode code points are reversed without splitting surrogate pairs.
   *
   * Large selections are prepared from immutable chunks before publication. Changes to the document or selection cancel pending work.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Boolean|undefined|Promise<Boolean>} True on completion, false on cancellation, or undefined when refused.
   */
  transpose(options = {}) {
    if (!this.ensureWritable("transpose", options)) return;
    return require("./text-editor-snapshot-operations").transformSelections(
      this,
      "reverse",
      options,
    );
  }

  /**
   * @public
   * @status extended
   *
   * Convert the selected text to upper case.
   *
   * For each selection, if the selection is empty, converts the containing word
   * to upper case. Otherwise convert the selected text to upper case.
   *
   * Large selections are prepared from immutable chunks before publication. Changes to the document or selection cancel pending work.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Boolean|undefined|Promise<Boolean>} True on completion, false on cancellation, or undefined when refused.
   */
  upperCase(options = {}) {
    if (!this.ensureWritable("upperCase", options)) return;
    return require("./text-editor-snapshot-operations").transformSelections(this, "upper", options);
  }

  /**
   * @public
   * @status extended
   *
   * Convert the selected text to lower case.
   *
   * For each selection, if the selection is empty, converts the containing word
   * to lower case. Otherwise convert the selected text to lower case.
   *
   * Large selections are prepared from immutable chunks before publication. Changes to the document or selection cancel pending work.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Boolean|undefined|Promise<Boolean>} True on completion, false on cancellation, or undefined when refused.
   */
  lowerCase(options = {}) {
    if (!this.ensureWritable("lowerCase", options)) return;
    return require("./text-editor-snapshot-operations").transformSelections(this, "lower", options);
  }

  /**
   * @public
   * @status extended
   *
   * Toggle line comments for rows intersecting selections.
   *
   * If the current grammar doesn't support comments, does nothing.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  toggleLineCommentsInSelection(options = {}) {
    if (!this.ensureWritable("toggleLineCommentsInSelection", options)) return;
    if (
      this.buffer.getLength() > 1048576 ||
      RowOperations.selectedRowCount(this.getSelections()) >= 4096
    )
      return require("./text-editor-comment-operations").toggleSelections(this, options);
    const mode = this.buffer.getLanguageMode();
    if (!mode.asynchronousSyntax)
      return this.mutateSelectedText((selection) => selection.toggleLineComments(options));
    const isCurrent = this.captureTextMutationGuard(options);
    const epoch = mode.getSyntaxRequestEpoch?.();
    const selections = this.getSelections().map((selection) => ({
      selection,
      range: selection.getBufferRange(),
    }));
    const rows = [...new Set(selections.map(({ range }) => range.start.row))];
    return runCancellableGrammarOperation(this, mode, null, null, () =>
      mode.commentStringsForRows(rows),
    )
      .then((comments) => {
        if (
          !isCurrent() ||
          this.buffer.getLanguageMode() !== mode ||
          mode.getSyntaxRequestEpoch?.() !== epoch
        )
          return;
        this.mutateSelectedText((selection) =>
          selection.toggleLineComments({
            ...options,
            commentStrings: comments.get(selection.getBufferRange().start.row),
          }),
        );
      })
      .catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
  }

  // Convert multiple lines to a single line.
  //
  // Operates on all selections. If the selection is empty, joins the current
  // line with the next line. Otherwise it joins all lines that intersect the
  // selection.
  //
  // Joining a line means that multiple lines are converted to a single line with
  // the contents of each of the original non-empty lines separated by a space.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor. (default: false)
  joinLines(options = {}) {
    if (!this.ensureWritable("joinLines", options)) return;
    const operations = require("./text-editor-join-lines");
    const selections = this.getSelectionsOrderedByBufferPosition();
    if (operations.needsStreamingJoin(this, selections))
      return operations.joinSelections(this, selections, options);
    return this.mutateSelectedText((selection) => selection.joinLines(options));
  }

  /**
   * @public
   * @status extended
   *
   * Reduce every run of blank lines in the buffer to a single blank line.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  collapseBlankLines(options = {}) {
    if (!this.ensureWritable("collapseBlankLines", options)) return;
    if (this.buffer.getLength() > 1048576 || this.buffer.getLineCount() >= 4096)
      return require("./text-editor-whitespace-operations").collapseWhitespace(this, options, true);
    const collapse = () =>
      this.transact(() => {
        this.backwardsScanInBufferRange(
          /(?:\r\n|\n|\r(?!\n)){3,}/g,
          this.buffer.getRange(),
          ({ range, matchText }) => {
            // Leave the first blank line intact, including its line ending and
            // markers. Replacing the whole run moves a cursor on that line.
            const retainedLength = /^(?:\r\n|\n|\r(?!\n)){2}/.exec(matchText)[0].length;
            const start = this.buffer.positionForCharacterIndex(
              this.buffer.characterIndexForPosition(range.start) + retainedLength,
            );
            this.buffer.delete([start, range.end]);
          },
        );
      });
    return this.component ? this.component.preserveScrollPosition(collapse) : collapse();
  }

  /**
   * @public
   * @status extended
   *
   * Collapse runs of spaces in line content without changing indentation.
   *
   * The complete leading whitespace prefix is preserved, including mixed tabs and
   * spaces. Runs of spaces after that prefix are reduced to one space.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  collapseContentSpaces(options = {}) {
    if (!this.ensureWritable("collapseContentSpaces", options)) return;
    if (this.buffer.getLength() > 1048576 || this.buffer.getLineCount() >= 4096)
      return require("./text-editor-whitespace-operations").collapseWhitespace(
        this,
        options,
        false,
      );
    const collapse = () =>
      this.transact(() => {
        const source = this.buffer.getTextSnapshot();
        const tabLength = this.getTabLength();
        let lastRow;
        let indentationLength;
        this.backwardsScanInBufferRange(/ {2,}/g, this.buffer.getRange(), ({ range, replace }) => {
          // Backward replacements leave all earlier prefixes in snapshot coordinates.
          if (range.start.row !== lastRow) {
            lastRow = range.start.row;
            const { start, end } = RowOperations.rowBounds(source, lastRow);
            indentationLength = leadingIndentation(source, start, end, tabLength).length;
          }
          if (range.start.column >= indentationLength) replace(" ");
        });
      });
    if (this.component) this.component.preserveScrollPosition(collapse);
    else collapse();
  }

  /**
   * @public
   * @status extended
   *
   * For each cursor, insert a newline at beginning the following line.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  insertNewlineBelow(options = {}) {
    if (!this.ensureWritable("insertNewlineBelow", options)) return;
    options = { ...options };
    if (
      (options.autoIndentNewline ?? this.shouldAutoIndent()) &&
      typeof this.buffer.getLanguageMode().scanPreparedIndentation === "function"
    )
      return this.transactWithAutoIndentation(
        (editor) => editor.insertNewlineBelow(options),
        options,
      );
    this.transact(() => {
      this.moveToEndOfLine();
      this.insertNewline(options);
    });
  }

  /**
   * @public
   * @status extended
   *
   * For each cursor, insert a newline at the end of the preceding line.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  insertNewlineAbove(options = {}) {
    if (!this.ensureWritable("insertNewlineAbove", options)) return;
    options = {
      ...options,
      autoIndentNewline: options.autoIndentNewline ?? this.shouldAutoIndent(),
    };
    if (
      options.autoIndentNewline &&
      typeof this.buffer.getLanguageMode().scanPreparedIndentation === "function"
    )
      return this.transactWithAutoIndentation(
        (editor) => editor.insertNewlineAbove(options),
        options,
      );
    if (!this.emitWillInsertTextEvent("\n")) return false;
    return this.mutateSelectedText((selection) => {
      const cursor = selection.cursor;
      const bufferRow = cursor.getBufferRow();
      const indentLevel = this.indentationForBufferRow(bufferRow);
      const onFirstLine = bufferRow === 0;

      cursor.moveToBeginningOfLine();
      cursor.moveLeft();
      const range = selection.insertText("\n", options);
      this.emitWillPublishTextInsertion({ text: "\n", range });
      this.emitter.emit("did-insert-text", { text: "\n", range });

      if (options.autoIndentNewline && this.indentationForBufferRow(bufferRow) < indentLevel) {
        this.setIndentationForBufferRow(bufferRow, indentLevel);
      }

      if (onFirstLine) {
        cursor.moveUp();
        cursor.moveToEndOfLine();
      }
      return range;
    });
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is empty, delete all characters
   * of the containing word that precede the cursor. Otherwise delete the
   * selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToBeginningOfWord(options = {}) {
    if (!this.ensureWritable("deleteToBeginningOfWord", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToBeginningOfWord(options));
  }

  /**
   * @public
   * @status extended
   *
   * Similar to {@link #deleteToBeginningOfWord}, but deletes only back to the
   * previous word boundary.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToPreviousWordBoundary(options = {}) {
    if (!this.ensureWritable("deleteToPreviousWordBoundary", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToPreviousWordBoundary(options));
  }

  /**
   * @public
   * @status extended
   *
   * Similar to {@link #deleteToEndOfWord}, but deletes only up to the
   * next word boundary.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToNextWordBoundary(options = {}) {
    if (!this.ensureWritable("deleteToNextWordBoundary", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToNextWordBoundary(options));
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is empty, delete all characters
   * of the containing subword following the cursor. Otherwise delete the selected
   * text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToBeginningOfSubword(options = {}) {
    if (!this.ensureWritable("deleteToBeginningOfSubword", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToBeginningOfSubword(options));
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is empty, delete all characters
   * of the containing subword following the cursor. Otherwise delete the selected
   * text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToEndOfSubword(options = {}) {
    if (!this.ensureWritable("deleteToEndOfSubword", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToEndOfSubword(options));
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is empty, delete all characters
   * of the containing line that precede the cursor. Otherwise delete the
   * selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToBeginningOfLine(options = {}) {
    if (!this.ensureWritable("deleteToBeginningOfLine", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToBeginningOfLine(options));
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is not empty, deletes the
   * selection; otherwise, deletes all characters of the containing line
   * following the cursor. If the cursor is already at the end of the line,
   * deletes the following newline.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToEndOfLine(options = {}) {
    if (!this.ensureWritable("deleteToEndOfLine", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToEndOfLine(options));
  }

  /**
   * @public
   * @status extended
   *
   * Delete through the indentation of the line following each selection.
   *
   * Empty selections start at their cursor. Non-empty selections also consume the
   * rest of their final selected line. Selection direction does not affect the
   * result.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToNextLineContent(options = {}) {
    if (!this.ensureWritable("deleteToNextLineContent", options)) return;

    const lastBufferRow = this.getLastBufferRow();
    const rangesToDelete = [];
    for (const selectionRange of this.getSelectedBufferRanges()) {
      let finalSelectedRow = selectionRange.end.row;
      if (!selectionRange.isEmpty() && selectionRange.end.column === 0) {
        finalSelectedRow--;
      }

      const nextRow = finalSelectedRow + 1;
      if (nextRow > lastBufferRow) {
        if (!selectionRange.isEmpty()) {
          rangesToDelete.push(new Range(selectionRange.start, this.buffer.getEndPosition()));
        }
        continue;
      }

      const firstContent = this.buffer.findInRangeSync(/\S/, [
        [nextRow, 0],
        [nextRow, Infinity],
      ]);
      const firstContentColumn =
        firstContent?.start.column ?? this.buffer.lineLengthForRow(nextRow);
      rangesToDelete.push(new Range(selectionRange.start, new Point(nextRow, firstContentColumn)));
    }

    rangesToDelete.sort((left, right) => left.start.compare(right.start));
    const mergedRanges = [];
    for (const range of rangesToDelete) {
      const previous = mergedRanges[mergedRanges.length - 1];
      if (previous && range.start.compare(previous.end) <= 0) {
        if (range.end.compare(previous.end) > 0) {
          mergedRanges[mergedRanges.length - 1] = new Range(previous.start, range.end);
        }
      } else {
        mergedRanges.push(new Range(range.start, range.end));
      }
    }

    this.transact(() => {
      for (let index = mergedRanges.length - 1; index >= 0; index--) {
        this.buffer.delete(mergedRanges[index]);
      }
    });
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, if the selection is empty, delete all characters
   * of the containing word following the cursor. Otherwise delete the selected
   * text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteToEndOfWord(options = {}) {
    if (!this.ensureWritable("deleteToEndOfWord", options)) return;
    this.mutateSelectedText((selection) => selection.deleteToEndOfWord(options));
  }

  /**
   * @public
   * @status extended
   *
   * Delete all lines intersecting selections.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  deleteLine(options = {}) {
    if (!this.ensureWritable("deleteLine", options)) return;
    this.mergeSelectionsOnSameRows();
    this.mutateSelectedText((selection) => selection.deleteLine(options));
  }

  /**
   * Ensure that this editor is not marked read-only before allowing a buffer modification to occur. If
   * the editor is read-only, require an explicit opt-in option to proceed (`bypassReadOnly`) or throw an Error.
   *
   * @private
   */
  ensureWritable(methodName, opts) {
    if (!opts.bypassReadOnly && this.isReadOnly()) {
      if (lumine.window.isDevMode() || lumine.window.isSpecMode()) {
        const e = new Error("Attempt to mutate a read-only TextEditor");
        e.detail =
          `Your package is attempting to call ${methodName} on an editor that has been marked read-only. ` +
          "Pass {bypassReadOnly: true} to modify it anyway, or test editors with .isReadOnly() before attempting " +
          "modifications.";
        throw e;
      }

      return false;
    }

    return true;
  }

  // Deferred mutations belong to the text and selection that initiated them.
  // Explicit row operations pass null because their target is not the cursor.
  captureTextMutationGuard(options, selections = this.selections) {
    const buffer = this.buffer;
    const revision = buffer.getTextRevision();
    const bypassReadOnly = options?.bypassReadOnly;
    const intent = this.selectionIntent;
    let currentSelections;
    if (selections) {
      if (selections !== this.selections && selections.some((selection) => selection.destroyed))
        return () => false;
      const count = this.getCursorCount();
      const targets = selections.map((selection) => [selection, selection.getBufferRange()]);
      currentSelections = this.cacheSelectionCheck(
        () =>
          this.selections.length === count &&
          targets.every(
            ([selection, range]) =>
              !selection.destroyed && selection.marker.matchesBufferRange(range),
          ),
      );
    }
    return () =>
      !this.isDestroyed() &&
      !buffer.isDestroyed() &&
      this.buffer === buffer &&
      (bypassReadOnly || !this.isReadOnly()) &&
      buffer.getTextRevision() === revision &&
      (!currentSelections || (this.selectionIntent === intent && currentSelections()));
  }

  /**
   * @category History
   */

  /**
   * @public
   * @status essential
   *
   * Undo the last change.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  undo(options = {}) {
    if (!this.ensureWritable("undo", options)) return;
    require("./text-editor-prepared-indent").cancel(this);
    const changed = this.avoidMergingSelections(() =>
      this.buffer.undo({ selectionsMarkerLayer: this.selectionsMarkerLayer }),
    );
    if (changed) this.getLastSelection().autoscroll();
  }

  /**
   * @public
   * @status essential
   *
   * Redo the last change.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor. (default: false)
   */
  redo(options = {}) {
    if (!this.ensureWritable("redo", options)) return;
    require("./text-editor-prepared-indent").cancel(this);
    const changed = this.avoidMergingSelections(() =>
      this.buffer.redo({ selectionsMarkerLayer: this.selectionsMarkerLayer }),
    );
    if (changed) this.getLastSelection().autoscroll();
  }

  /**
   * @public
   * @status extended
   *
   * Batch multiple operations as a single undo/redo step.
   *
   * Any group of operations that are logically grouped from the perspective of
   * undoing and redoing should be performed in a transaction. If you want to
   * abort the transaction, call {@link #abortTransaction} to terminate the function's
   * execution and revert any changes performed up to the abortion.
   *
   * Pass only a callback to use the default grouping interval.
   *
   * The callback runs synchronously; returned promises are not awaited before committing.
   *
   * @param {Number|Function} [groupingInterval] - The `Number` of milliseconds for which this transaction should be considered 'groupable' after it begins. If a transaction with a positive `groupingInterval` is committed while the previous transaction is still 'groupable', the two transactions are merged with respect to undo and redo.
   * @param {Function} [fn] - A `Function` to call inside the transaction.
   * @returns {*} The callback result, or undefined when the transaction is aborted.
   */
  transact(groupingInterval, fn) {
    const options = { selectionsMarkerLayer: this.selectionsMarkerLayer };
    if (typeof groupingInterval === "function") {
      fn = groupingInterval;
    } else {
      options.groupingInterval = groupingInterval;
    }
    return this.batchSelectionChanges(() => this.buffer.transact(options, fn));
  }

  /**
   * @public
   * @status experimental
   *
   * Prepare an editing operation and its automatic indentation, then publish
   * text and selections together as one undo step. With worker syntax, the
   * callback receives a private editor sharing the document's immutable text.
   * Make all edits through that editor and keep the callback synchronous.
   * Await completion before reading the live document or performing follow-up
   * edits. Cancellation or a superseding edit leaves the live document intact.
   *
   * @param {Function} callback - Synchronous editing callback receiving an editor.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels preparation.
   * @param {Boolean} [options.bypassReadOnly=false] - Allows changing a read-only editor.
   * @param {Boolean} [options.groupUndo=false] - Groups publication with recent edits.
   * @param {Function} [options.isCurrent] - Synchronous owner check before publication.
   * @param {Function} [options.withCommit] - Synchronous wrapper that must invoke the commit callback exactly once.
   * @param {Boolean} [options.prepareDraftIndentation=false] - Prepare against a private draft even when syntax runs in the renderer.
   * @returns {*|Promise} The synchronous result, or a promise for prepared publication.
   */
  transactWithAutoIndentation(callback, options = {}) {
    if (!this.ensureWritable("transactWithAutoIndentation", options)) return;
    if (options.signal?.aborted || options.isCurrent?.() === false) return false;
    const mode = this.buffer.getLanguageMode();
    if (
      typeof mode.scanPreparedIndentation !== "function" &&
      !(options.prepareDraftIndentation && typeof mode.scanDraftIndentation === "function")
    ) {
      const commit = () =>
        this.transact(options.groupUndo ? this.getUndoGroupingInterval() : 0, () => callback(this));
      return options.withCommit ? options.withCommit(commit) : commit();
    }
    return this.trackIndentation(
      require("./text-editor-prepared-indent").mutate(this, callback, options),
      mode,
    );
  }

  /**
   * @public
   * @status extended
   *
   * Abort an open transaction, undoing any operations performed so far
   * within the transaction.
   */
  abortTransaction() {
    return this.buffer.abortTransaction();
  }

  /**
   * @public
   * @status extended
   *
   * Create a pointer to the current state of the buffer for use
   * with {@link #revertToCheckpoint} and {@link #groupChangesSinceCheckpoint}.
   *
   * @returns {Number} checkpoint value.
   */
  createCheckpoint() {
    return this.buffer.createCheckpoint({
      selectionsMarkerLayer: this.selectionsMarkerLayer,
    });
  }

  /**
   * @public
   * @status extended
   *
   * Revert the buffer to the state it was in when the given
   * checkpoint was created.
   *
   * The redo stack will be empty following this operation, so changes since the
   * checkpoint will be lost. If the given checkpoint is no longer present in the
   * undo history, no changes will be made to the buffer and this method returns false.
   *
   * @param {Number} checkpoint - The checkpoint to revert to.
   * @returns {Boolean} Whether the operation succeeded.
   */
  revertToCheckpoint(checkpoint) {
    return this.buffer.revertToCheckpoint(checkpoint);
  }

  /**
   * @public
   * @status extended
   *
   * Group all changes since the given checkpoint into a single
   * transaction for purposes of undo/redo.
   *
   * If the given checkpoint is no longer present in the undo history, no
   * grouping will be performed and this method will return `false`.
   *
   * @param {Number} checkpoint - The checkpoint from which to group changes.
   * @returns {Boolean} indicating whether the operation succeeded.
   */
  groupChangesSinceCheckpoint(checkpoint) {
    return this.buffer.groupChangesSinceCheckpoint(checkpoint, {
      selectionsMarkerLayer: this.selectionsMarkerLayer,
    });
  }

  /**
   * @category Coordinates
   */

  /**
   * @public
   * @status essential
   *
   * Convert a position in buffer-coordinates to screen-coordinates.
   *
   * The position is clipped via {@link #clipBufferPosition} prior to the conversion.
   * The position is also clipped via {@link #clipScreenPosition} following the
   * conversion, which only makes a difference when `options` are supplied.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of [row, column].
   * @param {Object} [options] - An options object for {@link #clipScreenPosition}.
   * @returns {Point}
   */
  screenPositionForBufferPosition(bufferPosition, options) {
    return this.displayLayer.translateBufferPosition(bufferPosition, options);
  }

  /**
   * @public
   * @status essential
   *
   * Convert a position in screen-coordinates to buffer-coordinates.
   *
   * The position is clipped via {@link #clipScreenPosition} prior to the conversion.
   *
   * @param {Point|Array<Number>|Object} screenPosition - The screen position to convert.
   * @param {Object} [options] - Options for {@link #clipScreenPosition}.
   * @returns {Point}
   */
  bufferPositionForScreenPosition(screenPosition, options) {
    return this.displayLayer.translateScreenPosition(screenPosition, options);
  }

  /**
   * @public
   * @status essential
   *
   * Convert a range in buffer-coordinates to screen-coordinates.
   *
   * @param {Range|Array|Object} bufferRange - in buffer coordinates to translate into screen coordinates.
   * @param {Object} [options] - Options for this operation.
   * @returns {Range}
   */
  screenRangeForBufferRange(bufferRange, options) {
    bufferRange = Range.fromObject(bufferRange);
    const start = this.screenPositionForBufferPosition(bufferRange.start, options);
    const end = this.screenPositionForBufferPosition(bufferRange.end, options);
    return new Range(start, end);
  }

  /**
   * @public
   * @status essential
   *
   * Convert a range in screen-coordinates to buffer-coordinates.
   *
   * @param {Range|Array|Object} screenRange - in screen coordinates to translate into buffer coordinates.
   * @returns {Range}
   */
  bufferRangeForScreenRange(screenRange) {
    screenRange = Range.fromObject(screenRange);
    const start = this.bufferPositionForScreenPosition(screenRange.start);
    const end = this.bufferPositionForScreenPosition(screenRange.end);
    return new Range(start, end);
  }

  /**
   * @public
   * @status extended
   *
   * Convert a rectangular block of screen positions -- the same two columns
   * across a span of screen rows -- to buffer coordinates in bulk.
   *
   * For each screen row from `startRow` through `endRow`, the returned entry
   * carries the buffer range delimited by `[row, startColumn]` and
   * `[row, endColumn]`, translated exactly as
   * {@link #bufferRangeForScreenRange} translates them, with default clipping.
   * Columns beyond the end of a row's screen line clip to the end of that
   * line.
   *
   * When both columns clip to the same buffer position the entry's range is
   * empty, and `screenColumn` reports the screen column that position
   * occupies -- what {@link #screenPositionForBufferPosition} would return
   * for it. That is the datum which tells a row whose text ends before the
   * block apart from a row the block genuinely intersects. For non-empty
   * ranges `screenColumn` is `null`.
   *
   * This is equivalent to calling {@link #bufferRangeForScreenRange} once per
   * row, but the display layer walks its spatial index over the whole span a
   * single time, which is substantially faster for large blocks.
   *
   * @param {Number} startRow - The first screen row of the block.
   * @param {Number} endRow - The last screen row of the block, inclusive. Must be at least `startRow`.
   * @param {Number} startColumn - The screen column of the block's first edge.
   * @param {Number} endColumn - The screen column of the block's second edge. May be less than `startColumn`; the two are translated in the order given.
   * @param {Object} [options] - Pass `atomicSoftTabs: false` to address individual spaces.
   * @returns {Array} of `{bufferRange, screenColumn}` objects, one per screen row, where `bufferRange` is a {@link Range} and `screenColumn` is a `Number` or `null`.
   */
  bufferRangesForScreenColumnBlock(startRow, endRow, startColumn, endColumn, options) {
    return this.displayLayer.translateScreenColumnBlock(
      startRow,
      endRow,
      startColumn,
      endColumn,
      options,
    );
  }

  /**
   * @public
   * @status experimental
   *
   * Preview a screen-column block without modifying the committed selections.
   * Call update(screenPoint, {preserve}) while dragging, then commit() or cancel().
   * The optional preserve flag can change between the two corners. A new
   * session, external selection change or layout change cancels the preview.
   * Typing, deleting and pasting commit it before resolving their targets.
   *
   * @param {Point|Array<Number>|Object} anchor - Fixed corner in screen coordinates.
   * @param {Object} [options] - Preview options.
   * @param {Boolean} [options.preserve=false] - Keep the existing selections.
   * @param {Function} [options.onWillCommit] - Resolve any pending pointer move synchronously.
   * @param {Function} [options.onDidEnd] - Called once after commit or cancellation.
   * @returns {Object} Session with update, commit and cancel methods.
   */
  beginColumnSelection(anchor, options) {
    if (!this.isAlive()) throw new Error("Cannot select in a destroyed editor");
    const ColumnSelection = require("./column-selection");
    const previous = this.columnSelection;
    const session = new ColumnSelection(this, anchor, options);
    // Install first. If an end observer starts a newer gesture, it retires
    // this session in turn and remains the sole owner.
    this.columnSelection = session;
    this.selectionIntent++;
    try {
      previous?.cancel();
    } catch (error) {
      session.cancel();
      throw error;
    }
    return session;
  }

  /**
   * @public
   * @status experimental
   *
   * Resolve a pending gesture before an input handler reads its targets.
   * Safe to call again when forwarding the same input to the editor.
   * @returns {void}
   */
  commitSelectionPreview() {
    this.columnSelection?.commit();
  }

  /**
   * @public
   * @status extended
   *
   * Clip the given {@link Point} to a valid position in the buffer.
   *
   * If the given {@link Point} describes a position that is actually reachable by the
   * cursor based on the current contents of the buffer, it is returned
   * unchanged. If the {@link Point} does not describe a valid position, the closest
   * valid position is returned instead.
   *
   * ## Examples
   *
   * ```js
   * editor.clipBufferPosition([-1, -1]) // -> `[0, 0]`
   *
   * // When the line at buffer row 2 is 10 characters long
   * editor.clipBufferPosition([2, Infinity]) // -> `[2, 10]`
   * ```
   *
   * @param {Point|Array<Number>|Object} bufferPosition - The {@link Point} representing the position to clip.
   * @returns {Point}
   */
  clipBufferPosition(bufferPosition) {
    return this.buffer.clipPosition(bufferPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Clip the start and end of the given range to valid positions in the
   * buffer. See {@link #clipBufferPosition} for more information.
   *
   * @param {Range|Array|Object} range - The {@link Range} to clip.
   * @returns {Range}
   */
  clipBufferRange(range) {
    return this.buffer.clipRange(range);
  }

  /**
   * @public
   * @status extended
   *
   * Clip the given {@link Point} to a valid position on screen.
   *
   * If the given {@link Point} describes a position that is actually reachable by the
   * cursor based on the current contents of the screen, it is returned
   * unchanged. If the {@link Point} does not describe a valid position, the closest
   * valid position is returned instead.
   *
   * ## Examples
   *
   * ```js
   * editor.clipScreenPosition([-1, -1]) // -> `[0, 0]`
   *
   * // When the line at screen row 2 is 10 characters long
   * editor.clipScreenPosition([2, Infinity]) // -> `[2, 10]`
   * ```
   *
   * @param {Point|Array<Number>|Object} screenPosition - The {@link Point} representing the position to clip.
   * @param {Object} [options]
   * @param {String} [options.clipDirection] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Point} The clipped screen position.
   */
  clipScreenPosition(screenPosition, options) {
    return this.displayLayer.clipScreenPosition(screenPosition, options);
  }

  /**
   * @public
   * @status extended
   *
   * Clip the start and end of the given range to valid positions on screen.
   * See {@link #clipScreenPosition} for more information.
   *
   * @param {Range|Array|Object} screenRange - The {@link Range} to clip.
   * @param {Object} [options] - See {@link #clipScreenPosition} `options`.
   * @returns {Range}
   */
  clipScreenRange(screenRange, options) {
    screenRange = Range.fromObject(screenRange);
    const start = this.displayLayer.clipScreenPosition(screenRange.start, options);
    const end = this.displayLayer.clipScreenPosition(screenRange.end, options);
    return Range(start, end);
  }

  /**
   * @category Decorations
   */

  /**
   * @public
   * @status essential
   *
   * Add a decoration that tracks a {@link DisplayMarker}. When the
   * marker moves, is invalidated, or is destroyed, the decoration will be
   * updated to reflect the marker's state.
   *
   * The following are the supported decorations types:
   *
   * * __line__: Adds the given CSS `class` to the lines overlapping the rows
   *     spanned by the marker.
   * * __line-number__: Adds the given CSS `class` to the line numbers overlapping
   *     the rows spanned by the marker
   * * __text__: Injects spans into all text overlapping the marked range, then adds
   *     the given `class` or `style` to these spans. Use this to manipulate the foreground
   *     color or styling of text in a range.
   * * __highlight__: Creates an absolutely-positioned `.highlight` div to the editor
   *     containing nested divs that cover the marked region. For example, when the user
   *     selects text, the selection is implemented with a highlight decoration. The structure
   *     of this highlight will be:
   *     ```html
   *     <div class="highlight <your-class>">
   *       <!-- One region per row in the marked range. -->
   *       <div class="region"></div>
   *     </div>
   *     ```
   * * __overlay__: Positions the view associated with the given item at the head
   *     or tail of the given `DisplayMarker`, depending on the `position` property.
   * * __gutter__: Tracks a {@link DisplayMarker} in a {@link Gutter}. Gutter decorations are created
   *     by calling {@link Gutter#decorateMarker} on the desired `Gutter` instance.
   * * __block__: Positions the view associated with the given item before or
   *     after the row of the given {@link DisplayMarker}, depending on the `position` property.
   *     Block decorations at the same screen row are ordered by their `order` property.
   *     A block item takes the editor's selection background whenever its visual position
   *     before or after that row lies within a non-empty selection.
   * * __cursor__: Render a cursor at the head of the {@link DisplayMarker}. If multiple cursor decorations
   *     are created for the same marker, their class strings and style objects are combined
   *     into a single cursor. This decoration type may be used to style existing cursors
   *     by passing in their markers or to render artificial cursors that don't actually
   *     exist in the model by passing a marker that isn't associated with a real cursor.
   *
   * An overlay that can have neither side — the one it asked for is taken,
   * the other will not fit — is pushed clear of whatever is in its way
   * rather than drawn over it, and the wrapper is marked
   * `data-overlay-displaced` to say it is no longer touching its line.
   *
   * @param {DisplayMarker|Marker} marker - A {@link DisplayMarker} you want this decoration to follow.
   * @param {Object} decorationParams - An `Object` representing the decoration e.g. `{type: 'line-number', class: 'linter-error'}`
   * @param {String|Array<String>} decorationParams.type - Determines the behavior and appearance of this {@link Decoration}. Supported decoration types and their uses are listed above.
   * @param {String} [decorationParams.class] - This CSS class will be applied to the decorated line number, line, text spans, highlight regions, cursors, or overlay.
   * @param {Object} [decorationParams.style] - An `Object` containing CSS style properties to apply to the relevant DOM node. Currently this only works with a `type` of `cursor` or `text`.
   * @param {HTMLElement|Object} [decorationParams.item] - An `HTMLElement` or a model `Object` with a corresponding view registered. Only applicable to the `gutter`, `overlay` and `block` decoration types.
   * @param {Boolean} [decorationParams.onlyHead] - If `true`, the decoration will only be applied to the head of the `DisplayMarker`. Only applicable to the `line` and `line-number` decoration types.
   * @param {Boolean} [decorationParams.onlyEmpty] - If `true`, the decoration will only be applied if the associated `DisplayMarker` is empty. Only applicable to the `gutter`, `line`, and `line-number` decoration types.
   * @param {Boolean} [decorationParams.onlyNonEmpty] - If `true`, the decoration will only be applied if the associated `DisplayMarker` is non-empty. Only applicable to the `gutter`, `line`, and `line-number` decoration types.
   * @param {Boolean} [decorationParams.omitEmptyLastRow] - If `false`, the decoration will be applied to the last row of a non-empty range, even if it ends at column 0. Defaults to `true`. Only applicable to the `gutter`, `line`, and `line-number` decoration types.
   * @param {String} [decorationParams.position] - Only applicable to decorations of type `overlay` and `block`. Controls where the view is positioned relative to the `DisplayMarker`. Values can be `'head'` (the default) or `'tail'` for overlay decorations, and `'before'` (the default) or `'after'` for block decorations.
   * @param {Number} [decorationParams.order] - Only applicable to decorations of type `block`. Controls where the view is positioned relative to other block decorations at the same screen row. If unspecified, block decorations render oldest to newest.
   * @param {Boolean} [decorationParams.heightDependsOnWidth=true] - Set to `false` for a `block` whose height is independent of the editor width. The editor still measures it on creation and when its size changes, but skips remeasuring it solely because the viewport width changed.
   * @param {Boolean} [decorationParams.avoidOverflow] - Only applicable to decorations of type `overlay`. Determines whether the decoration adjusts its horizontal or vertical position to remain fully visible when it would otherwise overflow the editor. Defaults to `true`. An overlay that opts out is neither moved by nor an obstacle to the placement described below.
   * @param {String} [decorationParams.side] - Only applicable to decorations of type `overlay`. The side of the line the overlay asks for, `'above'` or `'below'` (the default). It is a request, not a guarantee: an overlay takes the other side when the one it asked for will not fit the window or is already taken, and the side it ended up on is reported back on the wrapper as `data-overlay-position`.
   * @param {Boolean} [decorationParams.lockSide] - Only applicable to decorations of type `overlay` with overflow avoidance enabled. If `true`, retains the side selected when the mounted overlay first has a nonzero width and height. Scrolling and resizing keep following its marker without switching sides, even if the overlay later overflows the window. A new decoration or remounted overlay chooses again. Defaults to `false`.
   * @param {Number} [decorationParams.priority] - Only applicable to decorations of type `overlay`. When several overlays want the same side of the same line, the higher priority chooses first and the others work around it; it also decides which one paints on top. Defaults to `0`. The convention across the bundled packages is `autocomplete` 2, `intentions` 1, `hover` 0.
   * @param {String} [decorationParams.cursorAnchor] - For `text` decorations that insert visual content. Use `start` for content prepended to the range and `end` for content appended to it. A caret at that boundary and its native input are laid out before the added content.
   * @returns {Decoration} created {@link Decoration} object.
   */
  decorateMarker(marker, decorationParams) {
    return this.decorationManager.decorateMarker(marker, decorationParams);
  }

  /**
   * @public
   * @status essential
   *
   * Add a decoration to every marker in the given marker layer. Can
   * be used to decorate a large number of markers without having to create and
   * manage many individual decorations.
   *
   * @param {DisplayMarkerLayer|MarkerLayer} markerLayer - A {@link DisplayMarkerLayer} or {@link MarkerLayer} to decorate.
   * @param {Object} decorationParams - The same parameters that are passed to {@link TextEditor#decorateMarker}, except the `type` cannot be `overlay` or `gutter`.
   * @returns {LayerDecoration}
   */
  decorateMarkerLayer(markerLayer, decorationParams) {
    return this.decorationManager.decorateMarkerLayer(markerLayer, decorationParams);
  }

  /**
   * @category Decorations
   */

  /**
   * @public
   * @status extended
   *
   * Coalesce decoration and marker-layer update notifications for synchronous work.
   * Does not open an undo transaction. Individual marker change and decoration
   * add/remove events remain synchronous. Nested batches publish one final update,
   * including applied changes when the callback throws. Promises are not awaited.
   *
   * @param {Function} callback - Work that creates, moves, updates or removes decorations and markers.
   * @returns {*} The callback result.
   */
  batchDecorations(callback) {
    return this.batchSelectionChanges(() => this.decorationManager.batch(callback));
  }

  // Deprecated: Get all the decorations within a screen row range on the default
  // layer.
  //
  // * `startScreenRow` the `Number` beginning screen row
  // * `endScreenRow` the `Number` end screen row (inclusive)
  //
  // Returns an `Object` of decorations in the form
  //  `{1: [{id: 10, type: 'line-number', class: 'someclass'}], 2: ...}`
  //   where the keys are {@link DisplayMarker} IDs, and the values are an array of decoration
  //   params objects attached to the marker.
  // Returns an empty object when no decorations are found
  decorationsForScreenRowRange(startScreenRow, endScreenRow) {
    return this.decorationManager.decorationsForScreenRowRange(startScreenRow, endScreenRow);
  }

  decorationsStateForScreenRowRange(startScreenRow, endScreenRow) {
    return this.decorationManager.decorationsStateForScreenRowRange(startScreenRow, endScreenRow);
  }

  /**
   * @public
   * @status extended
   *
   * Get all decorations.
   *
   * @param {Object} [propertyFilter] - An `Object` containing key value pairs that the returned decorations' properties must match.
   * @returns {Array<Decoration>} The decorations matching the property filter.
   */
  getDecorations(propertyFilter) {
    return this.decorationManager.getDecorations(propertyFilter);
  }

  /**
   * @public
   * @status extended
   *
   * Get all decorations of type 'line'.
   *
   * @param {Object} [propertyFilter] - An `Object` containing key value pairs that the returned decorations' properties must match.
   * @returns {Array<Decoration>} The decorations matching the property filter.
   */
  getLineDecorations(propertyFilter) {
    return this.decorationManager.getLineDecorations(propertyFilter);
  }

  /**
   * @public
   * @status extended
   *
   * Get all decorations of type 'line-number'.
   *
   * @param {Object} [propertyFilter] - An `Object` containing key value pairs that the returned decorations' properties must match.
   * @returns {Array<Decoration>} The decorations matching the property filter.
   */
  getLineNumberDecorations(propertyFilter) {
    return this.decorationManager.getLineNumberDecorations(propertyFilter);
  }

  /**
   * @public
   * @status extended
   *
   * Get all decorations of type 'highlight'.
   *
   * @param {Object} [propertyFilter] - An `Object` containing key value pairs that the returned decorations' properties must match.
   * @returns {Array<Decoration>} The decorations matching the property filter.
   */
  getHighlightDecorations(propertyFilter) {
    return this.decorationManager.getHighlightDecorations(propertyFilter);
  }

  /**
   * @public
   * @status extended
   *
   * Get all decorations of type 'overlay'.
   *
   * @param {Object} [propertyFilter] - An `Object` containing key value pairs that the returned decorations' properties must match.
   * @returns {Array<Decoration>} The decorations matching the property filter.
   */
  getOverlayDecorations(propertyFilter) {
    return this.decorationManager.getOverlayDecorations(propertyFilter);
  }

  /**
   * @category Markers
   */

  /**
   * @public
   * @status essential
   *
   * Create a marker on the default marker layer with the given range
   * in buffer coordinates. This marker will maintain its logical location as the
   * buffer is changed, so if you mark a particular word, the marker will remain
   * over that word even if the word's location in the buffer changes.
   *
   * @param {Range|Array|Object} bufferRange - A {@link Range} or range-compatible `Array`
   * @param {Object} [options] - A hash of key-value pairs to associate with the marker. There are also reserved property names that have marker-specific meaning.
   * @param {Boolean} [options.maintainHistory] - Whether to store this marker's range before and after each change in the undo history. This allows the marker's position to be restored more accurately for certain undo/redo operations, but uses more time and memory. (default: false)
   * @param {Boolean} [options.reversed] - Creates the marker in a reversed orientation. (default: false)
   * @param {String} [options.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @returns {DisplayMarker}
   */
  markBufferRange(bufferRange, options) {
    return this.defaultMarkerLayer.markBufferRange(bufferRange, options);
  }

  /**
   * @public
   * @status essential
   *
   * Create a marker on the default marker layer with the given range
   * in screen coordinates. This marker will maintain its logical location as the
   * buffer is changed, so if you mark a particular word, the marker will remain
   * over that word even if the word's location in the buffer changes.
   *
   * @param {Range|Array|Object} screenRange - A {@link Range} or range-compatible `Array`
   * @param {Object} [options] - A hash of key-value pairs to associate with the marker. There are also reserved property names that have marker-specific meaning.
   * @param {Boolean} [options.maintainHistory] - Whether to store this marker's range before and after each change in the undo history. This allows the marker's position to be restored more accurately for certain undo/redo operations, but uses more time and memory. (default: false)
   * @param {Boolean} [options.reversed] - Creates the marker in a reversed orientation. (default: false)
   * @param {String} [options.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @returns {DisplayMarker}
   */
  markScreenRange(screenRange, options) {
    return this.defaultMarkerLayer.markScreenRange(screenRange, options);
  }

  /**
   * @public
   * @status essential
   *
   * Create a marker on the default marker layer with the given buffer
   * position and no tail. To group multiple markers together in their own
   * private layer, see {@link #addMarkerLayer}.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or point-compatible `Array`
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @returns {DisplayMarker}
   */
  markBufferPosition(bufferPosition, options) {
    return this.defaultMarkerLayer.markBufferPosition(bufferPosition, options);
  }

  /**
   * @public
   * @status essential
   *
   * Create a marker on the default marker layer with the given screen
   * position and no tail. To group multiple markers together in their own
   * private layer, see {@link #addMarkerLayer}.
   *
   * @param {Point|Array<Number>|Object} screenPosition - A {@link Point} or point-compatible `Array`
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @param {String} [options.clipDirection] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {DisplayMarker} The new marker.
   */
  markScreenPosition(screenPosition, options) {
    return this.defaultMarkerLayer.markScreenPosition(screenPosition, options);
  }

  /**
   * @public
   * @status essential
   *
   * Find all {@link DisplayMarker DisplayMarkers} on the default marker layer that
   * match the given properties.
   *
   * This method finds markers based on the given properties. Markers can be
   * associated with custom properties that will be compared with basic equality.
   * In addition, there are several special properties that will be compared
   * with the range of the markers rather than their properties.
   *
   * @param {Object} [params] - An `Object` containing properties that each returned marker must satisfy. Markers can be associated with custom properties, which are compared with basic equality. In addition, several reserved properties can be used to filter markers based on their current range:
   * @param {Number} [params.startBufferRow] - Only include markers starting at this row in buffer coordinates.
   * @param {Number} [params.endBufferRow] - Only include markers ending at this row in buffer coordinates.
   * @param {Range} [params.containsBufferRange] - Only include markers containing this {@link Range} or in range-compatible `Array` in buffer coordinates.
   * @param {Point} [params.containsBufferPosition] - Only include markers containing this {@link Point} or `Array` of `[row, column]` in buffer coordinates.
   * @returns {Array<DisplayMarker>} The markers matching the query.
   */
  findMarkers(params) {
    return this.defaultMarkerLayer.findMarkers(params);
  }

  /**
   * @public
   * @status extended
   *
   * Get the {@link DisplayMarker} on the default layer for the given
   * marker id.
   *
   * @param {Number} id - id of the marker
   * @returns {DisplayMarker|undefined} The marker on the default layer, or undefined when the id is unknown.
   */
  getMarker(id) {
    return this.defaultMarkerLayer.getMarker(id);
  }

  /**
   * @public
   * @status extended
   *
   * Get all {@link DisplayMarker DisplayMarkers} on the default marker layer. Consider
   * using {@link #findMarkers}
   * @returns {Array<DisplayMarker>} The markers on the default layer.
   */
  getMarkers() {
    return this.defaultMarkerLayer.getMarkers();
  }

  /**
   * @public
   * @status extended
   *
   * Get the number of markers in the default marker layer.
   *
   * @returns {Number}
   */
  getMarkerCount() {
    return this.defaultMarkerLayer.getMarkerCount();
  }

  destroyMarker(id) {
    const marker = this.getMarker(id);
    if (marker) marker.destroy();
  }

  /**
   * @public
   * @status essential
   *
   * Create a marker layer to group related markers.
   *
   * @param {Object} [options] - An `Object` containing the following keys:
   * @param {Boolean} [options.maintainHistory] - A `Boolean` indicating whether marker state should be restored on undo/redo. Defaults to `false`.
   * @param {Boolean} [options.persistent] - A `Boolean` indicating whether or not this marker layer should be serialized and deserialized along with the rest of the buffer. Defaults to `false`. If `true`, the marker layer's id will be maintained across the serialization boundary, allowing you to retrieve it via {@link #getMarkerLayer}.
   * @param {Function} [options.trackRanges] - A synchronous callback applying custom edit tracking to touched markers. See {@link TextBuffer#addMarkerLayer} for its arguments and return value. The callback is not serialized and can be replaced through {@link DisplayMarkerLayer#setRangeTracker}.
   * @returns {DisplayMarkerLayer}
   */
  addMarkerLayer(options) {
    return this.displayLayer.addMarkerLayer(options);
  }

  /**
   * @public
   * @status essential
   *
   * Get a {@link DisplayMarkerLayer} by id.
   *
   * @param {String} id - The id of the marker layer to retrieve.
   * @returns {DisplayMarkerLayer|undefined} The layer, or undefined when the id is unknown.
   */
  getMarkerLayer(id) {
    return this.displayLayer.getMarkerLayer(id);
  }

  /**
   * @public
   * @status essential
   *
   * Get the default {@link DisplayMarkerLayer}.
   *
   * All marker APIs not tied to an explicit layer interact with this default
   * layer.
   *
   * @returns {DisplayMarkerLayer}
   */
  getDefaultMarkerLayer() {
    return this.defaultMarkerLayer;
  }

  /**
   * @category Cursors
   */

  /**
   * @public
   * @status essential
   *
   * Get the position of the most recently added cursor in buffer
   * coordinates.
   *
   * @returns {Point}
   */
  getCursorBufferPosition() {
    return this.getLastCursor().getBufferPosition();
  }

  /**
   * @public
   * @status essential
   *
   * Get the position of all the cursor positions in buffer coordinates.
   *
   * @returns {Array<Point>} The cursor positions in creation order.
   */
  getCursorBufferPositions() {
    this.createLastSelectionIfNeeded();
    return this.cursors.map((cursor) => cursor.getBufferPosition());
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor to the given position in buffer coordinates.
   *
   * If there are multiple cursors, they will be consolidated to a single cursor.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or `Array` of `[row, column]`
   * @param {Object} [options] - An `Object` containing the following keys:
   * @param {Boolean} [options.autoscroll] - Determines whether the editor scrolls to the new cursor's position. Defaults to true.
   * @param {String|Number|Array<Number>} [options.mode] - The scroll mode when autoscrolling. See {@link #scrollToScreenRange}.
   */
  setCursorBufferPosition(position, options) {
    return this.moveCursors((cursor) => cursor.setBufferPosition(position, options));
  }

  /**
   * @public
   * @status essential
   *
   * Get a {@link Cursor} at given screen coordinates {@link Point}
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or `Array` of `[row, column]`
   * @returns {Cursor|undefined} first matched {@link Cursor} or undefined
   */
  getCursorAtScreenPosition(position) {
    const selection = this.getSelectionAtScreenPosition(position);
    if (selection && selection.getHeadScreenPosition().isEqual(position)) {
      return selection.cursor;
    }
  }

  /**
   * @public
   * @status essential
   *
   * Get the position of the most recently added cursor in screen
   * coordinates.
   *
   * @returns {Point}
   */
  getCursorScreenPosition() {
    return this.getLastCursor().getScreenPosition();
  }

  /**
   * @public
   * @status essential
   *
   * Get the position of all the cursor positions in screen coordinates.
   *
   * @returns {Array<Point>} The cursor positions in creation order.
   */
  getCursorScreenPositions() {
    this.createLastSelectionIfNeeded();
    return this.cursors.map((cursor) => cursor.getScreenPosition());
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor to the given position in screen coordinates.
   *
   * If there are multiple cursors, they will be consolidated to a single cursor.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or `Array` of `[row, column]`
   * @param {Object} [options] - An `Object` combining options for {@link #clipScreenPosition} with:
   * @param {Boolean} [options.autoscroll] - Determines whether the editor scrolls to the new cursor's position. Defaults to true.
   * @param {String|Number|Array<Number>} [options.mode] - The scroll mode when autoscrolling. See {@link #scrollToScreenRange}.
   */
  setCursorScreenPosition(position, options) {
    return this.moveCursors((cursor) => cursor.setScreenPosition(position, options));
  }

  /**
   * @public
   * @status essential
   *
   * Add a cursor at the given position in buffer coordinates.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of `[row, column]`
   * @param {Object} [options] - Options for this operation.
   * @param {Boolean} [options.autoscroll=true] - Scroll to the new cursor or selection.
   * @param {String|Number|Array<Number>} [options.mode] - Scroll mode; see {@link #scrollToScreenRange}.
   * @returns {Cursor}
   */
  addCursorAtBufferPosition(bufferPosition, options) {
    this.selectionsMarkerLayer.markBufferPosition(bufferPosition, {
      invalidate: "never",
    });
    if (!options || options.autoscroll !== false)
      this.getLastSelection().cursor.autoscroll({ mode: options?.mode });
    return this.getLastSelection().cursor;
  }

  /**
   * @public
   * @status essential
   *
   * Add a cursor at the position in screen coordinates.
   *
   * @param {Point|Array<Number>|Object} screenPosition - A {@link Point} or `Array` of `[row, column]`
   * @param {Object} [options] - Options for this operation.
   * @param {Boolean} [options.autoscroll=true] - Scroll to the new cursor or selection.
   * @param {String|Number|Array<Number>} [options.mode] - Scroll mode; see {@link #scrollToScreenRange}.
   * @returns {Cursor}
   */
  addCursorAtScreenPosition(screenPosition, options) {
    this.selectionsMarkerLayer.markScreenPosition(screenPosition, {
      invalidate: "never",
    });
    if (!options || options.autoscroll !== false)
      this.getLastSelection().cursor.autoscroll({ mode: options?.mode });
    return this.getLastSelection().cursor;
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this editor has more than one cursor.
   *
   * @returns {Boolean} indicating whether or not there are multiple cursors.
   */
  hasMultipleCursors() {
    return this.getCursorCount() > 1;
  }

  /**
   * @public
   * @status extended
   *
   * Count the editor's cursors without copying the cursor array.
   * @returns {Number} The number of cursors, one per selection.
   */
  getCursorCount() {
    this.createLastSelectionIfNeeded();
    return this.cursors.length;
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor up one row in screen coordinates.
   *
   * @param {Number} [lineCount] - number of lines to move
   */
  moveUp(lineCount) {
    return this.moveCursors((cursor) => cursor.moveUp(lineCount, { moveToEndOfSelection: true }));
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor down one row in screen coordinates.
   *
   * @param {Number} [lineCount] - number of lines to move
   */
  moveDown(lineCount) {
    return this.moveCursors((cursor) => cursor.moveDown(lineCount, { moveToEndOfSelection: true }));
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor left one column.
   *
   * @param {Number} [columnCount] - number of columns to move (default: 1)
   */
  moveLeft(columnCount) {
    return this.moveCursors((cursor) =>
      cursor.moveLeft(columnCount, { moveToEndOfSelection: true }),
    );
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor right one column.
   *
   * @param {Number} [columnCount] - number of columns to move (default: 1)
   */
  moveRight(columnCount) {
    return this.moveCursors((cursor) =>
      cursor.moveRight(columnCount, { moveToEndOfSelection: true }),
    );
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the beginning of its line in buffer coordinates.
   */
  moveToBeginningOfLine() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the beginning of its line in screen coordinates.
   */
  moveToBeginningOfScreenLine() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfScreenLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the first non-whitespace character of its line.
   *
   * @param {Object} [options] - Cursor position options, including `autoscroll` and `mode`.
   */
  moveToFirstCharacterOfLine(options) {
    return this.moveCursors((cursor) => cursor.moveToFirstCharacterOfLine(options));
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the end of its line in buffer coordinates.
   */
  moveToEndOfLine() {
    return this.moveCursors((cursor) => cursor.moveToEndOfLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the end of its line in screen coordinates.
   */
  moveToEndOfScreenLine() {
    return this.moveCursors((cursor) => cursor.moveToEndOfScreenLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the beginning of its surrounding word.
   */
  moveToBeginningOfWord() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfWord());
  }

  /**
   * @public
   * @status essential
   *
   * Move every cursor to the end of its surrounding word.
   */
  moveToEndOfWord() {
    return this.moveCursors((cursor) => cursor.moveToEndOfWord());
  }

  // Cursor Extended

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the top of the buffer.
   *
   * If there are multiple cursors, they will be merged into a single cursor.
   */
  moveToTop() {
    return this.moveCursors((cursor) => cursor.moveToTop());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the bottom of the buffer.
   *
   * If there are multiple cursors, they will be merged into a single cursor.
   */
  moveToBottom() {
    return this.moveCursors((cursor) => cursor.moveToBottom());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the beginning of the next word.
   */
  moveToBeginningOfNextWord() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfNextWord());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the previous word boundary.
   */
  moveToPreviousWordBoundary() {
    return this.moveCursors((cursor) => cursor.moveToPreviousWordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the next word boundary.
   */
  moveToNextWordBoundary() {
    return this.moveCursors((cursor) => cursor.moveToNextWordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the previous subword boundary.
   */
  moveToPreviousSubwordBoundary() {
    return this.moveCursors((cursor) => cursor.moveToPreviousSubwordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the next subword boundary.
   */
  moveToNextSubwordBoundary() {
    return this.moveCursors((cursor) => cursor.moveToNextSubwordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the beginning of the next paragraph.
   */
  moveToBeginningOfNextParagraph() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfNextParagraph());
  }

  /**
   * @public
   * @status extended
   *
   * Move every cursor to the beginning of the previous paragraph.
   */
  moveToBeginningOfPreviousParagraph() {
    return this.moveCursors((cursor) => cursor.moveToBeginningOfPreviousParagraph());
  }

  /**
   * @public
   * @status extended
   *
   * Get the most recently added cursor.
   *
   * @returns {Cursor} most recently added {@link Cursor}
   */
  getLastCursor() {
    this.createLastSelectionIfNeeded();
    return _.last(this.cursors);
  }

  /**
   * @public
   * @status extended
   *
   * Get the word under the most recently added cursor.
   *
   * @param {Object} [options] - See {@link Cursor#getCurrentWordBufferRange}.
   * @returns {String} word surrounding the most recently added cursor.
   */
  getWordUnderCursor(options) {
    return this.getTextInBufferRange(this.getLastCursor().getCurrentWordBufferRange(options));
  }

  /**
   * @public
   * @status extended
   *
   * Get an Array of all {@link Cursor Cursors}.
   * @returns {Array<Cursor>} The cursors in creation order.
   */
  getCursors() {
    this.createLastSelectionIfNeeded();
    return this.cursors.slice();
  }

  /**
   * @public
   * @status extended
   *
   * Get all {@link Cursor Cursors}, ordered by their position in the buffer
   * instead of the order in which they were added.
   *
   * @returns {Array<Cursor>} The cursors ordered by buffer position.
   */
  getCursorsOrderedByBufferPosition() {
    return this.getCursors().sort((a, b) => a.compare(b));
  }

  cursorsForScreenRowRange(startScreenRow, endScreenRow) {
    const cursors = [];
    for (let marker of this.selectionsMarkerLayer.findMarkers({
      intersectsScreenRowRange: [startScreenRow, endScreenRow],
    })) {
      const cursor = this.cursorsByMarkerId.get(marker.id);
      if (cursor) cursors.push(cursor);
    }
    return cursors;
  }

  // Add a cursor based on the given {@link DisplayMarker}.
  addCursor(marker) {
    const cursor = new Cursor({
      editor: this,
      marker,
    });
    this.cursors.push(cursor);
    this.cursorsByMarkerId.set(marker.id, cursor);
    return cursor;
  }

  moveCursors(fn) {
    return this.transact(() => {
      this.getCursors().forEach(fn);
      return this.mergeCursors();
    });
  }

  cursorMoved(event) {
    return this.emitter.emit("did-change-cursor-position", event);
  }

  cursorBufferPositionChanged(event) {
    return this.emitter.emit("did-change-cursor-buffer-position", event);
  }

  // Merge cursors that have the same screen position
  mergeCursors() {
    const positions = {};
    const doomed = [];
    for (let cursor of this.getCursors()) {
      const position = cursor.getBufferPosition().toString();
      if (Object.hasOwn(positions, position)) {
        // A cursor and its selection share one marker, so destroying either
        // destroys both; the selection is the handle the batch takes.
        doomed.push(cursor.selection);
      } else {
        positions[position] = true;
      }
    }
    this.destroySelections(doomed);
  }

  /**
   * @category Selections
   */

  /**
   * @public
   * @status essential
   *
   * Get the selected text of the most recently added selection.
   *
   * @param {Object} [options] - Optional limits checked before reading the text.
   * @param {Number} [options.maxLength] - Maximum number of UTF-16 code units.
   * @param {Boolean} [options.singleLine=false] - Return an empty string for a
   *   selection spanning multiple buffer rows, before checking the length.
   * @returns {String|null} The complete selection, or `null` if it exceeds the limit.
   */
  getSelectedText({ maxLength = Infinity, singleLine = false } = {}) {
    if (maxLength === Infinity && !singleLine) return this.getLastSelection().getText();
    if (maxLength !== Infinity && (!Number.isSafeInteger(maxLength) || maxLength < 0))
      throw new RangeError("maxLength must be a non-negative integer or Infinity");
    const range = this.getSelectedBufferRange();
    const oneRow = range.start.row === range.end.row;
    if (singleLine && !oneRow) return "";
    if (maxLength !== Infinity) {
      // Selection markers already have valid, ordered buffer coordinates.
      const length = oneRow
        ? range.end.column - range.start.column
        : this.buffer.getTextLengthInRange(range);
      if (length > maxLength) return null;
    }
    return this.buffer.getTextInRange(range);
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Range} of the most recently added selection in buffer
   * coordinates.
   *
   * @returns {Range}
   */
  getSelectedBufferRange() {
    return this.getLastSelection().getBufferRange();
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Range Ranges} of all selections in buffer coordinates.
   *
   * The ranges are sorted by when the selections were added. Most recent at the end.
   *
   * @returns {Array<Range>} The selection ranges in creation order.
   */
  getSelectedBufferRanges() {
    this.createLastSelectionIfNeeded();
    return this.selections.map((selection) => selection.getBufferRange());
  }

  /**
   * @public
   * @status extended
   *
   * Check all selections for selected text.
   * @returns {Boolean} True if at least one selection contains text.
   */
  hasNonEmptySelection() {
    return (
      !this.hasDistinctPointSelections() &&
      this.selections.some((selection) => !selection.isEmpty())
    );
  }

  hasDistinctPointSelections() {
    const layer = this.selectionsMarkerLayer.bufferMarkerLayer;
    return (
      !this.buffer.atomicEditContext &&
      this.selections.length > 0 &&
      layer.index.hasDistinctPointRows &&
      layer.getMarkerCount() === this.selections.length
    );
  }

  /**
   * @public
   * @status extended
   *
   * Compare ranges in selection creation order, ignoring direction.
   * @param {Array<Range>} ranges - Ranges from {@link #getSelectedBufferRanges}.
   * @returns {Boolean} Whether every range and the selection count match.
   */
  hasSelectedBufferRanges(ranges) {
    if (this.isDestroyed() || this.selections.length !== ranges.length) return false;
    for (let i = 0; i < ranges.length; i++) {
      if (!this.selections[i].marker.matchesBufferRange(ranges[i])) return false;
    }
    return true;
  }

  /**
   * @public
   * @status extended
   *
   * Capture the ordered selections for a deferred action. A move away and
   * back to the same selections matches again. Document changes must be
   * checked separately.
   * @param {Object} [options] - Selection comparison options.
   * @param {Boolean} [options.includeDirection=true] - Compare selection directions too.
   * @returns {Function} A check that returns false after editor destruction.
   */
  captureSelectionState({ includeDirection = true } = {}) {
    if (this.isDestroyed()) return () => false;
    const ranges = this.getSelectedBufferRanges();
    const directions =
      includeDirection && this.selections.map((selection) => selection.isReversed());
    return this.cacheSelectionCheck(
      () =>
        this.hasSelectedBufferRanges(ranges) &&
        (!directions ||
          this.selections.every((selection, i) => selection.isReversed() === directions[i])),
    );
  }

  // The caller has just captured the current selections. Keep the last
  // comparison only until one of its inputs changes.
  cacheSelectionCheck(compare) {
    const layer = this.selectionsMarkerLayer;
    const bufferLayer = layer.bufferMarkerLayer;
    // List edits, individual marker moves and document splices have independent
    // lifetimes. Compare actual values again only when one of them changes.
    let list = this.selectionListGeneration;
    let moves = bufferLayer.markerPositionGeneration;
    let splices = layer.bufferMarkerPositionsDirty ? -1 : layer.bufferMarkerPositionGeneration;
    let matches = true;
    return () => {
      if (this.isDestroyed()) return false;
      if (
        list !== this.selectionListGeneration ||
        moves !== bufferLayer.markerPositionGeneration ||
        splices !== layer.bufferMarkerPositionGeneration ||
        layer.bufferMarkerPositionsDirty
      ) {
        list = this.selectionListGeneration;
        moves = bufferLayer.markerPositionGeneration;
        splices = layer.bufferMarkerPositionsDirty ? -1 : layer.bufferMarkerPositionGeneration;
        matches = compare();
      }
      return matches;
    };
  }

  // Prepared edits also own the actual selection objects they will mutate.
  matchesSelectionState(records) {
    if (this.isDestroyed() || this.selections.length !== records.length) return false;
    for (let i = 0; i < records.length; i++) {
      const { selection, range, reversed } = records[i];
      if (
        selection !== this.selections[i] ||
        selection.destroyed ||
        selection.isReversed() !== reversed ||
        !selection.marker.matchesBufferRange(range)
      )
        return false;
    }
    return true;
  }

  /**
   * @public
   * @status essential
   *
   * Set the selected range in buffer coordinates. If there are multiple
   * selections, they are reduced to a single selection with the given range.
   *
   * @param {Range|Array|Object} bufferRange - A {@link Range} or range-compatible `Array`.
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   * @param {Boolean} [options.preserveFolds] - A `Boolean`, which if `true` preserves the fold settings after the selection is set.
   */
  setSelectedBufferRange(bufferRange, options) {
    return this.setSelectedBufferRanges([bufferRange], options);
  }

  /**
   * @public
   * @status essential
   *
   * Set the selected ranges in buffer coordinates. If there are multiple
   * selections, they are replaced by new selections with the given ranges.
   *
   * @param {Array<Range|Array|Object>} bufferRanges - An `Array` of {@link Range Ranges} or range-compatible `Arrays`.
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   * @param {Boolean} [options.preserveFolds] - A `Boolean`, which if `true` preserves the fold settings after the selection is set.
   */
  setSelectedBufferRanges(bufferRanges, options = {}) {
    if (!bufferRanges.length) throw new Error("Passed an empty array to setSelectedBufferRanges");

    const selections = this.getSelections();
    const selectionOptions = { ...options, autoscroll: false };

    this.mergeIntersectingSelections(selectionOptions, () => {
      if (selections.length > bufferRanges.length)
        this.destroySelections(selections.slice(bufferRanges.length));
      for (let i = 0; i < bufferRanges.length; i++) {
        let bufferRange = bufferRanges[i];
        bufferRange = Range.fromObject(bufferRange);
        if (selections[i]) {
          selections[i].setBufferRange(bufferRange, selectionOptions);
        } else {
          this.addSelectionForBufferRange(bufferRange, selectionOptions);
        }
      }
    });
    if (options.autoscroll !== false) this.getLastSelection().autoscroll({ mode: options.mode });
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Range} of the most recently added selection in screen
   * coordinates.
   *
   * @returns {Range}
   */
  getSelectedScreenRange() {
    return this.getLastSelection().getScreenRange();
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Range Ranges} of all selections in screen coordinates.
   *
   * The ranges are sorted by when the selections were added. Most recent at the end.
   *
   * @returns {Array<Range>} The selection ranges in creation order.
   */
  getSelectedScreenRanges() {
    this.createLastSelectionIfNeeded();
    return this.selections.map((selection) => selection.getScreenRange());
  }

  /**
   * @public
   * @status essential
   *
   * Set the selected range in screen coordinates. If there are multiple
   * selections, they are reduced to a single selection with the given range.
   *
   * @param {Range|Array|Object} screenRange - A {@link Range} or range-compatible `Array`.
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   */
  setSelectedScreenRange(screenRange, options) {
    return this.setSelectedBufferRange(
      this.bufferRangeForScreenRange(screenRange, options),
      options,
    );
  }

  /**
   * @public
   * @status essential
   *
   * Set the selected ranges in screen coordinates. If there are multiple
   * selections, they are replaced by new selections with the given ranges.
   *
   * @param {Array<Range|Array|Object>} screenRanges - An `Array` of {@link Range Ranges} or range-compatible `Arrays`.
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   */
  setSelectedScreenRanges(screenRanges, options = {}) {
    if (!screenRanges.length) throw new Error("Passed an empty array to setSelectedScreenRanges");

    const selections = this.getSelections();
    const selectionOptions = { ...options, autoscroll: false };

    this.mergeIntersectingSelections(selectionOptions, () => {
      if (selections.length > screenRanges.length)
        this.destroySelections(selections.slice(screenRanges.length));
      for (let i = 0; i < screenRanges.length; i++) {
        let screenRange = screenRanges[i];
        screenRange = Range.fromObject(screenRange);
        if (selections[i]) {
          selections[i].setScreenRange(screenRange, selectionOptions);
        } else {
          this.addSelectionForScreenRange(screenRange, selectionOptions);
        }
      }
    });
    if (options.autoscroll !== false) this.getLastSelection().autoscroll({ mode: options.mode });
  }

  /**
   * @public
   * @status essential
   *
   * Add a selection for the given range in buffer coordinates.
   *
   * @param {Range|Array|Object} bufferRange - A {@link Range}
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   * @param {Boolean} [options.preserveFolds] - A `Boolean`, which if `true` preserves the fold settings after the selection is set.
   * @param {Boolean} [options.autoscroll=true] - Scroll to the new cursor or selection.
   * @param {String|Number|Array<Number>} [options.mode] - Scroll mode; see {@link #scrollToScreenRange}.
   * @returns {Selection} added {@link Selection}.
   */
  addSelectionForBufferRange(bufferRange, options = {}) {
    bufferRange = Range.fromObject(bufferRange);
    if (!options.preserveFolds) {
      this.displayLayer.destroyFoldsContainingBufferPositions(
        [bufferRange.start, bufferRange.end],
        true,
      );
    }
    this.selectionsMarkerLayer.markBufferRange(bufferRange, {
      invalidate: "never",
      reversed: options.reversed != null ? options.reversed : false,
    });
    if (options.autoscroll !== false) this.getLastSelection().autoscroll({ mode: options.mode });
    return this.getLastSelection();
  }

  /**
   * @public
   * @status essential
   *
   * Add a selection for the given range in screen coordinates.
   *
   * @param {Range|Array|Object} screenRange - A {@link Range}
   * @param {Object} [options] - An `Object` of options:
   * @param {Boolean} [options.reversed] - A `Boolean` indicating whether to create the selection in a reversed orientation.
   * @param {Boolean} [options.preserveFolds] - A `Boolean`, which if `true` preserves the fold settings after the selection is set.
   * @param {Boolean} [options.autoscroll=true] - Scroll to the new cursor or selection.
   * @param {String|Number|Array<Number>} [options.mode] - Scroll mode; see {@link #scrollToScreenRange}.
   * @returns {Selection} added {@link Selection}.
   */
  addSelectionForScreenRange(screenRange, options = {}) {
    return this.addSelectionForBufferRange(this.bufferRangeForScreenRange(screenRange), options);
  }

  /**
   * @public
   * @status essential
   *
   * Select from the current cursor position to the given position in
   * buffer coordinates.
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Point|Array<Number>|Object} position - An instance of {@link Point}, with a given `row` and `column`.
   */
  selectToBufferPosition(position) {
    const lastSelection = this.getLastSelection();
    lastSelection.selectToBufferPosition(position);
    return this.mergeIntersectingSelections({
      reversed: lastSelection.isReversed(),
    });
  }

  /**
   * @public
   * @status essential
   *
   * Select from the current cursor position to the given position in
   * screen coordinates.
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Point|Array<Number>|Object} position - An instance of {@link Point}, with a given `row` and `column`.
   * @param {Object} [options] - Options for this operation.
   * @param {Boolean} [options.suppressSelectionMerge=false] - Retain intersecting selections after moving the selection head.
   */
  selectToScreenPosition(position, options) {
    const lastSelection = this.getLastSelection();
    lastSelection.selectToScreenPosition(position, options);
    if (!options || !options.suppressSelectionMerge) {
      return this.mergeIntersectingSelections({
        reversed: lastSelection.isReversed(),
      });
    }
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection one character upward while
   * preserving the selection's tail position.
   *
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Number} [rowCount] - number of rows to select (default: 1)
   */
  selectUp(rowCount) {
    return this.expandSelectionsBackward((selection) => selection.selectUp(rowCount));
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection one character downward while
   * preserving the selection's tail position.
   *
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Number} [rowCount] - number of rows to select (default: 1)
   */
  selectDown(rowCount) {
    return this.expandSelectionsForward((selection) => selection.selectDown(rowCount));
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection one character leftward while
   * preserving the selection's tail position.
   *
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Number} [columnCount] - number of columns to select (default: 1)
   */
  selectLeft(columnCount) {
    return this.expandSelectionsBackward((selection) => selection.selectLeft(columnCount));
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection one character rightward while
   * preserving the selection's tail position.
   *
   *
   * This method may merge selections that end up intersecting.
   *
   * @param {Number} [columnCount] - number of columns to select (default: 1)
   */
  selectRight(columnCount) {
    return this.expandSelectionsForward((selection) => selection.selectRight(columnCount));
  }

  /**
   * @public
   * @status essential
   *
   * Select from the top of the buffer to the end of the last selection
   * in the buffer.
   *
   * This method merges multiple selections into a single selection.
   */
  selectToTop() {
    return this.expandSelectionsBackward((selection) => selection.selectToTop());
  }

  /**
   * @public
   * @status essential
   *
   * Selects from the top of the first selection in the buffer to the end
   * of the buffer.
   *
   * This method merges multiple selections into a single selection.
   */
  selectToBottom() {
    return this.expandSelectionsForward((selection) => selection.selectToBottom());
  }

  /**
   * @public
   * @status essential
   *
   * Select all text in the buffer.
   *
   * This method merges multiple selections into a single selection.
   */
  selectAll() {
    return this.expandSelectionsForward((selection) => selection.selectAll());
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection to the beginning of its line
   * while preserving the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToBeginningOfLine() {
    return this.expandSelectionsBackward((selection) => selection.selectToBeginningOfLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection to the first non-whitespace
   * character of its line while preserving the selection's tail position. If the
   * cursor is already on the first character of the line, move it to the
   * beginning of the line.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToFirstCharacterOfLine() {
    return this.expandSelectionsBackward((selection) => selection.selectToFirstCharacterOfLine());
  }

  /**
   * @public
   * @status essential
   *
   * Move the cursor of each selection to the end of its line while
   * preserving the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToEndOfLine() {
    return this.expandSelectionsForward((selection) => selection.selectToEndOfLine());
  }

  /**
   * @public
   * @status essential
   *
   * Expand selections to the beginning of their containing word.
   *
   * Operates on all selections. Moves the cursor to the beginning of the
   * containing word while preserving the selection's tail position.
   */
  selectToBeginningOfWord() {
    return this.expandSelectionsBackward((selection) => selection.selectToBeginningOfWord());
  }

  /**
   * @public
   * @status essential
   *
   * Expand selections to the end of their containing word.
   *
   * Operates on all selections. Moves the cursor to the end of the containing
   * word while preserving the selection's tail position.
   */
  selectToEndOfWord() {
    return this.expandSelectionsForward((selection) => selection.selectToEndOfWord());
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, move its cursor to the preceding subword
   * boundary while maintaining the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToPreviousSubwordBoundary() {
    return this.expandSelectionsBackward((selection) =>
      selection.selectToPreviousSubwordBoundary(),
    );
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, move its cursor to the next subword boundary
   * while maintaining the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToNextSubwordBoundary() {
    return this.expandSelectionsForward((selection) => selection.selectToNextSubwordBoundary());
  }

  /**
   * @public
   * @status essential
   *
   * For each cursor, select the containing line.
   *
   * Intersecting selections may be merged.
   */
  selectLinesContainingCursors() {
    return this.expandSelectionsForward((selection) => selection.selectLine());
  }

  /**
   * @public
   * @status essential
   *
   * Select the word surrounding each cursor.
   */
  selectWordsContainingCursors() {
    return this.expandSelectionsForward((selection) => selection.selectWord());
  }

  /**
   * @public
   * @status extended
   *
   * Select the subword surrounding each cursor.
   */
  selectSubwordsContainingCursors() {
    return this.expandSelectionsForward((selection) => selection.selectSubword());
  }

  // Selection Extended

  /**
   * @public
   * @status extended
   *
   * For each selection, move its cursor to the preceding word boundary
   * while maintaining the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToPreviousWordBoundary() {
    return this.expandSelectionsBackward((selection) => selection.selectToPreviousWordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, move its cursor to the next word boundary while
   * maintaining the selection's tail position.
   *
   * This method may merge selections that end up intersecting.
   */
  selectToNextWordBoundary() {
    return this.expandSelectionsForward((selection) => selection.selectToNextWordBoundary());
  }

  /**
   * @public
   * @status extended
   *
   * Expand selections to the beginning of the next word.
   *
   * Operates on all selections. Moves the cursor to the beginning of the next
   * word while preserving the selection's tail position.
   */
  selectToBeginningOfNextWord() {
    return this.expandSelectionsForward((selection) => selection.selectToBeginningOfNextWord());
  }

  /**
   * @public
   * @status extended
   *
   * Expand selections to the beginning of the next paragraph.
   *
   * Operates on all selections. Moves the cursor to the beginning of the next
   * paragraph while preserving the selection's tail position.
   */
  selectToBeginningOfNextParagraph() {
    return this.expandSelectionsForward((selection) =>
      selection.selectToBeginningOfNextParagraph(),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Expand selections to the beginning of the previous paragraph.
   *
   * Operates on all selections. Moves the cursor to the beginning of the previous
   * paragraph while preserving the selection's tail position.
   */
  selectToBeginningOfPreviousParagraph() {
    return this.expandSelectionsBackward((selection) =>
      selection.selectToBeginningOfPreviousParagraph(),
    );
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, select the syntax node that contains
   * that selection.
   */
  selectLargerSyntaxNode() {
    const languageMode = this.buffer.getLanguageMode();
    if (!languageMode.getRangeForSyntaxNodeContainingRange) return;

    if (languageMode.asynchronousSyntax) {
      return this.expandSyntaxSelectionAsync(languageMode);
    }
    this.expandSelectionsForward((selection) => {
      const currentRange = selection.getBufferRange();
      const newRange = languageMode.getRangeForSyntaxNodeContainingRange(currentRange);
      if (newRange) selection.expandSyntaxRange(newRange, languageMode);
    });
  }

  expandSyntaxSelectionAsync(languageMode) {
    const previous = this.pendingSyntaxSelection;
    if (previous?.isCurrent()) {
      previous.remaining++;
      return previous.promise;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    // Selecting syntax is allowed in a read-only editor.
    let currentSelection = this.captureTextMutationGuard({ bypassReadOnly: true });
    const intent = {
      controller,
      remaining: 1,
      applying: false,
      isCurrent: () =>
        !controller.signal.aborted &&
        this.pendingSyntaxSelection === intent &&
        currentSelection() &&
        this.buffer.getLanguageMode() === languageMode &&
        languageMode.getSyntaxRequestEpoch?.() === epoch,
    };
    this.pendingSyntaxSelection = intent;
    const subscriptions = new CompositeDisposable(
      this.buffer.onDidApplyChanges(() => controller.abort()),
      this.onDidChangeSelectionBufferRange(() => {
        if (!intent.applying && !intent.isCurrent()) controller.abort();
      }),
    );
    intent.promise = runCancellableGrammarOperation(
      this,
      languageMode,
      controller.signal,
      undefined,
      async () => {
        while (intent.remaining > 0 && intent.isCurrent()) {
          const selections = this.getSelections().map((selection) => ({
            selection,
            range: selection.getBufferRange(),
          }));
          const ranges = await languageMode.syntaxSelectionRanges(
            selections.map(({ range }) => range),
            { signal: controller.signal },
          );
          if (!intent.isCurrent()) return;
          if (!selections.some(({ range }, i) => ranges[i] && !ranges[i].isEqual(range))) return;
          intent.remaining--;
          const planned = new Map(
            selections.map(({ selection, range }, i) => [selection, { range, next: ranges[i] }]),
          );
          intent.applying = true;
          try {
            this.expandSelectionsForward((selection) => {
              const { next } = planned.get(selection);
              if (!next) return;
              selection.expandSyntaxRange(next, languageMode);
            });
          } finally {
            intent.applying = false;
          }
          // A package can move a selection from its change observer. That
          // movement supersedes queued growth just like a later key press.
          if (
            this.getSelections().some((selection) => {
              const target = planned.get(selection);
              return !target || !selection.getBufferRange().isEqual(target.next ?? target.range);
            })
          )
            return;
          currentSelection = this.captureTextMutationGuard({ bypassReadOnly: true });
        }
      },
    )
      .catch((error) => {
        if (error.name !== "AbortError") throw error;
      })
      .finally(() => {
        subscriptions.dispose();
        controller.abort();
        if (this.pendingSyntaxSelection === intent) this.pendingSyntaxSelection = null;
      });
    return intent.promise;
  }

  /**
   * @public
   * @status extended
   *
   * Undo the effect of a preceding call to {@link #selectLargerSyntaxNode}.
   */
  selectSmallerSyntaxNode() {
    this.pendingSyntaxSelection?.controller.abort();
    this.expandSelectionsForward((selection) => {
      selection.shrinkSyntaxRange(this.buffer.getLanguageMode());
    });
  }

  /**
   * @public
   * @status extended
   *
   * Select the range of the given marker if it is valid.
   *
   * @param {DisplayMarker} marker - A {@link DisplayMarker}
   * @returns {Range|undefined} selected {@link Range} or `undefined` if the marker is invalid.
   */
  selectMarker(marker) {
    if (marker.isValid()) {
      const range = marker.getBufferRange();
      this.setSelectedBufferRange(range);
      return range;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get the most recently added {@link Selection}.
   *
   * @returns {Selection}
   */
  getLastSelection() {
    this.createLastSelectionIfNeeded();
    return _.last(this.selections);
  }

  getSelectionAtScreenPosition(position) {
    const markers = this.selectionsMarkerLayer.findMarkers({
      containsScreenPosition: position,
    });
    if (markers.length > 0) return this.cursorsByMarkerId.get(markers[0].id).selection;
  }

  /**
   * @public
   * @status extended
   *
   * Get current {@link Selection Selections}.
   *
   * @returns {Array<Selection>} The current selections.
   */
  getSelections() {
    this.createLastSelectionIfNeeded();
    return this.selections.slice();
  }

  /**
   * @public
   * @status extended
   *
   * Get all {@link Selection Selections}, ordered by their position in the buffer
   * instead of the order in which they were added.
   *
   * @returns {Array<Selection>} Selections ordered by their buffer positions.
   */
  getSelectionsOrderedByBufferPosition() {
    const selections = this.getSelections();
    // During atomic publication, selection objects can outlive their markers.
    // Otherwise an exact, current index snapshot already has the desired order.
    if (selections.length >= 128 && !this.buffer.atomicEditContext) {
      const layer = this.selectionsMarkerLayer.bufferMarkerLayer;
      const { index } = layer;
      const snapshot =
        layer.getMarkerCount() === selections.length ? index.snapshotUniqueStartOrder() : null;
      if (snapshot?.ids.length === selections.length) {
        const ordered = [];
        let sameOrder = true;
        for (const id of snapshot.ids) {
          const selection = this.cursorsByMarkerId.get(id)?.selection;
          if (selection?.marker?.id !== id) break;
          sameOrder &&= selection === selections[ordered.length];
          ordered.push(selection);
        }
        if (ordered.length === selections.length) {
          const remaining = sameOrder ? null : new Set(selections);
          if (
            (sameOrder || ordered.every((selection) => remaining.delete(selection))) &&
            !this.buffer.atomicEditContext &&
            this.selectionsMarkerLayer.bufferMarkerLayer === layer &&
            layer.index === index &&
            snapshot.isCurrent()
          )
            return sameOrder ? selections : ordered;
        }
      }
    }
    return selections.sort((a, b) => a.compare(b));
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether a buffer range intersects a selection.
   *
   * @param {Range|Array|Object} bufferRange - A {@link Range} or range-compatible `Array`.
   * @param {Object} [options] - Intersection options.
   * @param {Boolean} [options.forMerge=false] - Adjacent nonempty ranges stay separate when merging.
   * @param {Boolean} [options.includePreview=false] - Test the displayed selections during a gesture.
   * @returns {Boolean}
   */
  selectionIntersectsBufferRange(bufferRange, { forMerge = false, includePreview = false } = {}) {
    const range = Range.fromObject(bufferRange);
    const excludeEnds = forMerge && !range.isEmpty();
    if (includePreview && this.getSelectionPreviewRows())
      return this.columnSelection.intersectsBufferRange(range, excludeEnds);
    this.createLastSelectionIfNeeded();
    const intersects = (selection) =>
      selection.getBufferRange().intersectsWith(range, excludeEnds && !selection.isEmpty());
    // Narrow the candidates through the marker index for large selections.
    // During atomic publication the marker and selection lists may differ.
    if (this.selections.length < 16 || this.buffer.atomicEditContext)
      return this.selections.some(intersects);
    for (const marker of this.selectionsMarkerLayer.findMarkers({ intersectsBufferRange: range })) {
      const selection = this.cursorsByMarkerId.get(marker.id)?.selection;
      if (selection && intersects(selection)) return true;
    }
    return false;
  }

  /**
   * @public
   * @status extended
   *
   * Destroy the given {@link Selection Selections} as one batch.
   *
   * Emits `did-remove-cursor` and `did-remove-selection` once per selection, in
   * the order given, exactly as destroying each one in turn would. What changes
   * is the bookkeeping: the selection and cursor lists are compacted once for
   * the whole batch rather than rescanned and spliced once per selection, which
   * is what makes discarding thousands of selections linear rather than
   * quadratic.
   *
   * Selections that are already destroyed are ignored.
   *
   * @param {Array<Selection>} selections - An `Array` of {@link Selection Selections}.
   */
  destroySelections(selections) {
    // One selection is the overwhelmingly common case and the prologue would be
    // pure overhead. A destroyed editor never reaches `removeSelection` at all,
    // so its lists must not be compacted behind its back, and a nested call is
    // already covered by the batch that is running.
    if (selections.length < 2 || this.isDestroyed() || this.batchedSelectionRemovals) {
      for (const selection of selections) selection.destroy();
      return;
    }

    const doomed = [];
    const doomedSelections = new Set();
    const doomedCursors = new Set();
    for (const selection of selections) {
      if (selection.destroyed || doomedSelections.has(selection)) continue;
      doomed.push(selection);
      doomedSelections.add(selection);
      doomedCursors.add(selection.cursor);
      this.cursorsByMarkerId.delete(selection.cursor.marker.id);
    }
    if (doomed.length === 0) return;

    // Compacted before the first marker is destroyed, so that every callback
    // the destruction fires sees the lists it would have seen after the last
    // individual removal: survivors only, and every one of them still alive.
    // Packages do read these lists from inside a removal handler and go on to
    // decorate what they find there, and a destroyed marker cannot be
    // decorated. `doomed` is a separate array because compacting empties the
    // caller's when it passed the live list itself.
    compactInPlace(this.cursors, doomedCursors);
    compactInPlace(this.selections, doomedSelections);
    this.selectionListGeneration++;

    this.batchDecorations(() => {
      this.batchedSelectionRemovals = doomedSelections;
      try {
        require("./complete-cleanup")(
          doomed.map((selection) => () => selection.destroy()),
          "Selection destruction failed",
        );
      } finally {
        this.batchedSelectionRemovals = null;
      }
    });
  }

  // Selections Private

  // Add a similarly-shaped selection to the next eligible line below
  // each selection.
  //
  // Operates on all selections. If the selection is empty, adds an empty
  // selection to the next following non-empty line as close to the current
  // selection's column as possible. If the selection is non-empty, adds a
  // selection to the next line that is long enough for a non-empty selection
  // starting at the same column as the current selection to be added to it.
  addSelectionBelow() {
    return this.expandSelectionsForward((selection) => selection.addSelectionBelow());
  }

  // Add a similarly-shaped selection to the next eligible line above
  // each selection.
  //
  // Operates on all selections. If the selection is empty, adds an empty
  // selection to the next preceding non-empty line as close to the current
  // selection's column as possible. If the selection is non-empty, adds a
  // selection to the next line that is long enough for a non-empty selection
  // starting at the same column as the current selection to be added to it.
  addSelectionAbove() {
    return this.expandSelectionsBackward((selection) => selection.addSelectionAbove());
  }

  // Calls the given function with each selection, then merges selections
  expandSelectionsForward(fn) {
    this.mergeIntersectingSelections(() => this.getSelections().forEach(fn));
  }

  // Calls the given function with each selection, then merges selections in the
  // reversed orientation
  expandSelectionsBackward(fn) {
    this.mergeIntersectingSelections({ reversed: true }, () => this.getSelections().forEach(fn));
  }

  finalizeSelections() {
    for (let selection of this.getSelections()) {
      selection.finalize();
    }
  }

  selectionsForScreenRows(startRow, endRow) {
    return this.getSelections().filter((selection) =>
      selection.intersectsScreenRowRange(startRow, endRow),
    );
  }

  // Merges intersecting selections. If passed a function, it executes
  // the function with merging suppressed, then merges intersecting selections
  // afterward.
  mergeIntersectingSelections(options, fn) {
    return this.mergeSelections(false, options, fn);
  }

  mergeSelectionsOnSameRows(options, fn) {
    return this.mergeSelections(true, options, fn);
  }

  // Runs the function with selection merging suppressed, and merges nothing
  // afterwards. This used to delegate to mergeSelections with a predicate that
  // always answered false -- which still sorted every selection by buffer
  // position on the way out, only to feed each neighbouring pair to a
  // predicate that cannot say yes. For a caller holding thousands of
  // selections, undo and redo among them, that sort was the whole cost of the
  // call.
  //
  // Two behaviors of the old sweep are deliberately kept. Reading the
  // selection list resurrected one when the function had destroyed them all,
  // so an editor never comes back from this with no selection; and a throwing
  // function skipped the sweep, so it skips the resurrection too.
  avoidMergingSelections(...args) {
    let fn = args.pop();
    if (typeof fn !== "function") fn = () => {};

    if (this.suppressSelectionMerging) return fn();

    return this.batchSelectionChanges(() => {
      this.suppressSelectionMerging = true;
      let result;
      try {
        result = fn();
      } finally {
        this.suppressSelectionMerging = false;
      }
      this.createLastSelectionIfNeeded();
      this.restoreSelectionCreationOrder();
      return result;
    });
  }

  // Marker IDs retain their creation order through undo/redo. A revived older
  // marker is appended by the layer's create event; restore its original place
  // before publishing the final selection state and active (last) cursor.
  restoreSelectionCreationOrder() {
    if (!this.selectionOrderNeedsRestore) return;
    this.selections.sort((a, b) => a.marker.id - b.marker.id);
    this.cursors.sort((a, b) => a.marker.id - b.marker.id);
    this.selectionListGeneration++;
    this.selectionOrderNeedsRestore = false;
  }

  mergeSelections(sameRows, options, fn) {
    if (typeof options === "function") {
      fn = options;
      options = undefined;
    }
    if (this.suppressSelectionMerging) return fn?.();
    return this.batchDecorations(() => {
      // Restored on the way out however the callback leaves: a throw used to
      // strand the flag set, which silently disables merging for the rest of this
      // editor's life rather than failing where the fault is.
      this.suppressSelectionMerging = true;
      let result;
      try {
        result = fn?.();
      } finally {
        this.suppressSelectionMerging = false;
      }

      if (!sameRows && this.hasDistinctPointSelections()) return result;
      let selections = this.getSelectionsOrderedByBufferPosition();
      // Coordinated publication defers marker-destroy events. The marker layer
      // already excludes these markers while their view objects await cleanup.
      if (this.buffer.atomicEditContext)
        selections = selections.filter((selection) => !selection.marker.isDestroyed());
      if (selections.length > 1) {
        const plan = selections.map((selection) => ({
          selection,
          range: selection.getBufferRange(),
        }));
        mergeRanges(plan, sameRows ? this.displayLayer : null);
        const removed = [];
        for (const entry of plan) {
          if (entry.removed) removed.push(entry.selection);
          else if (entry.merged && !entry.selection.destroyed) {
            entry.selection.setBufferRange(entry.range, { autoscroll: false, ...options });
          }
        }
        // During atomic publication marker destruction is deferred. Its view
        // lists must stay intact until the destruction events arrive.
        if (this.buffer.atomicEditContext) {
          for (const selection of removed) selection.destroy();
        } else if (removed.length) this.destroySelections(removed);
      }

      return result;
    });
  }

  // Add a {@link Selection} based on the given {@link DisplayMarker}.
  //
  // * `marker` The {@link DisplayMarker} to highlight
  // * `options` (optional) An `Object` that pertains to the {@link Selection} constructor.
  //
  // Returns the new {@link Selection}.
  addSelection(marker, options = {}) {
    const cursor = this.addCursor(marker);
    let selection = new Selection(Object.assign({ editor: this, marker, cursor }, options));
    if (this.selections.length && this.selections.at(-1).marker.id > marker.id)
      this.selectionOrderNeedsRestore = true;
    this.selections.push(selection);
    this.selectionListGeneration++;
    let selectionBufferRange;
    if (!this.suppressSelectionMerging) {
      selectionBufferRange = selection.getBufferRange();
      this.mergeIntersectingSelections({ preserveFolds: options.preserveFolds });
    }

    if (selection.destroyed) {
      for (selection of this.getSelections()) {
        if (selection.intersectsBufferRange(selectionBufferRange)) return selection;
      }
    } else {
      this.emitter.emit("did-add-cursor", cursor);
      this.emitter.emit("did-add-selection", selection);
      this.selectionSetChanged();
      return selection;
    }
  }

  // Remove the given selection.
  removeSelection(selection) {
    // Inside a `destroySelections` batch this selection and its cursor were
    // taken out of both lists up front along with the rest of the batch, and
    // only the events are still owed. The membership test rather than a bare
    // flag is what lets a selection destroyed re-entrantly from one of those
    // events still remove itself the ordinary way.
    if (!this.batchedSelectionRemovals || !this.batchedSelectionRemovals.delete(selection)) {
      _.remove(this.cursors, selection.cursor);
      _.remove(this.selections, selection);
      this.selectionListGeneration++;
      this.cursorsByMarkerId.delete(selection.cursor.marker.id);
    }
    return require("./complete-cleanup")(
      [
        () => this.emitter.emit("did-remove-cursor", selection.cursor),
        () => this.emitter.emit("did-remove-selection", selection),
        () => this.selectionSetChanged(),
      ],
      "Selection removal observers failed",
    );
  }

  // Reduce one or more selections to a single empty selection based on the most
  // recently added cursor.
  clearSelections(options) {
    this.consolidateSelections();
    this.getLastSelection().clear(options);
  }

  // Reduce multiple selections to the most recently added selection.
  consolidateSelections() {
    const selections = this.getSelections();
    if (selections.length > 1) {
      const lastSelection = selections.pop();
      this.destroySelections(selections);
      lastSelection.autoscroll({ mode: "nearest" });
      return true;
    } else {
      return false;
    }
  }

  // Called by the selection
  selectionRangeChanged(event) {
    this.emitter.emit("did-change-selection-range", event);
  }

  selectionBufferRangeChanged(event) {
    this.component?.didChangeSelectionRange(event);
    this.emitter.emit("did-change-selection-buffer-range", event);
    this.selectionSetChanged(
      event.textChanged,
      !event.oldBufferRange.isEqual(event.newBufferRange),
    );
  }

  createLastSelectionIfNeeded() {
    if (this.selections.length === 0) {
      this.addSelectionForBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        {
          autoscroll: false,
          preserveFolds: true,
        },
      );
    }
  }

  /**
   * @category Searching and Replacing
   */

  /**
   * @public
   * @status essential
   *
   * Scan regular expression matches in the entire buffer, calling the
   * given iterator function on each match.
   *
   * `::scan` functions as the replace method as well via the `replace`
   *
   * If you're programmatically modifying the results, you may want to try
   * {@link #backwardsScanInBufferRange} to avoid tripping over your own changes.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Object} [options]
   * @param {Number} [options.leadingContextLineCount] - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} [options.trailingContextLineCount] - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Function} iterator - A `Function` that's called on each match
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Object} iterator.object
   * @param {Array} iterator.result.match - The current regular expression match.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   */
  scan(regex, options = {}, iterator) {
    if (_.isFunction(options)) {
      iterator = options;
      options = {};
    }

    return this.buffer.scan(regex, options, iterator);
  }

  /**
   * @public
   * @status essential
   *
   * Scan regular expression matches in a given range, calling the given
   * iterator function on each match.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} in which to search.
   * @param {Function} iterator - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Array} iterator.result.match - The current regular expression match.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   */
  scanInBufferRange(regex, range, iterator) {
    return this.buffer.scanInRange(regex, range, iterator);
  }

  /**
   * @public
   * @status essential
   *
   * Scan regular expression matches in a given range in reverse order,
   * calling the given iterator function on each match.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} in which to search.
   * @param {Function} iterator - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Array} iterator.result.match - The current regular expression match.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   */
  backwardsScanInBufferRange(regex, range, iterator) {
    return this.buffer.backwardsScanInRange(regex, range, iterator);
  }

  /**
   * @category Tab Behavior
   */

  /**
   * @public
   * @status essential
   *
   * Determine whether this editor inserts spaces for tabs.
   *
   * @returns {Boolean} indicating whether softTabs are enabled for this editor.
   */
  getSoftTabs() {
    return this.softTabs;
  }

  /**
   * @public
   * @status essential
   *
   * Enable or disable soft tabs for this editor.
   *
   * @param {Boolean} softTabs - A `Boolean`
   */
  setSoftTabs(softTabs) {
    this.updateSoftTabs(softTabs, true);
  }

  // Returns a `Boolean` indicating whether atomic soft tabs are enabled for this editor.
  hasAtomicSoftTabs() {
    return this.displayLayer.atomicSoftTabs;
  }

  /**
   * @public
   * @status essential
   *
   * Toggle soft tabs for this editor
   */
  toggleSoftTabs() {
    this.setSoftTabs(!this.getSoftTabs());
  }

  /**
   * @public
   * @status essential
   *
   * Get the on-screen length of tab characters.
   *
   * @returns {Number}
   */
  getTabLength() {
    return this.displayLayer.tabLength;
  }

  /**
   * @public
   * @status essential
   *
   * Set the displayed width of tab characters, overriding editor.tabLength for this editor.
   *
   * @param {Number|null} tabLength - length of a single tab. Setting to `null` will fallback to using the `editor.tabLength` config setting
   */
  setTabLength(tabLength) {
    this.updateTabLength(tabLength, true);
  }

  // Returns an `Object` representing the current invisible character
  // substitutions for this editor, whose keys are names of invisible characters
  // and whose values are 1-character `Stringss` that are displayed in place of
  // those invisible characters
  getInvisibles() {
    if (!this.mini && this.showInvisibles && this.invisibles != null) {
      return this.invisibles;
    } else {
      return {};
    }
  }

  getSoftWrapHangingIndentLength() {
    return this.displayLayer.softWrapHangingIndent;
  }

  /**
   * @public
   * @status extended
   *
   * Determine if the buffer uses hard or soft tabs.
   *
   * @returns {Boolean|undefined} `true` for leading spaces, `false` for a leading hard tab (`\t`), or `undefined` when no non-comment line has leading whitespace.
   */
  usesSoftTabs() {
    const languageMode = this.buffer.getLanguageMode();
    if (languageMode.getSoftTabsHint) return languageMode.getSoftTabsHint();
    const hasIsRowCommented = languageMode.isRowCommented;
    for (
      let bufferRow = 0, end = Math.min(1000, this.buffer.getLastRow());
      bufferRow <= end;
      bufferRow++
    ) {
      if (hasIsRowCommented) {
        try {
          if (languageMode.isRowCommented(bufferRow)) continue;
        } catch (error) {
          // Tab style detection is an optional hint during editor creation.
          // Exhausting a syntax budget must not prevent opening the document.
          if (error.code === "ERR_SYNTAX_QUERY_BUDGET") return;
          throw error;
        }
      }
      const source = this.buffer.getTextSnapshot();
      const code = source.charCodeAt(source.lineStart(bufferRow));
      if (code === 32) return true;
      if (code === 9) return false;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get the text representing a single level of indent.
   *
   * If soft tabs are enabled, the text is composed of N spaces, where N is the
   * tab length. Otherwise the text is a tab character (`\t`).
   *
   * @returns {String}
   */
  getTabText() {
    return this.buildIndentString(1);
  }

  // If soft tabs are enabled, convert all hard tabs to soft tabs in the given
  // {@link Range}.
  normalizeTabsInBufferRange(bufferRange) {
    if (!this.getSoftTabs()) {
      return;
    }
    return this.scanInBufferRange(/\t/g, bufferRange, ({ replace }) => replace(this.getTabText()));
  }

  /**
   * @category Soft Wrap Behavior
   */

  /**
   * @public
   * @status essential
   *
   * Determine whether lines in this editor are soft-wrapped.
   *
   * @returns {Boolean}
   */
  isSoftWrapped() {
    // A transaction can already expose new text before its commit callback
    // advances this view's large-document threshold.
    return this.softWrapEnabled(
      documentCostPolicy.shouldUseLargeDocumentView(this.buffer, this.largeDocumentCostActive),
    );
  }

  softWrapEnabled(large) {
    // A row cannot exceed the runtime string limit in a small document.
    if (!large) return this.softWrapped;
    if (this.hasAutomaticDimensions() || this.requiresUnwrappedSource()) return false;
    return this.largeFileOptimizations ? this.largeDocumentWrapEnabled : this.softWrapped;
  }

  hasAutomaticDimensions() {
    return this.mini || this.getAutoHeight() || this.getAutoWidth();
  }

  usesBoundedAutoSize(size = this.buffer) {
    return (
      this.hasAutomaticDimensions() &&
      documentCostPolicy.shouldUseLargeDocumentView(size, this.largeDocumentCostActive)
    );
  }

  usesLargeDocumentView(size = this.buffer) {
    if (this.requiresUnwrappedSource(size)) return true;
    return (
      (this.largeFileOptimizations || this.hasAutomaticDimensions()) &&
      documentCostPolicy.shouldUseLargeDocumentView(size, this.largeDocumentCostActive)
    );
  }

  requiresUnwrappedSource(size = this.buffer) {
    const span = size.maxLineSpan ?? size.getTextSnapshot?.().maxLineSpan;
    return span > bufferConstants.MAX_STRING_LENGTH;
  }

  /**
   * @public
   * @status essential
   *
   * Enable or disable soft wrapping for this editor.
   *
   * @param {Boolean} softWrapped - A `Boolean`
   * @returns {Boolean}
   */
  setSoftWrapped(softWrapped) {
    this.largeDocumentWrapEnabled = Boolean(softWrapped);
    this.softWrapped = Boolean(softWrapped);
    this.notifySoftWrapState();
    this.finishUpdate({ softWrapColumn: this.getSoftWrapColumn() });
    return this.isSoftWrapped();
  }

  notifySoftWrapState() {
    this.largeDocumentCostActive = documentCostPolicy.shouldUseLargeDocumentView(
      this.buffer,
      this.largeDocumentCostActive,
    );
    const current = this.softWrapEnabled(this.largeDocumentCostActive);
    if (current === this.lastNotifiedSoftWrapped) return;
    this.lastNotifiedSoftWrapped = current;
    this.emitter.emit("did-change-soft-wrapped", current);
  }

  notifySoftWrapColumn() {
    const column = this.displayLayer.softWrapColumn;
    if (column === this.lastNotifiedSoftWrapColumn) return;
    // Large-document projection can change before the buffer commits an edit.
    // Publish only once the model and its display layer describe the same text.
    if (column !== this.getSoftWrapColumn()) return;
    this.lastNotifiedSoftWrapColumn = column;
    this.emitter.emit("did-change-soft-wrap-column", column);
  }

  /**
   * @public
   * @status extended
   *
   * Get the minimum wrapping column. Zero leaves the minimum unrestricted.
   *
   * @returns {Number}
   */
  getSoftWrapMinColumn() {
    return this.softWrapMinColumn;
  }

  /**
   * @public
   * @status extended
   *
   * Get the maximum wrapping column. Zero leaves the maximum unrestricted.
   *
   * @returns {Number}
   */
  getSoftWrapMaxColumn() {
    return this.softWrapMaxColumn;
  }

  /**
   * @public
   * @status extended
   *
   * Get the preferred column for formatting and wrap guides, independent of soft wrap.
   *
   * @returns {Number}
   */
  getPreferredLineLength() {
    return this.preferredLineLength;
  }

  /**
   * @public
   * @status essential
   *
   * Toggle soft wrapping for this editor
   *
   * @returns {Boolean}
   */
  toggleSoftWrapped() {
    return this.setSoftWrapped(!this.isSoftWrapped());
  }

  /**
   * @category Overtype Behavior
   */

  /**
   * @public
   * @status essential
   *
   * Determine whether overtype (overwrite) mode is enabled for this
   * editor. In overtype mode, typing replaces the character following the cursor
   * instead of inserting before it.
   *
   * @returns {Boolean}
   */
  isOvertypeMode() {
    return this.overtypeMode;
  }

  /**
   * @public
   * @status essential
   *
   * Enable or disable overtype (overwrite) mode for this editor.
   *
   * @param {Boolean} overtypeMode - A `Boolean`.
   * @returns {Boolean}
   */
  setOvertypeMode(overtypeMode) {
    overtypeMode = !!overtypeMode;
    if (overtypeMode !== this.overtypeMode) {
      this.overtypeMode = overtypeMode;
      this.emitter.emit("did-change-overtype-mode", overtypeMode);
    }
    return this.overtypeMode;
  }

  /**
   * @public
   * @status essential
   *
   * Toggle overtype (overwrite) mode for this editor.
   *
   * @returns {Boolean}
   */
  toggleOvertypeMode() {
    return this.setOvertypeMode(!this.overtypeMode);
  }

  /**
   * @public
   * @status extended
   *
   * When overtype mode is active, expand each empty selection one
   * character to the right (except at the end of a line) so that the text about
   * to be inserted overwrites the following character rather than being inserted
   * before it. Non-empty selections are left untouched and replaced as usual.
   *
   * Called by the editor component immediately before inserting genuinely typed
   * text; it has no effect unless {@link #isOvertypeMode} is `true`.
   */
  applyOvertype() {
    if (!this.overtypeMode) return;
    this.commitSelectionPreview();
    for (const selection of this.getSelections()) {
      if (selection.isEmpty() && !selection.cursor.isAtEndOfLine()) {
        selection.selectRight();
      }
    }
  }

  /**
   * @public
   * @status essential
   *
   * Get the column at which screen lines soft wrap.
   * @returns {Number} The wrapping column, or the large-line safety limit when ordinary wrapping is disabled.
   * @category Soft Wrap Behavior
   */
  getSoftWrapColumn() {
    return this.softWrapColumnForDocumentSize(this.buffer);
  }

  softWrapColumnForDocumentSize(documentSize) {
    const large = documentCostPolicy.shouldUseLargeDocumentView(
      documentSize,
      this.largeDocumentCostActive,
    );
    if (large && (this.hasAutomaticDimensions() || this.requiresUnwrappedSource(documentSize)))
      return Infinity;
    // An auto-width editor derives its viewport from its content, so wrapping
    // that content to the current viewport creates a self-reinforcing narrow
    // width. Treat auto-width like a mini editor here: retain the configured
    // soft-wrap preference, but use only the large-line safety limit.
    const largeDocument = large && this.largeFileOptimizations;
    const softWrapped = largeDocument ? this.largeDocumentWrapEnabled : this.softWrapped;
    if (softWrapped && !this.mini && !this.getAutoWidth()) {
      let column = Math.max(this.getEditorWidthInChars() ?? Infinity, this.softWrapMinColumn);
      if (this.softWrapMaxColumn > 0) column = Math.min(column, this.softWrapMaxColumn);
      return Math.max(1, column);
    } else {
      return largeDocument ? Infinity : this.unwrappedLineLengthLimit;
    }
  }

  /**
   * @category Indentation
   */

  /**
   * @public
   * @status essential
   *
   * Get the indentation level of the given buffer row.
   *
   * Determines how deeply the given row is indented based on the soft tabs and
   * tab length settings of this editor. Note that if soft tabs are enabled and
   * the tab length is 2, a row with 4 leading spaces would have an indentation
   * level of 2.
   *
   * @param {Number} bufferRow - A `Number` indicating the buffer row.
   * @returns {Number}
   */
  indentationForBufferRow(bufferRow) {
    const row = this.buffer.clipPosition([bufferRow, 0]).row;
    const source = this.buffer.getTextSnapshot();
    const { start, end } = RowOperations.rowBounds(source, row);
    return leadingIndentation(source, start, end, this.getTabLength()).level;
  }

  /**
   * @public
   * @status essential
   *
   * Set the indentation level for the given buffer row.
   *
   * Inserts or removes hard tabs or spaces based on the soft tabs and tab length
   * settings of this editor in order to bring it to the given indentation level.
   * Note that if soft tabs are enabled and the tab length is 2, a row with 4
   * leading spaces would have an indentation level of 2.
   *
   * @param {Number} bufferRow - A `Number` indicating the buffer row.
   * @param {Number} newLevel - A `Number` indicating the new indentation level.
   * @param {Object} [options] - Indentation options.
   * @param {Boolean} [options.preserveLeadingWhitespace=false] - Preserve
   *   whitespace already at the beginning of the line.
   */
  setIndentationForBufferRow(bufferRow, newLevel, { preserveLeadingWhitespace } = {}) {
    let endColumn;
    if (preserveLeadingWhitespace) {
      endColumn = 0;
    } else {
      const source = this.buffer.getTextSnapshot();
      const row = this.buffer.clipPosition([bufferRow, 0]).row;
      const { start, end } = RowOperations.rowBounds(source, row);
      endColumn = RowOperations.leadingWhitespaceLength(source, start, end);
    }
    const newIndentString = require("./text-editor-comment-operations").indentSource(
      this,
      newLevel,
    );
    const range = this.buffer.clipRange([
      [bufferRow, 0],
      [bufferRow, endColumn],
    ]);
    const current = this.buffer.getTextSnapshotInRange(range);
    const replacement =
      typeof newIndentString === "string" ? new PieceTree(newIndentString) : newIndentString;
    // Compare the actual replaced prefix: preserveLeadingWhitespace inserts at
    // an empty range, whereas an explicit setter may normalize tabs to spaces.
    if (current.equals(replacement)) return range;
    return this.buffer.setTextInRange(range, newIndentString);
  }

  /**
   * @public
   * @status extended
   *
   * Indent rows intersecting selections by one level.
   * Large row sets prepare cooperatively and publish one undo operation.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Array|undefined|Promise<Number>} Small edits return per-selection results; await large edits before reading changed text.
   */
  indentSelectedRows(options = {}) {
    if (!this.ensureWritable("indentSelectedRows", options)) return;
    const selections = this.getSelectionsOrderedByBufferPosition();
    if (RowOperations.selectedRowCount(selections) >= RowOperations.BULK_ROWS)
      return RowOperations.indentRows(this, selections, options);
    return this.mutateSelectedText((selection) => selection.indentSelectedRows(options));
  }

  /**
   * @public
   * @status extended
   *
   * Outdent rows intersecting selections by one level.
   * Large row sets prepare cooperatively and publish one undo operation.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Array|undefined|Promise<Number>} Small edits return per-selection results; await large edits before reading changed text.
   */
  outdentSelectedRows(options = {}) {
    if (!this.ensureWritable("outdentSelectedRows", options)) return;
    const selections = this.getSelectionsOrderedByBufferPosition();
    if (RowOperations.selectedRowCount(selections) >= RowOperations.BULK_ROWS)
      return RowOperations.indentRows(this, selections, options, true);
    return this.mutateSelectedText((selection) => selection.outdentSelectedRows(options));
  }

  /**
   * @public
   * @status extended
   *
   * Get the indentation level of the given line of text.
   *
   * Determines how deeply the given line is indented based on the soft tabs and
   * tab length settings of this editor. Note that if soft tabs are enabled and
   * the tab length is 2, a row with 4 leading spaces would have an indentation
   * level of 2.
   *
   * @param {String} line - A `String` representing a line of text.
   * @returns {Number}
   */
  indentLevelForLine(line) {
    const tabLength = this.getTabLength();
    let indentLength = 0;
    for (let i = 0, { length } = line; i < length; i++) {
      const char = line[i];
      if (char === "\t") {
        indentLength += tabLength - (indentLength % tabLength);
      } else if (char === " ") {
        indentLength++;
      } else {
        break;
      }
    }
    return indentLength / tabLength;
  }

  /**
   * @public
   * @status extended
   *
   * Indent rows intersecting selections based on the grammar's suggested
   * indent level.
   * Large ranges consume bounded grammar batches and commit atomically.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {AbortSignal} [options.signal] - Cancels asynchronous preparation.
   * @returns {Object|undefined|Promise<Object|undefined>} The changed flag and resulting revision, or undefined when unavailable. Await asynchronous plans before reading changed text.
   */
  autoIndentSelectedRows(options = {}) {
    if (!this.ensureWritable("autoIndentSelectedRows", options)) return;
    const selections = this.getSelectionsOrderedByBufferPosition();
    if (
      RowOperations.selectedRowCount(selections) >= RowOperations.BULK_ROWS ||
      selections.some((selection) => {
        const [start, end] = selection.getBufferRowRange();
        return (
          this.buffer.characterIndexForPosition([end, Infinity]) -
            this.buffer.characterIndexForPosition([start, 0]) >
          1024 * 1024
        );
      })
    ) {
      const { mergeRanges, autoIndentRanges } = require("./text-editor-auto-indent");
      return this.trackIndentation(
        autoIndentRanges(
          this,
          mergeRanges(selections.map((selection) => selection.getBufferRowRange())),
          options,
          { selections },
        ),
        this.buffer.getLanguageMode(),
      );
    }
    const rows = [];
    let lastRow = -1;
    for (const selection of this.getSelectionsOrderedByBufferPosition()) {
      const [start, end] = selection.getBufferRowRange();
      for (let row = Math.max(start, lastRow + 1); row <= end; row++) rows.push(row);
      lastRow = Math.max(lastRow, end);
    }
    return this.autoIndentBufferRowsAtRows(rows, options);
  }

  // Indent all lines intersecting selections. See {@link Selection#indent} for more
  // information.
  //
  // * `options` (optional) `Object`
  //   * `bypassReadOnly` (optional) `Boolean` Must be `true` to modify a read-only editor.
  // Returns a promise when the language mode must plan indentation asynchronously.
  indent(options = {}) {
    if (!this.ensureWritable("indent", options)) return;
    if (options.autoIndent == null) options.autoIndent = this.shouldAutoIndent();
    const selections = this.getSelectionsOrderedByBufferPosition();
    if (RowOperations.selectedRowCount(selections) >= RowOperations.BULK_ROWS)
      return RowOperations.indentSelections(this, selections, options);
    if (
      options.autoIndent &&
      this.getSelections().some((selection) => selection.canAutoIndentAtCursor())
    )
      return this.indentSelections(this.getSelectionsOrderedByBufferPosition(), options);
    this.mutateSelectedText((selection) => selection.indent(options));
  }

  // Resolve automatic Tab hints before moving cursors or editing any selected
  // row. Worker hints are promises, and every cursor must use one revision.
  indentSelections(selections, options) {
    selections = [...selections];
    options = { ...options };
    const previous = this.pendingTabIndentIntent;
    if (
      previous?.isCurrent() &&
      previous.options.autoIndent === options.autoIndent &&
      previous.options.bypassReadOnly === options.bypassReadOnly &&
      selections.length === previous.selections.length &&
      selections.every((selection, index) => selection === previous.selections[index])
    ) {
      previous.repeats++;
      return previous.promise;
    }
    previous?.controller.abort();
    const buffer = this.buffer,
      mode = buffer.getLanguageMode();
    const revision = buffer.getTextRevision(),
      epoch = mode.getSyntaxRequestEpoch?.();
    const tabLength = this.getTabLength(),
      softTabs = this.getSoftTabs();
    const count = this.getCursorCount();
    const ranges = new Map(selections.map((selection) => [selection, selection.getBufferRange()]));
    let intent, controller;
    const isCurrent = () =>
      canAdjustIndentation(this, buffer, mode, options) &&
      !controller?.signal.aborted &&
      (!intent || this.pendingTabIndentIntent === intent) &&
      buffer.getTextRevision() === revision &&
      mode.getSyntaxRequestEpoch?.() === epoch &&
      this.getTabLength() === tabLength &&
      this.getSoftTabs() === softTabs &&
      this.getCursorCount() === count &&
      selections.every(
        (selection) =>
          !selection.destroyed && selection.getBufferRange().isEqual(ranges.get(selection)),
      );
    const rows = [
      ...new Set(
        selections
          .filter((selection) => selection.canAutoIndentAtCursor())
          .map((selection) => ranges.get(selection).start.row),
      ),
    ].sort((a, b) => a - b);
    const plan = () => {
      if (mode.suggestedIndentForBufferRowsAtRows)
        return mode.suggestedIndentForBufferRowsAtRows(rows, tabLength, { isReindenting: false });
      const hints = new Map();
      for (const row of rows) {
        if (!isCurrent()) return null;
        hints.set(row, mode.suggestedIndentForBufferRow?.(row, tabLength));
      }
      return [...hints.values()].some((hint) => hint?.then)
        ? Promise.all([...hints].map(async ([row, hint]) => [row, await hint])).then(
            (entries) => new Map(entries),
          )
        : hints;
    };
    const planned =
      mode.publicationPending && !mode.asynchronousSyntax
        ? Promise.resolve(mode.atGrammarSettlement()).then(() => (isCurrent() ? plan() : null))
        : plan();
    const apply = (indents) => {
      if (!isCurrent() || !this.ensureWritable("indent", options)) return;
      return this.transact(() => {
        for (let repeat = 0; repeat < (intent?.repeats ?? 1); repeat++) {
          this.mutateSelectedText((selection) => {
            const range = ranges.get(selection);
            if (range)
              return selection.indent({
                ...options,
                suggestedIndent: indents?.get(range.start.row),
              });
          });
        }
      });
    };
    if (!planned?.then) return apply(planned);
    controller = new AbortController();
    const subscriptions = new CompositeDisposable(
      buffer.onDidApplyChanges(() => controller.abort()),
      this.onDidChangeSelectionBufferRange(() => {
        if (!isCurrent()) controller.abort();
      }),
    );
    intent = { selections, options, isCurrent, controller, repeats: 1 };
    this.pendingTabIndentIntent = intent;
    const adjustment = runCancellableGrammarOperation(
      this,
      mode,
      controller.signal,
      null,
      () => planned,
    )
      .then((indents) => {
        subscriptions.dispose();
        return apply(indents);
      })
      .catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
    intent.promise = this.trackIndentation(
      handleIndentationErrors(adjustment, isCurrent).finally(() => {
        subscriptions.dispose();
        if (this.pendingTabIndentIntent === intent) this.pendingTabIndentIntent = null;
      }),
    );
    return intent.promise;
  }

  // Constructs the string used for indents.
  buildIndentString(level, column = 0) {
    if (this.getSoftTabs()) {
      const tabStopViolation = column % this.getTabLength();
      return _.multiplyString(" ", Math.floor(level * this.getTabLength()) - tabStopViolation);
    } else {
      const excessWhitespace = _.multiplyString(
        " ",
        Math.round((level - Math.floor(level)) * this.getTabLength()),
      );
      return _.multiplyString("\t", Math.floor(level)) + excessWhitespace;
    }
  }

  /**
   * @category Grammars
   */

  /**
   * @public
   * @status essential
   *
   * Get the current {@link TreeSitterGrammar}, or the null grammar sentinel.
   * @returns {TreeSitterGrammar|Object} The current Tree-sitter grammar or the null grammar sentinel.
   */
  getGrammar() {
    const languageMode = this.buffer.getLanguageMode();
    return (languageMode.getGrammar && languageMode.getGrammar()) || NullGrammar;
  }

  /**
   * @public
   * @status extended
   *
   * Report whether syntax analysis is enabled, independently of parse readiness.
   * None reports reason `none`, documents suspended by the size limit report
   * `size`, and failed analysis reports `failure` with a diagnostic object.
   * The selected grammar is preserved when syntax is suspended or fails.
   * An enabled restored document can report `deferred: true` until a visible
   * view or an explicit request starts its worker session. This read is passive.
   * @returns {Object} Availability with an `available` boolean and optional `deferred`, `reason` and `failure`.
   */
  getSyntaxAvailability() {
    const mode = this.buffer.getLanguageMode();
    return (
      mode.syntaxAvailability ??
      Object.freeze(
        mode.grammar === NullGrammar ? { available: false, reason: "none" } : { available: true },
      )
    );
  }

  /**
   * @public
   * @status extended
   *
   * Observe syntax availability when the document's language mode is replaced.
   * Consumers should clear staged results and decorations when analysis becomes unavailable.
   * @param {Function} callback - Receives the current availability object.
   * @returns {Disposable} Subscription to language-mode availability changes.
   */
  onDidChangeSyntaxAvailability(callback) {
    return this.buffer.onDidChangeLanguageMode(() => callback(this.getSyntaxAvailability()));
  }

  /**
   * @public
   * @status extended
   *
   * Explicitly retry failed syntax analysis using the current document text.
   * @returns {Boolean} Whether a new analysis was started.
   */
  retrySyntaxAnalysis() {
    return this.buffer.getLanguageMode().retrySyntaxAnalysis?.() ?? false;
  }

  // Deprecated: Set the current Tree-sitter grammar of this editor.
  //
  // Assigning a grammar will cause the editor to re-tokenize based on the new
  // grammar.
  //
  // * `grammar` {@link TreeSitterGrammar}
  setGrammar(grammar) {
    lumine.grammars.setBufferGrammar(this.getBuffer(), grammar);
  }

  /**
   * @public
   * @status experimental
   *
   * Get a notification when async tokenization is completed.
   * @param {Function} callback - Called when tokenization completes.
   * @returns {Disposable} Subscription to tokenization completion.
   */
  onDidTokenize(callback) {
    return this.emitter.on("did-tokenize", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Wait for the current grammar to finish its initial parse and any pending
   * transaction, including injected language layers and requested automatic
   * indentation. Indentation edits are parsed before this wait completes.
   *
   * Returns `false` when the editor is destroyed, syntax is paused, the
   * grammar changes, the optional signal is aborted, or parsing fails. A
   * parser-loading or grammar-settlement failure rejects the returned promise.
   *
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels this wait when aborted.
   * @returns {Promise<Boolean>} Resolves to whether the current grammar settled successfully.
   */
  whenGrammarSettled({ signal } = {}) {
    if (this.isDestroyed() || signal?.aborted) return Promise.resolve(false);

    const languageMode = this.buffer.getLanguageMode();
    if (languageMode.syntaxAvailability?.available === false) return Promise.resolve(false);
    const atGrammarSettlement = languageMode.atGrammarSettlement;
    const ready = typeof atGrammarSettlement === "function" ? null : languageMode.ready;
    const atTransactionEnd = languageMode.atTransactionEnd;
    if (
      typeof atGrammarSettlement !== "function" &&
      typeof ready?.then !== "function" &&
      typeof atTransactionEnd !== "function" &&
      !this.autoIndentAtTransactionEndPromise &&
      !this.pendingIndentationPromises?.size
    ) {
      return Promise.resolve(true);
    }

    const controller = new AbortController();
    const settle = async (complete, fail) => {
      try {
        if (typeof ready?.then === "function") await ready;
        while (!controller.signal.aborted) {
          const transaction =
            typeof atGrammarSettlement === "function"
              ? await atGrammarSettlement.call(languageMode, controller.signal)
              : typeof atTransactionEnd === "function"
                ? await atTransactionEnd.call(languageMode)
                : null;
          if (controller.signal.aborted || transaction?.parseError) return complete(false);
          const pending = [...(this.pendingIndentationPromises ?? [])];
          if (this.autoIndentAtTransactionEndPromise)
            pending.push(this.autoIndentAtTransactionEndPromise);
          if (!pending.length) return complete(true);
          await Promise.all(pending);
        }
      } catch (error) {
        fail(error);
      }
    };
    return startGrammarOperation(this, languageMode, signal, false, settle, () =>
      controller.abort(),
    );
  }

  /**
   * @category Managing Syntax Scopes
   */

  /**
   * @public
   * @status essential
   *
   * Get the scope descriptor for this editor's root grammar.
   *
   * @returns {ScopeDescriptor} The root grammar scopes, suitable for language-specific {@link Config#get} settings.
   */
  getRootScopeDescriptor() {
    return this.buffer.getLanguageMode().rootScopeDescriptor;
  }

  /**
   * @public
   * @status essential
   *
   * Get the syntactic {@link ScopeDescriptor} for the given position in buffer
   * coordinates. Useful with {@link Config#get}.
   * With worker syntax this is a cached presentation read. Use
   * {@link #getScopeDescriptorsForBufferPositions} for exact semantic decisions.
   *
   * For example, if called with a position inside the parameter list of an
   * anonymous CoffeeScript function, this method returns a {@link ScopeDescriptor} with
   * the following scopes array:
   * `["source.coffee", "meta.function.inline.coffee", "meta.parameters.coffee", "variable.parameter.function.coffee"]`
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of `[row, column]`.
   * @returns {ScopeDescriptor}
   */
  scopeDescriptorForBufferPosition(bufferPosition) {
    const languageMode = this.buffer.getLanguageMode();
    return languageMode.scopeDescriptorForPosition
      ? languageMode.scopeDescriptorForPosition(bufferPosition)
      : new ScopeDescriptor({ scopes: ["text"] });
  }

  /**
   * @public
   * @status extended
   *
   * Query exact current syntax scopes for several positions in one analysis.
   * Returns null if the text or grammar changes before completion.
   * @param {Array<Point|Array<Number>|Object>} positions - Buffer positions.
   * @param {Object} [options] - Optional abort signal.
   * @returns {Promise<Array<ScopeDescriptor>|null>}
   */
  async getScopeDescriptorsForBufferPositions(positions, options) {
    return this.analyzeSyntaxPoints("scopes", positions, options, (scopes) =>
      Object.freeze(new ScopeDescriptor({ scopes: Object.freeze(scopes) })),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Query comment delimiters for several positions against one syntax revision.
   * @param {Array<Point|Array<Number>|Object>} positions - Buffer positions.
   * @param {Object} [options] - Optional abort signal.
   * @returns {Promise<Array<Object|null>|null>} Null when the analysis was invalidated.
   */
  getCommentDelimitersForBufferPositions(positions, options) {
    return this.analyzeSyntaxPoints("comments", positions, options, (value) => {
      if (value?.block) Object.freeze(value.block);
      return value && Object.freeze(value);
    });
  }

  /** @private */
  async analyzeSyntaxPoints(kind, positions, { signal } = {}, convert) {
    if (!positions.length) return [];
    const revision = this.buffer.getTextRevision(),
      mode = this.buffer.getLanguageMode();
    const coordinates = new Float64Array(positions.length * 2);
    for (let index = 0; index < positions.length; index++) {
      if (
        signal?.aborted ||
        this.isDestroyed() ||
        this.buffer.getTextRevision() !== revision ||
        this.buffer.getLanguageMode() !== mode
      )
        return null;
      const point = Point.fromObject(positions[index]);
      coordinates[index * 2] = point.row;
      coordinates[index * 2 + 1] = point.column;
      if (index && index % 4096 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    const result = [],
      dictionary = [];
    if (
      signal?.aborted ||
      this.isDestroyed() ||
      this.buffer.getTextRevision() !== revision ||
      this.buffer.getLanguageMode() !== mode
    )
      return null;
    const summary = await this.analyzeSyntax(
      require.resolve("./syntax-analysis-operations"),
      "points",
      { kind, positions: coordinates },
      {
        signal,
        onChunk: ({ labels, values }) => {
          for (const value of values) dictionary.push(convert(value));
          for (const label of labels) {
            if (label >= dictionary.length)
              throw new Error("Invalid syntax descriptor dictionary index");
            result.push(dictionary[label]);
          }
        },
      },
    );
    if (summary === null) return null;
    if (summary.count !== positions.length || result.length !== positions.length)
      throw new Error("Incomplete syntax descriptor stream");
    return result;
  }

  /**
   * @public
   * @status essential
   *
   * Get the syntactic tree {@link ScopeDescriptor} for the given position in buffer
   * coordinates.
   *
   * For example, if called with a position inside the parameter list of a
   * JavaScript class function, this method returns a {@link ScopeDescriptor} with
   * the following syntax nodes array:
   * `["source.js", "program", "expression_statement", "assignment_expression", "class", "class_body", "method_definition", "formal_parameters", "identifier"]`
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of `[row, column]`.
   * @returns {ScopeDescriptor|Promise<ScopeDescriptor>} Worker syntax resolves asynchronously.
   */
  syntaxTreeScopeDescriptorForBufferPosition(bufferPosition) {
    const languageMode = this.buffer.getLanguageMode();
    return languageMode.syntaxTreeScopeDescriptorForPosition
      ? languageMode.syntaxTreeScopeDescriptorForPosition(bufferPosition)
      : this.scopeDescriptorForBufferPosition(bufferPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Get the smallest Tree-sitter syntax node at the given position in buffer
   * coordinates across all language layers.
   *
   * Node breadth decides between candidates first; the deeper language layer
   * wins only when candidates have equal breadth. An optional predicate
   * receives each candidate node and its grammar. Returns `null` when no syntax
   * tree is available, including before the grammar's first parse and while
   * using the null grammar.
   *
   * The returned node belongs to the current parse snapshot. Do not retain it
   * after the buffer changes or the grammar reparses; request it again instead.
   *
   * Available only to the inline parser backend. Worker syntax requires
   * moving node access into {@link #analyzeSyntax}; direct calls throw.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of `[row, column]`.
   * @param {Function} [where] - Optional predicate receiving a syntax node and its {@link TreeSitterGrammar}.
   * @returns {Object|null} A Tree-sitter syntax node, or `null`.
   * @category Syntax Trees
   */
  getSyntaxNodeAtBufferPosition(bufferPosition, where) {
    const languageMode = this.buffer.getLanguageMode();
    return languageMode.getSyntaxNodeAtPosition?.(bufferPosition, where) ?? null;
  }

  /**
   * @public
   * @status extended
   *
   * Get the smallest Tree-sitter syntax node that contains the given range in
   * buffer coordinates across all language layers shared by both endpoints.
   *
   * Node breadth decides between candidates first; the deeper language layer
   * wins only when candidates have equal breadth. An optional predicate
   * receives each candidate node and its grammar. Returns `null` when no syntax
   * tree or shared containing layer is available.
   *
   * The returned node belongs to the current parse snapshot. Do not retain it
   * after the buffer changes or the grammar reparses; request it again instead.
   *
   * Available only to the inline parser backend. Worker syntax requires
   * moving node access into {@link #analyzeSyntax}; direct calls throw.
   *
   * @param {Range|Array|Object} bufferRange - A {@link Range} or `Array` of two `[row, column]` points.
   * @param {Function} [where] - Optional predicate receiving a syntax node and its {@link TreeSitterGrammar}.
   * @returns {Object|null} A Tree-sitter syntax node, or `null`.
   * @category Syntax Trees
   */
  getSyntaxNodeContainingBufferRange(bufferRange, where) {
    const languageMode = this.buffer.getLanguageMode();
    return (
      languageMode.getSyntaxNodeContainingRange?.(Range.fromObject(bufferRange), where) ?? null
    );
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the current root grammar or an active injected grammar
   * declares a query of the given type.
   *
   * This checks declarations only; it does not load or compile the query.
   *
   * @param {String} queryType - The grammar query property to inspect, such as `tagsQuery`.
   * @returns {Boolean} Whether the query is declared by a current language layer.
   * @category Grammar Queries
   */
  hasGrammarQuery(queryType) {
    const languageMode = this.buffer.getLanguageMode();
    return typeof languageMode.hasQuery === "function" ? languageMode.hasQuery(queryType) : false;
  }

  /**
   * @public
   * @status extended
   *
   * Run a grammar query against the current root syntax tree and all active
   * injected language layers.
   *
   * The returned groups contain each matching grammar and its captures after
   * Tree-sitter predicates and scope adjustments are applied. Returns an empty
   * array when the query is absent, parsing is cancelled or unsuccessful, the
   * grammar changes, or the editor is destroyed.
   *
   * Captures contain syntax nodes from the current parse snapshot. Do not
   * retain them after the buffer changes or the grammar reparses. Parser-loading
   * and query-execution failures reject the returned promise.
   *
   * Available only to the inline parser backend. Worker syntax requires
   * moving node access into {@link #analyzeSyntax}; direct calls throw.
   *
   * @param {String} queryType - The grammar query property to run, such as `tagsQuery`.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels this query when aborted.
   * @returns {Promise<Array<Object>>} Resolves to grammar/captures groups from the current language layers.
   * @category Grammar Queries
   */
  async getGrammarQueryCaptureGroups(queryType, { signal } = {}) {
    const languageMode = this.buffer.getLanguageMode();
    if (!(await this.whenGrammarSettled({ signal }))) return [];
    if (
      this.isDestroyed() ||
      signal?.aborted ||
      this.buffer.getLanguageMode() !== languageMode ||
      typeof languageMode.getQueryCaptureGroups !== "function"
    ) {
      return [];
    }

    const groups = await runCancellableGrammarOperation(this, languageMode, signal, [], () =>
      languageMode.getQueryCaptureGroups(queryType, { signal }),
    );
    return groups ?? [];
  }

  /**
   * @public
   * @status experimental
   *
   * Run a package's syntax analysis beside the parser that owns this document.
   * The module exports a function receiving a read-only document context,
   * serializable parameters, and `{signal, emit}`. Only data may be returned;
   * syntax nodes must remain inside the analysis. Stream consumers should stage
   * their results until this promise resolves with a current revision.
   *
   * @param {String} modulePath - Absolute path to the package's analysis module.
   * @param {String} method - Name of the exported analysis function.
   * @param {*} params - Serializable analysis parameters.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels the analysis.
   * @param {Function} [options.onChunk] - Accepts one streamed data packet; may return a promise.
   * @returns {Promise<*>} Analysis data, or null when analysis is unavailable, disabled by None, or the invocation becomes obsolete. Errors in package analysis code still reject.
   * @category Syntax Trees
   */
  async analyzeSyntax(modulePath, method, params, options = {}) {
    const controller = new AbortController();
    const subscription = this.onDidDestroy(() => controller.abort());
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      return await require("./buffer-syntax-analysis")(this.buffer, modulePath, method, params, {
        ...options,
        signal,
        settle: this.buffer.getLanguageMode().analyze
          ? async (signal) => {
              while (!signal.aborted && !this.isDestroyed()) {
                const pending = [...(this.pendingIndentationPromises ?? [])];
                if (this.autoIndentAtTransactionEndPromise)
                  pending.push(this.autoIndentAtTransactionEndPromise);
                if (!pending.length) return true;
                await Promise.all(pending);
              }
              return false;
            }
          : (signal) => this.whenGrammarSettled({ signal }),
      });
    } finally {
      subscription.dispose();
      controller.abort();
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get the range in buffer coordinates of all tokens surrounding the
   * cursor that match the given scope selector.
   *
   * For example, if you wanted to find the string surrounding the cursor, you
   * could call `editor.bufferRangeForScopeAtCursor(".string.quoted")`.
   *
   * @param {String} scopeSelector - selector. e.g. `'.source.ruby'`
   * @returns {Range|null|undefined} The matching buffer range, or null/undefined when no matching scope is found.
   */
  bufferRangeForScopeAtCursor(scopeSelector) {
    return this.bufferRangeForScopeAtPosition(scopeSelector, this.getCursorBufferPosition());
  }

  /**
   * @public
   * @status extended
   *
   * Get the range in buffer coordinates of all tokens surrounding the
   * given position in buffer coordinates that match the given scope selector.
   *
   * For example, if you wanted to find the string surrounding the cursor, you
   * could call `editor.bufferRangeForScopeAtPosition(".string.quoted", this.getCursorBufferPosition())`.
   *
   * @param {String} scopeSelector - selector. e.g. `'.source.ruby'`
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point} or `Array` of [row, column]
   * @returns {Range|null|undefined} The matching buffer range, or null/undefined when no matching scope is found.
   */
  bufferRangeForScopeAtPosition(scopeSelector, bufferPosition) {
    return this.buffer
      .getLanguageMode()
      .bufferRangeForScopeAtPosition(scopeSelector, bufferPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the first non-whitespace character on the given row has a comment scope.
   * @param {Number} bufferRow - The zero-indexed buffer row.
   * @returns {Boolean|undefined|Promise<Boolean|undefined>} Whether the first non-whitespace character has a comment scope, or undefined for a blank row. Worker syntax resolves asynchronously.
   */
  isBufferRowCommented(bufferRow) {
    const buffer = this.buffer,
      mode = buffer.getLanguageMode();
    const source = buffer.getTextSnapshot(),
      revision = buffer.getTextRevision();
    const inspect = require("./text-editor-comment-operations").inspectRows(
      source,
      this.getTabLength(),
      () => {
        if (
          buffer.isDestroyed() ||
          buffer.getTextRevision() !== revision ||
          buffer.getLanguageMode() !== mode
        )
          throw Object.assign(new Error("Comment scope query cancelled"), { name: "AbortError" });
      },
    );
    const apply = (info) => {
      if (info.blank) return;
      if (mode.asynchronousSyntax) return mode.builtin("isRowCommented", [bufferRow]);
      return selectorMatchesAnyScope(
        "comment",
        this.scopeDescriptorForBufferPosition([bufferRow, info.contentStart - info.start]).scopes,
      );
    };
    const info = inspect(bufferRow);
    return info?.then ? info.then(apply) : apply(info);
  }

  // Get the scope descriptor at the cursor.
  getCursorScope() {
    return this.getLastCursor().getScopeDescriptor();
  }

  // Get the syntax nodes at the cursor.
  getCursorSyntaxTreeScope() {
    return this.getLastCursor().getSyntaxTreeScopeDescriptor();
  }

  tokenForBufferPosition(bufferPosition) {
    return this.buffer.getLanguageMode().tokenForPosition(bufferPosition);
  }

  /**
   * @category Clipboard Operations
   */

  /**
   * @public
   * @status essential
   *
   * For each selection, copy the selected text.
   *
   * @param {Clipboard|Object} [clipboard] - A clipboard or compatible adapter; defaults to the editor's clipboard.
   * @returns {Promise|undefined} A promise when the clipboard adapter flushes asynchronously; otherwise completes synchronously.
   */
  copySelectedText(clipboard = this.constructor.clipboard) {
    return require("./text-editor-clipboard-operations").copySelections(this, { clipboard });
  }

  /**
   * For each selection, only copy highlighted text.
   *
   * @private
   */
  copyOnlySelectedText(clipboard = this.constructor.clipboard) {
    return require("./text-editor-clipboard-operations").copySelections(this, {
      clipboard,
      onlySelected: true,
    });
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, cut the selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {Clipboard|Object} [options.clipboard] - Clipboard adapter to write; defaults to the editor's clipboard.
   * @returns {Promise|undefined} A promise when the clipboard adapter flushes asynchronously; otherwise completes synchronously.
   */
  cutSelectedText(options = {}) {
    if (!this.ensureWritable("cutSelectedText", options)) return;
    return require("./text-editor-clipboard-operations").copySelections(this, {
      ...options,
      cut: true,
    });
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, replace the selected text with the contents of
   * the clipboard.
   *
   * If the clipboard contains the same number of selections as the current
   * editor, each selection will be replaced with the content of the
   * corresponding clipboard selection text.
   * Worker-backed multiline pastes prepare their final indentation before
   * changing live text or selections. Changing the document, selections,
   * grammar or indentation settings cancels that preparation without an edit.
   *
   * @param {Object} [options] - See {@link Selection#insertText}.
   * @param {Clipboard|Object} [options.clipboard] - Clipboard adapter to read; defaults to the editor's clipboard.
   * @returns {Promise|Boolean|undefined} A promise when clipboard reading or indentation is asynchronous, false when an observer cancels a synchronous paste, or undefined on synchronous completion or refusal.
   */
  pasteText(options = {}) {
    this.commitSelectionPreview();
    if (!this.ensureWritable("parseText", options)) return;
    const isCurrent = this.captureTextMutationGuard(options);
    const clipboard = options.clipboard || this.constructor.clipboard;
    options = Object.assign({}, options);
    delete options.clipboard;
    const paste = ({ text: clipboardText, metadata }) => {
      if (!this.emitWillInsertTextEvent(clipboardText)) return false;
      let languageMode = this.buffer.getLanguageMode();

      if (!metadata) metadata = {};
      if (options.autoIndent == null) options.autoIndent = this.shouldAutoIndentOnPaste();

      const preparedPaste = require("./text-editor-prepared-indent");
      if (preparedPaste.applies(languageMode, { text: clipboardText, metadata }, options))
        return this.trackIndentation(
          preparedPaste.paste(this, { text: clipboardText, metadata }, options),
        );

      const pendingIndents = [];
      try {
        const pasteSelection = (selection, index) => {
          let fullLine, indentBasis, text, insertedSource;
          if (metadata.selections && metadata.selections.length === this.getCursorCount()) {
            ({ text, indentBasis, fullLine } = metadata.selections[index]);
          } else {
            ({ indentBasis, fullLine } = metadata);
            text = clipboardText;
          }

          if (
            indentBasis != null &&
            (text.includes("\n") || !selection.cursor.hasPrecedingCharactersOnLine())
          ) {
            options.indentBasis = indentBasis;
          } else {
            options.indentBasis = null;
          }

          const pasteStart = selection.getBufferRange().start;
          const indentPastedText =
            (fullLine && selection.isEmpty()) ||
            require("./text-source-helpers").rangeIsBlank(
              this.buffer.getTextSnapshot(),
              this.buffer.characterIndexForPosition([pasteStart.row, 0]),
              this.buffer.characterIndexForPosition(pasteStart),
            );
          // Blank pasted text has no syntax to reindent. A later correction
          // would recreate trailing spaces an insertion observer just removed.
          const autoIndent = options.autoIndent && /\S/.test(text);
          const insertionOptions = autoIndent ? options : { ...options, autoIndent: false };
          let range;
          if (fullLine && selection.isEmpty()) {
            const oldPosition = selection.getBufferRange().start;
            selection.setBufferRange([
              [oldPosition.row, 0],
              [oldPosition.row, 0],
            ]);
            range = selection.insertText(text, insertionOptions);
            const newPosition = oldPosition.translate([1, 0]);
            selection.setBufferRange([newPosition, newPosition]);
          } else {
            range = selection.insertText(text, insertionOptions);
          }

          if (
            languageMode.shouldParseSynchronously?.() &&
            indentPastedText &&
            autoIndent &&
            text.includes("\n")
          ) {
            const marker = this.markBufferRange(range);
            try {
              const endRow = range.end.row - (range.end.column === 0 ? 1 : 0);
              this.autoIndentBufferRows(range.start.row, endRow, {
                ...options,
                isPastedText: true,
              });
              range = marker.getBufferRange();
              insertedSource = this.buffer.getTextSnapshotInRange(range);
            } finally {
              marker.destroy();
            }
          } else if (
            languageMode.atTransactionEnd &&
            indentPastedText &&
            autoIndent &&
            text.includes("\n")
          ) {
            // The `autoIndent` option as passed to `Selection#insertText` has no
            // effect in `TreeSitterLanguageMode` because it asks what the
            // right indent level would be for the given text _before_ inserting
            // it, and that question can't be answered because the text isn't part
            // of the buffer yet and can't be parsed.
            //
            // The good news is that we can wait until the transaction's done;
            // we'll know the extent of the buffer involved in the paste, so we can
            // auto-indent those rows once they're in the buffer and reflected in
            // the parse tree. Notify insertion now: cancellation or a failed
            // indentation query must not hide an edit that already happened.
            //
            // We can also use this technique to format text as required by the
            // `editor:paste-without-reformatting` command. Instead of
            // getting the suggested indent level for each row of the pasted text,
            // we get the suggested indent level of the first row, then alter each
            // succeeding row's level by the same amount.
            //
            pendingIndents.push({
              marker: this.markBufferRange(range),
              options: { ...options, isPastedText: true },
            });
          }
          const event = insertedSource
            ? require("./text-editor-snapshot-operations").insertedSourceEvent(
                insertedSource,
                range,
              )
            : { text, range };
          this.emitWillPublishTextInsertion(event);
          this.emitter.emit("did-insert-text", event);
        };
        mutateSelections(this, pasteSelection, 0, { text: clipboardText, metadata, options });
      } catch (error) {
        for (const { marker } of pendingIndents) marker.destroy();
        throw error;
      }
      if (pendingIndents.length) return this.adjustPastedIndentation(pendingIndents, languageMode);
    };

    const clipboardData = clipboard.readWithMetadata();
    if (!isPromise(clipboardData)) return paste(clipboardData);
    const publish = require("./text-editor-input-queue").capturePublication(this);
    return clipboardData.then((data) => {
      if (isCurrent()) return publish(() => paste(data));
    });
  }

  // Each paste owns its range, not the entire transaction's extent. Deferred
  // work may adjust only the revision it observed, and always releases markers.
  adjustPastedIndentation(pastes, languageMode) {
    const buffer = this.buffer;
    const permissions = { bypassReadOnly: pastes.every(({ options }) => options.bypassReadOnly) };
    const tabLength = this.getTabLength(),
      softTabs = this.getSoftTabs();
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    const controller = new AbortController();
    let revision = buffer.getTextRevision();
    let applying = false,
      appliedBatches = 0;
    const isCurrent = () =>
      !controller.signal.aborted &&
      canAdjustIndentation(this, buffer, languageMode, permissions) &&
      buffer.getTextRevision() === revision &&
      languageMode.getSyntaxRequestEpoch?.() === epoch &&
      this.getTabLength() === tabLength &&
      this.getSoftTabs() === softTabs;
    const changes = buffer.onDidApplyChanges(() => {
      // Accept our whitespace batch, but not a reentrant edit from an observer.
      if (!applying || ++appliedBatches > 1) controller.abort();
    });
    const adjustment = runCancellableGrammarOperation(
      this,
      languageMode,
      controller.signal,
      undefined,
      async () => {
        if (languageMode.suggestedIndentForPastedRanges) {
          if (!isCurrent()) return;
          await (languageMode.atGrammarSettlement?.() ?? languageMode.atTransactionEnd());
          if (
            !isCurrent() ||
            pastes.some(({ marker }) => marker.isDestroyed() || !marker.isValid())
          )
            return;
          const ranges = pastes.map(({ marker, options }) => {
            const range = marker.getBufferRange();
            return {
              startRow: range.start.row,
              endRow: range.end.row - (range.end.column === 0 ? 1 : 0),
              options,
            };
          });
          const indents = await languageMode.suggestedIndentForPastedRanges(ranges, tabLength, {
            signal: controller.signal,
          });
          if (
            !isCurrent() ||
            pastes.some(({ marker }) => marker.isDestroyed() || !marker.isValid())
          )
            return;
          applying = true;
          appliedBatches = 0;
          try {
            this.transact(() => {
              const combined = new Map();
              const combine = ranges.every(({ options }) => !options.preserveLeadingWhitespace);
              for (const { startRow, endRow, options } of ranges) {
                const owned = new Map();
                for (let row = startRow; row <= endRow; row++)
                  if (indents?.has(row)) owned.set(row, indents.get(row));
                if (combine) {
                  for (const [row, indent] of owned) combined.set(row, indent);
                } else this.applyIndentationLevels(owned, options);
              }
              if (combined.size) this.applyIndentationLevels(combined);
            });
          } finally {
            applying = false;
          }
          if (controller.signal.aborted) return;
          if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
          return;
        }
        for (const { marker, options } of pastes) {
          if (!isCurrent()) return;
          await (languageMode.atGrammarSettlement?.() ?? languageMode.atTransactionEnd());
          if (!isCurrent() || marker.isDestroyed() || !marker.isValid()) return;
          const range = marker.getBufferRange();
          const endRow = range.end.row - (range.end.column === 0 ? 1 : 0);
          const indents = await languageMode.suggestedIndentForBufferRows?.(
            range.start.row,
            endRow,
            tabLength,
            options,
            { signal: controller.signal },
          );
          if (!isCurrent() || marker.isDestroyed() || !marker.isValid()) return;
          const owned =
            indents &&
            new Map([...indents].filter(([row]) => row >= range.start.row && row <= endRow));
          applying = true;
          appliedBatches = 0;
          try {
            this.applyIndentationLevels(owned, options);
          } finally {
            applying = false;
          }
          if (controller.signal.aborted) return;
          if (buffer.getTextRevision() !== revision) buffer.groupLastChanges();
          revision = buffer.getTextRevision();
        }
      },
    );
    return this.trackIndentation(
      handleIndentationErrors(adjustment, isCurrent).finally(() => {
        changes.dispose();
        controller.abort();
        for (const { marker } of pastes) marker.destroy();
      }),
    );
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, if the selection is empty, cut all characters
   * of the containing screen line following the cursor. Otherwise cut the selected
   * text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {Clipboard|Object} [options.clipboard] - Clipboard adapter to write; defaults to the editor's clipboard.
   * @returns {Promise|undefined} A promise when the clipboard adapter flushes asynchronously; otherwise completes synchronously.
   */
  cutToEndOfLine(options = {}) {
    if (!this.ensureWritable("cutToEndOfLine", options)) return;
    return require("./text-editor-clipboard-operations").copySelections(this, {
      ...options,
      cut: true,
      endOfLine: "screen",
    });
  }

  /**
   * @public
   * @status essential
   *
   * For each selection, if the selection is empty, cut all characters
   * of the containing buffer line following the cursor. Otherwise cut the
   * selected text.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.bypassReadOnly] - Must be `true` to modify a read-only editor.
   * @param {Clipboard|Object} [options.clipboard] - Clipboard adapter to write; defaults to the editor's clipboard.
   * @returns {Promise|undefined} A promise when the clipboard adapter flushes asynchronously; otherwise completes synchronously.
   */
  cutToEndOfBufferLine(options = {}) {
    if (!this.ensureWritable("cutToEndOfBufferLine", options)) return;
    return require("./text-editor-clipboard-operations").copySelections(this, {
      ...options,
      cut: true,
      endOfLine: "buffer",
    });
  }

  /**
   * @category Folds
   */

  /**
   * @public
   * @status extended
   *
   * Get the foldable range that starts at the given row in buffer coordinates
   * without creating a fold.
   *
   * Unlike {@link #foldBufferRow}, this method does not search preceding rows
   * for a fold that contains the given row.
   *
   * @param {Number} bufferRow - A `Number`.
   * @returns {Range|null|Promise<Range|null>} The exact foldable range, or `null` when the row does not start one. Worker syntax resolves asynchronously.
   */
  getFoldableRangeAtBufferRow(bufferRow) {
    const languageMode = this.buffer.getLanguageMode();
    return languageMode.getFoldRangeForRow?.(bufferRow, this.getTabLength()) ?? null;
  }

  /**
   * @public
   * @status essential
   *
   * Fold the most recent cursor's row based on its indentation level.
   *
   * The fold will extend from the nearest preceding line with a lower
   * indentation level up to the nearest following row with a lower indentation
   * level.
   */
  foldCurrentRow() {
    return foldOperationsFor(this).foldCurrentRow();
  }

  /**
   * @public
   * @status essential
   *
   * Unfold the most recent cursor's row by one level.
   */
  unfoldCurrentRow() {
    return foldOperationsFor(this).unfoldCurrentRow();
  }

  /**
   * @public
   * @status essential
   *
   * Fold the given row in buffer coordinates based on its indentation
   * level.
   *
   * If the given row is foldable, the fold will begin there. Otherwise, it will
   * begin at the first foldable row preceding the given row.
   *
   * @param {Number} bufferRow - A `Number`.
   * @param {Object} [options] - Options for this operation.
   * @param {AbortSignal} [options.signal] - Signal that cancels pending folding work.
   */
  foldBufferRow(bufferRow, { signal } = {}) {
    return foldOperationsFor(this).foldBufferRow(bufferRow, signal);
  }

  /**
   * @public
   * @status essential
   *
   * Unfold all folds containing the given row in buffer coordinates.
   *
   * @param {Number} bufferRow - A `Number`
   */
  unfoldBufferRow(bufferRow) {
    return foldOperationsFor(this).unfoldBufferRow(bufferRow);
  }

  /**
   * @public
   * @status extended
   *
   * For each selection, fold the rows it intersects.
   */
  foldSelectedLines() {
    for (let selection of this.selections) {
      selection.fold();
    }
  }

  /**
   * @public
   * @status extended
   *
   * Fold all foldable lines.
   */
  foldAll() {
    return foldOperationsFor(this).foldAll();
  }

  /**
   * @public
   * @status extended
   *
   * Unfold all existing folds.
   */
  unfoldAll() {
    return foldOperationsFor(this).unfoldAll();
  }

  /**
   * @public
   * @status extended
   *
   * Fold all foldable lines at the given indent level.
   *
   * @param {Number} level - A `Number` starting at 0.
   */
  foldAllAtIndentLevel(level) {
    return foldOperationsFor(this).foldAllAtIndentLevel(level);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the given row in buffer coordinates is foldable.
   *
   * A *foldable* row is a row that *starts* a row range that can be folded.
   *
   * @param {Number} bufferRow - A `Number`
   * @returns {Boolean|undefined|Promise<Boolean|undefined>} Whether the row is foldable; undefined when the language mode supplies no foldability check.
   */
  isFoldableAtBufferRow(bufferRow) {
    const languageMode = this.buffer.getLanguageMode();
    return languageMode.isFoldableAtRow && languageMode.isFoldableAtRow(bufferRow);
  }

  // Gutter rendering can wait for cold folding queries to finish in idle time.
  // Public foldability checks and folding commands still prepare them on demand.
  isFoldableAtBufferRowForRendering(bufferRow) {
    const languageMode = this.buffer.getLanguageMode();
    if (languageMode.isFoldableAtRowForRendering) {
      return languageMode.isFoldableAtRowForRendering(bufferRow);
    }
    return languageMode.isFoldableAtRow?.(bufferRow);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the given row in screen coordinates is foldable.
   *
   * A *foldable* row is a row that *starts* a row range that can be folded.
   *
   * @param {Number} screenRow - A `Number`
   * @returns {Boolean|undefined|Promise<Boolean|undefined>} Whether the row is foldable; undefined when the language mode supplies no foldability check.
   */
  isFoldableAtScreenRow(screenRow) {
    return this.isFoldableAtBufferRow(this.bufferRowForScreenRow(screenRow));
  }

  /**
   * @public
   * @status extended
   *
   * Fold the given buffer row if it isn't currently folded, and unfold
   * it otherwise.
   * @param {Number} bufferRow - The zero-indexed buffer row.
   */
  toggleFoldAtBufferRow(bufferRow) {
    return foldOperationsFor(this).toggleFoldAtBufferRow(bufferRow);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the most recently added cursor's row is folded.
   *
   * @returns {Boolean}
   */
  isFoldedAtCursorRow() {
    return this.isFoldedAtBufferRow(this.getCursorBufferPosition().row);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the given row in buffer coordinates is folded.
   *
   * @param {Number} bufferRow - A `Number`
   * @returns {Boolean}
   */
  isFoldedAtBufferRow(bufferRow) {
    const range = Range(
      Point(bufferRow, 0),
      Point(bufferRow, this.buffer.lineLengthForRow(bufferRow)),
    );
    return this.displayLayer.foldsIntersectingBufferRange(range).length > 0;
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the given row in screen coordinates is folded.
   *
   * @param {Number} screenRow - A `Number`
   * @returns {Boolean}
   */
  isFoldedAtScreenRow(screenRow) {
    return this.isFoldedAtBufferRow(this.bufferRowForScreenRow(screenRow));
  }

  // Creates a new fold between two row numbers.
  //
  // startRow - The row `Number` to start folding at
  // endRow - The row `Number` to end the fold
  //
  // Returns the new `Fold`.
  foldBufferRowRange(startRow, endRow) {
    return this.foldBufferRange(Range(Point(startRow, Infinity), Point(endRow, Infinity)));
  }

  foldBufferRange(range) {
    return this.displayLayer.foldBufferRange(range);
  }

  // Remove any `Folds` found that intersect the given buffer range.
  destroyFoldsIntersectingBufferRange(bufferRange) {
    return this.displayLayer.destroyFoldsIntersectingBufferRange(bufferRange);
  }

  // Remove any `Folds` found that contain the given array of buffer positions.
  destroyFoldsContainingBufferPositions(bufferPositions, excludeEndpoints) {
    return this.displayLayer.destroyFoldsContainingBufferPositions(
      bufferPositions,
      excludeEndpoints,
    );
  }

  /**
   * @category Gutters
   */

  /**
   * @public
   * @status essential
   *
   * Add a custom {@link Gutter}.
   *
   * @param {Object} options - An `Object` with the following fields:
   * @param {String} options.name - (required) A unique `String` to identify this gutter.
   * @param {Number} [options.priority] - A `Number` that determines stacking order between gutters. Lower priority items are forced closer to the edges of the window. (default: -100)
   * @param {Boolean} [options.visible] - specifying whether the gutter is visible initially after being created. (default: true)
   * @param {String} [options.type] - specifying the type of gutter to create. `'decorated'` gutters are useful as a destination for decorations created with {@link Gutter#decorateMarker}. `'line-number'` gutters.
   * @param {String} [options.class] - added to the CSS classnames of the gutter's root DOM element.
   * @param {Function} [options.labelFn] - called by a `'line-number'` gutter to generate the label for each line number element. Should return a `String` that will be used to label the corresponding line.
   * @param {Object} options.labelFn.lineData - an `Object` containing information about each line to label.
   * @param {Number} options.labelFn.lineData.bufferRow - indicating the zero-indexed buffer index of this line.
   * @param {Number} options.labelFn.lineData.screenRow - indicating the zero-indexed screen index.
   * @param {Boolean} options.labelFn.lineData.foldable - that is `true` if a fold may be created here.
   * @param {Boolean} options.labelFn.lineData.softWrapped - if this screen row is the soft-wrapped continuation of the same buffer row.
   * @param {Number} options.labelFn.lineData.maxDigits - the maximum number of digits necessary to represent any known screen row.
   * @param {Function} [options.onMouseDown] - to be called when a mousedown event is received by a line-number element within this `type: 'line-number'` {@link Gutter}. If unspecified, the default behavior is to select the clicked buffer row.
   * @param {Object} options.onMouseDown.lineData - an `Object` containing information about the line that's being clicked.
   * @param {Number} options.onMouseDown.lineData.bufferRow - of the originating line element
   * @param {Number} options.onMouseDown.lineData.screenRow
   * @param {Function} [options.onMouseMove] - to be called when a mousemove event occurs on a line-number element within within this `type: 'line-number'` {@link Gutter}.
   * @param {Object} options.onMouseMove.lineData - an `Object` containing information about the line that's being clicked.
   * @param {Number} options.onMouseMove.lineData.bufferRow - of the originating line element
   * @param {Number} options.onMouseMove.lineData.screenRow
   * @returns {Gutter} newly-created {@link Gutter}.
   */
  addGutter(options) {
    return this.gutterContainer.addGutter(options);
  }

  /**
   * @public
   * @status essential
   *
   * Get this editor's gutters.
   *
   * @returns {Array<Gutter>} The gutters in display order.
   */
  getGutters() {
    return this.gutterContainer.getGutters();
  }

  getLineNumberGutter() {
    return this.lineNumberGutter;
  }

  /**
   * @public
   * @status essential
   *
   * Get the gutter with the given name.
   *
   * @param {String} name - The gutter name to look up.
   * @returns {Gutter|null} The named gutter, or null when no matching gutter exists.
   */
  gutterWithName(name) {
    return this.gutterContainer.gutterWithName(name);
  }

  /**
   * @category Scrolling
   */

  /**
   * @public
   * @status essential
   *
   * Scroll the editor to reveal the most recently added cursor if it is
   * off-screen.
   *
   * @param {Object} [options]
   * @param {String|Number|Array<Number>} [options.mode] - `nearest` (default), `zone`, `center`, a percentage, or a pair of percentages. See {@link #scrollToScreenRange}.
   */
  scrollToCursorPosition(options = {}) {
    this.getLastCursor().autoscroll(options);
  }

  /**
   * @public
   * @status essential
   *
   * Reveal the most recently added cursor using `editor.scrollZone` for this editor.
   */
  scrollToZone() {
    this.scrollToCursorPosition({ mode: "zone" });
  }

  /**
   * @public
   * @status essential
   *
   * Scrolls the editor to the given buffer position.
   *
   * @param {Object} bufferPosition - An object that represents a buffer position. It can be either an `Object` (`{row, column}`), `Array` (`[row, column]`), or {@link Point}
   * @param {Object} [options]
   * @param {String|Number|Array<Number>} [options.mode] - `nearest` (default), `zone`, `center`, a percentage, or a pair of percentages. See {@link #scrollToScreenRange}.
   */
  scrollToBufferPosition(bufferPosition, options) {
    bufferPosition = this.clipBufferPosition(bufferPosition);
    return this.requestAutoscroll(undefined, options, { bufferPosition });
  }

  /**
   * @public
   * @status essential
   *
   * Scrolls the editor to the given screen position.
   *
   * @param {Object} screenPosition - An object that represents a screen position. It can be either an `Object` (`{row, column}`), `Array` (`[row, column]`), or {@link Point}
   * @param {Object} [options]
   * @param {String|Number|Array<Number>} [options.mode] - `nearest` (default), `zone`, `center`, a percentage, or a pair of percentages. See {@link #scrollToScreenRange}.
   */
  scrollToScreenPosition(screenPosition, options) {
    this.scrollToScreenRange(new Range(screenPosition, screenPosition), options);
  }

  /**
   * @public
   * @status extended
   *
   * Scrolls the editor to the given screen range.
   *
   * @param {Range|Array|Object} screenRange - A {@link Range} or range-compatible `Array`.
   * @param {Object} [options]
   * @param {String|Number|Array<Number>} [options.mode] - `nearest` (default) scrolls only far enough to reveal the range with its margins. `zone` uses the current `editor.scrollZone` for this editor's root grammar scope. `center` fixes the range at the middle. A `Number` explicitly fixes its position as a percentage of the travel between the vertical scroll margins: `0` rests its start against the top margin and `100` rests its end against the bottom margin. A pair of percentages defines a band in which nothing scrolls. Ordered (`[0, 50]`), the range lands on the edge it crossed; inverted (`[50, 0]`), it lands on the opposite edge. `[0, 100]` is `nearest` and `50` is `center`. Explicit numeric modes ignore the configuration.
   * @param {Boolean} [options.reversed] - Scroll to the start of the range before its end when both are off-screen. (default: true)
   * @param {Boolean} [options.clip] - Clip the range to the editor's contents first. (default: true)
   */
  scrollToScreenRange(screenRange, options = {}) {
    this.requestAutoscroll(screenRange, options);
  }

  requestAutoscroll(screenRange, options = {}, target) {
    if (Object.hasOwn(options, "center") || Object.hasOwn(options, "zone")) {
      throw new TypeError("Scroll requests use 'mode', not 'center' or 'zone'");
    }
    const observed = this.emitter.listenerCountForEventName("did-request-autoscroll") > 0;
    // The renderer projects a live target when it uses the request. Only an
    // observer of the request itself needs its current screen range now.
    if (observed && screenRange === undefined && target) {
      if (target.bufferPosition) {
        const position = this.screenPositionForBufferPosition(target.bufferPosition);
        screenRange = new Range(position, position);
      } else {
        screenRange = (target.cursor ?? target.selection).getScreenRange();
      }
    }
    if (options.clip !== false && (screenRange !== undefined || !target))
      screenRange = this.clipScreenRange(screenRange);
    let mode = options.mode ?? "nearest";
    switch (mode) {
      case "nearest":
        mode = [0, 100];
        break;
      case "center":
        mode = [50, 50];
        break;
      case "zone":
        mode = this.getScrollZone();
        break;
    }
    options = { ...options, mode: normalizeScrollZone(mode) };
    const scrollEvent = { screenRange, options };
    if (this.component) this.component.didRequestAutoscroll(scrollEvent, target);
    if (observed) this.emitter.emit("did-request-autoscroll", scrollEvent);
  }

  pageUp() {
    this.moveUp(this.getRowsPerPage());
  }

  pageDown() {
    this.moveDown(this.getRowsPerPage());
  }

  selectPageUp() {
    this.selectUp(this.getRowsPerPage());
  }

  selectPageDown() {
    this.selectDown(this.getRowsPerPage());
  }

  // Returns the number of rows per page
  getRowsPerPage() {
    if (this.component) {
      const clientHeight = this.component.getScrollContainerClientHeight();
      const lineHeight = this.component.getLineHeight();
      return Math.max(1, Math.ceil(clientHeight / lineHeight));
    } else {
      return 1;
    }
  }

  /**
   * @category Configuration
   */

  /**
   * @public
   * @status experimental
   *
   * Is auto-indentation enabled for this editor?
   *
   * @returns {Boolean}
   */
  shouldAutoIndent() {
    return this.autoIndent;
  }

  /**
   * @public
   * @status experimental
   *
   * Is auto-indentation on paste enabled for this editor?
   *
   * @returns {Boolean}
   */
  shouldAutoIndentOnPaste() {
    return this.autoIndentOnPaste;
  }

  /**
   * @public
   * @status experimental
   *
   * Does this editor allow scrolling past the last line?
   *
   * @returns {Boolean}
   */
  getScrollPastEnd() {
    if (this.getAutoHeight()) {
      return false;
    } else {
      return this.scrollPastEnd;
    }
  }

  /**
   * @public
   * @status essential
   *
   * Get the current navigation scroll zone for this editor's root grammar scope.
   *
   * @returns {Array<Number>} The two landing percentages, preserving their order.
   */
  getScrollZone() {
    return normalizeScrollZone(
      lumine.config.get("editor.scrollZone", { scope: this.getRootScopeDescriptor() }) ?? [0, 50],
    );
  }

  /**
   * @public
   * @status experimental
   *
   * Multiplier applied to mouse wheel and trackpad scroll distances.
   *
   * @returns {Number} positive distance multiplier.
   */
  getWheelScrollMultiplier() {
    return this.wheelScrollMultiplier;
  }

  /**
   * @public
   * @status experimental
   *
   * Is smooth scrolling enabled for wheel input, scroll commands and held Up and Down keys?
   *
   * @returns {Boolean}
   */
  getSmoothScrolling() {
    if (this.smoothScrolling != null) return this.smoothScrolling;
    return lumine.config.get("editor.smoothScrolling");
  }

  /**
   * @public
   * @status experimental
   *
   * Maximum animation duration in milliseconds for ordinary mouse wheel
   * scrolling. Long movements and existing velocity can shorten the duration.
   * A duration of zero scrolls without a glide.
   *
   * @returns {Number} non-negative duration in milliseconds.
   */
  getWheelScrollDuration() {
    if (this.wheelScrollDuration != null) return this.wheelScrollDuration;
    return lumine.config.get("editor.wheelScrollDuration");
  }

  /**
   * @public
   * @status experimental
   *
   * Time in milliseconds for one normal or precise scroll step. With smooth
   * scrolling enabled, holding either shortcut continues at the same speed.
   * Zero selects immediate steps with system key repeat.
   *
   * @returns {Number} non-negative duration in milliseconds.
   */
  getCommandScrollDuration() {
    if (this.commandScrollDuration != null) return this.commandScrollDuration;
    return lumine.config.get("editor.commandScrollDuration");
  }

  /**
   * @public
   * @status experimental
   *
   * Additional distance multiplier applied to wheel scrolling while holding
   * `alt`. This gain does not change the ordinary wheel animation duration.
   *
   * @returns {Number} positive distance multiplier.
   */
  getAltWheelScrollMultiplier() {
    return this.altWheelScrollMultiplier;
  }

  /**
   * @public
   * @status experimental
   *
   * Distance of one normal scroll step in editor heights. Precise scrolling
   * uses one quarter of this distance over the same duration. Both modes
   * leave the cursor in place in the document.
   *
   * @returns {Number} positive distance in editor heights.
   */
  getCommandScrollDistance() {
    return this.commandScrollDistance;
  }

  /**
   * @public
   * @status experimental
   *
   * How long (in milliseconds) to wait for the editor width to
   * settle before re-wrapping soft-wrapped lines. `0` re-wraps immediately.
   *
   * @returns {Number} non-negative `Number`.
   */
  getSoftWrapDebounceInterval() {
    return this.softWrapDebounceInterval;
  }

  /**
   * @public
   * @status experimental
   *
   * Are line numbers enabled for this editor?
   *
   * @returns {Boolean}
   */
  doesShowLineNumbers() {
    return this.showLineNumbers;
  }

  /**
   * @public
   * @status experimental
   *
   * Get the time interval within which text editing operations
   * are grouped together in the editor's undo history.
   *
   * @returns {Number} time interval `Number` in milliseconds.
   */
  getUndoGroupingInterval() {
    return this.undoGroupingInterval;
  }

  /**
   * @public
   * @status experimental
   *
   * Get the characters that are *not* considered part of words,
   * for the purpose of word-based cursor movements.
   *
   * @param {Point|Array<Number>|Object} [position] - The buffer position whose language settings are used; defaults to [0, 0].
   * @returns {String} containing the non-word characters.
   */
  getNonWordCharacters(position) {
    const languageMode = this.buffer.getLanguageMode();
    const queryPosition = position || Point(0, 0);
    const languageValue = languageMode.getNonWordCharacters?.(queryPosition);
    if (languageValue != null) return languageValue;

    const scope = languageMode.scopeDescriptorForPosition?.(queryPosition);
    return (
      globalThis.lumine?.config?.get("editor.nonWordCharacters", { scope }) ??
      DEFAULT_NON_WORD_CHARACTERS
    );
  }

  /**
   * @category Event Handlers
   */

  handleLanguageModeChange(newMode, oldMode) {
    const sizeTransition = isSyntaxSizeTransition(newMode, oldMode);
    if (!sizeTransition) this.unfoldAll();
    if (this.languageModeSubscription) {
      this.languageModeSubscription.dispose();
      this.disposables.remove(this.languageModeSubscription);
    }
    const languageMode = this.buffer.getLanguageMode();

    if (this.component && this.component.visible && languageMode.startTokenizing) {
      languageMode.startTokenizing();
    }
    this.languageModeSubscription = this.subscribeToLanguageMode(languageMode);
    if (this.languageModeSubscription) this.disposables.add(this.languageModeSubscription);
    if (this.component) {
      const scope = languageMode.grammar?.scopeName;
      if (scope) this.component.element.dataset.grammar = scope.replace(/\./g, " ");
      else delete this.component.element.dataset.grammar;
      this.component.scheduleUpdate();
    }
    if (!sizeTransition) this.emitter.emit("did-change-grammar", languageMode.grammar);
  }

  subscribeToLanguageMode(languageMode) {
    const subscriptions = new CompositeDisposable();
    if (languageMode.onDidTokenize)
      subscriptions.add(languageMode.onDidTokenize(() => this.emitter.emit("did-tokenize")));
    if (languageMode.onDidChangeFoldability)
      subscriptions.add(
        languageMode.onDidChangeFoldability((rows) => this.component?.didChangeFoldability(rows)),
      );
    return subscriptions;
  }

  /**
   * @category Rendering
   */

  takeInitialScrollAnchor() {
    const anchor = this.initialScrollAnchor;
    this.initialScrollAnchor = null;
    return anchor;
  }

  /**
   * @public
   * @status essential
   *
   * Get the DOM element displaying this editor, creating it on first access.
   *
   * @returns {TextEditorElement} The editor's view element.
   * @category Rendering
   */

  getElement() {
    if (!this.component) {
      if (!TextEditorComponent) TextEditorComponent = require("./text-editor-component");
      if (!TextEditorElement) TextEditorElement = require("./text-editor-element");
      this.component = new TextEditorComponent({
        model: this,
        updatedSynchronously: TextEditorElement.prototype.updatedSynchronously,
        initialScrollTopRow: this.initialScrollTopRow,
        initialScrollLeftColumn: this.initialScrollLeftColumn,
      });
    }
    return this.component.element;
  }

  getAllowedLocations() {
    return ["center"];
  }

  /**
   * @public
   * @status essential
   *
   * Retrieves the greyed out placeholder of a mini editor.
   *
   * @returns {String|undefined} The placeholder text, or undefined when none is configured.
   */
  getPlaceholderText() {
    return this.placeholderText;
  }

  /**
   * @public
   * @status essential
   *
   * Set the greyed out placeholder of a mini editor. Placeholder text
   * will be displayed when the editor has no content.
   *
   * @param {String} placeholderText - text that is displayed when the editor has no content.
   */
  setPlaceholderText(placeholderText) {
    this.updatePlaceholderText(placeholderText, true);
  }

  getVerticalScrollMargin() {
    const maxScrollMargin = Math.floor((this.height / this.getLineHeightInPixels() - 1) / 2);
    return Math.min(this.verticalScrollMargin, maxScrollMargin);
  }

  setVerticalScrollMargin(verticalScrollMargin) {
    this.verticalScrollMargin = verticalScrollMargin;
    return this.verticalScrollMargin;
  }

  getHorizontalScrollMargin() {
    return Math.min(
      this.horizontalScrollMargin,
      Math.floor((this.width / this.getDefaultCharWidth() - 1) / 2),
    );
  }
  setHorizontalScrollMargin(horizontalScrollMargin) {
    this.horizontalScrollMargin = horizontalScrollMargin;
    return this.horizontalScrollMargin;
  }

  getLineHeightInPixels() {
    return this.lineHeightInPixels;
  }
  setLineHeightInPixels(lineHeightInPixels) {
    this.lineHeightInPixels = lineHeightInPixels;
    return this.lineHeightInPixels;
  }

  getKoreanCharWidth() {
    return this.koreanCharWidth;
  }
  getHalfWidthCharWidth() {
    return this.halfWidthCharWidth;
  }
  getDoubleWidthCharWidth() {
    return this.doubleWidthCharWidth;
  }
  getDefaultCharWidth() {
    return this.defaultCharWidth;
  }

  ratioForCharacter(character) {
    if (isKoreanCharacter(character)) {
      return this.getKoreanCharWidth() / this.getDefaultCharWidth();
    } else if (isHalfWidthCharacter(character)) {
      return this.getHalfWidthCharWidth() / this.getDefaultCharWidth();
    } else if (isDoubleWidthCharacter(character)) {
      return this.getDoubleWidthCharWidth() / this.getDefaultCharWidth();
    } else {
      return 1;
    }
  }

  setDefaultCharWidth(defaultCharWidth, doubleWidthCharWidth, halfWidthCharWidth, koreanCharWidth) {
    if (doubleWidthCharWidth == null) {
      doubleWidthCharWidth = defaultCharWidth;
    }
    if (halfWidthCharWidth == null) {
      halfWidthCharWidth = defaultCharWidth;
    }
    if (koreanCharWidth == null) {
      koreanCharWidth = defaultCharWidth;
    }
    if (
      defaultCharWidth !== this.defaultCharWidth ||
      (doubleWidthCharWidth !== this.doubleWidthCharWidth &&
        halfWidthCharWidth !== this.halfWidthCharWidth &&
        koreanCharWidth !== this.koreanCharWidth)
    ) {
      this.defaultCharWidth = defaultCharWidth;
      this.doubleWidthCharWidth = doubleWidthCharWidth;
      this.halfWidthCharWidth = halfWidthCharWidth;
      this.koreanCharWidth = koreanCharWidth;
      if (this.isSoftWrapped()) {
        this.displayLayer.reset({
          softWrapColumn: this.getSoftWrapColumn(),
        });
      }
    }
    return defaultCharWidth;
  }

  getAutoHeight() {
    return this.autoHeight != null ? this.autoHeight : true;
  }

  getAutoWidth() {
    return this.autoWidth != null ? this.autoWidth : false;
  }

  // Use setScrollTopRow instead of this method
  setFirstVisibleScreenRow(screenRow) {
    this.setScrollTopRow(screenRow);
  }

  getFirstVisibleScreenRow() {
    return this.getElement().component.getFirstVisibleRow();
  }

  getLastVisibleScreenRow() {
    return this.getElement().component.getLastVisibleRow();
  }

  getVisibleRowRange() {
    return [this.getFirstVisibleScreenRow(), this.getLastVisibleScreenRow()];
  }

  /**
   * @public
   * @status extended
   *
   * Get the inclusive buffer rows at the top and bottom of the viewport.
   * Padding is applied in buffer rows after accounting for folds and wrapping.
   * Before measurement, the range starts at row zero and includes the margin.
   * @param {Object} [options] - Viewport options.
   * @param {Number} [options.margin=0] - Extra buffer rows on either side.
   * @returns {Array<Number>} The first and last buffer rows.
   */
  getVisibleBufferRowRange({ margin = 0 } = {}) {
    if (!Number.isSafeInteger(margin) || margin < 0)
      throw new RangeError("margin must be a non-negative integer");
    const lastRow = this.buffer.getLastRow();
    const top = this.getFirstVisibleScreenRow();
    const bottom = this.getLastVisibleScreenRow();
    if (!Number.isFinite(top) || !Number.isFinite(bottom)) return [0, Math.min(lastRow, margin)];
    const first = this.bufferRowForScreenRow(Math.max(0, top));
    const last = bottom > top ? this.bufferRowForScreenRow(bottom) : first;
    return [Math.max(0, first - margin), Math.min(lastRow, last + margin)];
  }

  /** @category Editor Rendering */
  /**
   * @public
   * @status extended
   *
   * Return the buffer ranges needed to render the current viewport, including
   * its overscan. Fold interiors and horizontally virtualized text are omitted.
   * An unmeasured, detached or hidden editor returns an empty array.
   *
   * @returns {Range[]} Ordered, non-overlapping buffer ranges with exclusive ends.
   */
  getRenderedBufferRanges() {
    const component = this.component;
    if (!component?.attached || !component.visible || !component.hasInitialMeasurements) return [];
    return this.displayLayer
      .highlightingWindows(component.getRenderedStartRow(), component.getRenderedEndRow(), {
        columnsForRow: (row, length) => component.viewportWindowRange(row, length),
      })
      .map(({ start, end }) => new Range(start, end));
  }

  // Use setScrollLeftColumn instead of this method
  setFirstVisibleScreenColumn(column) {
    return this.setScrollLeftColumn(column);
  }

  getFirstVisibleScreenColumn() {
    return this.getElement().component.getFirstVisibleColumn();
  }

  getScrollTopRow() {
    return this.getElement().component.getScrollTopRow();
  }

  setScrollTopRow(scrollTopRow) {
    const component = this.getElement().component;
    if (scrollTopRow != null && !Number.isNaN(scrollTopRow)) component.takeOverScroll();
    component.setScrollTopRow(scrollTopRow);
  }

  getScrollIntent() {
    const component = this.component;
    if (!component) return;
    return {
      version: component.scrollIntentVersion,
      pendingReveal: component.pendingAutoscroll != null,
    };
  }

  getScrollLeftColumn() {
    return this.getElement().component.getScrollLeftColumn();
  }

  setScrollLeftColumn(scrollLeftColumn) {
    this.getElement().component.setScrollLeftColumn(scrollLeftColumn);
  }

  /**
   * @category Utility
   */

  inspect() {
    return `<TextEditor ${this.id}>`;
  }

  emitWillInsertTextEvent(text) {
    let result = true;
    const cancel = () => {
      result = false;
    };
    this.emitter.emit("will-insert-text", { cancel, text });
    return result;
  }

  /**
   * @category Language Mode Delegated Methods
   */

  suggestedIndentForBufferRow(bufferRow, options) {
    const languageMode = this.buffer.getLanguageMode();
    return (
      languageMode.suggestedIndentForBufferRow &&
      languageMode.suggestedIndentForBufferRow(bufferRow, this.getTabLength(), options)
    );
  }

  trackIndentation(promise, languageMode) {
    const pending = (this.pendingIndentationPromises ??= new Set());
    // A retired provider may still be loading or draining a shared parse. Stop
    // exposing that wait as pending editor work when its owner disappears.
    const owned = languageMode
      ? runCancellableGrammarOperation(this, languageMode, null, undefined, () => promise)
      : promise;
    const tracked = owned.finally(() => pending.delete(tracked));
    pending.add(tracked);
    tracked.catch(() => {});
    return tracked;
  }

  /**
   * @public
   * @status extended
   *
   * Whether this editor has requested indentation that has not finished yet.
   * @returns {Boolean}
   */
  hasPendingIndentation() {
    return Boolean(
      this.autoIndentAtTransactionEndPromise ||
      this.pendingIndentationPromises?.size ||
      require("./text-editor-prepared-indent").isPending(this),
    );
  }

  /**
   * @public
   * @status experimental
   *
   * Whether the editor has input or indentation waiting to finish.
   * @returns {Boolean}
   */
  hasPendingTextInput() {
    return Boolean(
      this.hasPendingIndentation() || require("./text-editor-input-queue").pendingFor(this),
    );
  }

  /**
   * @public
   * @status experimental
   *
   * Wait for previously accepted text input and its indentation before acquiring
   * coordinates for a completion or snippet. A newer input, independent edit,
   * cursor movement, grammar change or cancellation invalidates this intent.
   * Waiting does not cancel the edits themselves.
   *
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels only this wait.
   * @returns {Promise<Boolean>} Whether the existing input settled without superseding intent.
   */
  whenPendingTextInputSettled({ signal } = {}) {
    if (this.isDestroyed() || signal?.aborted) return Promise.resolve(false);
    const prepared = require("./text-editor-prepared-indent");
    const queued = require("./text-editor-input-queue").pendingFor(this);
    const textTask = prepared.pendingTask(this);
    if (!queued && !this.hasPendingIndentation())
      return Promise.resolve(!this.isDestroyed() && !signal?.aborted);
    const controller = new AbortController();
    signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const version = prepared.inputVersion(this),
      mode = this.buffer.getLanguageMode();
    const cancel = () => controller.abort();
    const belongsToPendingInput = () =>
      prepared.isPublishing(this) ||
      this.isApplyingAutomaticIndentation() ||
      (prepared.activeInput(this) != null && prepared.activeInput(this) <= version);
    const subscriptions = new CompositeDisposable(
      prepared.observeInput(this, cancel),
      this.onDidChangeReadOnly(cancel),
      this.buffer.onDidChangePath(cancel),
      this.onDidAddCursor(() => {
        if (!belongsToPendingInput()) cancel();
      }),
      this.onDidRemoveCursor(() => {
        if (!belongsToPendingInput()) cancel();
      }),
      this.onDidChangeSelectionBufferRange((event) => {
        if (!belongsToPendingInput() && !event.oldBufferRange.isEqual(event.newBufferRange))
          cancel();
      }),
      this.buffer.onDidApplyChanges(() => {
        if (!belongsToPendingInput()) cancel();
      }),
    );
    return runCancellableGrammarOperation(this, mode, signal, false, async () => {
      const results = await Promise.all([queued, textTask]);
      if (results.includes(false)) return false;
      if (signal.aborted || prepared.inputVersion(this) !== version) return false;
      return this.whenGrammarSettled({ signal });
    }).finally(() => subscriptions.dispose());
  }

  /**
   * @public
   * @status extended
   *
   * Whether an editor-owned indentation correction is being published. Buffer
   * change observers can distinguish it from independent edits and keep input
   * intents whose coordinates will be acquired after the correction.
   * @returns {Boolean}
   */
  isApplyingAutomaticIndentation() {
    return this.automaticIndentationDepth > 0;
  }

  withAutomaticIndentation(callback) {
    this.automaticIndentationDepth = (this.automaticIndentationDepth || 0) + 1;
    try {
      return callback();
    } finally {
      this.automaticIndentationDepth--;
    }
  }

  // Given a buffer row, indent it.
  //
  // * bufferRow - The row `Number`.
  // * options - An `Object` of options to pass through to {@link TextEditor#setIndentationForBufferRow}.
  autoIndentBufferRow(bufferRow, options) {
    const buffer = this.buffer;
    const requestedRevision = buffer.getTextRevision();
    const languageMode = buffer.getLanguageMode();
    const isCurrent = () => canAdjustIndentation(this, buffer, languageMode, options);
    const indentLevel = this.suggestedIndentForBufferRow(bufferRow, options);
    if (indentLevel?.then) {
      // The language mode may go async if it can't answer our question
      // immediately. If it fulfills with a number, that's our indent level. If
      // it fulfills with `undefined`, it means it couldn't give us an answer
      // because of further changes in the same transaction, meaning we should
      // schedule an auto-indent for the entire range affected by the
      // transaction.
      return this.trackIndentation(
        handleIndentationErrors(
          Promise.resolve(indentLevel).then((indentLevel) => {
            if (!isCurrent() || buffer.getTextRevision() !== requestedRevision) return;
            if (Number.isFinite(indentLevel) && indentLevel >= 0) {
              const revision = buffer.getTextRevision();
              const range = this.withAutomaticIndentation(() =>
                this.setIndentationForBufferRow(bufferRow, indentLevel, options),
              );
              if (isCurrent() && buffer.getTextRevision() !== revision) buffer.groupLastChanges();
              return range;
            } else if (indentLevel === undefined) {
              this.scheduleIndentAdjustment(true, options);
            }
          }),
          isCurrent,
        ),
        languageMode,
      );
    } else if (Number.isFinite(indentLevel) && indentLevel >= 0) {
      return this.withAutomaticIndentation(() =>
        this.setIndentationForBufferRow(bufferRow, indentLevel, options),
      );
    }
  }

  // Indents all the rows between two buffer row numbers.
  //
  // * startRow - The row `Number` to start at
  // * endRow - The row `Number` to end at
  autoIndentBufferRows(startRow, endRow, options = {}) {
    const buffer = this.buffer;
    const languageMode = buffer.getLanguageMode();
    const revision = buffer.getTextRevision();
    startRow = Math.max(0, startRow);
    endRow = Math.min(buffer.getLastRow(), endRow);
    if (
      endRow - startRow + 1 >= RowOperations.BULK_ROWS ||
      buffer.characterIndexForPosition([endRow, Infinity]) -
        buffer.characterIndexForPosition([startRow, 0]) >
        1024 * 1024
    )
      return this.trackIndentation(
        require("./text-editor-auto-indent").autoIndentRanges(this, [[startRow, endRow]], options),
        languageMode,
      );
    if (
      languageMode.publicationPending &&
      !languageMode.shouldParseSynchronously?.() &&
      languageMode.atGrammarSettlement
    ) {
      const isCurrent = () =>
        canAdjustIndentation(this, buffer, languageMode, options) &&
        buffer.getTextRevision() === revision;
      return this.trackIndentation(
        handleIndentationErrors(
          Promise.resolve(languageMode.atGrammarSettlement()).then(() => {
            if (isCurrent()) return this.autoIndentBufferRows(startRow, endRow, options);
          }),
          isCurrent,
        ),
        languageMode,
      );
    }
    if (languageMode.suggestedIndentForBufferRows) {
      // In tree-sitter mode, we are fortunate that this command will only ever
      // be called at the ends of transactions, when the parse tree is clean.
      // But that's also why we should try to auto-indent this whole range
      // atomically. Compared to the naive version below, on a hypothetical
      // ten-line range, this will result in only one tree re-parse (after
      // we're done) rather than ten.
      const planned = languageMode.suggestedIndentForBufferRows(
        startRow,
        endRow,
        this.getTabLength(),
        options,
      );

      const apply = (indents) => {
        // The language mode may not be able to indent the whole block
        // atomically. If not, we'll indent as much as we're able, then fall back
        // to the costlier approach.
        if (
          !canAdjustIndentation(this, buffer, languageMode, options) ||
          buffer.getTextRevision() !== revision ||
          indents == null
        )
          return;
        const valid = new Map(
          [...indents].filter(
            ([row, indent]) =>
              row >= startRow &&
              row <= endRow &&
              Number.isInteger(row) &&
              Number.isFinite(indent) &&
              indent >= 0,
          ),
        );
        this.withAutomaticIndentation(() =>
          this.transact(() => {
            this.applyIndentationLevels(valid, options);
            if (options.isPastedText) return;
            for (let row = startRow; row <= endRow; row++) {
              if (!indents.has(row)) this.autoIndentBufferRow(row, options);
            }
          }),
        );
        return {
          changed: buffer.getTextRevision() !== revision,
          revision: buffer.getTextRevision(),
        };
      };
      if (planned?.then) {
        const isCurrent = () =>
          canAdjustIndentation(this, buffer, languageMode, options) &&
          buffer.getTextRevision() === revision;
        return this.trackIndentation(
          handleIndentationErrors(Promise.resolve(planned).then(apply), isCurrent),
          languageMode,
        );
      }
      return apply(planned);
    }
    let row = startRow;
    while (row <= endRow) {
      this.autoIndentBufferRow(row, options);
      row++;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Plan sparse rows together, then apply their whitespace in one transaction.
   * Call after related text edits so every row belongs to the same revision.
   * @param {Array<Number>} rows - Buffer rows to indent; duplicates are ignored.
   * @param {Object} [options] - Indentation options.
   * @param {Boolean} [options.groupWithPrevious=false] - Include the correction in the preceding undo entry if its captured revision is still current.
   * @returns {Object|undefined|Promise<Object|undefined>} The changed flag and resulting revision, or undefined when obsolete.
   */
  autoIndentBufferRowsAtRows(rows, options = {}) {
    if (!this.ensureWritable("autoIndentBufferRowsAtRows", options)) return;
    const buffer = this.buffer;
    const mode = buffer.getLanguageMode();
    const revision = buffer.getTextRevision();
    const tabLength = this.getTabLength(),
      softTabs = this.getSoftTabs();
    rows = [...new Set(rows)]
      .filter((row) => Number.isInteger(row) && row >= 0 && row <= buffer.getLastRow())
      .sort((a, b) => a - b);
    if (!rows.length) return;
    if (
      rows.length >= RowOperations.BULK_ROWS ||
      rows.some((row) => buffer.lineLengthForRow(row) > 1024 * 1024)
    ) {
      const { mergeRanges, autoIndentRanges } = require("./text-editor-auto-indent");
      return this.trackIndentation(
        autoIndentRanges(this, mergeRanges(rows.map((row) => [row, row])), options),
        mode,
      );
    }
    if (!mode.suggestedIndentForBufferRowsAtRows) {
      if (!canAdjustIndentation(this, buffer, mode, options)) return;
      // Plain text derives each row from its predecessor, including the
      // indentation applied earlier in this same sparse operation.
      this.withAutomaticIndentation(() =>
        this.transact(() => {
          for (const row of rows) this.autoIndentBufferRow(row, options);
        }),
      );
      const changed = buffer.getTextRevision() !== revision;
      if (changed && options.groupWithPrevious) buffer.groupLastChanges();
      return { changed, revision: buffer.getTextRevision() };
    }
    const wanted = new Set(rows);
    const isCurrent = () =>
      canAdjustIndentation(this, buffer, mode, options) &&
      buffer.getTextRevision() === revision &&
      this.getTabLength() === tabLength &&
      this.getSoftTabs() === softTabs;
    const apply = (indents) => {
      if (!indents || !isCurrent()) return;
      const valid = new Map([...indents].filter(([row]) => wanted.has(row)));
      this.withAutomaticIndentation(() =>
        this.transact(() => this.applyIndentationLevels(valid, options)),
      );
      const changed = buffer.getTextRevision() !== revision;
      if (changed && options.groupWithPrevious) buffer.groupLastChanges();
      return { changed, revision: buffer.getTextRevision() };
    };
    const plan = () => mode.suggestedIndentForBufferRowsAtRows(rows, tabLength, options);
    const planned =
      mode.publicationPending && !mode.asynchronousSyntax
        ? Promise.resolve(mode.atGrammarSettlement()).then(() => (isCurrent() ? plan() : null))
        : plan();
    return planned?.then
      ? this.trackIndentation(
          handleIndentationErrors(Promise.resolve(planned).then(apply), isCurrent),
          mode,
        )
      : apply(planned);
  }

  // Apply one revision-bound whitespace plan. In particular, never coerce a
  // missing or deferred hint to zero, and never rebuild display per row.
  applyIndentationLevels(
    indents,
    { preserveLeadingWhitespace = false, insertedIndentLengths } = {},
  ) {
    if (!indents) return false;
    const buffer = this.buffer;
    const revision = buffer.getTextRevision();
    const source = buffer.getTextSnapshot();
    const edits = [];
    const indentStrings = new Map();
    for (const [row, indent] of indents) {
      if (!Number.isInteger(row) || !Number.isFinite(indent) || indent < 0) continue;
      if (row < 0 || row >= source.lineCount) continue;
      const { start, end } = RowOperations.rowBounds(source, row);
      const endColumn = preserveLeadingWhitespace
        ? (insertedIndentLengths?.get(row) ?? 0)
        : RowOperations.leadingWhitespaceLength(source, start, end);
      if (!indentStrings.has(indent))
        indentStrings.set(
          indent,
          require("./text-editor-comment-operations").indentSource(this, indent),
        );
      const text = indentStrings.get(indent);
      if (
        endColumn !== text.length ||
        !source
          .subtext(start, start + endColumn)
          .equals(typeof text === "string" ? new PieceTree(text) : text)
      )
        edits.push({
          range: [
            [row, 0],
            [row, endColumn],
          ],
          text,
        });
    }
    return this.withAutomaticIndentation(() =>
      buffer.setTextInIndependentRanges(edits, { expectedRevision: revision }),
    );
  }

  autoDecreaseIndentForBufferRow(bufferRow, options = {}) {
    const buffer = this.buffer;
    const requestedRevision = buffer.getTextRevision();
    const languageMode = buffer.getLanguageMode();
    const tabLength = this.getTabLength(),
      softTabs = this.getSoftTabs();
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    const isCurrent = () =>
      canAdjustIndentation(this, buffer, languageMode, options) &&
      this.getTabLength() === tabLength &&
      this.getSoftTabs() === softTabs &&
      languageMode.getSyntaxRequestEpoch?.() === epoch;
    const changesLevel = (level) =>
      Number.isFinite(level) && level >= 0 && level !== this.indentationForBufferRow(bufferRow);
    if (!languageMode.suggestedIndentForEditedBufferRow) {
      return;
    }
    let indentLevel = languageMode.suggestedIndentForEditedBufferRow(
      bufferRow,
      this.getTabLength(),
    );
    if (indentLevel?.then) {
      return this.trackIndentation(
        handleIndentationErrors(
          Promise.resolve(indentLevel).then((indentLevel) => {
            if (!isCurrent() || buffer.getTextRevision() !== requestedRevision) return;
            // We have a stricter contract than `autoIndentBufferRow`: if
            // `suggestedIndentForEditedBufferRow` doesn't return a number, we
            // should ignore it. Otherwise we run the risk of dedenting something
            // that the user doesn't want dedented.
            if (changesLevel(indentLevel)) {
              const revision = buffer.getTextRevision();
              const range = this.withAutomaticIndentation(() =>
                this.setIndentationForBufferRow(bufferRow, indentLevel),
              );
              if (isCurrent() && buffer.getTextRevision() !== revision) buffer.groupLastChanges();
              return range;
            }
          }),
          isCurrent,
        ),
        languageMode,
      );
    } else {
      if (changesLevel(indentLevel))
        this.withAutomaticIndentation(() =>
          this.setIndentationForBufferRow(bufferRow, indentLevel),
        );
    }
  }

  // Called at the end of a multi-change transaction when an auto-indent action
  // was supposed to happen during that transaction. May be called multiple
  // times, but will result in a maximum of one post-transaction adjustment.
  scheduleIndentAdjustment(force = false, options = {}) {
    // Ensure that we schedule only one indent adjustment per
    // between-transaction interval. It might have already been done, in which
    // case we don't even need to try to schedule it.
    if (this.didAdjustIndent) return;

    // If we're forcing this to run, replace the existing promise, because
    // there's no guarantee that the existing promise won't bail early.
    if (this.autoIndentAtTransactionEndPromise && !force) return;

    const buffer = this.buffer;
    const languageMode = buffer.getLanguageMode();
    if (!languageMode.atTransactionEnd) return;
    if (!force && languageMode.shouldParseSynchronously?.()) return;
    if (!force && languageMode.hasPendingIndentRequests && !languageMode.hasPendingIndentRequests())
      return;
    if (!languageMode.useAsyncParsing || !languageMode.useAsyncIndent) return;

    let pending;
    const isCurrent = () =>
      this.autoIndentAtTransactionEndPromise === pending &&
      canAdjustIndentation(this, buffer, languageMode, options);
    const adjustment = handleIndentationErrors(
      Promise.resolve(languageMode.atTransactionEnd()).then(
        async ({ range, autoIndentRequests }) => {
          if (!isCurrent() || !range || this.didAdjustIndent) return;
          // When `force` is not `true`, will only try to auto-indent this
          // transaction's range if the language mode reports that one of its
          // suggested-indent methods was called during the transaction.
          if (autoIndentRequests === 0 && !force) return;

          const outcome = await this.autoIndentBufferRows(range.start.row, range.end.row, {
            isReindenting: false,
            ...(options.bypassReadOnly ? { bypassReadOnly: true } : {}),
          });
          if (!isCurrent()) return;
          if (outcome?.changed && outcome.revision === buffer.getTextRevision())
            buffer.groupLastChanges();
          if (isCurrent()) this.didAdjustIndent = true;
        },
      ),
      isCurrent,
    );
    pending = runCancellableGrammarOperation(
      this,
      languageMode,
      null,
      undefined,
      () => adjustment,
    ).finally(() => {
      if (this.autoIndentAtTransactionEndPromise === pending) {
        this.autoIndentAtTransactionEndPromise = null;
        this.didAdjustIndent = false;
      }
    });
    this.autoIndentAtTransactionEndPromise = pending;
    // Insertion callers do not await background indentation. Keep its actual
    // failure observable above without creating an unhandled rejection here.
    pending.catch(() => {});
    return pending;
  }

  toggleLineCommentForBufferRow(row) {
    return this.toggleLineCommentsForBufferRows(row, row);
  }

  toggleLineCommentsForBufferRows(start, end, options = {}) {
    if (!this.ensureWritable("toggleLineCommentsForBufferRows", options)) return;
    const languageMode = this.buffer.getLanguageMode();
    if (languageMode.asynchronousSyntax && !Object.hasOwn(options, "commentStrings")) {
      const isCurrent = this.captureTextMutationGuard(
        options,
        options.selection ? [options.selection] : null,
      );
      const epoch = languageMode.getSyntaxRequestEpoch?.();
      return runCancellableGrammarOperation(this, languageMode, null, null, () =>
        languageMode.commentStringsForPosition(new Point(start, 0)),
      )
        .then((commentStrings) => {
          if (
            isCurrent() &&
            this.buffer.getLanguageMode() === languageMode &&
            languageMode.getSyntaxRequestEpoch?.() === epoch
          )
            return this.transact(() =>
              this.toggleLineCommentsForBufferRows(start, end, { ...options, commentStrings }),
            );
        })
        .catch((error) => {
          if (error.name !== "AbortError") throw error;
        });
    }
    let { commentStartString, commentEndString } =
      (Object.hasOwn(options, "commentStrings")
        ? options.commentStrings
        : languageMode.commentStringsForPosition &&
          languageMode.commentStringsForPosition(new Point(start, 0))) || {};
    if (!commentStartString) return;
    commentStartString = commentStartString.trim();
    const comments = require("./text-editor-comment-operations");
    if (end - start + 1 >= 4096 || this.buffer.getLength() > 1048576)
      return comments.toggleComments(
        this,
        start,
        end,
        commentStartString,
        commentEndString?.trim(),
        options,
      );

    const source = this.buffer.getTextSnapshot();
    const inspect = comments.inspectRows(source, this.getTabLength());
    if (commentEndString) {
      commentEndString = commentEndString.trim();
      const first = inspect(start);
      const startDelimiterColumnRange = comments.startDelimiterColumns(
        source,
        first,
        commentStartString,
      );
      if (startDelimiterColumnRange) {
        const endDelimiterColumnRange = comments.endDelimiterColumns(source, end, commentEndString);
        if (endDelimiterColumnRange) {
          this.buffer.transact(() => {
            this.buffer.delete([
              [end, endDelimiterColumnRange[0]],
              [end, endDelimiterColumnRange[1]],
            ]);
            this.buffer.delete([
              [start, startDelimiterColumnRange[0]],
              [start, startDelimiterColumnRange[1]],
            ]);
          });
        }
      } else {
        this.buffer.transact(() => {
          const indentLength = first.contentStart - first.start;
          this.buffer.insert([start, indentLength], commentStartString + " ");
          this.buffer.insert([end, this.buffer.lineLengthForRow(end)], " " + commentEndString);

          // Prevent the cursor from selecting / passing the delimiters
          // See https://github.com/atom/atom/pull/17519
          if (options.correctSelection && options.selection) {
            const endLineLength = this.buffer.lineLengthForRow(end);
            const oldRange = options.selection.getBufferRange();
            if (oldRange.isEmpty()) {
              if (oldRange.start.column === endLineLength) {
                const endCol = endLineLength - commentEndString.length - 1;
                options.selection.setBufferRange(
                  [
                    [end, endCol],
                    [end, endCol],
                  ],
                  { autoscroll: false },
                );
              }
            } else {
              const startDelta =
                oldRange.start.column === indentLength
                  ? [0, commentStartString.length + 1]
                  : [0, 0];
              const endDelta =
                oldRange.end.column === endLineLength ? [0, -commentEndString.length - 1] : [0, 0];
              options.selection.setBufferRange(oldRange.translate(startDelta, endDelta), {
                autoscroll: false,
              });
            }
          }
        });
      }
    } else {
      const plan = comments.lineCommentPlan(this, source, commentStartString);
      const rows = [];
      for (let row = start; row <= end; row++) {
        const info = inspect(row);
        plan.include(info);
        rows.push(info);
      }

      const edits = [];
      for (let row = start; row <= end; row++) {
        const edit = plan.edit(row, rows[row - start]);
        if (edit) edits.push(edit);
      }
      this.buffer.setTextInIndependentRanges(edits);
    }
  }

  /**
   * @public
   * @status public
   *
   * Get the comment delimiters at a given buffer position.
   *
   * Lumine allows language bundles to define comment delimiters in several
   * places. For instance, a grammar author can place delimiter metadata in the
   * grammar definition file, or as scope-specific settings in the ordinary
   * config system — or a combination of the two.
   *
   * In some languages, comment delimiters vary based on position in the
   * buffer. (For instance, line comments can't always be used in JavaScript
   * JSX blocks, so block comments are much safer.) This method will look for
   * any such overrides and return what it thinks are the best delimiters to
   * use at a given point.
   *
   * Some languages don't specify all their delimiters in their configuration,
   * but this method will return all the information that it can discern.
   *
   * * `line`: If present, a `String` representing a line comment delimiter.
   *   (If `undefined`, there is no known line comment delimiter for the given
   *   buffer position.)
   * * `block`: If present, a two-item `Array` containing `Strings`
   *   representing the starting and ending block comment delimiters. (If
   *   `undefined`, there are no known block comment delimiters for the given
   *   buffer position.)
   *
   * @param {Point|Array<Number>|Object} point - A {@link Point} or point-compatible `Array`.
   * @returns {Object|null} The appropriate comment delimiters, or `null` when none are known.
   * @category Managing Syntax Scopes
   */
  getCommentDelimitersForBufferPosition(point) {
    point = Point.fromObject(point);
    const languageMode = this.buffer.getLanguageMode();
    return resolveSyntaxResult(
      languageMode.commentStringsForPosition(point),
      ({ commentStartString, commentEndString, commentDelimiters }) => {
        if (commentDelimiters) {
          return commentDelimiters;
        } else {
          // Build a delimiters object out of the other data we received. The
          // `commentStartString` and `commentEndString` settings aren't meant to
          // be comprehensive — they just tell you which delimiter(s) to use to
          // comment out a given selection — but they're better than nothing.
          if (commentStartString && commentEndString) {
            return { block: [commentStartString.trim(), commentEndString.trim()] };
          } else if (commentStartString && !commentEndString) {
            return { line: commentStartString.trim() };
          } else {
            return null;
          }
        }
      },
    );
  }

  rowRangeForParagraphAtBufferRow(bufferRow) {
    if (bufferRow < 0 || bufferRow > this.buffer.getLastRow() || this.buffer.isRowBlank(bufferRow))
      return;
    if (this.buffer.getLanguageMode().asynchronousSyntax)
      return this.getParagraphRangesForBufferRows([bufferRow]).then((ranges) => ranges?.[0]);

    const languageMode = this.buffer.getLanguageMode();
    const isCommented = languageMode.isRowCommented(bufferRow);

    let startRow = bufferRow;
    while (startRow > 0) {
      if (this.buffer.isRowBlank(startRow - 1)) break;
      if (languageMode.isRowCommented(startRow - 1) !== isCommented) break;
      startRow--;
    }

    let endRow = bufferRow;
    const rowCount = this.getLineCount();
    while (endRow + 1 < rowCount) {
      if (this.buffer.isRowBlank(endRow + 1)) break;
      if (languageMode.isRowCommented(endRow + 1) !== isCommented) break;
      endRow++;
    }

    return new Range(
      new Point(startRow, 0),
      new Point(endRow, this.buffer.lineLengthForRow(endRow)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Find paragraph ranges for several rows against one syntax revision.
   * @param {Array<Number>} rows - Buffer rows; blank rows produce null entries.
   * @param {Object} [options] - Optional abort signal.
   * @returns {Promise<Array<Range|null>|null>} Null when invalidated.
   */
  async getParagraphRangesForBufferRows(rows, { signal } = {}) {
    if (!rows.length) return [];
    const ranges = [];
    const result = await this.analyzeSyntax(
      require.resolve("./syntax-analysis-operations"),
      "paragraphs",
      { rows },
      {
        signal,
        onChunk: (packet) => {
          for (const range of packet) ranges.push(range && Range.fromObject(range));
        },
      },
    );
    if (!result) return null;
    if (result.count !== ranges.length) throw new Error("Incomplete paragraph range stream");
    return ranges;
  }
};

// Capture the implementation once so later prototype spies or subclass
// overrides do not inherit the geometry-preserving replacement fast path.
const standardRatioForCharacter = module.exports.prototype.ratioForCharacter;

function canAdjustIndentation(editor, buffer, languageMode, options) {
  return (
    !editor.isDestroyed() &&
    (options?.bypassReadOnly || !editor.isReadOnly()) &&
    editor.buffer === buffer &&
    !buffer.isDestroyed() &&
    buffer.getLanguageMode() === languageMode &&
    !languageMode.destroyed
  );
}

function handleIndentationErrors(promise, isCurrent) {
  const adjustment = promise.catch((error) => {
    if (!isCurrent()) return;
    console.error("Failed to adjust editor indentation", error);
    throw error;
  });
  adjustment.catch(() => {});
  return adjustment;
}

// Drops the `doomed` members from `array` in place, keeping the survivors in
// order. In place is the requirement rather than the optimization: packages
// read `selections` and `cursors` directly and keep the array they were handed,
// so these two may be emptied and refilled but never replaced.
function compactInPlace(array, doomed) {
  let write = 0;
  for (let read = 0; read < array.length; read++) {
    const element = array[read];
    if (!doomed.has(element)) array[write++] = element;
  }
  array.length = write;
}

function isNonNegativeFiniteNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function normalizeMaxColumns(value) {
  if (value !== Infinity && !isNonNegativeFiniteNumber(value))
    throw new RangeError("maxColumns must be a non-negative number");
  return Math.floor(value);
}

function normalizeSerializedPoint(point) {
  if (typeof point?.serialize === "function") point = point.serialize();
  if (!Array.isArray(point) || point.length !== 2) return null;
  if (!point.every((value) => Number.isInteger(value) && value >= 0)) return null;
  return point.slice();
}

function normalizeSerializedRange(range) {
  if (typeof range?.serialize === "function") range = range.serialize();
  if (!Array.isArray(range) || range.length !== 2) return null;
  const start = normalizeSerializedPoint(range[0]);
  const end = normalizeSerializedPoint(range[1]);
  return start && end ? [start, end] : null;
}

function normalizeSerializedScrollAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  if (anchor.type === "bottom" && isNonNegativeFiniteNumber(anchor.bottomOffset)) {
    return { type: "bottom", bottomOffset: anchor.bottomOffset };
  }
  if (anchor.type === "row" && Number.isFinite(anchor.offset)) {
    const bufferPosition = normalizeSerializedPoint(anchor.bufferPosition);
    if (bufferPosition) {
      const { offset, preserveScrollExtent, rowEdge } = anchor;
      return {
        type: "row",
        bufferPosition,
        offset,
        ...(rowEdge === "text-start" || rowEdge === "text-end" ? { rowEdge } : {}),
        ...(preserveScrollExtent === true ? { preserveScrollExtent } : {}),
      };
    }
  }
  return null;
}

// Normalizes the `zone` autoscroll option to a pair of percentages, so the
// component never has to ask what shape it was given. A lone number is a band of
// zero height: the one spot the range is pinned to. The pair is deliberately not
// reordered — which end comes first is what distinguishes the least possible
// scroll from the greatest.
function normalizeScrollZone(zone) {
  const bounds = Array.isArray(zone) ? Array.from(zone) : [zone];
  if (bounds.length < 1 || bounds.length > 2 || !bounds.every(Number.isFinite)) {
    throw new TypeError(
      `Invalid autoscroll zone: ${JSON.stringify(
        zone,
      )} must be a percentage or a pair of percentages`,
    );
  }
  const [afterLeavingTop, afterLeavingBottom = afterLeavingTop] = bounds.map((bound) =>
    Math.min(100, Math.max(0, bound)),
  );
  return [afterLeavingTop, afterLeavingBottom];
}

class ChangeEvent {
  constructor({ oldRange, newRange, origin = "edit" }) {
    this.oldRange = oldRange;
    this.newRange = newRange;
    this.origin = origin;
  }

  get start() {
    return this.newRange.start;
  }

  get oldExtent() {
    return this.oldRange.getExtent();
  }

  get newExtent() {
    return this.newRange.getExtent();
  }
}
