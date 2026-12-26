const path = require("path");
const { CompositeDisposable } = require("@lumine-code/event-kit");

class PaneElement extends HTMLElement {
  constructor() {
    super();
    this.attached = false;
    this.subscriptions = new CompositeDisposable();
    this.inlineDisplayStyles = new WeakMap();
    this.itemViewsByItem = new Map();
    this.subscribeToDOMEvents();
    this.itemViews = this.ownerDocument.createElement("div");
  }

  connectedCallback() {
    this.initializeContent();
    this.attached = true;
    // Splitting a pane replaces it with an axis containing it, so a pane
    // element is detached and reattached mid-operation. `activeItemChanged`
    // hides the outgoing view unconditionally but only shows the incoming one
    // while attached, so an item that changed during that window has to be
    // shown here -- otherwise the pane comes back blank.
    if (this.visibleItemView) {
      this.showItemView(this.visibleItemView);
    }
    if (this.model.isFocused()) {
      // Collapsing an axis reparents the pane it leaves behind, so this runs
      // for the surviving pane every time a split is closed.
      this.focusActiveView();
    }
  }

  disconnectedCallback() {
    this.attached = false;
  }

  connectedMoveCallback() {}

  adoptedCallback() {
    if (!this.model || !this.views) return;
    for (const [item, view] of this.itemViewsByItem)
      if (this.itemViews.contains(view)) this.views.didAttachPaneItem(item, this.model, view);
  }

  initializeContent() {
    // `observeActive()` runs during initialization, before this element is
    // connected. Preserve the class it applies so a restored active pane does
    // not lose its focused-tab styling when it enters the DOM.
    this.classList.add("pane");
    this.setAttribute("tabindex", -1);
    // Reconnecting a pane during split/layout changes must not move itemViews
    // past package overlays appended after it or break the tab bar's adjacency.
    if (this.itemViews.parentNode !== this) this.appendChild(this.itemViews);
    this.itemViews.setAttribute("class", "item-views");
  }

  subscribeToDOMEvents() {
    const handleFocus = (event) => {
      if (!(this.isActivating || this.model.isDestroyed() || this.contains(event.relatedTarget))) {
        this.model.focus();
      }
      if (event.target !== this) return;
      const view = this.getActiveView();
      if (view) {
        view.focus();
        event.stopPropagation();
      }
    };
    const handleBlur = (event) => {
      // A blur with no successor (relatedTarget null, focus fell to `body`)
      // is not the user leaving this pane. Chromium fires one while it
      // unfocuses a subtree that is about to be detached -- the blur arrives
      // before the detach, so the tree still looks connected -- and that is
      // exactly what collapsing an axis does to the surviving pane.
      // `connectedCallback` restores focus from the model's `focused` claim
      // after that reparent, so only a blur that says which element took focus
      // may clear the claim it restores from.
      if (event.relatedTarget && !this.contains(event.relatedTarget)) {
        this.model.blur();
      }
    };
    this.addEventListener("focus", handleFocus, { capture: true });
    this.addEventListener("blur", handleBlur, { capture: true });
  }

  initialize(model, { views, applicationDelegate }) {
    this.model = model;
    this.views = views;
    this.applicationDelegate = applicationDelegate;
    if (this.views == null) {
      throw new Error("Must pass a views parameter when initializing PaneElements");
    }
    if (this.applicationDelegate == null) {
      throw new Error("Must pass an applicationDelegate parameter when initializing PaneElements");
    }
    this.subscriptions.add(this.model.onDidActivate(this.activated.bind(this)));
    this.subscriptions.add(this.model.observeActive(this.activeStatusChanged.bind(this)));
    this.subscriptions.add(this.model.observeActiveItem(this.activeItemChanged.bind(this)));
    this.subscriptions.add(this.model.onDidRemoveItem(this.itemRemoved.bind(this)));
    this.subscriptions.add(this.model.onDidDestroy(this.paneDestroyed.bind(this)));
    this.subscriptions.add(this.model.observeFlexScale(this.flexScaleChanged.bind(this)));
    this.subscriptions.add(
      this.model.config.observe("core.showEmptyPaneLogo", (visible) => {
        this.classList.toggle("empty-pane-logo-visible", visible);
      }),
    );
    return this;
  }

  getModel() {
    return this.model;
  }

  // Temporary presentations retain a slot in the model's split layout.
  getLayoutElement() {
    return this.layoutElement ?? this;
  }

  // Focus the active item's view, falling back to this element for a pane with
  // nothing to show. Focusing this element instead only reaches the item
  // through `handleFocus`, and a `focus()` call fires no event at all while the
  // window is not the focused one -- which is exactly the state a native menu
  // leaves the renderer in. So `Close Pane` from a menu used to park focus on
  // the bare pane element: the surviving pane was active, drew no cursor and
  // took no keystrokes.
  //
  // The fallback also has to catch a view that merely ignores `focus()` -- an
  // item whose root is a plain unfocusable element. Closing a split reparents
  // this pane, which silently drops focus on `body`, and a no-op `view.focus()`
  // would leave it there: no element in the workspace focused, no keymap
  // context beyond `body`. The pane element itself (tabindex -1) is what keeps
  // keystrokes in this pane, so take it whenever the view did not take focus.
  focusActiveView() {
    const view = this.getActiveView();
    if (view) {
      view.focus();
      if (view.contains(this.ownerDocument.activeElement)) return;
    }
    this.focus();
  }

