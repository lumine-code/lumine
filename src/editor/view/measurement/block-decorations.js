"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const TextEditor = require("../../text-editor");

module.exports = {
  measureBlockDecorations(view) {
    if (view.remeasureAllBlockDecorations) {
      view.remeasureAllBlockDecorations = false;

      // Only a viewport width change requests this pass. Keep new blocks and
      // explicit invalidations queued, including width-independent spacers.
      for (const [decoration, state] of view.blockDecorationStates) {
        if (state.element && decoration.getProperties().heightDependsOnWidth !== false) {
          view.blockDecorationsToMeasure.add(decoration);
        }
      }

      // Update the width of the line tiles to ensure block decorations are
      // measured with the most recent width.
      if (view.blockDecorationsToMeasure.size > 0) {
        view.updateSyncBeforeMeasuringContent();
        // A block can depend on the space after a line even when wrapping
        // is fixed or disabled. Let its owner patch the DOM before sampling
        // heights, once per editor rather than once per decoration.
        view.element.emitter.emit("will-measure-block-decorations");
      }
    }

    if (view.blockProjectionPending) {
      view.updateModelSoftWrapColumn();
      view.flushBlockProjection();
    }

    if (view.blockDecorationsToMeasure.size > 0) {
      const { blockDecorationMeasurementArea } = view.refs;
      const sentinelElements = new Set();

      blockDecorationMeasurementArea.appendChild(view.document.createElement("div"));
      view.blockDecorationsToMeasure.forEach((decoration) => {
        const { item } = decoration.getProperties();
        const decorationElement = TextEditor.viewForItem(item);
        if (view.document.contains(decorationElement)) {
          const parentElement = decorationElement.parentElement;

          if (!decorationElement.previousSibling) {
            const sentinelElement = view.blockDecorationSentinel.cloneNode();
            parentElement.insertBefore(sentinelElement, decorationElement);
            sentinelElements.add(sentinelElement);
          }

          if (!decorationElement.nextSibling) {
            const sentinelElement = view.blockDecorationSentinel.cloneNode();
            parentElement.appendChild(sentinelElement);
            sentinelElements.add(sentinelElement);
          }

          view.didMeasureVisibleBlockDecoration = true;
        } else {
          blockDecorationMeasurementArea.appendChild(view.blockDecorationSentinel.cloneNode());
          blockDecorationMeasurementArea.appendChild(decorationElement);
          blockDecorationMeasurementArea.appendChild(view.blockDecorationSentinel.cloneNode());
        }
      });

      if (view.resizeBlockDecorationMeasurementsArea) {
        view.resizeBlockDecorationMeasurementsArea = false;
        const width = view.getScrollWidth() + "px";
        view.refs.blockDecorationMeasurementArea.style.width = width;
        view.lastBlockDecorationMeasurementAreaWidth = width;
      }

      const measurements = [];
      let heightsChanged = false;
      view.blockDecorationsToMeasure.forEach((decoration) => {
        const { item } = decoration.getProperties();
        const decorationElement = TextEditor.viewForItem(item);
        const { previousSibling, nextSibling } = decorationElement;
        const height =
          nextSibling.getBoundingClientRect().top - previousSibling.getBoundingClientRect().bottom;
        if (height !== view.heightsByBlockDecoration.get(decoration)) {
          heightsChanged = true;
        }
        measurements.push([decoration, height]);
      });

      // Apply every height measured in this frame under one viewport anchor.
      // New block decorations enter the index at height 0, and rich content can
      // resize repeatedly after it renders; neither should push a visible
      // cursor (or the viewport fallback anchor) around the screen.
      view.withScrollAnchor(() => {
        for (const [decoration, height] of measurements) {
          view.heightsByBlockDecoration.set(decoration, height);
          view.lineTopIndex.resizeBlock(decoration, height);
        }
      });

      sentinelElements.forEach((sentinelElement) => sentinelElement.remove());
      while (blockDecorationMeasurementArea.firstChild) {
        blockDecorationMeasurementArea.firstChild.remove();
      }
      view.blockDecorationsToMeasure.clear();

      // A measured height is decoration state like any other: a consumer
      // projecting rows to pixels — a scrollbar map, a minimap — reads it, and
      // an off-screen decoration growing is invisible to every observer that
      // consumer could arm itself. Announce the change like the mutation
      // paths do, so those projections redraw without waiting for a scroll to
      // re-render the range.
      if (heightsChanged) {
        view.props.model.decorationManager.didMeasureBlockDecorations();
      }
    }
  },

  observeBlockDecorations(view) {
    const { model } = view.props;
    const decorations = model.getDecorations().filter((decoration) => decoration.isType("block"));
    for (let i = 0; i < decorations.length; i++) {
      view.addBlockDecoration(decorations[i]);
    }
  },

  bindBlockDecorationLifetime(view) {
    const owner = { model: view.props.model, retired: false };
    view.blockDecorationOwner = owner;
    owner.lifetime = owner.model.onDidDestroy(() => {
      if (view.blockDecorationOwner === owner) view.destroyBlockDecorations();
    });
    view.blockDecorationLifetime = owner.lifetime;
  },

  ownsBlockDecoration(view, decoration, state) {
    return (
      !state.owner.retired &&
      view.blockDecorationOwner === state.owner &&
      view.props.model === state.owner.model &&
      view.blockDecorationStates.get(decoration) === state
    );
  },

  addBlockDecoration(view, decoration) {
    const owner = view.blockDecorationOwner;
    if (
      !owner ||
      owner.retired ||
      decoration.decorationManager.editor !== owner.model ||
      view.props.model.isDestroyed() ||
      view.blockDecorationStates.has(decoration) ||
      decoration.isDestroyed()
    )
      return;
    const marker = decoration.getMarker();
    const state = { owner, element: null, after: false, subscriptions: new CompositeDisposable() };
    view.blockDecorationStates.set(decoration, state);
    const owns = () => view.ownsBlockDecoration(decoration, state);
    state.subscriptions.add(
      marker.bufferMarker.onDidChange(({ textChanged }) => {
        if (!owns()) return;
        const active = marker.isValid() && decoration.isType("block");
        if (Boolean(state.element) !== active) {
          view.updateBlockDecoration(decoration, state);
        } else if (state.element && !textChanged) {
          view.withScrollAnchor(() => {
            if (
              !view.blockProjectionPending &&
              owns() &&
              state.element &&
              marker.isValid() &&
              decoration.isType("block")
            ) {
              view.lineTopIndex.moveBlock(decoration, marker.getHeadScreenPosition().row);
            }
          });
          view.scheduleUpdate();
        }
      }),
      decoration.onDidChangeProperties(() => {
        if (owns()) view.updateBlockDecoration(decoration, state);
      }),
      decoration.onDidDestroy(() => view.removeBlockDecoration(decoration, state)),
    );
    view.updateBlockDecoration(decoration, state);
  },

  updateBlockDecoration(view, decoration, state) {
    const marker = decoration.getMarker();
    const properties = decoration.getProperties();
    const active = marker.isValid() && decoration.isType("block");
    const element = active ? TextEditor.viewForItem(properties.item) : null;
    const after = properties.position === "after";
    if (
      !view.ownsBlockDecoration(decoration, state) ||
      decoration.isDestroyed() ||
      decoration.getProperties() !== properties ||
      active !== (marker.isValid() && decoration.isType("block"))
    )
      return;
    if (element === state.element && (!element || after === state.after)) return;
    const height =
      element === state.element ? (view.heightsByBlockDecoration.get(decoration) ?? 0) : 0;
    const row =
      element && !view.shouldDeferBlockProjection() ? marker.getHeadScreenPosition().row : null;
    if (
      !view.ownsBlockDecoration(decoration, state) ||
      decoration.isDestroyed() ||
      decoration.getProperties() !== properties ||
      active !== (marker.isValid() && decoration.isType("block"))
    )
      return;

    view.withScrollAnchor(() => {
      view.removeBlockDecorationGeometry(decoration, state);
      // Item resolution and selection attributes can invoke package elements.
      // A nested property change or retirement owns the resulting state.
      if (
        !view.ownsBlockDecoration(decoration, state) ||
        decoration.isDestroyed() ||
        !marker.isValid() ||
        !decoration.isType("block") ||
        decoration.getProperties() !== properties ||
        state.element ||
        !element
      )
        return;
      state.element = element;
      state.after = after;
      if (row !== null && !view.blockProjectionPending)
        view.lineTopIndex.insertBlock(decoration, row, height, after);
      view.heightsByBlockDecoration.set(decoration, height);
      view.blockDecorationsToMeasure.add(decoration);
      view.blockDecorationsByElement.set(element, decoration);
      view.blockDecorationElements.add(element);
      view.blockDecorationResizeObserver.observe(element);
    });
    view.scheduleUpdate();
  },

  removeBlockDecorationGeometry(view, decoration, state) {
    const element = state.element;
    if (!element) return;
    state.element = null;
    state.after = false;
    view.blockDecorationsToMeasure.delete(decoration);
    view.heightsByBlockDecoration.delete(decoration);
    view.blockDecorationsByElement.delete(element);
    view.blockDecorationResizeObserver.unobserve(element);
    view.blockDecorationElements.delete(element);
    if (view.lineTopIndex.hasBlock(decoration)) view.lineTopIndex.removeBlock(decoration);
    element.removeAttribute("data-block-decoration-selected");
  },

  removeBlockDecoration(view, decoration, state = view.blockDecorationStates.get(decoration)) {
    if (!state || view.blockDecorationStates.get(decoration) !== state) return;
    view.blockDecorationStates.delete(decoration);
    state.subscriptions.dispose();
    view.withScrollAnchor(() => view.removeBlockDecorationGeometry(decoration, state));
    view.scheduleUpdate();
  },

  destroyBlockDecorations(view) {
    const owner = view.blockDecorationOwner;
    if (!owner || owner.retired) return;
    owner.retired = true;
    view.blockDecorationOwner = null;
    view.blockDecorationLifetime = null;
    owner.lifetime.dispose();
    for (const [decoration, state] of [...view.blockDecorationStates]) {
      if (state.owner === owner) view.removeBlockDecoration(decoration, state);
    }
    if (!view.blockDecorationOwner) {
      view.blockProjectionPending = false;
      view.blockDecorationResizeObserver.disconnect();
    }
  },

  didResizeBlockDecorations(view, entries) {
    // Auto-height blocks still size their parent outside the viewport. The
    // observer must preserve that geometry when asynchronous content grows.
    if (!view.visible && !view.canMeasureOffscreenAutoHeight()) return;

    let changed = false;
    for (let i = 0; i < entries.length; i++) {
      const { target, contentRect } = entries[i];
      const decoration = view.blockDecorationsByElement.get(target);
      if (view.blockDecorationStates.get(decoration)?.element !== target) continue;
      const previousHeight = view.heightsByBlockDecoration.get(decoration);
      if (view.element.contains(target) && contentRect.height !== previousHeight) {
        view.blockDecorationsToMeasure.add(decoration);
        changed = true;
      }
    }
    // The resized block has already displaced the lines in its own tile.
    // Move the remaining tiles and gutters in the same paint, in one batch.
    if (changed) {
      // The gutter may have changed width in this very delivery as well.
      if (view.measureGutterDimensions()) view.remeasureAllBlockDecorations = true;
      view.updateSyncWithGutterObserverPaused();
    }
  },

  invalidateBlockDecorationDimensions(view, decoration) {
    view.blockDecorationsToMeasure.add(decoration);
    view.scheduleUpdate();
  },

  shouldDeferBlockProjection(view) {
    return view.blockProjectionPending || (!view.visible && !view.canMeasureOffscreenAutoHeight());
  },

  resetBlockProjection(view) {
    if (view.shouldDeferBlockProjection()) {
      view.blockProjectionPending ||= !view.lineTopIndex.isEmpty();
    } else {
      view.spliceLineTopIndex(0, Infinity, Infinity);
    }
  },

  flushBlockProjection(view) {
    if (!view.blockProjectionPending) return;
    view.blockProjectionPending = false;
    view.lineTopIndex.clearBlocks();
    for (const [decoration, state] of view.blockDecorationStates) {
      const marker = decoration.getMarker();
      if (!state.element || !marker.isValid()) continue;
      view.lineTopIndex.insertBlock(
        decoration,
        marker.getHeadScreenPosition().row,
        view.heightsByBlockDecoration.get(decoration),
        state.after,
      );
    }
    view.derivedDimensionsCache = {};
  },

  spliceLineTopIndex(view, startRow, oldExtent, newExtent) {
    if (view.blockProjectionPending) return;
    const invalidatedBlockDecorations = view.lineTopIndex.splice(startRow, oldExtent, newExtent);
    invalidatedBlockDecorations.forEach((decoration) => {
      const newPosition = decoration.getMarker().getHeadScreenPosition();
      view.lineTopIndex.moveBlock(decoration, newPosition.row);
    });
  },
};
