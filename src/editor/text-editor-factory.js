const valuesEqual = require("../base/values-equal");
const completeCleanup = require("../base/complete-cleanup");
const { Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const TextEditor = require("./text-editor");
const ScopeDescriptor = require("../syntax/scope-descriptor");

const EDITOR_PARAMS_BY_SETTING_KEY = [
  ["editor.fileEncoding", "encoding"],
  ["editor.atomicSoftTabs", "atomicSoftTabs"],
  ["editor.showInvisibles", "showInvisibles"],
  ["editor.tabLength", "tabLength"],
  ["editor.invisibles", "invisibles"],
  ["editor.showLineNumbers", "showLineNumbers"],
  ["editor.softWrap", "softWrapped"],
  ["editor.softWrapHangingIndent", "softWrapHangingIndentLength"],
  ["editor.softWrapMinColumn", "softWrapMinColumn"],
  ["editor.softWrapMaxColumn", "softWrapMaxColumn"],
  ["editor.softWrapDebounceInterval", "softWrapDebounceInterval"],
  ["editor.preferredLineLength", "preferredLineLength"],
  ["editor.unwrappedLineLengthLimit", "unwrappedLineLengthLimit"],
  ["editor.largeFileOptimizations", "largeFileOptimizations"],
  ["editor.autoIndent", "autoIndent"],
  ["editor.autoIndentOnPaste", "autoIndentOnPaste"],
  ["editor.scrollPastEnd", "scrollPastEnd"],
  ["editor.undoGroupingInterval", "undoGroupingInterval"],
  ["editor.wheelScrollMultiplier", "wheelScrollMultiplier"],
  ["editor.smoothScrolling", "smoothScrolling"],
  ["editor.wheelScrollDuration", "wheelScrollDuration"],
  ["editor.commandScrollDuration", "commandScrollDuration"],
  ["editor.altWheelScrollMultiplier", "altWheelScrollMultiplier"],
  ["editor.commandScrollDistance", "commandScrollDistance"],
];

// Constructs TextEditor models and owns their scoped configuration lifecycle.
// Registration is deliberately separate: a detached model can be configured
// without participating in the window until its owner exposes it.
module.exports = class TextEditorFactory {
  constructor({ config, assert, packageManager, fileWatchClient, grammarRegistry }) {
    this.config = config;
    this.assert = assert;
    this.packageManager = packageManager;
    this.fileWatchClient = fileWatchClient;
    this.grammarRegistry = grammarRegistry;
    this.destroyed = false;
    this.scopeObservations = new Map();
    this.managedEditors = new Map();
  }

  clear() {
    if (this.destroyed) return;
    for (const entry of [...this.managedEditors.values()]) this.removeEntry(entry);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const entry of [...this.managedEditors.values()]) this.removeEntry(entry);
  }

  build(params) {
    if (this.destroyed) throw new Error("Cannot build a TextEditor after its factory is destroyed");
    params = Object.assign({ assert: this.assert, fileWatchClient: this.fileWatchClient }, params);

    let scope = null;
    if (params.buffer) {
      const { grammar } = params.buffer.getLanguageMode();
      if (grammar) scope = new ScopeDescriptor({ scopes: [grammar.scopeName] });
    }
    Object.assign(params, this.textEditorParamsForScope(scope));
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
    if (!(editor instanceof TextEditor) || editor.isDestroyed()) {
      throw new TypeError("Configuration maintenance requires a live TextEditor");
    }

    let entry = this.managedEditors.get(editor);
    if (!entry) {
      entry = {
        editor,
        leases: new Set(),
        subscriptions: new CompositeDisposable(),
        scopeObservation: null,
      };
      this.managedEditors.set(editor, entry);
      entry.subscriptions.add(editor.onDidDestroy(() => this.removeEntry(entry)));
      this.updateAndMonitorEditorSettings(entry).catch((error) => this.reportSettingsError(error));
      entry.subscriptions.add(
        editor.buffer.onDidChangeLanguageMode((newLanguageMode, oldLanguageMode) => {
          this.updateAndMonitorEditorSettings(entry, oldLanguageMode).catch((error) =>
            this.reportSettingsError(error),
          );
        }),
      );

      const updateTabTypes = () => {
        const configOptions = { scope: editor.getRootScopeDescriptor() };
        editor.setSoftTabs(
          shouldEditorUseSoftTabs(
            editor,
            this.config.get("editor.tabType", configOptions),
            this.config.get("editor.softTabs", configOptions),
          ),
        );
      };
      updateTabTypes();
      entry.subscriptions.add(editor.onDidTokenize(updateTabTypes));
    }

    const token = {};
    entry.leases.add(token);
    return new Disposable(() => {
      if (this.managedEditors.get(editor) !== entry) return;
      entry.leases.delete(token);
      if (entry.leases.size === 0) this.removeEntry(entry);
    });
  }

  removeEntry(entry) {
    if (this.managedEditors.get(entry.editor) !== entry) return false;
    this.managedEditors.delete(entry.editor);
    entry.leases.clear();
    this.releaseSettingsScope(entry);
    entry.subscriptions.dispose();
    return true;
  }

  async updateAndMonitorEditorSettings(entry, oldLanguageMode) {
    await this.packageManager.getActivatePromise();
    if (this.managedEditors.get(entry.editor) !== entry) return;
    this.updateEditorSettingsForLanguageMode(entry.editor, oldLanguageMode);
    if (this.managedEditors.get(entry.editor) === entry) this.monitorSettingsScope(entry);
  }

  updateEditorSettingsForLanguageMode(editor, oldLanguageMode) {
    const newLanguageMode = editor.buffer.getLanguageMode();
    if (oldLanguageMode) {
      const newSettings = this.textEditorParamsForScope(newLanguageMode.rootScopeDescriptor);
      const oldSettings = this.textEditorParamsForScope(oldLanguageMode.rootScopeDescriptor);
      const updatedSettings = {};
      for (const [, paramName] of EDITOR_PARAMS_BY_SETTING_KEY) {
        if (!valuesEqual(newSettings[paramName], oldSettings[paramName])) {
          updatedSettings[paramName] = newSettings[paramName];
        }
      }
      if (Object.keys(updatedSettings).length > 0)
        this.updateEditorSettings(editor, updatedSettings);
    } else {
      this.updateEditorSettings(
        editor,
        this.textEditorParamsForScope(newLanguageMode.rootScopeDescriptor),
      );
    }
  }

  updateEditorSettings(editor, settings) {
    // Settings are applied synchronously; rendering completes independently.
    // This owner must observe that completion even though callers do not await it.
    try {
      Promise.resolve(editor.update(settings)).catch((error) => this.reportSettingsError(error));
    } catch (error) {
      this.reportSettingsError(error);
    }
  }

  reportSettingsError(error) {
    console.error("Unable to finish an editor settings update.", error);
  }

  monitorSettingsScope(entry) {
    const scopeDescriptor = entry.editor.getRootScopeDescriptor();
    const scopeChain = scopeDescriptor.getScopeChain();
    if (entry.scopeObservation?.scopeChain === scopeChain) return;

    this.releaseSettingsScope(entry);
    let observation = this.scopeObservations.get(scopeChain);
    if (!observation) {
      const subscriptions = this.subscribeToSettingsForScope(scopeDescriptor);
      observation = { scopeChain, subscriptions, users: 0 };
      this.scopeObservations.set(scopeChain, observation);
    }
    observation.users++;
    entry.scopeObservation = observation;
  }

  releaseSettingsScope(entry) {
    const observation = entry.scopeObservation;
    if (!observation) return;
    entry.scopeObservation = null;
    if (--observation.users === 0) {
      this.scopeObservations.delete(observation.scopeChain);
      observation.subscriptions.dispose();
    }
  }

  subscribeToSettingsForScope(scopeDescriptor) {
    const subscriptions = new CompositeDisposable();
    const configOptions = { scope: scopeDescriptor };

    const updateTabTypes = () => {
      if (subscriptions.disposed) return;
      const tabType = this.config.get("editor.tabType", configOptions);
      const softTabs = this.config.get("editor.softTabs", configOptions);
      for (const maintainedEditor of this.managedEditors.keys()) {
        if (subscriptions.disposed) return;
        if (maintainedEditor.getRootScopeDescriptor().isEqual(scopeDescriptor)) {
          maintainedEditor.setSoftTabs(
            shouldEditorUseSoftTabs(maintainedEditor, tabType, softTabs),
          );
        }
      }
    };
    try {
      for (const [settingKey, paramName] of EDITOR_PARAMS_BY_SETTING_KEY) {
        subscriptions.add(
          this.config.onDidChange(settingKey, configOptions, ({ newValue }) => {
            for (const maintainedEditor of this.managedEditors.keys()) {
              if (subscriptions.disposed) return;
              if (maintainedEditor.getRootScopeDescriptor().isEqual(scopeDescriptor)) {
                this.updateEditorSettings(maintainedEditor, { [paramName]: newValue });
              }
            }
          }),
        );
      }
      subscriptions.add(this.config.onDidChange("editor.tabType", configOptions, updateTabTypes));
      subscriptions.add(this.config.onDidChange("editor.softTabs", configOptions, updateTabTypes));
      return subscriptions;
    } catch (error) {
      subscriptions.dispose();
      throw error;
    }
  }

  textEditorParamsForScope(scopeDescriptor) {
    const result = {};
    const configOptions = { scope: scopeDescriptor };
    for (const [settingKey, paramName] of EDITOR_PARAMS_BY_SETTING_KEY) {
      result[paramName] = this.config.get(settingKey, configOptions);
    }
    return result;
  }
};

function shouldEditorUseSoftTabs(editor, tabType, softTabs) {
  switch (tabType) {
    case "hard":
      return false;
    case "soft":
      return true;
    case "auto":
      switch (editor.usesSoftTabs()) {
        case true:
          return true;
        case false:
          return false;
        default:
          return softTabs;
      }
  }
}
