const path = require("path");
const { moveWithSelection } = require("../../ui/layout-resize");
const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");

// Keep a small working set of inactive layouts. Count only the rendered
// text and syntax tags, without querying the DOM or scanning the document.
// One dense editor can use the entire allowance and still return directly.
const MAX_INACTIVE_EDITORS = 8;
const MAX_INACTIVE_TAGS = 16384;
const MAX_INACTIVE_TEXT = 65536;

function renderedSize(component) {
  let tags = 0;
  let text = 0;
  for (const line of component.renderedScreenLines) {
    tags += line.tags.length;
    text += line.lineText.length;
    if (tags > MAX_INACTIVE_TAGS || text > MAX_INACTIVE_TEXT) break;
  }
  return { tags, text };
}

// A retained editor's descendants are already excluded from input and
// accessibility by content-visibility. Keep the host neutral too, without
// changing an inherited property on every syntax token. Respect package
// overrides, including a new tab index installed while the tab was hidden.
const defaultTabStops = new WeakSet();

function releaseLayout(view) {
  if (defaultTabStops.delete(view) && !view.hasAttribute("tabindex")) view.tabIndex = -1;
  view.removeAttribute("data-pane-layout-inactive");
}

function choseAnotherTarget(document, previous) {
  const current = document.activeElement;
  return (
    current &&
    current !== previous &&
    current !== document.body &&
    current !== document.documentElement
  );
}

