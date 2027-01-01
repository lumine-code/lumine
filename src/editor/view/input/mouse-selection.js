const Point = require("../../../text/point");
const Range = require("../../../text/range");
const AnimationFrame = require("../../../ui/animation-frame");
const { ceilToPhysicalPixelBoundary } = require("../component-helpers");
const { screenRowForPixelPosition } = require("../measurement/line-measurement");

const MOUSE_DRAG_AUTOSCROLL_MARGIN = 40;
const DRAG_FRAME_MS = 1000 / 60;
const WHEEL_QUIET_MS = 160;

function edgeDistance(delta, scale, elapsed) {
  // Preserve the established 60 Hz speed. Quantize the reference step only,
  // so partial frames accumulate rather than rounding up on every refresh.
  const step = ceilToPhysicalPixelBoundary(Math.pow(delta / 3, 3) / 280, scale);
  return step * (Math.min(elapsed, 50) / DRAG_FRAME_MS);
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
function dragSelection(view, event, moved, extend, verticalOnly, elapsed) {
  const owner = view.stopDragging;
  const scrolled = moved && view.autoscrollOnMouseDrag(event, verticalOnly, elapsed);
  if (view.stopDragging !== owner) return false;
  extend(event);
  if (view.stopDragging !== owner) return false;
  if (scrolled) view.renderScrollFrame(view.scrollLeftPending, view.scrollTopPending);
  else if (view.updateScheduled) view.updateSync();
  return scrolled;
}

function allowMiddleClickScroll(view, event) {
  // Cancelling mousedown suppresses native autoscroll without stopping propagation.
  if (!lumine.config.get("editor.middleClickScroll")) return event.preventDefault();

  // Chromium also focuses the editor by default. Keep the previous pane or
  // notebook cell active without intercepting programmatic focus changes.
  const { element, document, window } = view;
  const previous = document.activeElement;
  const source = event.sourceCapabilities;
  if (!source || !previous || previous === document.body || element.contains(previous)) return;
  const restore = (focus) => {
    if (focus.target !== element) return;
    element.removeEventListener("focus", restore, true);
    if (focus.sourceCapabilities !== source || focus.relatedTarget !== previous) return;
    previous.focus({ preventScroll: true });
    if (document.activeElement !== element) focus.stopImmediatePropagation();
  };
  element.addEventListener("focus", restore, true);
  window.setTimeout(() => element.removeEventListener("focus", restore, true), 0);
}

// Hit testing can consume a pending edit. Its layout listeners may close
// the tab or install another model before we get the pointer position.
function ownsSelection(view, model, dragWindow) {
  return (
    view.visible && view.props.model === model && view.window === dragWindow && !model.isDestroyed()
  );
}

function didMouseDownOnContent(view, event) {
  if (event.button === 1 && event.defaultPrevented) return;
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

  if (button === 1) {
    if (
      platform !== "linux" ||
      !view.isInputEnabled() ||
      !lumine.config.get("editor.selectionClipboard")
    ) {
      return allowMiddleClickScroll(view, event);
    }

    // Only PRIMARY paste needs a position. A package can claim the press in capture.
    event.preventDefault?.();
    const position = view.screenPositionForMouseEvent(event);
    if (!ownsSelection(view, model, dragWindow)) return;
    model.setCursorScreenPosition(position, { autoscroll: false });
    if (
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

  const screenPosition = view.screenPositionForMouseEvent(event);
  if (!ownsSelection(view, model, dragWindow)) return;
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

  // A provider can insert a width-changing inline hint after the last
  // scroll. Track just the row under an extended single-click selection.
  // A plain click, gutter drag and word/line selections keep their own rules.
  let hit;
  const stillSelected = () =>
    hit.selection === model.getLastSelection() &&
    hit.revision === model.getBuffer().getTextRevision() &&
    hit.tail.isEqual(hit.selection.getTailBufferPosition()) &&
    hit.position.isEqual(hit.selection.getHeadScreenPosition());
  const hitChanged = () => {
    if (!hit) return false;
    const line = view.lineComponentForRow(hit.position.row);
    return (
      line &&
      (line.props.screenLine !== hit.screenLine ||
        line.props.textDecorations !== hit.decorations ||
        line.element.getAttribute("style") !== hit.style) &&
      stillSelected()
    );
  };
  const extend = (event, recheck = false) => {
    const owner = view.stopDragging;
    const previous = hit?.position;
    const position = view.screenPositionForMouseEvent(event);
    if (!ownsSelection(view, model, dragWindow) || view.stopDragging !== owner) return;
    // A hit test may have synchronously published another selection.
    if (recheck && (previous !== hit.position || !stillSelected())) return;
    if (detail === 1) {
      if (!hit) {
        const selection = model.getLastSelection();
        hit = {
          selection,
          tail: selection.getTailBufferPosition(),
          revision: model.getBuffer().getTextRevision(),
        };
      }
      const line = view.lineComponentForRow(position.row);
      hit.position = position;
      hit.screenLine = line?.props.screenLine;
      hit.decorations = line?.props.textDecorations;
      hit.style = line?.element.getAttribute("style");
      if (recheck && previous.isEqual(position)) return;
    }
    model.selectToScreenPosition(position, {
      suppressSelectionMerge: true,
      autoscroll: false,
    });
  };
  view.handleMouseDragUntilMouseUp({
    model,
    dragWindow,
    initialEvent: event,
    extend,
    hitChanged: detail === 1 ? hitChanged : null,
    didDrag: (event, moved = true, elapsed) =>
      dragSelection(view, event, moved, extend, false, elapsed),
    didStopDragging: (pending) => {
      if (pending) extend(pending);
      if (!ownsSelection(view, model, dragWindow)) return;
      model.finalizeSelections();
      model.mergeIntersectingSelections();
      view.updateSync();
    },
  });
}

function didMouseDownOnLineNumberGutter(view, event) {
  if (event.button === 1) return; // Handled on the common gutter container.
  if (!view.interruptScrollForInput("keyboard")) return;
  const { model } = view.props;
  const dragWindow = view.window;
  const { target, button, ctrlKey, shiftKey, metaKey } = event;

  // Only handle mousedown events for left mouse button
  if (button !== 0) return;

  // The gutter selects whole rows even if the drag crosses a very long
  // or bidirectional line. Only its vertical position is relevant.
  const rowAt = (event) =>
    screenRowForPixelPosition(view, view.pixelPositionForMouseEvent(event).top);
  const clickedScreenRow = rowAt(event);
  if (!ownsSelection(view, model, dragWindow)) return;
  const startBufferRow = model.bufferPositionForScreenPosition([clickedScreenRow, 0]).row;

  if (
    target &&
    (target.matches(".foldable .icon-right") || target.matches(".folded .icon-right"))
  ) {
    model.toggleFoldFromGutter(startBufferRow);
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
    const dragRow = rowAt(event);
    if (!ownsSelection(view, model, dragWindow)) return;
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
    didDrag: (event, moved = true, elapsed) =>
      dragSelection(view, event, moved, extend, true, elapsed),
    didStopDragging: (pending) => {
      if (pending) extend(pending);
      if (!ownsSelection(view, model, dragWindow)) return;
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
    hitChanged,
    didDrag,
    didStopDragging,
    model = view.props.model,
    dragWindow = view.window,
  },
) {
  // A click can synchronously switch documents or move an editor to another
  // window. Its old listeners must never take over the replacement surface.
  const current = () => ownsSelection(view, model, dragWindow);
  if (!current()) return;
  view.stopDragging?.();
  if (!current() || view.stopDragging) return;
  const frame = new AnimationFrame();
  let pointer, processed;
  let previousFrame;
  let wheelUntil = -Infinity;
  let wheelTime;
  const noteWheel = (event) => {
    if (event?.isTrusted) wheelTime = event.timeStamp;
    wheelUntil = dragWindow.performance.now() + WHEEL_QUIET_MS;
    previousFrame = undefined;
  };

  const advance = (timestamp) => {
    if (!current()) return stop();
    const event = pointer;
    const moved = event !== initialEvent;
    // Edge scrolling would cancel a glide or reverse an explicit wheel
    // gesture. Keep tracking motion, then resume at the stationary edge.
    const driven =
      extend &&
      (dragWindow.performance.now() < wheelUntil ||
        view.nativeScroll?.active ||
        view.scrollAnimator?.isAnimating());
    if (driven && event === processed) {
      if (moved) frame.schedule(dragWindow, advance);
      return;
    }
    // IntersectionObserver can lag behind a layout change. Keep the loop
    // alive but avoid hit-testing text nodes whose rects have disappeared.
    if (view.isVisible()) {
      const elapsed = timestamp > previousFrame ? timestamp - previousFrame : DRAG_FRAME_MS;
      const scrolled = didDrag(event, moved && !driven, elapsed);
      processed = event;
      previousFrame = scrolled ? timestamp : undefined;
      if (scrolled === false && !(driven && moved)) return;
    }
    frame.schedule(dragWindow, advance);
  };

  const requestFrame = () => {
    if (pointer && !frame.pending) frame.schedule(dragWindow, advance);
  };
  const didMouseMove = (event) => {
    // A native press can leave the window and return after a release that
    // never reached this document. Keep the last point held with button 1.
    // Programmatic presses may omit the buttons mask altogether.
    if (extend && initialEvent?.buttons & 1 && !(event.buttons & 1)) return stop(event);
    // The browser can report another move at the press coordinates as
    // content slides underneath. It must not start edge autoscroll.
    const previous = pointer ?? initialEvent;
    if (
      initialEvent &&
      (!pointer || pointer === initialEvent || (extend && pointer === processed)) &&
      event.clientX === previous.clientX &&
      event.clientY === previous.clientY
    )
      return;
    pointer = event;
    requestFrame();
  };
  const didScroll = () => {
    // A wheel gesture can move the text under a held press without a single
    // mousemove. Track that endpoint, but only a real drag starts edge scrolling.
    pointer ??= initialEvent;
    processed = null;
    requestFrame();
  };
  const vertical = view.element.onDidChangeScrollTop?.(didScroll);
  const horizontal = view.element.onDidChangeScrollLeft?.(didScroll);
  let recheck;
  const layout =
    hitChanged &&
    view.element.onDidLayoutVisibleLines(() => {
      if (
        view.stopDragging !== stop ||
        !pointer ||
        processed !== pointer ||
        !current() ||
        !hitChanged()
      )
        return;
      // Leave the render pass before hit testing. An intervening motion
      // or a newer selection takes precedence over this geometry update.
      recheck ??= new AnimationFrame();
      recheck.schedule(dragWindow, () => {
        if (
          view.stopDragging === stop &&
          processed === pointer &&
          current() &&
          hitChanged() &&
          view.isVisible()
        )
          extend(pointer, true);
      });
    });

  const stop = (event) => {
    if (view.stopDragging !== stop) return;
    if (event?.type === "mouseup" && event.button !== 0 && event.buttons & 1) return;
    const released = event?.type === "mouseup";
    const applyEndpoint = released || event?.type === "mousemove";
    if (extend && applyEndpoint && current()) {
      // The port can move before Blink dispatches the last scroll event.
      view.nativeScroll?.onScroll();
      if (view.stopDragging !== stop) return;
      // The window can coalesce the last move into the release. Only an
      // existing drag or scroll can extend the selection on mouseup.
      if (
        released &&
        pointer &&
        current() &&
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        (event.clientX !== pointer.clientX || event.clientY !== pointer.clientY)
      )
        pointer = event;
    }
    // In a busy renderer a trusted mouseup can overtake older wheel
    // events. They must not move this view underneath the committed
    // selection, or take it back from an edit made immediately afterwards.
    const committed = extend && released && event.isTrusted && current();
    if (committed) {
      view.selectionReleaseTime = event.timeStamp;
      view.selectionReleaseOrigin = dragWindow.performance.timeOrigin;
    }
    const stalled =
      committed &&
      wheelTime != null &&
      (event.timeStamp - wheelTime > WHEEL_QUIET_MS ||
        dragWindow.performance.now() - event.timeStamp > WHEEL_QUIET_MS);
    const intent = view.scrollIntentVersion;
    const native = stalled && view.nativeScroll;
    const glide = stalled && view.scrollAnimator?.animation;
    view.stopDragging = null;
    if (extend) {
      view.extendSelectionOnScroll = null;
      view.element.removeEventListener("wheel", noteWheel);
    }
    frame.dispose();
    vertical?.dispose();
    horizontal?.dispose();
    layout?.dispose();
    recheck?.dispose();
    dragWindow.removeEventListener("mousemove", didMouseMove);
    dragWindow.removeEventListener("mouseup", stop, { capture: true });
    dragWindow.removeEventListener("blur", stop);
    if (pointer && !model.isDestroyed()) {
      // Mouseup can precede the frame for the final move or scroll. Apply that
      // endpoint without advancing autoscroll or replaying a cancelled drag.
      const pending = applyEndpoint && processed !== pointer && current() && view.isVisible();
      if (!pending && released && current() && hitChanged?.() && view.isVisible()) {
        extend(pointer, true);
        if (view.stopDragging || !current()) return;
      }
      didStopDragging(pending ? pointer : undefined);
    }
    // A normally timed release keeps its ordinary momentum. A delayed
    // release ends the old motion at the position used for hit testing.
    if (!stalled || !current() || view.stopDragging || view.scrollIntentVersion !== intent) return;
    if (native && view.nativeScroll === native) {
      native.interruptWheel({ passive: true });
      if (view.nativeScroll === native) native.onEnd();
      if (!current() || view.stopDragging || view.scrollIntentVersion !== intent) return;
    }
    if (glide && !glide.stepVertical && view.scrollAnimator.animation === glide)
      view.scrollAnimator.cancel();
  };

  view.stopDragging = stop;
  if (extend) {
    view.element.addEventListener("wheel", noteWheel, { passive: true });
    // Both axes have advanced. Use the newest pointer in this update even
    // when a mousemove had already queued an independent drag callback.
    view.extendSelectionOnScroll = () => {
      if (!pointer || pointer === processed || !current() || !view.isVisible()) return;
      noteWheel();
      if (pointer === initialEvent) frame.cancel();
      processed = pointer;
      extend(pointer);
    };
  }
  dragWindow.addEventListener("mousemove", didMouseMove);
  dragWindow.addEventListener("mouseup", stop, { capture: true });
  dragWindow.addEventListener("blur", stop);
}

function autoscrollOnMouseDrag(
  view,
  { clientX, clientY },
  verticalOnly = false,
  elapsed = DRAG_FRAME_MS,
) {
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
    const scaledDelta = edgeDistance(yDelta, view.window.devicePixelRatio, elapsed) * yDirection;
    const owner = view.stopDragging;
    scrolled = view.setScrollTop(view.getScrollTop() + scaledDelta) || scrolled;
    if (view.stopDragging !== owner) return scrolled;
  }

  if (!verticalOnly && xDelta != null) {
    const scaledDelta = edgeDistance(xDelta, view.window.devicePixelRatio, elapsed) * xDirection;
    scrolled = view.setScrollLeft(view.getScrollLeft() + scaledDelta) || scrolled;
  }

  return scrolled;
}

module.exports = {
  allowMiddleClickScroll,
  didMouseDownOnContent,
  didMouseDownOnLineNumberGutter,
  handleMouseDragUntilMouseUp,
  autoscrollOnMouseDrag,
};
