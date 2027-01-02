const etch = require("@lumine-code/etch");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const AnimationFrame = require("../../ui/animation-frame");
const { fontClass } = require("../../ui/icons/icon-catalog");
const PaneContainer = require("../panes/pane-container");
const { beginLayoutDrag, onDidLoseLayoutFocus } = require("./layout-drag");
const { isItemAllowedInLocation } = require("../panes/pane-item-locations");
const { dockSplitForPoint, boundsForDockSplit } = require("../drop/drop-geometry");

const $ = etch.dom;
const MINIMUM_SIZE = 100;
const DEFAULT_INITIAL_SIZE = 300;
const VISIBLE_CLASS = "lumine-dock-open";
const RESIZE_HANDLE_RESIZABLE_CLASS = "lumine-dock-resize-handle-resizable";
const TOGGLE_BUTTON_VISIBLE_CLASS = "lumine-dock-toggle-button-visible";
const CURSOR_OVERLAY_VISIBLE_CLASS = "lumine-dock-cursor-overlay-visible";

function canShrink(state) {
  return (state.size ?? DEFAULT_INITIAL_SIZE) > MINIMUM_SIZE;
}

class DockElement extends HTMLElement {
  disconnectedCallback() {
    // A detach and reattach can finish before the next animation frame.
    this.dock?.cancelResize();
  }
}

window.customElements.define("lumine-dock", DockElement);

/**
 * @public
 * @status extended
 *
 * A container at the edges of the editor window capable of holding items.
 * You should not create a Dock directly. Instead, access one of the three docks of the workspace
 * via {@link Workspace#getLeftDock}, {@link Workspace#getRightDock}, and {@link Workspace#getBottomDock}
 * or add an item to a dock via {@link Workspace#open}.
 */
