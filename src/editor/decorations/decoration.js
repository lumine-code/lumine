const { Emitter } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

let idCounter = 0;
const nextId = () => idCounter++;

const normalizeDecorationProperties = function (decoration, decorationParams) {
  decorationParams.id = decoration.id;

  if (decorationParams.type === "line-number" && decorationParams.gutterName == null) {
    decorationParams.gutterName = "line-number";
  }

  if (decorationParams.order == null) {
    decorationParams.order = Infinity;
  }

  return decorationParams;
};

/**
 * @public
 * @status essential
 *
 * Represents a decoration that follows a {@link DisplayMarker}. A decoration is
 * basically a visual representation of a marker. It allows you to add CSS
 * classes to line numbers in the gutter, lines, and add selection-line regions
 * around marked ranges of text.
 *
 * {@link Decoration} objects are not meant to be created directly, but created with
 * {@link TextEditor#decorateMarker}. eg.
 *
 * ```js
 * const range = editor.getSelectedBufferRange() // any range you like
 * const marker = editor.markBufferRange(range)
 * const decoration = editor.decorateMarker(marker, { type: 'line', class: 'my-line-class' })
 * ```
 *
 * Best practice for destroying the decoration is by destroying the {@link DisplayMarker}.
 *
 * ```js
 * marker.destroy()
 * ```
 *
 * You should only use {@link Decoration#destroy} when you still need or do not own
 * the marker.
 */
module.exports = class Decoration {
  #emitter;

  /**
   * Check if the `decorationProperties.type` matches `type`
   *
   * @param {Object} decorationProperties - eg. `{type: 'line-number', class: 'my-new-class'}`
   * @param {String|Array<String>} type - type like `'line-number'`, `'line'`, etc. When given an array, returns true if the decoration matches any listed type.
   * @returns {Boolean} Note: 'line-number' is a special subtype of the 'gutter' type. I.e., a 'line-number' is a 'gutter', but a 'gutter' is not a 'line-number'.
   * @private
   */
  static isType(decorationProperties, type) {
    if (Array.isArray(type)) {
      return type.some((candidate) => Decoration.isType(decorationProperties, candidate));
    }
    // 'line-number' is a special case of 'gutter'.
    if (Array.isArray(decorationProperties.type)) {
      if (decorationProperties.type.includes(type)) {
        return true;
      }

      if (type === "gutter" && decorationProperties.type.includes("line-number")) {
        return true;
      }

      return false;
    } else {
      if (type === "gutter") {
        return ["gutter", "line-number"].includes(decorationProperties.type);
      } else {
        return type === decorationProperties.type;
      }
    }
  }

  /**
   * @category Lifecycle
   */

  constructor(marker, decorationManager, properties) {
    this.marker = marker;
    this.decorationManager = decorationManager;
    this.id = nextId();
    // The manager publishes this decoration once its marker and type are indexed.
    this.properties = normalizeDecorationProperties(this, properties);
    this.destroyed = false;
    this.markerDestroyDisposable = this.marker.onDidDestroy(() => this.destroy());
  }

  /**
   * @public
   * @status essential
   *
   * Destroy this marker decoration.
   *
   * You can also destroy the marker if you own it, which will destroy this
   * decoration.
   * @returns {void}
   */
  destroy() {
    if (this.destroyed) {
      return;
    }
    this.markerDestroyDisposable.dispose();
    this.markerDestroyDisposable = null;
    this.destroyed = true;
    try {
      this.decorationManager.didDestroyMarkerDecoration(this);
    } catch (error) {
      completeCleanup([() => this.#releaseObservers()], "Decoration destruction observers failed", [
        error,
      ]);
    }
    this.#releaseObservers();
  }

  #releaseObservers() {
    try {
      this.#emitter?.emit("did-destroy");
    } finally {
      this.#emitter?.dispose();
      this.#emitter = null;
    }
  }

  isDestroyed() {
    return this.destroyed;
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status essential
   *
   * Invoke a callback when this decoration's properties are replaced.
   *
   * @param {Function} callback
   * @param {Object} callback.event
   * @param {Object} callback.event.oldProperties - the decoration's previous properties
   * @param {Object} callback.event.newProperties - the decoration's new properties
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeProperties(callback) {
    return this.#events().on("did-change-properties", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the {@link Decoration} is destroyed
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    return this.#events().once("did-destroy", callback);
  }

  /**
   * @category Decoration Details
   */

  /**
   * @public
   * @status essential
   *
   * An id unique across all {@link Decoration} objects
   * @returns {Number} The id unique among decorations.
   */
  getId() {
    return this.id;
  }

  /**
   * @public
   * @status essential
   *
   * Get the display marker tracked by this decoration.
   *
   * @returns {DisplayMarker} marker associated with this {@link Decoration}
   */
  getMarker() {
    return this.marker;
  }

  /**
   * @public
   * @status public
   *
   * Check if this decoration is of type `type`
   *
   * @param {String|Array<String>} type - type like `'line-number'`, `'line'`, etc. When given an array, returns true if the decoration matches any listed type.
   * @returns {Boolean}
   */
  isType(type) {
    return Decoration.isType(this.properties, type);
  }

  /**
   * @category Properties
   */

  /**
   * @public
   * @status essential
   *
   * Get the properties used to render this decoration.
   *
   * @returns {Object} The decoration's properties.
   */
  getProperties() {
    return this.properties;
  }

  /**
   * @public
   * @status essential
   *
   * Replace this decoration's properties, including its CSS class.
   *
   * ## Examples
   *
   * ```js
   * decoration.setProperties({ type: 'line-number', class: 'my-new-class' })
   * ```
   *
   * @param {Object} newProperties - eg. `{type: 'line-number', class: 'my-new-class'}`
   * @returns {void}
   */
  setProperties(newProperties) {
    if (this.destroyed) {
      return;
    }
    const oldProperties = this.properties;
    this.properties = normalizeDecorationProperties(this, newProperties);
    this.decorationManager.decorationDidChangeType(this, oldProperties);
    this.decorationManager.emitDidUpdateDecorations();
    return this.#emitter?.emit("did-change-properties", {
      oldProperties,
      newProperties,
    });
  }

  /**
   * @category Utility
   */

  #events() {
    // Most text decorations only follow a marker. Allocate subscription state
    // when an observer arrives, and never reopen the stream after disposal.
    if (this.#emitter === null) throw new Error("Cannot observe a destroyed decoration");
    return (this.#emitter ??= new Emitter());
  }

  inspect() {
    return `<Decoration ${this.id}>`;
  }

  /**
   * @category Private Methods
   */

  matchesPattern(decorationPattern) {
    if (decorationPattern == null) {
      return false;
    }
    for (let key in decorationPattern) {
      const value = decorationPattern[key];
      if (this.properties[key] !== value) {
        return false;
      }
    }
    return true;
  }

  flash(klass, duration) {
    if (duration == null) {
      duration = 500;
    }
    this.properties.flashRequested = true;
    this.properties.flashClass = klass;
    this.properties.flashDuration = duration;
    this.decorationManager.emitDidUpdateDecorations();
    return this.#emitter?.emit("did-flash");
  }

  cancelPendingFlash() {
    if (!this.properties.flashRequested) return false;
    this.properties.flashRequested = false;
    return true;
  }
};
