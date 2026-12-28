"use strict";

// On dense, unwrapped rows the mounted DOM can contain tens of thousands
// of tokens. A live selector walk is cheaper than reading every token color.
// Ordinary views keep the existing line checks. The tag count only chooses
// which work to try and has no bearing on whether a selector can match.
const DENSE_TAG_COUNT = 16384;
const MAX_RULES = 16384;
const SELECTION = " has-selection";

function selectionClassIsUnused(view, before, after) {
  if (!before || (after !== before + SELECTION && before !== after + SELECTION)) return false;
  let tags = 0;
  for (const line of view.renderedScreenLines ?? []) {
    tags += line.tags.length;
    if (tags >= DENSE_TAG_COUNT) break;
  }
  if (tags < DENSE_TAG_COUNT) return false;

  const doc = view.element.ownerDocument;
  if (view.element.getRootNode() !== doc) return false;
  // A light-DOM editor can still inherit styles from ::slotted or :host.
  // The host's own selectors are absent from the document's stylesheets.
  for (let node = view.element; node; node = node.parentElement) {
    if (node.assignedSlot || node.shadowRoot) return false;
  }
  let remaining = MAX_RULES;
  let oldClass, newClass;
  function dependsOnClass(selector) {
    if (selector.includes("has-selection")) return true;
    if (!selector.includes("[")) return false;
    // Attribute selectors can notice an appended token without naming it.
    // Ask Blink to evaluate the class test, including substring matching.
    for (const [attribute] of selector.matchAll(
      /\[(?:[\w*-]*\|)?class(?=[\s~|^$*=\]])[^\]]*\]/gi,
    )) {
      if (!oldClass) {
        oldClass = doc.createElement("div");
        newClass = doc.createElement("div");
        oldClass.className = before;
        newClass.className = after;
      }
      if (oldClass.matches(attribute) !== newClass.matches(attribute)) return true;
    }
    return false;
  }
  function needsCheck(rules) {
    for (const rule of rules) {
      // Imported sheets and @scope introduce additional selector contexts.
      if (--remaining < 0 || "styleSheet" in rule || "start" in rule) return true;
      if (rule.selectorText && dependsOnClass(rule.selectorText)) return true;
      if (rule.cssRules?.length && needsCheck(rule.cssRules)) return true;
    }
    return false;
  }

  try {
    // Read the CSSOM on each transition. insertRule, selectorText and
    // replaceSync can all change styling without a DOM mutation.
    for (const sheet of doc.styleSheets) if (needsCheck(sheet.cssRules)) return false;
    for (const sheet of doc.adoptedStyleSheets) if (needsCheck(sheet.cssRules)) return false;
    return true;
  } catch {
    // Cross-origin styles and unrecognized selector syntax need the cascade.
    return false;
  }
}

module.exports = selectionClassIsUnused;