module.exports = class Dock {
  constructor(params) {
    this.handleResizeHandleDragStart = this.handleResizeHandleDragStart.bind(this);
    this.handleResizeToFit = this.handleResizeToFit.bind(this);
    this.handleMouseMove = this.handleMouseMove.bind(this);
    this.handleMouseUp = this.handleMouseUp.bind(this);
    this.flushPendingResize = this.flushPendingResize.bind(this);
    this.handleDrag = this.handleDrag.bind(this);
    this.handleDragEnd = this.handleDragEnd.bind(this);
    this.handleToggleButtonDragEnter = this.handleToggleButtonDragEnter.bind(this);
    this.toggle = this.toggle.bind(this);

    this.location = params.location;
    this.widthOrHeight = getWidthOrHeight(this.location);
    this.config = params.config;
    this.applicationDelegate = params.applicationDelegate;
    this.deserializerManager = params.deserializerManager;
    this.notificationManager = params.notificationManager;
    this.viewRegistry = params.viewRegistry;
    this.didActivate = params.didActivate;
    this.layoutDrag = null;
    this.resizeFrame = new AnimationFrame();
    this.dragFrame = new AnimationFrame();
    this.pendingResizePosition = null;

    this.emitter = new Emitter();

    this.paneContainer = new PaneContainer({
      workspace: params.workspace,
      globalItemRegistry: params.globalItemRegistry,
      location: this.location,
      config: this.config,
      applicationDelegate: this.applicationDelegate,
      deserializerManager: this.deserializerManager,
      notificationManager: this.notificationManager,
      viewRegistry: this.viewRegistry,
    });

    this.state = {
      size: null,
      visible: false,
    };

    this.subscriptions = new CompositeDisposable(
      this.emitter,
      this.resizeFrame,
      this.dragFrame,
      this.paneContainer.onWillActivatePane(() => this.show()),
      this.paneContainer.onDidActivatePane(() => this.didActivate(this)),
      this.paneContainer.observePanes((pane) => {
        pane.onDidAddItem(this.handleDidAddPaneItem.bind(this));
        pane.onDidRemoveItem(this.handleDidRemovePaneItem.bind(this));
      }),
      this.paneContainer.onDidChangeActivePane((item) => params.didChangeActivePane(this, item)),
      this.paneContainer.onDidChangeActivePaneItem((item) =>
        params.didChangeActivePaneItem(this, item),
      ),
      this.paneContainer.onDidDestroyPaneItem((item) => params.didDestroyPaneItem(item)),
      this.paneContainer.onDidTransferPaneItem(() => this.handleDidRemovePaneItem()),
    );
  }

  // This method is called explicitly by the object which adds the Dock to the document.
  elementAttached() {
    // Re-render when the dock is attached to make sure we remeasure sizes defined in CSS.
    etch.updateSync(this);
  }

  getElement() {
    // Because this code is included in the snapshot, we have to make sure we don't touch the DOM
    // during initialization. Therefore, we defer initialization of the component (which creates a
    // DOM element) until somebody asks for the element.
    if (this.element == null) {
      etch.initialize(this);
      this.writeAfterUpdate();
    }
    return this.element;
  }

  getLocation() {
    return this.location;
  }

  destroy() {
    this.destroyed = true;
    this.cancelResize();
    this.subscriptions.dispose();
    this.paneContainer.destroy();
    window.removeEventListener("drag", this.handleDrag);
    window.removeEventListener("dragend", this.handleDragEnd);
  }

  setHovered(hovered) {
    if (hovered === this.state.hovered) return;
    this.setState({ hovered });
  }

  isToggleVisible() {
    // An empty dock can still open or accept a drop.
    const { hovered, visible, showDropTarget, draggingItem } = this.state;
    return Boolean(
      hovered ||
      (!visible && !showDropTarget && draggingItem && isItemAllowed(draggingItem, this.location)),
    );
  }

  setDraggingItem(draggingItem) {
    // A successful drop may remove the dragged tab from the DOM before Chromium
    // dispatches `dragend`, so finishing the workspace drag is the authoritative
    // cleanup signal. Otherwise a dock entered while hidden can retain
    // `showDropTarget` forever and remain painted open after `hide()`.
    if (draggingItem == null) {
      this.draggedOut({ draggingItem });
      return;
    }
    if (draggingItem === this.state.draggingItem) return;
    this.setState({ draggingItem });
  }

  /**
   * @public
   * @status extended
   *
   * Show the dock and focus its active {@link Pane}.
   * @category Activation
   */
  activate() {
    this.getActivePane().activate();
  }

  /**
   * @public
   * @status extended
   *
   * Show the dock without focusing it.
   * @category Visibility
   */
  show() {
    if (this.state.restoring) {
      this.restoreRequestedVisible = true;
      return;
    }
    if (!this.state.visible) this.setState({ visible: true });
  }

  /**
   * @public
   * @status extended
   *
   * Hide the dock and activate the {@link WorkspaceCenter} if the dock was
   * was previously focused.
   * @category Visibility
   */
  hide() {
    if (this.state.restoring) {
      this.restoreRequestedVisible = false;
      return;
    }
    if (this.state.visible) this.setState({ visible: false });
  }

  /**
   * @public
   * @status extended
   *
   * Toggle the dock's visibility without changing the {@link Workspace}'s
   * active pane container.
   * @category Visibility
   */
  toggle() {
    if (this.state.restoring) {
      this.restoreRequestedVisible = !(this.restoreRequestedVisible ?? this.state.visible);
      return;
    }
    this.setState({ visible: !this.state.visible });
  }

  /**
   * @public
   * @status extended
   *
   * Check if the dock is visible.
   *
   * @returns {Boolean}
   * @category Visibility
   */
  isVisible() {
    return this.state.visible;
  }

  isVisibilityRequested() {
    return this.restoreRequestedVisible ?? this.state.visible;
  }

  /**
   * @public
   * @status extended
   *
   * Check whether the dock is showing pane content. Startup can reserve its
   * geometry and display a loading status before exposing any pane views.
   * @returns {Boolean} Whether the pane content is revealed.
   * @category Visibility
   */
  isContentVisible() {
    return this.state.visible && !this.state.restoring && !this.state.defaultItemLoading;
  }

  setState(newState) {
    const wasContentVisible = this.isContentVisible();
    const prevState = this.state;
    const nextState = Object.assign({}, prevState, newState);
    // Hover at the window edge doesn't follow the toggle to the divider or back.
    if (prevState.hovered && prevState.visible !== nextState.visible) nextState.hovered = false;

    this.state = nextState;

    const { hovered, visible } = this.state;
    const shouldBeVisible = visible || this.state.showDropTarget;
    const wasVisible = prevState.visible || prevState.showDropTarget;

    // Visibility changes layout immediately in both directions. Callers and
    // overlay geometry must never measure a dock still occupying its old size.
    // Revealing it as a drop target follows the same rule.
    if (this.element != null) {
      // Divider movement only affects two inline dimensions. Leave the
      // pane container, resize handle and toggle button untouched.
      if ("size" in newState && Object.keys(newState).length === 1) {
        if (nextState.size !== prevState.size) this.writeAfterUpdate();
      } else if ("hovered" in newState && Object.keys(newState).length === 1) {
        // The pointer is already sampled in a frame. Update just the button
        // in that frame without rendering the content or scheduling another.
        this.refs.toggleButton.setVisible(this.isToggleVisible());
      } else if (
        shouldBeVisible !== wasVisible ||
        this.state.size !== prevState.size ||
        this.state.restoring !== prevState.restoring ||
        this.state.defaultItemLoading !== prevState.defaultItemLoading
      )
        etch.updateSync(this);
      else etch.update(this);
    }

    if (this.layoutDrag && (!visible || nextState.restoring)) {
      this.cancelResize();
      // An end observer may already have changed the dock again.
      if (this.destroyed || this.state.visible !== visible) return;
    }

    if (hovered !== prevState.hovered) {
      this.emitter.emit("did-change-hovered", hovered);
    }
    if (visible !== prevState.visible) {
      this.emitter.emit("did-change-visible", visible);
    }
    const contentVisible = this.isContentVisible();
    if (contentVisible !== wasContentVisible) {
      this.emitter.emit("did-change-content-visibility", contentVisible);
    }
    if (contentVisible !== wasContentVisible || canShrink(prevState) !== canShrink(this.state)) {
      this.paneContainer.workspace?.commandRegistry?.invalidateAvailability({
        target: this.element,
      });
    }
  }

  // Own both dimensions here so a later Etch update cannot revert a resize.
  // Only the mask collapses when hidden, keeping the content at its full size.
  writeAfterUpdate() {
    const size = Math.max(
      MINIMUM_SIZE,
      this.state.size ||
        (this.state.draggingItem && getPreferredSize(this.state.draggingItem, this.location)) ||
        DEFAULT_INITIAL_SIZE,
    );
    const open = this.state.visible || this.state.showDropTarget;
    this.refs.maskElement.style[this.widthOrHeight] = open ? `${size}px` : "0px";
    this.refs.wrapperElement.style[this.widthOrHeight] = `${size}px`;
  }

  render() {
    // A dock has two states, hidden and open. A dock revealed as a drop target is
    // open in every sense: it takes up layout space like any other open dock rather
    // than overlaying the workspace, so you can see exactly where the item will land.
    const shouldBeVisible = this.state.visible || this.state.showDropTarget;

    const innerElementClassList = ["lumine-dock-inner", this.location];
    if (shouldBeVisible) innerElementClassList.push(VISIBLE_CLASS);

    const wrapperClassList = ["lumine-dock-content-wrapper", this.location];
    if (this.state.restoring) wrapperClassList.push("lumine-dock-restoring");
    const loading =
      this.state.visible && (this.state.restoreLoading || this.state.defaultItemLoading);

    return $(
      "lumine-dock",
      { className: this.location, dock: this },
      $.div(
        { ref: "innerElement", className: innerElementClassList.join(" ") },
        $.div(
          {
            ref: "maskElement",
            className: "lumine-dock-mask",
          },
          $.div(
            {
              ref: "wrapperElement",
              className: wrapperClassList.join(" "),
              inert: !shouldBeVisible || Boolean(this.state.restoring),
            },
            $(DockResizeHandle, {
              location: this.location,
              onResizeStart: this.handleResizeHandleDragStart,
              onResizeToFit: this.handleResizeToFit,
              dockIsVisible: this.state.visible && !this.state.restoring,
            }),
            $(ElementComponent, { element: this.paneContainer.getElement() }),
            $.div({
              ref: "cursorOverlay",
              className: `lumine-dock-cursor-overlay ${this.location}`,
            }),
          ),
          loading ? $(ElementComponent, { element: loading }) : null,
        ),
        $(DockToggleButton, {
          ref: "toggleButton",
          onDragEnter: this.state.draggingItem ? this.handleToggleButtonDragEnter : null,
          location: this.location,
          toggle: this.toggle,
          dockIsVisible: shouldBeVisible,
          visible: this.isToggleVisible(),
        }),
      ),
    );
  }

  update(_props) {
    // Since we're interopping with non-etch stuff, this method's actually never called.
    return etch.update(this);
  }

  handleDidAddPaneItem() {
    if (this.state.restoring) return;
    if (this.state.size == null || this.state.defaultItemLoading) {
      this.setState({ size: this.state.size ?? this.getInitialSize(), defaultItemLoading: null });
    }
  }

  handleDidRemovePaneItem({ retainView } = {}) {
    if (this.state.restoring || retainView) return;
    // Hide the dock if you remove the last item.
    if (!this.hasPaneItems()) {
      this.setState({ visible: false, size: null });
    }
  }

  handleResizeHandleDragStart(event) {
    if (this.destroyed || this.layoutDrag || !this.state.visible || this.state.restoring) return;
    const element = this.getElement();
    if (!element.isConnected || !element.ownerDocument.defaultView) return;
    this.lastResizeCoordinate = event && this.resizeCoordinate(event);
    this.resizeGrabOffset = 0;
    // Keep the grabbed point under the pointer, including presses off the line.
    if (event) {
      const rect = element.getBoundingClientRect();
      this.resizeGrabOffset = rect[this.widthOrHeight] - this.resizeSizeAt(rect, event);
    }
    this.resizeDocument = element.ownerDocument;
    this.resizeWindow = this.resizeDocument.defaultView;
    this.resizeWindow.addEventListener("mousemove", this.handleMouseMove, true);
    this.resizeWindow.addEventListener("mouseup", this.handleMouseUp, true);
    this.layoutFocusSubscription = onDidLoseLayoutFocus(this.resizeDocument, this.handleMouseUp);
    this.layoutDrag = beginLayoutDrag(this.resizeDocument);
    this.setResizing(true);
  }

  // The cursor shield is independent of pane contents. Update it immediately,
  // including when a grip is pressed and released within a single frame.
  setResizing(resizing) {
    this.state.resizing = resizing;
    this.refs.cursorOverlay.classList.toggle(CURSOR_OVERLAY_VISIBLE_CLASS, resizing);
  }

  handleResizeToFit() {
    const item = this.getActivePaneItem();
    if (item) {
      const previous = this.state;
      const size = getPreferredSize(item, this.getLocation());
      if (
        size != null &&
        !this.destroyed &&
        previous === this.state &&
        item === this.getActivePaneItem()
      )
        this.setState({ size });
    }
  }

  // CSS resolves the same limits for restored sizes, live resizing and drops.
  maximumSize() {
    const style = this.element.ownerDocument.defaultView.getComputedStyle(this.refs.wrapperElement);
    const limit = parseFloat(this.location === "bottom" ? style.maxHeight : style.maxWidth);
    return Number.isFinite(limit) ? limit : Infinity;
  }

  // Preview against the current layout. Changing size while dragging would move
  // the edge out from under the pointer and switch back to an ordinary split.
  planEdgeSplit(pane, content, event, closingPaneId) {
    if (!this.isContentVisible() || !this.element?.isConnected) return null;
    const container = this.paneContainer.getElement().getBoundingClientRect();
    const direction = dockSplitForPoint(
      this.location,
      container,
      pane.getElement().getBoundingClientRect(),
      content,
      event.clientX,
      event.clientY,
    );
    if (!direction) return null;

    const { anchor } = pane.containerEdge(direction);
    const root = this.paneContainer.getRoot();
    // Moving the only tab out of an existing column (row) replaces it.
    // An empty pane nested inside a stack doesn't remove the whole column.
    if (
      closingPaneId != null &&
      anchor !== root &&
      root.getChildren().some((child) => !child.orientation && child.id === closingPaneId)
    )
      return null;

    const dimension = this.widthOrHeight;
    const rect = this.element.getBoundingClientRect();
    const available = this.maximumSize() - rect[dimension];
    if (available < MINIMUM_SIZE) return null;
    const edgeSize = anchor.getElement().getBoundingClientRect()[dimension];
    if (edgeSize <= 0) return null;
    const growth = Math.min(available, Math.max(MINIMUM_SIZE, edgeSize));
    return {
      dock: this,
      direction,
      bounds: boundsForDockSplit(container, direction, growth),
      flexScale: (anchor === root ? 1 : anchor.getFlexScale()) * (growth / edgeSize),
      previousSize: this.state.size,
      size: rect[dimension] + growth,
    };
  }

  applyPlannedSize(plan) {
    // A transfer or close can complete after the user resizes a dock.
    if (!this.destroyed && this.state.size === plan.previousSize)
      this.setState({ size: plan.size });
  }

  // Only a whole column (side docks) or row (bottom dock) can give its
  // space back to the editor without resizing an unrelated split.
  canClosePaneAndShrink(pane) {
    const root = this.paneContainer.getRoot();
    return (
      !this.destroyed &&
      this.isContentVisible() &&
      canShrink(this.state) &&
      pane.isAlive() &&
      pane.getParent() === root &&
      root.orientation === (this.location === "bottom" ? "vertical" : "horizontal") &&
      root.hasChild(pane) &&
      !pane.getItems().some((item) => item.isPermanentDockItem?.())
    );
  }

  async closePaneAndShrink(pane) {
    if (!this.canClosePaneAndShrink(pane)) return;
    let plan;
    await pane.close({
      // Save prompts can outlive a resize, another close or a new split.
      beforeClose: () => {
        if (!this.canClosePaneAndShrink(pane) || !this.element?.isConnected) return false;
        const dimension = this.widthOrHeight;
        const size = this.element.getBoundingClientRect()[dimension];
        const removed = pane.getElement().getLayoutElement().getBoundingClientRect()[dimension];
        if (size <= MINIMUM_SIZE || removed <= 0) return false;
        plan = { previousSize: this.state.size, size: Math.max(MINIMUM_SIZE, size - removed) };
      },
    });
    if (plan && pane.isDestroyed()) this.applyPlannedSize(plan);
  }

  handleMouseMove(event) {
    if (!(event.buttons & 1)) {
      // We missed the mouseup event. For some reason it happens on Windows
      this.handleMouseUp();
      return;
    }

    if (!this.layoutDrag) return;
    this.lastResizeCoordinate = this.resizeCoordinate(event);
    const position = (this.pendingResizePosition ??= {});
    position.clientX = event.clientX;
    position.clientY = event.clientY;
    this.resizeFrame.schedule(this.resizeWindow, this.flushPendingResize);
  }

  flushPendingResize() {
    const position = this.pendingResizePosition;
    this.pendingResizePosition = null;
    if (!position || !this.layoutDrag || this.destroyed) return;
    if (
      !this.element?.isConnected ||
      this.element.ownerDocument !== this.resizeDocument ||
      this.resizeDocument.defaultView !== this.resizeWindow
    )
      return this.handleMouseUp();

    // Read geometry and synchronously commit only the newest pointer position
    // once per frame. Programmatic sizing still uses setState immediately.
    const rect = this.element.getBoundingClientRect();
    const size = this.resizeSizeAt(rect, position) + this.resizeGrabOffset;
    this.setState({ size: Math.min(this.maximumSize(), Math.max(MINIMUM_SIZE, size)) });
  }

  resizeCoordinate(event) {
    return this.location === "bottom" ? event.clientY : event.clientX;
  }

  resizeSizeAt(rect, { clientX, clientY }) {
    switch (this.location) {
      case "left":
        return clientX - rect.left;
      case "bottom":
        return rect.bottom - clientY;
      case "right":
        return rect.right - clientX;
    }
  }

  cancelResize() {
    this.pendingResizePosition = null;
    this.handleMouseUp();
  }

  handleMouseUp(event) {
    if (!this.layoutDrag || (event?.button > 0 && event.buttons & 1)) return;
    // The release can overtake a coalesced move. An unchanged coordinate
    // must not turn a simple click into a resize or force a layout read.
    if (
      event?.type === "mouseup" &&
      event.button === 0 &&
      this.lastResizeCoordinate != null &&
      this.resizeCoordinate(event) !== this.lastResizeCoordinate
    )
      this.pendingResizePosition = event;
    // Ending the layout drag flushes deferred editor measurements, so settle
    // the last queued pointer position before notifying those subscribers.
    const layoutDrag = this.layoutDrag;
    this.flushPendingResize();
    if (layoutDrag !== this.layoutDrag) return;
    this.resizeFrame.cancel();
    this.pendingResizePosition = null;
    this.resizeWindow?.removeEventListener("mousemove", this.handleMouseMove, true);
    this.resizeWindow?.removeEventListener("mouseup", this.handleMouseUp, true);
    this.layoutFocusSubscription?.dispose();
    this.layoutFocusSubscription = null;
    this.layoutDrag = null;
    this.resizeDocument = this.resizeWindow = null;
    this.setResizing(false);
    layoutDrag.dispose();
  }

  handleToggleButtonDragEnter() {
    this.setState({ showDropTarget: true });
    window.addEventListener("drag", this.handleDrag);
    window.addEventListener("dragend", this.handleDragEnd);
  }

  handleDrag({ clientX: x, clientY: y }) {
    this.dragFrame.schedule(this.element.ownerDocument.defaultView, () => {
      if (!this.pointWithinHoverArea({ x, y }, true)) this.draggedOut();
    });
  }

  handleDragEnd() {
    this.draggedOut();
  }

  draggedOut(state = {}) {
    this.dragFrame.cancel();
    this.setState({ ...state, showDropTarget: false });
    window.removeEventListener("drag", this.handleDrag);
    window.removeEventListener("dragend", this.handleDragEnd);
  }

  pointWithinToggleArea(point, detectingExit) {
    // The mask stays in place at the divider or window edge while the button slides.
    const bounds = this.refs?.toggleButton?.element.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return false;

    // Make the toggle easy to find along the divider, with a little extra
    // room to leave in either direction without flickering at the boundary.
    const horizontal = this.location === "bottom";
    const extra = detectingExit ? 10 : 0;
    const across = horizontal
      ? Math.max(bounds.top - point.y, point.y - bounds.bottom)
      : Math.max(bounds.left - point.x, point.x - bounds.right);
    if (across > 20 + extra) return false;

    // Cover 25% of the dock on each side of the button's center. Keep the
    // entire button reachable even when the dock is very short.
    const dock = this.refs.innerElement.getBoundingClientRect();
    const length = horizontal ? dock.width : dock.height;
    const radius = (horizontal ? bounds.width : bounds.height) / 2;
    const center = (horizontal ? bounds.left : bounds.top) + radius;
    const along = (horizontal ? point.x : point.y) - center;
    return Math.abs(along) <= Math.max(length / 4, radius) + extra;
  }

  // An active drag target includes the whole dock and the window edge,
  // including panels such as the footer beyond the bottom dock.
  pointWithinHoverArea(point, detectingExit) {
    // A mouse move can reach the workspace before this dock has rendered, so
    // neither `refs` nor its elements exist yet. An unrendered dock occupies
    // no area.
    if (!this.refs || !this.refs.innerElement) return false;

    const dockBounds = this.refs.innerElement.getBoundingClientRect();

    // Copy the bounds object since we can't mutate it.
    const bounds = {
      top: dockBounds.top,
      right: dockBounds.right,
      bottom: dockBounds.bottom,
      left: dockBounds.left,
    };

    // To provide a minimum target, expand the area toward the center a bit.
    switch (this.location) {
      case "right":
        bounds.left = Math.min(bounds.left, bounds.right - 2);
        break;
      case "bottom":
        bounds.top = Math.min(bounds.top, bounds.bottom - 1);
        break;
      case "left":
        bounds.right = Math.max(bounds.right, bounds.left + 2);
        break;
    }

    // Further expand the area to include all panels that are closer to the edge than the dock.
    switch (this.location) {
      case "right":
        bounds.right = Number.POSITIVE_INFINITY;
        break;
      case "bottom":
        bounds.bottom = Number.POSITIVE_INFINITY;
        break;
      case "left":
        bounds.left = Number.NEGATIVE_INFINITY;
        break;
    }

    // If we're in this area, we know we're within the hover area without having to take further
    // measurements.
    if (rectContainsPoint(bounds, point)) return true;

    // If we're within the toggle button, we're definitely in the hover area. Unfortunately, we
    // can't do this measurement conditionally (e.g. only if the toggle button is visible) because
    // our knowledge of the toggle's button is incomplete due to CSS animations. (We may think the
    // toggle button isn't visible when in actuality it is, but is animating to its hidden state.)
    //
    // Since `point` is always the current mouse position, one possible optimization would be to
    // remove it as an argument and determine whether we're inside the toggle button using
    // mouseenter/leave events on it. This class would still need to keep track of the mouse
    // position (via a mousemove listener) for the other measurements, though.
    const toggleButtonBounds = this.refs.toggleButton.getBounds();
    if (rectContainsPoint(toggleButtonBounds, point)) return true;

    // The area used when detecting exit is actually larger than when detecting entrances. Expand
    // our bounds and recheck them.
    if (detectingExit) {
      const hoverMargin = 20;
      switch (this.location) {
        case "right":
          bounds.left = Math.min(bounds.left, toggleButtonBounds.left) - hoverMargin;
          break;
        case "bottom":
          bounds.top = Math.min(bounds.top, toggleButtonBounds.top) - hoverMargin;
          break;
        case "left":
          bounds.right = Math.max(bounds.right, toggleButtonBounds.right) + hoverMargin;
          break;
      }
      if (rectContainsPoint(bounds, point)) return true;
    }

    return false;
  }

  // Reserve a default item's final geometry before asynchronous startup work
  // yields, without suspending normal visibility changes or mounting its view.
  reserveSpaceForItem(item) {
    this.setState({
      visible: true,
      defaultItemLoading: createLoadingLayout(this.viewRegistry, {
        loading: loadingStatusForItem(item),
      }),
      size: Math.max(
        MINIMUM_SIZE,
        this.state.size || getPreferredSize(item, this.location) || DEFAULT_INITIAL_SIZE,
      ),
    });
  }

  getInitialSize() {
    // The item may not have been activated yet. If that's the case, just use the first item.
    const activePaneItem = this.getActivePaneItem() ?? this.paneContainer.getFirstPaneItem();
    // If there are items, we should have an explicit width; if not, we shouldn't.
    return activePaneItem
      ? getPreferredSize(activePaneItem, this.location) || DEFAULT_INITIAL_SIZE
      : null;
  }

  serialize() {
    const loadingByPane = {};
    if (this.state.visible) {
      for (const pane of this.getPanes()) {
        const item = pane.getActiveItem();
        if (item) loadingByPane[pane.id] = loadingStatusForItem(item);
      }
    }
    return {
      deserializer: "Dock",
      size: this.state.size,
      paneContainer: this.paneContainer.serialize(),
      visible: this.state.visible,
      ...(this.state.visible ? { loadingByPane } : {}),
    };
  }

  beginInitialRestore(serialized) {
    this.restoreRequestedVisible = null;
    this.setState({
      restoring: true,
      size: serialized.size || null,
      visible: Boolean(serialized.visible),
      restoreLoading: serialized.visible
        ? createLoadingLayout(this.viewRegistry, serialized)
        : null,
    });
  }

  endInitialRestore() {
    if (!this.state.restoring) return;
    const hasItems = this.hasPaneItems();
    let visible = this.state.visible;
    if (this.restoreRequestedVisible != null) visible = this.restoreRequestedVisible;
    visible = visible && hasItems;
    const size = hasItems ? this.state.size || this.getInitialSize() : null;
    this.restoreRequestedVisible = null;
    this.setState({
      restoring: false,
      restoreLoading: null,
      size,
      visible,
      hovered: visible && this.state.hovered,
    });
  }

  deserialize(serialized, deserializerManager) {
    this.paneContainer.deserialize(serialized.paneContainer, deserializerManager);
    this.setState({
      size: serialized.size || this.getInitialSize(),
      // If no items could be deserialized, we don't want to show the dock (even if it was visible last time)
      visible: serialized.visible && this.hasPaneItems(),
    });
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the visibility of the dock changes.
   *
   * @param {Function} callback - to be called when the visibility changes.
   * @param {Boolean} callback.visible - Is the dock now visible?
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeVisible(callback) {
    return this.emitter.on("did-change-visible", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Observe pane content reveal and concealment, including the end of startup restoration.
   * @param {Function} callback - Receives the new content visibility.
   * @returns {Disposable} Removes the observer.
   */
  onDidChangeContentVisibility(callback) {
    return this.emitter.on("did-change-content-visibility", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with the current and all future visibilities of the dock.
   *
   * @param {Function} callback - to be called when the visibility changes.
   * @param {Boolean} callback.visible - Is the dock now visible?
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeVisible(callback) {
    callback(this.isVisible());
    return this.onDidChangeVisible(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with all current and future panes items
   * in the dock.
   *
   * @param {Function} callback - to be called with current and future pane items.
   * @param {*} callback.item - An item that is present in {@link #getPaneItems} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observePaneItems(callback) {
    return this.paneContainer.observePaneItems(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the active pane item changes.
   *
   * Because observers are invoked synchronously, it's important not to perform
   * any expensive operations via this method. Consider
   * {@link #onDidStopChangingActivePaneItem} to delay operations until after changes
   * stop occurring.
   *
   * @param {Function} callback - to be called when the active pane item changes.
   * @param {*} callback.item - The active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActivePaneItem(callback) {
    return this.paneContainer.onDidChangeActivePaneItem(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the active pane item stops
   * changing.
   *
   * Observers are called asynchronously 100ms after the last active pane item
   * change. Handling changes here rather than in the synchronous
   * {@link #onDidChangeActivePaneItem} prevents unneeded work if the user is quickly
   * changing or closing tabs and ensures critical UI feedback, like changing the
   * highlighted tab, gets priority over work that can be done asynchronously.
   *
   * @param {Function} callback - to be called when the active pane item stops changing.
   * @param {*} callback.item - The active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStopChangingActivePaneItem(callback) {
    return this.paneContainer.onDidStopChangingActivePaneItem(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with the current active pane item and
   * with all future active pane items in the dock.
   *
   * @param {Function} callback - to be called when the active pane item changes.
   * @param {*} callback.item - The current active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActivePaneItem(callback) {
    return this.paneContainer.observeActivePaneItem(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane is added to the dock.
   *
   * @param {Function} callback - to be called when panes are added.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The added pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddPane(callback) {
    return this.paneContainer.onDidAddPane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback before a pane is destroyed in the
   * dock.
   *
   * @param {Function} callback - to be called before panes are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The pane to be destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillDestroyPane(callback) {
    return this.paneContainer.onWillDestroyPane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane is destroyed in the dock.
   *
   * @param {Function} callback - to be called when panes are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The destroyed pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroyPane(callback) {
    return this.paneContainer.onDidDestroyPane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with all current and future panes in the
   * dock.
   *
   * @param {Function} callback - to be called with current and future panes.
   * @param {Pane} callback.pane - A {@link Pane} that is present in {@link #getPanes} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observePanes(callback) {
    return this.paneContainer.observePanes(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when the active pane changes.
   *
   * @param {Function} callback - to be called when the active pane changes.
   * @param {Pane} callback.pane - A {@link Pane} that is the current return value of {@link #getActivePane}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActivePane(callback) {
    return this.paneContainer.onDidChangeActivePane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with the current active pane and when
   * the active pane changes.
   *
   * @param {Function} callback - to be called with the current and future active panes.
   * @param {Pane} callback.pane - A {@link Pane} that is the current return value of {@link #getActivePane}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActivePane(callback) {
    return this.paneContainer.observeActivePane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is added to the dock.
   *
   * @param {Function} callback - to be called when pane items are added.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The added pane item.
   * @param {Pane} callback.event.pane - containing the added item.
   * @param {Number} callback.event.index - indicating the index of the added item in its pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddPaneItem(callback) {
    return this.paneContainer.onDidAddPaneItem(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is about to be
   * destroyed, before the user is prompted to save it.
   *
   * @param {Function} callback - to be called before pane items are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The item to be destroyed.
   * @param {Pane} callback.event.pane - containing the item to be destroyed.
   * @param {Number} callback.event.index - indicating the index of the item to be destroyed in its pane.
   * @returns {Disposable} on which `.dispose` can be called to unsubscribe.
   */
  onWillDestroyPaneItem(callback) {
    return this.paneContainer.onWillDestroyPaneItem(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is destroyed.
   *
   * @param {Function} callback - to be called when pane items are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The destroyed item.
   * @param {Pane} callback.event.pane - containing the destroyed item.
   * @param {Number} callback.event.index - indicating the index of the destroyed item in its pane.
   * @returns {Disposable} on which `.dispose` can be called to unsubscribe.
   */
  onDidDestroyPaneItem(callback) {
    return this.paneContainer.onDidDestroyPaneItem(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when the hovered state of the dock changes.
   *
   * @param {Function} callback - to be called when the hovered state changes.
   * @param {Boolean} callback.hovered - Is the dock now hovered?
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeHovered(callback) {
    return this.emitter.on("did-change-hovered", callback);
  }

  /**
   * @category Pane Items
   */

  /**
   * @public
   * @status essential
   *
   * Get all pane items in the dock.
   *
   * @returns {Array} of items.
   */
  getPaneItems() {
    return this.paneContainer.getPaneItems();
  }

  /**
   * @public
   * @status extended
   *
   * Check for pane items even when the dock is hidden.
   * @returns {Boolean} True if at least one pane in this dock holds an item.
   */
  hasPaneItems() {
    return this.paneContainer.hasPaneItems();
  }

  /**
   * @public
   * @status essential
   *
   * Get the active {@link Pane}'s active item.
   *
   * @returns {Object|undefined} pane item `Object`.
   */
  getActivePaneItem() {
    return this.paneContainer.getActivePaneItem();
  }

  // Save all pane items.
  saveAll(saves) {
    return this.paneContainer.saveAll(saves);
  }

  confirmClose(options) {
    return this.paneContainer.confirmClose(options);
  }

  /**
   * @category Panes
   */

  /**
   * @public
   * @status extended
   *
   * Get all panes in the dock.
   *
   * @returns {Array<Pane>} of {@link Pane Panes}.
   */
  getPanes() {
    return this.paneContainer.getPanes();
  }

  /**
   * @public
   * @status extended
   *
   * Get the active {@link Pane}.
   *
   * @returns {Pane}
   */
  getActivePane() {
    return this.paneContainer.getActivePane();
  }

  /**
   * @public
   * @status extended
   *
   * Make the next pane active.
   */
  activateNextPane() {
    return this.paneContainer.activateNextPane();
  }

  /**
   * @public
   * @status extended
   *
   * Make the previous pane active.
   */
  activatePreviousPane() {
    return this.paneContainer.activatePreviousPane();
  }

  paneForURI(uri) {
    return this.paneContainer.paneForURI(uri);
  }

  paneForItem(item) {
    return this.paneContainer.paneForItem(item);
  }

  // Destroy (close) the active pane.
  destroyActivePane() {
    const activePane = this.getActivePane();
    if (activePane != null) {
      activePane.destroy();
    }
  }
};

class DockResizeHandle {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
  }

  render() {
    const classList = ["lumine-dock-resize-handle", this.props.location];
    if (this.props.dockIsVisible) classList.push(RESIZE_HANDLE_RESIZABLE_CLASS);

    return $.div({
      className: classList.join(" "),
      on: { mousedown: this.handleMouseDown },
    });
  }

  getElement() {
    return this.element;
  }

  getSize() {
    if (!this.size) {
      this.size = this.element.getBoundingClientRect()[getWidthOrHeight(this.props.location)];
    }
    return this.size;
  }

  update(newProps) {
    this.props = Object.assign({}, this.props, newProps);
    return etch.update(this);
  }

  handleMouseDown(event) {
    if (!this.props.dockIsVisible || event.button !== 0) return;
    event.preventDefault();
    if (event.detail === 2) this.props.onResizeToFit();
    else this.props.onResizeStart(event);
  }
}

class DockToggleButton {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
  }

  render() {
    const classList = ["lumine-dock-toggle-button", this.props.location];
    if (this.props.visible) classList.push(TOGGLE_BUTTON_VISIBLE_CLASS);

    return $.div(
      { className: classList.join(" ") },
      $.div(
        {
          // The divider and window edge are different anchors. Start at the
          // new anchor in the final state, preserving transitions on hover.
          key: this.props.dockIsVisible ? "hide" : "show",
          ref: "innerElement",
          className: `lumine-dock-toggle-button-inner ${this.props.location}`,
          on: {
            click: this.handleClick,
            dragenter: this.props.onDragEnter,
          },
        },
        $.span({
          ref: "iconElement",
          className: `icon ${fontClass(getIconName(this.props.location, this.props.dockIsVisible))}`,
        }),
      ),
    );
  }

  getElement() {
    return this.element;
  }

  getBounds() {
    return this.refs.innerElement.getBoundingClientRect();
  }

  setVisible(visible) {
    if (this.props.visible === visible) return;
    this.props = { ...this.props, visible };
    etch.updateSync(this);
  }

  update(newProps) {
    this.props = Object.assign({}, this.props, newProps);
    return etch.update(this);
  }

  handleClick() {
    this.props.toggle();
  }
}

// An etch component that doesn't use etch, this component provides a gateway from JSX back into
// the mutable DOM world.
class ElementComponent {
  constructor(props) {
    this.element = props.element;
  }

  update(props) {
    this.element = props.element;
  }
}

function loadingStatusForItem(item) {
  const title = item.getTitle?.();
  return { icon: item.getIconName?.(), message: title ? `Loading ${title}…` : "Loading dock…" };
}

// Mirror the saved splits before deserialization replaces their children with live models.
function createLoadingLayout(views, { paneContainer, loadingByPane, loading }) {
  function visit(node) {
    const section = document.createElement("div");
    section.className = "dock-loading-layout";
    section.style.flexGrow = node?.flexScale ?? 1;
    if (node?.deserializer === "PaneAxis" && Array.isArray(node.children) && node.children.length) {
      section.classList.add(node.orientation === "vertical" ? "vertical" : "horizontal");
      for (const child of node.children) section.append(visit(child));
    } else {
      // Older sessions recorded a single status for the active pane.
      const active = node === paneContainer?.root || node?.id === paneContainer?.activePaneId;
      const status = loadingByPane?.[node?.id] ?? (active ? loading : null);
      section.append(views.createDockLoadingView(status ?? { message: "Restoring dock…" }));
    }
    return section;
  }
  return visit(paneContainer?.root);
}

function getWidthOrHeight(location) {
  return location === "left" || location === "right" ? "width" : "height";
}

function getPreferredSize(item, location) {
  switch (location) {
    case "left":
    case "right":
      return typeof item.getPreferredWidth === "function" ? item.getPreferredWidth() : null;
    default:
      return typeof item.getPreferredHeight === "function" ? item.getPreferredHeight() : null;
  }
}

function getIconName(location, visible) {
  switch (location) {
    case "right":
      return visible ? "chevron-right" : "chevron-left";
    case "bottom":
      return visible ? "chevron-down" : "chevron-up";
    case "left":
      return visible ? "chevron-left" : "chevron-right";
    default:
      throw new Error(`Invalid location: ${location}`);
  }
}

function rectContainsPoint(rect, point) {
  return (
    point.x >= rect.left && point.y >= rect.top && point.x <= rect.right && point.y <= rect.bottom
  );
}

// Is the item allowed in the given location?
function isItemAllowed(item, location) {
  return isItemAllowedInLocation(item, location);
}
