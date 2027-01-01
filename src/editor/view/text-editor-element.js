const { Disposable, Emitter } = require("@lumine-code/event-kit");
const Range = require("../../text/range");
const TextEditorComponent = require("./text-editor-component");

/**
 * @public
 * @status essential
 *
 * The custom DOM element displaying a {@link TextEditor}.
 * Retrieve it with {@link TextEditor#getElement} and access its model with {@link #getModel}.
 */
class TextEditorElement extends HTMLElement {
  initialize(component) {
    this.component = component;
    return this;
  }

  constructor() {
    super();
    this.emitter = new Emitter();
    this.initialText = this.textContent;
    // Deliberately no `tabIndex` here: a custom element constructor may not add
    // attributes, and assigning one fails silently rather than loudly. Chromium
    // reports an uncaught NotSupportedError and `createElement` hands back a bare
    // HTMLUnknownElement with none of this class on it, so every editor would
    // break somewhere downstream instead of at the call site. The component reads
    // any author-set value in its constructor, then sets its own in `buildShell`.
    this.addEventListener("focus", (event) => this.component?.didFocus(event));
    this.addEventListener("blur", (event) => this.component?.didBlur(event));
  }

  connectedCallback() {
    this.getComponent().didAttach();
    this.emitter.emit("did-attach");
  }

  disconnectedCallback() {
    this.emitter.emit("did-detach");
    // A destroyed model has already released its component. Detaching must
    // never create a replacement model through the lazy public accessor.
    this.component?.didDetach();
  }

  connectedMoveCallback() {
    this.component?.didMove();
  }

  static get observedAttributes() {
    return [
      "mini",
      "placeholder-text",
      "gutter-hidden",
      "readonly",
      "data-pane-layout-inactive",
      "data-scrollbar-layout",
      "data-scrollbar-kind",
      "data-scrollbar",
    ];
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (this.component) {
      switch (name) {
        case "data-pane-layout-inactive":
          if (!this.component.attached || oldValue === newValue) break;
          if (newValue != null) {
            this.component.didHide();
          } else if (this.hasAttribute("data-active-pane-item")) {
            // The covered frame can still deliver a clipped intersection
            // after the reveal resize. Retire that observer so only a new
            // sample can suspend this activation, including offscreen tabs.
            this.component.intersectionObserver.disconnect();
            this.component.observeVisibility();
            // The retained box may have exactly the same dimensions. Request
            // a pre-paint update even when focus stays in another pane.
            this.component.resizeObserver.unobserve(this);
            this.component.resizeObserver.observe(this);
          }
          break;
        case "data-scrollbar-layout":
        case "data-scrollbar-kind":
        case "data-scrollbar":
          this.component.updateSync();
          break;
        case "mini":
          this.getModel().update({ mini: newValue != null });
          break;
        case "placeholder-text":
          this.getModel().update({ placeholderText: newValue });
          break;
        case "gutter-hidden":
          this.getModel().update({ lineNumberGutterVisible: newValue == null });
          break;
        case "readonly":
          this.getModel().update({ readOnly: newValue != null });
          break;
      }
    }
  }

  /**
   * @category Rendering
   */

  /**
   * @public
   * @status extended
   *
   * Get a promise that resolves the next time the element's DOM
   * is updated in any way.
   *
   * This can be useful when you've made a change to the model and need to
   * be sure this change has been flushed to the DOM.
   *
   * @returns {Promise}
   */
  getNextUpdatePromise() {
    return this.getComponent().getNextUpdatePromise();
  }

  /**
   * @public
   * @status essential
   *
   * Get the text editor model displayed by this element, creating it on first access.
   *
   * @returns {TextEditor} The displayed editor.
   * @category Model
   */

  getModel() {
    return this.getComponent().props.model;
  }

  // Menu preparation can query a saved target after its editor has been
  // destroyed but before the pane removes the element.
  getModelIfCreated() {
    return this.component?.props.model;
  }

  copySelectedText() {
    return this.getComponent().copySelectedText();
  }

  copyOnlySelectedText() {
    return this.getComponent().copyOnlySelectedText();
  }

