const { PieceTree } = require("../../text/model/text-model");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { MIN_BATCHED_MOVES, tryApplyLineCopies } = require("../../buffer/edits/transfer-edits");
const { MAX_EDIT_COMPARISON_STRING_UNITS } = require("../../buffer/edits/independent-edits");
const pause = () => new Promise((resolve) => setImmediate(resolve));

function needsNormalization(source, ending) {
  const endings = source.getLineEndings();
  return ending && (source.hasLoneCarriageReturn || [...endings].some((value) => value !== ending));
}

// Keep source-coordinate selections exact when normalization turns lone CRs
// into new rows, or changes CRLF widths. Only the requested anchors are kept.
async function normalize(source, ending, offsets, check) {
  if (!needsNormalization(source, ending)) return { source, offsets };
  const anchors = offsets
    .map((offset, index) => ({ offset, index }))
    .sort((a, b) => a.offset - b.offset);
  const mapped = new Array(offsets.length);
  let result = new PieceTree(),
    pending = "",
    offset = 0,
    delta = 0,
    next = 0,
    deadline = performance.now() + 4;
  const append = (part) => {
    for (const match of part.matchAll(/\r\n|\n|\r/g)) {
      const start = offset + match.index,
        end = start + match[0].length;
      while (next < anchors.length && anchors[next].offset <= start) {
        const anchor = anchors[next++];
        mapped[anchor.index] = anchor.offset + delta;
      }
      while (next < anchors.length && anchors[next].offset < end) {
        const anchor = anchors[next++];
        mapped[anchor.index] = start + delta + ending.length;
      }
      delta += ending.length - match[0].length;
    }
    const text = part.replace(/\r\n|\n|\r/g, ending);
    result = result.replace(
      result.length,
      result.length,
      text === part ? source.subtext(offset, offset + part.length) : text,
    );
    offset += part.length;
    while (next < anchors.length && anchors[next].offset <= offset) {
      const anchor = anchors[next++];
      mapped[anchor.index] = anchor.offset + delta;
    }
  };
  for (const chunk of source.chunks()) {
    check();
    const joined = pending + chunk;
    pending = joined.endsWith("\r") ? "\r" : "";
    append(pending ? joined.slice(0, -1) : joined);
    if (performance.now() >= deadline) {
      await pause();
      check();
      deadline = performance.now() + 4;
    }
  }
  if (pending) append(pending);
  check();
  return { source: result, offsets: mapped };
}

