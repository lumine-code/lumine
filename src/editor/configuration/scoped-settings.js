const valuesEqual = require("../../base/values-equal");
const completeCleanup = require("../../base/complete-cleanup");
const { Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const TextEditor = require("../text-editor");
const { scopedSettings } = require("./editor-settings");

// Each live scope shares one group of configuration subscriptions. A lease
// belongs to a specific editor registration, even across a window reset.
module.exports = class ScopedSettings {
  constructor({ config, packageManager }) {
    this.config = config;
    this.packageManager = packageManager;
    this.scopeObservations = new Map();
    this.managedEditors = new Map();
  }

  clear() {
    completeCleanup(
      [...this.managedEditors.values()].map((entry) => () => this.removeEntry(entry)),
      "Unable to release editor settings",
    );
  }

  maintainConfig(editor) {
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
      try {
        entry.subscriptions.add(editor.onDidDestroy(() => this.removeEntry(entry)));
        this.updateAndMonitorEditorSettings(entry).catch((error) =>
          this.reportSettingsError(error),
        );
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
      } catch (error) {
        completeCleanup([() => this.removeEntry(entry)], "Failed to start editor settings", [
          error,
        ]);
      }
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
      for (const [, paramName] of scopedSettings) {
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
      for (const [settingKey, paramName] of scopedSettings) {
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
    for (const [settingKey, paramName] of scopedSettings) {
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
