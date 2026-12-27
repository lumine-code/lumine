"use strict";

// Capture the viewport while the old screen rows are still available. A
// synchronous reset listener can schedule a frame, detach or rebind the view.
function prepareModelUpdate(view, params) {
  const pending = view.nextUpdatePromise;
  const keys = Object.keys(params);
  const wrapColumn = params.softWrapColumn == null ? Infinity : Math.max(1, params.softWrapColumn);
  const changesGeometry =
    keys.length > 0 &&
    (keys.length !== 1 ||
      keys[0] !== "softWrapColumn" ||
      wrapColumn !== view.props.model.displayLayer.softWrapColumn);
  return { pending, anchor: changesGeometry && view.willResetDisplayLayer() };
}

function finishModelUpdate(view, previous) {
  const promise = view.getNextUpdatePromise();
  // An unchanged column or a synchronous paint may leave no frame pending.
  // Share the public promise until the current stack has finished scheduling.
  if (!view.updateScheduled && !view.pendingScheduledUpdates && promise !== previous?.pending) {
    queueMicrotask(() => {
      if (
        !view.updateScheduled &&
        !view.pendingScheduledUpdates &&
        view.nextUpdatePromise === promise
      ) {
        view.resolveNextUpdatePromise();
      }
    });
  }
  return promise;
}

module.exports = { prepareModelUpdate, finishModelUpdate };
