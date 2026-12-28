const Point = require("../../../text/point");
const Range = require("../../../text/range");
const AnimationFrame = require("../../../ui/animation-frame");
const {
  ceilToPhysicalPixelBoundary,
  floorToPhysicalPixelBoundary,
} = require("../component-helpers");

const MOUSE_DRAG_AUTOSCROLL_MARGIN = 40;
function scaleMouseDragAutoscrollDelta(delta) {
  return Math.pow(delta / 3, 3) / 280;
}

function pastePrimarySelection(view, model, dragWindow) {
  const isCurrent = model.captureTextMutationGuard();
  const current = () =>
    isCurrent() &&
    view.props.model === model &&
    view.window === dragWindow &&
    view.visible &&
    view.isInputEnabled();
  const result = model.constructor.clipboard.readSelectionText();
  if (!result?.then)
    return model.dispatchTextInput({ kind: "paste" }, () => {
      if (current()) return model.insertText(result);
    });

  // Reserve the input's place immediately. A later key must follow the
  // paste, but a new gesture must not wait on the old PRIMARY request.
  const { CompositeDisposable } = require("@lumine-code/event-kit");
  const SourceRequest = require("../../../ui/source-request");
  const owner = new CompositeDisposable();
  const request = new SourceRequest(model, owner);
  const cancel = () => request.dispose();
  owner.add(
    model.onDidChangeSelectionSet(cancel),
    model.onDidChangeSelectionPreview(cancel),
    model.onDidChangeReadOnly(cancel),
    view.element.emitter.on("did-change-model", (previous) => {
      if (previous === model) cancel();
    }),
    view.element.onDidDetach(cancel),
    view.element.onDidChangeVisibility(cancel),
  );
  const ready = request.wait(result).catch(() => null);
  const release = () => owner.dispose();
  try {
    const task = model.dispatchTextInput({ kind: "paste" }, () => {
      const publish = model.captureTextInputPublication();
      return ready.then((text) => {
        if (text != null && request.current() && current())
          return publish(() => model.insertText(text));
      });
    });
    if (task?.then) task.then(release, release);
    else release();
    return task;
  } catch (error) {
    release();
    throw error;
  }
}

// Edge scrolling and extending the selection both notify packages. A callback
// can finish this gesture and start another one, even on the same document.
function dragSelection(view, event, moved, extend, verticalOnly) {
  const owner = view.stopDragging;
  const scrolled = moved && view.autoscrollOnMouseDrag(event, verticalOnly);
  if (view.stopDragging !== owner) return false;
  extend(event);
  if (view.stopDragging !== owner) return false;
  if (scrolled || view.updateScheduled) view.updateSync();
  return scrolled;
}

function didMouseDownOnContent(view, event) {
  if (!view.interruptScrollForInput("keyboard")) return;
  const { model } = view.props;
  const dragWindow = view.window;
  const { target, button, detail, ctrlKey, shiftKey, metaKey } = event;
  const platform = view.getPlatform();

  // Ignore clicks on block decorations.
  if (target) {
    let element = target;
    while (element && element !== view.element) {
      if (view.blockDecorationsByElement.has(element)) {
        return;
      }

      element = element.parentElement;
    }
  }

  const screenPosition = view.screenPositionForMouseEvent(event);

  if (button === 1) {
    model.setCursorScreenPosition(screenPosition, { autoscroll: false });

    if (
      platform === "linux" &&
      view.props.model === model &&
      view.window === dragWindow &&
      !model.isDestroyed() &&
      view.isInputEnabled() &&
      lumine.config.get("editor.selectionClipboard")
    ) {
      return pastePrimarySelection(view, model, dragWindow);
    }
    return;
  }

  if (button !== 0) return;

  // Ctrl-click brings up the context menu on macOS
  if (platform === "darwin" && ctrlKey) return;

  if (target && target.matches(".fold-marker")) {
    const bufferPosition = model.bufferPositionForScreenPosition(screenPosition);
    model.destroyFoldsContainingBufferPositions([bufferPosition], false);
    return;
  }

  const allowMultiCursor = lumine.config.get("editor.multiCursorOnClick");
  const addOrRemoveSelection = allowMultiCursor && (metaKey || (ctrlKey && platform !== "darwin"));

  switch (detail) {
    case 1:
      if (addOrRemoveSelection) {
        const existingSelection = model.getSelectionAtScreenPosition(screenPosition);
        if (existingSelection) {
          if (model.hasMultipleCursors()) existingSelection.destroy();
        } else {
          model.addCursorAtScreenPosition(screenPosition, {
            autoscroll: false,
          });
        }
      } else {
        if (shiftKey) {
          model.selectToScreenPosition(screenPosition, { autoscroll: false });
        } else {
          model.setCursorScreenPosition(screenPosition, {
            autoscroll: false,
          });
        }
      }
      break;
    case 2:
      if (addOrRemoveSelection)
        model.addCursorAtScreenPosition(screenPosition, {
          autoscroll: false,
        });
      model.getLastSelection().selectWord({ autoscroll: false });
      break;
    case 3:
      if (addOrRemoveSelection)
        model.addCursorAtScreenPosition(screenPosition, {
          autoscroll: false,
        });
      model.getLastSelection().selectLine(null, { autoscroll: false });
      break;
  }

  const extend = (event) => {
    model.selectToScreenPosition(view.screenPositionForMouseEvent(event), {
      suppressSelectionMerge: true,
      autoscroll: false,
    });
  };
  view.handleMouseDragUntilMouseUp({
    model,
    dragWindow,
    initialEvent: event,
    extend,
    didDrag: (event, moved = true) => dragSelection(view, event, moved, extend, false),
    didStopDragging: (pending) => {
      if (pending) extend(pending);
      model.finalizeSelections();
      model.mergeIntersectingSelections();
      view.updateSync();
    },
  });
}

