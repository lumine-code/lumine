const completeCleanup = require("../../base/complete-cleanup");
const valuesEqual = require("../../base/values-equal");
const { Emitter, Disposable } = require("@lumine-code/event-kit");
const Point = require("../../text/point");
const Range = require("../../text/range");
const markerEvents = require("./marker-events");

const OptionKeys = new Set(["reversed", "tailed", "invalidate", "exclusive"]);
const EMPTY_PROPERTIES = Object.freeze({});

// Screen-coordinate translation options accepted by the DisplayMarkerLayer
// marking methods; they affect coordinate translation only and are never
// marker state, so they must not be stored as custom properties.
const TranslationOptionKeys = new Set(["clipDirection", "skipSoftWrapIndentation"]);

/**
 * @public
 * @status extended
 *
 * Represents a buffer annotation that remains logically stationary
 * even as the buffer changes. This is used to represent cursors, folds, snippet
 * targets, misspelled words, and anything else that needs to track a logical
 * location in the buffer over time.
 *
 * Create markers with {@link TextBuffer#markRange}, {@link TextBuffer#markPosition},
 * or the corresponding {@link MarkerLayer} methods rather than constructing them directly.
 * For screen coordinates and editor decorations, use {@link DisplayMarker} instead.
 *
 * ### Head and Tail
 * Markers always have a *head* and sometimes have a *tail*. If you think of a
 * marker as an editor selection, the tail is the part that's stationary and the
 * head is the part that moves when the mouse is moved. A marker without a tail
 * always reports an empty range at the head position. A marker with a head position
 * greater than the tail is in a "normal" orientation. If the head precedes the
 * tail the marker is in a "reversed" orientation.
 *
 * ### Validity
 * Markers are considered *valid* when they are first created. Depending on the
 * invalidation strategy you choose, certain changes to the buffer can cause a
 * marker to become invalid, for example if the text surrounding the marker is
 * deleted. See {@link TextBuffer#markRange} for invalidation strategies.
 */
class Marker {
  static extractParams(inputParams) {
    const outputParams = {};
    if (inputParams != null) {
      for (const key of Object.keys(inputParams)) {
        if (OptionKeys.has(key)) {
          outputParams[key] = inputParams[key];
        } else if (!TranslationOptionKeys.has(key)) {
          if (outputParams.properties == null) {
            outputParams.properties = {};
          }
          outputParams.properties[key] = inputParams[key];
        }
      }
    }
    return outputParams;
  }

  constructor(id, layer, _range, params, exclusivitySet = false) {
    // The `_range` parameter is kept in place just to keep the API stable,
    // but it's not used; the marker asks its layer for its range later on
    // via `::getRange`.
    this.id = id;
    this.layer = layer;
    ({
      tailed: this.tailed,
      reversed: this.reversed,
      valid: this.valid,
      invalidate: this.invalidate,
      exclusive: this.exclusive,
      properties: this.properties,
    } = params);
    this._emitter = null;
    this.positionGeneration = 0;
    this.changeEventDepth = 0;
    if (this.tailed == null) {
      this.tailed = true;
    }
    if (this.reversed == null) {
      this.reversed = false;
    }
    if (this.valid == null) {
      this.valid = true;
    }
    if (this.invalidate == null) {
      this.invalidate = "overlap";
    }
    // Updates replace the entire property object. Bare markers can share
    // the empty value while snapshots retain any supplied object by identity.
    this.properties = this.properties == null ? EMPTY_PROPERTIES : Object.freeze(this.properties);
    this.hasChangeObservers = false;
    if (!exclusivitySet) {
      this.layer.setMarkerIsExclusive(this.id, this.isExclusive());
    }
    this.refreshHistoryProps();
  }

