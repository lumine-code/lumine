const ScrollAnimator = require("./scroll-animator");
const WheelInput = require("./wheel-input");
const bindModifiedWheel = require("./modified-wheel");
const activeScrolls = new WeakMap();
const managedPorts = new WeakMap();
const nativePulses = new WeakSet();
const handledPulses = new WeakSet();
const QUIET_MS = 240;
const END_CONFIRMATION_MS = 50;

function shortOfStep(from, current, delta, min, max) {
  // CSS pixels can round independently at the start and end.
  if (delta > 0) return current + 1 < Math.min(from + delta, max);
  if (delta < 0) return current - 1 > Math.max(from + delta, min);
  return false;
}

// Keep exact subpixel positions between events even on a scrollport that
// quantizes every write. External navigation always wins over a queued frame.
module.exports = class DOMWheelScroll {
  constructor(navigation, options, signal) {
    this.navigation = navigation;
    this.options = options;
    this.element = navigation.viewport;
    this.largestDelta = 0;
    this.distance = 0;
    this.elapsed = 0;
    this.input = new WheelInput();
    this.animator = new ScrollAnimator(this, {
      onStart: () => {
        activeScrolls.set(this.element, this);
        navigation.beginMotion();
      },
      onEnd: () => {
        if (activeScrolls.get(this.element) === this) activeScrolls.delete(this.element);
        navigation.endMotion();
      },
    });
    const port = this.element;
    const handle = (event, blocking) => this.handle(event, blocking);
    const target = options.target ?? port;
    // A compressed canvas or a catch-all ancestor needs explicit conversion.
    // A sibling header can forward its own wheel without blocking the list.
    if (target !== port) target.addEventListener("wheel", handle, { passive: false, signal });
    if (target !== port && target.contains(port)) return;
    managedPorts.set(port, this);
    const configure = () => {
      if (signal.aborted) return;
      if (this.retired && this.owner !== navigation.window) this.releaseRetired();
      const native =
        !this.retired &&
        !options.getVerticalScale &&
        navigation.smoothScrolling &&
        navigation.setting("wheelScrollDuration") === 120 &&
        navigation.setting("wheelScrollMultiplier") === 1;
      if (navigation.reducedMotion !== this.motionQuery) {
        this.motionQuery?.removeEventListener?.("change", configure);
        this.motionQuery = navigation.reducedMotion;
        this.motionQuery?.addEventListener?.("change", configure, { signal });
      }
      if (native === this.useNative && this.owner === navigation.window) return;
      if (this.native && this.owner === navigation.window) this.retireNative(false);
      else this.endNative();
      this.binding?.dispose();
      port.removeEventListener("wheel", handle);
      this.owner = navigation.window;
      this.useNative = native;
      this.binding = native ? bindModifiedWheel(port, handle) : null;
      if (!native) port.addEventListener("wheel", handle, { passive: false, signal });
    };
    configure();
    const config = navigation.manager.environment.config.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration("core.smoothScrolling") ||
        event.affectsConfiguration("core.wheelScrollDuration") ||
        event.affectsConfiguration("core.wheelScrollMultiplier")
      )
        configure();
    });
    port.addEventListener(
      "scroll",
      () => {
        if (this.retired) {
          const retired = this.retired;
          this.correctPosition();
          if (this.retired === retired && retired.frame == null)
            retired.frame = this.owner.requestAnimationFrame(() => {
              retired.frame = null;
              if (this.retired === retired) this.rememberPosition();
            });
          return;
        }
        if (this.native) {
          this.cancelEndConfirmation();
          this.nativeMoved = true;
          this.awaitingScroll = false;
          navigation.options.onScroll?.(port.scrollTop, port.scrollLeft);
        }
      },
      { passive: true, signal },
    );
    port.addEventListener(
      "scrollend",
      () => {
        if (!this.native || this.awaitingScroll) return;
        // After a jump Chromium can emit scrollend together with the very
        // first few pixels of a new discrete impulse. Keep it interruptible
        // until a further scroll arrives. A genuinely partial step (e.g.
        // chaining from another port) still finishes after a short pause.
        if (this.partialStep()) {
          this.confirmEnd ??= this.owner.setTimeout(() => this.endNative(), END_CONFIRMATION_MS);
        } else this.endNative();
      },
      { signal },
    );
    signal.addEventListener("abort", () => {
      this.releaseRetired();
      config.dispose();
      this.binding?.dispose();
      if (managedPorts.get(port) === this) managedPorts.delete(port);
    });
    this.configure = configure;
  }

  static forPort(port) {
    return managedPorts.get(port);
  }

  // A short output can pass under a stationary pointer during an outer
  // scroll. Do not steal its wheel claim or measure the child on each pulse.
  static canHandleWheel(geometry, event) {
    if (!geometry) return true;
    const shift = event.shiftKey && !event.deltaX && geometry.wheelShiftHorizontal;
    return Boolean(
      ((shift || event.deltaX) && (geometry.canScrollHorizontally || geometry.wheelContainX)) ||
      (!shift && event.deltaY && (geometry.canScrollVertically || geometry.wheelContainY)),
    );
  }

  // An instant DOM write does not stop Chromium's wheel animation. Keep
  // its trailing scroll events off a new drag, command or wheel trajectory.
  // During this handoff only, new wheel input uses the owned animator.
  retireNative(rebind = true) {
    if (!this.native) return;
    this.endNative();
    this.retired = {};
    this.rememberPosition();
    this.extendHandoff();
    if (rebind) this.configure();
  }

  releaseRetired() {
    if (!this.retired) return;
    this.owner.clearTimeout(this.retired.timer);
    if (this.retired.frame != null) this.owner.cancelAnimationFrame(this.retired.frame);
    this.retired = null;
  }

  extendHandoff() {
    const retired = this.retired;
    this.owner.clearTimeout(retired.timer);
    retired.timer = this.owner.setTimeout(() => {
      if (this.retired !== retired) return;
      this.releaseRetired();
      this.configure();
    }, QUIET_MS);
  }

  rememberPosition() {
    const state = this.retired;
    if (!state) return;
    state.top = this.element.scrollTop;
    state.left = this.element.scrollLeft;
  }

  correctPosition() {
    const port = this.element;
    if (!port.isConnected || this.owner !== this.navigation.window) {
      this.releaseRetired();
      this.configure();
      return;
    }
    const { top, left } = this.retired;
    if (top === port.scrollTop && left === port.scrollLeft) return;
    port.scrollTo({ top, left, behavior: "instant" });
    this.rememberPosition();
    this.controller?.syncPosition(port.scrollTop, port.scrollLeft);
    this.controller?.stopFollowing();
  }

  endNative() {
    if (!this.native) return;
    this.cancelEndConfirmation();
    this.native = false;
    this.nativeMoved = false;
    this.awaitingScroll = false;
    this.largestDelta = 0;
    this.distance = 0;
    this.elapsed = 0;
    this.owner.clearTimeout(this.endTimer);
    this.controller?.stopFollowing();
    this.navigation.endMotion();
  }

  cancelEndConfirmation() {
    if (this.confirmEnd == null) return;
    this.owner.clearTimeout(this.confirmEnd);
    this.confirmEnd = null;
  }

  partialStep() {
    const port = this.controller;
    const geometry = port?.geometry;
    if (!geometry) return false;
    const x = Math.max(0, geometry.scrollWidth - geometry.viewportWidth);
    const y = Math.max(0, geometry.scrollHeight - geometry.viewportHeight);
    return (
      shortOfStep(this.fromTop, port.scrollTop, this.stepY, 0, y) ||
      shortOfStep(this.fromLeft, port.scrollLeft, this.stepX, port.rtl ? -x : 0, port.rtl ? 0 : x)
    );
  }

  get controller() {
    return this.navigation.manager.documents
      .get(this.element.ownerDocument)
      ?.controllers.get(this.element);
  }

  // A measured list may correct the estimate of rows above the first
  // visible item. Move the entire trajectory by the accepted correction.
  // An unrelated external movement still cancels it on the next frame.
  static restoreAnchor(port, previous, top) {
    port.scrollTop = top;
    managedPorts.get(port)?.rememberPosition();
    const owner = activeScrolls.get(port);
    if (!owner || previous !== owner.publishedTop) return;
    owner.publishedTop = port.scrollTop;
    const delta = owner.publishedTop - previous;
    owner.top += delta;
    owner.animator.rebaseVertical(delta);
  }

  get active() {
    return this.native || this.animator.isAnimating();
  }

  getScrollTop() {
    return this.top;
  }
  getScrollLeft() {
    return this.left;
  }
  getMaxScrollTop() {
    return this.maxTop;
  }
  getMaxScrollLeft() {
    return this.maxLeft;
  }

  setScrollTop(value) {
    if (this.top === value) return false;
    this.top = value;
    return true;
  }

  setScrollLeft(value) {
    if (this.left === value) return false;
    this.left = value;
    return true;
  }

  prepareScrollFrame() {
    const port = this.element;
    if (!this.navigation.canNavigate() || !port.clientHeight || !port.clientWidth) return false;
    if (this.retired) this.correctPosition();
    // Popups can place the vertical rail on the left with direction:rtl.
    // Normalize their negative scrollLeft for the animator's positive range.
    if (!this.active) {
      const style = port.ownerDocument.defaultView.getComputedStyle(port);
      this.sign = style.direction === "rtl" ? -1 : 1;
      this.horizontal = /auto|scroll/.test(style.overflowX);
      this.vertical = /auto|scroll/.test(style.overflowY);
      this.lineHeight = parseFloat(style.lineHeight) || 16;
    }
    const top = this.vertical ? port.scrollTop : 0;
    const left = this.horizontal ? this.sign * port.scrollLeft : 0;
    const moved = this.publishedTop !== top || this.publishedLeft !== left;
    if (moved) {
      this.top = this.publishedTop = top;
      this.left = this.publishedLeft = left;
    }
    this.maxTop = this.vertical ? Math.max(0, port.scrollHeight - port.clientHeight) : 0;
    this.maxLeft = this.horizontal ? Math.max(0, port.scrollWidth - port.clientWidth) : 0;
    return !moved || !this.active;
  }

  updateScrollAnimationFrame() {
    const port = this.element;
    port.scrollTo({
      top: this.vertical ? this.top : undefined,
      left: this.horizontal ? this.left * this.sign : undefined,
      behavior: "instant",
    });
    const top = port.scrollTop,
      left = port.scrollLeft;
    this.publishedTop = this.vertical ? top : 0;
    this.publishedLeft = this.horizontal ? this.sign * left : 0;
    this.rememberPosition();
    // The native scroll notification may arrive next frame. Move the thumb
    // and pin hover before the owner can release any outgoing rows.
    this.controller?.syncPosition(top, left);
    this.navigation.options.onScroll?.(top, left);
  }

  handle(event, blocking = true) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || handledPulses.has(event))
      return;
    if (!event.deltaX && !event.deltaY) return;
    // A managed child has already had the first chance to cancel the event.
    // Auto-height notebook editors and lists at an edge can hand off to us.
    // Checkboxes and radios have no wheel action. Keep the same trajectory
    // when the moving form takes the pointer from a label onto its toggle.
    for (
      let node = event.target;
      node && node !== event.currentTarget && node !== this.element;
      node = node.parentElement
    ) {
      // A moving form can put a single-line text field under a stationary
      // pointer mid-gesture. Keep that vertical motion on its existing owner.
      // Starting on the field, editing it and horizontal input stay native.
      if (
        node.localName === "input" &&
        this.active &&
        !event.deltaX &&
        !event.shiftKey &&
        (node.type === "text" || node.type === "search") &&
        node.getRootNode().activeElement !== node
      )
        continue;
      if (
        node.matches?.(
          "input:not([type=checkbox],[type=radio]), textarea, select, [contenteditable=true]",
        ) ||
        (node.matches?.(".lumine-scrollport:not([data-scroll-wheel])") && !managedPorts.has(node))
      )
        return;
      if (node.localName === "lumine-text-editor" && !node.getModel?.()?.getAutoHeight?.()) return;
    }
    const nav = this.navigation;
    if (this.owner !== nav.window) this.configure?.();
    const native =
      this.binding && event.currentTarget === this.element && event.isTrusted && !event.altKey;
    const controller = native ? this.controller : null;
    if (native && !DOMWheelScroll.canHandleWheel(controller?.geometry, event)) return;
    if (native && (nativePulses.has(event) || this.binding.claim())) {
      nativePulses.add(event);
      this.awaitingScroll = true;
      const shift = event.shiftKey && !event.deltaX && process.platform !== "darwin";
      // The document's capturing scroll listener maintains both offsets.
      // Reading the DOM in a passive wheel callback can force layout.
      this.cancelEndConfirmation();
      this.fromTop = controller?.scrollTop;
      this.fromLeft = controller?.scrollLeft;
      this.stepY = event.deltaMode || shift ? 0 : event.deltaY;
      this.stepX = event.deltaMode ? 0 : shift ? event.deltaY : event.deltaX;
      const delta = shift ? 0 : Math.abs(event.deltaY);
      this.largestDelta = Math.max(this.largestDelta, delta);
      this.distance += delta;
      if (!this.native) this.startedAt = event.timeStamp;
      this.elapsed = event.timeStamp - this.startedAt;
      if (!this.native) {
        if (this.animator.isAnimating()) this.animator.cancel();
        this.native = true;
        nav.beginMotion();
      }
      // Reaching an edge can leave a wheel pulse without a scrollend.
      this.owner.clearTimeout(this.endTimer);
      this.endTimer = this.owner.setTimeout(() => this.endNative(), QUIET_MS);
      return;
    }
    if (nativePulses.has(event)) return;
    // A passive pulse still belongs to Chromium. Starting the fallback
    // here would scroll twice, even if preventDefault were omitted.
    if ((!blocking || !event.cancelable) && !this.native && !this.retired) return;
    this.retireNative();
    if (this.retired) this.extendHandoff();
    if (!this.prepareScrollFrame()) {
      this.cancel();
      if (!this.prepareScrollFrame()) return;
    }
    const { x, y, direct, distanceScale } = this.input.read(
      event,
      this.element,
      this.options.getLineHeight?.() ?? this.lineHeight,
      nav.setting("altWheelScrollMultiplier"),
      process.platform,
    );
    // Huge canvas tables compress logical rows into a smaller DOM extent.
    // Convert the input distance once, before accumulating subpixel deltas.
    const verticalScale = this.options.getVerticalScale?.() ?? 1;
    const multiplier = nav.setting("wheelScrollMultiplier");
    const duration = nav.smoothScrolling
      ? WheelInput.durationFor(nav.setting("wheelScrollDuration"), x, y, distanceScale)
      : 0;
    if (
      this.animator.scrollBy({
        x: x * this.sign * multiplier,
        y: y * verticalScale * multiplier,
        timestamp: event.timeStamp,
        direct: direct || !duration,
        duration,
        distanceScale,
      })
    ) {
      if (blocking && event.cancelable) event.preventDefault();
      else handledPulses.add(event);
      return;
    }

    // Chromium enforces overscroll containment for native motion. Forwarded
    // wheel events and custom gains go through this path instead. Consult the
    // current policy only on an exhausted port, before a parent sees the event.
    const style = this.element.ownerDocument.defaultView.getComputedStyle(this.element);
    const blockX = x && this.horizontal && style.overscrollBehaviorX !== "auto";
    const blockY = y && this.vertical && style.overscrollBehaviorY !== "auto";
    if (!blockX && !blockY) return;
    if ((!x || blockX) && (!y || blockY)) event.preventDefault();
    else WheelInput.contain(event, blockX ? "x" : "y");
  }

  cancel() {
    if (this.retired) {
      // One command can interrupt the keyboard binding, move the port
      // and then reveal its declarative scrollbar in the same turn.
      // Keep that write instead of treating it as a late browser frame.
      if (this.retired.writing) this.rememberPosition();
      else this.correctPosition();
    }
    this.retireNative();
    if (this.animator.isAnimating()) this.animator.cancel();
    if (this.retired && !this.retired.writing) {
      const state = this.retired;
      state.writing = true;
      // An interrupting caller can write its destination in the same turn.
      queueMicrotask(() => {
        state.writing = false;
        if (this.retired === state) this.rememberPosition();
      });
    }
  }
};