function didMouseDownOnLineNumberGutter(view, event) {
  if (!view.interruptScrollForInput("keyboard")) return;
  const { model } = view.props;
  const dragWindow = view.window;
  const { target, button, ctrlKey, shiftKey, metaKey } = event;

  // Only handle mousedown events for left mouse button
  if (button !== 0) return;

  const clickedScreenRow = view.screenPositionForMouseEvent(event).row;
  const startBufferRow = model.bufferPositionForScreenPosition([clickedScreenRow, 0]).row;

  if (
    target &&
    (target.matches(".foldable .icon-right") || target.matches(".folded .icon-right"))
  ) {
    model.toggleFoldAtBufferRow(startBufferRow);
    return;
  }

  const addOrRemoveSelection = metaKey || (ctrlKey && view.getPlatform() !== "darwin");
  const endBufferRow = model.bufferPositionForScreenPosition([clickedScreenRow, Infinity]).row;
  const clickedLineBufferRange = Range(Point(startBufferRow, 0), Point(endBufferRow + 1, 0));

  let initialBufferRange;
  if (shiftKey) {
    const lastSelection = model.getLastSelection();
    initialBufferRange = lastSelection.getBufferRange();
    lastSelection.setBufferRange(initialBufferRange.union(clickedLineBufferRange), {
      reversed: clickedScreenRow < lastSelection.getScreenRange().start.row,
      autoscroll: false,
      preserveFolds: true,
      suppressSelectionMerge: true,
    });
  } else {
    initialBufferRange = clickedLineBufferRange;
    if (addOrRemoveSelection) {
      model.addSelectionForBufferRange(clickedLineBufferRange, {
        autoscroll: false,
        preserveFolds: true,
      });
    } else {
      model.setSelectedBufferRange(clickedLineBufferRange, {
        autoscroll: false,
        preserveFolds: true,
      });
    }
  }

  if (model.isDestroyed()) return;
  const initialScreenRange = model.screenRangeForBufferRange(initialBufferRange);
  const extend = (event) => {
    const dragRow = view.screenPositionForMouseEvent(event).row;
    const draggedLineScreenRange = Range(Point(dragRow, 0), Point(dragRow + 1, 0));
    model.getLastSelection().setScreenRange(draggedLineScreenRange.union(initialScreenRange), {
      reversed: dragRow < initialScreenRange.start.row,
      autoscroll: false,
      preserveFolds: true,
    });
  };
  view.handleMouseDragUntilMouseUp({
    model,
    dragWindow,
    initialEvent: event,
    extend,
    didDrag: (event, moved = true) => dragSelection(view, event, moved, extend, true),
    didStopDragging: (pending) => {
      if (pending) extend(pending);
      model.mergeIntersectingSelections();
      view.updateSync();
    },
  });
}

