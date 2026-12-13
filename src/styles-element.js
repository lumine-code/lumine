const { Emitter, CompositeDisposable } = require("@lumine-code/event-kit");

class StylesElement extends HTMLElement {
  constructor() {
    super();
    this.subscriptions = new CompositeDisposable();
    this.emitter = new Emitter();
    this.styleElementClonesByOriginalElement = new Map();
    this.context = null;
  }

  onDidAddStyleElement(callback) {
    this.emitter.on("did-add-style-element", callback);
  }

  onDidRemoveStyleElement(callback) {
    this.emitter.on("did-remove-style-element", callback);
  }

  onDidUpdateStyleElement(callback) {
    this.emitter.on("did-update-style-element", callback);
  }

  connectedCallback() {
    if (this.styleManager) this.subscribe();
  }

  disconnectedCallback() {
    this.subscriptions.dispose();
    this.subscriptions = new CompositeDisposable();
    this.clearStyles();
  }

  connectedMoveCallback() {}

  static get observedAttributes() {
    return ["context"];
  }

  attributeChangedCallback(attrName) {
    if (attrName === "context" && this.styleManager && this.isConnected) {
      return this.contextChanged();
    }
  }

  initialize(styleManager) {
    this.styleManager = styleManager;
    if (this.styleManager == null) {
      throw new Error("Must pass a styleManager parameter when initializing a StylesElement");
    }
    if (this.isConnected) this.subscribe();
  }

  // A style clone has a CSSStyleSheet only after insertion in a live document.
  // Start observing there, including when an existing host is reconnected.
  subscribe() {
    this.context = this.getAttribute("context");
    this.subscriptions.add(
      this.styleManager.observeStyleElements(this.styleElementAdded.bind(this)),
    );
    this.subscriptions.add(
      this.styleManager.onDidRemoveStyleElement(this.styleElementRemoved.bind(this)),
    );
    this.subscriptions.add(
      this.styleManager.onDidUpdateStyleElement(this.styleElementUpdated.bind(this)),
    );
  }

  clearStyles() {
    for (const original of this.styleElementClonesByOriginalElement.keys()) {
      this.styleElementRemoved(original);
    }
  }

  contextChanged() {
    this.clearStyles();
    this.context = this.getAttribute("context");
    for (let styleElement of Array.from(this.styleManager.getStyleElements())) {
      this.styleElementAdded(styleElement);
    }
  }

  styleElementAdded(styleElement) {
    let insertBefore;
    if (!this.styleElementMatchesContext(styleElement)) {
      return;
    }

    const styleElementClone = styleElement.cloneNode(true);
    styleElementClone.sourcePath = styleElement.sourcePath;
    styleElementClone.context = styleElement.context;
    styleElementClone.priority = styleElement.priority;
    this.styleElementClonesByOriginalElement.set(styleElement, styleElementClone);

    const { priority } = styleElement;
    if (priority != null) {
      for (let child of this.children) {
        if (child.priority > priority) {
          insertBefore = child;
          break;
        }
      }
    }

    this.insertBefore(styleElementClone, insertBefore);
    if (styleElement.attachSheet) {
      styleElementClone.sheetSubscription = styleElement.attachSheet(styleElementClone.sheet);
    }
    this.emitter.emit("did-add-style-element", styleElementClone);
  }

  styleElementRemoved(styleElement) {
    const styleElementClone = this.styleElementClonesByOriginalElement.get(styleElement);
    if (!styleElementClone) return;
    this.styleElementClonesByOriginalElement.delete(styleElement);
    styleElementClone.sheetSubscription?.dispose();
    styleElementClone.remove();
    this.emitter.emit("did-remove-style-element", styleElementClone);
  }

  styleElementUpdated(styleElement) {
    if (!this.styleElementMatchesContext(styleElement)) {
      return;
    }

    const styleElementClone = this.styleElementClonesByOriginalElement.get(styleElement);
    styleElementClone.textContent = styleElement.textContent;
    this.emitter.emit("did-update-style-element", styleElementClone);
  }

  styleElementMatchesContext(styleElement) {
    return this.context == null || styleElement.context === this.context;
  }
}

window.customElements.define("lumine-styles", StylesElement);

function createStylesElement() {
  return document.createElement("lumine-styles");
}

module.exports = {
  createStylesElement,
};
