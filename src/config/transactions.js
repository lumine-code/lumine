"use strict";

const { combineLifecycleErrors } = require("../base/lifecycle-errors");

// Each Config.clear() starts a new batch owner. A late callback still closes
// its original transaction and can never flush the replacement's changes.
module.exports = class ConfigTransactions {
  #notify;
  #pending = [];
  #depth = 0;
  revision = 0;

  constructor(notify) {
    this.#notify = notify;
  }

  get depth() {
    return this.#depth;
  }

  record(change) {
    if (change) {
      this.#pending.push(change);
      this.revision++;
    }
    return this.#flush();
  }

  run(callback) {
    this.#depth++;
    let result;
    try {
      result = callback();
    } catch (error) {
      return this.#fail(error);
    }
    this.#end();
    return result;
  }

  async runAsync(callback) {
    this.#depth++;
    let result;
    try {
      result = await callback();
    } catch (error) {
      return this.#fail(error);
    }
    this.#end();
    return result;
  }

  #end() {
    this.#depth--;
    this.#flush();
  }

  #fail(error) {
    try {
      this.#end();
    } catch (notificationError) {
      throw combineLifecycleErrors(
        [error, notificationError],
        "Configuration change and notification failed",
      );
    }
    throw error;
  }

  #flush() {
    if (this.#depth || !this.#pending.length) return;
    const changes = this.#pending;
    this.#pending = [];
    return this.#notify(changes);
  }

  dispose() {
    this.#pending = [];
    this.#notify = null;
  }
};
