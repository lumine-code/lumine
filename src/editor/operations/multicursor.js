const Point = require("../../text/point");
const Range = require("../../text/range");
const projectPosition = require("../../buffer/edits/buffer-position-after-change");

// This matches TextBuffer's minimum batch size. Build the complete plan
// before touching any selection so unsupported cases can run normally.
const MIN_EDITS = 64;

function deletionRange(editor, selection, range, step) {
  if (!range.isEmpty()) return range;
  const { row, column } = selection.cursor.getScreenPosition();
  // Crossing a visual line boundary can join lines or traverse a fold.
  if (step < 0 ? column === 0 : column >= editor.lineLengthForScreenRow(row)) return null;
  const target = editor.bufferPositionForScreenPosition([row, column + step], {
    clipDirection: step < 0 ? "backward" : "forward",
  });
  return new Range(range.start, target);
}

// Independent rows keep the same coordinates after every other edit. In
// particular, no earlier insertion can change the next cursor's indentation,
// character boundary, or the range delivered to an insertion observer.
function planEdits(editor, selections, { text, metadata, step, options }) {
  if (options.select || options.undo === "skip") return null;
  const mode = editor.getBuffer().getLanguageMode();
  const perSelection = metadata?.selections?.length === selections.length;
  const edits = [];
  let previousRow = -1;
  for (const selection of selections) {
    let range = selection.getBufferRange();
    let replacement = "";
    if (step) {
      range = deletionRange(editor, selection, range, step);
      if (!range || range.isEmpty()) return null;
    } else {
      const item = perSelection ? metadata.selections[edits.length] : metadata;
      if (item?.fullLine) return null;
      replacement = perSelection ? item.text : text;
      if (typeof replacement !== "string" || /[\r\n]/.test(replacement)) return null;
      if (
        options.autoDecreaseIndent &&
        mode.suggestedIndentForEditedBufferRow &&
        /\S/.test(replacement)
      )
        return null;
    }
    if (range.start.row !== range.end.row || previousRow >= range.start.row) return null;
    previousRow = range.start.row;
    edits.push({
      range,
      text: replacement,
      generation: selection.marker.bufferMarker.positionGeneration,
    });
  }
  return edits;
}

// A hook may edit the buffer again before the next insertion is published.
// Keep a single transaction tracker. Its immutable snapshots also survive
// rollback of nested edits. The common path does no extra position mapping.
function projectInsertions(ranges, change, projectionEdits) {
  return ranges.map((range) => {
    const start = projectPosition(range.start, change, projectionEdits);
    const end = range.isEmpty()
      ? start
      : projectPosition(range.end, change, projectionEdits, false);
    return new Range(start, Point.fromObject(end).compare(start) < 0 ? start : end);
  });
}

function applyEdits(editor, selections, edits, { step, options }, expectedRevision) {
  const buffer = editor.getBuffer();
  // Apply the revision-bound plan before clearing tails. Clearing even one
  // selection may run user callbacks that move all subsequent ranges.
  buffer.applySelectionEdits(edits, expectedRevision);
  const result = edits.map(({ range: { start }, text }) =>
    step ? undefined : new Range(start, new Point(start.row, start.column + text.length)),
  );
  const tracker = !step && buffer.trackTransactionPosition(result, projectInsertions);
  try {
    for (let i = 0; i < selections.length; i++) {
      const selection = selections[i];
      if (
        selection.destroyed ||
        selection.marker.bufferMarker.positionGeneration !== edits[i].generation
      )
        continue;
      selection.clear({ autoscroll: false, toEnd: true });
      if (step) selection.cursor.goalColumn = null;
    }
    if (options.autoscroll !== false && editor.isAlive())
      editor.getLastCursor().autoscroll({ mode: options.mode });
    if (!step) {
      for (let i = 0; i < edits.length; i++) {
        const event = { text: edits[i].text, range: tracker.position[i] };
        editor.emitWillPublishTextInsertion(event);
        event.range = tracker.position[i];
        editor.emitter.emit("did-insert-text", event);
      }
      return tracker.position;
    }
    return result;
  } finally {
    if (tracker) tracker.dispose();
  }
}

module.exports = function mutateSelections(editor, fn, groupingInterval = 0, operation) {
  return editor.transact(groupingInterval, () =>
    editor.mergeIntersectingSelections(() => {
      // Capture the only target before callbacks can add another cursor.
      if (editor.selections.length === 1) return [fn(editor.selections[0], 0)];
      const selections = editor.getSelectionsOrderedByBufferPosition();
      if (selections.length >= MIN_EDITS && operation) {
        const revision = editor.getBuffer().getTextRevision();
        const edits = planEdits(editor, selections, operation);
        if (edits) return applyEdits(editor, selections, edits, operation, revision);
      }
      const mutate = () => selections.map((selection, index) => fn(selection, index));
      return selections.length >= MIN_EDITS
        ? editor.getBuffer().batchMarkerHistory(mutate)
        : mutate();
    }),
  );
};
