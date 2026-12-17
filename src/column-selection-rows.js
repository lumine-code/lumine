// Overview maps use screen rows, outlines use buffer rows. Runs are inclusive.
// Repeated buffer rows (multiple cursors on a wrapped line) keep multiplicity.
function append(runs, first, last = first, distinct = false) {
  const prior = runs.at(-1);
  if (prior && (first === prior.last + 1 || (distinct && first <= prior.last))) {
    prior.last = Math.max(prior.last, last);
  } else runs.push({ first, last });
}

function create() {
  return { cursorRows: [], selectionRows: [], bufferRows: [] };
}

function freeze(result) {
  if (!result.cursorRows.length) return null;
  result.cursorCount = result.bufferRows.reduce(
    (count, { first, last }) => count + last - first + 1,
    0,
  );
  result.activeRange = result.activeRange.copy().freeze();
  for (const runs of new Set([result.cursorRows, result.selectionRows, result.bufferRows])) {
    for (const run of runs) Object.freeze(run);
    Object.freeze(runs);
  }
  return Object.freeze(result);
}

// With no spatial changes every screen row corresponds to one buffer row.
// Retain only compressed runs, reusing complete chunks during vertical drag.
const BLOCK_SIZE = 256;
function simpleRows(session, cache) {
  const result = create();
  const zero = [];
  for (let first = session.first; first <= session.last;) {
    const index = Math.floor(first / BLOCK_SIZE);
    const last = Math.min(session.last, (index + 1) * BLOCK_SIZE - 1);
    let block = cache.get(index);
    if (!block || block.first !== first || block.last !== last) {
      block = { first, last, cursorRows: [], selectionRows: [], zero: [] };
      const classified = session.classifyRows(first, last);
      block.firstRange = classified.ranges[0];
      block.lastRange = classified.ranges.at(-1);
      block.firstZero = classified.zero[0];
      block.lastZero = classified.zero.at(-1);
      for (const range of classified.zero) append(block.zero, range.start.row);
      for (const range of classified.ranges) {
        append(block.cursorRows, range.start.row);
        if (!range.isEmpty()) append(block.selectionRows, range.start.row);
      }
      cache.set(index, block);
    }
    for (const { first, last } of block.zero) append(zero, first, last);
    for (const { first, last } of block.cursorRows) append(result.cursorRows, first, last);
    for (const { first, last } of block.selectionRows) append(result.selectionRows, first, last);
    first = last + 1;
  }
  session.includeZero = !result.cursorRows.length;
  if (session.includeZero) result.cursorRows = zero;
  result.bufferRows = result.cursorRows;
  if (result.cursorRows.length) {
    const down = session.anchor.row <= session.end.row;
    result.lastCursorRow = down ? result.cursorRows.at(-1).last : result.cursorRows[0].first;
    const block = cache.get(Math.floor(result.lastCursorRow / BLOCK_SIZE));
    result.activeRange =
      result.cursorRows === zero
        ? down
          ? block.lastZero
          : block.firstZero
        : down
          ? block.lastRange
          : block.firstRange;
    result.reversed = session.reversed;
    result.lastSelection = result.activeRange.isEmpty()
      ? null
      : Object.freeze({ first: result.lastCursorRow, last: result.lastCursorRow });
  }
  return freeze(result);
}

// Folds, wraps and preserved selections can change both the winning cursor
// and its row. Use exactly the publication plan in those cases.
function plannedRows(session, editor) {
  const result = create();
  const plan = session.plan(editor);
  if (!plan) return null;
  const { entries, ordered } = plan;
  const active = entries.findLast((entry) => !entry.removed);
  for (const entry of ordered) {
    const reversed = entry.selection?.isReversed() ?? session.reversed;
    const range = entry.range;
    const screen = editor.selectionsMarkerLayer.translateBufferRange(range);
    entry.screenRange = screen;
    entry.reversed = reversed;
    const head = reversed ? screen.start : screen.end;
    append(result.bufferRows, (reversed ? range.start : range.end).row);
    append(result.cursorRows, head.row, head.row, true);
    const first = screen.start.row;
    const last = screen.end.row - (screen.end.column === 0 && screen.end.row > first ? 1 : 0);
    if (!screen.isEmpty()) append(result.selectionRows, first, last, true);
    if (entry === active) {
      result.activeRange = range;
      result.reversed = reversed;
      result.lastCursorRow = head.row;
      result.lastSelection = screen.isEmpty() ? null : Object.freeze({ first, last });
    }
  }
  return freeze(result);
}

module.exports = function columnSelectionRows(session, editor, cache) {
  if (session.requiresPlan) return plannedRows(session, editor);
  return simpleRows(session, cache);
};
