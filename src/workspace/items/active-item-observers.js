"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");
const TextEditor = require("../../editor/text-editor");
const { fileEditorForItem, embeddedEditorForItem } = require("./item-text-editors");

const STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY = 100;

// The focused item can live in a dock while the center still owns the file
// and embedded editors. Each has a separate subscription lifetime.
module.exports = class ActiveItemObservers {
  #disposed = false;
  #focused;
  #centerRevision = 0;
  #editors;
  #hasTextEditor = false;
  #fileEditor;
  #embeddedEditor;

  constructor(workspace, grammarObservers) {
    this.workspace = workspace;
    this.grammarObservers = grammarObservers;
  }

  observeFocusedItem(item) {
    if (this.#disposed) return;
    const previous = this.#focused;
    const current = (this.#focused = new CompositeDisposable());
    previous?.dispose();
    if (current.disposed) return;

    // A package can change tabs while reading the file state, or deliver
    // a notification copied before its subscription was released.
    let edits = 0;
    const updateEdited = () => {
      if (current.disposed) return;
      const read = ++edits;
      const dirty =
        typeof item?.getFileState === "function" &&
        (typeof item.save === "function" || typeof item.saveAs === "function") &&
        item.getFileState() !== "unmodified";
      if (!current.disposed && read === edits)
        this.workspace.applicationDelegate.setWindowDocumentEdited(dirty);
    };
    updateEdited();
    if (current.disposed) return;
    if (typeof item?.onDidChangeFileState === "function") {
      const subscription = item.onDidChangeFileState(updateEdited);
      if (current.disposed) {
        subscription?.dispose();
        return;
      }
      if (subscription) current.add(subscription);
    }

    const timer = setTimeout(() => {
      if (!current.disposed)
        this.workspace.emitter.emit("did-stop-changing-active-pane-item", item);
    }, STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY);
    current.add(new Disposable(() => clearTimeout(timer)));
    return true;
  }

  itemChanged(container, item) {
    if (this.#disposed) return;
    const workspace = this.workspace;
    const center = container === workspace.getCenter();
    // A nested selection can switch away and back to the same item. Only
    // the most recent center notification may publish its editors.
    const revision = center ? ++this.#centerRevision : undefined;
    if (container === workspace.getActivePaneContainer() && this.observeFocusedItem(item)) {
      if (
        container === workspace.getActivePaneContainer() &&
        container.getActivePaneItem() === item
      )
        workspace.emitter.emit("did-change-active-pane-item", item);
    }

    if (
      !center ||
      this.#disposed ||
      revision !== this.#centerRevision ||
      container.getActivePaneItem() !== item
    )
      return;
    const previous = this.#hasTextEditor;
    this.#hasTextEditor = item instanceof TextEditor;
    if (previous || this.#hasTextEditor) {
      workspace.emitter.emit(
        "did-change-active-text-editor",
        this.#hasTextEditor ? item : undefined,
      );
    }
    if (
      !this.#disposed &&
      revision === this.#centerRevision &&
      container.getActivePaneItem() === item
    )
      this.#observeEditors(item);
  }

  // Restoring a layout or changing an item's URI can replace its backing
  // editors without selecting a new tab.
  refreshCenter() {
    if (this.#disposed) return;
    const item = this.workspace.getCenter().getActivePaneItem();
    this.#hasTextEditor = item instanceof TextEditor;
    this.#observeEditors(item);
  }

  #observeEditors(item) {
    const previous = this.#editors;
    const current = (this.#editors = new CompositeDisposable());
    previous?.dispose();
    if (current.disposed) return;

    let revision = 0;
    const update = () => {
      if (
        this.#disposed ||
        current.disposed ||
        this.workspace.getCenter().getActivePaneItem() !== item
      )
        return;
      const read = ++revision;
      const file = fileEditorForItem(item);
      if (current.disposed || read !== revision) return;
      if (file !== this.#fileEditor) {
        this.#fileEditor = file;
        this.workspace.emitter.emit("did-change-active-file-text-editor", file);
        if (current.disposed || read !== revision) return;
      }

      const embedded = embeddedEditorForItem(item);
      if (current.disposed || read !== revision) return;
      if (embedded !== this.#embeddedEditor) {
        this.#embeddedEditor = embedded;
        this.workspace.emitter.emit("did-change-active-embedded-text-editor", embedded);
        if (current.disposed || read !== revision) return;
      }
      this.grammarObservers.updateActiveItem(item, file, embedded);
    };

    if (!(item instanceof TextEditor) && typeof item?.onDidChangeActiveTextEditors === "function") {
      const subscription = item.onDidChangeActiveTextEditors(update);
      if (current.disposed) {
        subscription?.dispose();
        return;
      }
      if (subscription) current.add(subscription);
    }
    update();
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#fileEditor = this.#embeddedEditor = undefined;
    completeCleanup(
      [() => this.#focused?.dispose(), () => this.#editors?.dispose()],
      "Unable to release active item observers",
    );
  }
};
