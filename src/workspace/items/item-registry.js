const { Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

module.exports = class ItemRegistry {
  #registrations = new WeakMap();
  #singletonItems = new Map();
  #onAdd;

  constructor({ onAdd } = {}) {
    this.#onAdd = onAdd;
  }

  getSingletonKey(item) {
    const key = item.getSingletonKey?.();
    if (key == null) return null;
    if (typeof key !== "string" || key.length === 0) {
      throw new Error("A pane item's singleton key must be a non-empty string or null.");
    }
    return key;
  }

  getItemForSingletonKey(key) {
    return key == null ? undefined : this.#singletonItems.get(key);
  }

  assertItemAvailable(item) {
    this.#assertIdentityAvailable(item);
    const key = this.getSingletonKey(item);
    this.#assertIdentityAvailable(item);
    this.#assertSingletonAvailable(item, key);
    return key;
  }

  #assertIdentityAvailable(item) {
    if (this.hasItem(item)) {
      throw new Error(`The workspace can only contain one instance of item ${item}`);
    }
  }

  #assertSingletonAvailable(item, key) {
    const existing = this.getItemForSingletonKey(key);
    if (existing && existing !== item) {
      throw new Error("The workspace already contains a view for this singleton key.");
    }
  }

  assertItemsAvailable(items) {
    const seenItems = new Set();
    const seenKeys = new Set();
    for (const item of items) {
      const key = this.assertItemAvailable(item);
      if (seenItems.has(item) || (key != null && seenKeys.has(key))) {
        throw new Error("A pane cannot contain duplicate item identities or singleton keys.");
      }
      seenItems.add(item);
      if (key != null) seenKeys.add(key);
    }
  }

  #refreshSingletonKey(item, registration) {
    if (this.#registrations.get(item) !== registration) return;
    const key = this.getSingletonKey(item);
    if (this.#registrations.get(item) !== registration) return;
    this.#assertSingletonAvailable(item, key);
    const previous = registration.key;
    if (previous === key) return;
    if (previous != null) this.#singletonItems.delete(previous);
    registration.key = key;
    if (key != null) this.#singletonItems.set(key, item);
  }

  addItem(item, pane) {
    this.#assertIdentityAvailable(item);
    const registration = { pane, key: null, subscription: null, membership: null };
    this.#registrations.set(item, registration);
    const lease = new Disposable(() => this.#removeRegistration(item, registration));
    try {
      this.#refreshSingletonKey(item, registration);
      const subscribe = item.onDidChangeSingletonKey || item.onDidChangeURI;
      if (
        this.#registrations.get(item) === registration &&
        typeof item.getSingletonKey === "function" &&
        typeof subscribe === "function"
      ) {
        this.#retainResource(
          item,
          registration,
          "subscription",
          subscribe.call(item, () => this.#refreshSingletonKey(item, registration)),
        );
      }
      if (this.#registrations.get(item) === registration && this.#onAdd)
        this.#retainResource(item, registration, "membership", this.#onAdd(item));
    } catch (error) {
      completeCleanup([() => lease.dispose()], "Unable to register pane item", [error]);
    }
    return lease;
  }

  #retainResource(item, registration, kind, resource) {
    if (resource == null) return;
    if (!Disposable.isDisposable(resource)) throw new TypeError("Expected a pane item disposable.");
    if (this.#registrations.get(item) === registration) registration[kind] = resource;
    else resource.dispose();
  }

  #removeRegistration(item, registration) {
    if (this.#registrations.get(item) !== registration) return false;
    this.#registrations.delete(item);
    if (registration.key != null) this.#singletonItems.delete(registration.key);
    const { membership, subscription } = registration;
    // A package can synchronously reopen its item while unsubscribing.
    // Release the old index entry before handing control to that package.
    if (membership && subscription) {
      completeCleanup(
        [() => membership.dispose(), () => subscription.dispose()],
        "Failed to release pane item registrations",
      );
    } else (membership ?? subscription)?.dispose();
    return true;
  }

  removeItem(item, pane) {
    const registration = this.#registrations.get(item);
    if (!registration || (pane !== undefined && registration.pane !== pane)) return false;
    return this.#removeRegistration(item, registration);
  }

  hasItem(item, pane) {
    const registration = this.#registrations.get(item);
    return Boolean(registration && (pane === undefined || registration.pane === pane));
  }

  paneForItem(item) {
    const pane = this.#registrations.get(item)?.pane;
    if (pane?.hasAttachedItem?.(item) === false) return undefined;
    return pane;
  }
};