  cutSelectedText() {
    return this.getComponent().cutSelectedText();
  }

  pasteText(options, commandEvent) {
    return this.getComponent().pasteText(options, commandEvent);
  }

  setModel(model) {
    this.getComponent().update({ model });
    this.updateModelFromAttributes();
  }

  updateModelFromAttributes() {
    const props = { mini: this.hasAttribute("mini") };
    if (this.hasAttribute("placeholder-text"))
      props.placeholderText = this.getAttribute("placeholder-text");
    if (this.hasAttribute("gutter-hidden")) props.lineNumberGutterVisible = false;

    this.getModel().update(props);
    if (this.initialText) this.getModel().setText(this.initialText);
  }

  onDidAttach(callback) {
    return this.emitter.on("did-attach", callback);
  }

  onDidDetach(callback) {
    return this.emitter.on("did-detach", callback);
  }

  measureDimensions() {
    this.getComponent().measureDimensions();
  }

  setWidth(width) {
    this.style.width = this.getComponent().getGutterContainerWidth() + width + "px";
  }

  getWidth() {
    return this.getComponent().getScrollContainerWidth();
  }

  setHeight(height) {
    this.style.height = height + "px";
  }

  getHeight() {
    return this.getComponent().getScrollContainerHeight();
  }

  onDidChangeScrollLeft(callback) {
    return this.emitter.on("did-change-scroll-left", callback);
  }

