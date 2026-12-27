const { Emitter, Disposable } = require("@lumine-code/event-kit");
const valuesEqual = require("../../base/values-equal");
const Range = require("../../text/range");
const completeCleanup = require("../../base/complete-cleanup");
const markerEvents = require("../markers/marker-events");
const allowHiddenScreenDeferral = () => false;

/**
 * @public
 * @status essential
 *
 * Represents a buffer annotation that remains logically stationary
 * even as the buffer changes. This is used to represent cursors, folds, snippet
 * targets, misspelled words, and anything else that needs to track a logical
 * location in the buffer over time.
 *
 * ### DisplayMarker Creation
 *
 * Use {@link DisplayMarkerLayer#markBufferRange} or {@link DisplayMarkerLayer#markScreenRange}
 * rather than creating Markers directly.
 *
 * ### Head and Tail
 *
 * Markers always have a *head* and sometimes have a *tail*. If you think of a
 * marker as an editor selection, the tail is the part that's stationary and the
 * head is the part that moves when the mouse is moved. A marker without a tail
 * always reports an empty range at the head position. A marker with a head position
 * greater than the tail is in a "normal" orientation. If the head precedes the
 * tail the marker is in a "reversed" orientation.
 *
 * ### Validity
 *
 * Markers are considered *valid* when they are first created. Depending on the
 * invalidation strategy you choose, certain changes to the buffer can cause a
 * marker to become invalid, for example if the text surrounding the marker is
 * deleted. The strategies, in order of descending fragility:
 *
 * * __never__: The marker is never marked as invalid. This is a good choice for
 *   markers representing selections in an editor.
 * * __surround__: The marker is invalidated by changes that completely surround it.
 * * __overlap__: The marker is invalidated by changes that surround the
 *   start or end of the marker. This is the default.
 * * __inside__: The marker is invalidated by changes that extend into the
 *   inside of the marker. Changes that end at the marker's start or
 *   start at the marker's end do not invalidate the marker.
 * * __touch__: The marker is invalidated by a change that touches the marked
 *   region in any way, including changes that end at the marker's
 *   start or start at the marker's end. This is the most fragile strategy.
 *
 * See {@link TextBuffer#markRange} for usage.
 */
class DisplayMarker {
  /**
   * @category Lifecycle
   */

  constructor(layer, bufferMarker) {
    this.layer = layer;
    this.bufferMarker = bufferMarker;
    ({ id: this.id } = this.bufferMarker);
    this.hasChangeObservers = false;
    this.exactChangeObserverCount = 0;
    this.screenPositionPolicies = null;
    this.screenChangeDeferred = false;
    this.emitter = new Emitter();
    this.bufferMarkerSubscription = null;
  }

  /**
   * @public
   * @status essential
   *
   * Destroy the marker and notify {@link #onDidDestroy} subscribers. Once
   * destroyed, a marker cannot be restored by undo/redo operations.
   */
  destroy() {
    if (!this.isDestroyed()) {
      this.bufferMarker.destroy();
    }
  }

  didDestroyBufferMarker() {
    if (
      markerEvents.defer(this.bufferMarker.layer.delegate, () =>
        completeCleanup(
          [
            () => this.emitter.emit("did-destroy"),
            () => this.emitter.dispose(),
            () => this.bufferMarkerSubscription?.dispose(),
          ],
          "Display marker destruction observers failed",
        ),
      )
    ) {
      this.layer.didDestroyMarker(this);
      return;
    }
    completeCleanup(
      [
        () => this.emitter.emit("did-destroy"),
        () => this.layer.didDestroyMarker(this),
        () => this.emitter.dispose(),
        () => this.bufferMarkerSubscription?.dispose(),
      ],
      "Display marker destruction observers failed",
    );
  }

