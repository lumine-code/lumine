"use strict";

const inputActivity = require("../input-activity");

// An always-cancelable wheel handler anywhere above a scrollport makes
// Chromium wait for the renderer. Switch to blocking only where the editor
// must take over a gesture from the browser.
const windows = new WeakMap();
// Remember only a deadline if the last editor closes mid-gesture. All DOM
// listeners and references to its model can still be released immediately.
const retiredUntil = new WeakMap();
const QUIET_MS = 240;
const RETIRE_MS = 320;

function watch(window) {
  const bindings = new Set();
  const fittingPorts = new WeakSet();
  const retired = { element: null };
  const controller = new window.AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let modified = false;
  let deadline = retiredUntil.get(window) ?? 0;
  const remaining = deadline - window.performance.now();
  // A new clock origin cannot inherit a deadline expressed in the old
  // window's time. A live handoff never has more than its full gap left.
  let owner = remaining > 0 && remaining <= RETIRE_MS ? retired : null;
  if (!owner) retiredUntil.delete(window);
  let outsideOwner = owner === retired;
  let timer = owner ? window.setTimeout(expire, remaining) : null;

  function update(binding) {
    const competing =
      owner &&
      !binding.capture &&
      !fittingPorts.has(binding.element) &&
      binding.element !== owner.element &&
      (outsideOwner || !binding.element.contains(owner.element));
    binding.update(!!competing || (modified && !binding.panel));
  }
  // A measured child without overflow does not compete with its ancestor.
  // Even an unused blocking listener there makes Chromium pause under the
  // pointer. Cover both the panel and navigation bindings on the same node.
  function setPassThrough(element, value) {
    if (fittingPorts.has(element) === value) return;
    if (value) fittingPorts.add(element);
    else fittingPorts.delete(element);
    if (!owner) return;
    if (value && owner.element === element) return release();
    for (const binding of bindings) if (binding.element === element) update(binding);
  }

  function refresh() {
    for (const binding of bindings) update(binding);
  }

  function release() {
    retiredUntil.delete(window);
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
    const now = window.performance.now();
    // A backgrounded window can deliver the next gesture before the old
    // timeout. An expired claim must not extend itself on another port.
    if (!owner || now >= deadline) {
      if (timer != null) window.clearTimeout(timer);
      retiredUntil.delete(window);
      owner = binding;
      outsideOwner = false;
      refresh();
      timer = window.setTimeout(expire, QUIET_MS);
    }
    if (owner === retired) {
      deadline = now + RETIRE_MS;
      retiredUntil.set(window, deadline);
    } else deadline = now + QUIET_MS;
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
    if (!owner?.element || !event.target?.nodeType) return;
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
      if (event.target !== window) return;
      modified = false;
      inputActivity.stopScrolling(window);
      release();
    },
    options,
  );
  // A forwarded wheel has no browser default action and is cancelable.
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.deltaX || event.deltaY) inputActivity.noteScroll(window);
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
        setPassThrough: (value) => setPassThrough(binding.element, value),
        get blocking() {
          return binding.blocking;
        },
        dispose({ retire = false } = {}) {
          if (!bindings.delete(binding)) return;
          binding.remove();
          if (owner === binding) {
            if (retire) {
              // Blink may keep a destroyed port latched until the end of its
              // gesture. Make the next editor handle the pulse explicitly,
              // without holding a reference to the old editor.
              owner = retired;
              outsideOwner = true;
              deadline = window.performance.now() + RETIRE_MS;
              retiredUntil.set(window, deadline);
              refresh();
            } else release();
          }
          if (binding.panel) setPassThrough(binding.element, false);
          if (!bindings.size) {
            if (timer != null) window.clearTimeout(timer);
            inputActivity.stopScrolling(window);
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
