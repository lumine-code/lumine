const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const { moveWithSelection } = require("../../ui/layout-resize");
const PaneAxis = require("./pane-axis");
const PaneItemSaveBatch = require("./pane-item-save-batch");
const { fileEditorForItem } = require("../items/item-text-editors");
const {
  confirmItemsClose,
  documentForItem,
  saveState,
  needsNewApproval,
} = require("./pane-item-close-batch");
const TextEditor = require("../../editor/text-editor");
const { createPaneElement } = require("./pane-element");
const completeCleanup = require("../../base/complete-cleanup");
const { isItemAllowedInLocation } = require("./pane-item-locations");
const {
  SaveCancelledError,
  SaveConflictedError,
  isSaveCancellationError,
} = require("../../buffer/file/save-errors");
const {
  PaneItemOperationError,
  assertCenterItemContract,
  assertItemLocation,
} = require("./pane-item-contract");

let nextInstanceId = 1;

/**
 * @public
 * @status extended
 *
 * A container for presenting content in the center of the workspace.
 * Panes can contain multiple items, one of which is *active* at a given time.
 * The view corresponding to the active item is displayed in the interface. In
 * the default configuration, tabs are also displayed for each item.
 *
 * Each pane may also contain one *pending* item. When a pending item is added
 * to a pane, it will replace the currently pending item, if any, instead of
 * simply being added. In the default configuration, the text in the tab for
 * pending items is shown in italics.
 */
