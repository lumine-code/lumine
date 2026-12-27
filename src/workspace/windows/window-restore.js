"use strict";

const { awaitLifecycleCleanup, throwLifecycleErrors } = require("../../base/lifecycle-errors");
const { releaseWindows } = require("./window-cleanup");

function hasPaneItemsToDeserialize(root) {
  if (!root) return false;
  if (root.deserializer === "Pane") return root.items?.some((item) => item != null) ?? false;
  if (root.deserializer === "PaneAxis") return root.children.some(hasPaneItemsToDeserialize);
  // A custom deserializer can create an editor even without serialized items.
  return true;
}

function hasPaneItemsToRestore(state, locations) {
  return locations.some((location) => {
    const container = state.paneContainers?.[location];
    if (!container) return false;
    if (location === "center") {
      return (
        hasPaneItemsToDeserialize((container.main ?? container).root) ||
        Boolean(
          container.windows?.some(({ container }) => hasPaneItemsToDeserialize(container?.root)),
        )
      );
    }
    return hasPaneItemsToDeserialize(container.paneContainer?.root);
  });
}

// Keep the original session immutable. A failed native open puts its saved
// panes in the main window before any document models are deserialized.
function restoreInMain(center, saved) {
  const incoming = saved.container.root;
  const root = center.main.root;
  center.main.root =
    root?.deserializer === "Pane" && !hasPaneItemsToDeserialize(root)
      ? incoming
      : {
          deserializer: "PaneAxis",
          orientation: "horizontal",
          flexScale: 1,
          children: [root, incoming],
        };
  if (center.activeWindowId === saved.id) {
    center.activeWindowId = "main";
    center.main.activePaneId = saved.container.activePaneId;
  }
}

// A host created for a restore belongs to this attempt until it is shown.
// Reused windows and successfully presented documents survive a later error.
class WindowRestore {
  #workspace;
  #operations;
  #guard;
  #created = new Set();
  windows = [];
  retiring = [];

  constructor(workspace, operations, guard) {
    this.#workspace = workspace;
    this.#operations = operations;
    this.#guard = guard;
  }

  async prepare(state, options) {
    this.state = state;
    if (options.locations && !options.locations.includes("center")) return this;
    this.#guard();
    this.retiring = this.#workspace.getWindows().filter((window) => !window.isMain());
    const original = state.paneContainers?.center;
    const center = original?.main
      ? { ...original, main: { ...original.main }, windows: [] }
      : original;
    this.state = { ...state, paneContainers: { ...state.paneContainers, center } };
    try {
      for (const saved of original?.windows ?? []) {
        this.#guard();
        const existing = this.retiring.find((window) => window.persistentId === saved.id);
        if (existing) {
          this.retiring = this.retiring.filter((window) => window !== existing);
          this.windows.push({ saved, window: existing });
          continue;
        }
        let window;
        try {
          window = await this.#operations.openForRestore(saved.id);
        } catch (error) {
          this.#guard();
          restoreInMain(center, saved);
          this.#workspace.notificationManager.addWarning(
            "An editor window could not be restored. Its tabs were restored in the main window.",
            { detail: error.message },
          );
          continue;
        }
        this.#created.add(window);
        this.windows.push({ saved, window });
        this.#guard();
      }
      return this;
    } catch (error) {
      return this.#rollback(error);
    }
  }

  async restore(deserializers, options) {
    const workspace = this.#workspace;
    try {
      this.#guard();
      workspace.deserialize(this.state, deserializers, options, this.#guard);
      if (this.retiring.length) await releaseWindows(workspace, this.retiring, this.#guard);
      for (const { saved, window } of this.windows) {
        this.#guard();
        window.getEditorContainer().deserialize(saved.container, deserializers);
        this.#guard();
        await window.windowService.show();
        this.#created.delete(window);
      }
      this.#guard();
      const center = this.state.paneContainers?.center;
      const active = workspace
        .getWindows()
        .find((window) => window.persistentId === center?.activeWindowId);
      active?.getEditorContainer().getActivePane().activate();
    } catch (error) {
      return this.#rollback(error);
    }
  }

  async #rollback(error) {
    const failures = [error];
    for (const window of this.#created) {
      await awaitLifecycleCleanup(failures, () => {
        if (window.isDestroyed()) return;
        // A window observer may already have opened a live, unsaved item.
        // Preserve it even if the remaining layout could not be restored.
        if (window.getEditorContainer().hasPaneItems()) return window.windowService.show();
        return this.#workspace.releaseEditorWindow(window);
      });
    }
    this.#created.clear();
    throwLifecycleErrors(failures, "Unable to restore the workspace and release its new windows.");
  }
}

module.exports = { WindowRestore, hasPaneItemsToRestore };