// The normal shared-root path stays synchronous. Only a genuinely large EOL
// conversion needs cooperative preparation before the atomic insertion.
function duplicateWithNormalization(editor, options) {
  const buffer = editor.getBuffer();
  if (buffer.getLength() <= 1024 * 1024) return null;
  const snapshot = buffer.getTextSnapshot();
  const endings = snapshot.getLineEndings(),
    preferredEnding = buffer.getPreferredLineEnding();
  if (
    !snapshot.hasLoneCarriageReturn &&
    (endings.size === 0 ||
      (endings.size === 1 && (!preferredEnding || endings.has(preferredEnding))))
  )
    return null;
  const selections = editor.getSelectionsOrderedByBufferPosition();
  const plans = [];
  const bounds = (selection) => {
    if (!selection.isEmpty()) return selection.getBufferRowRange();
    const { start } = selection.getScreenRange();
    const range = editor.bufferRangeForScreenRange([
      [start.row, 0],
      [start.row + 1, 0],
    ]);
    return [
      range.start.row,
      range.end.row > range.start.row && range.end.column === 0 ? range.end.row - 1 : range.end.row,
    ];
  };
  for (let index = selections.length - 1; index >= 0; index--) {
    const last = index;
    let [startRow, endRow] = bounds(selections[index]);
    endRow++;
    while (index > 0 && bounds(selections[index - 1])[1] === startRow)
      startRow = bounds(selections[--index])[0];
    const range = buffer.clipRange([
      [startRow, 0],
      [endRow, 0],
    ]);
    const startOffset = snapshot.offsetAt(range.start);
    const original = buffer.getTextSnapshotInRange(range);
    const position = buffer.clipPosition([endRow, 0]);
    const ending =
      buffer.getPreferredLineEnding() ||
      buffer.lineEndingForRow(position.row) ||
      buffer.lineEndingForRow(position.row - 1);
    const prefix = endRow > buffer.getLastRow() ? ending || "\n" : "";
    const selected = selections.slice(index, last + 1).map((selection) => ({
      selection,
      range: selection.getBufferRange(),
      reversed: selection.isReversed(),
    }));
    const folds = editor.displayLayer.foldsIntersectingBufferRange(range).map((fold) => {
      const folded = editor.displayLayer.bufferRangeForFold(fold);
      return new Range(
        folded.start.compare(range.start) < 0 ? range.start : folded.start,
        folded.end.compare(range.end) > 0 ? range.end : folded.end,
      );
    });
    const offsets = [];
    for (const item of [...selected, ...folds.map((range) => ({ range }))])
      offsets.push(
        snapshot.offsetAt(buffer.clipPosition(item.range.start)) - startOffset,
        snapshot.offsetAt(buffer.clipPosition(item.range.end)) - startOffset,
      );
    plans.push({
      range,
      position,
      original,
      ending,
      prefix,
      selected,
      folds,
      offsets,
    });
  }
  if (
    !plans.some(
      (plan) =>
        plan.original.length > 1024 * 1024 && needsNormalization(plan.original, plan.ending),
    )
  )
    return null;
  const current = editor.captureTextMutationGuard(options);
  const expectedRevision = buffer.getTextRevision();
  const mode = buffer.getLanguageMode();
  const preferred = buffer.getPreferredLineEnding();
  const check = () => {
    if (
      !current() ||
      options.signal?.aborted ||
      buffer.getLanguageMode() !== mode ||
      buffer.getPreferredLineEnding() !== preferred
    )
      throw Object.assign(new Error("Line duplication cancelled"), { name: "AbortError" });
  };
  return (async () => {
    for (const plan of plans) {
      check();
      const anchors = plan.offsets.map((offset) =>
        Math.max(0, Math.min(plan.original.length, offset)),
      );
      const normalized = await normalize(plan.original, plan.ending, anchors, check);
      plan.normalized = normalized;
      plan.text = plan.prefix ? normalized.source.replace(0, 0, plan.prefix) : normalized.source;
    }
    check();
    let insertedUnits = 0;
    const edits = plans
      .slice()
      .reverse()
      .map((plan) => {
        plan.finalStart = snapshot.offsetAt(plan.position) + insertedUnits;
        insertedUnits += plan.text.length;
        return { range: [plan.position, plan.position], text: plan.text };
      });
    return buffer.applyTextEdits(edits, {
      expectedRevision,
      signal: options.signal,
      isCurrent: () => {
        check();
        return true;
      },
      didCommit() {
        const after = buffer.getTextSnapshot();
        for (const plan of plans) {
          const point = (index) =>
            after.positionAt(plan.finalStart + plan.normalized.offsets[index] + plan.prefix.length);
          let anchor = 0;
          for (const item of plan.selected) {
            item.selection.setBufferRange(new Range(point(anchor++), point(anchor++)), {
              reversed: item.reversed,
              autoscroll: false,
            });
          }
          for (let index = 0; index < plan.folds.length; index++) {
            const range = new Range(point(anchor), point(anchor + 1));
            anchor += 2;
            editor.displayLayer.foldBufferRange(range);
          }
        }
        editor.getLastSelection().autoscroll();
      },
    });
  })();
}

