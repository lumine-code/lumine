"use strict";
const Point = require("../../text/point");
const Range = require("../../text/range");
const { MIN_BATCHED_MOVES, tryApplyMoves } = require("../../buffer/edits/transfer-edits");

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

  const selections = editor.getSelectedBufferRanges();
  selections.sort(up ? (a, b) => a.compare(b) : (a, b) => b.compare(a));
  if (
    up &&
    (selections[0].start.row === 0 ||
      (selections.at(-1).start.row === editor.getLastBufferRow() &&
        editor.buffer.lineLengthForRow(editor.buffer.getLastRow()) === 0))
  )
    return;

  editor.transact(() => {
    if (!up) editor.consolidateSelections();
    const moved = [];
    let index = 0;
    while (index < selections.length) {
      const first = index;
      const selection = selections[index++];
      while (index < selections.length) {
        const next = selections[index];
        if (up) {
          if (selection.end.row !== next.start.row) break;
          selection.end.row = next.end.row;
        } else {
          if (selection.start.row !== next.end.row) break;
          selection.start.row = next.start.row;
        }
        index++;
      }

      const delta = moveLineGroup(editor, selection, up);
      for (let i = first; i < index; i++) moved.push(selections[i].translate([delta, 0]));
    }

    editor.setSelectedBufferRanges(moved, { autoscroll: false, preserveFolds: true });
    if (editor.shouldAutoIndent()) editor.autoIndentSelectedRows();
    editor.scrollToBufferPosition([moved[0].start.row - (up ? 0 : 1), 0]);
  });
}

function moveLineGroup(editor, selection, up) {
  const { buffer, displayLayer } = editor;
  const { start, end } = selection;
  // A range ending at column zero excludes that last row.
  const last = end.row > start.row && end.column === 0 ? end.row - 1 : end.row;
  const startRow = displayLayer.findBoundaryPrecedingBufferRow(start.row);
  const endRow = displayLayer.findBoundaryFollowingBufferRow(last + 1);
  const linesRange = new Range(Point(startRow, 0), Point(endRow, 0));
  const destination = up
    ? displayLayer.findBoundaryPrecedingBufferRow(startRow - 1)
    : Math.min(buffer.getLineCount(), displayLayer.findBoundaryFollowingBufferRow(endRow + 1));
  const delta = destination - (up ? startRow : endRow);
  const folds = displayLayer
    .destroyFoldsIntersectingBufferRange(linesRange)
    .map((range) => range.translate([delta, 0]));

  let lines = buffer.getTextSnapshotInRange(linesRange);
  if (up && lines.charCodeAt(lines.length - 1) !== 10) {
    lines = lines.replace(lines.length, lines.length, buffer.lineEndingForRow(endRow - 2));
  } else if (!up && destination - 1 === buffer.getLastRow()) {
    lines = lines.replace(0, 0, "\n");
  }

  const source = buffer.clipRange(linesRange);
  const target = new Point(startRow + delta, 0);
  buffer.transact({ textTransfers: [{ start: source.start, end: source.end, target }] }, () => {
    // Change the later range first to keep the earlier offset valid.
    if (up) buffer.delete(linesRange);
    buffer.insert([destination, 0], lines);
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

// Touching spans can change each other's adjacent grapheme. They must be
// read and edited one at a time, in the same order as the original cursors.
function areIndependent(moves, left) {
  const sorted = moves.toSorted((a, b) => a.start.compare(b.start));
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1],
      next = sorted[i];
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
      if (left) buffer.insert(end, text);
      buffer.delete(adjacent);
      if (!left) buffer.insert(start, text);
    }
  });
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
  // Apply those moves in document order, retaining the original cursor order.
  const order = selections.some((range) => range.start.row !== range.end.row)
    ? selections.map((_, index) => index).sort((a, b) => selections[a].compare(selections[b]))
    : null;
  editor.transact(() => {
    // Independent moves share one paint map and one marker checkpoint. Keep the
    // splice order so other views and ordinary buffer markers follow the edits.
    if (!order && selections.length >= MIN_BATCHED_MOVES) {
      const moves = selections.map(({ start, end }) =>
        horizontalMove(buffer, start, end, direction),
      );
      if (areIndependent(moves, left)) {
        applyMoves(buffer, moves, left);
        editor.setSelectedBufferRanges(moves.map((move) => move.selection));
        return;
      }
    }
    const moved = new Array(selections.length);
    let shiftedRow = -1;
    let shift = 0;
    for (let i = 0; i < selections.length; i++) {
      const index = order ? order[i] : i;
      let { start, end } = selections[index];
      if (start.row === shiftedRow) start = start.translate([0, shift]);
      if (end.row === shiftedRow) end = end.translate([0, shift]);
      const move = horizontalMove(buffer, start, end, direction);
      applyMoves(buffer, [move], left);
      moved[index] = move.selection;
      if (start.row !== end.row) {
        shiftedRow = end.row;
        shift = start.column - move.selection.start.column;
      }
    }
    editor.setSelectedBufferRanges(moved);
  });
}

module.exports = { moveLines, moveHorizontally };
