const { TextPatch, PieceTree } = require("../../text/model/text-model");
const Point = require("../../text/point");
const Range = require("../../text/range");
const NullLanguageMode = require("../../syntax/null-language-mode");
const { patchFromChanges } = require("../text-changes");

const LARGE_SPARSE_DISPLAY_ROW_SPAN = 32768;
const MIN_UNCHANGED_DISPLAY_ROWS_PER_CHANGED_ROW = 16;
const MIN_TRACKERS_FOR_EDIT_INDEX = 8;
const MIN_INDEPENDENT_EDITS = 64;
const MAX_EDIT_COMPARISON_STRING_UNITS = 8192;

function textExtent(text) {
  if (text instanceof PieceTree) return Point.fromObject(text.positionAt(text.length));
  let row = 0,
    last = -1;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) {
    row++;
    last = index;
  }
  return new Point(row, text.length - last - 1);
}

function planIndependentEdits(owner, edits, validated, reverseDiff) {
  // Check the materialization budget below using the same physical
  // offsets that the storage batch will consume.
  const source = owner.getTextSnapshot();
  const changes = [];
  const canonicalChanges = [];
  const storageEdits = [];
  let previousRange = null;
  let previousNewEnd = Point.ZERO;
  let previousOutputLastUnit = NaN;
  let offset = 0;
  let endIndex = 0;
  let firstIndex;
  let affectedRows = 0;
  for (const planned of edits) {
    const { range, text } = planned;
    const oldRange = validated ? range : owner.clipRange(range);
    if (
      typeof text !== "string" ||
      !Number.isInteger(oldRange.start.row) ||
      !Number.isInteger(oldRange.start.column) ||
      !Number.isInteger(oldRange.end.column) ||
      !Number.isInteger(oldRange.end.row) ||
      !oldRange.isEqual(range) ||
      (previousRange &&
        (previousRange.end.compare(oldRange.start) > 0 ||
          previousRange.start.compare(oldRange.start) >= 0))
    )
      return null;
    const index = source.lineStart(oldRange.start.row) + oldRange.start.column;
    const oldEndIndex =
      oldRange.start.row === oldRange.end.row
        ? index + oldRange.end.column - oldRange.start.column
        : owner.characterIndexForPosition(oldRange.end);
    if (oldEndIndex - index > 1024 * 1024) return null;
    const oldText = oldEndIndex === index ? "" : source.slice(index, oldEndIndex);
    if (Object.hasOwn(planned, "oldText") && planned.oldText !== oldText) return null;
    const leftUnit =
      previousRange && index === endIndex ? previousOutputLastUnit : source.charCodeAt(index - 1);
    // Scalar storage expands edits that split or create CRLF. Keep those
    // boundary-affinity semantics by retaining scalar application at seams.
    if (
      (leftUnit === 13 &&
        (source.charCodeAt(index) === 10 ||
          text.charCodeAt(0) === 10 ||
          (!text.length && source.charCodeAt(oldEndIndex) === 10))) ||
      (text.charCodeAt(text.length - 1) === 13 && source.charCodeAt(oldEndIndex) === 10)
    )
      return null;
    if (changes.length === 0) firstIndex = index;
    storageEdits.push({ start: index, end: oldEndIndex, text });
    endIndex = oldEndIndex;
    const sameRowCoordinates =
      !previousRange ||
      (previousRange.end.row === previousNewEnd.row && oldRange.start.row > previousRange.end.row);
    const newStart = sameRowCoordinates
      ? oldRange.start.copy()
      : previousNewEnd.traverse(oldRange.start.traversalFrom(previousRange.end));
    const newExtent = textExtent(text);
    const newEnd = newStart.traverse(newExtent);
    affectedRows += Math.max(oldRange.end.row - oldRange.start.row, newExtent.row) + 1;
    // Diffs publish right to left, before any preceding splice shifts
    // these offsets. Independent range edits publish left to right.
    const shift = reverseDiff ? 0 : offset;
    const change = {
      oldStart: newStart,
      oldEnd: oldRange.isEmpty() ? newStart : newStart.traverse(oldRange.getExtent()),
      newStart,
      newEnd,
      oldText,
      newText: text,
      startIndex: index + shift,
      oldEndIndex: oldEndIndex + shift,
      newEndIndex: index + shift + text.length,
    };
    if (reverseDiff) {
      const original = reverseDiff[changes.length];
      change.oldTextSource = original.oldTextSource;
      change.newTextSource = original.newTextSource;
    }
    canonicalChanges.push(
      sameRowCoordinates
        ? change
        : {
            oldStart: oldRange.start,
            oldEnd: oldRange.end,
            newStart,
            newEnd,
            oldText,
            newText: text,
          },
    );
    changes.push(change);
    offset += text.length - oldText.length;
    previousRange = oldRange;
    previousNewEnd = newEnd;
    previousOutputLastUnit = text.length ? text.charCodeAt(text.length - 1) : leftUnit;
  }

  // A single display change invalidates every row between the first and last
  // edit. For large sparse batches that rescans mostly unchanged geometry;
  // the existing scalar path keeps those local display updates independent.
  // Count inserted rows too, so large replacements retain storage batching.
  const oldRowSpan = canonicalChanges.at(-1).oldEnd.row - canonicalChanges[0].oldStart.row + 1;
  if (
    oldRowSpan >= LARGE_SPARSE_DISPLAY_ROW_SPAN &&
    oldRowSpan - affectedRows > MIN_UNCHANGED_DISPLAY_ROWS_PER_CHANGED_ROW * affectedRows &&
    Object.keys(owner.displayLayers).length > 0
  )
    return null;

  return { source, changes, canonicalChanges, storageEdits, firstIndex, endIndex, offset };
}

