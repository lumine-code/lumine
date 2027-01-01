const completeCleanup = require("../../base/complete-cleanup");
const { Emitter } = require("@lumine-code/event-kit");
const Point = require("../../text/point");
const Range = require("../../text/range");
const Marker = require("./marker");
const MarkerHistoryMap = require("./marker-history-map");
const { MarkerIndex } = require("../../text/model/text-model");
const { intersectSet } = require("./set-helpers");
const { traverse } = require("../../text/point-arithmetic");
const SerializationVersion = 2;
const InvalidationFlags = { touch: 1, inside: 2, overlap: 4, surround: 8 };

// Compare every lazily-built history snapshot against the eager dump-based one
// and throw on any divergence. The referee for the shadow-range bookkeeping;
// costs the very dump the shadow exists to avoid, so specs only.
const VERIFY_HISTORY_SNAPSHOTS = Boolean(process.env.LUMINE_VERIFY_MARKER_SNAPSHOTS);

/**
 * @public
 * @status experimental
 *
 * A container for a related set of markers.
 */
class MarkerLayer {
  static deserialize(delegate, state) {
    var store;
    store = new MarkerLayer(delegate, 0);
    store.deserialize(state);
    return store;
  }

  static deserializeSnapshot(snapshot) {
    var layerId, markerId, markerSnapshot, markerSnapshots, result;
    result = {};
    for (layerId in snapshot) {
      markerSnapshots = snapshot[layerId];
      result[layerId] = {};
      for (markerId in markerSnapshots) {
        markerSnapshot = markerSnapshots[markerId];
        result[layerId][markerId] = {
          ...markerSnapshot,
          range: Range.fromObject(markerSnapshot.range),
        };
      }
    }
    return result;
  }

  /**
   * @category Lifecycle
   */
  constructor(
    delegate,
    id,
    {
      destroyInvalidatedMarkers = false,
      maintainHistory = false,
      persistent = false,
      role,
      trackRanges,
      trackRangesFromChangesOnly = false,
    } = {},
  ) {
    this.delegate = delegate;
    this.id = id;
    this.markerPositionGeneration = 0;
    this.maintainHistory = maintainHistory;
    // Mirror of the index's ranges, kept only for history-maintaining layers.
    // Snapshots share unchanged blocks instead of dumping the marker index or
    // copying every marker. Entries must be replaced, never mutated in place.
    this.historyShadow = maintainHistory ? new MarkerHistoryMap() : null;
    this.historyProperties = maintainHistory ? new MarkerHistoryMap() : null;
    this.historyBatchDepth = 0;
    this.historyColumnBatchDepth = 0;
    this.historyShadowDirty = false;
    this.destroyInvalidatedMarkers = destroyInvalidatedMarkers;
    this.role = role;
    if (this.role === "selections") {
      this.delegate.registerSelectionsMarkerLayer(this);
    }
    this.persistent = persistent;

    this.emitter = new Emitter();
    this.index = new MarkerIndex();
    this.markersById = new Map();
    this.setRangeTracker(trackRanges, { changesOnly: trackRangesFromChangesOnly });
    this.markersWithChangeListeners = new Set();
    this.markersWithDestroyListeners = new Set();
    this.displayMarkerLayers = new Set();
    this.destroyed = false;
    this.emitCreateMarkerEvents = false;
  }

  /**
   * @public
   * @status public
   *
   * Create a copy of this layer with markers in the same state and
   * locations.
   * @returns {MarkerLayer} A new layer on the same buffer, including the custom range tracker.
   */
  copy() {
    let copy = this.delegate.addMarkerLayer({
      destroyInvalidatedMarkers: this.destroyInvalidatedMarkers,
      maintainHistory: this.maintainHistory,
      persistent: this.persistent,
      role: this.role,
      trackRanges: this.trackRanges,
      trackRangesFromChangesOnly: !!this.trackRanges && this.changeOnlyTracker === this.trackRanges,
    });
    for (let marker of this.markersById.values()) {
      let snapshot = marker.getSnapshot(null);
      copy.createMarker(marker.getRange(), snapshot);
    }
    return copy;
  }

  /**
   * @public
   * @status public
   *
   * Destroy this layer.
   * @returns {void}
   */
  destroy() {
    if (this.destroyed || this.destroying) return;
    this.destroying = true;
    const failures = [];
    try {
      this.clear();
    } catch (error) {
      failures.push(error);
    }
    // An owning display layer calls back into destroy().
    this.destroyed = true;
    this.trackRanges = null;
    this.changeOnlyTracker = null;
    completeCleanup(
      [
        () => this.delegate.markerLayerDestroyed(this),
        ...Array.from(this.displayMarkerLayers, (layer) => () => layer.destroy()),
        () => this.displayMarkerLayers.clear(),
        () => this.emitter.emit("did-destroy"),
        () => this.emitter.clear(),
      ],
      "Marker layer destruction failed",
      failures,
    );
  }

