// The two notifications a browser raises when a ResizeObserver still had
// observations to deliver at the end of a delivery cycle.
const RESIZE_OBSERVER_NOTIFICATIONS = [
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
];

// Whether a window error is the browser saying a ResizeObserver ran out of
// delivery passes this frame. It is informational, not a fault: the browser
// breaks the cycle itself and delivers what is left on the next frame, and
// nothing was lost. It carries no error object, no source position and no
// console output, so reporting it opens the dev tools on an empty console with
// nothing to act on — which is what any editor holding block decorations did
// on every resize, since the component observes each decoration's element.
module.exports = function isBenignResizeObserverNotification(message) {
  return RESIZE_OBSERVER_NOTIFICATIONS.some((notification) =>
    String(message ?? "").includes(notification),
  );
};