// Disjoint, short edits on separate rows preserve every other row's
// coordinates. Keep large payloads and shared rows on the ordinary path
// when a custom tracker needs to inspect a splice.
function isColumnOfEdits(edits) {
  let previousRow = -1;
  for (const { range, text } of edits) {
    if (
      !Number.isInteger(range.start?.row) ||
      range.start.row <= previousRow ||
      range.start.row !== range.end?.row ||
      range.end.column - range.start.column > MAX_EDIT_COMPARISON_STRING_UNITS ||
      typeof text !== "string" ||
      text.length > MAX_EDIT_COMPARISON_STRING_UNITS ||
      /[\r\n]/.test(text)
    )
      return false;
    previousRow = range.start.row;
  }
  return true;
}

function tryApplyIndependentEdits(
  owner,
  edits,
  recordHistory,
  origin,
  {
    validated,
    selectionEdit,
    preparedDiff,
    reverseDiff = preparedDiff?.changes,
    orderedSplices,
    replayMap,
    minimum = MIN_INDEPENDENT_EDITS,
  } = {},
) {
  if (owner.presentationTransfer && (!orderedSplices || replayMap)) return false;
  const preserveOrder = reverseDiff || orderedSplices;
  const forward = !preserveOrder && (validated || origin === "undo" || origin === "redo");
  let needsBatchMode = Boolean(preserveOrder);
  let columnEdits;
  const requiresIntermediateText = (range) => {
    if (preserveOrder && owner.transactionPositions?.size) return true;
    for (const layer of Object.values(owner.markerLayers)) {
      if ((!layer.trackRanges && !layer.destroyInvalidatedMarkers) || !layer.getMarkerCount())
        continue;
      // Only a forward range plan and its history share the scalar splice
      // order. A layer strictly before it stays put. One strictly after it
      // shifts with every remaining edit, so neither can touch a splice.
      if (!forward || owner.transactionPositions?.size) return true;
      const start = range?.start ?? Range.fromObject(edits[0].range).start;
      const end = range?.end ?? Range.fromObject(edits.at(-1).range).end;
      if (layer.index.boundsIntersect(start, end)) {
        // These trackers receive every ordered splice. No callbacks that
        // depend on intermediate buffer states or marker destruction can
        // participate in this path.
        if (layer.destroyInvalidatedMarkers || layer.changeOnlyTracker !== layer.trackRanges)
          return true;
        columnEdits ??= isColumnOfEdits(edits);
        if (!columnEdits) return true;
      }
      needsBatchMode = true;
    }
    return false;
  };
  if ((edits.length < minimum && !orderedSplices) || requiresIntermediateText()) return false;

  const plan = planIndependentEdits(owner, edits, validated, reverseDiff);
  if (!plan) return false;
  const { source, changes, canonicalChanges, storageEdits, firstIndex, endIndex, offset } = plan;
  const range = new Range(canonicalChanges[0].oldStart, canonicalChanges.at(-1).oldEnd);
  owner.emitWillChangeEvent();
  if (requiresIntermediateText(range)) return false;
  // The parser receives the original splices. A single storage replacement
  // may stand for several ordered edits at the same line boundary.
  const published = orderedSplices ? orderedSplices(plan) : changes;
  const batchLanguageMode =
    typeof owner.languageMode.bufferDidChangeBatch === "function" &&
    owner.languageMode.canBatchTextChanges?.(
      published.length,
      Boolean(orderedSplices),
      selectionEdit === true && forward && (columnEdits ?? isColumnOfEdits(edits)),
    )
      ? owner.languageMode
      : null;
  const scalarMode =
    !batchLanguageMode &&
    owner.languageMode.bufferDidChange !== NullLanguageMode.prototype.bufferDidChange;
  if (needsBatchMode && scalarMode) return false;
  // A column of literal insertions has identical buffer and draft
  // coordinates. Share its validated row plan with the text store.
  const column = changes.every(
    (change, i) =>
      change.oldText === "" &&
      change.newText.length > 0 &&
      change.newText === changes[0].newText &&
      change.oldStart.row === change.newEnd.row &&
      (!i || changes[i - 1].oldStart.row < change.oldStart.row),
  );
  if (reverseDiff && owner.getTextSnapshot() !== source)
    throw Object.assign(new Error("Planned edits no longer match the buffer revision"), {
      code: "ERR_STALE_EDIT",
    });
  const mirror =
    reverseDiff === edits &&
    !preparedDiff &&
    !recordHistory &&
    changes.every(
      (change, i) =>
        change.oldEnd.row === change.newEnd.row &&
        (!i || changes[i - 1].oldEnd.row < change.oldStart.row) &&
        change.oldText !== change.newText,
    );
  if (mirror) {
    // The mirror already owns immutable fragments for the applied journal.
    // Reuse the inserted pieces when building the storage root.
    for (let i = 0; i < changes.length; i++) storageEdits[i].text = changes[i].newTextSource;
  }
  const edit = owner.buffer.prepareEdits(
    storageEdits,
    column ? changes : null,
    preparedDiff,
    mirror ? changes : undefined,
  );
  const wasApplying = owner.applyingEdit;
  try {
    owner.applyingEdit = true;
    const displayChange = {
      oldRange: range,
      newRange: new Range(range.start, changes.at(-1).newEnd),
      preservesBufferRows: changes.every((change) => change.oldEnd.row === change.newEnd.row),
      startIndex: firstIndex,
      oldEndIndex: endIndex,
      newEndIndex: endIndex + offset,
      get oldText() {
        return source.slice(firstIndex, endIndex);
      },
      get newText() {
        return edit.snapshot.slice(firstIndex, endIndex + offset);
      },
      origin,
    };
    owner.prepareDisplayLayersForChange(displayChange, edit.snapshot);
    // Language and display preparation can install or move observers.
    if (requiresIntermediateText(range) || (needsBatchMode && scalarMode)) return false;
    const patch = recordHistory
      ? (edit.historyPatch ??
        TextPatch.fromIndependentChanges(canonicalChanges) ??
        patchFromChanges(changes))
      : null;
    edit.commit();
    const projectionEdits =
      owner.transactionPositions?.size >= MIN_TRACKERS_FOR_EDIT_INDEX
        ? require("./buffer-position-after-change").indexIndependentEdits(canonicalChanges)
        : changes;
    owner.updateTransactionPositions(displayChange, projectionEdits);
    owner.cachedText = null;
    if (recordHistory) owner.historyProvider.pushPatch(patch);
    const updateErrors = publishSplices(owner, published, batchLanguageMode, displayChange, {
      reverseDiff,
      origin,
      selectionEdit,
      replayMap,
    });
    // Text already committed in full. Finish recording and delivering its
    // splices before surfacing an observer error so rollback can invert the
    // same complete batch rather than an unreported suffix.
    try {
      owner.updateDisplayLayersForChange(displayChange, projectionEdits);
    } catch (error) {
      updateErrors.push(error);
    }
    if (updateErrors.length) throw updateErrors[0];
    return true;
  } finally {
    edit.dispose();
    owner.applyingEdit = wasApplying;
  }
}

