"use strict";
const Point = require("../../text/point");
const Range = require("../../text/range");
const { MIN_BATCHED_MOVES, tryApplyMoves } = require("../../buffer/edits/transfer-edits");

// Transfers keep the original text, including mixed line endings and lone
// carriage returns. Normalizing the latter would introduce extra rows.
const TRANSFER_OPTIONS = { normalizeLineEndings: false };

// Moving a screen line can move several buffer rows if it touches a fold.
// Process groups from the edge they move towards so pending coordinates stay valid.
function moveLines(editor, direction, options) {
  const up = direction < 0;
  const command = up ? "moveLineUp" : "moveLineDown";
  if (!editor.ensureWritable(command, options)) return;
  if (editor.shouldAutoIndent() && editor.buffer.getLanguageMode().scanPreparedIndentation)
    return editor.trackIndentation(
      require("./prepared-indent").moveLines(editor, command, options),
    );

  const targets = editor.getSelectionsOrderedByBufferPosition().map((selection) => ({
    selection,
    range: selection.getBufferRange(),
    reversed: selection.isReversed(),
  }));
  if (!up) targets.reverse();
  const groups = [];
  // Keep the original endpoints for restoring each selection. A selection
  // ending at column zero excludes that row, which can still be selected by
  // another cursor. Move adjacent rows and intersecting folds as one block.
  const { displayLayer } = editor;
  const folded = displayLayer.foldsMarkerLayer.getMarkerCount() > 0;
  for (const { range } of targets) {
    const { start, end } = range;
    const last = end.row > start.row && end.column === 0 ? end.row - 1 : end.row;
    const startRow = folded ? displayLayer.findBoundaryPrecedingBufferRow(start.row) : start.row;
    const endRow = folded ? displayLayer.findBoundaryFollowingBufferRow(last + 1) : last + 1;
    const group = groups.at(-1);
    if (group && startRow <= group.endRow && endRow >= group.startRow) {
      group.startRow = Math.min(startRow, group.startRow);
      group.endRow = Math.max(endRow, group.endRow);
      group.count++;
    } else {
      groups.push({ startRow, endRow, count: 1 });
    }
  }
  const lastRow = editor.getLastBufferRow();
  if (up) {
    if (groups[0].startRow === 0) return;
    if (targets.at(-1).range.start.row === lastRow && editor.buffer.lineLengthForRow(lastRow) === 0)
      return;
  } else if (groups[0].endRow > lastRow) return;

  editor.transact(() => {
    editor.mergeIntersectingSelections(() => {
      let index = 0;
      for (const { startRow, endRow, count } of groups) {
        const delta = moveLineGroup(editor, startRow, endRow, up);
        for (const stop = index + count; index < stop; index++)
          targets[index].range = targets[index].range.translate([delta, 0]);
      }
      // Processing order is independent of cursor creation order. Retain
      // each selection's owner and reveal the same active head in both directions.
      for (const { selection, range, reversed } of targets)
        selection.setBufferRange(range, { reversed, autoscroll: false, preserveFolds: true });
    });
    if (editor.shouldAutoIndent()) editor.autoIndentSelectedRows();
    if (options.autoscroll !== false) editor.getLastSelection().autoscroll({ mode: options.mode });
  });
}

function moveLineGroup(editor, startRow, endRow, up) {
  const { buffer, displayLayer } = editor;
  const linesRange = new Range(Point(startRow, 0), Point(endRow, 0));
  const destination = up
    ? displayLayer.findBoundaryPrecedingBufferRow(startRow - 1)
    : Math.min(buffer.getLineCount(), displayLayer.findBoundaryFollowingBufferRow(endRow + 1));
  const delta = destination - (up ? startRow : endRow);
  const folds = displayLayer
    .destroyFoldsIntersectingBufferRange(linesRange)
    .map((range) => range.translate([delta, 0]));

  let lines = buffer.getTextSnapshotInRange(linesRange);
  if (up ? lines.charCodeAt(lines.length - 1) !== 10 : destination > buffer.getLastRow()) {
    const offset = up ? lines.length : 0;
    // At EOF append a separator without absorbing a final literal CR.
    const snapshot = buffer.getTextSnapshot();
    const ending =
      snapshot.charCodeAt(snapshot.length - 1) === 13
        ? "\r\n"
        : buffer.getPreferredLineEnding() ||
          buffer.lineEndingForRow(buffer.getLastRow() - 1) ||
          "\n";
    lines = lines.replace(offset, offset, ending);
  }

  const source = buffer.clipRange(linesRange);
  const target = new Point(startRow + delta, 0);
  buffer.transact({ textTransfers: [{ start: source.start, end: source.end, target }] }, () => {
    // Change the later range first to keep the earlier offset valid.
    if (up) buffer.delete(linesRange);
    buffer.insert([destination, 0], lines, TRANSFER_OPTIONS);
    if (!up) buffer.delete(linesRange);
  });
  for (const range of folds) displayLayer.foldBufferRange(range);
  return delta;
}

