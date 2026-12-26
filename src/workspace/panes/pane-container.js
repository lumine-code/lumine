const { find } = require("@lumine-code/underscore-plus");
const { Emitter, CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { fileEditorForItem, embeddedEditorForItem } = require("../items/item-text-editors");
const { confirmItemsClose } = require("./pane-item-close-batch");
const PaneItemSaveBatch = require("./pane-item-save-batch");
const Pane = require("./pane");
const ItemRegistry = require("../items/item-registry");
const completeCleanup = require("../../base/complete-cleanup");
const { createPaneContainerElement } = require("./pane-container-element");

const SERIALIZATION_VERSION = 1;
const STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY = 100;
let activeStateTransaction = null;

// Follow the live split tree in layout order. A pane can change owners
// before its old container replaces the root during a window transfer.
function firstPaneItem(node, container) {
  if (node instanceof Pane) {
    if (node.isAlive() && node.getContainer() === container) return node.itemAtIndex(0);
    return;
  }
  for (const child of node.children) {
    const item = firstPaneItem(child, container);
    if (item !== undefined) return item;
  }
}

module.exports = class PaneContainer {
  constructor(params) {
    this.workspace = params.workspace;
    this.globalItemRegistry = params.globalItemRegistry;
    let applicationDelegate, deserializerManager, notificationManager;
    ({
      config: this.config,
      applicationDelegate,
      notificationManager,
      deserializerManager,
      viewRegistry: this.viewRegistry,
      location: this.location = "center",
    } = params);
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.itemRegistry = this.globalItemRegistry ?? new ItemRegistry();
    this.alive = true;
    this.paneActivationOrder = new Set();
    this.activeStateTransaction = null;
    this.stoppedChangingActivePaneItemTimeout = null;

    this.setRoot(
      new Pane({
        container: this,
        config: this.config,
        applicationDelegate,
        notificationManager,
        deserializerManager,
        viewRegistry: this.viewRegistry,
      }),
    );
    this.didActivatePane(this.getRoot());
  }

  getLocation() {
    return this.location;
  }

  /**
   * @public
   * @status public
   *
   * Get the editor window presenting this container.
   * @returns {EditorWindow|null} The presentation, or null before attachment.
   * @category Pane Container Details
   */
  getWindow() {
    return this.editorWindow ?? null;
  }

  /** @private Prevent unrelated pane mutations from invalidating a pending presentation transfer. */
  assertMutable() {
    if (
      this.workspace?.windowOperations?.has(this.getWindow()) &&
      !this.workspace.windowMutationDepth
    )
      throw new Error("The editor window is completing a pane operation.");
  }

  getElement() {
    return this.element != null
      ? this.element
      : (this.element = createPaneContainerElement().initialize(this, {
          views: this.viewRegistry,
        }));
  }

  destroy() {
    this.dismissPanePresentation();
    this.alive = false;
    completeCleanup(
      [
        ...this.getRoot()
          .getPanes()
          .map((pane) => () => pane.destroy()),
        () => this.cancelStoppedChangingActivePaneItemTimeout(),
        () => this.subscriptions.dispose(),
        () => this.emitter.dispose(),
      ],
      "Unable to finish destroying the pane container",
    );
  }

  isAlive() {
    return this.alive;
  }

  isDestroyed() {
    return !this.isAlive();
  }

  serialize(_params) {
    return {
      deserializer: "PaneContainer",
      version: SERIALIZATION_VERSION,
      root: this.root ? this.root.serialize() : null,
      activePaneId: this.activePane.id,
    };
  }

  deserialize(state, deserializerManager) {
    if (state.version !== SERIALIZATION_VERSION) return;
    const previousRoot = this.root;
    const previousActivePane = this.activePane;
    const previousActivationOrder = this.paneActivationOrder;
    const retired = this.getPanes().flatMap((pane) =>
      pane.getItems().map((item) => ({ pane, item })),
    );
    try {
      for (const { pane, item } of retired) this.unregisterItem(item, pane);
      this.paneActivationOrder = new Set();
      this.setRoot(deserializerManager.deserialize(state.root));
    } catch (error) {
      if (this.root !== previousRoot) throw error;
      this.activePane = previousActivePane;
      this.paneActivationOrder = previousActivationOrder;
      completeCleanup(
        retired.map(({ pane, item }) => () => {
          if (pane.hasAttachedItem(item) && !this.itemRegistry.hasItem(item, pane))
            this.registerItem(item, pane);
        }),
        "Unable to restore the previous pane item registrations",
        [error],
      );
    }
    const activePane =
      find(this.getRoot().getPanes(), (pane) => pane.id === state.activePaneId) ||
      this.getPanes()[0];
    if (this.shouldDestroyEmptyPanes()) this.destroyEmptyPanes();
    const restoredActivePane = activePane.isAlive() ? activePane : this.getPanes()[0];
    // A restored layout starts a new activation order without retaining panes
    // from the previous layout or activating views while deserializing.
    this.paneActivationOrder = new Set([restoredActivePane]);
    if (restoredActivePane !== this.activePane) {
      // Views can subscribe while setRoot() installs the restored panes. Tell
      // them which pane won without emitting did-activate and stealing focus.
      this.activePane = restoredActivePane;
      this.emitter.emit("did-change-active-pane", this.activePane);
      this.didChangeActiveItemOnPane(this.activePane, this.activePane.getActiveItem());
    }
  }

  onDidChangeRoot(fn) {
    return this.emitter.on("did-change-root", fn);
  }

  observeRoot(fn) {
    fn(this.getRoot());
    return this.onDidChangeRoot(fn);
  }

  onDidAddPane(fn) {
    return this.emitter.on("did-add-pane", fn);
  }

  onDidTransferPaneItem(fn) {
    return this.emitter.on("did-transfer-pane-item", fn);
  }

  didTransferPaneItem() {
    this.emitter.emit("did-transfer-pane-item");
  }

  observePanes(fn) {
    for (let pane of this.getPanes()) {
      fn(pane);
    }
    return this.onDidAddPane(({ pane }) => fn(pane));
  }

  onDidDestroyPane(fn) {
    return this.emitter.on("did-destroy-pane", fn);
  }

  onWillDestroyPane(fn) {
    return this.emitter.on("will-destroy-pane", fn);
  }

  onDidChangeActivePane(fn) {
    return this.emitter.on("did-change-active-pane", fn);
  }

  onDidActivatePane(fn) {
    return this.emitter.on("did-activate-pane", fn);
  }

  onWillActivatePane(fn) {
    return this.emitter.on("will-activate-pane", fn);
  }

  observeActivePane(fn) {
    fn(this.getActivePane());
    return this.onDidChangeActivePane(fn);
  }

  onDidAddPaneItem(fn) {
    return this.emitter.on("did-add-pane-item", fn);
  }

  observePaneItems(fn) {
    for (let item of this.getPaneItems()) {
      fn(item);
    }
    return this.onDidAddPaneItem(({ item }) => fn(item));
  }

  onDidChangeActivePaneItem(fn) {
    return this.emitter.on("did-change-active-pane-item", fn);
  }

  onDidStopChangingActivePaneItem(fn) {
    return this.emitter.on("did-stop-changing-active-pane-item", fn);
  }

  observeActivePaneItem(fn) {
    fn(this.getActivePaneItem());
    return this.onDidChangeActivePaneItem(fn);
  }

  onWillDestroyPaneItem(fn) {
    return this.emitter.on("will-destroy-pane-item", fn);
  }

  onDidDestroyPaneItem(fn) {
    return this.emitter.on("did-destroy-pane-item", fn);
  }

  getRoot() {
    return this.root;
  }

  setRoot(root) {
    this.assertMutable();
    this.dismissPanePresentation();
    const previousRoot = this.root;
    const previousParent = root.getParent();
    this.root = root;
    root.setParent(this);
    try {
      root.setContainer(this);
    } catch (error) {
      if (this.root !== root) throw error;
      this.root = previousRoot;
      previousRoot?.setParent(this);
      if (root !== previousRoot) root.setParent(previousParent);
      const previousPanes = new Set(previousRoot?.getPanes());
      completeCleanup(
        root
          .getPanes()
          .flatMap((pane) =>
            previousPanes.has(pane)
              ? []
              : pane.getItems().map((item) => () => this.unregisterItem(item, pane)),
          ),
        "Unable to restore the previous pane root",
        [error],
      );
    }
    this.emitter.emit("did-change-root", this.root);
    if (this.getActivePane() == null && this.root instanceof Pane) {
      this.didActivatePane(this.root);
    }
  }

  replaceChild(oldChild, newChild) {
    if (oldChild !== this.root) {
      throw new Error("Replacing non-existent child");
    }
    this.setRoot(newChild);
  }

  getPanes() {
    if (this.alive) {
      return this.getRoot().getPanes();
    } else {
      return [];
    }
  }

  /**
   * @public
   * @status extended
   *
   * Check whether the current layout contains a pane.
   * @param {Pane} pane - A pane whose membership to check.
   * @returns {Boolean} Whether the pane belongs to the current layout.
   */
  hasPane(pane) {
    if (!this.alive || !(pane instanceof Pane) || pane.getContainer() !== this) return false;
    let node = pane;
    while (node !== this.root) {
      const parent = node.getParent();
      // Removed or replaced children can still point at their former parent.
      if (!parent?.hasChild?.(node)) return false;
      node = parent;
    }
    return true;
  }

  /**
   * @public
   * @status extended
   *
   * Present one pane independently of its split layout without recreating or
   * disconnecting its live view. The caller owns its visual positioning.
   * Visual navigation treats it as the container's only pane and uses the
   * container's bounds when finding neighboring docks.
   * Activating a different pane or changing the split layout ends the presentation.
   * @param {Pane} pane - A pane in this connected container.
   * @returns {Object} A handle with element, slot, dispose() and onDidDispose(callback).
   * @category Pane Presentation
   */
  presentPane(pane) {
    this.assertMutable();
    if (this.presentingPane || this.dismissingPanePresentation)
      throw new Error("A pane presentation is already being changed.");
    if (!this.isAlive() || !this.getPanes().includes(pane) || pane.isDestroyed())
      throw new Error("A pane presentation requires a live pane in this container.");
    const element = pane.getElement();
    if (!element.isConnected || !this.getElement().contains(element))
      throw new Error("A pane presentation requires a connected pane view.");
    if (this.getPresentedPane() === pane) return this.panePresentation;
    this.presentingPane = true;
    try {
      this.dismissPanePresentation();
      if (this.getActivePane() !== pane) pane.activate();
      // Activation and previous-owner cleanup notify package code. A listener
      // may close, move or select another pane before this call resumes.
      if (
        !this.isAlive() ||
        pane.isDestroyed() ||
        pane.getContainer() !== this ||
        this.getActivePane() !== pane ||
        !this.getPanes().includes(pane) ||
        !element.isConnected ||
        !this.getElement().contains(element)
      )
        throw new Error("The pane changed while its presentation was being activated.");
      const PanePresentation = require("./pane-presentation");
      return (this.panePresentation = new PanePresentation(this, pane));
    } finally {
      this.presentingPane = false;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get the pane currently representing this container's visible presentation.
   * @returns {Pane|null} The presented pane, or null for the normal split layout.
   * @category Pane Presentation
   */
  getPresentedPane() {
    return this.panePresentation?.pane ?? null;
  }

  /** @private */
  dismissPanePresentation() {
    const previous = this.dismissingPanePresentation;
    this.dismissingPanePresentation = true;
    try {
      this.panePresentation?.dispose();
    } finally {
      this.dismissingPanePresentation = previous;
    }
  }

  getPaneItems() {
    return this.getRoot().getItems();
  }

  /** @private First item in layout order, skipping empty panes. */
  getFirstPaneItem() {
    if (this.alive) return firstPaneItem(this.root, this);
  }

  /**
   * @public
   * @status extended
   *
   * Check for items across the panes in this container.
   * @returns {Boolean} True if at least one pane holds an item.
   * @category Pane Items
   */
  hasPaneItems() {
    return this.getFirstPaneItem() !== undefined;
  }

  getActivePane() {
    return this.activePane;
  }

  getActivePaneItem() {
    return this.getActivePane().getActiveItem();
  }

  /**
   * @public
   * @status public
   *
   * Get the file-content editor of this container's active item.
   * @returns {TextEditor|undefined} The editor, including a notebook's backing source.
   * @category Text Editors
   */
  getActiveFileTextEditor() {
    return fileEditorForItem(this.getActivePaneItem());
  }

  /**
   * @public
   * @status public
   *
   * Get the editor being edited inside this container's active item.
   * @returns {TextEditor|undefined} The editor, including an active notebook cell.
   * @category Text Editors
   */
  getActiveEmbeddedTextEditor() {
    return embeddedEditorForItem(this.getActivePaneItem());
  }

  /**
   * @public
   * @status public
   *
   * Observe this window-local active file-content editor.
   * @param {Function} callback - Receives the current and future TextEditor or undefined.
   * @returns {Disposable} Removes the observation.
   * @category Event Subscription
   */
  observeActiveFileTextEditor(callback) {
    return this.observeItemTextEditor(fileEditorForItem, callback);
  }

  /**
   * @public
   * @status public
   *
   * Observe the active editable editor inside this container's active item.
   * @param {Function} callback - Receives the current and future TextEditor or undefined.
   * @returns {Disposable} Removes the observation.
   * @category Event Subscription
   */
  observeActiveEmbeddedTextEditor(callback) {
    return this.observeItemTextEditor(embeddedEditorForItem, callback);
  }

  /** @private */
  observeItemTextEditor(resolve, callback) {
    let previous = Symbol("unobserved");
    let nested;
    const update = () => {
      const editor = resolve(this.getActivePaneItem());
      if (editor !== previous) {
        previous = editor;
        callback(editor);
      }
    };
    const subscriptions = new CompositeDisposable();
    let generation = 0;
    const select = () => {
      const owner = ++generation;
      const previous = nested;
      nested = null;
      previous?.dispose();
      if (owner !== generation || subscriptions.disposed) return;
      const subscription = this.getActivePaneItem()?.onDidChangeActiveTextEditors?.(() => {
        if (owner === generation && !subscriptions.disposed) update();
      });
      if (owner !== generation || subscriptions.disposed) {
        subscription?.dispose();
        return;
      }
      nested = subscription;
      update();
    };
    subscriptions.add(this.onDidChangeActivePaneItem(select));
    const disposal = new Disposable(() => {
      this.subscriptions.remove(disposal);
      subscriptions.dispose();
      nested?.dispose();
    });
    this.subscriptions.add(disposal);
    select();
    return disposal;
  }

  // Commit a composite synchronous operation before notifying workspace
  // observers. Any container touched on this synchronous call stack joins the
  // same group, including a center activated by an empty dock hiding itself.
  transactActiveState(callback) {
    if (Object.prototype.toString.call(callback) === "[object AsyncFunction]") {
      throw new TypeError("Active pane transactions require a synchronous callback");
    }
    const update = () => {
      const result = callback();
      if (result && typeof result.then === "function") {
        throw new TypeError("Active pane transactions cannot return a Promise");
      }
      return result;
    };
    if (activeStateTransaction) {
      this.enlistInActiveStateTransaction();
      return update();
    }

    const transaction = {
      containers: new Map(),
      activationOwner: null,
    };
    activeStateTransaction = transaction;
    this.enlistInActiveStateTransaction();
    try {
      return update();
    } finally {
      activeStateTransaction = null;
      for (const container of transaction.containers.keys()) {
        container.activeStateTransaction = null;
      }
      // Establish the final workspace container before another container
      // reports its fallback item. Earlier activation requests must not replay
      // afterward and move the workspace back to a pane that lost focus.
      const owner = transaction.activationOwner;
      if (owner) owner.flushActiveStateTransaction(transaction.containers.get(owner), true);
      for (const [container, initialState] of transaction.containers) {
        if (container !== owner) container.flushActiveStateTransaction(initialState, false);
      }
    }
  }

  enlistInActiveStateTransaction() {
    if (!activeStateTransaction) return;
    if (!activeStateTransaction.containers.has(this)) {
      const pane = this.getActivePane();
      activeStateTransaction.containers.set(this, { pane, item: pane?.getActiveItem() });
    }
    this.activeStateTransaction = activeStateTransaction;
  }

  flushActiveStateTransaction(initialState, activated) {
    if (!this.isAlive()) return;
    const paneChanged = this.activePane !== initialState.pane;
    if (paneChanged) this.emitter.emit("did-change-active-pane", this.activePane);
    if (paneChanged || this.getActivePaneItem() !== initialState.item) {
      this.didChangeActiveItemOnPane(this.activePane, this.getActivePaneItem());
    }
    if (activated) this.emitter.emit("did-activate-pane", this.activePane);
  }

  paneForURI(uri) {
    return find(this.getPanes(), (pane) => pane.itemForURI(uri) != null);
  }

  paneForItem(item) {
    const pane = this.itemRegistry.paneForItem(item);
    return pane?.getContainer() === this ? pane : undefined;
  }

  saveAll(saves = new PaneItemSaveBatch(this.getActivePane())) {
    return Promise.all(this.getPanes().map((pane) => pane.saveItems(saves)));
  }

  async confirmClose(options) {
    return confirmItemsClose(
      this.workspace,
      this.getPanes().flatMap((pane) => pane.getItems().map((item) => ({ pane, item }))),
      options,
    );
  }

  activateNextPane() {
    const panes = this.getPanes();
    if (panes.length > 1) {
      const currentIndex = panes.indexOf(this.activePane);
      const nextIndex = (currentIndex + 1) % panes.length;
      panes[nextIndex].activate();
      return true;
    } else {
      return false;
    }
  }

  activatePreviousPane() {
    const panes = this.getPanes();
    if (panes.length > 1) {
      const currentIndex = panes.indexOf(this.activePane);
      let previousIndex = currentIndex - 1;
      if (previousIndex < 0) {
        previousIndex = panes.length - 1;
      }
      panes[previousIndex].activate();
      return true;
    } else {
      return false;
    }
  }

  activatePaneAfterDestroy() {
    const panes = this.getPanes();
    // The closing pane is already dead but still in the layout until its
    // did-destroy event. Prefer the last surviving pane the user worked in.
    const lastUsedPane = Array.from(this.paneActivationOrder)
      .reverse()
      .find((pane) => pane.isAlive() && panes.includes(pane));
    if (lastUsedPane) {
      lastUsedPane.activate();
      return true;
    }
    return this.activateNextPane();
  }

  destroyEmptyPanes() {
    for (let pane of this.getPanes()) {
      if (pane.items.length === 0) {
        pane.destroy();
      }
    }
  }

  shouldDestroyEmptyPanes() {
    // This preference controls the center layout only. Dock splits should
    // never remain empty, either at runtime or after deserialization.
    return this.location !== "center" || this.config.get("core.destroyEmptyPanes");
  }

  didAddPane(event, items = []) {
    this.emitter.emit("did-add-pane", event);
    for (let i = 0, length = items.length; i < length; i++) {
      const item = items[i];
      this.didAddPaneItem(item, event.pane, i);
    }
  }

  willDestroyPane(event) {
    this.emitter.emit("will-destroy-pane", event);
  }

  didDestroyPane(event) {
    this.paneActivationOrder.delete(event.pane);
    this.emitter.emit("did-destroy-pane", event);
  }

  didActivatePane(activePane) {
    if (activePane !== this.activePane && !this.getPanes().includes(activePane))
      throw new Error("Setting active pane that is not present in pane container");
    if (this.getPresentedPane() && activePane !== this.getPresentedPane())
      this.dismissPanePresentation();
    this.enlistInActiveStateTransaction();
    if (activePane !== this.activePane) {
      this.paneActivationOrder.delete(activePane);
      this.paneActivationOrder.add(activePane);
      this.activePane = activePane;
      if (!this.activeStateTransaction) {
        this.emitter.emit("did-change-active-pane", this.activePane);
        this.didChangeActiveItemOnPane(this.activePane, this.activePane.getActiveItem());
      }
    }
    if (this.activeStateTransaction) {
      this.activeStateTransaction.activationOwner = this;
    }
    // A dock must be visible before the pane's immediate local activation
    // event focuses its view. Workspace activation still waits for commit.
    this.emitter.emit("will-activate-pane", this.activePane);
    if (!this.activeStateTransaction) {
      this.emitter.emit("did-activate-pane", this.activePane);
    }
    return this.activePane;
  }

  registerPaneItems(items, pane) {
    const registrations = [];
    try {
      for (const item of items) {
        if (!pane.hasItem(item)) continue;
        registrations.push(this.registerItem(item, pane));
        if (pane.hasItem(item) && !this.itemRegistry.hasItem(item, pane))
          throw new Error("The pane item lost its registration while being added.");
      }
    } catch (error) {
      completeCleanup(
        registrations.reverse().map((registration) => () => registration.dispose()),
        "Unable to register pane items",
        [error],
      );
    }
    return registrations;
  }

  registerItem(item, pane) {
    return this.itemRegistry.addItem(item, pane);
  }

  assertItemAvailable(item, pane) {
    this.itemRegistry.assertItemAvailable(item);
    this.assertNoOtherOwners([item], pane);
  }

  assertItemsAvailable(items, pane) {
    this.itemRegistry.assertItemsAvailable(items);
    this.assertNoOtherOwners(items, pane);
  }

  assertNoOtherOwners(items, pane) {
    if (
      !this.globalItemRegistry &&
      this.workspace
        ?.getPanes()
        .some((owner) => owner !== pane && items.some((item) => owner.hasItem(item)))
    ) {
      throw new Error("The workspace can only contain one instance of a pane item.");
    }
  }

  unregisterItem(item, pane) {
    return this.itemRegistry.removeItem(item, pane);
  }

  didAddPaneItem(item, pane, index, options = {}) {
    if (
      pane.getContainer() !== this ||
      !this.itemRegistry.hasItem(item, pane) ||
      !pane.hasItem(item)
    )
      return;
    this.emitter.emit("did-add-pane-item", {
      item,
      pane,
      index,
      ...(options.transferred ? { transferred: true } : {}),
    });
  }

  willDestroyPaneItem(event) {
    return this.emitter.emitAsync("will-destroy-pane-item", event);
  }

  didDestroyPaneItem(event) {
    completeCleanup(
      [
        () => this.unregisterItem(event.item, event.pane),
        () => this.emitter.emit("did-destroy-pane-item", event),
      ],
      "Unable to remove the pane item cleanly",
    );
  }

  didChangeActiveItemOnPane(pane, activeItem) {
    if (this.isAlive() && pane === this.getActivePane() && !this.activeStateTransaction) {
      // An immediate observer can activate a different item or destroy the
      // container. Give that operation ownership of the final notification.
      this.cancelStoppedChangingActivePaneItemTimeout();
      this.stoppedChangingActivePaneItemTimeout = setTimeout(() => {
        this.stoppedChangingActivePaneItemTimeout = null;
        this.emitter.emit("did-stop-changing-active-pane-item", activeItem);
      }, STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY);
      this.emitter.emit("did-change-active-pane-item", activeItem);
    }
  }

  cancelStoppedChangingActivePaneItemTimeout() {
    if (this.stoppedChangingActivePaneItemTimeout != null) {
      clearTimeout(this.stoppedChangingActivePaneItemTimeout);
      this.stoppedChangingActivePaneItemTimeout = null;
    }
  }
};
