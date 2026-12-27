"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");
const TextEditor = require("../../editor/text-editor");
const NullGrammar = require("../../syntax/null-grammar");

// A pane, registry registration and active notebook can all expose the same
// editor. Share its grammar subscriptions until the last owner releases it.
module.exports = class EditorGrammarObservers {
  #entries = new Map();
  #registered = new Map();
  #active = new Map();
  #pendingDocuments = new WeakSet();
  #activeUpdate = 0;
  #subscriptions = new CompositeDisposable();
  #connected = false;

  constructor(registry, hooks) {
    this.registry = registry;
    this.hooks = hooks;
  }

  connect() {
    const subscriptions = this.#subscriptions;
    if (this.#connected || subscriptions.disposed) return;
    this.#connected = true;
    // Install removal first. The initial replay can unregister an editor
    // or reset the workspace before observe() returns.
    subscriptions.add(
      this.registry.onDidRemoveEditor((editor) => {
        const lease = this.#registered.get(editor);
        this.#registered.delete(editor);
        lease?.dispose();
      }),
    );
    const added = this.registry.observe((editor) => {
      if (subscriptions.disposed || this.#pendingDocuments.has(editor)) return;
      const role = this.registry.roleFor(editor);
      if (role !== "document" && role !== "fragment" && role !== "viewer") return;
      if (!this.#registered.has(editor)) this.#acquire(editor, this.#registered);
    });
    if (subscriptions.disposed) added.dispose();
    else subscriptions.add(added);
  }

  // Suppress synchronous registry delivery until Workspace has emitted
  // did-add-text-editor. A package activated earlier could see the editor twice.
  registerPaneDocument(editor) {
    this.#pendingDocuments.add(editor);
    try {
      return this.registry.add(editor, { role: "document" });
    } finally {
      this.#pendingDocuments.delete(editor);
    }
  }

  observePaneDocument(editor) {
    return this.#acquire(editor);
  }

  updateActiveItem(item, fileEditor, embeddedEditor) {
    if (this.#subscriptions.disposed) return;
    const update = ++this.#activeUpdate;
    const desired = new Set();
    // Pane editors already have an owner. A notebook can expose its file
    // and active cell without registering either with the editor registry.
    if (!(item instanceof TextEditor)) {
      for (const editor of [fileEditor, embeddedEditor]) {
        if (!(editor instanceof TextEditor) || editor.isDestroyed() || editor.isMini()) continue;
        if (this.registry.roleFor(editor) !== "input") desired.add(editor);
      }
    }

    for (const [editor, lease] of this.#active) {
      if (desired.has(editor)) continue;
      this.#active.delete(editor);
      lease.dispose();
      if (update !== this.#activeUpdate) return;
    }
    for (const editor of desired) {
      if (this.#active.has(editor)) continue;
      this.#acquire(editor, this.#active);
      if (update !== this.#activeUpdate) return;
    }
  }

  #acquire(editor, owners) {
    if (this.#subscriptions.disposed || editor.isDestroyed() || editor.isMini()) {
      return new Disposable();
    }
    let entry = this.#entries.get(editor);
    const first = !entry;
    if (first) {
      entry = { leases: 0, subscriptions: new CompositeDisposable() };
      this.#entries.set(editor, entry);
      entry.subscriptions.add(
        editor.onDidDestroy(() => this.#release(editor, entry)),
        new Disposable(() => entry.injections?.dispose()),
      );
    }

    // Hooks may synchronously change the active view or unregister the editor.
    // Publish the lease first so a nested removal can release it immediately.
    entry.leases++;
    const lease = new Disposable(() => {
      if (--entry.leases === 0) this.#release(editor, entry);
    });
    owners?.set(editor, lease);
    this.hooks.trigger("core:text-editor-used");
    const { subscriptions } = entry;
    if (first && !subscriptions.disposed) {
      const observed = editor.observeGrammar((grammar) => {
        if (subscriptions.disposed) return;
        entry.injections?.dispose();
        const mode = editor.getBuffer().getLanguageMode();
        entry.injections = mode.onDidUseInjectionGrammar?.((injection) => {
          if (!subscriptions.disposed) this.#report(injection, false);
        });
        this.#report(grammar, true);
        if (subscriptions.disposed) return;
        // A restored viewer can already have materialized injection layers.
        for (const layer of mode.getAllInjectionLayers?.() ?? []) {
          if (subscriptions.disposed) break;
          if (layer?.grammar) this.#report(layer.grammar, false);
        }
      });
      if (subscriptions.disposed) observed.dispose();
      else subscriptions.add(observed);
    }
    return lease;
  }

  #release(editor, entry) {
    if (this.#entries.get(editor) !== entry) return;
    this.#entries.delete(editor);
    this.#registered.delete(editor);
    this.#active.delete(editor);
    entry.subscriptions.dispose();
  }

  #report(grammar, root) {
    if (grammar == null || grammar === NullGrammar) return;
    this.hooks.trigger("core:grammar-used");
    if (root && typeof grammar.scopeName === "string" && grammar.scopeName.length > 0) {
      this.hooks.trigger(`${grammar.scopeName}:root-scope-used`);
    }
    if (typeof grammar.packageName === "string" && grammar.packageName.length > 0) {
      this.hooks.trigger(`${grammar.packageName}:grammar-used`);
    }
  }

  dispose() {
    this.#activeUpdate++;
    completeCleanup(
      [
        () => this.#subscriptions.dispose(),
        ...Array.from(
          this.#entries,
          ([editor, entry]) =>
            () =>
              this.#release(editor, entry),
        ),
      ],
      "Failed to release editor grammar observers",
    );
  }
};
