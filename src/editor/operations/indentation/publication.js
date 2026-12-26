"use strict";

const { TextChangeMap } = require("../../../text/model/text-model");

function restoreFolds(editor, folds) {
  const desired = new Map(folds.map((range) => [range.toString(), range]));
  for (const marker of editor.displayLayer.foldsMarkerLayer.getMarkers()) {
    const key = marker.getRange().toString();
    if (desired.has(key)) desired.delete(key);
    else marker.destroy();
  }
  for (const range of desired.values()) editor.foldBufferRange(range);
}

// Record the live owner of every surviving selection before replacing the
// source. All ranges, folds and insertion notifications refer to the final draft.
function collectPublication(editor, staged, data, request, plan) {
  const { selections } = request;
  const { owners, records, mutation, pasteOperations, draft, checkpoint } = plan;
  staged.suppressSelectionMerging = false;
  staged.mergeIntersectingSelections(() => {});
  const survivingOwners = new Set();
  const finalSelections = staged.getSelections().map((selection) => {
    const owner = owners.get(selection);
    if (!owner) throw new Error("Prepared indentation created an unowned selection");
    survivingOwners.add(owner);
    return { owner, range: selection.getBufferRange(), reversed: selection.isReversed() };
  });
  const finalSource = draft.getTextSnapshot();
  const events = records.map(({ marker, text }) => {
    const range = marker.getBufferRange();
    if (mutation) return { text, range };
    return pasteOperations.insertedSourceEvent(
      finalSource.subtext(finalSource.offsetAt(range.start), finalSource.offsetAt(range.end)),
      range,
    );
  });
  const changes = draft.historyProvider.getChangesSinceCheckpoint(checkpoint);
  const coordinateMap = changes.coordinateMap ?? TextChangeMap.fromChanges(changes);
  const folds =
    data.move || mutation
      ? staged.displayLayer.foldsMarkerLayer.getMarkers().map((m) => m.getRange())
      : null;
  const restoreSelections = () => {
    editor.avoidMergingSelections(() => {
      if (folds) restoreFolds(editor, folds);
      for (const { owner, range, reversed } of finalSelections)
        owner.setBufferRange(range, {
          reversed,
          autoscroll: false,
          preserveFolds: Boolean(data.move || mutation),
        });
      for (const { selection } of selections)
        if (!survivingOwners.has(selection)) selection.destroy();
    });
    editor.mergeIntersectingSelections(() => {});
  };
  return { changes, coordinateMap, finalSource, events, restoreSelections };
}

function reportInsertions(editor, options, mutation, events, failure) {
  for (const event of events) {
    try {
      editor.emitter.emit("did-insert-text", event);
    } catch (error) {
      failure ??= Object.assign(error, { committed: true });
    }
  }
  if (options.autoscroll !== false) editor.getLastSelection()?.autoscroll({ mode: options.mode });
  if (failure) throw failure;
  if (mutation) return events.length ? events.map((event) => event.range) : mutation.result;
}

module.exports = { collectPublication, reportInsertions };
