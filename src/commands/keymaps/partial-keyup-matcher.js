"use strict";

function normalize(keystroke) {
  return keystroke.startsWith("^") ? keystroke.slice(1) : keystroke;
}

// Key bindings are shared declarations. The release cursor belongs to the
// input sequence that saw the press, never to the binding itself.
module.exports = class PartialKeyupMatcher {
  #pending = new Map();

  addPendingMatch(binding, target) {
    this.#pending.set(binding, { target: target ? new WeakRef(target) : null, index: 0 });
  }

  canMatchForTarget(keystroke, target) {
    const key = normalize(keystroke);
    for (const [binding, state] of this.#pending) {
      if (state.target?.deref() === target && normalize(binding.getKeyups()[state.index]) === key)
        return true;
    }
    return false;
  }

  removeBindings(removed) {
    for (const binding of this.#pending.keys()) {
      if (removed.has(binding)) this.#pending.delete(binding);
    }
  }

  clear() {
    this.#pending.clear();
  }

  getMatches(keystroke) {
    const key = normalize(keystroke);
    const matches = [];
    for (const [binding, state] of this.#pending) {
      const releases = binding.getKeyups();
      if (normalize(releases[state.index]) !== key) continue;
      if (++state.index === releases.length) {
        this.#pending.delete(binding);
        matches.push(binding);
      }
    }
    return matches;
  }
};
