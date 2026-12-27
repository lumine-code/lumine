"use strict";

const { calculateSpecificity } = require("../css-selectors");
const { isKeyup } = require("./normalization");

const MATCH_TYPES = {
  EXACT: "exact",
  PARTIAL: "partial",
  PENDING_KEYUP: "pendingKeyup",
};

class KeyBinding {
  static currentIndex = 1;
  enabled = true;

  constructor(source, command, keystrokes, selector, priority) {
    this.source = source;
    this.command = command;
    this.keystrokes = keystrokes;
    this.priority = priority;
    this.keystrokeArray = keystrokes.split(" ");
    this.keystrokeCount = this.keystrokeArray.length;
    this.selector = selector.replace(/!important/g, "");
    this.specificity = calculateSpecificity(selector);
    this.index = this.constructor.currentIndex++;
    this.cachedKeyups = null;
  }

  matches(keystroke) {
    return keystroke === this.keystrokeArray[0] || keystroke === this.keystrokes;
  }

  compare(other) {
    // Let Array.sort retain input order for incomparable priorities (NaN).
    if (other.priority !== this.priority) return other.priority - this.priority;
    if (other.specificity !== this.specificity) return other.specificity - this.specificity;
    return other.index - this.index;
  }

  getKeyups() {
    if (this.cachedKeyups) return this.cachedKeyups;
    const first = this.keystrokeArray.findIndex(isKeyup);
    if (first < 0) return;
    this.cachedKeyups = this.keystrokeArray.slice(first);
    return this.cachedKeyups;
  }

  matchesKeystrokes(strokes) {
    let next = 0;
    let pressed = false;
    for (const stroke of strokes) {
      // An exact match from an earlier event cannot consume a trailing release.
      if (next === this.keystrokeCount) return false;
      const release = isKeyup(stroke);
      if (!release) pressed = true;
      if (this.keystrokeArray[next] === stroke) next++;
      else if (!release) return false;
    }
    if (next === this.keystrokeCount) return MATCH_TYPES.EXACT;
    if (!pressed) return false;
    for (; next < this.keystrokeCount; next++) {
      if (!isKeyup(this.keystrokeArray[next])) return MATCH_TYPES.PARTIAL;
    }
    return MATCH_TYPES.PENDING_KEYUP;
  }
}

module.exports = { KeyBinding, MATCH_TYPES };