  /**
   * @public
   * @status public
   *
   * Remove all markers from this layer.
   * @returns {void}
   */
  clear() {
    // Destruction observers see their marker removed before notification.
    // Change-only observers need no individual index edit before the reset.
    const failures = [];
    for (const marker of this.markersWithDestroyListeners) {
      try {
        marker.destroy(true);
      } catch (error) {
        failures.push(error);
      }
    }
    this.markersWithDestroyListeners.clear();
    for (const marker of this.markersWithChangeListeners) marker.retireChangeObservers();
    this.markersWithChangeListeners.clear();
    this.markersById = new Map();
    this.index = new MarkerIndex();
    if (this.historyShadow) {
      this.historyShadow = new MarkerHistoryMap();
      this.historyProperties = new MarkerHistoryMap();
    }
    completeCleanup(
      [
        ...Array.from(this.displayMarkerLayers, (layer) => () => layer.didClearBufferMarkerLayer()),
        () => this.delegate.markersUpdated(this),
      ],
      "Marker layer clearing failed",
      failures,
    );
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this layer has been destroyed.
   * @returns {Boolean} Whether this layer has been destroyed.
   */
  isDestroyed() {
    return this.destroyed;
  }

  isAlive() {
    return !this.destroyed;
  }

  /**
   * @category Querying
   */
  /**
   * @public
   * @status public
   *
   * Get an existing marker by its id.
   * @param {Number|String} id
   * @returns {Marker|undefined} The marker, or `undefined` when no marker with that id exists.
   */

  // Returns a `Marker`.
  getMarker(id) {
    return this.markersById.get(parseInt(id));
  }

  /**
   * @public
   * @status public
   *
   * Get all existing markers on the marker layer.
   * @returns {Array<Marker>} All markers in the layer.
   */

  // Returns an `Array` of `Markers`.
  getMarkers() {
    return [...this.markersById.values()];
  }

  /**
   * @public
   * @status public
   *
   * Get the number of markers in the marker layer.
   * @returns {Number} The number of markers in this layer.
   */

  // Returns a `Number`.
  getMarkerCount() {
    return this.markersById.size;
  }

  /**
   * @public
   * @status public
   *
   * Find markers in the layer conforming to the given parameters.
   * See {@link TextBuffer#findMarkers} for the supported search parameters.
   * @param {Object} params
   * @param {Point|Array<Number>|Object} [params.startPosition] - Start at this position.
   * @param {Point|Array<Number>|Object} [params.endPosition] - End at this position.
   * @param {Range|Array<Point|Array<Number>>|Object} [params.startsInRange] - Start within this range.
   * @param {Range|Array<Point|Array<Number>>|Object} [params.endsInRange] - End within this range.
   * @param {Point|Array<Number>|Object} [params.containsPoint] - Contain this position.
   * @param {Point|Array<Number>|Object} [params.containsPosition] - Alias for containsPoint.
   * @param {Range|Array<Point|Array<Number>>|Object} [params.containsRange] - Contain this range.
   * @param {Range|Array<Point|Array<Number>>|Object} [params.containedInRange] - Be contained by this range.
   * @param {Range|Array<Point|Array<Number>>|Object} [params.intersectsRange] - Intersect this range.
   * @param {Number} [params.startRow] - Start on this row.
   * @param {Number} [params.endRow] - End on this row.
   * @param {Number} [params.intersectsRow] - Intersect this row.
   * @param {Array<Number>} [params.intersectsRowRange] - Intersect the inclusive [startRow, endRow] interval.
   * @param {Boolean} [params.valid] - Have this validity.
   * @param {Boolean} [params.reversed] - Have this orientation.
   * @param {Boolean} [params.tailed] - Have this tail state.
   * @param {String} [params.invalidate] - Use this invalidation strategy.
   * @returns {Array<Marker>} Matching markers ordered by start position, then descending end position and id.
   */
  findMarkers(params) {
    let markerIds = null;
    // Range-based params are consumed by the index queries below; the rest are
    // matched against each candidate marker. The caller's object is not mutated.
    const markerParams = {};
    const entries = Object.entries(params);
    if (entries.length === 1 && entries[0][0] === "intersectsRange") {
      const { start, end } = Range.fromObject(entries[0][1]);
      return this.index
        .findIntersectingInRangeOrder(start, end)
        .map((id) => this.markersById.get(id));
    }
    for (let [key, value] of entries) {
      let start, end, position;
      switch (key) {
        case "startPosition":
          markerIds = filterSet(markerIds, this.index.findStartingAt(Point.fromObject(value)));
          break;
        case "endPosition":
          markerIds = filterSet(markerIds, this.index.findEndingAt(Point.fromObject(value)));
          break;
        case "startsInRange":
          ({ start, end } = Range.fromObject(value));
          markerIds = filterSet(markerIds, this.index.findStartingIn(start, end));
          break;
        case "endsInRange":
          ({ start, end } = Range.fromObject(value));
          markerIds = filterSet(markerIds, this.index.findEndingIn(start, end));
          break;
        case "containsPoint":
        case "containsPosition":
          position = Point.fromObject(value);
          markerIds = filterSet(markerIds, this.index.findContaining(position, position));
          break;
        case "containsRange":
          ({ start, end } = Range.fromObject(value));
          markerIds = filterSet(markerIds, this.index.findContaining(start, end));
          break;
        case "intersectsRange":
          ({ start, end } = Range.fromObject(value));
          markerIds = filterSet(markerIds, this.index.findIntersecting(start, end));
          break;
        case "startRow":
          markerIds = filterSet(
            markerIds,
            this.index.findStartingIn(Point(value, 0), Point(value, Infinity)),
          );
          break;
        case "endRow":
          markerIds = filterSet(
            markerIds,
            this.index.findEndingIn(Point(value, 0), Point(value, Infinity)),
          );
          break;
        case "intersectsRow":
          markerIds = filterSet(
            markerIds,
            this.index.findIntersecting(Point(value, 0), Point(value, Infinity)),
          );
          break;
        case "intersectsRowRange":
          markerIds = filterSet(
            markerIds,
            this.index.findIntersecting(Point(value[0], 0), Point(value[1], Infinity)),
          );
          break;
        case "containedInRange":
          ({ start, end } = Range.fromObject(value));
          markerIds = filterSet(markerIds, this.index.findContainedIn(start, end));
          break;
        default:
          markerParams[key] = value;
      }
    }
    if (markerIds == null) {
      markerIds = new Set(this.markersById.keys());
    }
    let result = [];
    for (let markerId of markerIds) {
      let marker = this.markersById.get(markerId);
      if (!marker.matchesParams(markerParams)) continue;
      result.push(marker);
    }
    // Tiebreak equal ranges by id so the order doesn't depend on the
    // insertion order of `markersById`.
    result.sort((a, b) => a.compare(b) || a.id - b.id);
    return result;
  }

  /**
   * @public
   * @status public
   *
   * Get the role assigned to this marker layer, such as `selections`.
   * @returns {String|undefined} The role assigned when the layer was created, if any.
   * @category Marker Layer Details
   */

  // Returns a `String`.
  getRole() {
    return this.role;
  }

  /**
   * @category Range Tracking
   */

  /**
   * @public
   * @status experimental
   *
   * Set custom range tracking for this layer, or pass `null` to restore default
   * tracking. The callback receives sorted `{id, range}` entries for markers
   * touching an edit, with their pre-edit ranges, and `{oldRange, newRange,
   * newText}` describing the edit. It returns `{id, range}` entries in the new
   * coordinate space; omitted entries and `null` ranges invalidate markers.
   * Normal marker invalidation strategies still apply independently.
   *
   * The callback must be synchronous and must not mutate the buffer or markers.
   * Exceptions and invalid results invalidate affected markers and are logged;
   * they do not interrupt the buffer edit. Ranges are not clipped, because a
   * reload can apply intermediate edits after installing the final buffer text.
   * The callback is retained by {@link #copy}, but is not serialized: reattach
   * it after deserialization. Untouched markers continue to use the marker index.
   *
   * @param {Function|null} [callback] - A range tracker, or `null` to disable it.
   * @param {Object} [options] - Options for this callback registration.
   * @param {Boolean} [options.changesOnly=false] - Set to `true` only if the tracker uses the supplied ranges and change alone. Independent edits may then update the buffer in a batch. The tracker still receives each touching splice in order, even when the buffer already contains later edits. Specify this option again when replacing the callback.
   */
  setRangeTracker(callback, options) {
    if (this.destroyed) throw new Error("Cannot track ranges on a destroyed marker layer");
    if (callback != null && typeof callback !== "function") {
      throw new TypeError("A marker range tracker must be a function or null");
    }
    const changesOnly = options?.changesOnly === true;
    this.trackRanges = callback ?? null;
    this.changeOnlyTracker = changesOnly ? this.trackRanges : null;
  }

  /**
   * @public
   * @status experimental
   *
   * Get the custom tracker used for buffer-coordinate ranges.
   *
   * @returns {Function|null} The custom range tracker, or `null` when default tracking is used.
   */
  getRangeTracker() {
    return this.trackRanges;
  }

  /**
   * @category Marker Creation
   */
  /**
   * @public
   * @status public
   *
   * Create a marker with the given buffer range.
   *
   * @param {Range|Array<Point|Array<Number>>|Object} range - The range to mark; compatible arrays and coordinate objects are accepted.
   * @param {Object} [options] - Marker options and custom properties.
   * @param {Boolean} [options.reversed=false] - Place the head at the earlier endpoint.
   * @param {String} [options.invalidate='overlap'] - Invalidation strategy: `never`, `surround`, `overlap`, `inside`, or `touch`. See {@link DisplayMarker} for the strategy definitions.
   * @param {Boolean} [options.exclusive] - Keep endpoint insertions outside the marker. Defaults to `false`, or `true` with the `inside` invalidation strategy.
   * @returns {Marker} The new marker.
   */

  // Returns a `Marker`.
  markRange(range, options = {}) {
    return this.createMarker(this.delegate.clipRange(range), Marker.extractParams(options));
  }

  /**
   * @public
   * @status public
   *
   * Create a marker with its head at the given buffer position and no tail.
   *
   * @param {Point|Array<Number>|Object} position - The position to mark; compatible arrays and coordinate objects are accepted.
   * @param {Object} [options] - Marker options and custom properties.
   * @param {String} [options.invalidate='overlap'] - Invalidation strategy: `never`, `surround`, `overlap`, `inside`, or `touch`. See {@link DisplayMarker} for the strategy definitions.
   * @param {Boolean} [options.exclusive] - Keep endpoint insertions outside the marker. Defaults to `true` for markers without a tail.
   * @returns {Marker} The new marker.
   */

  // Returns a `Marker`.
  markPosition(position, options = {}) {
    position = this.delegate.clipPosition(position);
    options = Marker.extractParams(options);
    options.tailed = false;
    return this.createMarker(this.delegate.clipRange(new Range(position, position)), options);
  }

  /**
   * @category Event Subscription
   */
  /**
   * @public
   * @status public
   *
   * Subscribe to be notified whenever markers are created, updated,
   * or destroyed on this layer. *Prefer this method for optimal performance
   * when interacting with layers that could contain large numbers of markers.*
   *
   *
   * Changes made within a {@link TextBuffer#transact} block are batched: subscribers
   * are notified once, at the end of the transaction. Changes made outside a
   * transaction notify subscribers synchronously per change. Either way, you
   * should re-query the layer to determine the state of markers in which you're
   * interested in. It may be counter-intuitive, but this is much more efficient
   * than subscribing to events on individual markers, which are expensive to
   * deliver.
   *
   * @param {Function} callback - A `Function` that will be called with no arguments when changes occur on this layer.
   * @returns {Disposable} Dispose to unsubscribe.
   */

  // Returns a `Disposable`.
  onDidUpdate(callback) {
    return this.emitter.on("did-update", callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe to be notified synchronously whenever markers are created
   * on this layer. *Avoid this method for optimal performance when interacting
   * with layers that could contain large numbers of markers.*
   *
   *
   * You should prefer {@link #onDidUpdate} when synchronous notifications aren't
   * absolutely necessary.
   *
   * @param {Function} callback - A `Function` that will be called with a `Marker` whenever a new marker is created.
   * @param {Marker} callback.marker - The newly created marker.
   * @returns {Disposable} Dispose to unsubscribe.
   */

  // Returns a `Disposable`.
  onDidCreateMarker(callback) {
    this.emitCreateMarkerEvents = true;
    return this.emitter.on("did-create-marker", callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe to be notified synchronously when this layer is destroyed.
   * @param {Function} callback
   * @returns {Disposable} Dispose to unsubscribe.
   */

  // Returns a `Disposable`.
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  /**
   * @category Private TextBuffer Interface
   */
  spliceSelectionRows(changes) {
    if (
      this.role !== "selections" ||
      this.trackRanges ||
      this.destroyInvalidatedMarkers ||
      this.markersById.size !== changes.length ||
      this.historyShadowDirty ||
      this.historyColumnBatchDepth
    )
      return false;
    for (const marker of this.markersById.values()) {
      if (marker.hasTail() || marker.invalidate !== "never") return false;
    }
    const ids = this.index.splicePointRows(changes);
    if (!ids) return false;
    for (const layer of this.displayMarkerLayers) layer.bufferMarkerRangesDidChange();
    if (this.historyShadow) {
      for (let i = 0; i < ids.length; i++) {
        const { row, column } = changes[i].newEnd;
        this.historyShadow.set(ids[i], { sr: row, sc: column, er: row, ec: column });
      }
    }
    return true;
  }

  splice(start, oldExtent, newExtent, newText, options) {
    // Empty layers have no coordinates or invalidation state to update. The
    // buffer still schedules their transaction-level did-update notification.
    if (this.markersById.size === 0) return;
    // Only custom trackers need pre-edit ranges. History reuses the touched
    // ids returned by the splice, avoiding a second interval query and sort.
    const deferHistory =
      this.historyBatchDepth &&
      (this.historyColumnBatchDepth || this.historyShadowDirty || oldExtent.row !== newExtent.row);
    const collectHistoryTouches = this.historyShadow && !deferHistory && !this.trackRanges;
    let touched = this.trackRanges
      ? this.index.findIntersecting(start, traverse(start, oldExtent))
      : null;
    let trackedRanges = null;
    if (this.trackRanges && touched.size > 0 && !options?.suppressRangeTracking) {
      const ranges = [];
      for (const id of touched) {
        const range = Range.fromObject(this.index.getRange(id));
        range.freeze();
        ranges.push(Object.freeze({ id, range }));
      }
      ranges.sort((a, b) => a.range.compare(b.range) || a.id - b.id);
      const oldRange = Range(start, traverse(start, oldExtent));
      const newRange = Range(start, traverse(start, newExtent));
      oldRange.freeze();
      newRange.freeze();
      try {
        const result = this.trackRanges(
          Object.freeze(ranges),
          Object.freeze(
            Object.defineProperties(
              {
                oldRange,
                newRange,
                get newText() {
                  return typeof newText === "string" ? newText : newText.toString();
                },
              },
              { newTextSource: { value: typeof newText === "string" ? undefined : newText } },
            ),
          ),
        );
        trackedRanges = validateTrackedRanges(result, touched);
      } catch (error) {
        // The text has already changed. Finish the index splice rather than
        // leaving other marker/display layers in the previous coordinate space.
        console.error("Error tracking marker ranges", error);
        trackedRanges = new Map();
      }
    }

    // Legacy history may retain exact geometry without the intermediate text
    // a custom tracker requires. Retire only its touched annotations; never
    // call it with the final document pretending to be the intermediate one.
    if (options?.suppressRangeTracking && this.trackRanges && touched.size > 0)
      trackedRanges = new Map();

    this.displayMarkerLayers.forEach((layer) => layer.bufferMarkerRangesDidChange());
    const invalidated = this.index.splicePacked(start, oldExtent, newExtent);
    if (collectHistoryTouches) touched = new Set();
    if (invalidated !== null) {
      for (let offset = 0; offset < invalidated.length; offset += 2) {
        if (collectHistoryTouches) touched.add(invalidated[offset]);
        const marker = this.markersById.get(invalidated[offset]);
        let strategy = marker.getInvalidationStrategy();
        // Coerce unusual property keys exactly once, as the legacy lookup does.
        if ((typeof strategy === "object" && strategy !== null) || typeof strategy === "function") {
          strategy = Reflect.ownKeys({ [strategy]: null })[0];
        }
        const flag = InvalidationFlags[strategy];
        if (
          Object.hasOwn(InvalidationFlags, strategy)
            ? invalidated[offset + 1] & flag
            : flag?.has(marker.id)
        ) {
          applyInvalidation(marker, this.destroyInvalidatedMarkers);
        }
      }
    }

    if (trackedRanges) {
      for (const id of touched) {
        const marker = this.markersById.get(id);
        if (!marker) continue;
        const nextRange = trackedRanges.get(id);
        if (!nextRange) {
          applyInvalidation(marker, this.destroyInvalidatedMarkers);
          continue;
        }
        const current = this.index.getRange(id);
        if (nextRange.start.isEqual(current.start) && nextRange.end.isEqual(current.end)) continue;
        // A reload applies several splices after installing the final text.
        // Intermediate coordinates must not be clipped against that final buffer.
        this.index.remove(id);
        this.index.insert(id, nextRange.start, nextRange.end);
        this.index.setExclusive(id, marker.isExclusive());
      }
    }

    if (this.historyShadow) {
      if (deferHistory) this.historyShadowDirty = true;
      else this.spliceHistoryShadow(touched, start, oldExtent, newExtent);
    }
  }

  // A text batch still splices the live index for every edit, but history only
  // needs the resulting coordinates. Snapshot readers can force an earlier
  // synchronization without closing the batch or mutating retained snapshots.
  beginHistoryBatch(deferColumns = true) {
    this.historyBatchDepth = (this.historyBatchDepth || 0) + 1;
    if (deferColumns) this.historyColumnBatchDepth++;
  }

  endHistoryBatch(deferColumns = true) {
    this.historyBatchDepth--;
    if (deferColumns) this.historyColumnBatchDepth--;
    if (!this.historyBatchDepth) this.flushHistoryShadow();
  }

  flushHistoryShadow() {
    if (!this.historyShadowDirty) return;
    const ranges = this.index.dump();
    for (const [id, entry] of this.historyShadow) {
      const range = ranges[id];
      if (
        range &&
        (entry.sr !== range.start.row ||
          entry.sc !== range.start.column ||
          entry.er !== range.end.row ||
          entry.ec !== range.end.column)
      )
        this.historyShadow.set(id, {
          sr: range.start.row,
          sc: range.start.column,
          er: range.end.row,
          ec: range.end.column,
        });
    }
    this.historyShadowDirty = false;
  }

  spliceHistoryShadow(touched, start, oldExtent, newExtent) {
    const oldEnd = traverse(start, oldExtent);
    const newEnd = traverse(start, newExtent);
    const startRow = start.row;
    const startColumn = start.column;
    const oldEndRow = oldEnd.row;
    const oldEndColumn = oldEnd.column;
    const newEndRow = newEnd.row;
    const newEndColumn = newEnd.column;
    const rowDelta = newEndRow - oldEndRow;

    let shifted = null;
    if (rowDelta === 0 && oldEndColumn !== newEndColumn) {
      // Untouched markers can only move if they start after the edit on its
      // last row. Query the updated index in new coordinates rather than scan
      // every history entry in the document for each typed character.
      shifted = this.index.findStartingInLimited(
        newEnd,
        { row: newEndRow, column: Infinity },
        Math.floor(this.historyShadow.size / 32),
      );
    }
    if (shifted !== null) {
      for (const id of shifted) {
        if (touched.has(id)) continue;
        const entry = this.historyShadow.get(id);
        this.historyShadow.set(id, {
          sr: entry.sr,
          sc: newEndColumn + (entry.sc - oldEndColumn),
          er: entry.er,
          ec: entry.er === oldEndRow ? newEndColumn + (entry.ec - oldEndColumn) : entry.ec,
        });
      }
    } else if (rowDelta !== 0 || oldEndColumn !== newEndColumn) {
      for (const [id, entry] of this.historyShadow) {
        if (touched.has(id)) continue;
        // Entirely before the splice: nothing moved.
        if (entry.er < startRow || (entry.er === startRow && entry.ec < startColumn)) continue;
        // Entirely after it: both endpoints translate by the extent change. An
        // endpoint on the old end row also shifts in column.
        if (rowDelta === 0 && entry.sr !== oldEndRow && entry.er !== oldEndRow) continue;
        this.historyShadow.set(id, {
          sr: entry.sr === oldEndRow ? newEndRow : entry.sr + rowDelta,
          sc: entry.sr === oldEndRow ? newEndColumn + (entry.sc - oldEndColumn) : entry.sc,
          er: entry.er === oldEndRow ? newEndRow : entry.er + rowDelta,
          ec: entry.er === oldEndRow ? newEndColumn + (entry.ec - oldEndColumn) : entry.ec,
        });
      }
    }

    for (const id of touched) {
      if (!this.markersById.has(id)) continue; // destroyed by invalidation
      const range = this.index.getRange(id);
      const entry = this.historyShadow.get(id);
      if (
        entry.sr !== range.start.row ||
        entry.sc !== range.start.column ||
        entry.er !== range.end.row ||
        entry.ec !== range.end.column
      ) {
        this.historyShadow.set(id, {
          sr: range.start.row,
          sc: range.start.column,
          er: range.end.row,
          ec: range.end.column,
        });
      }
    }
  }

  restoreFromSnapshot(snapshots, alwaysCreate, origin = "edit") {
    if (snapshots == null) return;
    snapshots = MarkerLayer.materializeSnapshot(snapshots);
    this.displayMarkerLayers.forEach((layer) => layer.bufferMarkerRangesDidChange());

    let snapshotIds = Object.keys(snapshots);
    let existingMarkerIds = [...this.markersById.keys()];

    for (let id of snapshotIds) {
      let snapshot = snapshots[id];
      if (alwaysCreate) {
        this.createMarker(snapshot.range, snapshot, true);
        continue;
      }
      let marker = this.markersById.get(parseInt(id));
      if (marker) {
        marker.update(marker.getRange(), snapshot, true, true, origin);
      } else {
        marker = snapshot.marker;
        if (marker) {
          this.markersById.set(marker.id, marker);
          let { range } = snapshot;
          this.index.insert(marker.id, range.start, range.end);
          this.index.setExclusive(marker.id, marker.isExclusive());
          this.historyShadow?.set(marker.id, {
            sr: range.start.row,
            sc: range.start.column,
            er: range.end.row,
            ec: range.end.column,
          });
          marker.refreshHistoryProps();
          marker.update(marker.getRange(), snapshot, true, true, origin);
          if (this.emitCreateMarkerEvents) {
            this.emitter.emit("did-create-marker", marker);
          }
        } else {
          this.createMarker(snapshot.range, snapshot, true);
        }
      }
    }

    for (let id of existingMarkerIds) {
      let marker = this.markersById.get(id);
      if (marker && !snapshots[id]) {
        marker.destroy(true);
      }
    }
  }

  createSnapshot() {
    this.flushHistoryShadow();
    if (this.historyShadow) {
      const ranges = this.historyShadow.snapshot();
      const props = this.historyProperties.snapshot();
      const snapshot = { __lazyMarkerSnapshot: true, ranges, props };
      if (VERIFY_HISTORY_SNAPSHOTS) this.verifyHistorySnapshot(snapshot);
      return snapshot;
    }

    return this.createEagerSnapshot();
  }

  // The pre-shadow snapshot: one index dump plus an object per marker. Kept as
  // the fallback for layers without a shadow, and as the referee the shadow is
  // verified against.
  createEagerSnapshot() {
    let result = {};
    let ranges = this.index.dump();
    for (let [id, marker] of this.markersById) {
      result[id] = marker.getSnapshot(Range.fromObject(ranges[id]));
    }
    return result;
  }

  // A lazy snapshot in the shape `restoreFromSnapshot` and history
  // serialization consume: `{id: {range, ...props, marker}}`. Built only when
  // an undo, redo, revert or serialization actually reads the snapshot —
  // taking one shares the range/property blocks without visiting the markers.
  static materializeSnapshot(snapshot) {
    if (!snapshot?.__lazyMarkerSnapshot) return snapshot;
    const result = {};
    for (const [id, entry] of snapshot.ranges) {
      const props = snapshot.props.get(id);
      result[id] = Object.freeze({
        ...props,
        range: Range(Point(entry.sr, entry.sc), Point(entry.er, entry.ec)),
      });
    }
    return result;
  }

  verifyHistorySnapshot(lazySnapshot) {
    const expected = this.createEagerSnapshot();
    const actual = MarkerLayer.materializeSnapshot(lazySnapshot);
    const expectedIds = Object.keys(expected).sort();
    const actualIds = Object.keys(actual).sort();
    if (expectedIds.join(",") !== actualIds.join(",")) {
      throw new Error(
        `History snapshot id sets diverged: expected [${expectedIds}] got [${actualIds}]`,
      );
    }
    for (const id of expectedIds) {
      const a = actual[id];
      const e = expected[id];
      if (!a.range.isEqual(e.range)) {
        throw new Error(`History snapshot range diverged for ${id}: ${a.range} vs ${e.range}`);
      }
      for (const key of [
        "properties",
        "reversed",
        "tailed",
        "valid",
        "invalidate",
        "exclusive",
        "marker",
      ]) {
        const same =
          key === "properties"
            ? JSON.stringify(a[key]) === JSON.stringify(e[key])
            : a[key] === e[key];
        if (!same) {
          throw new Error(`History snapshot ${key} diverged for ${id}`);
        }
      }
    }
  }

  // Turns history snapshotting on for a layer built without it — the
  // deserialization paths flip `maintainHistory` after construction. Builds the
  // shadow from one dump and stamps every marker's props.
  enableHistorySnapshots() {
    this.maintainHistory = true;
    if (this.historyShadow) return;
    this.historyShadow = new MarkerHistoryMap();
    this.historyProperties = new MarkerHistoryMap();
    const ranges = this.index.dump();
    for (const id of Object.keys(ranges)) {
      const range = ranges[id];
      this.historyShadow.set(parseInt(id), {
        sr: range.start.row,
        sc: range.start.column,
        er: range.end.row,
        ec: range.end.column,
      });
    }
    for (const marker of this.markersById.values()) {
      marker.refreshHistoryProps();
    }
  }

  emitChangeEvents(snapshot, origin = "edit") {
    // Runs with the end-of-transaction snapshot on every transact, so a lazy
    // snapshot is read per listener id rather than materialized wholesale.
    const ranges = snapshot?.__lazyMarkerSnapshot ? snapshot.ranges : null;
    let completed = false;
    try {
      for (const marker of this.markersWithChangeListeners) {
        if (marker.isDestroyed()) continue;
        const entry = ranges?.get(marker.id);
        // The inner transaction may already have published this snapshot.
        // Reuse the comparison without constructing the same point twice.
        if (
          entry &&
          this.index.hasDistinctPointRows &&
          marker.matchesEventState(entry.sr, entry.sc, entry.er, entry.ec)
        )
          continue;
        const range = entry
          ? Range(Point(entry.sr, entry.sc), Point(entry.er, entry.ec))
          : snapshot?.[marker.id]?.range;
        marker.emitChangeEvent(range, true, false, origin);
      }
      completed = true;
    } finally {
      // A throwing listener aborts the iteration, leaving later DisplayMarker
      // caches stale. Keep those layers dirty so getters re-read the index;
      // the next complete change-event pass will make them cacheable again.
      if (completed) {
        this.displayMarkerLayers.forEach((layer) => layer.didEmitBufferMarkerChangeEvents());
      }
    }
  }

  serialize() {
    let ranges = this.index.dump();
    let markersById = {};
    for (let [id, marker] of this.markersById) {
      markersById[id] = marker.getSnapshot(Range.fromObject(ranges[id]), false);
    }
    return {
      id: this.id,
      maintainHistory: this.maintainHistory,
      destroyInvalidatedMarkers: this.destroyInvalidatedMarkers,
      role: this.role,
      persistent: this.persistent,
      markersById,
      version: SerializationVersion,
    };
  }

  deserialize(state) {
    // var id, markerState, range, ref;
    if (state.version !== SerializationVersion) {
      return;
    }
    this.id = state.id;
    if (state.maintainHistory) this.enableHistorySnapshots();
    this.destroyInvalidatedMarkers = Boolean(state.destroyInvalidatedMarkers);
    this.role = state.role;
    if (this.role === "selections") {
      this.delegate.registerSelectionsMarkerLayer(this);
    }
    this.persistent = state.persistent;
    for (let [id, markerState] of Object.entries(state.markersById)) {
      let range = this.delegate.clipRange(Range.fromObject(markerState.range));
      // `markerState` is frozen, so instead of deleting its `range` we'll
      // create a new object and copy all properties _except_ `range`.
      let { range: _range, ...params } = markerState;
      this.addMarker(id, range, { ...params });
    }
  }

  /**
   * @category Private - Marker interface
   */
  markerUpdated() {
    return this.delegate.markersUpdated(this);
  }

  destroyMarker(marker, suppressMarkerLayerUpdateEvents = false) {
    if (this.markersById.has(marker.id)) {
      this.markersById.delete(marker.id);
      this.index.remove(marker.id);
      this.historyShadow?.delete(marker.id);
      this.historyProperties?.delete(marker.id);
      this.markersWithChangeListeners.delete(marker);
      this.markersWithDestroyListeners.delete(marker);
      completeCleanup(
        [
          ...Array.from(
            this.displayMarkerLayers,
            (displayMarkerLayer) => () => displayMarkerLayer.destroyMarker(marker.id),
          ),
          () => {
            if (!suppressMarkerLayerUpdateEvents) this.delegate.markersUpdated(this);
          },
        ],
        "Marker layer destruction observers failed",
      );
    }
  }

  hasMarker(id) {
    return !this.destroyed && this.index.has(id);
  }

  getMarkerRange(id) {
    return this.index.has(id)
      ? Range.fromObject(this.index.getRange(id))
      : Range(Point.ZERO, Point.ZERO);
  }

  getMarkerStartPosition(id) {
    return this.index.has(id) ? Point.fromObject(this.index.getStart(id)) : Point.ZERO;
  }

  getMarkerEndPosition(id) {
    return this.index.has(id) ? Point.fromObject(this.index.getEnd(id)) : Point.ZERO;
  }

  compareMarkers(id1, id2) {
    if (!this.index.has(id1) || !this.index.has(id2))
      return this.getMarkerRange(id1).compare(this.getMarkerRange(id2));
    return this.index.compare(id1, id2);
  }

  setMarkerRange(id, range) {
    id = parseInt(id);
    let { start, end } = Range.fromObject(range);
    start = this.delegate.clipPosition(start);
    end = this.delegate.clipPosition(end);
    if (!this.index.moveWithinOrder(id, start, end)) {
      this.index.remove(id);
      this.index.insert(id, start, end);
      this.index.setExclusive(id, this.markersById.get(id)?.isExclusive() ?? false);
    }
    this.historyShadow?.set(id, {
      sr: start.row,
      sc: start.column,
      er: end.row,
      ec: end.column,
    });
  }

  setMarkerIsExclusive(id, exclusive) {
    return this.index.setExclusive(id, exclusive);
  }

  createMarker(range, params, suppressMarkerLayerUpdateEvents = false) {
    let id = this.delegate.getNextMarkerId();
    let marker = this.addMarker(id, range, params);
    this.delegate.markerCreated(this, marker);
    if (!suppressMarkerLayerUpdateEvents) {
      this.delegate.markersUpdated(this);
    }
    marker.trackDestruction = this.trackDestructionInOnDidCreateMarkerCallbacks ?? false;
    if (this.emitCreateMarkerEvents) {
      this.emitter.emit("did-create-marker", marker);
    }
    marker.trackDestruction = false;
    return marker;
  }

  /**
   * @category Internal
   */
  addMarker(id, range, params) {
    id = parseInt(id);
    range = Range.fromObject(range);
    Point.assertValid(range.start);
    Point.assertValid(range.end);
    this.index.insert(id, range.start, range.end);
    this.historyShadow?.set(id, {
      sr: range.start.row,
      sc: range.start.column,
      er: range.end.row,
      ec: range.end.column,
    });
    const marker = new Marker(id, this, range, params);
    this.markersById.set(id, marker);
    return marker;
  }

  emitUpdateEvent() {
    return this.emitter.emit("did-update");
  }
}

function validateTrackedRanges(result, touched) {
  if (!Array.isArray(result)) throw new TypeError("A range tracker must return an array");
  const ranges = new Map();
  for (const entry of result) {
    if (!entry || !touched.has(entry.id) || ranges.has(entry.id)) {
      throw new TypeError("A range tracker must return unique ids from its input");
    }
    let range = null;
    if (entry.range != null) {
      const start = Point.fromObject(
        Array.isArray(entry.range) ? entry.range[0] : entry.range.start,
      );
      const end = Point.fromObject(Array.isArray(entry.range) ? entry.range[1] : entry.range.end);
      for (const point of [start, end]) {
        for (const coordinate of [point.row, point.column]) {
          if (!Number.isInteger(coordinate) || coordinate < 0 || coordinate > 0xffffffff) {
            throw new TypeError("A tracked range must have finite nonnegative integer coordinates");
          }
        }
      }
      if (start.compare(end) > 0) throw new TypeError("A tracked range must not be inverted");
      range = Range(start, end);
    }
    ranges.set(entry.id, range);
  }
  return ranges;
}

function applyInvalidation(marker, destroyInvalidatedMarkers) {
  if (destroyInvalidatedMarkers) {
    marker.destroy();
  } else {
    marker.valid = false;
    marker.refreshHistoryProps();
  }
}

function filterSet(set1, set2) {
  if (set1) {
    intersectSet(set1, set2);
    return set1;
  } else {
    return set2;
  }
}

module.exports = MarkerLayer;
