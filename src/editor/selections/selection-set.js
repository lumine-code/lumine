"use strict";

const completeCleanup = require("../../base/complete-cleanup");
const Range = require("../../text/range");
const Cursor = require("./cursor");
const Selection = require("./selection");
const mergeRanges = require("./selection-merge");

// Drops the `doomed` members from `array` in place, keeping the survivors in
// order. In place is the requirement rather than the optimization: packages
// read `selections` and `cursors` directly and keep the array they were handed,
// so these two may be emptied and refilled but never replaced.
function compactInPlace(array, doomed) {
  let write = 0;
  for (let read = 0; read < array.length; read++) {
    const element = array[read];
    if (!doomed.has(element)) array[write++] = element;
  }
  array.length = write;
}

// A split owns one set of paired cursors and selections. Keep the two arrays
// stable for their consumers, including during reentrant marker notifications.
module.exports = class SelectionSet {
  constructor(editor) {
    this.editor = editor;
    this.cursors = [];
    this.cursorsByMarkerId = new Map();
    this.selections = [];
    this.selectionListGeneration = 0;
    this.intent = 0;
    this.batchedSelectionRemovals = null;
    this.suppressSelectionMerging = false;
  }

  // Keep the draft's one-to-one mapping to the live selections through
  // indentation. Only merge once their final ranges are known.
  deferDraftMerges() {
    this.suppressSelectionMerging = true;
  }

  finalizeDraft() {
    this.suppressSelectionMerging = false;
    this.mergeSelections(false);
  }

  batchSelectionChanges(fn) {
    if (this.selectionBatch) return fn();
    this.selectionBatch = true;
    try {
      return fn();
    } finally {
      this.selectionBatch = false;
      const change = this.pendingSelectionChange;
      this.pendingSelectionChange = null;
      if (change && this.editor.isAlive())
        this.editor.emitter.emit("did-change-selection-set", change);
    }
  }

  selectionSetChanged(textChanged = false, rangesChanged = true) {
    if (!this.editor.emitter.listenerCountForEventName("did-change-selection-set")) return;
    const change = this.pendingSelectionChange ?? { textChanged: true, rangesChanged: false };
    change.textChanged &&= textChanged;
    change.rangesChanged ||= rangesChanged;
    if (this.selectionBatch) this.pendingSelectionChange = change;
    else this.editor.emitter.emit("did-change-selection-set", change);
  }

  hasSelectionScreenObservers() {
    return (
      this.editor.emitter.listenerCountForEventName("did-change-cursor-position") > 0 ||
      this.editor.emitter.listenerCountForEventName("did-change-selection-range") > 0
    );
  }

  prepareSelectionScreenObservation() {
    if (this.hasSelectionScreenObservers()) return;
    for (const selection of this.selections) selection.marker.refreshScreenChangeSnapshot();
  }

  cursorsForScreenRowRange(startScreenRow, endScreenRow) {
    const cursors = [];
    for (let marker of this.editor.selectionsMarkerLayer.findMarkers({
      intersectsScreenRowRange: [startScreenRow, endScreenRow],
    })) {
      const cursor = this.cursorsByMarkerId.get(marker.id);
      if (cursor) cursors.push(cursor);
    }
    return cursors;
  }

  // Add a cursor based on the given {@link DisplayMarker}.
  addCursor(marker) {
    const cursor = new Cursor({
      editor: this.editor,
      marker,
    });
    this.cursors.push(cursor);
    this.cursorsByMarkerId.set(marker.id, cursor);
    return cursor;
  }

  // Merge cursors that have the same screen position
  mergeCursors() {
    const positions = {};
    const doomed = [];
    for (let cursor of this.editor.getCursors()) {
      const position = cursor.getBufferPosition().toString();
      if (Object.hasOwn(positions, position)) {
        // A cursor and its selection share one marker, so destroying either
        // destroys both; the selection is the handle the batch takes.
        doomed.push(cursor.selection);
      } else {
        positions[position] = true;
      }
    }
    this.editor.destroySelections(doomed);
  }

  hasDistinctPointSelections() {
    const layer = this.editor.selectionsMarkerLayer.bufferMarkerLayer;
    return (
      !this.editor.buffer.atomicEditContext &&
      this.selections.length > 0 &&
      layer.index.hasDistinctPointRows &&
      layer.getMarkerCount() === this.selections.length
    );
  }

  // The caller has just captured the current selections. Keep the last
  // comparison only until one of its inputs changes.
  cacheSelectionCheck(compare) {
    const layer = this.editor.selectionsMarkerLayer;
    const bufferLayer = layer.bufferMarkerLayer;
    // List edits, individual marker moves and document splices have independent
    // lifetimes. Compare actual values again only when one of them changes.
    let list = this.selectionListGeneration;
    let moves = bufferLayer.markerPositionGeneration;
    let splices = layer.bufferMarkerPositionsDirty ? -1 : layer.bufferMarkerPositionGeneration;
    let matches = true;
    return () => {
      if (this.editor.isDestroyed()) return false;
      if (
        list !== this.selectionListGeneration ||
        moves !== bufferLayer.markerPositionGeneration ||
        splices !== layer.bufferMarkerPositionGeneration ||
        layer.bufferMarkerPositionsDirty
      ) {
        list = this.selectionListGeneration;
        moves = bufferLayer.markerPositionGeneration;
        splices = layer.bufferMarkerPositionsDirty ? -1 : layer.bufferMarkerPositionGeneration;
        matches = compare();
      }
      return matches;
    };
  }

  // Prepared edits also own the actual selection objects they will mutate.
  matchesSelectionState(records) {
    if (this.editor.isDestroyed() || this.selections.length !== records.length) return false;
    for (let i = 0; i < records.length; i++) {
      const { selection, range, reversed } = records[i];
      if (
        selection !== this.selections[i] ||
        selection.destroyed ||
        selection.isReversed() !== reversed ||
        !selection.marker.matchesBufferRange(range)
      )
        return false;
    }
    return true;
  }

  selectionIntersectsBufferRange(bufferRange, forMerge, includePreview) {
    const range = Range.fromObject(bufferRange);
    const excludeEnds = forMerge && !range.isEmpty();
    if (includePreview && this.editor.getSelectionPreviewRows())
      return this.editor.columnSelection.intersectsBufferRange(range, excludeEnds);
    this.createLastSelectionIfNeeded();
    const intersects = (selection) =>
      selection.getBufferRange().intersectsWith(range, excludeEnds && !selection.isEmpty());
    // Narrow the candidates through the marker index for large selections.
    // During atomic publication the marker and selection lists may differ.
    if (this.selections.length < 16 || this.editor.buffer.atomicEditContext)
      return this.selections.some(intersects);
    for (const marker of this.editor.selectionsMarkerLayer.findMarkers({
      intersectsBufferRange: range,
    })) {
      const selection = this.cursorsByMarkerId.get(marker.id)?.selection;
      if (selection && intersects(selection)) return true;
    }
    return false;
  }

  destroySelections(selections) {
    // One selection is the overwhelmingly common case and the prologue would be
    // pure overhead. A destroyed editor never reaches `removeSelection` at all,
    // so its lists must not be compacted behind its back, and a nested call is
    // already covered by the batch that is running.
    if (selections.length < 2 || this.editor.isDestroyed() || this.batchedSelectionRemovals) {
      for (const selection of selections) selection.destroy();
      return;
    }

    const doomed = [];
    const doomedSelections = new Set();
    const doomedCursors = new Set();
    for (const selection of selections) {
      if (selection.destroyed || doomedSelections.has(selection)) continue;
      doomed.push(selection);
      doomedSelections.add(selection);
      doomedCursors.add(selection.cursor);
      this.cursorsByMarkerId.delete(selection.cursor.marker.id);
    }
    if (doomed.length === 0) return;

    // Compacted before the first marker is destroyed, so that every callback
    // the destruction fires sees the lists it would have seen after the last
    // individual removal: survivors only, and every one of them still alive.
    // Packages do read these lists from inside a removal handler and go on to
    // decorate what they find there, and a destroyed marker cannot be
    // decorated. `doomed` is a separate array because compacting empties the
    // caller's when it passed the live list itself.
    compactInPlace(this.cursors, doomedCursors);
    compactInPlace(this.selections, doomedSelections);
    this.selectionListGeneration++;

    this.editor.batchDecorations(() => {
      this.batchedSelectionRemovals = doomedSelections;
      try {
        completeCleanup(
          doomed.map((selection) => () => selection.destroy()),
          "Selection destruction failed",
        );
      } finally {
        this.batchedSelectionRemovals = null;
      }
    });
  }

  selectionsForScreenRows(startRow, endRow) {
    return this.editor
      .getSelections()
      .filter((selection) => selection.intersectsScreenRowRange(startRow, endRow));
  }

  // Runs the function with selection merging suppressed, and merges nothing
  // afterwards. This used to delegate to mergeSelections with a predicate that
  // always answered false -- which still sorted every selection by buffer
  // position on the way out, only to feed each neighbouring pair to a
  // predicate that cannot say yes. For a caller holding thousands of
  // selections, undo and redo among them, that sort was the whole cost of the
  // call.
  //
  // Two behaviors of the old sweep are deliberately kept. Reading the
  // selection list resurrected one when the function had destroyed them all,
  // so an editor never comes back from this with no selection; and a throwing
  // function skipped the sweep, so it skips the resurrection too.
  avoidMergingSelections(...args) {
    let fn = args.pop();
    if (typeof fn !== "function") fn = () => {};

    if (this.suppressSelectionMerging) return fn();

    return this.batchSelectionChanges(() => {
      this.suppressSelectionMerging = true;
      let result;
      try {
        result = fn();
      } finally {
        this.suppressSelectionMerging = false;
      }
      this.createLastSelectionIfNeeded();
      this.restoreSelectionCreationOrder();
      return result;
    });
  }

  // Marker IDs retain their creation order through undo/redo. A revived older
  // marker is appended by the layer's create event; restore its original place
  // before publishing the final selection state and active (last) cursor.
  restoreSelectionCreationOrder() {
    if (!this.selectionOrderNeedsRestore) return;
    this.selections.sort((a, b) => a.marker.id - b.marker.id);
    this.cursors.sort((a, b) => a.marker.id - b.marker.id);
    this.selectionListGeneration++;
    this.selectionOrderNeedsRestore = false;
  }

  mergeSelections(sameRows, options, fn) {
    if (typeof options === "function") {
      fn = options;
      options = undefined;
    }
    if (this.suppressSelectionMerging) return fn?.();
    return this.editor.batchDecorations(() => {
      // Restored on the way out however the callback leaves: a throw used to
      // strand the flag set, which silently disables merging for the rest of this
      // editor's life rather than failing where the fault is.
      this.suppressSelectionMerging = true;
      let result;
      try {
        result = fn?.();
      } finally {
        this.suppressSelectionMerging = false;
      }

      // Recheck after the mutation. An insertion listener may have created
      // overlapping selections even when the edit started with one cursor.
      if (this.selections.length === 1 || (!sameRows && this.hasDistinctPointSelections()))
        return result;
      let selections = this.editor.getSelectionsOrderedByBufferPosition();
      // Coordinated publication defers marker-destroy events. The marker layer
      // already excludes these markers while their view objects await cleanup.
      if (this.editor.buffer.atomicEditContext)
        selections = selections.filter((selection) => !selection.marker.isDestroyed());
      if (selections.length > 1) {
        const plan = selections.map((selection) => ({
          selection,
          range: selection.getBufferRange(),
        }));
        mergeRanges(plan, sameRows ? this.editor.displayLayer : null);
        const removed = [];
        for (const entry of plan) {
          if (entry.removed) {
            for (let request = this.selectionRequest; request; request = request.parent) {
              if (request.owner === entry.selection) request.owner = entry.mergedInto;
            }
            removed.push(entry.selection);
          } else if (entry.merged && !entry.selection.destroyed) {
            entry.selection.setBufferRange(entry.range, { autoscroll: false, ...options });
          }
        }
        // During atomic publication marker destruction is deferred. Its view
        // lists must stay intact until the destruction events arrive.
        if (this.editor.buffer.atomicEditContext) {
          for (const selection of removed) selection.destroy();
        } else if (removed.length) this.editor.destroySelections(removed);
      }

      return result;
    });
  }

  // Marker creation synchronously calls addSelection. A merge can destroy the
  // new marker before it returns, and observers can add more selections. Keep
  // the surviving owner of each in-flight request separate from creation order.
  createSelection(createMarker) {
    const request = { parent: this.selectionRequest, owner: null };
    this.selectionRequest = request;
    try {
      createMarker();
    } finally {
      this.selectionRequest = request.parent;
    }
    return request.owner && !request.owner.destroyed
      ? request.owner
      : this.editor.getLastSelection();
  }

  // Add a {@link Selection} based on the given {@link DisplayMarker}.
  //
  // * `marker` The {@link DisplayMarker} to highlight
  // * `options` (optional) An `Object` that pertains to the {@link Selection} constructor.
  //
  // Returns the new {@link Selection}.
  addSelection(marker, options = {}) {
    const cursor = this.addCursor(marker);
    const selection = new Selection(
      Object.assign({ editor: this.editor, marker, cursor }, options),
    );
    const request = this.selectionRequest;
    if (request) request.owner ??= selection;
    if (this.selections.length && this.selections.at(-1).marker.id > marker.id)
      this.selectionOrderNeedsRestore = true;
    this.selections.push(selection);
    this.selectionListGeneration++;
    if (!this.suppressSelectionMerging) {
      this.editor.mergeIntersectingSelections({ preserveFolds: options.preserveFolds });
    }

    if (!selection.destroyed) {
      this.editor.emitter.emit("did-add-cursor", cursor);
      this.editor.emitter.emit("did-add-selection", selection);
      this.selectionSetChanged();
    }
    return request?.owner ?? selection;
  }

  // Remove the given selection.
  removeSelection(selection) {
    // Inside a `destroySelections` batch this selection and its cursor were
    // taken out of both lists up front along with the rest of the batch, and
    // only the events are still owed. The membership test rather than a bare
    // flag is what lets a selection destroyed re-entrantly from one of those
    // events still remove itself the ordinary way.
    if (!this.batchedSelectionRemovals || !this.batchedSelectionRemovals.delete(selection)) {
      const cursorIndex = this.cursors.indexOf(selection.cursor);
      if (cursorIndex >= 0) this.cursors.splice(cursorIndex, 1);
      const selectionIndex = this.selections.indexOf(selection);
      if (selectionIndex >= 0) this.selections.splice(selectionIndex, 1);
      this.selectionListGeneration++;
      this.cursorsByMarkerId.delete(selection.cursor.marker.id);
    }
    return completeCleanup(
      [
        () => this.editor.emitter.emit("did-remove-cursor", selection.cursor),
        () => this.editor.emitter.emit("did-remove-selection", selection),
        () => this.selectionSetChanged(),
      ],
      "Selection removal observers failed",
    );
  }

  createLastSelectionIfNeeded() {
    if (this.selections.length === 0) {
      this.editor.addSelectionForBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        {
          autoscroll: false,
          preserveFolds: true,
        },
      );
    }
  }
};
