"use strict";

// An indicator's compositor animation competes with scrolling even when the
// icon is only a few pixels wide. Publish the union of focused input and
// scroll activity so neither source can release the other's pause.
const editors = new WeakMap();
const scrolling = new WeakMap();
const QUIET_MS = 240;

function publish(body) {
  body.toggleAttribute("data-lumine-input-active", editors.has(body) || scrolling.has(body));
}

exports.setFocusedEditor = function (editor, previous, body) {
  if (previous === body && (!body || editors.get(body) === editor)) return;
  if (previous && editors.get(previous) === editor) {
    editors.delete(previous);
    publish(previous);
  }
  if (body) {
    editors.set(body, editor);
    publish(body);
  }
};

// Keep a single timer per document across reversals, nested wheel targets
// and animation frames. Extending a gesture requires no DOM writes.
exports.noteScroll = function (window) {
  const body = window?.document?.body;
  if (!body) return;
  const active = scrolling.get(body);
  const deadline = window.performance.now() + QUIET_MS;
  if (active) {
    active.deadline = deadline;
    return;
  }
  const gesture = { deadline, timer: null };
  function expire() {
    if (scrolling.get(body) !== gesture) return;
    const remaining = gesture.deadline - window.performance.now();
    // A window with a new clock origin cannot inherit a longer deadline.
    if (remaining > 0 && remaining <= QUIET_MS) {
      gesture.timer = window.setTimeout(expire, Math.ceil(remaining));
      return;
    }
    scrolling.delete(body);
    publish(body);
  }
  scrolling.set(body, gesture);
  gesture.timer = window.setTimeout(expire, QUIET_MS);
  publish(body);
};

exports.stopScrolling = function (window) {
  const body = window?.document?.body;
  const active = scrolling.get(body);
  if (!active) return;
  scrolling.delete(body);
  window.clearTimeout(active.timer);
  publish(body);
};
