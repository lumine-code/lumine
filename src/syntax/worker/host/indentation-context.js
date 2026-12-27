"use strict";

const Range = require("../../../text/range");
const { canInlineIndentation, INLINE_INDENT_ROWS } = require("../protocol");

function canScopeOwnership(baseline, options, singleUseInput) {
  if (!singleUseInput || baseline.policy != null) return false;
  // A caller can explicitly compare with any row in the document, including
  // a distant row controlled by a different embedded language.
  if (options?.comparisonRow != null || options?.rowOptions?.size > INLINE_INDENT_ROWS)
    return false;
  for (const settings of options?.rowOptions?.values() ?? [])
    if (settings?.comparisonRow != null) return false;
  return true;
}

function editedRowsFor(ranges, rowOptions) {
  if (!rowOptions || !canInlineIndentation(ranges)) return;
  const rows = [];
  for (const [first, last] of ranges) {
    for (let row = first; row <= last; row++) {
      if (!rowOptions.get(row)?.edited) return;
      rows.push(row);
    }
  }
  return rows;
}

// Parse the whole root. Independent static owners are discovered in the rows
// indentation can consult, keeping every enclosing owner and its whole subtree.
// Combined injections and callbacks still use their full discovery paths.
module.exports = async function indentationContext(
  buffer,
  { indentationRanges: ranges, indentationOptions: options, singleUseInput },
  baseline,
  check,
) {
  if (baseline && !canScopeOwnership(baseline, options, singleUseInput)) return;
  const contexts = [];
  let previousEnd = -1;
  let deadline = performance.now() + 4;
  const yieldTurn = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    check();
    deadline = performance.now() + 4;
  };
  for (const [start, last] of ranges) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(last) ||
      start <= previousEnd ||
      last < start ||
      last > buffer.getLastRow()
    )
      throw new RangeError("Invalid indentation context");
    const immediate =
      ranges.length === 1 &&
      start === last &&
      options?.rowOptions?.get(start)?.skipBlankLines === false;
    let first = Math.max(0, start - 1);
    // Stop at the preceding window. Its comparison rows have already been
    // included, so a long blank prefix is visited at most once.
    while (!immediate && first > previousEnd && first > 0 && buffer.isRowBlank(first)) {
      first--;
      if (performance.now() >= deadline) await yieldTurn();
    }
    const context = new Range([first, 0], buffer.clipPosition([last + 1, 0]));
    const previous = contexts.at(-1);
    if (previous?.intersectsWith(context)) contexts[contexts.length - 1] = previous.union(context);
    else contexts.push(context);
    previousEnd = last;
    if (performance.now() >= deadline) await yieldTurn();
  }
  return {
    ranges: contexts,
    // A previous forest needs fresh owners even if an edited-row probe would
    // predict no change to the indentation itself.
    editedRows: baseline ? undefined : editedRowsFor(ranges, options?.rowOptions),
  };
};