class PaneElement extends HTMLElement {
  #activation = 0;
  #fallbackView;
  #fileProgress;
  #retainedEditors = new Map();
  #lastHidden = new WeakMap();
  #reuseUntil = MAX_INACTIVE_EDITORS;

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
        if (view !== this.#fallbackView) view.focus();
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

  beginFileProgress(filePath) {
    this.#fileProgress?.dispose();
    if (!this.isConnected) return;
    const owner = this.ownerDocument.defaultView;
    let bar;
    const timer = owner.setTimeout(() => {
      if (this.#fileProgress !== pending || !this.isConnected) return;
      bar = this.ownerDocument.createElement("div");
      bar.className = "pane-file-progress loading-indicator";
      bar.dataset.loadingReady = "";
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-label", `Opening ${path.basename(filePath)}`);
      this.append(bar);
    }, 200);
    const pending = new Disposable(() => {
      owner.clearTimeout(timer);
      bar?.remove();
      if (this.#fileProgress === pending) this.#fileProgress = null;
    });
    this.#fileProgress = pending;
    return pending;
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
  // keystrokes in this pane. A view can also move focus to a separate field.
  focusActiveView() {
    this.#focusView(this.getActiveView());
  }

  #focusView(view, preserveScroll = false) {
    const activation = this.#activation;
    if (view) {
      const document = this.ownerDocument;
      const previous = document.activeElement;
      if (preserveScroll && view.localName === "lumine-text-editor")
        view.focus({ preventScroll: true });
      else view.focus();
      if (
        activation !== this.#activation ||
        view.contains(document.activeElement) ||
        choseAnotherTarget(document, previous)
      )
        return;
    }
    // The pane's focus handler must not retry a no-op on the same item.
    const fallback = this.#fallbackView;
    this.#fallbackView = view;
    try {
      this.focus({ preventScroll: true });
    } finally {
      this.#fallbackView = fallback;
    }
  }

  activated() {
    const previous = this.isActivating;
    this.isActivating = true;
    try {
      // Don't steal focus from children.
      if (!this.hasFocus()) this.focusActiveView();
    } finally {
      this.isActivating = previous;
    }
  }

  activeStatusChanged(active) {
    if (active) {
      this.classList.add("active");
    } else {
      this.classList.remove("active");
    }
  }

  updateActiveItemPath(item, activation) {
    const itemPath = typeof item?.getPath === "function" ? item.getPath() : null;
    if (activation !== this.#activation) return;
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
    // Providers, subscriptions and attachment hooks can synchronously switch
    // the pane, even back to this same item. Only the newest call may commit.
    if (this.model.getActiveItem() !== item) return;
    const activation = ++this.#activation;
    const previousPath = this.changePathDisposable;
    this.changePathDisposable = null;
    previousPath?.dispose();
    if (activation !== this.#activation) return;
    if (item == null) {
      this.updateActiveItemPath(null, activation);
      if (this.visibleItemView?.parentNode === this.itemViews)
        this.visibleItemView.removeAttribute("data-active-pane-item");
      return;
    }
    const previousFocus = this.ownerDocument.activeElement;
    const hasFocus = this.contains(previousFocus);
    const movingView = this.model.movingItem && this.views.getView(this.model.movingItem);
    const retainsMovingFocus = movingView?.contains(this.ownerDocument.activeElement);
    const itemView = this.views.getView(item);
    if (activation !== this.#activation) return;
    this.updateActiveItemPath(item, activation);
    if (activation !== this.#activation) return;
    if (typeof item.getPath === "function" && typeof item.onDidChangePath === "function") {
      const subscription = item.onDidChangePath(() => {
        if (activation === this.#activation) this.updateActiveItemPath(item, activation);
      });
      if (activation !== this.#activation) {
        subscription?.dispose();
        return;
      }
      this.changePathDisposable = subscription;
    }

    this.itemViewsByItem.set(item, itemView);
    if (!this.itemViews.contains(itemView)) {
      if (
        itemView.isConnected &&
        this.itemViews.isConnected &&
        itemView.ownerDocument === this.itemViews.ownerDocument
      )
        moveWithSelection(this.itemViews, itemView, null);
      else this.itemViews.appendChild(itemView);
    }
    try {
      if (activation === this.#activation) this.views.didAttachPaneItem(item, this.model, itemView);
    } finally {
      // The model has selected an item even if a presentation hook throws.
      // Settle its view before propagating the error to the caller.
      this.#commitItemView(activation, itemView, movingView);
    }
    if (
      activation === this.#activation &&
      hasFocus &&
      !retainsMovingFocus &&
      !choseAnotherTarget(this.ownerDocument, previousFocus) &&
      !itemView.contains(this.ownerDocument.activeElement)
    ) {
      // The pane already owned focus. Preserve the surrounding viewport
      // while the editor restores its own scroll position and hidden input.
      this.#focusView(itemView, true);
    }
  }

  #commitItemView(activation, itemView, movingView) {
    // A custom element can activate a third item from its attribute or
    // visibility callbacks. Never scan all the background tabs.
    const previous = this.visibleItemView;
    if (
      activation === this.#activation &&
      previous &&
      previous !== itemView &&
      previous.parentNode === this.itemViews
    ) {
      previous.removeAttribute("data-active-pane-item");
      if (activation === this.#activation && previous !== movingView)
        this.hideItemView(previous, itemView);
    }
    if (activation !== this.#activation) {
      // The nested activation only knew about the previously visible view.
      // Hide our new root if it stayed here, without touching a moved one.
      if (itemView !== this.visibleItemView && itemView.parentNode === this.itemViews)
        this.hideItemView(itemView);
      return;
    }
    this.visibleItemView = itemView;
    itemView.setAttribute("data-active-pane-item", "");
    if (activation === this.#activation && this.attached) this.showItemView(itemView);
  }

  showItemView(itemView) {
    this.#retainedEditors.delete(itemView);
    releaseLayout(itemView);
    if (itemView.style.display === "none") {
      if (itemView.localName === "lumine-text-editor") itemView.component?.preparePaneReveal();
      itemView.style.display = this.inlineDisplayStyles.get(itemView) ?? "";
    }
  }

  hideItemView(itemView, incoming) {
    if (itemView.localName === "div" && itemView.hasAttribute("data-retain-pane-layout")) {
      itemView.setAttribute("data-pane-layout-inactive", "");
      return;
    }
    if (
      incoming &&
      itemView.localName === "lumine-text-editor" &&
      itemView.component?.nativeScroll
    ) {
      this.#retainLayout(itemView, incoming);
      return;
    }
    this.#retainedEditors.delete(itemView);
    const inlineDisplayStyle = itemView.style.display;
    if (inlineDisplayStyle !== "none") {
      if (inlineDisplayStyle != null) {
        this.inlineDisplayStyles.set(itemView, inlineDisplayStyle);
      }
      itemView.style.display = "none";
    }
    releaseLayout(itemView);
  }

  #retainLayout(view, incoming) {
    const retained = this.#retainedEditors;
    // Never collapse the incoming editor just before it receives focus.
    retained.delete(incoming);
    retained.delete(view);
    // A one-way scan through many files only needs a direct return. A
    // revisit within the window also keeps the other recent tabs ready.
    const visit = this.#activation;
    const previous = this.#lastHidden.get(incoming);
    if (previous != null && visit - previous <= MAX_INACTIVE_EDITORS)
      this.#reuseUntil = visit + MAX_INACTIVE_EDITORS;
    this.#lastHidden.set(view, visit);
    retained.set(view, { visit, ...renderedSize(view.component) });
    let tags = 0;
    let text = 0;
    for (const size of retained.values()) {
      tags += size.tags;
      text += size.text;
    }
    for (const [oldest, size] of retained) {
      if (
        retained.size === 1 ||
        (visit <= this.#reuseUntil &&
          visit - size.visit < MAX_INACTIVE_EDITORS &&
          tags <= MAX_INACTIVE_TAGS &&
          text <= MAX_INACTIVE_TEXT)
      )
        break;
      tags -= size.tags;
      text -= size.text;
      retained.delete(oldest);
      if (oldest.parentNode === this.itemViews) this.hideItemView(oldest);
    }
    if (retained.has(view) && view.parentNode === this.itemViews) {
      if (view.getAttribute("tabindex") === "-1") {
        defaultTabStops.add(view);
        view.removeAttribute("tabindex");
        if (!retained.has(view) || view.parentNode !== this.itemViews) return;
      }
      view.setAttribute("data-pane-layout-inactive", "");
    }
  }

  itemRemoved({ item, index: _index, destroyed: _destroyed, moved, retainView }) {
    this.itemViewsByItem.delete(item);
    const viewToRemove = this.views.getView(item);
    if (viewToRemove) {
      this.#retainedEditors.delete(viewToRemove);
      this.#lastHidden.delete(viewToRemove);
      if (viewToRemove.parentNode === this.itemViews)
        viewToRemove.removeAttribute("data-active-pane-item");
      const hadFocus = viewToRemove.contains(this.ownerDocument.activeElement);
      if (this.visibleItemView === viewToRemove) this.visibleItemView = null;
      if (!retainView && (!moved || viewToRemove.parentNode === this.itemViews))
        viewToRemove.remove();
      if (!viewToRemove.parentNode) releaseLayout(viewToRemove);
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
    this.#activation++;
    this.#retainedEditors.clear();
    this.#fileProgress?.dispose();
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
