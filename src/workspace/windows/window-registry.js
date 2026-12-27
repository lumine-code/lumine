"use strict";

const EditorWindow = require("./editor-window");

// Registrations live as long as their presentation. The workspace replaces
// its event emitter on reset, so always publish through the current one.
module.exports = class WindowRegistry {
  #workspace;
  #windows = new Set();
  main = null;

  constructor(workspace) {
    this.#workspace = workspace;
  }

  initialize(windowService, domWindow) {
    const workspace = this.#workspace;
    const main = new EditorWindow({
      workspace,
      editorContainer: workspace.getCenter().paneContainer,
      windowService,
      main: true,
    });
    this.main = main;
    for (const location of ["left", "right", "bottom"]) {
      workspace.paneContainers[location].paneContainer.editorWindow = main;
    }
    if (domWindow) main.setPresentation(domWindow, workspace.element ?? null);
    this.add(main);
    return main;
  }

  add(window) {
    const workspace = this.#workspace;
    if (window.getWorkspace() !== workspace || this.#windows.has(window) || window.isDestroyed())
      throw new TypeError("An editor window must belong to this workspace exactly once.");
    this.#windows.add(window);
    const subscription = window.onDidDestroy(() => {
      this.#windows.delete(window);
      if (window === this.main) this.main = null;
      workspace.disposables.remove(subscription);
      subscription.dispose();
      workspace.emitter.emit("did-remove-window", window);
    });
    workspace.disposables.add(subscription);
    workspace.emitter.emit("did-add-window", window);
  }

  has(window) {
    return this.#windows.has(window);
  }

  all() {
    return [...this.#windows];
  }

  focused() {
    for (const window of this.#windows) {
      if (window.getDocument()?.hasFocus()) return window;
    }
    return null;
  }

  forElement(element) {
    let owner = element?.ownerDocument;
    while (owner) {
      for (const window of this.#windows) {
        if (window.getDocument() === owner) return window;
      }
      try {
        owner = owner.defaultView?.frameElement?.ownerDocument;
      } catch {
        return null;
      }
    }
    return null;
  }
};
