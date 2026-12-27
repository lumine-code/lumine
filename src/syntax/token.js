const { selectorMatchesAnyScope } = require("./scopes/scope-selector");

// Represents a single unit of text as selected by a grammar.
module.exports = class Token {
  constructor(properties) {
    if (properties.valueSource) {
      const source = properties.valueSource;
      Object.defineProperty(this, "valueSource", { value: source });
      Object.defineProperty(this, "value", {
        enumerable: true,
        configurable: true,
        get: () => {
          const value = source.toString();
          Object.defineProperty(this, "value", {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
          return value;
        },
        set: (value) => {
          Object.defineProperty(this, "value", {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        },
      });
    } else this.value = properties.value;
    this.scopes = properties.scopes;
  }

  isEqual(other) {
    if (this.value !== other.value) return false;
    if (this.scopes === other.scopes) return true;
    if (!this.scopes || !other.scopes || this.scopes.length !== other.scopes.length) return false;
    return this.scopes.every((scope, i) => scope === other.scopes[i]);
  }

  isBracket() {
    return /^meta\.brace\b/.test(this.scopes?.at(-1));
  }

  matchesScopeSelector(selector) {
    return selectorMatchesAnyScope(selector, this.scopes ?? []);
  }
};