  onDidChangeScrollTop(callback) {
    return this.emitter.on("did-change-scroll-top", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Update width-dependent block content after the editor lays out its
   * lines and before it measures block heights. Patch existing items
   * synchronously without changing the buffer or forcing an editor update.
   * @param {Function} callback - Called once per width remeasurement pass.
   * @returns {Disposable} Subscription to block layout changes.
   */
  onWillMeasureBlockDecorations(callback) {
    return this.emitter.on("will-measure-block-decorations", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Run after the editor positions visible lines, including scroll frames that
   * reuse existing lines. Hidden views and cursor blinks alone skip this event.
   * Update overlays synchronously without changing the model or forcing layout.
   * @param {Function} callback - Receives a frozen snapshot with inclusive
   *   `firstScreenRow` and `lastScreenRow`, and pixel offsets `scrollTop` and `scrollLeft`.
   * @returns {Disposable} Subscription to visible line layout.
   */
  onDidLayoutVisibleLines(callback) {
    return this.emitter.on("did-layout-visible-lines", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Observe changes to logical scroll extents, viewport size, track lengths or row geometry.
   * Ordinary scroll-position changes do not emit this event.
   * @param {Function} callback - Receives the changed geometry snapshot.
   * @returns {Disposable} Subscription to geometry changes.
   */
  onDidChangeScrollGeometry(callback) {
    return this.emitter.on("did-change-scroll-geometry", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Render an attached, offscreen, read-only auto-height example ahead of
   * its first reveal. Call during idle time. Visibility and focus stay unchanged.
   * Normal offscreen sizing resumes after the next reveal or detach.
   * @returns {Boolean} Whether preparation started.
   */
  prepareOffscreenLines() {
    return this.component?.prepareOffscreenLines() ?? false;
  }

  /**
   * @public
   * @status extended
   *
   * Returns the renderer's current viewport visibility without measuring layout.
   * @returns {Boolean}
   */
  isVisible() {
    return this.component?.visible === true;
  }

  /**
   * @public
   * @status extended
   *
   * Observe when this editor is shown or hidden.
   * @param {Function} callback - Receives the current visibility as a Boolean.
   * @returns {Disposable}
   */
  onDidChangeVisibility(callback) {
    return this.emitter.on("did-change-visibility", callback);
  }

  onDidStartScrollAnimation(callback) {
    return this.emitter.on("did-start-scroll-animation", callback);
  }

  onDidEndScrollAnimation(callback) {
    return this.emitter.on("did-end-scroll-animation", callback);
  }

  // Deprecated: get the width of an `x` character displayed in this element.
  //
  // Returns a `Number` of pixels.
  getDefaultCharacterWidth() {
    return this.getComponent().getBaseCharacterWidth();
  }

  /**
   * @public
   * @status extended
   *
   * Get the width of an `x` character displayed in this element.
   *
   * @returns {Number} of pixels.
   */
  getBaseCharacterWidth() {
    return this.getComponent().getBaseCharacterWidth();
  }

  getMaxScrollTop() {
    return this.getComponent().getMaxScrollTop();
  }

  getScrollHeight() {
    return this.getComponent().getScrollHeight();
  }

  getScrollWidth() {
    return this.getComponent().getScrollWidth();
  }

  getVerticalScrollbarWidth() {
    return this.getComponent().getVerticalScrollbarWidth();
  }

  getHorizontalScrollbarHeight() {
    return this.getComponent().getHorizontalScrollbarHeight();
  }

  getScrollTop() {
    return this.getComponent().getScrollTop();
  }

  /**
   * @public
   * @status extended
   *
   * Bind an empty positioning layer to the vertical motion of the rendered
   * lines. Place children relative to this layer's top, including mounted
   * rows outside the viewport. The editor owns its transform and height.
   * Read {@link #getVerticalScrollLayerLayout} after the lines are laid out.
   * Clip the layer to the editor in its parent. Dispose before removing it.
   * @param {HTMLElement} layer
   * @returns {Disposable}
   * @category Scrolling
   */
  bindVerticalScrollLayer(layer) {
    this.verticalScrollLayers ??= new Set();
    if (this.verticalScrollLayers.has(layer)) throw new Error("Scroll layer already bound");
    this.verticalScrollLayers.add(layer);
    this.component?.nativeScroll?.addLayer(layer);
    return new Disposable(() => {
      this.verticalScrollLayers.delete(layer);
      this.component?.nativeScroll?.removeLayer(layer);
    });
  }

  /**
   * @public
   * @status extended
   *
   * Get the geometry of a layer bound by {@link #bindVerticalScrollLayer}.
   * Read it in {@link #onDidLayoutVisibleLines} to use the mounted rows of
   * that frame. Subtract `origin` from the row's document pixel position to
   * place a child. The origin can change as the editor moves through a file.
   * For an unbound viewport overlay use `renderedScrollTop` and
   * `renderedScrollLeft`. Both offsets follow the displayed device pixels,
   * including the last sample when the animation ends.
   *
   * @returns {Object|null} Frozen snapshot with inclusive `firstScreenRow` and
   *   `lastScreenRow`, the rendered offsets, pixel `origin` and `animated`
   *   indicating whether the layer currently follows Chromium's vertical
   *   scroll timeline. Returns null without a visible, mounted layout.
   * @category Scrolling
   */
  getVerticalScrollLayerLayout() {
    const view = this.component;
    const scroll = view?.nativeScroll;
    if (
      !view?.visible ||
      !view.attached ||
      view.mountedTileStartRow == null ||
      view.mountedTileEndRow == null ||
      view.mountedTileEndRow <= view.mountedTileStartRow
    )
      return null;
    return Object.freeze({
      firstScreenRow: view.mountedTileStartRow,
      lastScreenRow: view.mountedTileEndRow - 1,
      renderedScrollTop: view.renderedScrollTop,
      renderedScrollLeft: view.renderedScrollLeft,
      origin: scroll?.origin ?? view.renderedScrollTop,
      animated: Boolean(scroll?.sharedBand || (scroll?.verticalActive && scroll.frames)),
    });
  }

  setScrollTop(scrollTop) {
    const component = this.getComponent();
    if (scrollTop != null && !Number.isNaN(scrollTop))
      component.takeOverScroll({ verticalOnly: true });
    component.setScrollTop(scrollTop);
    component.scheduleUpdate();
  }

  getScrollBottom() {
    return this.getComponent().getScrollBottom();
  }

  setScrollBottom(scrollBottom) {
    const component = this.getComponent();
    const request = scrollBottom !== undefined && !Number.isNaN(scrollBottom);
    if (request) component.takeOverScroll({ verticalOnly: true });
    const changed = component.setScrollBottom(scrollBottom);
    if (changed || (request && component.nativeScroll)) component.scheduleUpdate();
    return changed;
  }

  getScrollLeft() {
    return this.getComponent().getScrollLeft();
  }

  setScrollLeft(scrollLeft) {
    const component = this.getComponent();
    if (scrollLeft != null && !Number.isNaN(scrollLeft)) {
      component.pendingScrollLeftColumn = null;
      component.nativeScroll?.overrideAxis(true);
    }
    component.setScrollLeft(scrollLeft);
    component.scheduleUpdate();
  }

  getScrollRight() {
    return this.getComponent().getScrollRight();
  }

  setScrollRight(scrollRight) {
    const component = this.getComponent();
    const request = scrollRight !== undefined && !Number.isNaN(scrollRight);
    if (request) {
      component.pendingScrollLeftColumn = null;
      component.nativeScroll?.overrideAxis(true);
    }
    const changed = component.setScrollRight(scrollRight);
    if (changed || (request && component.nativeScroll)) component.scheduleUpdate();
    return changed;
  }

  /**
   * @category Scrolling
   */

  /**
   * @public
   * @status extended
   *
   * Link two editor viewports in logical pixels. The pane receiving native
   * input drives both sets of Chromium animations while the gesture is live.
   * @param {TextEditorElement} other - A second, initialized editor element.
   * @param {Object} [options] - Scroll axes.
   * @param {Boolean} [options.horizontal=true] - Also synchronize horizontal offsets.
   * @param {Function} [options.isEnabled] - Return false while replacing or aligning the two documents.
   * @returns {Object} A link with syncFrom(element) and dispose() methods.
   */
  linkScroll(other, { horizontal = true, isEnabled } = {}) {
    if (other === this || !this.getModelIfCreated() || !other.getModelIfCreated()) {
      throw new Error("Scroll linking requires two distinct editor views");
    }
    if (this.scrollLink || other.scrollLink) throw new Error("Editor already has a scroll link");
    const EditorScrollLink = require("./scrolling/editor-scroll-link");
    return new EditorScrollLink(this, other, horizontal, isEnabled);
  }

  /**
   * @public
   * @status extended
   *
   * Copy selected pixel offsets from another editor and render changed axes
   * together in this frame. Call from scroll listeners on either editor.
   * Echoes from the follower are ignored. Further changes from the same
   * source during notification join the pending update.
   * @param {TextEditorElement} source - The editor to follow.
   * @param {Object} [options] - Axes and lifetime of the scroll link.
   * @param {Boolean} [options.vertical=true] - Copy the vertical offset first.
   * @param {Boolean} [options.horizontal=false] - Copy the horizontal offset.
   * @param {AbortSignal} [options.signal] - Abort to skip remaining axes and rendering.
   */
  syncScrollFrom(source, { vertical = true, horizontal = false, signal } = {}) {
    if (source === this || signal?.aborted || source.scrollSync?.source === this) return;
    const pending = this.scrollSync;
    if (pending) {
      if (pending.source === source && pending.signal === signal) {
        pending.vertical ||= vertical;
        pending.horizontal ||= horizontal;
      }
      return;
    }

    // Never create a replacement model for a view that lost its editor.
    const from = source.component;
    const to = this.component;
    if (!from || !to) return;
    const leader = from.props.model;
    const follower = to.props.model;
    const current = () =>
      !signal?.aborted &&
      source.component === from &&
      this.component === to &&
      from.props.model === leader &&
      to.props.model === follower &&
      !leader.isDestroyed() &&
      !follower.isDestroyed();

    const request = (this.scrollSync = { source, signal, vertical, horizontal });
    try {
      let movedTop = false;
      let movedLeft = false;
      while ((request.vertical || request.horizontal) && current()) {
        if (request.vertical) {
          request.vertical = false;
          const top = from.getScrollTop();
          if (!current()) return;
          const independentX =
            this.scrollLink?.other(this) === source && !this.scrollLink.both.horizontal;
          movedTop =
            (independentX ? to.scrollAnimator.followScrollTop(top) : to.setScrollTop(top)) ||
            movedTop;
        }
        if (request.horizontal && current()) {
          request.horizontal = false;
          const left = from.getScrollLeft();
          if (!current()) return;
          movedLeft = to.setScrollLeft(left) || movedLeft;
        }
        if (!request.vertical && !request.horizontal && (movedTop || movedLeft) && current()) {
          to.updateScrollAnimationFrame({ vertical: movedTop, horizontal: movedLeft });
          movedTop = movedLeft = false;
        }
      }
    } finally {
      this.scrollSync = null;
    }
  }

  /**
   * @public
   * @status essential
   *
   * Scrolls the editor to the top.
   */
  scrollToTop() {
    this.setScrollTop(0);
  }

  /**
   * @public
   * @status essential
   *
   * Scrolls the editor to the bottom.
   */
  scrollToBottom() {
    this.setScrollTop(Infinity);
  }

  hasFocus() {
    return this.getComponent().focused;
  }

  /**
   * @public
   * @status extended
   *
   * Return the element that receives keyboard input for this editor.
   * Use it to associate an accessible popup with the focused control.
   * @returns {HTMLInputElement}
   */
  getInputElement() {
    return this.getComponent().getHiddenInput();
  }

  /**
   * @category Coordinates
   */

  /**
   * @public
   * @status extended
   *
   * Converts a buffer position to a pixel position.
   *
   *
   * Be aware that calling this method with a column that does not translate
   * to column 0 on screen could cause a synchronous DOM update in order to
   * measure the requested horizontal pixel position if it isn't already
   * cached.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - A {@link Point}-like object that represents a buffer position.
   * @returns {Object} with two values: `top` and `left`, representing the pixel position.
   */
  pixelPositionForBufferPosition(bufferPosition) {
    const screenPosition = this.getModel().screenPositionForBufferPosition(bufferPosition);
    return this.getComponent().pixelPositionForScreenPosition(screenPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Converts a screen position to a pixel position.
   *
   *
   * Be aware that calling this method with a non-zero column value could
   * cause a synchronous DOM update in order to measure the requested
   * horizontal pixel position if it isn't already cached.
   *
   * @param {Point|Array<Number>|Object} screenPosition - A {@link Point}-like object that represents a screen position.
   * @returns {Object} with two values: `top` and `left`, representing the pixel position.
   */
  pixelPositionForScreenPosition(screenPosition) {
    screenPosition = this.getModel().clipScreenPosition(screenPosition);
    return this.getComponent().pixelPositionForScreenPosition(screenPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Get the vertical pixel offset before block decorations on a screen row.
   * The row may be unrendered or the boundary immediately after the last row.
   * Geometry uses the current measured line and block heights, without forcing
   * a document-wide layout scan. With `viewport`, the offset is relative to the
   * scroll viewport and may be negative; render coordinate origins are internal.
   * @param {Number} row - A non-negative screen-row index or end boundary.
   * @param {Object} [options]
   * @param {Boolean} [options.viewport=false] - Subtract the logical vertical scroll offset.
   * @returns {Number} Vertical pixel offset before this row's blocks.
   */
  pixelPositionBeforeBlocksForScreenRow(row, { viewport = false } = {}) {
    if (!Number.isSafeInteger(row) || row < 0)
      throw new RangeError("A screen row must be a non-negative integer");
    const component = this.getComponent();
    const top = component.pixelPositionBeforeBlocksForRow(row);
    return viewport ? top - component.getScrollTop() : top;
  }

  /**
   * @public
   * @status extended
   *
   * Get the vertical pixel offset of a screen row's text, after its block decorations.
   * Uses measured vertical geometry without requesting horizontal measurement or rendering.
   * @param {Number} row - A non-negative screen-row index or end boundary.
   * @param {Object} [options]
   * @param {Boolean} [options.viewport=false] - Subtract the logical vertical scroll offset.
   * @returns {Number} Vertical pixel offset after this row's blocks.
   */
  pixelPositionAfterBlocksForScreenRow(row, { viewport = false } = {}) {
    if (!Number.isSafeInteger(row) || row < 0)
      throw new RangeError("A screen row must be a non-negative integer");
    const component = this.getComponent();
    const top = component.pixelPositionAfterBlocksForRow(row);
    return viewport ? top - component.getScrollTop() : top;
  }

  /**
   * @public
   * @status experimental
   *
   * Resolve a pointer against rendered text, counting spaces beyond line ends.
   * @param {MouseEvent} event - Pointer in this element's window.
   * @returns {Object} Screen row and column, including virtual space.
   */
  screenPositionForColumnSelection(event) {
    const component = this.getComponent();
    const pixel = component.pixelPositionForMouseEvent(event);
    const { row, column } = component.screenPositionForPixelPosition(pixel, {
      atomicSoftTabs: false,
    });
    const editor = this.getModel();
    const length = editor.lineLengthForScreenRow(row);
    const width = editor.getDefaultCharWidth();
    if (column < length || !width) return { row, column };
    const left =
      component.pixelLeftForRowAndColumn(row, length) ??
      component.pixelPositionForScreenPosition({ row, column: length }).left ??
      length * width;
    return { row, column: length + Math.max(0, Math.round((pixel.left - left) / width)) };
  }

  /**
   * @public
   * @status experimental
   *
   * Publish pending native motion before resolving the drag pointer. Edge
   * scrolling waits for an explicit wheel or animated movement to finish.
   * @param {MouseEvent} event - Most recent drag event.
   * @param {Function} update - Receives whether the viewport moved, unless another input or editor took over.
   * @param {Object} [options]
   * @param {Boolean} [options.autoscroll=true] - Set to false on release to resolve without an edge step.
   * @param {Number} [options.elapsed] - Milliseconds since the previous edge frame.
   * @returns {Boolean} Whether another scroll frame is needed.
   */
  updateDragScroll(event, update, { autoscroll = true, elapsed } = {}) {
    const component = this.getComponent();
    const { model } = component.props;
    const owner = component.window;
    const current = () =>
      this.component === component &&
      component.props.model === model &&
      component.window === owner &&
      component.attached &&
      component.visible &&
      !model.isDestroyed();
    // Both the native publication and a drag step notify observers
    // synchronously. A replacement editor owns its own selection and paint.
    const pending = component.nativeScroll?.onScroll();
    if (pending === false || !current()) return false;
    const driven =
      pending || component.nativeScroll?.active || component.scrollAnimator.isAnimating();
    const moved = autoscroll && !driven && component.autoscrollOnMouseDrag(event, false, elapsed);
    if (!current()) return false;
    update(Boolean(pending || moved));
    if (moved && current()) component.updateSync();
    return Boolean(autoscroll && (moved || driven) && current());
  }

  screenPositionForPixelPosition(pixelPosition) {
    return this.getComponent().screenPositionForPixelPosition(pixelPosition);
  }

  pixelRectForScreenRange(range) {
    range = Range.fromObject(range);

    const start = this.pixelPositionForScreenPosition(range.start);
    const end = this.pixelPositionForScreenPosition(range.end);
    const lineHeight = this.getComponent().getLineHeight();

    return {
      top: start.top,
      left: start.left,
      height: end.top + lineHeight - start.top,
      width: end.left - start.left,
    };
  }

  pixelRangeForScreenRange(range) {
    range = Range.fromObject(range);
    return {
      start: this.pixelPositionForScreenPosition(range.start),
      end: this.pixelPositionForScreenPosition(range.end),
    };
  }

  getComponent() {
    if (!this.component) {
      this.component = new TextEditorComponent({
        element: this,
        mini: this.hasAttribute("mini"),
        updatedSynchronously: this.updatedSynchronously,
        readOnly: this.hasAttribute("readonly"),
      });
      this.updateModelFromAttributes();
    }

    return this.component;
  }

  setUpdatedSynchronously(updatedSynchronously) {
    this.updatedSynchronously = updatedSynchronously;
    if (this.component) this.component.updatedSynchronously = updatedSynchronously;
    return updatedSynchronously;
  }

  isUpdatedSynchronously() {
    return this.component ? this.component.updatedSynchronously : this.updatedSynchronously;
  }

  /**
   * @category Decorations
   */

  /**
   * @public
   * @status experimental
   *
   * Invalidate the passed block {@link Decoration}'s dimensions,
   * forcing them to be recalculated and the surrounding content to be adjusted
   * on the next animation frame.
   *
   * @param {Decoration} blockDecoration - The block decoration whose dimensions
   *   should be recalculated.
   */
  invalidateBlockDecorationDimensions(blockDecoration) {
    this.getComponent().invalidateBlockDecorationDimensions(blockDecoration);
  }

  /**
   * @public
   * @status experimental
   *
   * Capture the viewport relative to a buffer position or the end of the document.
   * Pass the result to {@link #holdScrollAnchor} when changing layouts.
   * @param {Object} [options] - How to choose the reference row.
   * @param {Boolean} [options.anchorTop=false] - Use the first visible row.
   * @returns {Object|null} A row or bottom anchor, or null until the view has been measured.
   * @category Scrolling
   */
  captureScrollAnchor(options) {
    return this.getComponent().captureScrollAnchor(options);
  }

  /**
   * @public
   * @status experimental
   *
   * Hold a scroll position while the layout settles. Scrolling or acquiring
   * another anchor releases the hold. Dispose it when measurement completes.
   * @param {Object} anchor - A captured anchor or a row anchor with type
   *   `"row"`, a `bufferPosition` and a signed pixel `offset` from the viewport top.
   * @returns {Object} A handle with `isActive()`, `restore()` and `dispose()`.
   *   Restoring reapplies the position synchronously and returns whether this
   *   handle still owns the anchor. Disposal leaves any newer anchor intact.
   * @category Scrolling
   */
  holdScrollAnchor(anchor) {
    return this.getComponent().holdScrollAnchor(anchor);
  }

  /**
   * @public
   * @status experimental
   *
   * Reapply the current anchor after measuring block decorations. This keeps
   * an inherited position through layout changes without acquiring a new hold.
   * @returns {Boolean} Whether there was a pending or settling anchor.
   * @category Scrolling
   */
  restoreLayoutScrollAnchor() {
    const component = this.component;
    const anchor = component?.pendingScrollAnchor ?? component?.settlingScrollAnchor;
    if (!anchor) return false;
    component.restoreScrollAnchor(anchor);
    return true;
  }

  /**
   * @public
   * @status experimental
   *
   * Holds the viewport against a block decoration while the user drags its size,
   * instead of against the first visible row.
   *
   * The measure pass holds the top of the viewport still whenever a block
   * decoration's height changes, which is right for content that resized itself
   * and wrong for a hand on a resize handle: a decoration whose top sits above
   * the viewport slides out from under the pointer by whatever the drag adds.
   * An item owner that lets the user drag a block decoration's size opens this
   * for the length of the gesture and disposes it on release.
   *
   * @param {Decoration} blockDecoration the decoration being interactively sized
   * @returns {Disposable} ends the pin
   * @category Scrolling
   */
  pinScrollAnchorToBlockDecoration(blockDecoration) {
    return this.getComponent().pinScrollAnchorToBlockDecoration(blockDecoration);
  }

  setFirstVisibleScreenRow(row) {
    this.getModel().setFirstVisibleScreenRow(row);
  }

  getFirstVisibleScreenRow() {
    return this.getModel().getFirstVisibleScreenRow();
  }

  getLastVisibleScreenRow() {
    return this.getModel().getLastVisibleScreenRow();
  }

  getVisibleRowRange() {
    return this.getModel().getVisibleRowRange();
  }

  intersectsVisibleRowRange(startRow, endRow) {
    return !(
      endRow <= this.getFirstVisibleScreenRow() || this.getLastVisibleScreenRow() <= startRow
    );
  }

  selectionIntersectsVisibleRowRange(selection) {
    const { start, end } = selection.getScreenRange();
    return this.intersectsVisibleRowRange(start.row, end.row + 1);
  }

  setFirstVisibleScreenColumn(column) {
    return this.getModel().setFirstVisibleScreenColumn(column);
  }

  getFirstVisibleScreenColumn() {
    return this.getModel().getFirstVisibleScreenColumn();
  }

  static createTextEditorElement() {
    return document.createElement("lumine-text-editor");
  }
}

window.customElements.define("lumine-text-editor", TextEditorElement);

module.exports = TextEditorElement;
