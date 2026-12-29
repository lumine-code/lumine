var idCounter = 0;

var nextId = function () {
  return idCounter++;
};

/**
 * @public
 * @status essential
 *
 * Represents a decoration that applies to every marker on a given
 * layer. Created via {@link TextEditor#decorateMarkerLayer}.
 */
module.exports = class LayerDecoration {
  constructor(markerLayer, decorationManager, properties1) {
    this.markerLayer = markerLayer;
    this.decorationManager = decorationManager;
    this.properties = properties1;
    this.id = nextId();
    this.destroyed = false;
    this.markerLayerDestroyedDisposable = this.markerLayer.onDidDestroy(() => this.destroy());
    this.overridePropertiesByMarker = null;
  }

  /**
   * @category Lifecycle
   */

  /**
   * @public
   * @status essential
   *
   * Destroys the decoration.
   * @returns {void}
   */
  destroy() {
    if (this.destroyed) {
      return;
    }
    this.markerLayerDestroyedDisposable.dispose();
    this.markerLayerDestroyedDisposable = null;
    this.overridePropertiesByMarker = null;
    this.destroyed = true;
    this.decorationManager.didDestroyLayerDecoration(this);
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this decoration is destroyed.
   *
   * @returns {Boolean}
   */
  isDestroyed() {
    return this.destroyed;
  }

  getId() {
    return this.id;
  }

  getMarkerLayer() {
    return this.markerLayer;
  }

  /**
   * @category Properties
   */

  /**
   * @public
   * @status essential
   *
   * Get this decoration's properties.
   *
   * @returns {Object}
   */
  getProperties() {
    return this.properties;
  }

  /**
   * @public
   * @status essential
   *
   * Set this decoration's properties.
   *
   * @param {Object} newProperties - See {@link TextEditor#decorateMarker} for more information on the properties. The `type` of `gutter` and `overlay` are not supported on layer decorations.
   * @returns {void}
   */
  setProperties(newProperties) {
    if (this.destroyed) {
      return;
    }
    this.properties = newProperties;
    this.decorationManager.emitDidUpdateDecorations();
  }

  /**
   * @public
   * @status essential
   *
   * Override the decoration properties for a specific marker.
   *
   * @param {DisplayMarker|Marker} marker - The {@link DisplayMarker} or `Marker` for which to override properties.
   * @param {Object|null} properties - An `Object` containing properties to apply to this marker. Pass `null` to clear the override.
   * @returns {void}
   */
  setPropertiesForMarker(marker, properties) {
    if (this.destroyed) {
      return;
    }
    marker = this.markerLayer.getMarker(marker.id);
    if (!marker || marker.isDestroyed()) return;
    if (properties != null) {
      // Clearing a layer retires its display markers in bulk. An override
      // must not keep those markers and their associated views alive.
      this.overridePropertiesByMarker ??= new WeakMap();
      this.overridePropertiesByMarker.set(marker, properties);
    } else if (!this.overridePropertiesByMarker?.delete(marker)) return;
    this.decorationManager.emitDidUpdateDecorations();
  }

  getPropertiesForMarker(marker) {
    if (!this.overridePropertiesByMarker) {
      return undefined;
    }
    const properties = this.overridePropertiesByMarker.get(marker);
    if (properties && !marker.isDestroyed()) return properties;
  }
};
