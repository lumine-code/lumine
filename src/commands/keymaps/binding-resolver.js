"use strict";

const { MATCH_TYPES } = require("./key-binding");
const { isKeyup } = require("./normalization");

// Screen by string before walking selectors. A leading keyup can be skipped
// before another stroke, but not when it is the only input.
function findMatchCandidates(bindings, strokes, disabledBindings) {
  const partialMatchCandidates = [];
  const exactMatchCandidates = [];
  const pendingKeyupMatchCandidates = [];
  const disabled = disabledBindings ? new Set(disabledBindings) : null;
  const first = strokes.length > 1 && isKeyup(strokes[0]) ? undefined : strokes[0];
  for (const binding of bindings) {
    if ((first !== undefined && binding.keystrokeArray[0] !== first) || disabled?.has(binding))
      continue;
    const match = binding.matchesKeystrokes(strokes);
    if (match === MATCH_TYPES.EXACT) exactMatchCandidates.push(binding);
    else if (match === MATCH_TYPES.PARTIAL || match === MATCH_TYPES.PENDING_KEYUP) {
      partialMatchCandidates.push(binding);
      if (match === MATCH_TYPES.PENDING_KEYUP) pendingKeyupMatchCandidates.push(binding);
    }
  }
  return { partialMatchCandidates, pendingKeyupMatchCandidates, exactMatchCandidates };
}

function findPartialMatches(candidates, target) {
  if (!candidates.length) return [];
  const document = target?.ownerDocument ?? globalThis.document;
  const ignored = new Set();
  for (const binding of candidates) {
    if (binding.command === "unset!") ignored.add(binding.keystrokes);
  }
  const matches = [];
  while (candidates.length && target && target !== document) {
    candidates = candidates.filter((binding) => {
      if (ignored.has(binding.keystrokes)) return false;
      if (!target.webkitMatchesSelector(binding.selector)) return true;
      matches.push(binding);
      return false;
    });
    target = target.parentElement;
  }
  return matches.sort((a, b) => b.keystrokeCount - a.keystrokeCount);
}

function findExactMatches(candidates, target) {
  return candidates
    .filter((binding) => target.webkitMatchesSelector(binding.selector))
    .sort((a, b) => a.compare(b));
}

// Keyboard input and pointer activation use the same directive precedence.
// The native frame broker supplies a different selector matcher and dispatch.
function dispatchExact(manager, candidates, target, event, waitForKeydown = false) {
  if (!candidates.length) return { matched: false };
  const document = manager.documentContext ?? target?.ownerDocument ?? globalThis.document;
  const registrations = manager.keyBindings;
  let matched = false;
  for (let element = target; element && element !== document; element = element.parentElement) {
    for (const binding of manager.findExactMatches(candidates, element)) {
      // An earlier command may remove its keymap before aborting the binding.
      if (manager.keyBindings !== registrations && !manager.keyBindings.includes(binding)) continue;
      matched = true;
      if (binding.command === "native!") return { native: true, matched };
      if (binding.command === "abort!") {
        event.preventDefault();
        return { aborted: true, matched };
      }
      if (binding.command === "unset!" || waitForKeydown) break;
      if (manager.dispatchCommandEvent(binding.command, target, event)) return { binding, matched };
    }
  }
  return { matched };
}

module.exports = { findMatchCandidates, findPartialMatches, findExactMatches, dispatchExact };
