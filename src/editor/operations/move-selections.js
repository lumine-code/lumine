"use strict";
const Point = require("../../text/point");
const Range = require("../../text/range");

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

// Exchange each selection with the adjacent character in a single undo step.
function moveHorizontally(editor, direction, options) {
  const left = direction < 0;
  if (!editor.ensureWritable(left ? "moveSelectionLeft" : "moveSelectionRight", options)) return;
  const selections = editor.getSelectedBufferRanges();
  if (
    selections.some(({ start, end }) =>
      left ? start.column === 0 : end.column === editor.buffer.lineLengthForRow(end.row),
    )
  )
    return;

  // Only a move across a line ending changes the lengths of other rows.
  // Apply those moves in document order, retaining the original cursor order.
  const order = selections.some((range) => range.start.row !== range.end.row)
    ? selections.map((_, index) => index).sort((a, b) => selections[a].compare(selections[b]))
    : null;
  editor.transact(() => {
    const moved = new Array(selections.length);
    let shiftedRow = -1;
    let shift = 0;
    for (let i = 0; i < selections.length; i++) {
      const index = order ? order[i] : i;
      let { start, end } = selections[index];
      if (start.row === shiftedRow) start = start.translate([0, shift]);
      if (end.row === shiftedRow) end = end.translate([0, shift]);
      const anchor = left ? start : end;
      const boundary = anchor.translate([0, direction]);
      // Respect the same character boundaries as cursor navigation. A soft
      // tab remains a sequence of spaces for this command.
      for (;;) {
        const adjustment = editor.displayLayer.getClipColumnDelta(
          boundary,
          left ? "backward" : "forward",
          false,
        );
        if (!adjustment) break;
        boundary.column += adjustment;
      }
      const adjacent = left ? new Range(boundary, start) : new Range(end, boundary);
      const text = editor.buffer.getTextInRange(adjacent);
      const delta = boundary.column - anchor.column;
      const newStart = start.translate([0, delta]);
      const newEnd = start.row === end.row ? end.translate([0, delta]) : end;
      const target = left ? newEnd : start;
      editor.buffer.transact(
        { textTransfers: [{ start: adjacent.start, end: adjacent.end, target }] },
        () => {
          if (left) editor.buffer.insert(end, text);
          editor.buffer.delete(adjacent);
          if (!left) editor.buffer.insert(start, text);
        },
      );
      moved[index] = new Range(newStart, newEnd);
      if (start.row !== end.row) {
        shiftedRow = end.row;
        shift = -delta;
      }
    }
    editor.setSelectedBufferRanges(moved);
  });
}

module.exports = { moveLines, moveHorizontally };
