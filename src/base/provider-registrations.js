"use strict";

const { Disposable } = require("@lumine-code/event-kit");

function isLive(entry) {
  return !entry.removed && entry.delivery?.live !== false;
}

// Each registration has its own position, even when two of them deliver the
// same object. Built-in providers keep their original order at the end.
module.exports = class ProviderRegistrations {
  #entries;

  constructor(defaults = []) {
    this.#entries = defaults.map((provider) => ({ provider }));
  }

  add(provider, delivery, onRemove) {
    const entry = { provider, delivery };
    // Keep an ongoing lookup in its original order when a callback changes
    // the registry. A withdrawn entry becomes unavailable immediately.
    this.#entries = [entry, ...this.#entries];
    return new Disposable(() => {
      entry.removed = true;
      this.#entries = this.#entries.filter((other) => other !== entry);
      // Check membership, not liveness. A hub clear retires all deliveries
      // together, but shared resources are released only on the last removal.
      onRemove?.(!this.#entries.some((other) => other.provider === provider));
    });
  }

  first(lookup) {
    for (const entry of this.#entries) {
      if (!isLive(entry)) continue;
      const value = lookup(entry.provider);
      if (value && isLive(entry)) return value;
    }
    return null;
  }

  snapshot() {
    const providers = [];
    for (const entry of this.#entries) if (isLive(entry)) providers.push(entry.provider);
    return providers;
  }
};
