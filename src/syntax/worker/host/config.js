const Config = require("../../../config/config");

module.exports = class SyntaxWorkerConfig extends Config {
  #dependencyKeys;

  // Factories and injection callbacks are synchronous. Track their reads
  // without attributing configuration used by other worker sessions to them.
  readForSyntax(keys, callback) {
    const previous = this.#dependencyKeys;
    this.#dependencyKeys = keys;
    try {
      return callback();
    } finally {
      this.#dependencyKeys = previous;
    }
  }

  getRawValue(keyPath, options) {
    this.#dependencyKeys?.add(keyPath ?? null);
    return super.getRawValue(keyPath, options);
  }

  getSchema(keyPath) {
    this.#dependencyKeys?.add(keyPath ?? null);
    return super.getSchema(keyPath);
  }

  // A scoped setting at any key can introduce or remove a source or selector.
  getSources() {
    this.#dependencyKeys?.add(null);
    return super.getSources();
  }

  getScopeSelectors() {
    this.#dependencyKeys?.add(null);
    return super.getScopeSelectors();
  }

  onDidChangeConfiguration(callback) {
    this.#dependencyKeys?.add(null);
    return super.onDidChangeConfiguration(callback);
  }
};
