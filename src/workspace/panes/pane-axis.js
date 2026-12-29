const { Emitter, CompositeDisposable } = require("@lumine-code/event-kit");
const Model = require("../../base/model");
const { createPaneAxisElement } = require("./pane-axis-element");

class PaneAxis extends Model {
  static deserialize(state, { deserializers, views }) {
    state.children = state.children.map((childState) => deserializers.deserialize(childState));
    return new PaneAxis(state, views);
  }

  constructor({ orientation, children, flexScale }, viewRegistry) {
    super();
    this.parent = null;
    this.container = null;
    this.orientation = orientation;
    this.viewRegistry = viewRegistry;
    this.emitter = new Emitter();
    this.subscriptionsByChild = new WeakMap();
    this.subscriptions = new CompositeDisposable();
    this.flexScale = flexScale != null ? flexScale : 1;
    this.children = [];
    if (children) {
      for (let child of children) {
        this.addChild(child);
      }
    }
  }

  serialize() {
    return {
      deserializer: "PaneAxis",
      children: this.children.map((child) => child.serialize()),
      orientation: this.orientation,
      flexScale: this.flexScale,
    };
  }

  getElement() {
    if (!this.element) {
      this.element = createPaneAxisElement().initialize(this, this.viewRegistry);
    }
    return this.element;
  }

  getFlexScale() {
    return this.flexScale;
  }

  setFlexScale(flexScale) {
    this.flexScale = flexScale;
    this.emitter.emit("did-change-flex-scale", this.flexScale);
    return this.flexScale;
  }

  getParent() {
    return this.parent;
  }

  setParent(parent) {
    this.parent = parent;
    return this.parent;
  }

  getContainer() {
    return this.container;
  }

  setContainer(container) {
    if (container && container !== this.container) {
      this.container = container;
      this.children.forEach((child) => child.setContainer(container));
    }
  }

  getOrientation() {
    return this.orientation;
  }

  getChildren() {
    return this.children.slice();
  }

  hasChild(child) {
    return this.children.includes(child);
  }

  getPanes() {
    return this.children.flatMap((child) => child.getPanes());
  }

  getItems() {
    return this.children.flatMap((child) => child.getItems());
  }

  onDidAddChild(fn) {
    return this.emitter.on("did-add-child", fn);
  }

  onDidRemoveChild(fn) {
    return this.emitter.on("did-remove-child", fn);
  }

  onDidReplaceChild(fn) {
    return this.emitter.on("did-replace-child", fn);
  }

  onDidDestroy(fn) {
    return this.emitter.once("did-destroy", fn);
  }

  onDidChangeFlexScale(fn) {
    return this.emitter.on("did-change-flex-scale", fn);
  }

  observeFlexScale(fn) {
    fn(this.flexScale);
    return this.onDidChangeFlexScale(fn);
  }

  addChild(child, index = this.children.length) {
    this.container?.dismissPanePresentation();
    const previousParent = child.getParent();
    this.children.splice(index, 0, child);
    child.setParent(this);
    this.subscribeToChild(child);
    try {
      child.setContainer(this.container);
    } catch (error) {
      const currentIndex = this.children.indexOf(child);
      if (currentIndex !== -1 && child.getContainer() !== this.container) {
        this.unsubscribeFromChild(child);
        this.children.splice(currentIndex, 1);
        child.setParent(previousParent);
      }
      throw error;
    }
    if (this.hasChild(child)) return this.emitter.emit("did-add-child", { child, index });
  }

  adjustFlexScale() {
    let total = 0;
    for (const child of this.children) total += child.getFlexScale();
    const count = this.children.length;
    if (total === count) return;
    // Closing the only expanded pane leaves zero-sized neighbors. Reopen
    // them equally instead of persisting an invalid flex ratio.
    for (const child of this.children) {
      const current = child.getFlexScale();
      const scale = total > 0 ? (count * current) / total : 1;
      if (scale !== current) child.setFlexScale(scale);
    }
  }

  removeChild(child, replacing = false) {
    const index = this.children.indexOf(child);
    if (index === -1) {
      throw new Error("Removing non-existent child");
    }

    this.container?.dismissPanePresentation();

    this.unsubscribeFromChild(child);

    this.children.splice(index, 1);
    const collapsing = !replacing && this.children.length === 1;
    if (!collapsing) this.adjustFlexScale();
    this.emitter.emit("did-remove-child", { child, index, collapsing });
    if (collapsing && this.isAlive() && this.children.length === 1) {
      this.reparentLastChild();
    }
  }

  replaceChild(oldChild, newChild) {
    this.container?.dismissPanePresentation();
    this.unsubscribeFromChild(oldChild);
    this.subscribeToChild(newChild);

    newChild.setParent(this);
    newChild.setContainer(this.container);

    const index = this.children.indexOf(oldChild);
    this.children.splice(index, 1, newChild);
    this.emitter.emit("did-replace-child", { oldChild, newChild, index });
  }

  insertChildBefore(currentChild, newChild) {
    const index = this.children.indexOf(currentChild);
    return this.addChild(newChild, index);
  }

  insertChildAfter(currentChild, newChild) {
    const index = this.children.indexOf(currentChild);
    return this.addChild(newChild, index + 1);
  }

  reparentLastChild() {
    const lastChild = this.children[0];
    lastChild.setFlexScale(this.flexScale);
    this.promotingChild = lastChild;
    try {
      this.parent.replaceChild(this, lastChild);
    } finally {
      this.promotingChild = null;
    }
    this.destroy();
  }

  subscribeToChild(child) {
    const subscription = child.onDidDestroy(() => this.removeChild(child));
    this.subscriptionsByChild.set(child, subscription);
    this.subscriptions.add(subscription);
  }

  unsubscribeFromChild(child) {
    const subscription = this.subscriptionsByChild.get(child);
    this.subscriptions.remove(subscription);
    subscription.dispose();
  }

  destroyed() {
    this.subscriptions.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

module.exports = PaneAxis;