// Distinct single-line cursors need no temporary selection expansion.
// The transfer captures each original row before any copies are inserted.
function duplicateCursorRows(editor, selections) {
  const { buffer } = editor;
  if (
    selections.length < MIN_BATCHED_MOVES ||
    editor.isSoftWrapped() ||
    editor.displayLayer.foldsMarkerLayer.getMarkerCount() ||
    buffer.presentationTransfer
  )
    return false;
  const source = buffer.getTextSnapshot();
  const endings = source.getLineEndings();
  const preferred = buffer.getPreferredLineEnding();
  if (source.hasLoneCarriageReturn || endings.size !== 1 || (preferred && !endings.has(preferred)))
    return false;
  const copies = [];
  let previous = -1;
  for (const selection of selections) {
    const range = selection.getBufferRange();
    const row = range.start.row;
    if (!range.isEmpty() || row <= previous || row >= buffer.getLastRow()) return false;
    const start = source.lineStart(row);
    const end = source.lineStart(row + 1);
    // Keep unusually long lines on the snapshot-backed insertion path.
    if (end - start > MAX_EDIT_COMPARISON_STRING_UNITS) return false;
    copies.push({
      range,
      start: new Point(row, 0),
      end: new Point(row + 1, 0),
      text: source.subtext(start, end),
    });
    previous = row;
  }

  const transfers = copies.map(({ start, end }, i) => ({
    start,
    end,
    target: end.translate([i, 0]),
    copy: true,
  }));
  buffer.assertCanEdit();
  buffer.transact({ textTransfers: transfers }, () => {
    if (tryApplyLineCopies(buffer, copies)) return;
    for (let i = copies.length - 1; i >= 0; i--) buffer.insert(copies[i].end, copies[i].text);
  });
  for (let i = selections.length - 1; i >= 0; i--) {
    selections[i].setBufferRange(copies[i].range.translate([i + 1, 0]), { autoscroll: false });
  }
  editor.getLastSelection().autoscroll();
  return true;
}

function duplicateLines(editor, options = {}) {
  if (!editor.ensureWritable("duplicateLines", options)) return;
  const prepared = duplicateWithNormalization(editor, options);
  if (prepared) return prepared;
  editor.transact(() => {
    const selections = editor.getSelectionsOrderedByBufferPosition();
    if (duplicateCursorRows(editor, selections)) return;
    const previousSelectionRanges = [];

    let i = selections.length - 1;
    while (i >= 0) {
      const j = i;
      previousSelectionRanges[i] = selections[i].getBufferRange();
      if (selections[i].isEmpty()) {
        const { start } = selections[i].getScreenRange();
        selections[i].setScreenRange(
          [
            [start.row, 0],
            [start.row + 1, 0],
          ],
          {
            preserveFolds: true,
          },
        );
      }
      let [startRow, endRow] = selections[i].getBufferRowRange();
      endRow++;
      while (i > 0) {
        const [previousSelectionStartRow, previousSelectionEndRow] =
          selections[i - 1].getBufferRowRange();
        if (previousSelectionEndRow === startRow) {
          startRow = previousSelectionStartRow;
          previousSelectionRanges[i - 1] = selections[i - 1].getBufferRange();
          i--;
        } else {
          break;
        }
      }

      const intersectingFolds = editor.displayLayer.foldsIntersectingBufferRange([
        [startRow, 0],
        [endRow, 0],
      ]);
      const sourceRange = editor.buffer.clipRange([
        [startRow, 0],
        [endRow, 0],
      ]);
      let textToDuplicate = editor.buffer.getTextSnapshotInRange(sourceRange);
      const appendNewline = endRow > editor.getLastBufferRow();
      if (appendNewline) textToDuplicate = textToDuplicate.replace(0, 0, "\n");
      const transfer = {
        start: sourceRange.start,
        end: sourceRange.end,
        target: sourceRange.end,
        copy: true,
      };
      editor.buffer.transact({ textTransfers: [transfer] }, () => {
        const insertedRange = editor.buffer.insert([endRow, 0], textToDuplicate);
        transfer.target = appendNewline
          ? insertedRange.start.traverse([1, 0])
          : insertedRange.start;
      });

      const insertedRowCount = endRow - startRow;

      for (let k = i; k <= j; k++) {
        selections[k].setBufferRange(previousSelectionRanges[k].translate([insertedRowCount, 0]));
      }

      for (const fold of intersectingFolds) {
        const foldRange = editor.displayLayer.bufferRangeForFold(fold);
        editor.displayLayer.foldBufferRange(foldRange.translate([insertedRowCount, 0]));
      }

      i--;
    }
  });
}

module.exports = { duplicateLines, duplicateWithNormalization, normalize };
