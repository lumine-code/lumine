const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

// A pane transfer can remove and re-add the same editor. Track the editor's
// lifetime, not pane membership, and never retain the buffer on behalf of a view.
module.exports = class EditorBufferObservers {
  constructor(workspace) {
    this.workspace = workspace;
    this.groups = new Map();
    this.observers = new Set();
  }

  observe(callback) {
    if (this.disposed) return new Disposable();
    if (!this.discovery) {
      // Build the initial groups before invoking any consumer. A callback can
      // open a split, close an editor or install another observer synchronously.
      this.discovery = this.workspace.observeTextEditors((editor) => this.addEditor(editor));
    }
    const observer = { callback, resources: new Map() };
    observer.subscription = new Disposable(() => this.removeObserver(observer));
    this.observers.add(observer);
    try {
      for (const group of [...this.groups.values()]) this.notify(observer, group);
    } catch (error) {
      completeCleanup([() => observer.subscription.dispose()], "Buffer observation failed", [
        error,
      ]);
    }
    return observer.subscription;
  }

  addEditor(editor) {
    if (this.disposed || editor.isDestroyed()) return;
    const buffer = editor.getBuffer();
    let group = this.groups.get(buffer);
    if (group?.editors.has(editor)) return;
    const first = !group;
    if (first) {
      group = { buffer, editors: new Map() };
      this.groups.set(buffer, group);
    }
    const destroyed = editor.onDidDestroy(() => {
      group.editors.delete(editor);
      if (group.editors.size || this.groups.get(buffer) !== group) return;
      this.groups.delete(buffer);
      const cleanup = new CompositeDisposable();
      for (const observer of this.observers) {
        const resource = observer.resources.get(group);
        observer.resources.delete(group);
        if (resource) cleanup.add(resource);
      }
      cleanup.dispose();
    });
    group.editors.set(editor, destroyed);
    if (first && this.observers.size) {
      completeCleanup(
        [...this.observers].map((observer) => () => this.notify(observer, group)),
        "Failed to observe editor buffer",
      );
    }
  }

  notify(observer, group) {
    const { editors, buffer } = group;
    const active = () =>
      !this.disposed && this.observers.has(observer) && this.groups.get(buffer) === group;
    if (!active()) return;
    const getEditor = () => {
      if (!active()) return null;
      const current = this.workspace.getActiveTextEditor();
      if (editors.has(current) && !current.isDestroyed()) return current;
      for (const editor of editors.keys()) if (!editor.isDestroyed()) return editor;
      return null;
    };
    const getEditors = () =>
      active() ? [...editors.keys()].filter((editor) => !editor.isDestroyed()) : [];
    const { callback } = observer;
    const resource = callback(buffer, getEditor, getEditors);
    if (resource == null) return;
    if (!Disposable.isDisposable(resource))
      throw new TypeError("An editor buffer observer must return a disposable or nothing");
    if (active()) observer.resources.set(group, resource);
    else resource.dispose();
  }

  removeObserver(observer) {
    if (!this.observers.delete(observer)) return;
    const cleanup = new CompositeDisposable();
    if (!this.observers.size) {
      cleanup.add(this.discovery);
      this.discovery = null;
      for (const { editors } of this.groups.values()) {
        for (const destroyed of editors.values()) cleanup.add(destroyed);
        editors.clear();
      }
      this.groups.clear();
    }
    for (const resource of observer.resources.values()) cleanup.add(resource);
    observer.resources.clear();
    cleanup.dispose();
  }

  dispose() {
    this.disposed = true;
    completeCleanup(
      [...this.observers].map((observer) => () => observer.subscription.dispose()),
      "Failed to release editor buffer observers",
    );
  }
};
