const { Emitter } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");
const Decoration = require("./decoration");
const LayerDecoration = require("./layer-decoration");

module.exports = class DecorationManager {
  constructor(editor) {
    this.editor = editor;
    this.displayLayer = this.editor.displayLayer;

    this.emitter = new Emitter();
    this.decorationCountsByLayer = new Map();
    this.markerDecorationCountsByLayer = new Map();
    this.decorationsByMarker = new Map();
    this.layerDecorationsByMarkerLayer = new Map();
    this.overlayDecorations = new Set();
    this.layerUpdateDisposablesByLayer = new WeakMap();
    this.batchDepth = 0;
    this.pendingUpdate = false;
  }

  observeDecorations(callback) {
    const decorations = this.getDecorations();
    for (let i = 0; i < decorations.length; i++) {
      callback(decorations[i]);
    }
    return this.onDidAddDecoration(callback);
  }

  onDidAddDecoration(callback) {
    return this.emitter.on("did-add-decoration", callback);
  }

  onDidRemoveDecoration(callback) {
    return this.emitter.on("did-remove-decoration", callback);
  }

  onDidUpdateDecorations(callback) {
    return this.emitter.on("did-update-decorations", callback);
  }

  getDecorations(propertyFilter) {
    let allDecorations = [];

    this.decorationsByMarker.forEach((decorations) => {
      decorations.forEach((decoration) => allDecorations.push(decoration));
    });
    if (propertyFilter != null) {
      allDecorations = allDecorations.filter(function (decoration) {
        for (let key in propertyFilter) {
          const value = propertyFilter[key];
          if (decoration.properties[key] !== value) return false;
        }
        return true;
      });
    }
    return allDecorations;
  }

  getLineDecorations(propertyFilter) {
    return this.getDecorations(propertyFilter).filter((decoration) => decoration.isType("line"));
  }

  getLineNumberDecorations(propertyFilter) {
    return this.getDecorations(propertyFilter).filter((decoration) =>
      decoration.isType("line-number"),
    );
  }

  getHighlightDecorations(propertyFilter) {
    return this.getDecorations(propertyFilter).filter((decoration) =>
      decoration.isType("highlight"),
    );
  }

  getOverlayDecorations(propertyFilter) {
    const result = Array.from(this.overlayDecorations);
    if (propertyFilter != null) {
      return result.filter(function (decoration) {
        for (let key in propertyFilter) {
          const value = propertyFilter[key];
          if (decoration.properties[key] !== value) {
            return false;
          }
        }
        return true;
      });
    } else {
      return result;
    }
  }

  decorationPropertiesByMarkerForScreenRowRange(startScreenRow, endScreenRow) {
    const decorationPropertiesByMarker = new Map();
    const display = this.displayLayer;
    let rows, generation, layout;

    this.decorationCountsByLayer.forEach((count, markerLayer) => {
      if (!markerLayer.getMarkerCount()) return;
      // All of this editor's layers use the same screen row boundaries.
      // Avoid translating them again for each active package. A cold layout
      // can re-enter a query, so keep the snapshot local to this pass.
      if (!rows || generation !== display.mappingGeneration || layout !== display.layoutState) {
        generation = display.mappingGeneration;
        layout = display.layoutState;
        rows = display.translateScreenRange([
          [startScreenRow, 0],
          [endScreenRow - 1, Infinity],
        ]);
      }
      const markers = markerLayer.findMarkers({ intersectsBufferRange: rows });
      const layerDecorations = this.layerDecorationsByMarkerLayer.get(markerLayer);
      const hasMarkerDecorations = this.markerDecorationCountsByLayer.get(markerLayer) > 0;

      // Semantic highlighting usually has one layer decoration and many
      // per-marker overrides. Read the current properties each time without
      // allocating a Set callback or growing an empty array for each token.
      if (markers.length >= 32 && !hasMarkerDecorations && layerDecorations?.size === 1) {
        const [decoration] = layerDecorations;
        for (const marker of markers) {
          if (marker.isValid())
            decorationPropertiesByMarker.set(marker, [
              decoration.getPropertiesForMarker(marker) || decoration.getProperties(),
            ]);
        }
        return;
      }

      for (let i = 0; i < markers.length; i++) {
        const marker = markers[i];
        if (!marker.isValid()) continue;
        const individual = hasMarkerDecorations && this.decorationsByMarker.get(marker);
        if (!layerDecorations && !individual) continue;

        const decorationPropertiesForMarker = [];
        decorationPropertiesByMarker.set(marker, decorationPropertiesForMarker);

        if (layerDecorations) {
          layerDecorations.forEach((layerDecoration) => {
            const properties =
              layerDecoration.getPropertiesForMarker(marker) || layerDecoration.getProperties();
            decorationPropertiesForMarker.push(properties);
          });
        }

        if (individual)
          individual.forEach((decoration) => {
            decorationPropertiesForMarker.push(decoration.getProperties());
          });
      }
    });

    return decorationPropertiesByMarker;
  }

  decorationsForScreenRowRange(startScreenRow, endScreenRow) {
    const decorationsByMarkerId = {};
    for (const layer of this.decorationCountsByLayer.keys()) {
      for (const marker of layer.findMarkers({
        intersectsScreenRowRange: [startScreenRow, endScreenRow],
      })) {
        const decorations = this.decorationsByMarker.get(marker);
        if (decorations) {
          decorationsByMarkerId[marker.id] = Array.from(decorations);
        }
      }
    }
    return decorationsByMarkerId;
  }

  decorationsStateForScreenRowRange(startScreenRow, endScreenRow) {
    const decorationsState = {};

    for (const layer of this.decorationCountsByLayer.keys()) {
      for (const marker of layer.findMarkers({
        intersectsScreenRowRange: [startScreenRow, endScreenRow],
      })) {
        if (marker.isValid()) {
          const screenRange = marker.getScreenRange();
          const bufferRange = marker.getBufferRange();
          const rangeIsReversed = marker.isReversed();

          const decorations = this.decorationsByMarker.get(marker);
          if (decorations) {
            decorations.forEach((decoration) => {
              decorationsState[decoration.id] = {
                properties: decoration.properties,
                screenRange,
                bufferRange,
                rangeIsReversed,
              };
            });
          }

          const layerDecorations = this.layerDecorationsByMarkerLayer.get(layer);
          if (layerDecorations) {
            layerDecorations.forEach((layerDecoration) => {
              const properties =
                layerDecoration.getPropertiesForMarker(marker) || layerDecoration.getProperties();
              decorationsState[`${layerDecoration.id}-${marker.id}`] = {
                properties,
                screenRange,
                bufferRange,
                rangeIsReversed,
              };
            });
          }
        }
      }
    }

    return decorationsState;
  }

  decorateMarker(marker, decorationParams) {
    if (marker.isDestroyed()) {
      const error = new Error("Cannot decorate a destroyed marker");
      error.metadata = { markerLayerIsDestroyed: marker.layer.isDestroyed() };
      if (marker.destroyStackTrace != null) {
        error.metadata.destroyStackTrace = marker.destroyStackTrace;
      }
      if (marker.bufferMarker != null && marker.bufferMarker.destroyStackTrace != null) {
        error.metadata.destroyStackTrace = marker.bufferMarker.destroyStackTrace;
      }
      throw error;
    }
    marker = this.displayLayer.getMarkerLayer(marker.layer.id).getMarker(marker.id);
    const decoration = new Decoration(marker, this, decorationParams);
    let decorationsForMarker = this.decorationsByMarker.get(marker);
    if (!decorationsForMarker) {
      decorationsForMarker = new Set();
      this.decorationsByMarker.set(marker, decorationsForMarker);
    }
    decorationsForMarker.add(decoration);
    if (decoration.isType("overlay")) this.overlayDecorations.add(decoration);
    this.observeDecoratedLayer(marker.layer, true);
    try {
      this.editor.didAddDecoration(decoration);
      if (!decoration.isDestroyed()) this.emitter.emit("did-add-decoration", decoration);
      if (!decoration.isDestroyed()) this.emitDidUpdateDecorations();
      return decoration;
    } catch (error) {
      // The caller never received the handle and cannot remove it.
      completeCleanup([() => decoration.destroy()], "Decoration publication failed", [error]);
    }
  }

  decorateMarkerLayer(markerLayer, decorationParams) {
    if (markerLayer.isDestroyed()) {
      throw new Error("Cannot decorate a destroyed marker layer");
    }
    markerLayer = this.displayLayer.getMarkerLayer(markerLayer.id);
    const decoration = new LayerDecoration(markerLayer, this, decorationParams);
    let layerDecorations = this.layerDecorationsByMarkerLayer.get(markerLayer);
    if (layerDecorations == null) {
      layerDecorations = new Set();
      this.layerDecorationsByMarkerLayer.set(markerLayer, layerDecorations);
    }
    layerDecorations.add(decoration);
    this.observeDecoratedLayer(markerLayer, false);
    try {
      this.emitDidUpdateDecorations();
      return decoration;
    } catch (error) {
      completeCleanup([() => decoration.destroy()], "Layer decoration publication failed", [error]);
    }
  }

  emitDidUpdateDecorations() {
    if (this.batchDepth) {
      this.pendingUpdate = true;
      return;
    }
    this.editor.scheduleComponentUpdate();
    this.emitter.emit("did-update-decorations");
  }

  batch(callback) {
    this.batchDepth++;
    try {
      return this.editor.getBuffer().batchMarkerLayerUpdates(callback);
    } finally {
      this.batchDepth--;
      if (!this.batchDepth && this.pendingUpdate) {
        this.pendingUpdate = false;
        if (!this.editor.isDestroyed()) this.emitDidUpdateDecorations();
      }
    }
  }

  // Block decoration heights are measured by the view after layout rather than
  // declared through decorate parameters, but they are decoration state all
  // the same. The component reports a completed measurement pass here; unlike
  // the mutation paths this only announces — the component is mid-update, so
  // scheduling another one would only spin the scheduler.
  didMeasureBlockDecorations() {
    this.emitter.emit("did-update-decorations");
  }

  decorationDidChangeType(decoration, oldProperties) {
    if (decoration.isType("overlay")) {
      this.overlayDecorations.add(decoration);
    } else {
      this.overlayDecorations.delete(decoration);
    }
    // Initial decorations are handed to the component after construction.
    // A later type change can introduce a block the component has not seen.
    if (oldProperties && decoration.isType("block")) this.editor.didAddDecoration(decoration);
  }

  didDestroyMarkerDecoration(decoration) {
    const { marker } = decoration;
    const decorations = this.decorationsByMarker.get(marker);
    if (decorations && decorations.has(decoration)) {
      decorations.delete(decoration);
      if (decorations.size === 0) this.decorationsByMarker.delete(marker);
      this.overlayDecorations.delete(decoration);
      this.unobserveDecoratedLayer(marker.layer, true);
      try {
        this.emitter.emit("did-remove-decoration", decoration);
      } catch (error) {
        completeCleanup(
          [() => this.emitDidUpdateDecorations()],
          "Decoration removal observers failed",
          [error],
        );
      }
      this.emitDidUpdateDecorations();
    }
  }

  didDestroyLayerDecoration(decoration) {
    const { markerLayer } = decoration;
    const decorations = this.layerDecorationsByMarkerLayer.get(markerLayer);

    if (decorations && decorations.has(decoration)) {
      decorations.delete(decoration);
      if (decorations.size === 0) {
        this.layerDecorationsByMarkerLayer.delete(markerLayer);
      }
      this.unobserveDecoratedLayer(markerLayer, false);
      this.emitDidUpdateDecorations();
    }
  }

  observeDecoratedLayer(layer, isMarkerDecoration) {
    const newCount = (this.decorationCountsByLayer.get(layer) || 0) + 1;
    this.decorationCountsByLayer.set(layer, newCount);
    if (newCount === 1) {
      this.layerUpdateDisposablesByLayer.set(
        layer,
        layer.onDidUpdate(this.emitDidUpdateDecorations.bind(this)),
      );
    }
    if (isMarkerDecoration) {
      this.markerDecorationCountsByLayer.set(
        layer,
        (this.markerDecorationCountsByLayer.get(layer) || 0) + 1,
      );
    }
  }

  unobserveDecoratedLayer(layer, isMarkerDecoration) {
    const newCount = this.decorationCountsByLayer.get(layer) - 1;
    if (newCount === 0) {
      this.layerUpdateDisposablesByLayer.get(layer).dispose();
      this.layerUpdateDisposablesByLayer.delete(layer);
      this.decorationCountsByLayer.delete(layer);
    } else {
      this.decorationCountsByLayer.set(layer, newCount);
    }
    if (isMarkerDecoration) {
      const newMarkerDecorationCount = this.markerDecorationCountsByLayer.get(layer) - 1;
      if (newMarkerDecorationCount === 0) {
        this.markerDecorationCountsByLayer.delete(layer);
      } else {
        this.markerDecorationCountsByLayer.set(layer, newMarkerDecorationCount);
      }
    }
  }
};
