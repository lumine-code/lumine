"use strict";

const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");

// All layers in one grammar registry can share a single configuration
// subscription. Invalidate predicates before notifying language modes, since
// they can immediately request fresh highlights from the same resolver.
module.exports = class ScopeConfigCache {
  constructor(config, grammars) {
    this.configEmitter = config.emitter;
    this.emitter = new Emitter();
    this.cachesByGrammar = new Map();
    this.predicateWarnings = new Set();
    this.subscriptions = new CompositeDisposable(
      config.onDidChangeConfiguration((event) => {
        for (const [scopeName, cache] of this.cachesByGrammar) {
          const options = { scope: [scopeName], matchScope: true };
          for (const key of cache.keys()) {
            if (event.affectsConfiguration(key, options)) cache.delete(key);
          }
        }
        this.emitter.emit("did-change-configuration", event);
      }),
      grammars.onDidAddGrammar(() => this.invalidate()),
      grammars.onDidUpdateGrammar(() => this.invalidate()),
    );
  }

  onDidChangeConfiguration(callback) {
    return this.emitter.on("did-change-configuration", callback);
  }

  getCacheForGrammar({ scopeName }) {
    let cache = this.cachesByGrammar.get(scopeName);
    if (!cache) {
      cache = new Map();
      this.cachesByGrammar.set(scopeName, cache);
    }
    return cache;
  }

  invalidate() {
    // Resolvers retain these maps even when another grammar takes a scope name.
    for (const cache of this.cachesByGrammar.values()) cache.clear();
  }

  dispose() {
    this.subscriptions.dispose();
    this.emitter.dispose();
    this.cachesByGrammar.clear();
    this.predicateWarnings.clear();
  }
};
