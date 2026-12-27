const completeCleanup = require("../base/complete-cleanup");
const TextEditor = require("./text-editor");
const ScopeDescriptor = require("../syntax/scopes/scope-descriptor");
const ScopedSettings = require("./configuration/scoped-settings");

// Constructs TextEditor models and owns their scoped configuration lifecycle.
// Registration is deliberately separate: a detached model can be configured
// without participating in the window until its owner exposes it.
module.exports = class TextEditorFactory {
  constructor({ config, assert, packageManager, fileWatchClient, grammarRegistry }) {
    this.assert = assert;
    this.fileWatchClient = fileWatchClient;
    this.grammarRegistry = grammarRegistry;
    this.settings = new ScopedSettings({ config, packageManager });
    this.destroyed = false;
  }

  get managedEditors() {
    return this.settings.managedEditors;
  }

  clear() {
    if (!this.destroyed) this.settings.clear();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.settings.clear();
  }

  build(params) {
    if (this.destroyed) throw new Error("Cannot build a TextEditor after its factory is destroyed");
    params = Object.assign({ assert: this.assert, fileWatchClient: this.fileWatchClient }, params);

    let scope = null;
    if (params.buffer) {
      const { grammar } = params.buffer.getLanguageMode();
      if (grammar) scope = new ScopeDescriptor({ scopes: [grammar.scopeName] });
    }
    Object.assign(params, this.settings.textEditorParamsForScope(scope));
    const editor = new TextEditor(params);
    if (!this.grammarRegistry) return editor;
    let grammarMaintenance;
    try {
      grammarMaintenance = this.grammarRegistry.maintainLanguageMode(editor.getBuffer());
      const destroySubscription = editor.onDidDestroy(() => {
        destroySubscription.dispose();
        grammarMaintenance.dispose();
      });
    } catch (error) {
      // The editor already retained the buffer and allocated its own layers.
      // Only this attempt owns them until build returns.
      completeCleanup(
        [() => grammarMaintenance?.dispose(), () => editor.destroy()],
        "Failed to clean up an unfinished text editor",
        [error],
      );
    }
    return editor;
  }

  maintainConfig(editor) {
    if (this.destroyed) {
      throw new Error("Cannot maintain a TextEditor after its factory is destroyed");
    }
    return this.settings.maintainConfig(editor);
  }
};
