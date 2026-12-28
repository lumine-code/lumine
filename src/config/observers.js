"use strict";

const { Emitter, Disposable } = require("@lumine-code/event-kit");
const valuesEqual = require("../base/values-equal");
const { splitKeyPath, getOwn, setValueAtKeyPath } = require("./key-path");
const { isPlainObject } = require("./schema-enforcers");
const changeEventForRecords = require("./change-event");
const ConfigTransactions = require("./transactions");

module.exports = class ConfigObservers {
  #config;
  #notifying = false;
  #refreshAll = false;
  emitter = new Emitter();
  transactions = new ConfigTransactions((changes) => this.#notify(changes));

  constructor(config) {
    this.#config = config;
  }

  dispose() {
    this.transactions.dispose();
    this.emitter.dispose();
  }

  observe(keyPath, options, callback) {
    callback(this.#config.get(keyPath, options));
    // The initial notification may itself clear the configuration.
    if (this.emitter.disposed) return new Disposable();
    return this.onDidChange(keyPath, options, (event) => callback(event.newValue));
  }

  onDidChange(keyPath, options, callback) {
    let oldValue = this.#config.get(keyPath, options);
    return this.emitter.on("did-change", (mayAffect) => {
      if (
        this.emitter.disposed ||
        (keyPath && mayAffect && !mayAffect(keyPath, options.scope != null))
      )
        return;
      const newValue = this.#config.get(keyPath, options);
      if (!valuesEqual(oldValue, newValue)) {
        const event = { oldValue, newValue };
        oldValue = newValue;
        return callback(event);
      }
    });
  }

  invalidate() {
    if (this.emitter.listenerCountForEventName("did-change")) this.#refreshAll = true;
  }

  // Growing an array can change length. Replacing a primitive or pruning a
  // record can affect settings outside the exact path being assigned.
  setValue(settings, keyPath, value) {
    if (!this.#refreshAll && this.emitter.listenerCountForEventName("did-change")) {
      const keys = splitKeyPath(keyPath);
      let parent = settings;
      for (let i = 0; i < keys.length - 1; i++) {
        parent = getOwn(parent, keys[i]);
        if (parent === undefined) break;
        if (!isPlainObject(parent)) {
          this.#refreshAll = true;
          break;
        }
      }
    }
    setValueAtKeyPath(settings, keyPath, value);
  }

  #notify(changes) {
    // Report inherited defaults in the original transaction. Value observers
    // still compare the resolved values, so explicit overrides stay quiet.
    const names = this.#config.schema.properties?.editor?.coreDefaults;
    if (names) {
      for (const name of names) {
        const key = "core." + name;
        if (
          changes.some(
            ({ keyPath, scopeSelector }) =>
              scopeSelector == null && (keyPath === key || keyPath === "core"),
          )
        ) {
          changes.push({
            keyPath: "editor." + name,
            scopeSelector: null,
            source: "schema-default",
          });
        }
      }
    }
    const event = changeEventForRecords(changes);
    const nested = this.#notifying;
    let mayAffect;
    if (!nested && !this.#refreshAll && this.emitter.listenerCountForEventName("did-change")) {
      // Re-registering a selector can change sibling precedence. A nested
      // write also invalidates the outer batch's filter for later listeners.
      const scoped = changes.some((change) => change.scopeSelector != null);
      const exact = changes.length === 1 ? changes[0].keyPath : null;
      const revision = this.transactions.revision;
      mayAffect = (keyPath, hasScope) =>
        keyPath === exact ||
        revision !== this.transactions.revision ||
        this.#refreshAll ||
        (scoped && hasScope) ||
        event.affectsConfiguration(keyPath);
    }

    this.#refreshAll = false;
    this.#notifying = true;
    try {
      return this.emitter.emit("did-change", mayAffect);
    } catch (error) {
      // Catch up any skipped listeners on the next change.
      this.#refreshAll = true;
      throw error;
    } finally {
      this.#notifying = nested;
      this.emitter.emit("did-change-configuration", event);
    }
  }
};