function handleMouseDragUntilMouseUp(
  view,
  {
    initialEvent,
    extend,
    didDrag,
    didStopDragging,
    model = view.props.model,
    dragWindow = view.window,
  },
) {
  // A click can synchronously switch documents or move an editor to another
  // window. Its old listeners must never take over the replacement surface.
  const current = () =>
    view.visible &&
    view.props.model === model &&
    view.window === dragWindow &&
    !model.isDestroyed();
  if (!current()) return;
  view.stopDragging?.();
  if (!current() || view.stopDragging) return;
  const frame = new AnimationFrame();
  let pointer, processed;
  let wheelPending = false;

  const advance = () => {
    wheelPending = false;
    if (!current()) return stop();
    // IntersectionObserver can lag behind a layout change. Keep the loop
    // alive but avoid hit-testing text nodes whose rects have disappeared.
    if (view.isVisible()) {
      const event = pointer;
      const scrolled = didDrag(event, event !== initialEvent);
      processed = event;
      // Only edge autoscroll needs another frame at the same pointer
      // position. New input or external scrolling wakes a paused drag.
      if (scrolled === false) return;
    }
    frame.schedule(dragWindow, advance);
  };

  const requestFrame = () => {
    if (pointer && !frame.pending) frame.schedule(dragWindow, advance);
  };
  const didMouseMove = (event) => {
    // The browser can report another move at the press coordinates as
    // content slides underneath. It must not start edge autoscroll.
    if (
      initialEvent &&
      (!pointer || pointer === initialEvent) &&
      event.clientX === initialEvent.clientX &&
      event.clientY === initialEvent.clientY
    )
      return;
    wheelPending = false;
    pointer = event;
    requestFrame();
  };
  const didScroll = () => {
    // A wheel gesture can move the text under a held press without a single
    // mousemove. Track that endpoint, but only a real drag starts edge scrolling.
    pointer ??= initialEvent;
    processed = null;
    if (!frame.pending && view.scrollAnimator?.applyingFrame) wheelPending = true;
    requestFrame();
  };
  const vertical = view.element.onDidChangeScrollTop?.(didScroll);
  const horizontal = view.element.onDidChangeScrollLeft?.(didScroll);

  const stop = (event) => {
    if (view.stopDragging !== stop) return;
    if (event?.type === "mouseup" && event.button !== 0 && event.buttons & 1) return;
    view.stopDragging = null;
    if (extend) {
      view.extendSelectionOnScroll = null;
      view.nativeScroll?.wheel?.setSelecting(false);
    }
    frame.dispose();
    vertical?.dispose();
    horizontal?.dispose();
    dragWindow.removeEventListener("mousemove", didMouseMove);
    dragWindow.removeEventListener("mouseup", stop, { capture: true });
    dragWindow.removeEventListener("blur", stop);
    if (pointer && !model.isDestroyed()) {
      // Mouseup can precede the frame for the final move or scroll. Apply that
      // endpoint without advancing autoscroll or replaying a cancelled drag.
      const pending =
        event?.type === "mouseup" &&
        processed !== pointer &&
        view.window === dragWindow &&
        view.visible &&
        view.isVisible();
      didStopDragging(pending ? pointer : undefined);
    }
  };

  view.stopDragging = stop;
  if (extend) {
    // Both axes have advanced by the time the animator publishes its frame.
    // Resolve the stationary pointer against the pending offset now, so the
    // following render paints the selection and text together. Real moves
    // and edge autoscroll still own their scheduled drag frame.
    view.extendSelectionOnScroll = () => {
      if (!wheelPending || !current() || !view.isVisible()) return;
      wheelPending = false;
      frame.cancel();
      processed = pointer;
      extend(pointer);
    };
    view.nativeScroll?.wheel?.setSelecting(true);
  }
  dragWindow.addEventListener("mousemove", didMouseMove);
  dragWindow.addEventListener("mouseup", stop, { capture: true });
  dragWindow.addEventListener("blur", stop);
}

function autoscrollOnMouseDrag(view, { clientX, clientY }, verticalOnly = false) {
  let { top, bottom, left, right } = view.refs.scrollContainer.getBoundingClientRect(); // Using var to avoid deopt on += assignments below
  top += MOUSE_DRAG_AUTOSCROLL_MARGIN;
  bottom -= MOUSE_DRAG_AUTOSCROLL_MARGIN;
  left += MOUSE_DRAG_AUTOSCROLL_MARGIN;
  right -= MOUSE_DRAG_AUTOSCROLL_MARGIN;

  let yDelta, yDirection;
  if (clientY < top) {
    yDelta = top - clientY;
    yDirection = -1;
  } else if (clientY > bottom) {
    yDelta = clientY - bottom;
    yDirection = 1;
  }

  let xDelta, xDirection;
  if (clientX < left) {
    xDelta = left - clientX;
    xDirection = -1;
  } else if (clientX > right) {
    xDelta = clientX - right;
    xDirection = 1;
  }

  let scrolled = false;
  if (yDelta != null) {
    let scaledDelta = scaleMouseDragAutoscrollDelta(yDelta) * yDirection;
    // Snap the delta to physical pixels, but do so in the direction of the
    // scroll. Err on the side of moving more in that direction rather than
    // less.
    scaledDelta =
      yDirection === 1
        ? ceilToPhysicalPixelBoundary(scaledDelta, view.window.devicePixelRatio)
        : floorToPhysicalPixelBoundary(scaledDelta, view.window.devicePixelRatio);
    const owner = view.stopDragging;
    scrolled = view.setScrollTop(view.getScrollTop() + scaledDelta) || scrolled;
    if (view.stopDragging !== owner) return scrolled;
  }

  if (!verticalOnly && xDelta != null) {
    let scaledDelta = scaleMouseDragAutoscrollDelta(xDelta) * xDirection;
    // Snap the delta to physical pixels, but do so in the direction of the
    // scroll. Err on the side of moving more in that direction rather than
    // less.
    scaledDelta =
      xDirection === 1
        ? ceilToPhysicalPixelBoundary(scaledDelta, view.window.devicePixelRatio)
        : floorToPhysicalPixelBoundary(scaledDelta, view.window.devicePixelRatio);
    scrolled = view.setScrollLeft(view.getScrollLeft() + scaledDelta) || scrolled;
  }

  return scrolled;
}

module.exports = {
  didMouseDownOnContent,
  didMouseDownOnLineNumberGutter,
  handleMouseDragUntilMouseUp,
  autoscrollOnMouseDrag,
};