  activated() {
    this.isActivating = true;
    if (!this.hasFocus()) {
      // Don't steal focus from children.
      this.focusActiveView();
    }
    this.isActivating = false;
  }

  activeStatusChanged(active) {
    if (active) {
      this.classList.add("active");
    } else {
      this.classList.remove("active");
    }
  }

  updateActiveItemPath(item) {
    const itemPath = typeof item?.getPath === "function" ? item.getPath() : null;
    if (!itemPath) {
      delete this.dataset.activeItemName;
      delete this.dataset.activeItemPath;
      return;
    }

    // Both attributes are selector inputs. Switching items should never
    // clear and reapply an unchanged name or path.
    const name = path.basename(itemPath);
    if (this.dataset.activeItemName !== name) this.dataset.activeItemName = name;
    if (this.dataset.activeItemPath !== itemPath) this.dataset.activeItemPath = itemPath;
  }

  activeItemChanged(item) {
    // Inactive roots stay mounted. Expose selection independently of display
    // and focus so themes can relate only the current view to its tab.
    if (this.visibleItemView?.parentNode === this.itemViews)
      this.visibleItemView.removeAttribute("data-active-pane-item");
    this.changePathDisposable?.dispose();
    this.changePathDisposable = null;
    if (item == null) {
      this.updateActiveItemPath(null);
      return;
    }
    const hasFocus = this.hasFocus();
    const movingView = this.model.movingItem && this.views.getView(this.model.movingItem);
    const retainsMovingFocus = movingView?.contains(this.ownerDocument.activeElement);
    const itemView = this.views.getView(item);
    this.updateActiveItemPath(item);
    if (typeof item.getPath === "function" && typeof item.onDidChangePath === "function") {
      this.changePathDisposable = item.onDidChangePath(() => {
        if (this.model.getActiveItem() === item) this.updateActiveItemPath(item);
      });
    }

    if (!this.itemViews.contains(itemView)) {
      if (
        itemView.isConnected &&
        this.itemViews.isConnected &&
        itemView.ownerDocument === this.itemViews.ownerDocument
      )
        this.itemViews.moveBefore(itemView, null);
      else this.itemViews.appendChild(itemView);
    }
    this.itemViewsByItem.set(item, itemView);
    this.views.didAttachPaneItem(item, this.model, itemView);
    // Exactly one view is ever shown, so hiding the one that was showing beats
    // walking every view the pane has accumulated — that walk turns switching
    // tabs into work proportional to how many items have been opened.
    if (
      this.visibleItemView &&
      this.visibleItemView !== itemView &&
      this.visibleItemView !== movingView &&
      this.visibleItemView.parentNode === this.itemViews
    ) {
      this.hideItemView(this.visibleItemView);
    }
    this.visibleItemView = itemView;
    itemView.setAttribute("data-active-pane-item", "");
    if (this.attached) {
      this.showItemView(itemView);
    }
    if (hasFocus && !retainsMovingFocus && !itemView.contains(this.ownerDocument.activeElement)) {
      itemView.focus();
    }
  }

  showItemView(itemView) {
    const inlineDisplayStyle = this.inlineDisplayStyles.get(itemView);
    if (inlineDisplayStyle != null) {
      itemView.style.display = inlineDisplayStyle;
    } else {
      itemView.style.display = "";
    }
  }

  hideItemView(itemView) {
    const inlineDisplayStyle = itemView.style.display;
    if (inlineDisplayStyle !== "none") {
      if (inlineDisplayStyle != null) {
        this.inlineDisplayStyles.set(itemView, inlineDisplayStyle);
      }
      itemView.style.display = "none";
    }
  }

  itemRemoved({ item, index: _index, destroyed: _destroyed, moved, retainView }) {
    this.itemViewsByItem.delete(item);
    const viewToRemove = this.views.getView(item);
    if (viewToRemove) {
      if (viewToRemove.parentNode === this.itemViews)
        viewToRemove.removeAttribute("data-active-pane-item");
      const hadFocus = viewToRemove.contains(this.ownerDocument.activeElement);
      if (this.visibleItemView === viewToRemove) this.visibleItemView = null;
      if (!retainView && (!moved || viewToRemove.parentNode === this.itemViews))
        viewToRemove.remove();
      // Removing the focused element drops focus on `body` without firing any
      // blur event, so nothing downstream can notice. This is how destroying
      // the last item used to unfocus the workspace: `activeItemChanged(null)`
      // has no view to hand focus to, and nothing else ran. Hand it back to
      // this pane -- the next active view when one exists, the pane element
      // itself for a pane that is now empty. A caller that moves focus after
      // the removal (moving an item activates the destination pane) still wins:
      // it runs after this does.
      if (hadFocus && !moved && !this.model.isDestroyed()) this.focusActiveView();
    }
  }

  paneDestroyed() {
    if (this.visibleItemView?.parentNode === this.itemViews)
      this.visibleItemView.removeAttribute("data-active-pane-item");
    this.itemViewsByItem.clear();
    this.subscriptions.dispose();
    this.changePathDisposable?.dispose();
    this.changePathDisposable = null;
  }

  flexScaleChanged(flexScale) {
    this.style.flexGrow = flexScale;
  }

  getActiveView() {
    return this.views.getView(this.model.getActiveItem());
  }

  hasFocus() {
    return (
      this === this.ownerDocument.activeElement || this.contains(this.ownerDocument.activeElement)
    );
  }
}

function createPaneElement() {
  return document.createElement("lumine-pane");
}

window.customElements.define("lumine-pane", PaneElement);

module.exports = {
  createPaneElement,
};