  /**
   * @public
   * @status essential
   *
   * Creates and returns a new {@link DisplayMarker} with the same properties as
   * this marker.
   *
   * {@link Selection} markers (markers with a custom property `type: "selection"`)
   * should be copied with a different `type` value, for example with
   * `marker.copy({type: null})`. Otherwise, the new marker's selection will
   * be merged with this marker's selection, and an `undefined` value will be
   * returned.
   *
   * @param {Object} [params] - properties to associate with the new marker. The new marker's properties are computed by extending this marker's properties with `params`.
   * @returns {DisplayMarker|undefined} The copied marker, or `undefined` when it was merged into a selection.
   */
  copy(params) {
    return this.layer.getMarker(this.bufferMarker.copy(params).id);
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the state of the marker changes.
   *
   * @param {Function} callback - to be called when the marker changes.
   * @param {Object} callback.event - with the following keys:
   * @param {Point} callback.event.oldHeadBufferPosition - representing the former head buffer position
   * @param {Point} callback.event.newHeadBufferPosition - representing the new head buffer position
   * @param {Point} callback.event.oldTailBufferPosition - representing the former tail buffer position
   * @param {Point} callback.event.newTailBufferPosition - representing the new tail buffer position
   * @param {Point} callback.event.oldHeadScreenPosition - representing the former head screen position
   * @param {Point} callback.event.newHeadScreenPosition - representing the new head screen position
   * @param {Point} callback.event.oldTailScreenPosition - representing the former tail screen position
   * @param {Point} callback.event.newTailScreenPosition - representing the new tail screen position
   * @param {Boolean} callback.event.wasValid - indicating whether the marker was valid before the change
   * @param {Boolean} callback.event.isValid - indicating whether the marker is now valid
   * @param {Boolean} callback.event.hadTail - indicating whether the marker had a tail before the change
   * @param {Boolean} callback.event.hasTail - indicating whether the marker now has a tail
   * @param {Object} callback.event.oldProperties - containing the marker's custom properties before the change.
   * @param {Object} callback.event.newProperties - containing the marker's custom properties after the change.
   * @param {Boolean} callback.event.textChanged - indicating whether this change was caused by a textual change to the buffer or whether the marker was manipulated directly via its public API.
   * @param {String} callback.event.origin - `edit`, `undo`, `redo`, `reload`, or `mixed`; identifies history replay and buffer reloads independently of `textChanged`.
   * @param {Object} [options]
   * @param {Boolean} [options.deferScreenPositionsWhenHidden=false] - Allow buffer-only notifications to omit screen positions while the owning editor is hidden and its screen index is cold. A later notification provides the settled screen positions.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback, { deferScreenPositionsWhenHidden, needsScreenPositions } = {}) {
    if (this.isDestroyed()) return new Disposable();
    const policy =
      needsScreenPositions || (deferScreenPositionsWhenHidden ? allowHiddenScreenDeferral : null);
    if (!this.hasChangeObservers) {
      this.oldHeadBufferPosition = this.getHeadBufferPosition().freeze();
      this.oldTailBufferPosition = this.getTailBufferPosition().freeze();
      const displayLayer = this.layer.displayLayer;
      this.screenChangeDeferred = Boolean(
        policy &&
        displayLayer.shouldDeferMarkerScreenPositions(
          this.oldHeadBufferPosition,
          this.oldTailBufferPosition,
        ) &&
        !policy(),
      );
      if (this.screenChangeDeferred) {
        this.oldHeadScreenPosition = null;
        this.oldTailScreenPosition = null;
        displayLayer.notifyObserversIfMarkerScreenPositionsChanged();
      } else {
        this.oldHeadScreenPosition = this.getHeadScreenPosition().freeze();
        this.oldTailScreenPosition = this.getTailScreenPosition().freeze();
      }
      this.wasValid = this.isValid();
      this.hadTail = this.hasTail();
      this.oldProperties = this.getProperties();
      this.stampPositionCacheGenerations();
      this.bufferMarkerSubscription = this.bufferMarker.onDidChange((event) =>
        this.notifyObservers(event),
      );
      this.hasChangeObservers = true;
    }
    if (this.screenChangeDeferred && (!policy || policy())) this.refreshScreenChangeSnapshot();
    const subscription = this.emitter.on("did-change", callback);
    const replay = deferScreenPositionsWhenHidden
      ? this.emitter.on("did-refresh-screen", callback)
      : null;
    // Keep distinct entries for subscriptions that share the same predicate.
    const conditional = policy && { policy };
    if (conditional) (this.screenPositionPolicies ??= new Set()).add(conditional);
    else this.exactChangeObserverCount++;
    return new Disposable(() => {
      replay?.dispose();
      subscription.dispose();
      if (conditional) this.screenPositionPolicies.delete(conditional);
      else this.exactChangeObserverCount--;
      if (!this.emitter.disposed && this.emitter.listenerCountForEventName("did-change") === 0) {
        this.bufferMarkerSubscription?.dispose();
        this.bufferMarkerSubscription = null;
        this.hasChangeObservers = false;
        this.screenChangeDeferred = false;
        this.screenChangeSnapshotCurrent = false;
      }
    });
  }

