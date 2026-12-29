const { CompositeDisposable } = require("@lumine-code/event-kit");
const { moveWithDeferredResize } = require("../../ui/layout-resize");
const { refreshPaneLayout } = require("./pane-layout");
require("./pane-resize-handle-element");

class PaneAxisElement extends HTMLElement {
  connectedCallback() {
    if (this.singlePaneHost || this.retired) return;
    if (this.subscriptions == null) {
      this.subscriptions = this.subscribeToModel();
    }
    // The parent measures after all children and separators are in place.
    this.model.getChildren().forEach((child, index) => this.childAdded({ child, index }, false));
  }

  disconnectedCallback() {
    if (this.singlePaneHost || this.retired) return;
    this.subscriptions?.dispose();
    this.subscriptions = null;
    this.model.getChildren().forEach((child) => this.childRemoved({ child }));
  }

  connectedMoveCallback() {}

  // Keep the editor at the same DOM depth when its only sibling closes.
  // The retired model must never resolve to the next split's live surface.
  holdSinglePane(container, views) {
    if (this.model?.orientation) {
      this.subscriptions?.dispose();
      this.subscriptions = null;
      const owner = this.model;
      const detached = this.cloneNode(false);
      detached.retired = true;
      detached.model = owner;
      owner.element = detached;
      views.releaseView(owner, this);
    } else {
      this.setOrientation("horizontal");
    }
    this.style.flexGrow = 1;
    this.model = container;
    this.viewRegistry = views;
    this.singlePaneHost = true;
    return this;
  }

  initialize(model, viewRegistry) {
    this.singlePaneHost = false;
    this.model = model;
    this.viewRegistry = viewRegistry;
    if (this.subscriptions == null) {
      this.subscriptions = this.subscribeToModel();
    }
    // A new axis can wrap an already connected pane. Populate only after this
    // destination is connected, so moving the pane never detaches its subtree.
    this.model.getChildren().forEach((child, index) => this.childAdded({ child, index }));

    this.setOrientation(this.model.getOrientation());
    return this;
  }

  setOrientation(orientation) {
    this.classList.toggle("horizontal", orientation === "horizontal");
    this.classList.toggle("pane-row", orientation === "horizontal");
    this.classList.toggle("vertical", orientation === "vertical");
    this.classList.toggle("pane-column", orientation === "vertical");
  }

  subscribeToModel() {
    const subscriptions = new CompositeDisposable();
    subscriptions.add(this.model.onDidAddChild(this.childAdded.bind(this)));
    subscriptions.add(this.model.onDidRemoveChild(this.childRemoved.bind(this)));
    subscriptions.add(this.model.onDidReplaceChild(this.childReplaced.bind(this)));
    subscriptions.add(this.model.observeFlexScale(this.flexScaleChanged.bind(this)));
    return subscriptions;
  }

  isPaneResizeHandleElement(element) {
    return (
      (element != null ? element.nodeName.toLowerCase() : undefined) === "lumine-pane-resize-handle"
    );
  }

  childAdded({ child, index }, refresh = true) {
    let resizeHandle;
    const childView = this.viewRegistry.getView(child);
    const view = childView.getLayoutElement?.() ?? childView;
    if (!this.isConnected && view.isConnected) return;
    const reference = this.children[index * 2] || null;
    if (view === reference) return;
    if (view.isConnected && view.ownerDocument === this.ownerDocument)
      moveWithDeferredResize(this, view, reference);
    else this.insertBefore(view, reference);

    const prevElement = view.previousSibling;
    // if previous element is not pane resize element, then insert new resize element
    if (prevElement != null && !this.isPaneResizeHandleElement(prevElement)) {
      resizeHandle = this.ownerDocument.createElement("lumine-pane-resize-handle");
      this.insertBefore(resizeHandle, view);
    }

    const nextElement = view.nextSibling;
    // if next element isnot resize element, then insert new resize element
    if (nextElement != null && !this.isPaneResizeHandleElement(nextElement)) {
      resizeHandle = this.ownerDocument.createElement("lumine-pane-resize-handle");
      this.insertBefore(resizeHandle, nextElement);
    }
    if (refresh) refreshPaneLayout(this);
  }

  childRemoved({ child, collapsing }) {
    const childView = this.viewRegistry.getView(child);
    const view = childView.getLayoutElement?.() ?? childView;
    if (view.parentNode !== this) return;
    // The first pane has its only separator on the following side.
    const previous = view.previousElementSibling;
    const separator = this.isPaneResizeHandleElement(previous) ? previous : view.nextElementSibling;
    if (this.isPaneResizeHandleElement(separator)) separator.remove();
    view.remove();
    // A surviving pane is about to replace this axis. Measure it there.
    if (!collapsing) refreshPaneLayout(this);
  }

  childReplaced({ index, oldChild, newChild }) {
    let focusedElement;
    if (this.hasFocus()) {
      focusedElement = this.ownerDocument.activeElement;
    }
    const oldChildView = this.viewRegistry.getView(oldChild);
    const newChildView = this.viewRegistry.getView(newChild);
    const oldView = oldChildView.getLayoutElement?.() ?? oldChildView;
    const newView = newChildView.getLayoutElement?.() ?? newChildView;
    if (!this.isConnected && newView.isConnected) return;
    const reference = oldView.parentNode === this ? oldView : this.children[index * 2] || null;
    if (this.isConnected && newView.isConnected && newView.ownerDocument === this.ownerDocument)
      moveWithDeferredResize(this, newView, reference);
    else this.insertBefore(newView, reference);
    // Connecting a wrapping axis already moved oldView into it. A collapsing
    // axis has its surviving child moved out before the obsolete axis goes.
    if (oldView.parentNode === this) oldView.remove();
    refreshPaneLayout(this);
    if (
      focusedElement &&
      this.ownerDocument.activeElement === this.ownerDocument.body &&
      this.contains(focusedElement)
    )
      focusedElement.focus({ preventScroll: true });
  }

  flexScaleChanged(flexScale) {
    this.style.flexGrow = flexScale;
  }

  hasFocus() {
    return (
      this === this.ownerDocument.activeElement || this.contains(this.ownerDocument.activeElement)
    );
  }
}

window.customElements.define("lumine-pane-axis", PaneAxisElement);

function createPaneAxisElement() {
  return document.createElement("lumine-pane-axis");
}

module.exports = {
  createPaneAxisElement,
};
