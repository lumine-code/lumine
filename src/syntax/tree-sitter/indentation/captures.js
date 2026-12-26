"use strict";

const { comparePoints } = require("../node-helpers");
const { checkPredicateTextLength } = require("../query/query-budget");

// Scope predicates can publish data used by later captures, so they run in
// query order, before filtering duplicate positions.
function accepts(resolver, layer, capture, target, context) {
  const { node } = capture;
  if (
    node.startIndex === node.endIndex &&
    !resolver.getProperty(capture, "allowEmpty", "boolean", false)
  )
    return false;
  if (node.endPosition.row < target || node.startPosition.row > target) return false;
  return resolver.storeScope(layer.scopeResolver, capture) && resolver.applyTests(capture, context);
}

// On the comparison row a leading closing token cannot cancel a later
// opening token. An opening token and a closing token on the same node are
// also ordered this way, as in a Ruby elsif clause.
function comparisonIndent(resolver, layer, tree, context) {
  const positions = new Set();
  const { currentRow, comparisonRow } = context;
  const captures = resolver.captureQuery(layer, layer.queries.indentsQuery, tree, {
    startPosition: { row: comparisonRow, column: 0 },
    endPosition: { row: currentRow, column: 0 },
  });
  let firstOpenEnd = null,
    balance = 0,
    dedentNext = false;
  for (const capture of captures) {
    checkPredicateTextLength(0);
    if (!accepts(resolver, layer, capture, comparisonRow, context)) continue;
    const { name, node } = capture;
    const key = name + "/" + node.startIndex + "/" + node.endIndex;
    if (positions.has(key)) continue;
    positions.add(key);
    if (name === "indent") {
      firstOpenEnd ??= node.endPosition;
      balance++;
    } else if (name === "dedent") {
      if (firstOpenEnd && comparePoints(node.startPosition, firstOpenEnd) >= 0)
        balance = Math.max(0, balance - 1);
    } else if (name === "dedent.next") dedentNext = true;
    else if (name === "match.next") {
      const match = resolver.resolveMatch(capture, context);
      if (match != null) return { indentDelta: 0, matchNextResult: match };
    }
  }
  // The balance can raise the next line by one level. Only dedent.next
  // or an explicit match can lower it below the comparison line.
  return { indentDelta: Math.min(balance, 1) - (dedentNext ? 1 : 0), matchNextResult: null };
}

// Scan the current row through its first non-whitespace content. A match,
// preserve or none capture takes precedence even after a dedent was seen.
function currentIndent(resolver, layer, tree, context, lineContent) {
  const { currentRow: row } = context;
  const captures = resolver.captureQuery(layer, layer.queries.indentsQuery, tree, {
    startPosition: { row: row - 1, column: Infinity },
    endPosition: { row: row + 1, column: 0 },
  });
  let dedentDelta = 0;
  for (const capture of captures) {
    checkPredicateTextLength(0);
    if (!accepts(resolver, layer, capture, row, context)) continue;
    const { name, node } = capture;
    // A forced rule can act from anywhere on the line. Other rules
    // must match a prefix of the trimmed line.
    const force = resolver.getProperty(capture, "force", "boolean", false);
    if (!force && !resolver.nodeMatchesLineContent(node, lineContent, true)) continue;
    if (name === "preserve" || name === "none") return { captureMode: name };
    if (name === "match") {
      const matchIndentLevel = resolver.resolveMatch(capture, context);
      if (typeof matchIndentLevel === "number") return { captureMode: "match", matchIndentLevel };
    }
    // Multiple dedents, including duplicate captures, only remove one level.
    if (name === "dedent") dedentDelta = -1;
  }
  return { dedentDelta };
}
// While typing, only captures starting on this row and covering its full
// trimmed text may change indentation. Explicit force rules bypass the
// text comparison. A later match still wins over an earlier dedent.
function editedIndent(resolver, layer, captures, context, lineContent) {
  let dedent = false;
  for (const capture of captures) {
    checkPredicateTextLength(0);
    const { node, name } = capture;
    if (node.startPosition.row !== context.currentRow) continue;
    if (
      !resolver.storeScope(layer.scopeResolver, capture) ||
      !resolver.applyTests(capture, context)
    )
      continue;
    if (
      !resolver.getProperty(capture, "force", "boolean", false) &&
      !resolver.nodeMatchesLineContent(node, lineContent)
    )
      continue;
    if (name === "match") {
      const matchIndentLevel = resolver.resolveMatch(capture, context);
      if (typeof matchIndentLevel === "number") return { captureMode: "match", matchIndentLevel };
    }
    if (name === "none") return { captureMode: "none" };
    if (name === "dedent") dedent = true;
  }
  return { dedent };
}

module.exports = { comparisonIndent, currentIndent, editedIndent };
