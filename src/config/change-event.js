"use strict";

const SelectorStore = require("@lumine-code/selector-store");
const ScopeDescriptor = require("../syntax/scopes/scope-descriptor");
const { splitKeyPath } = require("./key-path");

function changeEventForRecords(records) {
  const changes = Object.freeze(records.map((record) => Object.freeze({ ...record })));
  const storesBySelector = new Map();
  let paths;
  function matchesScope(selector, scopeChain) {
    if (scopeChain == null || typeof selector !== "string") return true;
    let store = storesBySelector.get(selector);
    if (!store) {
      store = new SelectorStore();
      store.addProperties("change", { [selector]: { changed: true } });
      storesBySelector.set(selector, store);
    }
    return !store.propertySets.length || !!store.getPropertyValue(scopeChain, "changed");
  }

  return Object.freeze({
    changes,
    affectsConfiguration: (keyPath, options = {}) => {
      if (options.scopeSelector != null) {
        throw new TypeError("Configuration change checks read with 'scope', not 'scopeSelector'");
      }
      const scope = options.scope == null ? null : ScopeDescriptor.fromObject(options.scope);
      const scopeChain = options.matchScope && scope ? scope.getScopeChain() : null;

      if (changes.length === 1) {
        const change = changes[0];
        return (
          pathsOverlap(keyPath, change.keyPath) && matchesScope(change.scopeSelector, scopeChain)
        );
      }
      if (keyPath == null)
        return changes.some((change) => matchesScope(change.scopeSelector, scopeChain));
      paths ??= indexChangePaths(changes);
      return paths(keyPath, scopeChain ? (selector) => matchesScope(selector, scopeChain) : null);
    },
  });
}

// A single write is the common case. A path is a prefix only at a real
// separator, never at the escaped dot in a literal setting name.
function pathsOverlap(left, right) {
  if (left == null || typeof right !== "string" || left === right) return true;
  const parent = left.length < right.length ? left : right;
  const child = left.length < right.length ? right : left;
  return (
    child[parent.length] === "." && parent[parent.length - 1] !== "\\" && child.startsWith(parent)
  );
}

// Index a batch once. Check exact writes at each ancestor, then all
// declarations under the requested branch, including the branch itself.
function indexChangePaths(changes) {
  const root = { exact: [], branch: [] };
  for (const { keyPath, scopeSelector } of changes) {
    let node = root;
    if (typeof keyPath === "string") {
      for (const part of splitKeyPath(keyPath)) {
        const children = (node.children ??= new Map());
        let child = children.get(part);
        if (!child) children.set(part, (child = { exact: [], branch: [] }));
        node = child;
        node.branch.push(scopeSelector);
      }
    }
    node.exact.push(scopeSelector);
  }
  return (keyPath, matches) => {
    let node = root;
    for (const part of splitKeyPath(keyPath)) {
      if (matches ? node.exact.some(matches) : node.exact.length) return true;
      node = node.children?.get(part);
      if (!node) return false;
    }
    return matches ? node.branch.some(matches) : node.branch.length > 0;
  };
}

module.exports = changeEventForRecords;
