const { CompositeDisposable } = require("@lumine-code/event-kit");
const { moveWithDeferredResize } = require("../../ui/layout-resize");
const { refreshPaneLayout } = require("./pane-layout");
const { createPaneAxisElement } = require("./pane-axis-element");

function replaceLayout(parent, view, oldView) {
  if (view === oldView || (!oldView && view.parentNode === parent)) return;
  const reference = oldView?.parentNode === parent ? oldView : null;
  if (view.isConnected && parent.isConnected && view.ownerDocument === parent.ownerDocument)
    moveWithDeferredResize(parent, view, reference);
  else parent.insertBefore(view, reference);
  if (oldView?.parentNode === parent) oldView.remove();
}

class PaneContainerElement extends HTMLElement {
  constructor() {
    super();
    this.subscriptions = new CompositeDisposable();
  }

  initialize(model, { views }) {
    this.model = model;
    this.views = views;
    if (this.views == null) {
      throw new Error("Must pass a views parameter when initializing PaneContainerElements");
    }
    this.subscriptions.add(this.model.observeRoot(this.rootChanged.bind(this)));
    return this;
  }

  connectedCallback() {
    this.classList.add("panes");
  }

  connectedMoveCallback() {}

  rootChanged(root) {
    const focusedElement = this.hasFocus() ? this.ownerDocument.activeElement : null;
    const oldView = this.firstChild;
    if (root != null) {
      let renewVisibility = false;
      if (
        oldView?.singlePaneHost &&
        root.orientation &&
        !root.element &&
        root.children.length === 1 &&
        root.children[0].element === oldView.firstElementChild
      ) {
        root.element = oldView;
        oldView.initialize(root, this.views);
        renewVisibility = true;
      }
      const rootView = this.views.getView(root);
      let view = rootView.getLayoutElement?.() ?? rootView;
      if (!root.orientation && this.model.getLocation() === "center") {
        const promote =
          oldView?.model?.promotingChild === root &&
          oldView.firstElementChild === view &&
          oldView.childElementCount === 1;
        if (promote) {
          oldView.holdSinglePane(this.model, this.views);
          renewVisibility = true;
        }
        if (!oldView || oldView.singlePaneHost) {
          const shell = oldView ?? createPaneAxisElement().holdSinglePane(this.model, this.views);
          if (!oldView) this.appendChild(shell);
          replaceLayout(shell, view, shell.firstChild);
          view = shell;
        }
      }
      replaceLayout(this, view, oldView);
      refreshPaneLayout(this, renewVisibility);
      if (
        focusedElement &&
        this.ownerDocument.activeElement === this.ownerDocument.body &&
        this.contains(focusedElement)
      )
        focusedElement.focus({ preventScroll: true });
    } else {
      oldView?.remove();
    }
  }

  hasFocus() {
    return (
      this === this.ownerDocument.activeElement || this.contains(this.ownerDocument.activeElement)
    );
  }
}

window.customElements.define("lumine-pane-container", PaneContainerElement);

function createPaneContainerElement() {
  return document.createElement("lumine-pane-container");
}

module.exports = {
  createPaneContainerElement,
};