let graphemes;

// Outside the local window a flag can change regional-indicator parity, and
// combining marks or joiners can connect to an earlier base. Keep looking
// left until the sample includes context that breaks those dependencies.
const hasBase =
  /[^\p{Grapheme_Extend}\p{Mark}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\udc00-\udfff]/u;

// Regional indicators pair from the start of their run. Count parity in
// bounded chunks rather than passing a potentially huge line to ICU.
function precedingFlag(buffer, row, column, tail) {
  let start = column - tail.length;
  while (start > 0) {
    const from = Math.max(0, start - 4096);
    const prefix = buffer.getTextInRange([
      [row, from],
      [row, start],
    ]);
    let i = prefix.length;
    while (i >= 2) {
      const codePoint = prefix.codePointAt(i - 2);
      if (codePoint < 0x1f1e6 || codePoint > 0x1f1ff) break;
      i -= 2;
    }
    start = from + i;
    if (i) break;
  }
  return tail.slice((column - start) % 4 ? -2 : -4);
}

function adjacentCharacter(buffer, { row, column }, left) {
  const available = left ? column : buffer.lineLengthForRow(row) - column;
  for (let size = 32; ; size *= 2) {
    const length = Math.min(available, size);
    const start = left ? column - length : column;
    const text = buffer.getTextInRange([
      [row, start],
      [row, start + length],
    ]);
    const index = left ? length - 1 : 0;
    if (
      text.charCodeAt(index) < 128 &&
      (length === 1 || text.charCodeAt(left ? index - 1 : 1) < 128)
    )
      return text[index];

    if (left && length === 32 && /^\p{Regional_Indicator}+$/u.test(text))
      return precedingFlag(buffer, row, column, text);

    graphemes ??= new Intl.Segmenter("und", { granularity: "grapheme" });
    const part = graphemes.segment(text).containing(index);
    if (length === available) return part.segment;
    // Leave room for a surrogate pair at the right edge of a partial sample.
    if (left ? hasBase.test(text.slice(0, part.index)) : part.segment.length < length - 1)
      return part.segment;
  }
}

// Plan a transfer in the coordinates that are live when it starts.
function horizontalMove(buffer, start, end, direction) {
  const left = direction < 0;
  const anchor = left ? start : end;
  // Use whole graphemes without treating a soft tab as one character.
  const text = adjacentCharacter(buffer, anchor, left);
  const delta = direction * text.length;
  const boundary = anchor.translate([0, delta]);
  const adjacent = left ? new Range(boundary, start) : new Range(end, boundary);
  const newStart = start.translate([0, delta]);
  const newEnd = start.row === end.row ? end.translate([0, delta]) : end;
  return {
    start,
    end,
    text,
    adjacent,
    selection: new Range(newStart, newEnd),
    transfer: { start: adjacent.start, end: adjacent.end, target: left ? newEnd : start },
  };
}

// Only batch disjoint splices. Otherwise an edit can change the grapheme
// read by the next cursor.
function areIndependent(moves, order, left) {
  for (let i = 1; i < order.length; i++) {
    const previous = moves[order[i - 1]],
      next = moves[order[i]];
    if (
      (left
        ? previous.end.compare(next.adjacent.start)
        : previous.adjacent.end.compare(next.start)) >= 0
    )
      return false;
  }
  return true;
}

