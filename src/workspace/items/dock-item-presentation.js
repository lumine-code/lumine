"use strict";

const Dock = require("../layout/dock");
const { defaultLocationForItem, allowedLocationsForItem } = require("../panes/pane-item-locations");
const { SPLIT_METHODS } = require("./open-destination");

// A synchronous dock command reuses a constructed item. Its placement belongs
// to the window snapshot, independently of the URI opener's location store.
module.exports = class DockItemPresentation {
  #locations = new Map();
  #placing = new WeakSet();
  #requests = new WeakMap();
  #sequence = 0;

  constructor(workspace, isAvailable) {
    this.workspace = workspace;
    this.isAvailable = isAvailable;
  }

  serialize() {
    return [...this.#locations];
  }

  restore(locations) {
    this.#locations.clear();
    if (!Array.isArray(locations)) return;
    for (const entry of locations) {
      if (!Array.isArray(entry)) continue;
      const [uri, location] = entry;
      if (
        typeof uri === "string" &&
        typeof location === "string" &&
        this.workspace.paneContainers[location] instanceof Dock
      ) {
        this.#locations.set(uri, location);
      }
    }
  }

  remember(item, uri, location, persist = true) {
    if (!uri) return;
    const preferred = location === defaultLocationForItem(item) ? undefined : location;
    if (preferred && this.workspace.paneContainers[preferred] instanceof Dock) {
      this.#locations.set(uri, preferred);
    } else {
      this.#locations.delete(uri);
    }
    if (!persist || !this.workspace.enablePersistence || this.#placing.has(item)) return;
    const store = this.workspace.itemLocationStore;
    const saved = preferred ? store.save(uri, preferred) : store.delete(uri);
    saved?.catch((error) => console.error("Unable to save the pane item location", error));
  }

  #resolve(item) {
    if (!item || typeof item !== "object" || typeof item.then === "function") {
      throw new TypeError("A dock item must be constructed synchronously before it is shown.");
    }
    const workspace = this.workspace;
    if (workspace.paneForItem(item)) return item;
    return (
      workspace.getPaneItemForSingletonKey(item.getSingletonKey?.()) ??
      workspace.getPaneItemForURI(workspace.getItemURI(item)) ??
      item
    );
  }

  #destination(item, location) {
    const { paneContainers } = this.workspace;
    const allowed = allowedLocationsForItem(item).filter(
      (candidate) => paneContainers[candidate] instanceof Dock,
    );
    const preferred =
      location ??
      this.#locations.get(this.workspace.getItemURI(item)) ??
      defaultLocationForItem(item);
    return paneContainers[allowed.includes(preferred) ? preferred : allowed[0]];
  }

  #select(item, pane, split, current) {
    const nested = this.#placing.has(item);
    this.#placing.add(item);
    try {
      if (split) {
        const edge = SPLIT_METHODS.get(split);
        if (!edge) throw new TypeError(`Invalid dock split '${split}'.`);
        const sibling = pane[edge[0]]();
        pane = sibling === pane ? pane[edge[1]]({ items: [item], activate: false }) : sibling;
      }
      if (!current() || pane.isDestroyed()) return;
      if (pane.getPendingItem() === item) pane.clearPendingItem();
      if (!current() || pane.isDestroyed()) return;
      pane.activateItem(item);
      return pane;
    } finally {
      if (!nested) this.#placing.delete(item);
    }
  }

  show(candidate, { focus = false, location, split, toggle = false } = {}) {
    if (!this.isAvailable()) return;
    const workspace = this.workspace;
    const containers = workspace.paneContainers;
    const request = ++this.#sequence;
    const item = this.#resolve(candidate);
    if (item.isDestroyed?.() || !this.isAvailable() || workspace.paneContainers !== containers)
      return;

    // A package callback can reveal this same singleton again. Selection
    // alone cannot tell which call still owns focus and the open event.
    // Resolution itself calls package getters, so a newer request can
    // already own this item by the time its identity becomes known.
    if (this.#requests.get(item) > request) return;
    this.#requests.set(item, request);
    const current = () =>
      this.#requests.get(item) === request &&
      workspace.paneContainers === containers &&
      this.isAvailable();
    const existing = workspace.paneForItem(item);
    const dock = existing
      ? containers[existing.getContainer().getLocation()]
      : this.#destination(item, location);
    if (!current() || !(dock instanceof Dock)) return;
    if (toggle && existing?.getActiveItem() === item && dock.isVisibilityRequested()) {
      dock.hide();
      return;
    }
    const target = existing ?? dock.getActivePane();
    if (!target || target.isDestroyed()) return;
    const pane = this.#select(item, target, existing ? undefined : split, current);
    if (!pane) return;
    const selected = () => current() && !pane.isDestroyed() && pane.getActiveItem() === item;
    const shown = () => selected() && dock.isVisibilityRequested();
    if (!selected()) return;
    dock.show();
    if (!shown()) return;
    if (focus && dock.isContentVisible()) pane.activate();
    if (!shown()) return;

    const uri = workspace.getItemURI(item);
    if (!shown()) return;
    workspace.forgetClosedItemURI(uri);
    workspace.emitter.emit("did-open", { uri, pane, item, index: pane.getActiveItemIndex() });
    if (shown() && uri) workspace.packageManager.hooks.trigger(`${uri}:uri-opened`);
    if (shown()) return item;
  }
};