  /**
   * @public
   * @status extended
   *
   * Observe changes to a marker's buffer state without resolving screen positions.
   *
   * @param {Function} callback - Receives old and new buffer ranges and endpoints, validity, tail state, properties, and the change origin.
   * @returns {Disposable}
   */
  onDidChangeBufferRange(callback) {
    if (this.isDestroyed()) return new Disposable();
    const change = this.bufferMarker.onDidChange((event) => {
      const {
        oldHeadPosition: oldHeadBufferPosition,
        newHeadPosition: newHeadBufferPosition,
        oldTailPosition: oldTailBufferPosition,
        newTailPosition: newTailBufferPosition,
        ...state
      } = event;
      callback({
        ...state,
        oldHeadBufferPosition,
        newHeadBufferPosition,
        oldTailBufferPosition,
        newTailBufferPosition,
        oldBufferRange: new Range(oldHeadBufferPosition, oldTailBufferPosition),
        newBufferRange: new Range(newHeadBufferPosition, newTailBufferPosition),
      });
    });
    const disposable = new Disposable(() => {
      change.dispose();
      markerDestroyed.dispose();
      layerDestroyed.dispose();
    });
    const markerDestroyed = this.onDidDestroy(() => disposable.dispose());
    const layerDestroyed = this.layer.onDidDestroy(() => disposable.dispose());
    return disposable;
  }

  /**
   * @public
   * @status essential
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
      if (!this.emitter.disposed && this.emitter.listenerCountForEventName("did-destroy") === 0) {
        this.layer.markersWithDestroyListeners.delete(this);
      }
    });
  }

  /**
   * @category Marker Details
   */

