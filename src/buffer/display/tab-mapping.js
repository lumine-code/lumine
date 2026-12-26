const Point = require("../../text/point");

const HARD_TAB_RUN_MIN_LENGTH = 64;
const TAB_READ_UNITS = 4096;
function shouldSkipHardTabRuns(layer, position, tabCount) {
  // Dense rows and short queries keep the scalar loop: searching a succession
  // of tiny runs costs more than advancing their individual characters.
  return (
    position.column >= HARD_TAB_RUN_MIN_LENGTH &&
    layer.screenLineLengths.get(position.row) >= tabCount * HARD_TAB_RUN_MIN_LENGTH &&
    Number.isInteger(position.column) &&
    Number.isInteger(layer.tabLength) &&
    Number.isInteger(layer.softWrapHangingIndent)
  );
}

function translateWrappedTabs(layer, target, tabCount, expanding, clipDirection) {
  if (target.column === 0) return target;
  const skipRuns = shouldSkipHardTabRuns(layer, target, tabCount);
  const source = layer.buffer.getTextSnapshot();
  let bufferRow = target.row;
  let bufferColumn = 0;
  let hunks;
  if (layer.spatialIndex.getChangeCount() > 0) {
    const screenRowStart = Point(target.row, 0);
    const screenRowEnd = expanding
      ? target
      : Point(target.row, layer.screenLineLengths.get(target.row));
    hunks = layer.spatialIndex.getChangesInNewRange(screenRowStart, screenRowEnd);
    ({ row: bufferRow, column: bufferColumn } =
      layer.translateScreenPositionWithSpatialIndex(screenRowStart));
  }
  let hunkIndex = 0;
  let unexpandedColumn = 0;
  let expandedColumn = 0;

  while (tabCount > 0) {
    const remaining = target.column - (expanding ? unexpandedColumn : expandedColumn);
    if (remaining === 0) break;

    const hunk = hunks?.[hunkIndex];
    if (hunk && hunk.oldStart.row === bufferRow && hunk.oldStart.column === bufferColumn) {
      if (layer.isSoftWrapHunk(hunk)) {
        if (hunkIndex !== 0) throw new Error("Unexpected soft wrap hunk");
        unexpandedColumn = expanding
          ? hunk.newEnd.column
          : Math.min(target.column, hunk.newEnd.column);
        expandedColumn = unexpandedColumn;
      } else {
        ({ row: bufferRow, column: bufferColumn } = hunk.oldEnd);
        unexpandedColumn++;
        expandedColumn++;
      }
      hunkIndex++;
      continue;
    }

    // A wrapped fragment can be a few columns of a multi-megabyte line.
    // Stop at the next fold or wrap and resume at its visible destination.
    // Fractional targets can pass between scalar steps without matching one.
    let chunk;
    if (!hunk && bufferColumn === 0 && source.maxLineSpan <= TAB_READ_UNITS) {
      // Reuse the buffer's last-line cache for ordinary short source rows.
      chunk = layer.buffer.lineForRow(bufferRow);
    } else {
      const start = source.lineStart(bufferRow);
      const limit =
        hunk?.oldStart.row === bufferRow
          ? hunk.oldStart.column
          : layer.buffer.lineLengthForRow(bufferRow);
      const units =
        Number.isInteger(remaining) && remaining > 0
          ? Math.min(TAB_READ_UNITS, remaining)
          : TAB_READ_UNITS;
      chunk = source.slice(start + bufferColumn, start + Math.min(limit, bufferColumn + units));
    }
    if (!chunk) break;

    let index = 0;
    while (index < chunk.length && tabCount > 0) {
      const current = expanding ? unexpandedColumn : expandedColumn;
      if (current === target.column) break;
      if (chunk[index] === "\t") {
        const nextTabStop = expanding
          ? expandedColumn + (layer.tabLength - (expandedColumn % layer.tabLength))
          : expandedColumn + layer.tabLength - (expandedColumn % layer.tabLength);
        if (!expanding && nextTabStop > target.column) {
          const forward =
            clipDirection === "forward" ||
            (clipDirection !== "backward" &&
              target.column > Math.ceil((nextTabStop + expandedColumn) / 2));
          return Point(target.row, unexpandedColumn + (forward ? 1 : 0));
        }
        expandedColumn = nextTabStop;
        tabCount--;
      } else if (skipRuns) {
        const nextTab = chunk.indexOf("\t", index);
        const distance = Math.min(
          target.column - current,
          (nextTab < 0 ? chunk.length : nextTab) - index,
        );
        unexpandedColumn += distance;
        expandedColumn += distance;
        index += distance;
        continue;
      } else {
        expandedColumn++;
      }
      unexpandedColumn++;
      index++;
    }
    bufferColumn += index;
  }

  const column = expanding
    ? expandedColumn + (target.column - unexpandedColumn)
    : unexpandedColumn + (target.column - expandedColumn);
  return column === target.column ? target : Point(target.row, column);
}

