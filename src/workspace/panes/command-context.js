"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");
const TextEditor = require("../../editor/text-editor");
const { fileEditorForItem, embeddedEditorForItem } = require("../items/item-text-editors");

function elementForNode(node) {
  return node?.nodeType === 1 ? node : node?.parentElement;
}

// A control can represent an inactive tab without redirecting the document
// command context. Both lookups use the original target, independently.
module.exports = class PaneCommandContext {
  #targets = new WeakMap();

  constructor(workspace, items, ownsPane) {
    this.workspace = workspace;
    this.items = items;
    this.ownsPane = ownsPane;
  }

  addTarget(element, item) {
    const registration = { item };
    this.#targets.set(element, registration);
    return new Disposable(() => {
      if (this.#targets.get(element) === registration) this.#targets.delete(element);
    });
  }

  itemForTarget(target) {
    for (let element = elementForNode(target); element; element = element.parentElement) {
      const registration = this.#targets.get(element);
      if (registration && this.items.hasItem(registration.item)) return registration.item;
    }
  }

  #paneForElement(element) {
    while (element) {
      const pane = element.closest?.("lumine-pane")?.getModel?.();
      if (this.ownsPane(pane)) return pane;
      try {
        element = element.ownerDocument?.defaultView?.frameElement;
      } catch {
        break;
      }
    }
  }

  resolve(eventOrElement) {
    // Links and forms have their own target property. A nodeType check also
    // works for nodes created in an auxiliary window or an embedded frame.
    const target = eventOrElement?.nodeType
      ? eventOrElement
      : (eventOrElement?.target ?? eventOrElement);
    const element = elementForNode(target);
    const workspace = this.workspace;
    const window =
      workspace.getWindowForElement(target) ??
      workspace.getFocusedWindow() ??
      workspace.getMainWindow();
    const localPane = this.#paneForElement(element);
    // A dock acts on the active center document. Outside a pane use the
    // document shown in the target window, even if another window has focus.
    const documentPane = localPane
      ? localPane.getContainer().getLocation() === "center"
        ? localPane
        : workspace.getCenter().getActivePane()
      : (window?.getEditorContainer().getActivePane() ?? workspace.getCenter().getActivePane());
    const pane = localPane ?? documentPane;
    const documentItem = documentPane?.getActiveItem();
    const directEditor = workspace.getTextEditorForElement(element, { includeMini: false });
    return Object.freeze({
      window,
      pane,
      item: pane?.getActiveItem(),
      editor: directEditor ?? (documentItem instanceof TextEditor ? documentItem : undefined),
      fileEditor: this.items.hasItem(directEditor) ? directEditor : fileEditorForItem(documentItem),
      embeddedEditor: directEditor ?? embeddedEditorForItem(documentItem),
      documentPane,
      documentItem,
    });
  }

  captureActivation(pane, acceptsItem) {
    const subscriptions = new CompositeDisposable();
    const controller = new AbortController();
    const { signal } = controller;
    const dispose = () => {
      try {
        subscriptions.dispose();
      } finally {
        controller.abort();
      }
    };
    const container = pane?.getContainer();
    const window = container?.getWindow();
    if (
      !window ||
      window.isDestroyed() ||
      pane.isDestroyed() ||
      !this.ownsPane(pane) ||
      container.getActivePane() !== pane
    ) {
      dispose();
      return { signal, isCurrent: () => false, dispose };
    }

    const activeItem = pane.getActiveItem();
    const focusedWindow = this.workspace.getFocusedWindow();
    const document = window.getDocument();
    const focusDocument = focusedWindow?.getDocument() ?? document;
    const focusedElement = focusDocument?.activeElement;
    const matchesItem = (item) => item === activeItem || acceptsItem?.(item) === true;
    try {
      // Retain each registration immediately in case a later one throws.
      subscriptions.add(pane.onWillDestroy(dispose));
      subscriptions.add(pane.onDidChangeWindow(dispose));
      subscriptions.add(window.onWillDestroy(dispose));
      subscriptions.add(
        container.onDidChangeActivePane((activePane) => {
          if (activePane !== pane) dispose();
        }),
      );
      subscriptions.add(
        pane.onDidChangeActiveItem((item) => {
          if (!matchesItem(item)) dispose();
        }),
      );
      if (focusedWindow) subscriptions.add(focusedWindow.onDidBlur(dispose));
      if (focusDocument) {
        const onFocusIn = () => {
          if (focusDocument.activeElement !== focusedElement) dispose();
        };
        focusDocument.addEventListener("focusin", onFocusIn, true);
        subscriptions.add(
          new Disposable(() => focusDocument.removeEventListener("focusin", onFocusIn, true)),
        );
      }
    } catch (error) {
      completeCleanup([dispose], "Unable to capture pane activation", [error]);
    }

    const isCurrent = () => {
      if (signal.aborted || !this.ownsPane(pane)) return false;
      const item = pane.getActiveItem();
      // acceptsItem is package code and can synchronously revoke this capture.
      return (
        matchesItem(item) &&
        !signal.aborted &&
        pane.getActiveItem() === item &&
        pane.getContainer() === container &&
        container.getWindow() === window &&
        container.getActivePane() === pane &&
        this.workspace.getFocusedWindow() === focusedWindow &&
        window.getDocument() === document &&
        focusDocument?.activeElement === focusedElement
      );
    };
    return { signal, isCurrent, dispose };
  }
};
