const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

/**
 * @public
 * @status extended
 *
 * Observe editor viewports across tabs and windows. A reveal publishes the
 * measured viewport immediately. Scrolling publishes local updates immediately
 * and a settled buffer range after the last movement.
 */
module.exports = class EditorViewport {
  /**
   * @public
   * @status public
   *
   * Configure how the observer measures and reports editor viewports.
   * @param {Object} [options] - Viewport observation settings.
   * @param {Number} [options.margin=50] - Extra buffer rows on either side.
   * @param {Number} [options.delay=150] - Milliseconds to wait after scrolling.
   * @param {Boolean} [options.horizontal=false] - Track horizontal scrolling too.
   * @param {Boolean} [options.layout=false] - Track folds, wrapping and geometry.
   * @param {Boolean} [options.deferInitial=false] - Report an already visible view in a microtask.
   * @param {Function} [options.isEnabled] - Whether to report this editor.
   */
  constructor({
    margin = 50,
    delay = 150,
    horizontal = false,
    layout = false,
    deferInitial = false,
    isEnabled = () => true,
  } = {}) {
    this.margin = margin;
    this.delay = delay;
    this.horizontal = horizontal;
    this.layout = layout;
    this.deferInitial = deferInitial;
    this.isEnabled = isEnabled;
    this.emitter = new Emitter();
    this.states = new Map();
    this.disposed = false;
  }

  /**
   * @public
   * @status public
   *
   * Subscribe to the visible buffer range on reveal and after scrolling settles.
   * @param {Function} callback - Receives `{ editor, range }` with inclusive buffer rows.
   * @returns {Disposable} A subscription to settled updates.
   */
  onDidBecomeStale(callback) {
    return this.emitter.on("stale", callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe to viewport changes as they happen.
   * @param {Function} callback - Receives `{ editor }` for immediate local updates.
   * @returns {Disposable} A subscription to viewport changes.
   */
  onDidChangeViewport(callback) {
    return this.emitter.on("viewport", callback);
  }

  /**
   * @public
   * @status public
   *
   * Start tracking a non-mini editor until it is destroyed or unwatched.
   * @param {TextEditor} editor - The editor to observe.
   * @param {Function} [onDestroy] - Called after removing a destroyed editor.
   */
  watchEditor(editor, onDestroy) {
    if (this.disposed || this.states.has(editor) || editor.isMini() || editor.isDestroyed()) return;
    const element = editor.getElement();
    const state = {
      editor,
      subscriptions: new CompositeDisposable(),
      binding: null,
      ownerWindow: null,
      visible: null,
      bufferChanging: false,
      timer: null,
      pending: null,
    };
    this.states.set(editor, state);
    try {
      state.subscriptions.add(
        editor.onDidDestroy(() => {
          if (this.states.get(editor) !== state) return;
          try {
            this.unwatchEditor(editor);
          } finally {
            onDestroy?.(editor);
          }
        }),
        element.onDidAttach(() => this.bindEditorWindow(state)),
        element.onDidDetach(() => this.releaseEditorWindow(state)),
      );
      this.observeEditor(state);
      this.bindEditorWindow(state);
    } catch (error) {
      if (this.states.get(editor) === state) this.unwatchEditor(editor);
      throw error;
    }
  }

  // The buffer has already debounced typing. Consumers that also own a
  // document fetch can instead suppress range requests during an edit.
  observeEditor(state) {
    state.subscriptions.add(state.editor.onDidStopChanging(() => this.emitStale(state)));
  }

  bindEditorWindow(state) {
    if (this.states.get(state.editor) !== state) return;
    const element = state.editor.getElement();
    const ownerWindow = element.ownerDocument.defaultView;
    if (!element.isConnected || !ownerWindow) {
      this.releaseEditorWindow(state);
      return;
    }
    if (state.ownerWindow === ownerWindow) return;
    if (state.binding) this.releaseEditorWindow(state);
    // The same element can return to the same window. Its previous callbacks
    // belong to the old attachment even when the window identity matches.
    const binding = new CompositeDisposable();
    state.binding = binding;
    state.ownerWindow = ownerWindow;
    const changed = (reason) => {
      if (state.binding === binding && state.visible) this.viewportChanged(state, reason);
    };
    const scroll = () => changed("scroll");
    let visibilityReported = false;
    const visibility = (visible) => {
      visibilityReported = true;
      if (state.binding !== binding || state.visible === visible) return;
      const initial = state.visible === null;
      state.visible = visible;
      if (visible) this.viewportChanged(state, initial ? "initial" : "reveal");
      else this.clearTimer(state);
    };
    binding.add(element.onDidChangeScrollTop(scroll), element.onDidChangeVisibility(visibility));
    if (this.horizontal) binding.add(element.onDidChangeScrollLeft(scroll));
    if (this.layout) {
      binding.add(
        // A reveal publishes its geometry before the visibility event.
        element.onDidChangeScrollGeometry(() => changed("layout")),
        state.editor.onDidChange((changes) => {
          if (Array.isArray(changes) && changes.every((change) => change.origin === "highlight"))
            return;
          changed("layout");
        }),
      );
    }
    // The renderer can finish revealing before the element emits did-attach.
    if (this.deferInitial) {
      queueMicrotask(() => {
        if (state.binding === binding && !visibilityReported) visibility(element.isVisible());
      });
    } else visibility(element.isVisible());
  }

  releaseEditorWindow(state) {
    const binding = state.binding;
    state.binding = null;
    state.visible = false;
    this.clearTimer(state);
    state.ownerWindow = null;
    binding?.dispose();
  }

  viewportChanged(state, reason) {
    const { editor, binding } = state;
    if (this.emitter.listenerCountForEventName("viewport") > 0) {
      if (editor.isDestroyed() || !this.isEnabled(editor)) return;
      this.emitter.emit("viewport", { editor });
    }
    if (state.binding !== binding) return;
    if (reason === "initial" || reason === "reveal") this.emitStale(state);
    else this.scheduleEmit(state);
  }

  clearTimer(state) {
    state.pending = null;
    if (state.timer != null) state.ownerWindow.clearTimeout(state.timer);
    state.timer = null;
  }

  scheduleEmit(state, { ifChanged = false, whileChanging = false } = {}) {
    if (
      !state.visible ||
      (state.bufferChanging && !whileChanging) ||
      state.editor.isDestroyed() ||
      !this.isEnabled(state.editor)
    )
      return;
    // Geometry and scrolling can describe the same frame. Keep the stronger
    // notification and replace the old timer, including its callback identity.
    const pending = {
      ifChanged: ifChanged && state.pending?.ifChanged !== false,
      whileChanging: whileChanging || state.pending?.whileChanging === true,
    };
    this.clearTimer(state);
    state.pending = pending;
    state.timer = state.ownerWindow.setTimeout(() => {
      if (state.pending !== pending) return;
      state.pending = null;
      state.timer = null;
      this.emitStale(state, pending);
    }, this.delay);
  }

  emitStale(state, { ifChanged = false, whileChanging = false } = {}) {
    const { editor, binding } = state;
    if (!state.visible || editor.isDestroyed() || (state.bufferChanging && !whileChanging)) return;
    this.clearTimer(state);
    if (!this.isEnabled(editor)) return;
    const range = editor.getVisibleBufferRowRange({ margin: this.margin });
    if (state.binding !== binding || !state.visible) return;
    if (ifChanged && range[0] === state.range?.[0] && range[1] === state.range?.[1]) return;
    state.range = range;
    this.emitter.emit("stale", { editor, range });
  }

  /**
   * @public
   * @status public
   *
   * Measure the visible buffer rows with the requested margin.
   * @param {TextEditor} editor - The editor to measure.
   * @param {Number} [margin] - Override the configured buffer row margin.
   * @returns {Array<Number>} The first and last buffer row, or `[0, 0]` when disabled.
   */
  rangeForEditor(editor, margin = this.margin) {
    return this.isEnabled(editor) ? editor.getVisibleBufferRowRange({ margin }) : [0, 0];
  }

  /**
   * @public
   * @status public
   *
   * Measure the buffer range only while the watched editor is visible.
   * @param {TextEditor} editor - The watched editor to measure.
   * @returns {Array<Number>|null} A padded range, or `null` while the view is hidden.
   */
  visibleRangeForEditor(editor) {
    return this.states.get(editor)?.visible ? this.rangeForEditor(editor) : null;
  }

  /**
   * @public
   * @status public
   *
   * Stop tracking an editor and cancel any pending notification.
   * @param {TextEditor} editor - The editor to release.
   */
  unwatchEditor(editor) {
    const state = this.states.get(editor);
    if (!state) return;
    this.states.delete(editor);
    try {
      this.releaseEditorWindow(state);
    } finally {
      state.subscriptions.dispose();
    }
  }

  /**
   * @public
   * @status public
   *
   * Release all tracked editors and subscriptions.
   */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const cleanup = Array.from(this.states.keys(), (editor) => () => this.unwatchEditor(editor));
    cleanup.push(() => this.emitter.dispose());
    completeCleanup(cleanup, "Failed to dispose editor viewport subscriptions");
  }
};