function translateUnwrappedTabs(layer, target, expanding, clipDirection) {
  const row = layer.getUnwrappedRow(target.row);
  // Preserve the legacy fractional-column contract: its scalar traversal can
  // only stop at an exactly equal buffer column, so a fractional target visits
  // every tab before applying the residual offset.
  if (expanding && !Number.isInteger(target.column)) {
    return Point(target.row, row.length + target.column - row.rawLength);
  }
  if (!expanding && (!Number.isInteger(target.column) || !Number.isInteger(layer.tabLength))) {
    let raw = 0;
    let screen = 0;
    let tabs = row.tabs;
    for (const run of row.runsInRange(0, Infinity)) {
      const text = run.fold ? layer.foldCharacter : run.text;
      for (const character of text.split("")) {
        if (screen === target.column || tabs === 0)
          return Point(target.row, raw + target.column - screen);
        if (character === "\t") {
          const next = screen + layer.tabLength - (screen % layer.tabLength);
          if (next > target.column)
            return Point(
              target.row,
              raw +
                (clipDirection === "forward" ||
                (clipDirection !== "backward" && target.column > Math.ceil((screen + next) / 2))
                  ? 1
                  : 0),
            );
          screen = next;
          tabs--;
        } else screen++;
        raw++;
      }
    }
    return Point(target.row, raw + target.column - screen);
  }
  const key = expanding ? "rawColumn" : "screenColumn";
  let low = 0;
  let high = row.runs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (row.runs[middle][key] <= target.column) low = middle + 1;
    else high = middle;
  }
  const run = row.runs[Math.max(0, low - 1)];
  if (!run) return target;
  const leaf = run.fold
    ? null
    : layer.layoutState.unwrappedMetrics.findLeaf(
        run.node,
        expanding ? target.column - run.rawColumn : target.column,
        run.screenColumn,
        !expanding,
      );
  let raw = run.rawColumn + (leaf?.offset ?? 0);
  let screen = leaf ? leaf.column : run.screenColumn;
  const text = leaf ? leaf.node.text : layer.foldCharacter;
  let previous = 0;
  for (let tab = text.indexOf("\t"); tab >= 0; tab = text.indexOf("\t", previous)) {
    const distance = tab - previous;
    if (target.column < (expanding ? raw : screen) + distance) break;
    raw += distance;
    screen += distance;
    if (!expanding && target.column === screen) return Point(target.row, raw);
    const next = screen + layer.tabLength - (screen % layer.tabLength);
    if (expanding) {
      if (target.column <= raw) break;
    } else if (target.column < next) {
      return Point(
        target.row,
        raw +
          (clipDirection === "forward" ||
          (clipDirection !== "backward" && target.column > Math.ceil((screen + next) / 2))
            ? 1
            : 0),
      );
    }
    screen = next;
    raw++;
    previous = tab + 1;
  }
  return Point(target.row, expanding ? screen + target.column - raw : raw + target.column - screen);
}

module.exports = { TAB_READ_UNITS, translateWrappedTabs, translateUnwrappedTabs };
