function sortedFoldEvents(folds) {
  const events = [];
  for (const row of Object.keys(folds)) {
    const bufferRow = Number(row);
    for (const column of Object.keys(folds[row])) {
      events.push({
        bufferRow,
        bufferColumn: Number(column),
        end: folds[row][column],
      });
    }
  }
  events.sort(
    (left, right) => left.bufferRow - right.bufferRow || left.bufferColumn - right.bufferColumn,
  );
  return events;
}

// The span of buffer rows covered by the folds that are in one set and not the
// other, or null when the two describe the same folds. Ranges are compared by
// value: a restored marker is a different object from the one it replaces.
function differingRowSpan(before, after) {
  const beforeKeys = new Set(before.map(foldRangeKey));
  const afterKeys = new Set(after.map(foldRangeKey));

  let startRow = Infinity;
  let endRow = -Infinity;
  const consider = (range) => {
    if (range.start.row < startRow) startRow = range.start.row;
    if (range.end.row > endRow) endRow = range.end.row;
  };

  for (const range of before) if (!afterKeys.has(foldRangeKey(range))) consider(range);
  for (const range of after) if (!beforeKeys.has(foldRangeKey(range))) consider(range);

  return endRow < startRow ? null : { startRow, endRow };
}

function foldRangeKey({ start, end }) {
  return `${start.row},${start.column},${end.row},${end.column}`;
}

module.exports = { sortedFoldEvents, differingRowSpan, foldRangeKey };
