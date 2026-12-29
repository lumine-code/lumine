"use strict";

// On dense, unwrapped rows the mounted DOM can contain tens of thousands
// of tokens. A live selector walk is cheaper than reading every token color.
// Ordinary views keep the existing line checks. The tag count only chooses
// which work to try and has no bearing on whether a selector can match.
const DENSE_TAG_COUNT = 16384;
const MAX_RULES = 16384;

function rootClassIsUnused(view, before, after) {
  if (!before || !after) return false;
  // Packages also append command and keymap context classes. Only consider
  // a single trailing token. Focus and mini changes can coincide with other
  // styling inputs such as :focus-within or the mini attribute.
  const [shorter, longer] = before.length < after.length ? [before, after] : [after, before];
  if (!longer.startsWith(shorter + " ")) return false;
  const token = longer.slice(shorter.length + 1);
  if (
    token === "is-focused" ||
    token === "mini" ||
    token === "editor" ||
    !/^[a-zA-Z_][\w-]*$/.test(token)
  )
    return false;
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
  // CSSOM serializes simple class names without escapes. A longer name
  // like .hover-active-parameter does not depend on .hover-active.
  const classSelector = new RegExp(
    "\\." + token + "(?![\\w-])",
    doc.compatMode === "BackCompat" ? "i" : "",
  );
  function dependsOnClass(selector) {
    if (classSelector.test(selector)) return true;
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
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (--remaining < 0 || "styleSheet" in rule) return true;
      const selector = rule.selectorText;
      if (selector && dependsOnClass(selector)) return true;
      // Scope boundaries are selectors in their own right. An unrelated
      // scoped sheet can stay open while editing another pane.
      if ("start" in rule) {
        if (!(rule instanceof doc.defaultView.CSSScopeRule)) return true;
        if (rule.start && dependsOnClass(rule.start)) return true;
        if (rule.end && dependsOnClass(rule.end)) return true;
      }
      const nested = rule.cssRules;
      if (nested?.length && needsCheck(nested)) return true;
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

module.exports = rootClassIsUnused;
