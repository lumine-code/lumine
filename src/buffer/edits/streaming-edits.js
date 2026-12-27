const { PieceTree } = require("../../text/model/text-model");
const TextStore = require("../text-store");
const Range = require("../../text/range");
const { buildReplacement } = require("../search/document-search");
const { normalizeLineEndings } = require("../../text/text-source");

function* synchronousBatches(edits) {
  let batch = [];
  for (const edit of edits) {
    if (Array.isArray(edit)) {
      if (batch.length) {
        yield batch;
        batch = [];
      }
      yield edit;
    } else {
      batch.push(edit);
      if (batch.length === 64) {
        yield batch;
        batch = [];
      }
    }
  }
  if (batch.length) yield batch;
}

// Adapt ordered edits to the same bounded builder and marker geometry used by
// replacement. Large inputs retain compressed geometry, not replacement objects.
async function prepareTextEdits(buffer, source, edits, options, onReplacement, check) {
  // Keep a bounded transport journal independently of the parser's smaller
  // incremental-parse budget. Distant cursors must not retransmit untouched
  // document spans merely because parsing elects to restart.
  let journal = [],
    store = new TextStore(source, { wordIndex: false }),
    delta = 0,
    firstChangedIndex,
    lastChangedIndex;
  let deadline;
  const session = {
    check,
    async *batches() {
      let previousStart = -1;
      let previousEnd = 0;
      let batch = [];
      const input = edits[Symbol.asyncIterator] ? edits : synchronousBatches(edits);
      for await (const entry of input) {
        check();
        const entries = Array.isArray(entry) ? entry : [entry];
        if (entries.length > 1024)
          throw new RangeError("Text edit batches are limited to 1024 entries");
        for (const edit of entries) {
          // Begin the budget when the producer supplies real work, not while
          // its first asynchronous batch (for example indentation) is pending.
          deadline ??= performance.now() + 4;
          if (performance.now() >= deadline) {
            await new Promise((resolve) => setImmediate(resolve));
            deadline = performance.now() + 4;
          }
          check();
          const requested = Range.fromObject(edit.range);
          const range = buffer.clipRange(requested);
          if (!range.isEqual(requested))
            throw new RangeError("Text edit range is outside the source document");
          const start = source.offsetAt(range.start);
          const end = source.offsetAt(range.end);
          if (start < previousEnd || start <= previousStart)
            throw new RangeError("Streaming text edits must be ordered and disjoint");
          let text = edit.text;
          if (typeof text !== "string" && !(text instanceof PieceTree))
            throw new TypeError("Text edits require a string or immutable snapshot");
          if (options.normalizeLineEndings) {
            const ending =
              buffer.getPreferredLineEnding() ||
              buffer.lineEndingForRow(range.start.row) ||
              buffer.lineEndingForRow(range.start.row - 1);
            if (ending) text = normalizeLineEndings(text, ending);
          }
          previousStart = start;
          previousEnd = end;
          const replacement = typeof text === "string" ? new PieceTree(text) : text;
          if (source.subtext(start, end).equals(replacement)) continue;
          firstChangedIndex ??= start;
          lastChangedIndex = end;
          if (journal) {
            if (journal.length === 4096) {
              journal = null;
              store = null;
            } else {
              const current = store.getTextSnapshot();
              const prepared = store.prepareEditFromChange({
                newStart: current.positionAt(start + delta),
                oldStart: current.positionAt(start + delta),
                oldEnd: current.positionAt(end + delta),
                oldTextSource: current.subtext(start + delta, end + delta),
                newTextSource: replacement,
              });
              journal.push(buffer.changeEventForPreparedEdit(prepared.getChange(), "edit"));
              prepared.commit();
              prepared.dispose();
            }
          }
          delta += text.length - (end - start);
          batch.push({ start, end, match: [text] });
          if (batch.length === 64) {
            yield batch;
            batch = [];
          }
        }
      }
      if (batch.length) yield batch;
    },
  };
  const result = await buildReplacement(source, [session], "", {
    literalReplacement: true,
    transformReplacement: (_template, text) => text,
    onReplacement,
    identityFiltered: true,
  });
  return {
    ...result,
    syntaxChanges: journal,
    range:
      firstChangedIndex === undefined
        ? null
        : new Range(source.positionAt(firstChangedIndex), source.positionAt(lastChangedIndex)),
    inserted:
      firstChangedIndex === undefined
        ? null
        : result.snapshot.subtext(firstChangedIndex, lastChangedIndex + delta),
  };
}

