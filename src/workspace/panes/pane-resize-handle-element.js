const { beginLayoutDrag, onDidLoseLayoutFocus } = require("../layout/layout-drag");
const AnimationFrame = require("../../ui/animation-frame");

class PaneResizeHandleElement extends HTMLElement {
  constructor() {
    super();
    this.resizePane = this.resizePane.bind(this);
    this.resizeStopped = this.resizeStopped.bind(this);
    this.flushPendingResize = this.flushPendingResize.bind(this);
    this.resizeFrame = new AnimationFrame();
    this.pendingResizePosition = null;
    this.subscribeToDOMEvents();
  }

  subscribeToDOMEvents() {
    this.addEventListener("dblclick", this.resizeToFitContent.bind(this));
    this.addEventListener("mousedown", this.resizeStarted.bind(this));
  }

  connectedCallback() {
    if (!this.parentElement) return;
    this.isHorizontal = this.parentElement.classList.contains("horizontal");
    this.classList.toggle("horizontal", this.isHorizontal);
    this.classList.toggle("vertical", !this.isHorizontal);
  }

  disconnectedCallback() {
    this.resizeStopped(false);
  }

  connectedMoveCallback() {
    if (this.layoutDrag && !this.hasResizeNeighbors()) this.resizeStopped(false);
    this.connectedCallback();
  }

  resizeToFitContent() {
    const previous = this.previousSibling;
    const next = this.nextSibling;
    previous?.model.setFlexScale(1);
    if (next && this.nextSibling === next && !next.model.isDestroyed?.())
      return next.model.setFlexScale(1);
  }

  resizeStarted(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (this.layoutDrag || !this.isConnected || !this.ownerDocument.defaultView) return;
    if (!this.previousSibling?.model || !this.nextSibling?.model) return;
    const dock = this.closest("lumine-dock")?.dock;
    if (dock && !dock.isContentVisible()) return;
    this.resizeDockSubscription = dock?.onDidChangeContentVisibility((visible) => {
      if (!visible) this.resizeStopped(false);
    });
    const previous = this.previousSibling;
    const origin = previous.getBoundingClientRect();
    // The hit area extends to either side of the actual divider. Use the
    // same content-box dimensions as the ratio calculation throughout.
    this.lastResizeCoordinate = this.isHorizontal ? e.clientX : e.clientY;
    this.resizeGrabOffset = this.isHorizontal
      ? previous.clientWidth - (e.clientX - origin.left)
      : previous.clientHeight - (e.clientY - origin.top);
    this.resizePreviousSibling = previous;
    this.resizeNextSibling = this.nextSibling;
    this.resizeDocument = this.ownerDocument;
    this.resizeWindow = this.resizeDocument.defaultView;
    if (!this.overlay) {
      this.overlay = this.resizeDocument.createElement("div");
      this.overlay.classList.add("lumine-pane-cursor-overlay");
      this.overlay.classList.add(this.isHorizontal ? "horizontal" : "vertical");
      this.appendChild(this.overlay);
    }
    this.resizeDocument.addEventListener("mousemove", this.resizePane, true);
    this.resizeDocument.addEventListener("mouseup", this.resizeStopped, true);
    this.layoutFocusSubscription = onDidLoseLayoutFocus(this.resizeDocument, this.resizeStopped);
    this.layoutDrag = beginLayoutDrag(this.resizeDocument);
  }

  resizeStopped(eventOrFlush = true) {
    if (eventOrFlush?.button > 0 && eventOrFlush.buttons & 1) return;
    const layoutDrag = this.layoutDrag;
    if (layoutDrag && eventOrFlush?.type === "mouseup" && eventOrFlush.button === 0) {
      const position = this.isHorizontal ? eventOrFlush.clientX : eventOrFlush.clientY;
      if (position !== this.lastResizeCoordinate) this.pendingResizePosition = position;
    }
    if (eventOrFlush !== false) this.flushPendingResize();
    if (layoutDrag !== this.layoutDrag) return;
    this.resizeFrame.cancel();
    this.pendingResizePosition = null;
    this.resizeDocument?.removeEventListener("mousemove", this.resizePane, true);
    this.resizeDocument?.removeEventListener("mouseup", this.resizeStopped, true);
    this.layoutFocusSubscription?.dispose();
    this.layoutFocusSubscription = null;
    this.resizeDockSubscription?.dispose();
    this.resizeDockSubscription = null;
    this.layoutDrag = null;
    if (this.overlay) {
      this.overlay.remove();
      this.overlay = undefined;
    }
    this.resizePreviousSibling = this.resizeNextSibling = null;
    this.resizeDocument = this.resizeWindow = null;
    layoutDrag?.dispose();
  }

  setFlexGrow(size, total) {
    const drag = this.layoutDrag;
    const previous = this.resizePreviousSibling.model;
    const next = this.resizeNextSibling.model;
    const prevScale = previous.getFlexScale();
    const nextScale = next.getFlexScale();
    const totalScale = prevScale + nextScale;
    const scale = totalScale * (size / total);
    if (scale === prevScale) return;
    previous.setFlexScale(scale);
    // A flex observer can close a pane or start another resize synchronously.
    if (drag !== this.layoutDrag) return;
    if (
      !this.hasResizeNeighbors() ||
      this.resizePreviousSibling.model !== previous ||
      this.resizeNextSibling.model !== next
    )
      return this.resizeStopped(false);
    next.setFlexScale(totalScale - scale);
  }

  resizePane({ clientX, clientY, buttons }) {
    if (!(buttons & 1)) {
      return this.resizeStopped();
    }
    if (!this.layoutDrag) return;
    this.lastResizeCoordinate = this.isHorizontal ? clientX : clientY;
    this.pendingResizePosition = this.lastResizeCoordinate;
    this.resizeFrame.schedule(this.resizeWindow, this.flushPendingResize);
  }

  hasResizeNeighbors() {
    return (
      this.isConnected &&
      this.ownerDocument === this.resizeDocument &&
      this.resizeDocument.defaultView === this.resizeWindow &&
      this.previousSibling === this.resizePreviousSibling &&
      this.nextSibling === this.resizeNextSibling &&
      !this.previousSibling.model.isDestroyed?.() &&
      !this.nextSibling.model.isDestroyed?.()
    );
  }

  flushPendingResize() {
    const position = this.pendingResizePosition;
    this.pendingResizePosition = null;
    if (position == null || !this.layoutDrag) return;
    if (!this.hasResizeNeighbors()) return this.resizeStopped(false);

    const dimension = this.isHorizontal ? "clientWidth" : "clientHeight";
    const current = this.resizePreviousSibling[dimension];
    const total = current + this.resizeNextSibling[dimension];
    if (total <= 0) return this.resizeStopped(false);
    const rect = this.resizePreviousSibling.getBoundingClientRect();
    const offset = position - (this.isHorizontal ? rect.left : rect.top) + this.resizeGrabOffset;
    const size = Math.min(total, Math.max(0, offset));
    if (size !== current) this.setFlexGrow(size, total);
  }
}

window.customElements.define("lumine-pane-resize-handle", PaneResizeHandleElement);

function createPaneResizeHandleElement() {
  return document.createElement("lumine-pane-resize-handle");
}

module.exports = {
  createPaneResizeHandleElement,
};
