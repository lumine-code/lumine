"use strict";

function isPersistent(item) {
  return typeof item.isPersistentDockItem === "function" && item.isPersistentDockItem();
}

// One change owns the persistent items it detaches. Restoration and the
// prepared project switch must finish synchronously, while an ordinary clear
// waits for close listeners. All three share the same recovery rules.
module.exports = class LayoutChange {
  constructor(workspace, locations, guard) {
    this.workspace = workspace;
    this.locations = locations;
    this.guard = guard;
  }

  #panes() {
    return this.workspace.getPanesIn(this.locations);
  }

  restore(containers, deserializers, closedURIs) {
    const detached = [];
    try {
      if (containers) {
        this.#detach(detached);
        this.#destroyPanes();
      }
      // Teardown emits close events for outgoing tabs. Only install the new
      // history after that work succeeds and the restore still owns the layout.
      this.guard();
      if (closedURIs != null) this.workspace.closedItems.restore(closedURIs);
      if (containers) {
        for (const location of this.locations) {
          this.guard();
          this.workspace.paneContainers[location].deserialize(containers[location], deserializers);
        }
      }
      this.#finish(detached);
    } catch (error) {
      this.#recover(detached, error);
    }
  }

  async clear() {
    this.guard();
    const detached = [];
    // A close listener can yield and supersede this operation. Pane checks
    // canDestroy immediately before committing each individual removal.
    let failed = false;
    const canDestroy = () => {
      if (failed) return false;
      this.guard();
      return true;
    };
    try {
      this.#detach(detached);
      for (const pane of this.#panes()) {
        this.guard();
        await Promise.all(
          pane.getItems().map((item) => pane.destroyItem(item, true, { canDestroy })),
        );
        this.guard();
      }
      this.#finishClear(detached);
    } catch (error) {
      // Promise.all can reject while other close listeners are still pending.
      // Their completions must not remove items from the recovered layout.
      failed = true;
      this.#recover(detached, error);
    }
  }

  async prepareToClear() {
    this.guard();
    const entries = this.#panes().map((pane) => ({ pane, items: pane.getItems() }));
    const results = await Promise.allSettled(
      entries.flatMap(({ pane, items }) =>
        items
          .filter((item) => !isPersistent(item))
          .map((item) => pane.prepareToDestroyItem(item, true)),
      ),
    );
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Unable to prepare the workspace for closing");

    const prepared = results.map((result) => result.value);
    const assertReady = () => {
      this.guard();
      const current = this.#panes();
      if (
        current.length !== entries.length ||
        entries.some(({ pane, items }, index) => {
          if (current[index] !== pane) return true;
          const present = pane.getItems();
          return present.length !== items.length || present.some((item, i) => item !== items[i]);
        }) ||
        prepared.some((item) => !item?.canDestroy())
      ) {
        throw new Error("The workspace changed or an item prevented the project from closing.");
      }
    };
    assertReady();
    return {
      assertReady,
      clear: () => {
        assertReady();
        const detached = [];
        try {
          this.#detach(detached);
          for (const item of prepared) {
            this.guard();
            item.destroy();
          }
          this.#finishClear(detached);
        } catch (error) {
          this.#recover(detached, error);
        }
      },
    };
  }

  #finishClear(detached) {
    this.#destroyPanes();
    this.#finish(detached, { clearHistory: true });
  }

  #finish(detached, { clearHistory = false } = {}) {
    const workspace = this.workspace;
    for (const entry of detached) this.#attach(entry);
    this.guard();
    if (clearHistory) workspace.closedItems.clear();
    workspace.refreshCenterEditors();
  }

  #destroyPanes() {
    this.guard();
    for (const pane of this.#panes()) {
      // The outgoing documents have already been confirmed. Empty even the
      // last pane directly so its destruction cannot start another save prompt.
      for (const item of pane.getItems()) {
        this.guard();
        pane.removeItem(item, false, { preservePane: true });
        item.destroy?.();
      }
      this.guard();
      pane.destroy();
    }
  }

  #detach(detached) {
    for (const pane of this.#panes()) {
      for (const item of pane.getItems()) {
        this.guard();
        if (!isPersistent(item)) continue;
        this.guard();
        const container = this.workspace.paneContainerForItem(item);
        // Record ownership before removal. An observer can throw after the
        // pane has already relinquished this item.
        detached.push({
          item,
          location: container.getLocation(),
          visible: typeof container.isVisible === "function" ? container.isVisible() : true,
        });
        pane.removeItem(item, true);
        this.guard();
      }
    }
  }

  #attach({ item, location, visible }) {
    this.guard();
    if (item.isDestroyed?.()) return;
    const workspace = this.workspace;
    const uri = typeof item.getURI === "function" ? item.getURI() : undefined;
    this.guard();
    let container;
    if (workspace.paneForItem(item)) {
      container = workspace.paneContainerForItem(item);
    } else if (uri && workspace.paneForURI(uri)) {
      // The restored layout recreated its own copy of this item.
      if (typeof item.destroy === "function") item.destroy();
      this.guard();
      container = workspace.paneContainerForURI(uri);
    } else {
      container = workspace.paneContainers[location] || workspace.paneContainers.center;
      const pane = container.getActivePane();
      pane.addItem(item);
      this.guard();
      pane.activateItem(item);
      this.guard();
    }
    if (visible && typeof container?.show === "function") container.show();
  }

  #recover(detached, error) {
    const failures = [error];
    for (const entry of detached) {
      let current = true;
      try {
        this.guard();
      } catch {
        current = false;
      }
      try {
        if (current) {
          this.#attach(entry);
        } else if (!this.workspace.paneForItem(entry.item) && !entry.item.isDestroyed?.()) {
          // A reset cannot reach a detached item. Dispose only orphans, never
          // an item the replacement layout has already adopted.
          entry.item.destroy?.();
        }
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Unable to change the workspace layout and recover its items",
        { cause: error },
      );
    }
    throw error;
  }
};