function applyMoves(buffer, moves, left) {
  buffer.transact({ textTransfers: moves.map((move) => move.transfer) }, () => {
    if (tryApplyMoves(buffer, moves, left)) return;
    for (const { start, end, text, adjacent } of moves) {
      if (left) buffer.insert(end, text, TRANSFER_OPTIONS);
      buffer.delete(adjacent);
      if (!left) buffer.insert(start, text, TRANSFER_OPTIONS);
    }
  });
}

function lastTouching(selections, order, index) {
  while (
    index + 1 < order.length &&
    selections[order[index]].end.isEqual(selections[order[index + 1]].start)
  )
    index++;
  return index;
}

// Joining a literal CR to an LF turns it into part of the row separator.
// Check both splices before committing anything, like a line-edge guard.
function joinsCarriageReturn(buffer, selections, order, direction) {
  const source = buffer.getTextSnapshot();
  if (!source.hasLoneCarriageReturn) return false;
  for (let i = 0; i < selections.length; i++) {
    const start = selections[order ? order[i] : i].start;
    if (order) i = lastTouching(selections, order, i);
    const end = selections[order ? order[i] : i].end;
    const { adjacent, text } = horizontalMove(buffer, start, end, direction);
    if (text === "\r" && source.charCodeAt(source.offsetAt(direction < 0 ? end : start)) === 10)
      return true;
    if (
      source.charCodeAt(source.offsetAt(adjacent.start) - 1) === 13 &&
      source.charCodeAt(source.offsetAt(adjacent.end)) === 10
    )
      return true;
  }
  return false;
}

// Exchange each selection with the adjacent character in a single undo step.
function moveHorizontally(editor, direction, options) {
  const left = direction < 0;
  if (!editor.ensureWritable(left ? "moveSelectionLeft" : "moveSelectionRight", options)) return;
  const buffer = editor.buffer;
  const selections = editor.getSelectedBufferRanges();
  if (
    selections.some(({ start, end }) =>
      left ? start.column === 0 : end.column === buffer.lineLengthForRow(end.row),
    )
  )
    return;

  // Only a move across a line ending changes the lengths of other rows.
  // Adjacent selections must exchange the same outside grapheme as one
  // group, even when their cursors were added in a different order.
  const order =
    selections.length > 1
      ? selections.map((_, index) => index).sort((a, b) => selections[a].compare(selections[b]))
      : null;
  const grouped = order?.some((index, i) => {
    const { start, end } = selections[index];
    return start.row !== end.row || (i > 0 && start.isEqual(selections[order[i - 1]].end));
  });
  if (joinsCarriageReturn(buffer, selections, order, direction)) return;
  editor.transact(() => {
    // Independent moves share one paint map and one marker checkpoint. Keep the
    // splice order so other views and ordinary buffer markers follow the edits.
    if (!grouped && selections.length >= MIN_BATCHED_MOVES) {
      const moves = selections.map(({ start, end }) =>
        horizontalMove(buffer, start, end, direction),
      );
      if (areIndependent(moves, order, left)) {
        applyMoves(buffer, moves, left);
        editor.setSelectedBufferRanges(moves.map((move) => move.selection));
        return;
      }
    }
    const moved = new Array(selections.length);
    let shiftedRow = -1;
    let shift = 0;
    for (let i = 0; i < selections.length; i++) {
      const first = i;
      const index = grouped ? order[i] : i;
      if (grouped) i = lastTouching(selections, order, i);
      let start = selections[index].start;
      let end = selections[grouped ? order[i] : i].end;
      if (start.row === shiftedRow) start = start.translate([0, shift]);
      if (end.row === shiftedRow) end = end.translate([0, shift]);
      const move = horizontalMove(buffer, start, end, direction);
      applyMoves(buffer, [move], left);
      if (first === i) {
        moved[index] = move.selection;
      } else {
        // Only points on the first row of the group move horizontally.
        // Include any earlier transfer into that row in the same delta.
        const delta = move.selection.start.column - selections[index].start.column;
        const project = (point) => (point.row === start.row ? point.translate([0, delta]) : point);
        for (let j = first; j <= i; j++) {
          const target = order[j];
          const range = selections[target];
          moved[target] = new Range(project(range.start), project(range.end));
        }
      }
      if (start.row !== end.row) {
        shiftedRow = end.row;
        shift = start.column - move.selection.start.column;
      }
    }
    editor.setSelectedBufferRanges(moved);
  });
}

module.exports = { moveLines, moveHorizontally };
