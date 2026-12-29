"use strict";

// Native scrolling specs exercise ScrollTimeline even on a remote desktop.
// Set the preference before the first editor subscribes in each window.
module.exports = function enableScrollMotion(t, owner = window) {
  const matchMedia = owner.matchMedia.bind(owner);
  const preference = Object.assign(new owner.EventTarget(), { matches: false });
  t.mock.method(owner, "matchMedia", (query) =>
    query === "(prefers-reduced-motion: reduce)" ? preference : matchMedia(query),
  );
};
