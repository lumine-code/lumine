"use strict";

// An always-cancelable wheel handler anywhere above a scrollport makes
// Chromium wait for the renderer. Switch to blocking only where the editor
// must take over a gesture from the browser.
const windows = new WeakMap();
const QUIET_MS = 240;

function watch(window) {
  const bindings = new Set();
  const controller = new window.AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let modified = false;
  let owner = null;
  let outsideOwner = false;
  let deadline = 0;
  let timer = null;

  function update(binding) {
    const competing =
      owner &&
      !binding.capture &&
      binding.element !== owner.element &&
      (outsideOwner || !binding.element.contains(owner.element));
    binding.update(binding.selecting || !!competing || (modified && !binding.panel));
  }
  function refresh() {
    for (const binding of bindings) update(binding);
  }

  function release() {
    if (timer != null) window.clearTimeout(timer);
    timer = null;
    owner = null;
    outsideOwner = false;
    refresh();
  }

  function expire() {
    const remaining = deadline - window.performance.now();
    if (remaining > 0) timer = window.setTimeout(expire, remaining);
    else release();
  }

  // Chromium can send wheel events to the new pane but extend the previous
  // pane's compositor animation. Arm the other editors on the first pulse,
  // before the pointer crosses. A pointerenter listener is one frame late.
  function claim(binding) {
    deadline = window.performance.now() + QUIET_MS;
    if (!owner) {
      owner = binding;
      refresh();
      timer = window.setTimeout(expire, QUIET_MS);
    }
    return owner === binding;
  }

  function change(next) {
    if (modified === next) return;
    modified = next;
    refresh();
  }

  function modifiers(event) {
    // Blink already handles Shift+wheel on the horizontal axis. Keep the
    // listener passive so changing axes does not interrupt the gesture.
    change(event.ctrlKey || event.altKey || event.metaKey);
  }

  // An ancestor must stay passive while its child scrolls. When the
  // pointer leaves that child, the ancestor can be the next wheel target.
  function trackOwner(event) {
    if (!owner || !event.target?.nodeType) return;
    const outside = !owner.element.contains(event.target);
    if (outside === outsideOwner) return;
    outsideOwner = outside;
    refresh();
  }

  window.addEventListener("keydown", modifiers, options);
  window.addEventListener("keyup", modifiers, options);
  window.addEventListener(
    "pointerover",
    (event) => {
      trackOwner(event);
      // Movement of the document under a stationary pointer also produces
      // pointerover events. Those may not reflect the held modifiers.
      if (!event.relatedTarget) modifiers(event);
    },
    options,
  );
  window.addEventListener(
    "blur",
    (event) => {
      if (event.target === window) change(false);
    },
    options,
  );
  // A forwarded wheel has no browser default action and is cancelable.
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.isTrusted) {
        trackOwner(event);
        return modifiers(event);
      }
      if (!modified) {
        change(true);
        queueMicrotask(() => change(false));
      }
    },
    options,
  );
  return {
    add(binding) {
      bindings.add(binding);
      update(binding);
      return {
        claim: () => claim(binding),
        get blocking() {
          return binding.blocking;
        },
        setSelecting(selecting) {
          binding.selecting = selecting;
          update(binding);
        },
        dispose() {
          bindings.delete(binding);
          binding.remove();
          if (owner === binding) release();
          if (!bindings.size) {
            controller.abort();
            windows.delete(window);
          }
        },
      };
    },
  };
}

module.exports = function bindModifiedWheel(
  element,
  listener,
  { capture = false, panel = false } = {},
) {
  const window = element.ownerDocument.defaultView;
  if (!windows.has(window)) windows.set(window, watch(window));
  // cancelable describes the event, not the current listener. Preserve
  // the registration mode even if handling this pulse rebinds the wheel.
  const passive = (event) => listener.call(element, event, false);
  return windows.get(window).add({
    element,
    capture,
    panel,
    remove() {
      element.removeEventListener("wheel", this.blocking === false ? passive : listener, capture);
    },
    update(blocking) {
      if (this.blocking === blocking) return;
      this.remove();
      this.blocking = blocking;
      if (capture && !blocking) return;
      element.addEventListener("wheel", blocking ? listener : passive, {
        capture,
        passive: !blocking,
      });
    },
  });
};