// Publish a fully prepared batch synchronously in the transaction that owns it.
function commitPreparedEdits(owner, { source, options, result, plan, check }) {
  const markerPlan = {
    verify() {
      check();
      plan.verify();
    },
    publish(text) {
      plan.publish(text);
    },
  };
  markerPlan.verify();
  let committed = false,
    markerPublications,
    rollbackObservation,
    restoreAbortedMarkers,
    startedEditing = false;
  const failures = [];
  try {
    let invoked = false;
    const publish = () => {
      if (invoked) throw new Error("An edit publication callback can only run once");
      invoked = true;
      // Trackers read each live splice, but marker observers see the completed
      // text, selection finalizer and enclosing presentation wrapper.
      if (plan.requiresIntermediateEdits) {
        markerPublications = require("../markers/marker-events").begin(owner);
        const displayMarkers = plan.layers.flatMap(({ layer }) =>
          Array.from(layer.displayMarkerLayers, (displayLayer) => ({
            layer: displayLayer,
            markers: new Map(displayLayer.markersById),
            destroyListeners: new Set(displayLayer.markersWithDestroyListeners),
          })),
        );
        let restored = false;
        restoreAbortedMarkers = () => {
          if (committed || !startedEditing || restored || !owner.getTextSnapshot().equals(source))
            return;
          restored = true;
          // Aborting publication restores provider-owned annotations too;
          // ordinary undo still obeys each layer's maintainHistory policy.
          for (const { layer, original } of plan.layers) {
            const emitCreateMarkerEvents = layer.emitCreateMarkerEvents;
            layer.emitCreateMarkerEvents = false;
            try {
              layer.restoreFromSnapshot(original, false);
            } finally {
              layer.emitCreateMarkerEvents = emitCreateMarkerEvents;
            }
            for (const { marker } of Object.values(original)) {
              if (marker.hasChangeObservers) layer.markersWithChangeListeners.add(marker);
              if (marker.emitter.listenerCountForEventName("did-destroy"))
                layer.markersWithDestroyListeners.add(marker);
            }
          }
          for (const { layer, markers, destroyListeners } of displayMarkers) {
            for (const [id, marker] of markers) layer.markersById.set(id, marker);
            for (const marker of destroyListeners) layer.markersWithDestroyListeners.add(marker);
            layer.bufferMarkerRangesDidChange();
          }
        };
        // Rollback publishes its applied batch before transact() returns.
        // Restore annotations before any public observer receives that batch.
        rollbackObservation = owner.emitter.preempt("did-apply-changes", restoreAbortedMarkers);
      }
      return owner.transact({ coordinateMap: result.coordinateMap }, () => {
        owner.emitWillChangeEvent();
        check();
        markerPlan.verify();
        startedEditing = true;
        if (plan.requiresIntermediateEdits) {
          // Replay the prepared map rather than the producer: calculations
          // and other stateful transformations must run only once. Expanding
          // it lazily also retains every splice beyond the parser journal.
          for (const change of require("../../text/text-change-map-edits")(result.coordinateMap))
            owner.applyChange(owner.buffer.prepareEditFromChange(change), {
              recordHistory: true,
            });
        } else {
          owner.applyChange(owner.buffer.prepareEdit(result.range, result.inserted), {
            recordHistory: true,
            markerPlan,
            coordinateMap: result.coordinateMap,
            // This map describes the full storage splice. A history replay
            // can also carry a map that includes other, earlier splices.
            projectionEdits: result.coordinateMap,
            syntaxChanges: result.syntaxChanges,
          });
        }
        options.didCommit?.();
        require("../markers/marker-finalizers").run(owner);
        committed = true;
      });
    };
    const wrapped = options.withCommit
      ? options.withCommit(publish, result.coordinateMap)
      : publish();
    if (!invoked || wrapped?.then)
      throw new Error("Text edit publication wrappers must commit synchronously");
  } catch (error) {
    failures.push(error);
    try {
      restoreAbortedMarkers?.();
    } catch (restoreError) {
      failures.push(restoreError);
    }
  } finally {
    if (committed) markerPublications?.flush(failures);
    markerPublications?.dispose();
    rollbackObservation?.dispose();
  }
  if (failures.length) {
    const cause =
      failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "Text edit publication observers failed");
    if (committed)
      throw Object.assign(
        new Error("Text edits were committed, but a change listener failed", { cause }),
        { code: "ERR_EDIT_OBSERVER_FAILED", committed: true, editCount: result.count },
      );
    throw cause;
  }
  return result.count;
}

module.exports = { prepareTextEdits, commitPreparedEdits };