  /**
   * @public
   * @status essential
   *
   * Determine whether this marker is valid.
   *
   * @returns {Boolean} indicating whether the marker is valid. Markers can be invalidated when a region surrounding them in the buffer is changed.
   */
  isValid() {
    return this.bufferMarker.isValid();
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this marker has been destroyed.
   *
   * @returns {Boolean} indicating whether the marker has been destroyed. A marker can be invalid without being destroyed, in which case undoing the invalidating operation would restore the marker. Once a marker is destroyed by calling {@link DisplayMarker#destroy}, no undo/redo operation can ever bring it back.
   */
  isDestroyed() {
    return this.layer.isDestroyed() || this.bufferMarker.isDestroyed();
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether the head precedes the tail.
   *
   * @returns {Boolean} indicating whether the head precedes the tail.
   */
  isReversed() {
    return this.bufferMarker.isReversed();
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether insertions at the endpoints stay outside this marker.
   *
   * @returns {Boolean} Whether insertions at either endpoint remain outside the marked range.
   */
  isExclusive() {
    return this.bufferMarker.isExclusive();
  }

  /**
   * @public
   * @status essential
   *
   * Get the invalidation strategy for this marker.
   *
   * Valid values include: `never`, `surround`, `overlap`, `inside`, and `touch`.
   *
   * @returns {String}
   */
  getInvalidationStrategy() {
    return this.bufferMarker.getInvalidationStrategy();
  }

  /**
   * @public
   * @status essential
   *
   * Get the custom properties associated with this marker.
   *
   * @returns {Object} containing any custom properties associated with the marker.
   * @category Properties
   */
  getProperties() {
    return this.bufferMarker.getProperties();
  }

  /**
   * @public
   * @status essential
   *
   * Merges an `Object` containing new properties into the marker's
   * existing properties.
   *
   * @param {Object} properties
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   * @category Properties
   */
  setProperties(properties) {
    return this.bufferMarker.setProperties(properties);
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this marker matches a marker-layer query.
   *
   * @param {Object} attributes
   * @returns {Boolean} whether this marker matches the given parameters. The parameters are the same as {@link DisplayMarkerLayer#findMarkers}.
   * @category Range Queries
   */
  matchesProperties(attributes) {
    return this.layer.findMarkers(attributes).includes(this);
  }

  /**
   * @category Comparison
   */

  /**
   * @public
   * @status essential
   *
   * Compares this marker to another based on their ranges.
   *
   * @param {DisplayMarker} otherMarker - The marker to compare.
   * @returns {Number} The ordering of this marker relative to `otherMarker`.
   */
  compare(otherMarker) {
    return this.bufferMarker.compare(otherMarker.bufferMarker);
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this marker has the same range and options as another.
   *
   * @param {DisplayMarker} other - other marker
   * @returns {Boolean} indicating whether this marker is equivalent to another marker, meaning they have the same range and options.
   */
  isEqual(other) {
    if (!(other instanceof this.constructor)) {
      return false;
    }
    return this.bufferMarker.isEqual(other.bufferMarker);
  }

  /**
   * @category Marker Ranges
   */

  /**
   * @public
   * @status essential
   *
   * Gets the buffer range of this marker.
   *
   * @returns {Range}
   */
  getBufferRange() {
    this.refreshBufferPositionCacheIfNeeded();
    if (this.hasCurrentBufferPositionCache()) {
      return new Range(this.oldHeadBufferPosition.copy(), this.oldTailBufferPosition.copy());
    }
    return this.bufferMarker.getRange();
  }

  matchesBufferRange(range) {
    this.refreshBufferPositionCacheIfNeeded();
    if (!this.hasCurrentBufferPositionCache()) return this.bufferMarker.getRange().isEqual(range);
    // Match Range's ordering even when a tailless marker hides its reversal.
    const reversed = this.oldHeadBufferPosition.compare(this.oldTailBufferPosition) < 0;
    return (
      this.oldHeadBufferPosition.isEqual(reversed ? range.start : range.end) &&
      this.oldTailBufferPosition.isEqual(reversed ? range.end : range.start)
    );
  }

  isBufferRangeEmpty() {
    // During column insertion the individual position caches are still dirty.
    // The index has already proved that every live range is a point.
    if (this.layer.bufferMarkerLayer.index.hasDistinctPointRows) return true;
    this.refreshBufferPositionCacheIfNeeded();
    return this.hasCurrentBufferPositionCache()
      ? this.oldHeadBufferPosition.isEqual(this.oldTailBufferPosition)
      : this.bufferMarker.getRange().isEmpty();
  }

  /**
   * @public
   * @status essential
   *
   * Gets the screen range of this marker.
   *
   * @returns {Range}
   */
  getScreenRange() {
    this.refreshScreenPositionCacheIfNeeded();
    if (this.hasCurrentScreenPositionCache()) {
      return new Range(this.oldHeadScreenPosition.copy(), this.oldTailScreenPosition.copy());
    }
    return this.layer.translateBufferRange(this.getBufferRange());
  }

  /**
   * @public
   * @status essential
   *
   * Modifies the buffer range of this marker.
   *
   * @param {Range|Array<Point|Array<Number>>|Object} bufferRange - The new {@link Range} to use
   * @param {Object} [properties] - Range options; custom properties are not updated by this method.
   * @param {Boolean} [properties.reversed] - If true, place the head at the earlier endpoint; omission preserves the current orientation.
   * @param {Boolean} [properties.exclusive] - Override endpoint insertion affinity when supplied.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setBufferRange(bufferRange, properties) {
    return this.bufferMarker.setRange(bufferRange, properties);
  }

  /**
   * @public
   * @status essential
   *
   * Modifies the screen range of this marker.
   *
   * @param {Range|Array<Point|Array<Number>>|Object} screenRange - The new {@link Range} to use
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {Boolean} [options.reversed] - If true, place the head at the earlier endpoint; omission preserves the current orientation.
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'` and applies to both ends of the range.
   * @param {Boolean} [options.exclusive] - Override endpoint insertion affinity when supplied.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setScreenRange(screenRange, options) {
    return this.setBufferRange(this.layer.translateScreenRange(screenRange, options), options);
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the buffer position of the marker's head.
   *
   * @returns {Point}
   */
  getHeadBufferPosition() {
    this.refreshBufferPositionCacheIfNeeded();
    if (this.hasCurrentBufferPositionCache()) return this.oldHeadBufferPosition.copy();
    return this.bufferMarker.getHeadPosition();
  }

  /**
   * @public
   * @status extended
   *
   * Sets the buffer position of the marker's head.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - The new {@link Point} to use
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setHeadBufferPosition(bufferPosition) {
    return this.bufferMarker.setHeadPosition(bufferPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the screen position of the marker's head.
   *
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Point} The marker's head screen position.
   */
  getHeadScreenPosition(options) {
    if (options == null) this.refreshScreenPositionCacheIfNeeded();
    if (this.hasCurrentScreenPositionCache() && options == null) {
      return this.oldHeadScreenPosition.copy();
    }
    return this.layer.translateBufferPosition(this.bufferMarker.getHeadPosition(), options);
  }

  /**
   * @public
   * @status extended
   *
   * Sets the screen position of the marker's head.
   *
   * @param {Point|Array<Number>|Object} screenPosition - The new {@link Point} to use
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setHeadScreenPosition(screenPosition, options) {
    return this.setHeadBufferPosition(this.layer.translateScreenPosition(screenPosition, options));
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the buffer position of the marker's tail.
   *
   * @returns {Point}
   */
  getTailBufferPosition() {
    this.refreshBufferPositionCacheIfNeeded();
    if (this.hasCurrentBufferPositionCache()) return this.oldTailBufferPosition.copy();
    return this.bufferMarker.getTailPosition();
  }

  /**
   * @public
   * @status extended
   *
   * Sets the buffer position of the marker's tail.
   *
   * @param {Point|Array<Number>|Object} bufferPosition - The new {@link Point} to use
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setTailBufferPosition(bufferPosition) {
    return this.bufferMarker.setTailPosition(bufferPosition);
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the screen position of the marker's tail.
   *
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Point} The marker's tail screen position.
   */
  getTailScreenPosition(options) {
    if (options == null) this.refreshScreenPositionCacheIfNeeded();
    if (this.hasCurrentScreenPositionCache() && options == null) {
      return this.oldTailScreenPosition.copy();
    }
    return this.layer.translateBufferPosition(this.bufferMarker.getTailPosition(), options);
  }

  /**
   * @public
   * @status extended
   *
   * Sets the screen position of the marker's tail.
   *
   * @param {Point|Array<Number>|Object} screenPosition - The new {@link Point} to use
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  setTailScreenPosition(screenPosition, options) {
    return this.bufferMarker.setTailPosition(
      this.layer.translateScreenPosition(screenPosition, options),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the buffer position of the marker's start. This will always be
   * less than or equal to the result of {@link DisplayMarker#getEndBufferPosition}.
   *
   * @returns {Point}
   */
  getStartBufferPosition() {
    this.refreshBufferPositionCacheIfNeeded();
    if (this.hasCurrentBufferPositionCache()) return this.getBufferRange().start;
    return this.bufferMarker.getStartPosition();
  }

  /**
   * @public
   * @status essential
   *
   * Retrieves the screen position of the marker's start. This will always be
   * less than or equal to the result of {@link DisplayMarker#getEndScreenPosition}.
   *
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Point} The marker's start screen position.
   */
  getStartScreenPosition(options) {
    return this.layer.translateBufferPosition(this.getStartBufferPosition(), options);
  }

  /**
   * @public
   * @status extended
   *
   * Retrieves the buffer position of the marker's end. This will always be
   * greater than or equal to the result of {@link DisplayMarker#getStartBufferPosition}.
   *
   * @returns {Point}
   */
  getEndBufferPosition() {
    this.refreshBufferPositionCacheIfNeeded();
    if (this.hasCurrentBufferPositionCache()) return this.getBufferRange().end;
    return this.bufferMarker.getEndPosition();
  }

  /**
   * @public
   * @status essential
   *
   * Retrieves the screen position of the marker's end. This will always be
   * greater than or equal to the result of {@link DisplayMarker#getStartScreenPosition}.
   *
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.clipDirection='closest'] - If `'backward'`, clips before an invalid position; if `'forward'`, clips after it; if `'closest'`, uses the nearest valid position. Defaults to `'closest'`.
   * @returns {Point} The marker's end screen position.
   */
  getEndScreenPosition(options) {
    return this.layer.translateBufferPosition(this.getEndBufferPosition(), options);
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether this marker has a tail.
   *
   * @returns {Boolean} indicating whether the marker has a tail.
   * @category Marker Details
   */
  hasTail() {
    return this.bufferMarker.hasTail();
  }

  /**
   * @public
   * @status extended
   *
   * Plants the marker's tail at the current head position. After calling
   * the marker's tail position will be its head position at the time of the
   * call, regardless of where the marker's head is moved.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  plantTail() {
    return this.bufferMarker.plantTail();
  }

  /**
   * @public
   * @status extended
   *
   * Removes the marker's tail. After calling the marker's head position
   * will be reported as its current tail position until the tail is planted
   * again.
   * @returns {Boolean|undefined} Whether the marker changed, or `undefined` when no update is attempted.
   */
  clearTail() {
    return this.bufferMarker.clearTail();
  }

  toString() {
    return `[Marker ${this.id}, bufferRange: ${this.getBufferRange()}, screenRange: ${this.getScreenRange()}}]`;
  }

  /**
   * @category Private
   */

  inspect() {
    return this.toString();
  }

  hasCurrentBufferPositionCache() {
    return (
      this.hasChangeObservers &&
      !this.layer.bufferMarkerPositionsDirty &&
      this.cachedBufferMarkerPositionGeneration === this.bufferMarker.positionGeneration &&
      this.cachedBufferLayerPositionGeneration === this.layer.bufferMarkerPositionGeneration
    );
  }

  hasCurrentScreenPositionCache() {
    return (
      this.hasCurrentBufferPositionCache() &&
      !this.screenChangeDeferred &&
      !this.layer.screenPositionsDirty &&
      this.cachedScreenPositionGeneration === this.layer.screenPositionGeneration
    );
  }

  refreshBufferPositionCacheIfNeeded() {
    // The cache also supplies the previous positions for change observers.
    // Earlier callbacks in a coordinated edit can read the live range before
    // either this marker or its backing marker has published that change.
    if (
      !this.hasChangeObservers ||
      this.hasCurrentBufferPositionCache() ||
      this.layer.bufferMarkerPositionsDirty ||
      this.bufferMarker.changeEventDepth > 0 ||
      markerEvents.hasPendingChange(this.bufferMarker.layer.delegate, this.bufferMarker, this)
    ) {
      return;
    }

    this.oldHeadBufferPosition = this.bufferMarker.getHeadPosition().freeze();
    this.oldTailBufferPosition = this.bufferMarker.getTailPosition().freeze();
    this.cachedBufferMarkerPositionGeneration = this.bufferMarker.positionGeneration;
    this.cachedBufferLayerPositionGeneration = this.layer.bufferMarkerPositionGeneration;
  }

  refreshScreenPositionCacheIfNeeded() {
    if (
      !this.hasChangeObservers ||
      this.screenChangeDeferred ||
      this.hasCurrentScreenPositionCache()
    )
      return;
    this.refreshBufferPositionCacheIfNeeded();
    if (
      !this.hasCurrentBufferPositionCache() ||
      this.layer.screenPositionsDirty ||
      this.bufferMarker.changeEventDepth > 0 ||
      markerEvents.hasPendingChange(this.bufferMarker.layer.delegate, this.bufferMarker, this)
    ) {
      return;
    }

    this.oldHeadScreenPosition = this.layer
      .translateBufferPosition(this.oldHeadBufferPosition)
      .freeze();
    this.oldTailScreenPosition = this.layer
      .translateBufferPosition(this.oldTailBufferPosition)
      .freeze();
    this.cachedScreenPositionGeneration = this.layer.screenPositionGeneration;
  }

  stampPositionCacheGenerations() {
    this.cachedBufferMarkerPositionGeneration = this.bufferMarker.positionGeneration;
    this.cachedBufferLayerPositionGeneration = this.layer.bufferMarkerPositionGeneration;
    this.cachedScreenPositionGeneration = this.layer.screenPositionGeneration;
  }

  refreshScreenChangeSnapshot() {
    if (!this.screenChangeDeferred || this.screenChangeSnapshotCurrent) return;
    this.oldHeadScreenPosition = this.layer
      .translateBufferPosition(this.bufferMarker.getHeadPosition())
      .freeze();
    this.oldTailScreenPosition = this.layer
      .translateBufferPosition(this.bufferMarker.getTailPosition())
      .freeze();
    this.screenChangeSnapshotCurrent = true;
  }

  canDeferScreenChange(head, tail) {
    if (
      this.exactChangeObserverCount > 0 ||
      !this.layer.displayLayer.shouldDeferMarkerScreenPositions(head, tail)
    )
      return false;
    if (this.screenPositionPolicies) {
      for (const { policy } of this.screenPositionPolicies) {
        if (policy()) return false;
      }
    }
    return true;
  }

  notifyObservers(change, origin = "edit") {
    if (!this.hasChangeObservers) return;
    const markerChange = change != null && typeof change === "object" ? change : null;
    if (
      markerEvents.change(
        this.bufferMarker.layer.delegate,
        this,
        {
          textChanged: markerChange ? markerChange.textChanged : Boolean(change),
          origin: markerChange?.origin ?? origin,
        },
        (event) => this.notifyObserversNow(Boolean(event.textChanged), event.origin),
      )
    )
      return;
    return this.notifyObserversNow(change, origin);
  }

  notifyObserversNow(change, origin = "edit") {
    if (!this.hasChangeObservers || this.layer.isDestroyed()) {
      return;
    }

    // A direct BufferMarker change cannot have changed the display mapping, so
    // an endpoint whose buffer position stayed put keeps its cached screen
    // position. The boolean form comes from DisplayMarkerLayer after folds or
    // wrapping changed; that path deliberately re-translates everything.
    const markerChange = change != null && typeof change === "object" ? change : null;
    const textChanged = markerChange ? markerChange.textChanged : Boolean(change);
    origin = markerChange?.origin ?? origin;
    const directMarkerChange = markerChange && !textChanged;
    // Always re-read. Text-change events can carry another edit session's
    // selection snapshot, and an earlier listener can move the BufferMarker
    // reentrantly before this listener receives a direct event.
    const newHeadBufferPosition = this.bufferMarker.getHeadPosition();
    const pointRows = textChanged && this.layer.bufferMarkerLayer.index.hasDistinctPointRows;
    const newTailBufferPosition = pointRows
      ? newHeadBufferPosition.copy()
      : this.bufferMarker.getTailPosition();
    const deferScreenChange =
      Boolean(markerChange || textChanged) &&
      this.canDeferScreenChange(newHeadBufferPosition, newTailBufferPosition);
    const canReuseScreenPosition =
      directMarkerChange &&
      !this.screenChangeDeferred &&
      !this.layer.bufferMarkerPositionsDirty &&
      !this.layer.screenPositionsDirty &&
      this.cachedBufferLayerPositionGeneration === this.layer.bufferMarkerPositionGeneration &&
      this.cachedScreenPositionGeneration === this.layer.screenPositionGeneration;
    let newHeadScreenPosition, newTailScreenPosition;
    if (!deferScreenChange) {
      const reuseHead =
        canReuseScreenPosition && newHeadBufferPosition.isEqual(this.oldHeadBufferPosition);
      newHeadScreenPosition = reuseHead
        ? this.oldHeadScreenPosition
        : pointRows
          ? this.layer.displayLayer.translateCursorPosition(
              newHeadBufferPosition,
              this.layer.projectionOptions,
            )
          : this.layer.translateBufferPosition(newHeadBufferPosition);
      if (canReuseScreenPosition && newTailBufferPosition.isEqual(this.oldTailBufferPosition)) {
        newTailScreenPosition = this.oldTailScreenPosition;
      } else if (!reuseHead && newTailBufferPosition.isEqual(newHeadBufferPosition)) {
        // Both endpoints need the same projection. Keep the two event
        // positions distinct and preserve the identity projection when used.
        newTailScreenPosition =
          newHeadScreenPosition === newHeadBufferPosition
            ? newTailBufferPosition
            : newHeadScreenPosition.copy();
      } else {
        newTailScreenPosition = this.layer.translateBufferPosition(newTailBufferPosition);
      }
    }
    const isValid = this.isValid();
    const hasTail = this.hasTail();
    const newProperties = this.getProperties();

    const unchanged =
      isValid === this.wasValid &&
      hasTail === this.hadTail &&
      (newProperties === this.oldProperties || valuesEqual(newProperties, this.oldProperties)) &&
      newHeadBufferPosition.isEqual(this.oldHeadBufferPosition) &&
      newTailBufferPosition.isEqual(this.oldTailBufferPosition) &&
      (deferScreenChange ||
        this.oldHeadScreenPosition == null ||
        (newHeadScreenPosition.isEqual(this.oldHeadScreenPosition) &&
          newTailScreenPosition.isEqual(this.oldTailScreenPosition)));
    const replayScreen = this.screenChangeDeferred && !deferScreenChange;
    if (unchanged && !replayScreen) {
      this.stampPositionCacheGenerations();
      return;
    }

    const changeEvent = {
      oldHeadBufferPosition: this.oldHeadBufferPosition,
      newHeadBufferPosition,
      oldTailBufferPosition: this.oldTailBufferPosition,
      newTailBufferPosition,
      textChanged,
      origin,
      wasValid: this.wasValid,
      isValid,
      hadTail: this.hadTail,
      hasTail,
      oldProperties: this.oldProperties,
      newProperties,
    };

    // Cached positions are also returned by the public getters. Keep them
    // immutable so mutating a returned Point cannot corrupt future reads or
    // change-event comparisons.
    this.oldHeadBufferPosition = newHeadBufferPosition.freeze();
    this.oldTailBufferPosition = newTailBufferPosition.freeze();
    this.wasValid = isValid;
    this.hadTail = hasTail;
    this.oldProperties = newProperties;
    this.screenChangeDeferred = deferScreenChange;
    this.screenChangeSnapshotCurrent = false;
    if (deferScreenChange) {
      this.layer.displayLayer.notifyObserversIfMarkerScreenPositionsChanged(origin);
    } else {
      changeEvent.oldHeadScreenPosition = this.oldHeadScreenPosition ?? newHeadScreenPosition;
      changeEvent.newHeadScreenPosition = newHeadScreenPosition;
      changeEvent.oldTailScreenPosition = this.oldTailScreenPosition ?? newTailScreenPosition;
      changeEvent.newTailScreenPosition = newTailScreenPosition;
      this.oldHeadScreenPosition =
        newHeadScreenPosition === newHeadBufferPosition
          ? newHeadScreenPosition
          : newHeadScreenPosition.freeze();
      this.oldTailScreenPosition =
        newTailScreenPosition === newTailBufferPosition
          ? newTailScreenPosition
          : newTailScreenPosition.freeze();
    }
    this.stampPositionCacheGenerations();

    return this.emitter.emit(unchanged ? "did-refresh-screen" : "did-change", changeEvent);
  }
}

module.exports = DisplayMarker;
