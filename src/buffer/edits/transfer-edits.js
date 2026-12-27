const Point = require("../../text/point");
const Range = require("../../text/range");
const { PieceTree } = require("../../text/model/text-model");
const {
  MAX_EDIT_COMPARISON_STRING_UNITS,
  tryApplyIndependentEdits,
} = require("./independent-edits");

// Every cursor normally lays out the affected rows twice. Even small
// batches benefit when their selections are on one long wrapped line.
const MIN_BATCHED_MOVES = 8;

// Every pair is confined to one row and restores its original length. Earlier
// pairs leave the next pair's line start unchanged, including during undo.
function splice(source, start, oldEnd, newEnd, oldTextSource, newTextSource) {
  const offset = source.lineStart(start.row) + start.column;
  const oldStart = Point.fromObject(start);
  return {
    oldStart,
    oldEnd: Point.fromObject(oldEnd),
    newStart: oldStart,
    newEnd: Point.fromObject(newEnd),
    oldText: oldTextSource.toString(),
    newText: newTextSource.toString(),
    startIndex: offset,
    oldEndIndex: offset + oldTextSource.length,
    newEndIndex: offset + newTextSource.length,
    oldTextSource,
    newTextSource,
  };
}

// A move edits its right edge first, so both edits still refer to the
// original text. Storage needs document order. Marker affinity and syntax
// must see the editor's actual insertion/deletion order.
function tryApplyMoves(buffer, moves, left) {
  if (moves.length < MIN_BATCHED_MOVES || !buffer.presentationTransfer) return false;
  const edits = [];
  for (const { start, end, text, adjacent } of moves) {
    if (text.length > MAX_EDIT_COMPARISON_STRING_UNITS || text.includes("\r")) return false;
    const insert = left ? end : start;
    const put = { range: new Range(insert, insert), text, oldText: "" };
    const cut = { range: adjacent, text: "", oldText: text };
    if (left) edits.push(put, cut);
    else edits.push(cut, put);
  }
  const sorted = edits.toSorted((a, b) => a.range.start.compare(b.range.start));
  return tryApplyIndependentEdits(buffer, sorted, true, "edit", {
    orderedSplices({ source }) {
      const empty = new PieceTree("");
      return edits.map(({ range, text, oldText }) =>
        splice(
          source,
          range.start,
          range.end,
          range.start.translate([0, text.length]),
          oldText ? new PieceTree(oldText) : empty,
          text ? new PieceTree(text) : empty,
        ),
      );
    },
  });
}

function oversized(edit) {
  return (
    edit.oldTextSource?.length > MAX_EDIT_COMPARISON_STRING_UNITS ||
    edit.newTextSource?.length > MAX_EDIT_COMPARISON_STRING_UNITS
  );
}

// Transfer metadata can also come from a command that cuts several rows
// before inserting anything. Only pairs that restore their row's length
// let us compute later offsets against the initial snapshot.
function haveStableLineStarts(edits) {
  for (let i = 0; i < edits.length; i += 2) {
    const a = edits[i];
    const b = edits[i + 1];
    if (
      a.start.row !== b.start.row ||
      a.newEnd.column - a.oldEnd.column !== b.oldEnd.column - b.newEnd.column
    )
      return false;
  }
  return true;
}

function tryReplayMoves(buffer, changes, origin) {
  const map = changes.coordinateMap,
    edits = map.base?.edits;
  if (
    !edits ||
    edits.length !== 2 * map.transfers.length ||
    changes.length < MIN_BATCHED_MOVES * 2 ||
    (origin !== "undo" && origin !== "redo") ||
    map.transfers.some(
      ({ start, end, target, copy }) => copy || start.row !== end.row || start.row !== target.row,
    ) ||
    edits.some(
      (e) => e.start.row !== e.oldEnd.row || e.start.row !== e.newEnd.row || oversized(e),
    ) ||
    !haveStableLineStarts(edits) ||
    changes.some(oversized)
  )
    return false;
  // The compacted undo patch may have merged adjacent edits. Its transfer
  // map still holds the exact original splices, reversed when undoing.
  const ranges = changes.map((c) => ({
    range: new Range(c.oldStart, c.oldEnd),
    text: c.newText,
    oldText: c.oldText,
  }));
  return tryApplyIndependentEdits(buffer, ranges, false, origin, {
    replayMap: map,
    orderedSplices({ source }) {
      return edits.map((e) =>
        splice(source, e.start, e.oldEnd, e.newEnd, e.oldTextSource, e.newTextSource),
      );
    },
  });
}
module.exports = { MIN_BATCHED_MOVES, tryApplyMoves, tryReplayMoves };