function publishSplices(
  owner,
  changes,
  batchLanguageMode,
  displayChange,
  { reverseDiff, origin, selectionEdit, replayMap },
) {
  const updateErrors = [];
  const historyLayers = Object.values(owner.markerLayers);
  // One edit per row only moves local markers. Keep incremental history
  // updates there, even when the text itself is applied in a single batch.
  // Shared rows and line shifts can move the same marker many times.
  const deferColumns = changes.some(
    ({ oldStart, oldEnd, newEnd }, index) =>
      oldStart.row !== oldEnd.row ||
      oldStart.row !== newEnd.row ||
      (index > 0 && oldStart.row === changes[index - 1].oldEnd.row),
  );
  // Only a batch-aware language mode can wait for all point updates.
  // Other modes may inspect the intermediate markers on each splice.
  let scalarLayers;
  if (!deferColumns && batchLanguageMode) {
    scalarLayers = [];
    for (const layer of historyLayers) {
      if (!layer.getMarkerCount() || layer.spliceSelectionRows(changes))
        owner.markerLayersWithPendingUpdateEvents.add(layer);
      else scalarLayers.push(layer);
    }
  }
  const syntaxEvents = batchLanguageMode ? [] : null;
  for (const layer of historyLayers) layer.beginHistoryBatch(deferColumns);
  try {
    for (let i = 0; i < changes.length; i++) {
      const change = changes[reverseDiff ? changes.length - 1 - i : i];
      owner._textRevision++;
      const transfer = owner.presentationTransfer;
      if (transfer) transfer.changes.push(change);
      const event =
        reverseDiff || transfer || replayMap
          ? owner.changeEventForPreparedEdit(change, origin, {
              // Only the independent diff planner has read both small strings.
              // Replay and presentation transfers can still carry large slices.
              hasMaterializedText: Boolean(reverseDiff && !transfer && !replayMap),
              skipPresentation: !!transfer || (!!replayMap && i !== changes.length - 1),
              coordinateMap: i === changes.length - 1 ? replayMap : undefined,
            })
          : Object.freeze({
              oldRange: new Range(change.oldStart, change.oldEnd).freeze(),
              newRange: new Range(change.newStart, change.newEnd).freeze(),
              oldText: change.oldText,
              newText: change.newText,
              startIndex: change.startIndex,
              oldEndIndex: change.oldEndIndex,
              newEndIndex: change.newEndIndex,
              origin,
            });
      const { oldRange, newRange } = event;
      owner.changesSinceLastDidChangeTextEvent.push(change);
      owner.changesSinceLastStoppedChangingEvent.push(change);
      owner.changeOriginsSinceLastDidChangeTextEvent.add(origin);
      owner.recordAppliedChange(event);
      syntaxEvents?.push(event);
      if (scalarLayers?.length === 0) continue;
      const oldExtent = oldRange.getExtent();
      const newExtent = newRange.getExtent();
      for (const layer of scalarLayers ?? Object.values(owner.markerLayers)) {
        try {
          layer.splice(oldRange.start, oldExtent, newExtent, change.newText);
        } catch (error) {
          updateErrors.push(error);
        }
        owner.markerLayersWithPendingUpdateEvents.add(layer);
      }
      try {
        if (!batchLanguageMode && (!oldRange.isEmpty() || !newRange.isEmpty()))
          owner.languageMode.bufferDidChange(event);
      } catch (error) {
        updateErrors.push(error);
      }
    }
  } finally {
    for (const layer of historyLayers) layer.endHistoryBatch(deferColumns);
  }
  if (batchLanguageMode) {
    try {
      batchLanguageMode.bufferDidChangeBatch(displayChange, changes.length, syntaxEvents, {
        selectionEdit,
      });
    } catch (error) {
      updateErrors.push(error);
    }
  }
  return updateErrors;
}

module.exports = {
  MAX_EDIT_COMPARISON_STRING_UNITS,
  MIN_INDEPENDENT_EDITS,
  textExtent,
  tryApplyIndependentEdits,
};
