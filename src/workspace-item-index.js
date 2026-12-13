const { Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("./complete-cleanup");
const TextEditor = require("./text-editor");
const WorkspaceEditorIndex = require("./workspace-editor-index");
const orderedPaneItems = require("./workspace-item-order");

function replace(index, entry, previous, next) {
  if (previous === next) return;
  if (previous != null) {
    const matches = index.get(previous);
    matches.delete(entry);
    if (!matches.size) index.delete(previous);
  }
  if (next != null) {
    let matches = index.get(next);
    if (!matches) index.set(next, (matches = new Set()));
    matches.add(entry);
  }
}

// Text editors already follow their shared buffer. Other pane items can
// have a URI unrelated to the path that a file opener uses to select them.
module.exports = class WorkspaceItemIndex {
  #entries = new WeakMap();
  #byURI = new Map();
  #byPath = new Map();
  #byDocument = new Map();

  constructor(workspace) {
    this.workspace = workspace;
    this.editors = new WorkspaceEditorIndex(workspace);
  }

  register(item) {
    if (item instanceof TextEditor) return this.editors.register(item);
    const entry = { item };
    const subscriptions = [];
    this.#entries.set(item, entry);
    const release = () => {
      if (this.#entries.get(item) === entry) this.#entries.delete(item);
      this.#set(entry);
      completeCleanup(
        subscriptions.map((sub) => () => sub.dispose()),
        "Unable to release pane item observers",
      );
    };
    const changed = () => {
      if (this.#entries.get(item) !== entry) return;
      const pane = this.workspace.paneForItem(item);
      if (pane) this.workspace.didChangePaneItemURI(item, pane);
      else this.refresh(item);
    };
    const observe = (subscribe) => {
      if (typeof subscribe !== "function") return;
      const subscription = subscribe.call(item, changed);
      if (subscription == null) return;
      if (!Disposable.isDisposable(subscription))
        throw new TypeError("Expected a pane item disposable.");
      subscriptions.push(subscription);
    };
    try {
      this.#read(entry);
      observe(item.onDidChangeURI);
      if (item.onDidChangePath !== item.onDidChangeURI) observe(item.onDidChangePath);
    } catch (error) {
      completeCleanup([release], "Unable to register pane item observers", [error]);
    }
    return new Disposable(release);
  }

  #set(entry, uri, path, document) {
    replace(this.#byURI, entry, entry.uri, uri);
    replace(this.#byPath, entry, entry.path, path);
    replace(this.#byDocument, entry, entry.document, document);
    entry.uri = uri;
    entry.path = path;
    entry.document = document;
  }

  #read(entry) {
    const { item } = entry;
    const uri = this.workspace.getItemURI(item);
    const path = item.getPath?.();
    const document = item.getPaneItemDocument?.();
    if (this.#entries.get(item) === entry)
      this.#set(entry, uri, path === uri ? undefined : path, document);
  }

  refresh(item) {
    const entry = this.#entries.get(item);
    if (!entry) return;
    const { uri, path, document } = entry;
    this.#read(entry);
    // A rename updates every view of a shared document before the first
    // view's notification. Make them all discoverable in that callback.
    if (document !== entry.document || (uri === entry.uri && path === entry.path)) return entry.uri;
    const peers = this.#byDocument.get(document);
    if (peers?.size > 1) for (const peer of [...peers]) if (peer !== entry) this.#read(peer);
    return entry.uri;
  }

  forURI(uri, includePath = false) {
    if (typeof uri !== "string" || !uri) return [];
    const matches = this.#byURI.get(uri);
    const paths = includePath && this.#byPath.get(uri);
    const editors = this.editors.candidatesForPath(uri, true);
    if (!matches && !paths) return orderedPaneItems(this.workspace, editors);
    const candidates = new Set(editors);
    if (matches) for (const entry of matches) candidates.add(entry.item);
    if (paths) for (const entry of paths) candidates.add(entry.item);
    return orderedPaneItems(this.workspace, candidates);
  }
};