module.exports = class Pane {
  #itemIdentities = new Set();
  #removingItems = new WeakSet();
  #notifyingClose = new WeakSet();

  inspect() {
    return `Pane ${this.id}`;
  }

  static deserialize(state, { deserializers, applicationDelegate, config, notifications, views }) {
    const items = [];
    const restoredIndices = new Map();
    for (const [savedIndex, itemState] of state.items.entries()) {
      const item = deserializers.deserialize(itemState);
      if (!item) continue;
      restoredIndices.set(savedIndex, items.length);
      items.push(item);
    }

    const activeItemURI = state.activeItemURI || state.activeItemUri;
    let activeItem = items[restoredIndices.get(state.activeItemIndex)];
    if (!activeItem && activeItemURI) {
      activeItem = items.find(
        (item) => typeof item.getURI === "function" && item.getURI() === activeItemURI,
      );
    }

    const savedStack = Array.isArray(state.itemStackIndices) ? state.itemStackIndices : [];
    const itemStackIndices = savedStack
      .map((index) => restoredIndices.get(index))
      .filter((index) => index !== undefined);
    return new Pane({
      deserializerManager: deserializers,
      notificationManager: notifications,
      viewRegistry: views,
      config,
      applicationDelegate,
      ...state,
      items,
      activeItem,
      itemStackIndices,
    });
  }

  constructor(params = {}) {
    this.setPendingItem = this.setPendingItem.bind(this);
    this.getPendingItem = this.getPendingItem.bind(this);
    this.clearPendingItem = this.clearPendingItem.bind(this);
    this.togglePendingItem = this.togglePendingItem.bind(this);
    this.onItemDidTerminatePendingState = this.onItemDidTerminatePendingState.bind(this);
    this.onItemDidBecomePendingState = this.onItemDidBecomePendingState.bind(this);
    this.saveItem = this.saveItem.bind(this);
    this.saveItemAs = this.saveItemAs.bind(this);

    this.id = params.id;
    if (this.id != null) {
      nextInstanceId = Math.max(nextInstanceId, this.id + 1);
    } else {
      this.id = nextInstanceId++;
    }

    this.activeItem = params.activeItem;
    this.focused = params.focused != null ? params.focused : false;
    this.applicationDelegate = params.applicationDelegate;
    this.notificationManager = params.notificationManager;
    this.config = params.config;
    this.deserializerManager = params.deserializerManager;
    this.viewRegistry = params.viewRegistry;

    this.emitter = new Emitter();
    this.alive = true;
    this.subscriptionsPerItem = new WeakMap();
    this.pendingItemSubscription = null;
    this.emptyPaneHoldCount = 0;
    this.items = [];
    this.itemStack = [];
    this.container = null;

    this.addItems((params.items || []).filter((item) => item));
    if (!this.getActiveItem()) this.setActiveItem(this.items[0]);
    this.addItemsToStack(params.itemStackIndices || []);
    this.setFlexScale(params.flexScale || 1);
  }

  getElement() {
    if (!this.element) {
      this.element = createPaneElement().initialize(this, {
        views: this.viewRegistry,
        applicationDelegate: this.applicationDelegate,
      });
    }
    return this.element;
  }

  serialize() {
    const activeItem = this.activeItem;
    const itemStack = this.itemStack.slice();
    const items = [];
    const savedIndices = new Map();
    for (const item of this.items.slice()) {
      if (typeof item?.serialize !== "function") continue;
      const state = item.serialize();
      if (state == null) continue;
      savedIndices.set(item, items.length);
      items.push(state);
    }

    const itemStackIndices = [];
    for (const item of itemStack) {
      const savedIndex = savedIndices.get(item);
      if (savedIndex !== undefined) itemStackIndices.push(savedIndex);
    }

    return {
      deserializer: "Pane",
      id: this.id,
      items,
      itemStackIndices,
      activeItemIndex: savedIndices.get(activeItem) ?? -1,
      focused: this.focused,
      flexScale: this.flexScale,
    };
  }

  getParent() {
    return this.parent;
  }

  setParent(parent) {
    this.parent = parent;
  }

  getContainer() {
    return this.container;
  }

  setContainer(container, { transferred = false } = {}) {
    if (container && container !== this.container) {
      if (transferred) {
        const previous = this.container;
        if (!previous || previous.workspace !== container.workspace) {
          throw new Error("A pane transfer must stay within its owning workspace.");
        }
        for (const item of this.items) assertItemLocation(item, container.getLocation());
        for (const item of this.items) {
          if (!previous.itemRegistry.hasItem(item, this)) {
            throw new Error("A pane transfer requires exclusive item ownership.");
          }
        }
        if (previous.itemRegistry !== container.itemRegistry)
          this.#transferItemRegistrations(previous, container);
        previous.paneActivationOrder.delete(this);
        this.container = container;
        container.didAddPane({ pane: this, transferred: true });
        this.emitter.emit("did-change-container", {
          oldContainer: previous,
          newContainer: container,
        });
        return;
      }
      const items = this.getItems();
      container.assertItemsAvailable(items, this);
      for (const item of items) assertItemLocation(item, container.getLocation());
      const previous = this.container;
      this.container = container;
      try {
        container.registerPaneItems(items, this);
      } catch (error) {
        if (this.container === container) this.container = previous;
        throw error;
      }
      container.didAddPane({ pane: this }, items);
      this.emitter.emit("did-change-container", {
        oldContainer: previous,
        newContainer: container,
      });
    }
  }

  #transferItemRegistrations(previous, container) {
    const items = this.getItems();
    container.itemRegistry.assertItemsAvailable(items);
    const registrations = container.registerPaneItems(items, this);
    try {
      for (const item of items) previous.unregisterItem(item, this);
      if (items.some((item) => !this.hasItem(item) || !container.itemRegistry.hasItem(item, this)))
        throw new Error("Pane items changed during transfer registration.");
    } catch (error) {
      completeCleanup(
        [
          ...registrations.reverse().map((registration) => () => registration.dispose()),
          ...items.map((item) => () => {
            if (this.hasItem(item) && !previous.itemRegistry.hasItem(item, this))
              previous.registerItem(item, this);
          }),
        ],
        "Unable to transfer pane item ownership",
        [error],
      );
    }
  }

  /**
   * Determine whether the given item is allowed to exist in this pane.
   *
   * @param item - the Item
   * @returns {Boolean}
   * @private
   */
  isItemAllowed(item) {
    return isItemAllowedInLocation(item, this.getContainer()?.getLocation() || "center");
  }

  setFlexScale(flexScale) {
    this.flexScale = flexScale;
    this.emitter.emit("did-change-flex-scale", this.flexScale);
    return this.flexScale;
  }

  getFlexScale() {
    return this.flexScale;
  }

  increaseSize() {
    if (this.getContainer().getPanes().length > 1) {
      this.setFlexScale(this.getFlexScale() * 1.1);
    }
  }

  decreaseSize() {
    if (this.getContainer().getPanes().length > 1) {
      this.setFlexScale(this.getFlexScale() / 1.1);
    }
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the pane resizes.
   *
   * The callback will be invoked when pane's `flexScale` property changes.
   * Use `getFlexScale` to get the current value.
   *
   * @param {Function} callback - to be called when the pane is resized.
   * @param {Number} callback.flexScale - representing the pane's `flex-grow`; ability for a flex item to grow if necessary.
   * @returns {Disposable} on which '.dispose()' can be called to unsubscribe.
   */
  onDidChangeFlexScale(callback) {
    return this.emitter.on("did-change-flex-scale", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with the current and future values of
   * `getFlexScale`.
   *
   * @param {Function} callback - to be called with the current and future values of the `getFlexScale` property.
   * @param {Number} callback.flexScale - representing the panes `flex-grow`; ability for a flex item to grow if necessary.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeFlexScale(callback) {
    callback(this.flexScale);
    return this.onDidChangeFlexScale(callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the pane is activated.
   *
   * The given callback will be invoked whenever {@link #activate} is called on the
   * pane, even if it is already active at the time.
   *
   * @param {Function} callback - to be called when the pane is activated.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidActivate(callback) {
    return this.emitter.on("did-activate", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before the pane is destroyed.
   *
   * @param {Function} callback - to be called before the pane is destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillDestroy(callback) {
    return this.emitter.on("will-destroy", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the pane is destroyed.
   *
   * @param {Function} callback - to be called when the pane is destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    return this.emitter.once("did-destroy", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the value of the {@link #isActive}
   * property changes.
   *
   * @param {Function} callback - to be called when the value of the {@link #isActive} property changes.
   * @param {Boolean} callback.active - indicating whether the pane is active.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActive(callback) {
    let subscription;
    const subscriptions = new CompositeDisposable();
    const bind = () => {
      if (subscription) {
        subscriptions.remove(subscription);
        subscription.dispose();
      }
      // Restored siblings can be observed before setContainer reaches them.
      // did-change-container will bind their activity once ownership is set.
      if (!this.container) return;
      subscription = this.container.onDidChangeActivePane((activePane) =>
        callback(this === activePane),
      );
      subscriptions.add(subscription);
    };
    bind();
    subscriptions.add(this.emitter.on("did-change-container", bind));
    return subscriptions;
  }

  /**
   * @public
   * @status public
   *
   * Observe a change of presentation window while retaining this pane.
   * @param {Function} callback - Receives sourceWindow and targetWindow.
   * @returns {Disposable} Removes the observation.
   */
  onDidChangeWindow(callback) {
    return this.emitter.on("did-change-window", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with the current and future values of the
   * {@link #isActive} property.
   *
   * @param {Function} callback - to be called with the current and future values of the {@link #isActive} property.
   * @param {Boolean} callback.active - indicating whether the pane is active.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActive(callback) {
    callback(this.isActive());
    return this.onDidChangeActive(callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when an item is added to the pane.
   *
   * @param {Function} callback - to be called when items are added.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The added pane item.
   * @param {Number} callback.event.index - indicating where the item is located.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddItem(callback) {
    return this.emitter.on("did-add-item", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when an item is removed from the pane.
   *
   * @param {Function} callback - to be called when items are removed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The removed pane item.
   * @param {Number} callback.event.index - indicating where the item was located.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveItem(callback) {
    return this.emitter.on("did-remove-item", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before an item is removed from the pane.
   *
   * @param {Function} callback - to be called before items are removed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The pane item to be removed.
   * @param {Number} callback.event.index - indicating where the item is located.
   */
  onWillRemoveItem(callback) {
    return this.emitter.on("will-remove-item", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when an item is moved within the pane.
   *
   * @param {Function} callback - to be called when items are moved.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The removed pane item.
   * @param {Number} callback.event.oldIndex - indicating where the item was located.
   * @param {Number} callback.event.newIndex - indicating where the item is now located.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidMoveItem(callback) {
    return this.emitter.on("did-move-item", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with all current and future items.
   *
   * @param {Function} callback - to be called with current and future items.
   * @param {*} callback.item - An item that is present in {@link #getItems} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeItems(callback) {
    for (let item of this.getItems()) {
      callback(item);
    }
    return this.onDidAddItem(({ item }) => callback(item));
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the value of {@link #getActiveItem}
   * changes.
   *
   * @param {Function} callback - to be called when the active item changes.
   * @param {*} callback.activeItem - The current active item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActiveItem(callback) {
    return this.emitter.on("did-change-active-item", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback with the current and future values of
   * {@link #getActiveItem}.
   *
   * @param {Function} callback - to be called with the current and future active items.
   * @param {*} callback.activeItem - The current active item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActiveItem(callback) {
    callback(this.getActiveItem());
    return this.onDidChangeActiveItem(callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before items are destroyed.
   *
   * @param {Function} callback - to be called before items are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The item that will be destroyed.
   * @param {Number} callback.event.index - The location of the item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillDestroyItem(callback) {
    return this.emitter.on("will-destroy-item", callback);
  }

  // Called by the view layer to indicate that the pane has gained focus.
  focus() {
    return this.activate();
  }

  // Called by the view layer to indicate that the pane has lost focus.
  blur() {
    this.focused = false;
    return true; // if this is called from an event handler, don't cancel it
  }

  isFocused() {
    return this.focused;
  }

  getPanes() {
    return [this];
  }

  unsubscribeFromItem(item) {
    const subscription = this.subscriptionsPerItem.get(item);
    if (subscription) {
      this.subscriptionsPerItem.delete(item);
      subscription.dispose();
    }
  }

  /**
   * @category Items
   */

  /**
   * @public
   * @status public
   *
   * Get the items in this pane.
   *
   * @returns {Array} of items.
   */
  getItems() {
    return this.items.slice();
  }

  /** @private */
  hasItem(item) {
    return this.#itemIdentities.has(item);
  }

  /** @private A registered pane can be outside either layout during a transfer. */
  hasAttachedItem(item) {
    return this.isAlive() && this.hasItem(item) && this.container?.hasPane(this) === true;
  }

  /**
   * @public
   * @status public
   *
   * Get the active pane item in this pane.
   *
   * @returns {*} pane item.
   */
  getActiveItem() {
    return this.activeItem;
  }

  setActiveItem(activeItem, options) {
    const modifyStack = options && options.modifyStack;
    if (activeItem !== this.activeItem) {
      this.container?.enlistInActiveStateTransaction();
      if (modifyStack !== false) this.addItemToStack(activeItem);
      this.activeItem = activeItem;
      this.emitter.emit("did-change-active-item", this.activeItem);
      if (this.container) this.container.didChangeActiveItemOnPane(this, this.activeItem);
    }
    return this.activeItem;
  }

  /**
   * @public
   * @status extended
   *
   * Apply a synchronous group of pane changes and notify workspace observers
   * once with the final active pane and item. Changes and pane-local view
   * events remain synchronous. Nested transactions and other containers touched
   * by the callback share the outer operation. Only its final activation request
   * is published, before the other containers report their final items.
   *
   * @param {Function} callback - synchronous work to perform; async callbacks and Promise return values are rejected. A thrown error still commits notifications for changes already made and clears the transaction.
   * @returns {*} the callback's return value.
   * @category Activation
   */
  transactActiveState(callback) {
    if (this.container) return this.container.transactActiveState(callback);
    if (Object.prototype.toString.call(callback) === "[object AsyncFunction]") {
      throw new TypeError("Active pane transactions require a synchronous callback");
    }
    const result = callback();
    if (result && typeof result.then === "function") {
      throw new TypeError("Active pane transactions cannot return a Promise");
    }
    return result;
  }

  // Restore in one pass. Stale or repeated indices must not make a tab
  // unreachable when cycling through the recent items.
  addItemsToStack(indices) {
    if (indices.length === this.items.length) {
      const ordered = indices.map((index) =>
        Number.isInteger(index) ? this.items[index] : undefined,
      );
      if (!ordered.includes(undefined) && new Set(ordered).size === ordered.length) {
        this.itemStack = ordered;
        return;
      }
    }
    this.itemStack = this.items.slice();
  }

  // Add item (or move item) to the end of the itemStack
  addItemToStack(newItem) {
    if (newItem == null) {
      return;
    }
    const index = this.itemStack.indexOf(newItem);
    if (index !== -1) this.itemStack.splice(index, 1);
    return this.itemStack.push(newItem);
  }

  // Return an {@link TextEditor} if the pane item is an {@link TextEditor}, or null otherwise.
  getActiveEditor() {
    if (this.activeItem instanceof TextEditor) return this.activeItem;
  }

  /**
   * @public
   * @status public
   *
   * Get the item at a zero-based tab index.
   *
   * @param {Number} index
   * @returns {*} The item at the index, or `undefined` when no item exists there.
   */
  itemAtIndex(index) {
    return this.items[index];
  }

  /**
   * @public
   * @status public
   *
   * Makes the next item in the itemStack active.
   */
  activateNextRecentlyUsedItem() {
    if (this.items.length > 1) {
      if (this.itemStackIndex == null) this.itemStackIndex = this.itemStack.length - 1;
      if (this.itemStackIndex === 0) this.itemStackIndex = this.itemStack.length;
      this.itemStackIndex--;
      const nextRecentlyUsedItem = this.itemStack[this.itemStackIndex];
      this.setActiveItem(nextRecentlyUsedItem, { modifyStack: false });
    }
  }

  /**
   * @public
   * @status public
   *
   * Makes the previous item in the itemStack active.
   */
  activatePreviousRecentlyUsedItem() {
    if (this.items.length > 1) {
      if (this.itemStackIndex + 1 === this.itemStack.length || this.itemStackIndex == null) {
        this.itemStackIndex = -1;
      }
      this.itemStackIndex++;
      const previousRecentlyUsedItem = this.itemStack[this.itemStackIndex];
      this.setActiveItem(previousRecentlyUsedItem, { modifyStack: false });
    }
  }

  /**
   * @public
   * @status public
   *
   * Moves the active item to the end of the item stack once a modifier
   * key (typically <kbd>Ctrl</kbd>) is lifted.
   */
  moveActiveItemToTopOfStack() {
    delete this.itemStackIndex;
    this.addItemToStack(this.activeItem);
  }

  /**
   * @public
   * @status public
   *
   * Makes the next item active.
   */
  activateNextItem() {
    const index = this.getActiveItemIndex();
    if (index < this.items.length - 1) {
      this.activateItemAtIndex(index + 1);
    } else {
      this.activateItemAtIndex(0);
    }
  }

  /**
   * @public
   * @status public
   *
   * Makes the previous item active.
   */
  activatePreviousItem() {
    const index = this.getActiveItemIndex();
    if (index > 0) {
      this.activateItemAtIndex(index - 1);
    } else {
      this.activateItemAtIndex(this.items.length - 1);
    }
  }

  activateLastItem() {
    this.activateItemAtIndex(this.items.length - 1);
  }

  /**
   * @public
   * @status public
   *
   * Move the active tab to the right.
   */
  moveItemRight() {
    const index = this.getActiveItemIndex();
    const rightItemIndex = index + 1;
    if (rightItemIndex <= this.items.length - 1)
      this.moveItem(this.getActiveItem(), rightItemIndex);
  }

  /**
   * @public
   * @status public
   *
   * Move the active tab to the left
   */
  moveItemLeft() {
    const index = this.getActiveItemIndex();
    const leftItemIndex = index - 1;
    if (leftItemIndex >= 0) return this.moveItem(this.getActiveItem(), leftItemIndex);
  }

  /**
   * @public
   * @status public
   *
   * Get the index of the active item.
   *
   * @returns {Number}
   */
  getActiveItemIndex() {
    return this.items.indexOf(this.activeItem);
  }

  /**
   * @public
   * @status public
   *
   * Activate the item at the given index.
   *
   * @param {Number} index
   */
  activateItemAtIndex(index) {
    const item = this.itemAtIndex(index) || this.getActiveItem();
    return this.setActiveItem(item);
  }

  /**
   * @public
   * @status public
   *
   * Make the given item *active*, causing it to be displayed by
   * the pane's view.
   *
   * @param {*} item - The item to activate
   * @param {Object} [options]
   * @param {Boolean} [options.pending] - indicating that the item should be added in a pending state if it does not yet exist in the pane. Existing pending items in a pane are replaced with new pending items when they are opened.
   * @param {Boolean} [options.preservePending] - Keep an existing pending item when adding a non-pending item.
   * @param {Boolean} [options.activatePane] - `true` also activates and focuses this pane after selecting the item, notifying workspace observers of the final selection once.
   */
  activateItem(item, options = {}) {
    return this.transactActiveState(() => {
      if (item) {
        this.#addItem(item, options, true);
        const hadFocus = this.focused;
        this.setActiveItem(item);
        // A focused pane hands focus to its new item inside setActiveItem.
        // A reveal listener can then move it out to a search field. Respect
        // that newer blur instead of focusing the editor a second time.
        if (options.activatePane === true && (!hadFocus || this.focused)) this.activate();
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Add the given item to the pane.
   * Non-mini text editors with no explicit `autoHeight` setting adopt the
   * pane's height so their content can scroll. Explicit sizing and editors
   * embedded within another item are preserved.
   *
   * @param {*} item - The item to add. It can be a model with an associated view or a view.
   * @param {Object} [options]
   * @param {Number} [options.index] - indicating the index at which to add the item. If omitted, the item is added after the current active item.
   * @param {Boolean} [options.pending] - indicating that the item should be added in a pending state. Existing pending items in a pane are replaced with new pending items when they are opened.
   * @param {Boolean} [options.preservePending] - Keep an existing pending item when adding a non-pending item.
   * @param {Boolean} [options.transferred] - Mark a newly staged cross-window item, preserving its requested placement instead of treating it as a regular open.
   * @returns {*} added item.
   */
  addItem(item, options = {}) {
    return this.#addItem(item, options, false);
  }

  #addItem(item, options, activating) {
    this.container?.assertMutable?.();

    if (!item || typeof item !== "object") {
      throw new Error(`Pane items must be objects. Attempted to add item ${item}.`);
    }

    if (typeof item.isDestroyed === "function" && item.isDestroyed()) {
      throw new Error(
        `Adding a pane item with URI '${
          typeof item.getURI === "function" && item.getURI()
        }' that has already been destroyed`,
      );
    }

    if (this.hasItem(item) || this.subscriptionsPerItem.has(item)) return;

    // Switching to an existing tab needs no insertion index or options copy.
    const index = activating
      ? this.getActiveItemIndex() + (this.getPendingItem() === this.activeItem ? 0 : 1)
      : (options.index ?? this.getActiveItemIndex() + 1);
    const moved = options.moved ?? false;
    const pending = options.pending ?? false;
    if (this.container) {
      assertItemLocation(item, this.container.getLocation());
      this.container.assertItemAvailable(item, this);
    } else {
      // Constructors stage items before their destination container exists.
      // setContainer validates the actual location before registering them.
      assertCenterItemContract(item, isItemAllowedInLocation(item, "center") ? "center" : "dock");
    }

    // Detached editors grow with their content by default. Direct pane
    // documents instead use the viewport unless their owner chose a size.
    if (item instanceof TextEditor && !item.isMini() && item.autoHeight == null) {
      item.update({ autoHeight: false });
    }

    const itemSubscriptions = new CompositeDisposable();
    const previousActiveItem = this.activeItem;
    this.subscriptionsPerItem.set(item, itemSubscriptions);
    let registration;
    try {
      if (typeof item.onDidDestroy === "function") {
        itemSubscriptions.add(item.onDidDestroy(() => this.removeItem(item, false)));
      }
      if (typeof item.onDidTerminatePendingState === "function") {
        itemSubscriptions.add(
          item.onDidTerminatePendingState(() => {
            if (this.getPendingItem() === item) this.clearPendingItem();
          }),
        );
      }
      this.items.splice(index, 0, item);
      this.#itemIdentities.add(item);
      registration = this.container?.registerItem(item, this);
      if (
        this.subscriptionsPerItem.get(item) !== itemSubscriptions ||
        (this.container && !this.container.itemRegistry.hasItem(item, this)) ||
        this.isDestroyed() ||
        item.isDestroyed?.() ||
        item.destroyed === true
      ) {
        throw new PaneItemOperationError(
          "ITEM_UNAVAILABLE",
          "The pane item was removed while being added.",
        );
      }
    } catch (error) {
      completeCleanup(
        [
          () => {
            if (this.subscriptionsPerItem.get(item) !== itemSubscriptions) return;
            if (this.#itemIdentities.delete(item)) this.items.splice(this.items.indexOf(item), 1);
            this.unsubscribeFromItem(item);
          },
          () => registration?.dispose(),
          () => {
            if (this.activeItem === item && !this.hasItem(item))
              this.setActiveItem(
                this.hasItem(previousActiveItem) ? previousActiveItem : this.items[0],
              );
          },
        ],
        "Unable to add the pane item cleanly",
        [error],
      );
    }

    const lastPendingItem = this.getPendingItem();
    const replacingPendingItem =
      lastPendingItem != null &&
      !moved &&
      !options.copied &&
      (pending || options.preservePending !== true);
    if (replacingPendingItem) this.pendingItem = null;
    if (pending) this.setPendingItem(item);

    this.emitter.emit("did-add-item", {
      item,
      index,
      moved,
      ...(options.transferred ? { transferred: true } : {}),
    });
    this.assertAddedItem(item);
    if (this.container) {
      // A moved item is not *added* as far as the workspace is concerned, but
      // it does now live in this container, so the registry follows it.
      if (!moved) {
        this.container.didAddPaneItem(item, this, index, options);
      }
    }
    this.assertAddedItem(item);

    if (replacingPendingItem) this.destroyItem(lastPendingItem);
    if (!this.getActiveItem()) this.setActiveItem(item);
    return item;
  }

  assertAddedItem(item) {
    const destroyed = item.isDestroyed?.() || item.destroyed === true;
    if (destroyed && this.items.includes(item)) {
      this.removeItem(item, false, { preservePane: true });
    }
    if (this.isDestroyed() || !this.items.includes(item) || destroyed) {
      throw new PaneItemOperationError(
        "ITEM_UNAVAILABLE",
        "The pane item was removed while being added.",
      );
    }
  }

  setPendingItem(item) {
    if (this.pendingItem !== item) {
      const mostRecentPendingItem = this.pendingItem;
      if (this.pendingItemSubscription) {
        this.pendingItemSubscription.dispose();
        this.pendingItemSubscription = null;
      }
      this.pendingItem = item;
      if (mostRecentPendingItem) {
        this.emitter.emit("item-did-terminate-pending-state", mostRecentPendingItem);
      }
      if (item) {
        this.emitter.emit("item-did-become-pending-state", item);
      }
    }
  }

  getPendingItem() {
    return this.pendingItem || null;
  }

  clearPendingItem() {
    this.setPendingItem(null);
  }

  /**
   * @public
   * @status public
   *
   * Toggle the pending state of the active item.
   *
   * Clears the pending item if the active item is already pending, otherwise
   * marks the active item as pending. When marking an item pending, its
   * buffer edits are watched for text editors so that editing them clears the
   * pending state, the same way natively-previewed items behave. Other items
   * use `onDidChange`. This is required because
   * `terminatePendingState` is one-shot: once an item has terminated it never
   * emits again, so a re-pended item could not otherwise clear itself.
   */
  togglePendingItem() {
    const item = this.getActiveItem();
    if (!item) return;
    if (this.getPendingItem() === item) {
      this.clearPendingItem();
    } else {
      this.setPendingItem(item);
      if (item instanceof TextEditor) {
        this.pendingItemSubscription = item.getBuffer().onDidChange(({ origin }) => {
          if (origin !== "reload") this.clearPendingItem();
        });
      } else if (typeof item.onDidChange === "function") {
        this.pendingItemSubscription = item.onDidChange(() => this.clearPendingItem());
      }
    }
  }

  onItemDidTerminatePendingState(callback) {
    return this.emitter.on("item-did-terminate-pending-state", callback);
  }

  onItemDidBecomePendingState(callback) {
    return this.emitter.on("item-did-become-pending-state", callback);
  }

  /**
   * @public
   * @status public
   *
   * Add the given items to the pane.
   *
   * @param {Array<*>} items - An `Array` of items to add. Items can be views or models with associated views. Any objects that are already present in the pane's current items will not be added again.
   * @param {Number} [index] - index at which to add the items. If omitted, the item is #   added after the current active item.
   * @returns {Array<*>} of added items.
   */
  addItems(items, index = this.getActiveItemIndex() + 1) {
    items = items.filter((item) => !this.hasItem(item));
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      this.addItem(item, { index: index + i });
    }
    return items;
  }

  removeItem(item, moved, { preservePane = false, retainView = false } = {}) {
    this.container?.assertMutable?.();
    if (!this.hasItem(item) || this.#removingItems.has(item)) return;
    this.#removingItems.add(item);
    try {
      return this.transactActiveState(() => {
        let index = this.items.indexOf(item);
        this.emitter.emit("will-remove-item", { item, index, destroyed: !moved, moved });
        let container;
        completeCleanup(
          [
            () => {
              if (this.getPendingItem() !== item) return;
              this.pendingItem = null;
              const subscription = this.pendingItemSubscription;
              this.pendingItemSubscription = null;
              subscription?.dispose();
            },
            () => {
              this.removeItemFromStack(item);
              this.unsubscribeFromItem(item);
            },
            () => {
              if (item !== this.activeItem) return;
              if (this.items.length === 1) this.setActiveItem(undefined);
              else if (this.items[0] === item) this.activateNextItem();
              else this.activatePreviousItem();
            },
            () => {
              container = this.container;
              // Callbacks above can remove or reorder a neighboring item.
              index = this.items.indexOf(item);
              this.items.splice(index, 1);
              this.#itemIdentities.delete(item);
              const removal = { item, index, destroyed: !moved, moved };
              if (retainView) Object.defineProperty(removal, "retainView", { value: true });
              this.emitter.emit("did-remove-item", removal);
            },
            () => {
              if (moved) container?.unregisterItem(item, this);
              else container?.didDestroyPaneItem({ item, index, pane: this });
            },
            () => {
              const shouldDestroyEmptyPanes = this.container
                ? this.container.shouldDestroyEmptyPanes()
                : this.config.get("core.destroyEmptyPanes");
              if (
                this.items.length === 0 &&
                shouldDestroyEmptyPanes &&
                !preservePane &&
                this.emptyPaneHoldCount === 0
              )
                this.destroy();
            },
          ],
          "Unable to finish removing the pane item",
        );
      });
    } finally {
      this.#removingItems.delete(item);
    }
  }

  // Remove the given item from the itemStack.
  //
  // * `item` The item to remove.
  // * `index` `Number` indicating the index to which to remove the item from the itemStack.
  removeItemFromStack(item) {
    const index = this.itemStack.indexOf(item);
    if (index !== -1) this.itemStack.splice(index, 1);
  }

  /**
   * @public
   * @status public
   *
   * Move the given item to the given index.
   *
   * @param {*} item - The item to move.
   * @param {Number} newIndex - indicating the index to which to move the item.
   */
  moveItem(item, newIndex) {
    this.container?.assertMutable?.();
    const oldIndex = this.items.indexOf(item);
    if (oldIndex === -1) return;
    this.items.splice(oldIndex, 1);
    this.items.splice(newIndex, 0, item);
    this.emitter.emit("did-move-item", { item, oldIndex, newIndex });
  }

  /**
   * @public
   * @status public
   *
   * Move the given item to the given index on another pane.
   *
   * @param {*} item - The item to move.
   * @param {Pane} pane - to which to move the item.
   * @param {Number} [index] - indicating the index to which to move the item in the given pane.
   * @param {Object} [options={}] - Source-pane lifetime options.
   * @param {Boolean} [options.preserveSourcePane=false] - Keep an emptied source pane alive after the move.
   */
  moveItemToPane(item, pane, index, { preserveSourcePane = false } = {}) {
    this.container?.assertMutable?.();
    pane.getContainer()?.assertMutable?.();
    const document =
      this.element?.ownerDocument ??
      this.container?.getWindow()?.getDocument() ??
      globalThis.document;
    if (!this.items.includes(item) || pane === this) return;
    assertItemLocation(item, pane.getContainer()?.getLocation() || "center");
    const sourceView = this.element?.views.getView(item);
    const state = {
      index: this.items.indexOf(item),
      activeItem: this.activeItem,
      pendingItem: this.getPendingItem(),
      watchedPending: !!this.pendingItemSubscription,
      stack: [...this.itemStack],
      focusedElement: this.element?.contains(document.activeElement)
        ? document.activeElement
        : null,
    };
    const owner = () =>
      this.container?.workspace?.paneForItem(item) ||
      (this.hasItem(item) ? this : pane.hasItem(item) ? pane : null);
    let accepted = false;
    const previousMovingItem = this.movingItem;
    this.movingItem = item;
    this.emptyPaneHoldCount++;
    return this.transactActiveState(() =>
      pane.transactActiveState(() => {
        try {
          // The source stays connected until removal observers have run and
          // the destination has been revalidated. A rejected move can return
          // the exact view without detaching an iframe or destroying a pane.
          this.removeItem(item, true, { preservePane: true, retainView: true });
          if (
            pane.isDestroyed() ||
            this.items.includes(item) ||
            owner() ||
            item.isDestroyed?.() ||
            item.destroyed === true
          ) {
            throw new PaneItemOperationError(
              "PANE_UNAVAILABLE",
              "The pane item or its destination changed during the move.",
            );
          }
          if (sourceView?.isConnected) {
            const destinationElement = pane.getElement();
            if (
              destinationElement.isConnected &&
              sourceView.ownerDocument === destinationElement.ownerDocument
            ) {
              const display =
                this.element.inlineDisplayStyles.get(sourceView) ||
                (sourceView.style.display === "none" ? "" : sourceView.style.display);
              destinationElement.inlineDisplayStyles.set(sourceView, display);
              moveWithSelection(destinationElement.itemViews, sourceView, null);
            }
          }
          const result = pane.addItem(item, { index, moved: true });
          accepted = true;
          this.container?.didTransferPaneItem();
          return result;
        } catch (error) {
          if (
            !this.isDestroyed() &&
            !item.isDestroyed?.() &&
            item.destroyed !== true &&
            (!owner() || owner() === this)
          ) {
            if (!this.items.includes(item)) this.addItem(item, { index: state.index, moved: true });
            if (state.pendingItem === item) {
              this.setPendingItem(item);
              if (state.watchedPending) {
                if (item instanceof TextEditor)
                  this.pendingItemSubscription = item.getBuffer().onDidChange(({ origin }) => {
                    if (origin !== "reload") this.clearPendingItem();
                  });
                else if (typeof item.onDidChange === "function")
                  this.pendingItemSubscription = item.onDidChange(() => this.clearPendingItem());
              }
            }
            this.itemStack = [
              ...state.stack.filter((entry) => this.items.includes(entry)),
              ...this.itemStack.filter((entry) => !state.stack.includes(entry)),
            ];
            this.setActiveItem(this.items.includes(state.activeItem) ? state.activeItem : item);
            if (
              state.focusedElement?.isConnected &&
              (document.activeElement === document.body ||
                this.element?.contains(document.activeElement))
            )
              state.focusedElement.focus();
          }
          throw error;
        } finally {
          this.movingItem = previousMovingItem;
          this.emptyPaneHoldCount--;
          const shouldDestroy = this.container
            ? this.container.shouldDestroyEmptyPanes()
            : this.config.get("core.destroyEmptyPanes");
          if (
            accepted &&
            !preserveSourcePane &&
            this.items.length === 0 &&
            shouldDestroy &&
            this.emptyPaneHoldCount === 0
          )
            this.destroy();
        }
      }),
    );
  }

  /**
   * @public
   * @status public
   *
   * Destroy the active item and activate the next item.
   *
   * @returns {Promise<Boolean>} that resolves when the item is destroyed.
   */
  destroyActiveItem() {
    return this.destroyItem(this.activeItem);
  }

  /**
   * @public
   * @status public
   *
   * Destroy the given item.
   *
   * If the item is active, the next item will be activated. If the item is the
   * last item, a pane in the workspace center will be destroyed if the
   * `core.destroyEmptyPanes` config setting is `true`. A pane in a dock will
   * always be destroyed when it becomes empty.
   *
   * This action can be prevented by onWillDestroyPaneItem callbacks in which
   * case nothing happens.
   *
   * @param {*} item - Item to destroy
   * @param {Boolean} [force] - Destroy the item without prompting to save it, even if the item's `isPermanentDockItem` method returns true.
   * @param {Object} [options] - Final mutation guards for an asynchronous close.
   * @param {Function} [options.canDestroy] - Return false to cancel after listeners and save prompts have completed.
   * @returns {Promise<Boolean>} that resolves with a `Boolean` indicating whether or not the item was destroyed.
   */
  async destroyItem(item, force, { canDestroy } = {}) {
    const preparing = this.prepareToDestroyItem(item, force, { canDestroy });
    const prepared = preparing?.then ? await preparing : preparing;
    return prepared ? prepared.destroy() : false;
  }

  /** @private Run close listeners without removing the item, then expose a synchronous commit. */
  prepareToDestroyItem(item, force, { canDestroy, deferPrompt = false, index } = {}) {
    if (!this.hasItem(item) || this.#removingItems.has(item) || this.#notifyingClose.has(item))
      return null;

    if (
      !force &&
      typeof item.isPermanentDockItem === "function" &&
      item.isPermanentDockItem() &&
      (!this.container || this.container.getLocation() !== "center")
    ) {
      return null;
    }

    const attached = () =>
      this.isAlive() &&
      this.hasItem(item) &&
      !this.#removingItems.has(item) &&
      !item.isDestroyed?.();
    let checkApproval;
    const ready = () => {
      if (!attached()) return false;
      if (canDestroy && (!canDestroy() || !attached())) return false;
      return !checkApproval || (checkApproval() && attached());
    };
    const prepared = {
      canDestroy: ready,
      destroy: () => {
        if (!ready()) return false;
        this.removeItem(item, false);
        if (typeof item.destroy === "function") item.destroy();
        return true;
      },
    };
    const hasItemListeners = this.emitter.listenerCountForEventName("will-destroy-item") > 0;
    const hasContainerListeners =
      this.container?.emitter.listenerCountForEventName("will-destroy-pane-item") > 0;
    const checkSave = !force && !deferPrompt;
    const prompts = checkSave && this.shouldPromptToSaveItem(item);
    // Ordinary closes without listeners must still take effect synchronously.
    if (!hasItemListeners && !hasContainerListeners && !prompts) return prepared;
    return (async () => {
      if ((hasItemListeners || hasContainerListeners) && this.itemAtIndex(index) !== item)
        index = this.items.indexOf(item);
      this.#notifyingClose.add(item);
      try {
        if (hasItemListeners) await this.emitter.emitAsync("will-destroy-item", { item, index });
        if (!attached()) return null;
        if (this.container?.emitter.listenerCountForEventName("will-destroy-pane-item") > 0) {
          let prevented = false;
          await this.container.willDestroyPaneItem({
            item,
            index,
            pane: this,
            prevent: () => (prevented = true),
          });
          if (prevented || !attached()) return null;
        }
      } finally {
        this.#notifyingClose.delete(item);
      }
      if (checkSave) {
        if (this.shouldPromptToSaveItem(item)) {
          const document = documentForItem(item);
          const before = saveState(item);
          if (!(await this.promptToSaveItem(item)) || !attached()) return null;
          checkApproval = () =>
            documentForItem(item) === document &&
            !needsNewApproval({ pane: this, item }, {}, before, saveState(item));
        } else {
          // A concurrent close can remove the other split after the listener
          // returns, making this the last dirty view at commit time.
          checkApproval = () => !this.shouldPromptToSaveItem(item);
        }
      }
      return prepared;
    })();
  }

  /**
   * @public
   * @status public
   *
   * Destroy all items.
   */
  destroyItems() {
    return Promise.all(this.getItems().map((item) => this.destroyItem(item)));
  }

  /**
   * @public
   * @status public
   *
   * Destroy all items except for the active item.
   */
  destroyInactiveItems() {
    return Promise.all(
      this.getItems()
        .filter((item) => item !== this.activeItem)
        .map((item) => this.destroyItem(item)),
    );
  }

  // Prompt the user about an item's conflicted state during an attempt to
  // save. The user must decide whether to cancel the attempted save… or force
  // it and overwrite what's on disk.
  //
  // Resolves with boolean `true` when a save can proceed… or rejects with an
  // error when the save is aborted.
  async promptOnSaveConflictedFile(item) {
    // Don't prompt if the user hasn't opted into it.
    if (!lumine.config.get("core.promptOnSaveConflictedFile")) return true;

    if (item.getFileState?.() !== "conflicted") {
      return true;
    }
    // Figure out how to describe the buffer in the dialog.
    const uri = item.getURI?.() ?? item.getUri?.() ?? null;
    const title = (typeof item.getTitle === "function" && item.getTitle()) || uri;

    const response = await (this.container?.getWindow() ?? this.applicationDelegate).confirm({
      message: `'${title}' has changed on disk. Do you want to overwrite this file with your changes?`,
      detail: "The contents of the buffer may be stale.",

      // TODO: Individual pane items may have additional strategies to
      // contribute (e.g., conflict resolution view). Implement a way for
      // them to contribute buttons to this dialog — and to handle them in
      // the callback below.
      buttons: ["Overwrite", "Cancel"],
    });
    if (response === 0) return true;
    throw new SaveConflictedError("Save cancelled due to conflict");
  }

  async promptToSaveItem(item, options = {}) {
    if (!this.shouldPromptToSaveItem(item, options)) return true;
    if (typeof item.getURI !== "function" && typeof item.getUri !== "function") return true;
    const window = this.container?.getWindow() ?? this.applicationDelegate;
    const title = item.getTitle?.() || getItemURI(item);
    const removed = item.getFileState?.() === "removed";
    let message = removed
      ? `'${title}' was deleted on disk. Do you still want to save this file?`
      : `'${title}' has changes, do you want to save them?`;
    let retryAs = false;
    while (true) {
      const current = captureSaveTarget(this, item);
      const before = saveState(item);
      const response = await window.confirm({
        message,
        detail: "Your changes will be lost if you close this item without saving.",
        buttons: [retryAs ? "Save as" : "Save", "Cancel", "&Don't Save"],
      });
      if (!current()) return false;
      if (response === 2)
        return !needsNewApproval({ pane: this, item }, options, before, saveState(item));
      if (response !== 0) return false;

      const saveAs = retryAs || getItemURI(item) == null;
      if (typeof item[saveAs ? "saveAs" : "save"] !== "function") return false;
      let error;
      try {
        const save = saveAs ? this.saveItemAs : this.saveItem;
        await save(item, (failure) => {
          error = failure;
        });
      } catch (failure) {
        if (isSaveCancellationError(failure)) return false;
        throw failure;
      }
      if (!error) return !hasUnsavedChanges(item);
      if (isSaveCancellationError(error) || !current()) return false;
      if (usesSavePreflight(item)) {
        this.handleSaveError(error, item);
        return false;
      }
      retryAs = true;
      message = `'${title}' could not be saved.\nError: ${this.getMessageForErrorCode(error.code)}`;
    }
  }

  shouldPromptToSaveItem(item, options = {}) {
    if (typeof item.shouldPromptToSave === "function") {
      return item.shouldPromptToSave(options);
    }

    const saveable = typeof item.save === "function" || typeof item.saveAs === "function";
    if (!saveable || typeof item.getFileState !== "function") return false;

    return (
      lumine.config.get("core.promptOnCloseDirtyBuffer") && item.getFileState() !== "unmodified"
    );
  }

  /**
   * @public
   * @status public
   *
   * Save the active item.
   * @param {Function} [nextAction] - Receives a save error on failure, or no argument after success.
   * @returns {Promise<*>|undefined}
   * @category Saving Items
   */
  saveActiveItem(nextAction) {
    return this.saveItem(this.getActiveItem(), nextAction);
  }

  /**
   * @public
   * @status public
   *
   * Prompt the user for a location and save the active item with the
   * path they select.
   *
   * @param {Function} [nextAction] - which will be called after the item is successfully saved.
   * @returns {Promise<*>} that resolves when the save is complete
   * @category Saving Items
   */
  saveActiveItemAs(nextAction) {
    return this.saveItemAs(this.getActiveItem(), nextAction);
  }

  /**
   * @public
   * @status public
   *
   * Save the given item.
   *
   * A persisted item can implement `saveWithPreflight(beforeSave)` to await
   * `beforeSave()` immediately before writing and propagate its rejection.
   * Returning `false` from a save of such an item signals cancellation.
   *
   * @param {*} item - The item to save.
   * @param {Function} [nextAction] - which will be called with no argument after the item is successfully saved, or with the error if it failed. The callback return value is used only when saving through saveItemAs.
   * @param {Object} [options]
   * @param {Boolean} [options.autoSave] - Mark the completed save of a text editor with an existing URI as automatic.
   * @returns {Promise<*>|undefined} Settles after the save attempt; an unsaveable item can return undefined. Save-as results follow saveItemAs. Save cancellation may reject, while other write errors are reported to nextAction or notifications.
   * @category Saving Items
   */
  saveItem(item, nextAction, options = {}) {
    if (!item) return Promise.resolve();

    if (getItemURI(item) != null) {
      if (typeof item.save === "function") {
        return this.completeSave(item, nextAction, () => {
          if (usesSavePreflight(item)) {
            return item.saveWithPreflight(() => this.promptOnSaveConflictedFile(item));
          }
          const autoSave = item instanceof TextEditor && options?.autoSave === true;
          const save = () => (autoSave ? item.save({ autoSave: true }) : item.save());
          if (
            item.getFileState?.() === "conflicted" &&
            lumine.config.get("core.promptOnSaveConflictedFile")
          ) {
            const isCurrent = captureSaveTarget(this, item);
            return this.promptOnSaveConflictedFile(item).then(() => {
              if (!isCurrent()) throw new SaveCancelledError("Save target changed");
              return save();
            });
          }
          return save();
        });
      } else if (nextAction) {
        // Don't check if this item is in conflict; if it can't be saved,
        // there's no hazard.
        nextAction();
        return Promise.resolve();
      }
    } else {
      // The file has not been committed to disk, so there's no conflict
      // hazard.
      return this.saveItemAs(item, nextAction);
    }
  }

  async completeSave(item, nextAction, save) {
    try {
      assertSaveCompleted(item, await save());
    } catch (error) {
      if (nextAction) nextAction(error);
      if (isSaveCancellationError(error)) throw error;
      if (!nextAction) this.handleSaveError(error, item);
      return;
    }
    // A continuation that throws must not run a second time as a save error.
    if (nextAction) nextAction();
  }

  /**
   * @public
   * @status public
   *
   * Prompt the user for a location and save the given item with the
   * path they select.
   *
   * @param {*} item - The item to save.
   * @param {Function} [nextAction] - which will be called with no argument after the item is successfully saved, or with the error if it failed. The return value will be that of `nextAction` or `undefined` if it was not provided.
   * @returns {Promise<*>} Resolves with the optional callback result. Cancellation reports a SaveCancelledError to the callback, or resolves to undefined when no callback is supplied.
   * @category Saving Items
   */
  async saveItemAs(item, nextAction) {
    if (!item) return;
    if (typeof item.saveAs !== "function") return;

    const saveOptions =
      typeof item.getSaveDialogOptions === "function" ? item.getSaveDialogOptions() : {};

    const itemPath = item.getPath();
    const isCurrent = captureSaveTarget(this, item);
    if (itemPath && !saveOptions.defaultPath) saveOptions.defaultPath = itemPath;

    const window = this.container?.getWindow() ?? this.applicationDelegate;
    const { filePath: newItemPath } = await window.showSaveDialog(saveOptions);
    if (!newItemPath || !isCurrent()) {
      return nextAction ? nextAction(new SaveCancelledError("Save Cancelled")) : undefined;
    }

    try {
      assertSaveCompleted(item, await item.saveAs(newItemPath));
    } catch (error) {
      if (nextAction) return nextAction(error);
      if (isSaveCancellationError(error)) return;
      this.handleSaveError(error, item);
      return;
    }
    return nextAction ? nextAction() : undefined;
  }

  /**
   * @public
   * @status public
   *
   * Save all saveable items with unsaved or pending changes.
   *
   * An item with async edits can report them through a synchronous
   * `hasPendingChanges()` predicate. For an item with an existing URI,
   * `savePendingChanges(beforeSave)` can queue the save behind its current
   * edits and await `beforeSave()` immediately before writing.
   *
   * @param {PaneItemSaveBatch} [saves] - Save batch that avoids writing shared documents twice.
   * @returns {Promise<Array<*>>} that resolves when all items have been saved.
   * @category Saving Items
   */
  async saveItems(saves = new PaneItemSaveBatch(this)) {
    return Promise.all(
      this.getItemsToSave().map((item) => {
        // Saving an earlier item can synchronously close or move this view.
        if (!this.hasItem(item) || item.isDestroyed?.()) return;
        return saves.save(this, item);
      }),
    );
  }

  getItemsToSave() {
    return this.getItems().filter((item) => this.isItemToSave(item));
  }

  /** @private */
  isItemToSave(item) {
    if (item.isDestroyed?.()) return false;
    const method = getItemURI(item) == null ? "saveAs" : "save";
    return typeof item[method] === "function" && hasUnsavedChanges(item);
  }

  /** @private */
  saveDirtyItem(item) {
    if (getItemURI(item) != null && typeof item.savePendingChanges === "function") {
      return this.completeSave(item, undefined, () =>
        item.savePendingChanges(() => this.promptOnSaveConflictedFile(item)),
      );
    }
    return this.saveItem(item);
  }

  /**
   * @public
   * @status public
   *
   * Find the first pane item with the given URI.
   *
   * @param {String} uri - containing a URI.
   * @returns {*|undefined} first item that matches the given URI or undefined if none exists.
   */
  itemForURI(uri) {
    return this.items.find((item) => {
      if (typeof item.getURI === "function") {
        return item.getURI() === uri;
      } else if (typeof item.getUri === "function") {
        return item.getUri() === uri;
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Activate the first item that matches the given URI.
   *
   * @param {String} uri - containing a URI.
   * @returns {Boolean} indicating whether an item matching the URI was found.
   */
  activateItemForURI(uri) {
    const item = this.itemForURI(uri);
    if (item) {
      this.activateItem(item);
      return true;
    } else {
      return false;
    }
  }

  /**
   * @category Lifecycle
   */

  /**
   * @public
   * @status public
   *
   * Determine whether the pane is active.
   *
   * @returns {Boolean}
   * @category Activation
   */
  isActive() {
    return this.container && this.container.getActivePane() === this;
  }

  /**
   * @public
   * @status public
   *
   * Makes this pane the *active* pane, causing it to gain focus.
   * @category Activation
   */
  activate() {
    if (this.isDestroyed()) throw new Error("Pane has been destroyed");
    // `focused` is otherwise cleared only by a DOM blur, and no blur fires
    // while the window is not the focused one -- so a pane activated in the
    // background keeps claiming focus for good, and `PaneElement`'s
    // `connectedCallback` hands focus back to it the next time its element is
    // reparented. Closing a pane reparents whatever the collapsing axis left
    // behind, so a stale claim there lands focus in a pane that is not the
    // active one. At most one pane in a container holds focus.
    const previous = this.container && this.container.getActivePane();
    if (previous && previous !== this) previous.blur();
    this.focused = true;

    if (this.container) this.container.didActivatePane(this);
    this.emitter.emit("did-activate");
  }

  /**
   * @public
   * @status public
   *
   * Close the pane and destroy all its items.
   *
   * Closing the active pane activates the most recently used remaining pane.
   *
   * If this is the last pane, all the items will be destroyed but the pane
   * itself will not be destroyed.
   */
  destroy() {
    this.container?.assertMutable?.();
    if (this.container && this.container.isAlive() && this.container.getPanes().length === 1) {
      return this.destroyItems();
    }
    return this.transactActiveState(() => {
      this.emitter.emit("will-destroy");
      this.alive = false;
      if (this.pendingItemSubscription) {
        this.pendingItemSubscription.dispose();
        this.pendingItemSubscription = null;
      }
      if (this.container) {
        this.container.willDestroyPane({ pane: this });
        if (this.isActive()) this.container.activatePaneAfterDestroy();
      }
      this.emitter.emit("did-destroy");
      this.emitter.dispose();
      completeCleanup(
        [
          ...this.items.flatMap((item) => [
            () => {
              if (typeof item.destroy === "function") item.destroy();
            },
            () => {
              if (this.hasItem(item)) this.removeItem(item, false, { preservePane: true });
            },
          ]),
          () => this.container?.didDestroyPane({ pane: this }),
        ],
        "Unable to finish destroying the pane items",
      );
    });
  }

  isAlive() {
    return this.alive;
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this pane has been destroyed.
   *
   * @returns {Boolean}
   */
  isDestroyed() {
    return !this.isAlive();
  }

  /**
   * @category Splitting
   */

  /**
   * @public
   * @status public
   *
   * Create a new pane to the left of this pane.
   *
   * @param {Object} [params] - with the following keys:
   * @param {Array} [params.items] - of items to add to the new pane.
   * @param {Boolean} [params.activate] - `false` will leave the currently active pane active instead of activating the new pane. Defaults to `true`.
   * @returns {Pane} new {@link Pane}.
   */
  splitLeft(params) {
    return this.split("horizontal", "before", params);
  }

  /**
   * @public
   * @status public
   *
   * Create a new pane to the right of this pane.
   *
   * @param {Object} [params] - with the following keys:
   * @param {Array} [params.items] - of items to add to the new pane.
   * @param {Boolean} [params.activate] - `false` will leave the currently active pane active instead of activating the new pane. Defaults to `true`.
   * @returns {Pane} new {@link Pane}.
   */
  splitRight(params) {
    return this.split("horizontal", "after", params);
  }

  /**
   * @public
   * @status public
   *
   * Creates a new pane above the receiver.
   *
   * @param {Object} [params] - with the following keys:
   * @param {Array} [params.items] - of items to add to the new pane.
   * @param {Boolean} [params.activate] - `false` will leave the currently active pane active instead of activating the new pane. Defaults to `true`.
   * @returns {Pane} new {@link Pane}.
   */
  splitUp(params) {
    return this.split("vertical", "before", params);
  }

  /**
   * @public
   * @status public
   *
   * Creates a new pane below the receiver.
   *
   * @param {Object} [params] - with the following keys:
   * @param {Array} [params.items] - of items to add to the new pane.
   * @param {Boolean} [params.activate] - `false` will leave the currently active pane active instead of activating the new pane. Defaults to `true`.
   * @returns {Pane} new {@link Pane}.
   */
  splitDown(params) {
    return this.split("vertical", "after", params);
  }

  // An edge drop adds a whole column or row, even when the pane under
  // the pointer is only one part of a nested split.
  containerEdge(direction) {
    const orientation = direction === "left" || direction === "right" ? "horizontal" : "vertical";
    const side = direction === "left" || direction === "up" ? "before" : "after";
    const root = this.container.getRoot();
    const anchor =
      root.orientation === orientation ? root.children.at(side === "before" ? 0 : -1) : root;
    return { orientation, side, anchor };
  }

  splitAtContainerEdge(direction, params) {
    const { orientation, side, anchor } = this.containerEdge(direction);
    return this.split(orientation, side, params, anchor);
  }

  split(orientation, side, params, anchor = this) {
    this.container?.assertMutable?.();
    const incomingItems = (params?.items || []).filter(Boolean);
    this.container.assertItemsAvailable(incomingItems, null);
    for (const item of incomingItems) assertItemLocation(item, this.container.getLocation());
    return this.transactActiveState(() => {
      let axis;
      if (anchor.parent.orientation !== orientation) {
        const previousParent = anchor.parent;
        axis = new PaneAxis(
          {
            container: this.container,
            orientation,
            children: [anchor],
            flexScale: anchor.flexScale,
          },
          this.viewRegistry,
        );
        previousParent.replaceChild(anchor, axis);
        anchor.setFlexScale(1);
      }

      const newPane = new Pane(
        Object.assign(
          {
            applicationDelegate: this.applicationDelegate,
            notificationManager: this.notificationManager,
            deserializerManager: this.deserializerManager,
            config: this.config,
            viewRegistry: this.viewRegistry,
          },
          params,
        ),
      );

      try {
        if (side === "before") anchor.parent.insertChildBefore(anchor, newPane);
        else anchor.parent.insertChildAfter(anchor, newPane);
      } catch (error) {
        if (
          axis &&
          !newPane.getContainer() &&
          anchor.parent === axis &&
          axis.getChildren().length === 1
        ) {
          completeCleanup(
            [() => axis.reparentLastChild()],
            "Unable to restore the previous pane layout",
            [error],
          );
        }
        throw error;
      }

      if (!params || params.activate !== false) {
        newPane.activate();
      }
      return newPane;
    });
  }

  // If the parent is a horizontal axis, returns its first child if it is a pane;
  // otherwise returns this pane.
  findLeftmostSibling() {
    if (this.parent.orientation === "horizontal") {
      const [leftmostSibling] = this.parent.children;
      if (leftmostSibling instanceof PaneAxis) {
        return this;
      } else {
        return leftmostSibling;
      }
    } else {
      return this;
    }
  }

  findRightmostSibling() {
    if (this.parent.orientation === "horizontal") {
      const rightmostSibling = this.parent.children[this.parent.children.length - 1];
      if (rightmostSibling instanceof PaneAxis) {
        return this;
      } else {
        return rightmostSibling;
      }
    } else {
      return this;
    }
  }

  // If the parent is a horizontal axis, returns its first child if it is a pane;
  // otherwise returns a new pane created by splitting this pane leftward.
  findOrCreateLeftmostSibling(params) {
    const leftmostSibling = this.findLeftmostSibling();
    if (leftmostSibling === this) {
      return this.splitLeft(params);
    } else {
      return leftmostSibling;
    }
  }

  // If the parent is a horizontal axis, returns its last child if it is a pane;
  // otherwise returns a new pane created by splitting this pane rightward.
  findOrCreateRightmostSibling(params) {
    const rightmostSibling = this.findRightmostSibling();
    if (rightmostSibling === this) {
      return this.splitRight(params);
    } else {
      return rightmostSibling;
    }
  }

  // If the parent is a vertical axis, returns its first child if it is a pane;
  // otherwise returns this pane.
  findTopmostSibling() {
    if (this.parent.orientation === "vertical") {
      const [topmostSibling] = this.parent.children;
      if (topmostSibling instanceof PaneAxis) {
        return this;
      } else {
        return topmostSibling;
      }
    } else {
      return this;
    }
  }

  findBottommostSibling() {
    if (this.parent.orientation === "vertical") {
      const bottommostSibling = this.parent.children[this.parent.children.length - 1];
      if (bottommostSibling instanceof PaneAxis) {
        return this;
      } else {
        return bottommostSibling;
      }
    } else {
      return this;
    }
  }

  // If the parent is a vertical axis, returns its first child if it is a pane;
  // otherwise returns a new pane created by splitting this pane upward.
  findOrCreateTopmostSibling(params) {
    const topmostSibling = this.findTopmostSibling();
    if (topmostSibling === this) {
      return this.splitUp(params);
    } else {
      return topmostSibling;
    }
  }

  // If the parent is a vertical axis, returns its last child if it is a pane;
  // otherwise returns a new pane created by splitting this pane bottomward.
  findOrCreateBottommostSibling(params) {
    const bottommostSibling = this.findBottommostSibling();
    if (bottommostSibling === this) {
      return this.splitDown(params);
    } else {
      return bottommostSibling;
    }
  }

  /**
   * Close the pane unless the user cancels the action via a dialog.
   *
   * @param {Object} [options] - Optional close guard.
   * @param {Function} [options.beforeClose] - Run synchronously after approvals. Return false to cancel.
   * @returns {Promise} that resolves once the pane is either closed, or the closing has been cancelled.
   * @private
   */
  async close({ beforeClose } = {}) {
    const items = this.getItems();
    if (!items.length) {
      if (beforeClose?.() === false) return false;
      return this.destroy();
    }
    // Run vetoes before asking about shared documents. A cancellation or a
    // new edit during a later prompt leaves the entire pane intact.
    const prepared = await Promise.all(
      items.map((item, index) =>
        this.prepareToDestroyItem(item, false, { deferPrompt: true, index }),
      ),
    );
    if (this.items.length !== items.length || prepared.some((entry) => !entry?.canDestroy()))
      return;
    const entries = items.map((item) => ({ pane: this, item }));
    return confirmItemsClose(this.container?.workspace, entries, {}, () => {
      if (prepared.some((entry) => !entry.canDestroy())) return false;
      if (beforeClose?.() === false) return false;
      // The final pane stays mounted. Commit the prepared removals directly
      // so destroyItems() cannot run the same listeners and dialogs again.
      if (this.container?.isAlive() && this.container.getPanes().length === 1)
        return prepared.map((entry) => entry.destroy());
      return this.destroy();
    });
  }

  handleSaveError(error, item) {
    const itemPath = error.path || (typeof item.getPath === "function" && item.getPath());
    const addWarning = (reason, affectedPath = itemPath) => {
      this.notificationManager.addWarning("Unable to save file", {
        detail: `${affectedPath ? `Path: ${affectedPath}\n` : ""}${reason}`,
      });
    };

    const customMessage = this.getMessageForErrorCode(error.code);
    if (customMessage != null) {
      addWarning(error.message || customMessage);
    } else if (
      error.code === "EISDIR" ||
      (error.message && error.message.endsWith("is a directory"))
    ) {
      return addWarning(error.message);
    } else if (["EPERM", "EBUSY", "UNKNOWN", "EEXIST", "ELOOP", "EAGAIN"].includes(error.code)) {
      addWarning(error.message);
    } else {
      const errorMatch = /ENOTDIR, not a directory '([^']+)'/.exec(error.message);
      if (errorMatch) {
        const fileName = errorMatch[1];
        addWarning(error.message, fileName);
      } else if (usesSavePreflight(item)) {
        addWarning(error.message);
      } else {
        throw error;
      }
    }
  }

  getMessageForErrorCode(errorCode) {
    switch (errorCode) {
      case "EACCES":
        return "Permission denied";
      case "ECONNRESET":
        return "Connection reset";
      case "EINTR":
        return "Interrupted system call";
      case "EIO":
        return "I/O error writing file";
      case "ELOSSYDECODING":
        return "Reopen the file in the correct encoding before saving";
      case "ENOSPC":
        return "No space left on device";
      case "ENOTSUP":
        return "Operation not supported on socket";
      case "ENXIO":
        return "No such device or address";
      case "EROFS":
        return "Read-only file system";
      case "ESPIPE":
        return "Invalid seek";
      case "ETIMEDOUT":
        return "Connection timed out";
    }
  }
};

module.exports.SaveCancelledError = SaveCancelledError;
module.exports.SaveConflictedError = SaveConflictedError;
module.exports.isSaveCancellationError = isSaveCancellationError;

function getItemURI(item) {
  if (typeof item.getURI === "function") return item.getURI();
  if (typeof item.getUri === "function") return item.getUri();
}

// A dialog grants permission for one document at one path. Reusing the
// same view or moving away and back cannot transfer that permission.
function captureSaveTarget(pane, item) {
  const attached = pane.hasItem(item);
  const document = documentForItem(item);
  const buffer = fileEditorForItem(item)?.getBuffer();
  const path = item.getPath?.();
  const uri = getItemURI(item);
  const revision = item.getPaneItemRevision?.();
  const pathRevision = buffer?.getPathRevision();
  return () =>
    !item.isDestroyed?.() &&
    (!attached || (pane.isAlive() && pane.hasItem(item))) &&
    documentForItem(item) === document &&
    fileEditorForItem(item)?.getBuffer() === buffer &&
    item.getPath?.() === path &&
    getItemURI(item) === uri &&
    item.getPaneItemRevision?.() === revision &&
    buffer?.getPathRevision() === pathRevision;
}

function hasUnsavedChanges(item) {
  return (
    (typeof item.getFileState === "function" && item.getFileState() !== "unmodified") ||
    item.hasPendingChanges?.() === true
  );
}

function usesSavePreflight(item) {
  return typeof item.saveWithPreflight === "function";
}

function assertSaveCompleted(item, result) {
  if (result === false && usesSavePreflight(item)) throw new SaveCancelledError("Save cancelled");
}