  // Large patches and syntax results can have thousands of ranges that are
  // only ever queried through their layer.
  get emitter() {
    return (this._emitter ??= new Emitter());
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the marker is destroyed.
   *
   * @param {Function} callback - to be called when the marker is destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    if (this.isDestroyed()) return new Disposable();
    this.layer.markersWithDestroyListeners.add(this);
    const subscription = this.emitter.on("did-destroy", callback);
    return new Disposable(() => {
      subscription.dispose();
      if (this.emitter.listenerCountForEventName("did-destroy") === 0) {
        this.layer.markersWithDestroyListeners.delete(this);
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the state of the marker changes.
   *
   * @param {Function} callback - to be called when the marker changes.
   * @param {Object} callback.event - with the following keys:
   * @param {Point} callback.event.oldHeadPosition - representing the former head position
   * @param {Point} callback.event.newHeadPosition - representing the new head position
   * @param {Point} callback.event.oldTailPosition - representing the former tail position
   * @param {Point} callback.event.newTailPosition - representing the new tail position
   * @param {Boolean} callback.event.wasValid - indicating whether the marker was valid before the change
   * @param {Boolean} callback.event.isValid - indicating whether the marker is now valid
   * @param {Boolean} callback.event.hadTail - indicating whether the marker had a tail before the change
   * @param {Boolean} callback.event.hasTail - indicating whether the marker now has a tail
   * @param {Object} callback.event.oldProperties - containing the marker's custom properties before the change.
   * @param {Object} callback.event.newProperties - containing the marker's custom properties after the change.
   * @param {Boolean} callback.event.textChanged - indicating whether this change was caused by a textual change to the buffer or whether the marker was manipulated directly via its public API.
   * @param {String} callback.event.origin - `edit`, `undo`, `redo`, `reload`, or `mixed`; identifies history replay and buffer reloads independently of `textChanged`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback) {
    if (this.isDestroyed()) return new Disposable();
    if (!this.hasChangeObservers) {
      this.previousEventState = this.getSnapshot(this.getRange());
      this.hasChangeObservers = true;
      this.layer.markersWithChangeListeners.add(this);
    }
    const subscription = this.emitter.on("did-change", callback);
    return new Disposable(() => {
      subscription.dispose();
      if (this.emitter.listenerCountForEventName("did-change") === 0) {
        this.previousEventState = null;
        this.hasChangeObservers = false;
        this.layer.markersWithChangeListeners.delete(this);
      }
    });
  }

  /**
   * @category Marker Ranges
   */

  /**
   * @public
   * @status public
   *
   * Get the current immutable buffer range of this marker.
   *
   * @returns {Range} current {@link Range} of the marker. The range is immutable.
   */
  getRange() {
    return this.layer.getMarkerRange(this.id);
  }

  /**
   * @public
   * @status public
   *
   * Sets the range of the marker.
   *
   * @param {Range|Array<Point|Array<Number>>|Object} range - A {@link Range} or range-compatible `Array`. The range will be clipped before it is assigned.
   * @param {Object} [params] - An `Object` with the following keys:
   * @param {Boolean} [params.reversed] - indicating place the head at the earlier endpoint; omission preserves the current orientation.
   * @param {Boolean} [params.exclusive] - Keep endpoint insertions outside the marked range. Omission preserves the current exclusivity setting.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setRange(range, params) {
    if (params == null) {
      params = {};
    }
    return this.update(this.getRange(), {
      reversed: params.reversed,
      tailed: true,
      range: Range.fromObject(range, true),
      exclusive: params.exclusive,
    });
  }

  /**
   * @public
   * @status public
   *
   * Get the head position of this marker.
   *
   * @returns {Point} representing the marker's current head position.
   */
  getHeadPosition() {
    if (this.reversed) {
      return this.getStartPosition();
    } else {
      return this.getEndPosition();
    }
  }

  /**
   * @public
   * @status public
   *
   * Sets the head position of the marker.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or point-compatible `Array`. The position will be clipped before it is assigned.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setHeadPosition(position) {
    position = Point.fromObject(position);
    const oldRange = this.getRange();
    const params = {};

    if (this.hasTail()) {
      if (this.isReversed()) {
        if (position.isLessThan(oldRange.end)) {
          params.range = new Range(position, oldRange.end);
        } else {
          params.reversed = false;
          params.range = new Range(oldRange.end, position);
        }
      } else {
        if (position.isLessThan(oldRange.start)) {
          params.reversed = true;
          params.range = new Range(position, oldRange.start);
        } else {
          params.range = new Range(oldRange.start, position);
        }
      }
    } else {
      params.range = new Range(position, position);
    }
    return this.update(oldRange, params);
  }

  /**
   * @public
   * @status public
   *
   * Get the tail position, or the head position when there is no tail.
   *
   * @returns {Point} representing the marker's current tail position. If the marker has no tail, the head position will be returned instead.
   */
  getTailPosition() {
    if (this.reversed) {
      return this.getEndPosition();
    } else {
      return this.getStartPosition();
    }
  }

  /**
   * @public
   * @status public
   *
   * Sets the tail position of the marker. If the marker doesn't have a
   * tail, it will after calling this method.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or point-compatible `Array`. The position will be clipped before it is assigned.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setTailPosition(position) {
    position = Point.fromObject(position);
    const oldRange = this.getRange();
    const params = { tailed: true };

    if (this.reversed) {
      if (position.isLessThan(oldRange.start)) {
        params.reversed = false;
        params.range = new Range(position, oldRange.start);
      } else {
        params.range = new Range(oldRange.start, position);
      }
    } else {
      if (position.isLessThan(oldRange.end)) {
        params.range = new Range(position, oldRange.end);
      } else {
        params.reversed = true;
        params.range = new Range(oldRange.end, position);
      }
    }

    return this.update(oldRange, params);
  }

  /**
   * @public
   * @status public
   *
   * Get the earlier endpoint of this marker.
   *
   * @returns {Point} representing the start position of the marker, which could be the head or tail position, depending on its orientation.
   */
  getStartPosition() {
    return this.layer.getMarkerStartPosition(this.id);
  }

  /**
   * @public
   * @status public
   *
   * Get the later endpoint of this marker.
   *
   * @returns {Point} representing the end position of the marker, which could be the head or tail position, depending on its orientation.
   */
  getEndPosition() {
    return this.layer.getMarkerEndPosition(this.id);
  }

  /**
   * @public
   * @status public
   *
   * Removes the marker's tail. After calling the marker's head position
   * will be reported as its current tail position until the tail is planted
   * again.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  clearTail() {
    if (!this.tailed && !this.reversed) return false;
    return this.collapseToPoint(this.getHeadPosition());
  }

  collapseToPoint(position) {
    return this.update(this.getRange(), {
      tailed: false,
      reversed: false,
      range: Range(position, position),
    });
  }

  /**
   * @public
   * @status public
   *
   * Plants the marker's tail at the current head position. After calling
   * the marker's tail position will be its head position at the time of the
   * call, regardless of where the marker's head is moved.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  plantTail() {
    if (!this.hasTail()) {
      const headPosition = this.getHeadPosition();
      return this.update(this.getRange(), {
        tailed: true,
        range: new Range(headPosition, headPosition),
      });
    }
  }

  /**
   * @category Marker Details
   */

  /**
   * @public
   * @status public
   *
   * Determine whether the head precedes the tail.
   *
   * @returns {Boolean} indicating whether the head precedes the tail.
   */
  isReversed() {
    return this.tailed && this.reversed;
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this marker has a tail.
   *
   * @returns {Boolean} indicating whether the marker has a tail.
   */
  hasTail() {
    return this.tailed;
  }

  /**
   * @public
   * @status public
   *
   * Is the marker valid?
   *
   * @returns {Boolean}
   */
  isValid() {
    return !this.isDestroyed() && this.valid;
  }

  /**
   * @public
   * @status public
   *
   * Is the marker destroyed?
   *
   * @returns {Boolean}
   */
  isDestroyed() {
    return !this.layer.hasMarker(this.id);
  }

  /**
   * @public
   * @status public
   *
   * Determine whether insertions at the endpoints stay outside this marker.
   *
   * @returns {Boolean} Whether insertions at either endpoint remain outside the marked range.
   */
  isExclusive() {
    if (this.exclusive != null) {
      return this.exclusive;
    } else {
      return this.getInvalidationStrategy() === "inside" || !this.hasTail();
    }
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this marker has the same range and options as another.
   *
   * @param {Marker} other - other marker
   * @returns {Boolean} indicating whether this marker is equivalent to another marker, meaning they have the same range and options.
   * @category Comparison
   */
  isEqual(other) {
    return (
      this.invalidate === other.invalidate &&
      this.tailed === other.tailed &&
      this.reversed === other.reversed &&
      this.exclusive === other.exclusive &&
      valuesEqual(this.properties, other.properties) &&
      this.getRange().isEqual(other.getRange())
    );
  }

  /**
   * @public
   * @status public
   *
   * Get the invalidation strategy for this marker.
   *
   * Valid values include: `never`, `surround`, `overlap`, `inside`, and `touch`.
   *
   * @returns {String}
   */
  getInvalidationStrategy() {
    return this.invalidate;
  }

  /**
   * @category Properties
   */

  /**
   * @public
   * @status public
   *
   * Get the custom properties associated with this marker.
   *
   * @returns {Object} containing any custom properties associated with the marker.
   */
  getProperties() {
    return this.properties;
  }

  /**
   * @public
   * @status public
   *
   * Merges an `Object` containing new properties into the marker's
   * existing properties.
   *
   * @param {Object} properties
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setProperties(properties) {
    return this.update(this.getRange(), {
      properties: { ...this.properties, ...properties },
    });
  }

  /**
   * @category Lifecycle
   */

  /**
   * @public
   * @status public
   *
   * Creates and returns a new `Marker` with the same properties as this
   * marker.
   *
   * @param {Object} [options] - Marker options and custom properties to override in the copy.
   * @returns {Marker} A new marker on the same layer.
   */
  copy(options = {}) {
    const snapshot = this.getSnapshot(null, false);
    options = Marker.extractParams(options);
    return this.layer.createMarker(this.getRange(), {
      ...snapshot,
      ...options,
      properties: { ...snapshot.properties, ...options.properties },
    });
  }

  /**
   * @public
   * @status public
   *
   * Destroy the marker and notify its destruction observers.
   * @param {Boolean} [suppressMarkerLayerUpdateEvents=false] - Suppress this destruction's marker-layer update notification.
   * @returns {void}
   */
  destroy(suppressMarkerLayerUpdateEvents) {
    if (this.isDestroyed()) {
      return;
    }

    if (this.trackDestruction) {
      this.destroyStackTrace = new Error().stack;
    }

    if (!this._emitter) return this.layer.destroyMarker(this, suppressMarkerLayerUpdateEvents);

    return completeCleanup(
      [
        () => this.layer.destroyMarker(this, suppressMarkerLayerUpdateEvents),
        () => {
          const notify = () =>
            completeCleanup(
              [() => this.emitter.emit("did-destroy"), () => this.clearObservers()],
              "Marker destruction observers failed",
            );
          if (!markerEvents.defer(this.layer.delegate, notify)) notify();
        },
      ],
      "Marker destruction observers failed",
    );
  }

  /**
   * @category Comparison
   */

  /**
   * @public
   * @status public
   *
   * Compares this marker to another based on their ranges.
   *
   * @param {Marker} other
   * @returns {Number} The range ordering: earlier starts sort first, then longer ranges.
   */
  compare(other) {
    if (other.layer !== this.layer) return this.getRange().compare(other.getRange());
    return this.layer.compareMarkers(this.id, other.id);
  }

  /**
   * @category Range Queries
   */

  /**
   * @public
   * @status public
   *
   * Determine whether this marker contains a buffer position.
   *
   * @param {Point|Array<Number>|Object} point - A {@link Point} or point-compatible `Array`
   * @returns {Boolean} indicating whether the marker's range contains the given point.
   */
  containsPoint(point) {
    return this.getRange().containsPoint(point);
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this marker contains a buffer range.
   *
   * @param {Range|Array<Point|Array<Number>>|Object} range - A {@link Range} or range-compatible `Array`
   * @returns {Boolean} indicating whether the marker's range contains the given range.
   */
  containsRange(range) {
    return this.getRange().containsRange(range);
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this marker intersects a buffer row.
   *
   * @param {Number} row - A row `Number`
   * @returns {Boolean} indicating whether the marker's range intersects the given row.
   */
  intersectsRow(row) {
    return this.getRange().intersectsRow(row);
  }

  // Returns whether this marker matches the given parameters. The parameters
  // are the same as {@link MarkerLayer#findMarkers}.
  matchesParams(params) {
    for (const key of Object.keys(params)) {
      if (!this.matchesParam(key, params[key])) {
        return false;
      }
    }
    return true;
  }

  // Returns whether this marker matches the given parameter name and value.
  // The parameters are the same as {@link MarkerLayer#findMarkers}.
  matchesParam(key, value) {
    switch (key) {
      case "startPosition":
        return this.getStartPosition().isEqual(value);
      case "endPosition":
        return this.getEndPosition().isEqual(value);
      case "containsPoint":
      case "containsPosition":
        return this.containsPoint(value);
      case "containsRange":
        return this.containsRange(value);
      case "startRow":
        return this.getStartPosition().row === value;
      case "endRow":
        return this.getEndPosition().row === value;
      case "intersectsRow":
        return this.intersectsRow(value);
      case "invalidate":
      case "reversed":
      case "tailed":
        return this[key] === value;
      case "valid":
        return this.isValid() === value;
      default:
        return valuesEqual(this.properties[key], value);
    }
  }

  update(
    oldRange,
    { range, reversed, tailed, valid, exclusive, properties },
    textChanged = false,
    suppressMarkerLayerUpdateEvents = false,
    origin = "edit",
  ) {
    if (this.isDestroyed()) {
      return;
    }

    oldRange = Range.fromObject(oldRange);
    if (range != null) {
      range = Range.fromObject(range);
    }

    const wasExclusive = this.isExclusive();
    let updated = false;
    let positionsChanged = false;
    let propertiesChanged = false;

    if (range != null && !range.isEqual(oldRange)) {
      this.layer.setMarkerRange(this.id, range);
      // The layer clips the range to the buffer's bounds; re-read it so change
      // events report the marker's actual positions.
      range = this.getRange();
      updated = true;
      positionsChanged = true;
    }

    if (reversed != null && reversed !== this.reversed) {
      this.reversed = reversed;
      updated = true;
      positionsChanged = true;
    }

    if (tailed != null && tailed !== this.tailed) {
      this.tailed = tailed;
      updated = true;
      positionsChanged = true;
    }

    if (valid != null && valid !== this.valid) {
      this.valid = valid;
      updated = true;
    }

    if (exclusive != null && exclusive !== this.exclusive) {
      this.exclusive = exclusive;
      updated = true;
    }

    if (wasExclusive !== this.isExclusive()) {
      this.layer.setMarkerIsExclusive(this.id, this.isExclusive());
      updated = true;
    }

    if (properties != null && !valuesEqual(properties, this.properties)) {
      this.properties = Object.freeze(properties);
      propertiesChanged = true;
      updated = true;
    }

    if (positionsChanged) {
      this.positionGeneration++;
      // Include direction-only changes before any observer can read the layer.
      this.layer.markerPositionGeneration++;
    }
    if (updated) this.refreshHistoryProps();
    this.emitChangeEvent(range ?? oldRange, textChanged, propertiesChanged, origin);
    if (updated && !suppressMarkerLayerUpdateEvents) {
      this.layer.markerUpdated();
    }
    return updated;
  }

  // The marker's non-positional state, pre-frozen for history snapshots. A
  // layer shares this object across snapshots until a property changes. Range
  // is deliberately absent — positions come from the layer's shadow ranges,
  // so moving a marker alone does not copy its property block.
  refreshHistoryProps() {
    if (this.layer.historyShadow) {
      const previous = this.historyProps;
      if (
        !previous ||
        previous.properties !== this.properties ||
        previous.reversed !== this.reversed ||
        previous.tailed !== this.tailed ||
        previous.valid !== this.valid ||
        previous.invalidate !== this.invalidate ||
        previous.exclusive !== this.exclusive
      ) {
        this.historyProps = this.getSnapshot(null);
      }
      this.layer.historyProperties.set(this.id, this.historyProps);
    }
  }

  getSnapshot(range, includeMarker = true) {
    const snapshot = {
      range,
      properties: this.properties,
      reversed: this.reversed,
      tailed: this.tailed,
      valid: this.valid,
      invalidate: this.invalidate,
      exclusive: this.exclusive,
    };
    if (includeMarker) {
      snapshot.marker = this;
    }
    return Object.freeze(snapshot);
  }

  // Publication guards can run several times for the same edit, including
  // after user callbacks. Compare live state without copying every range
  // and freezing a second snapshot on each pass.
  matchesSnapshot(state) {
    return (
      this.properties === state.properties &&
      this.reversed === state.reversed &&
      this.tailed === state.tailed &&
      this.valid === state.valid &&
      this.invalidate === state.invalidate &&
      this.exclusive === state.exclusive &&
      this.layer.index.matchesRange(this.id, state.range)
    );
  }

  toString() {
    return `[Marker ${this.id}, ${this.getRange()}]`;
  }

  /**
   * @category Private
   */

  inspect() {
    return this.toString();
  }

  // A prepared edit may still roll back, keeping these subscriptions live.
  retireChangeObservers() {
    if (!markerEvents.defer(this.layer.delegate, () => this.clearObservers()))
      this.clearObservers();
  }

  // History can reuse this object. A new observer needs a fresh snapshot
  // and a new registration in its layer.
  clearObservers() {
    this.emitter.clear();
    this.hasChangeObservers = false;
    this.previousEventState = null;
  }

  matchesEventState(sr, sc, er, ec) {
    const state = this.previousEventState;
    return (
      state &&
      state.valid === this.valid &&
      state.tailed === this.tailed &&
      state.reversed === this.reversed &&
      sr === state.range.start.row &&
      sc === state.range.start.column &&
      er === state.range.end.row &&
      ec === state.range.end.column
    );
  }

  emitChangeEvent(currentRange, textChanged, propertiesChanged, origin = "edit") {
    if (!this.hasChangeObservers) return;
    if (
      markerEvents.change(
        this.layer.delegate,
        this,
        { textChanged, propertiesChanged, origin },
        (event) =>
          this.emitChangeEventNow(null, event.textChanged, event.propertiesChanged, event.origin),
      )
    )
      return;
    return this.emitChangeEventNow(currentRange, textChanged, propertiesChanged, origin);
  }

  emitChangeEventNow(currentRange, textChanged, propertiesChanged, origin = "edit") {
    let newHeadPosition, newTailPosition, oldHeadPosition, oldTailPosition;
    if (!this.hasChangeObservers) {
      return;
    }
    const oldState = this.previousEventState;

    if (currentRange == null) {
      currentRange = this.getRange();
    }

    if (
      !propertiesChanged &&
      this.matchesEventState(
        currentRange.start.row,
        currentRange.start.column,
        currentRange.end.row,
        currentRange.end.column,
      )
    ) {
      return false;
    }

    const newState = (this.previousEventState = this.getSnapshot(currentRange));

    if (oldState.reversed) {
      oldHeadPosition = oldState.range.start;
      oldTailPosition = oldState.range.end;
    } else {
      oldHeadPosition = oldState.range.end;
      oldTailPosition = oldState.range.start;
    }

    if (newState.reversed) {
      newHeadPosition = newState.range.start;
      newTailPosition = newState.range.end;
    } else {
      newHeadPosition = newState.range.end;
      newTailPosition = newState.range.start;
    }

    this.changeEventDepth++;
    try {
      this.emitter.emit("did-change", {
        wasValid: oldState.valid,
        isValid: newState.valid,
        hadTail: oldState.tailed,
        hasTail: newState.tailed,
        oldProperties: oldState.properties,
        newProperties: newState.properties,
        oldHeadPosition,
        newHeadPosition,
        oldTailPosition,
        newTailPosition,
        textChanged,
        origin,
      });
    } finally {
      this.changeEventDepth--;
    }
    return true;
  }
}

module.exports = Marker;
