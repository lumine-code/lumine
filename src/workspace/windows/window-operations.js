"use strict";

const { Disposable } = require("@lumine-code/event-kit");
const transferPaneLayout = require("../panes/pane-window-transfer");

module.exports = class WindowOperations {
  #workspace;
  #registry;
  #cleanupDepth = 0;
  #pendingOpens = new Set();
  #authorizedOpens = new WeakMap();
  preparingToUnload = false;
  mutationDepth = 0;
  active = new Map();

  constructor(workspace, registry) {
    this.#workspace = workspace;
    this.#registry = registry;
  }

  get changing() {
    return this.preparingToUnload || this.#cleanupDepth > 0 || this.#workspace.projectStateChanging;
  }

  beginCleanup() {
    this.#cleanupDepth++;
    return new Disposable(() => this.#cleanupDepth--);
  }

  // The token is the exact options object, consumed by open(). No public
  // option can bypass an unload, project switch or cleanup barrier.
  #openFor(reason, options) {
    this.#authorizedOpens.set(options, reason);
    try {
      return this.#workspace.openEditorWindow(options);
    } finally {
      this.#authorizedOpens.delete(options);
    }
  }

  openForRestore(persistentId) {
    return this.#openFor("restore", { show: false, persistentId });
  }

  open(options) {
    const workspace = this.#workspace;
    const reason = this.#authorizedOpens.get(options);
    this.#authorizedOpens.delete(options);
    if (
      this.#cleanupDepth ||
      (this.preparingToUnload && reason !== "transfer") ||
      (workspace.projectStateChanging && reason !== "transfer" && reason !== "restore")
    )
      return Promise.reject(new Error("The workspace windows are preparing to unload."));
    if (!workspace.editorWindowHost || !workspace.isAlive())
      return Promise.reject(new Error("This workspace cannot open an editor window."));
    const opening = workspace.editorWindowHost.open(options);
    this.#pendingOpens.add(opening);
    return opening.finally(() => this.#pendingOpens.delete(opening));
  }

  run(windows, callback) {
    if (this.changing)
      return Promise.reject(new Error("The workspace windows are preparing to unload."));
    if (windows.some((window) => this.active.has(window)))
      return Promise.reject(new Error("An editor window operation is already in progress."));
    const operation = Promise.resolve().then(callback);
    for (const window of windows) this.active.set(window, operation);
    return operation.finally(() => {
      for (const window of windows) {
        if (this.active.get(window) === operation) this.active.delete(window);
      }
    });
  }

  mutate(callback) {
    this.mutationDepth++;
    try {
      return callback();
    } finally {
      this.mutationDepth--;
    }
  }

  async whenIdle({ prepareToUnload = true } = {}) {
    if (prepareToUnload) this.preparingToUnload = true;
    while (this.active.size || this.#pendingOpens.size)
      await Promise.allSettled(new Set([...this.active.values(), ...this.#pendingOpens]));
  }

  async close(window) {
    const workspace = this.#workspace;
    if (!this.#registry.has(window)) return false;
    if (window.isMain()) {
      await workspace.windowService.close();
      return true;
    }
    if (this.active.has(window)) return false;
    return this.run([window], async () => {
      const container = window.getEditorContainer();
      const items = container.getPaneItems();
      if (
        !(await container.confirmClose({
          windowCloseRequested: false,
          projectHasPaths: workspace.project.getPaths().length > 0,
        }))
      )
        return false;
      const currentItems = container.getPaneItems();
      if (
        currentItems.length !== items.length ||
        currentItems.some((item, index) => item !== items[index])
      )
        return false;
      await workspace.releaseEditorWindow(window);
      return true;
    });
  }

  detach(sourceWindow, transfer) {
    const workspace = this.#workspace;
    return this.run([sourceWindow], async () => {
      const destination = await this.#openFor("transfer", { show: false });
      this.active.set(destination, this.active.get(sourceWindow));
      try {
        try {
          await transfer(destination);
        } catch (error) {
          if (!destination.getEditorContainer().hasPaneItems())
            await workspace.releaseEditorWindow(destination);
          else await destination.windowService.show();
          throw error;
        }
        await destination.windowService.show();
        await destination.focus();
        return destination;
      } finally {
        this.active.delete(destination);
      }
    });
  }

  async attach(window) {
    if (!this.#registry.has(window) || window.isMain())
      throw new Error("Only an additional window of this workspace can be attached.");
    const workspace = this.#workspace;
    const main = this.#registry.main;
    // The title bar can receive a click before detach finishes focusing it.
    for (;;) {
      const pending = [this.active.get(window), this.active.get(main)].filter(Boolean);
      if (!pending.length) break;
      await Promise.allSettled(new Set(pending));
      if (!this.#registry.has(window)) return main;
    }
    return this.run([window, main], async () => {
      const source = window.getEditorContainer();
      await transferPaneLayout(workspace, source, main.getEditorContainer(), source.getPanes());
      await workspace.releaseEditorWindow(window);
      await main.focus();
      return main;
    });
  }

  async recover(window) {
    const workspace = this.#workspace;
    if (!workspace.isAlive() || this.changing || !this.#registry.has(window) || window.isMain())
      return;
    await this.whenIdle({ prepareToUnload: false });
    if (!workspace.isAlive() || this.changing || window.isDestroyed()) return;
    const main = this.#registry.main;
    await this.run([window, main], async () => {
      const source = window.getEditorContainer();
      const errors = [];
      await transferPaneLayout(workspace, source, main.getEditorContainer(), source.getPanes(), {
        sourceUnavailable: true,
        onRecoveryError: (error) => errors.push(error),
      });
      await workspace.releaseEditorWindow(window);
      await main.show();
      await main.focus();
      const restored = "Its editors have been restored in the main window.";
      workspace.notificationManager.addWarning("The editor window closed unexpectedly.", {
        description: errors.length
          ? `${restored} Some display state could not be restored.`
          : restored,
        ...(errors.length
          ? { detail: errors.map((error) => error.message).join("\n"), detailCollapsed: true }
          : {}),
        dismissable: true,
      });
    });
  }
};
