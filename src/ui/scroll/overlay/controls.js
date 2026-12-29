"use strict";

// Also serialized into isolated documents. All dependencies enter through the factory.
module.exports = function createControls() {
  const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
  const finite = (value) => (Number.isFinite(value) ? Math.max(0, value) : 0);

  // Visibility is independent of geometry. Extending the deadline does not
  // replace a timer for repeated navigation commands. Scroll position updates
  // never extend this deadline: wheel and automatic scrolling use hover only.
  class ScrollbarActivity {
    constructor({ window, onChange, delay = 700 }) {
      this.window = window;
      this.onChange = onChange;
      this.delay = delay;
      this.active = false;
      this.timer = null;
    }

    reveal(duration = this.delay) {
      if (this.disposed) return;
      this.deadline = this.window.performance.now() + duration;
      if (!this.active) {
        this.active = true;
        this.onChange(true);
      }
      if (this.timer === null) this.schedule(duration);
    }

    schedule(delay) {
      this.timer = this.window.setTimeout(() => {
        this.timer = null;
        if (this.disposed) return;
        const remaining = this.deadline - this.window.performance.now();
        if (remaining > 0) this.schedule(remaining);
        else {
          this.active = false;
          this.onChange(false);
        }
      }, delay);
    }

    clear() {
      if (this.timer !== null) this.window.clearTimeout(this.timer);
      this.timer = null;
      if (this.active) {
        this.active = false;
        this.onChange(false);
      }
    }

    dispose() {
      this.disposed = true;
      if (this.timer !== null) this.window.clearTimeout(this.timer);
      this.timer = null;
      this.active = false;
    }
  }

  function scrollbarSize(element, editor = false) {
    const window = element.ownerDocument.defaultView;
    if (!window) return 10;
    const style = window.getComputedStyle(element);
    const value = parseFloat(
      style.getPropertyValue(editor ? "--scrollbar-size-editor" : "--scrollbar-size"),
    );
    return Number.isFinite(value) ? clamp(value, 4, 40) : 10;
  }

  function scrollbarPresentation(element, options = {}) {
    const item = element.closest(".item-views > *");
    const window = element.ownerDocument.defaultView;
    const requestedLayout = options.layout || element.dataset.scrollbarLayout;
    const explicitLayout = ["overlay", "gutter"].includes(requestedLayout) ? requestedLayout : null;
    const inheritedGutter = element.parentElement?.closest("[data-scrollbar-layout='gutter']");
    const gutter = explicitLayout === "gutter" || (!explicitLayout && !!inheritedGutter);
    let primary = !!item && !gutter;
    if (
      element.closest(
        "lumine-overlay,.panel.modal,[role='dialog'],[role='menu'],[role='listbox'],.select-list,.popover,.tooltip",
      )
    )
      primary = false;
    if (primary && element !== item) {
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = window?.getComputedStyle(ancestor);
        if (style && /auto|scroll/.test(`${style.overflowX} ${style.overflowY}`)) {
          primary = false;
          break;
        }
        if (ancestor === item) break;
      }
    }
    const requestedKind =
      options.kind ||
      element.dataset.scrollbarKind ||
      (primary
        ? element.parentElement?.closest("[data-scrollbar-kind]")?.dataset.scrollbarKind
        : null);
    const kind = ["document", "panel", "inline"].includes(requestedKind)
      ? requestedKind
      : primary
        ? element.closest("lumine-dock")
          ? "panel"
          : "document"
        : "inline";
    const layout = explicitLayout || (inheritedGutter || kind === "inline" ? "gutter" : "overlay");
    const requestedPolicy = options.policy || element.dataset.scrollbar;
    const policy =
      requestedPolicy && requestedPolicy !== "auto"
        ? requestedPolicy
        : layout === "overlay" && kind === "panel"
          ? "hover"
          : "always";
    return {
      layout,
      kind,
      policy,
      primary,
      focusOwner:
        options.focusOwner || (primary ? element.closest("lumine-pane") : element) || element,
    };
  }

  class OverlayScrollbar {
    constructor({
      document,
      orientation = "vertical",
      onScroll,
      onDragChange = () => {},
      stretchTrack = false,
      timelineOwnsPosition = false,
    }) {
      this.orientation = orientation;
      this.onScroll = onScroll;
      this.onDragChange = onDragChange;
      this.stretchTrack = stretchTrack;
      this.timelineOwnsPosition = timelineOwnsPosition;
      this.element = document.createElement("div");
      this.element.className = `lumine-scrollbar ${orientation}`;
      this.element.dataset.scrollbarChrome = "";
      this.element.setAttribute("role", "presentation");
      this.element.setAttribute("aria-hidden", "true");
      this.thumb = document.createElement("div");
      this.thumb.className = "scrollbar-thumb";
      this.element.appendChild(this.thumb);
      this.metrics = {};
      this.listeners = {
        pointerdown: (event) => this.pointerDown(event),
        pointermove: (event) => this.pointerMove(event),
        pointerup: (event) => {
          const drag = this.drag;
          if (!drag || drag.id !== event.pointerId) return;
          this.pointerMove(event);
          if (this.drag === drag) this.endDrag();
        },
        pointercancel: (event) => {
          if (this.drag?.id === event.pointerId) this.endDrag();
        },
        lostpointercapture: (event) => {
          if (this.drag?.id === event.pointerId) this.endDrag();
        },
        mousedown: (event) => {
          event.preventDefault();
          event.stopPropagation();
        },
        click: (event) => event.stopPropagation(),
      };
      for (const [name, callback] of Object.entries(this.listeners))
        this.element.addEventListener(name, callback);
    }

    update(metrics) {
      const old = this.metrics;
      this.metrics = {
        extent: finite(metrics.extent),
        viewport: finite(metrics.viewport),
        trackSize: finite(metrics.trackSize ?? metrics.viewport),
        position: finite(metrics.position),
        canScroll: metrics.canScroll !== false,
        thickness: finite(metrics.thickness) || 10,
      };
      this.maximum = Math.max(0, this.metrics.extent - this.metrics.viewport);
      this.thumbSize = Math.min(
        this.metrics.trackSize,
        Math.max(
          20,
          this.metrics.extent
            ? (this.metrics.trackSize * this.metrics.viewport) / this.metrics.extent
            : 0,
        ),
      );
      this.travel = Math.max(0, this.metrics.trackSize - this.thumbSize);
      this.element.classList.toggle("is-scrollable", this.metrics.canScroll && this.maximum > 0);
      const horizontal = this.orientation === "horizontal";
      const sizeKey = horizontal ? "width" : "height";
      const thicknessKey = horizontal ? "height" : "width";
      if (!this.stretchTrack && old.trackSize !== this.metrics.trackSize)
        this.element.style[sizeKey] = `${this.metrics.trackSize}px`;
      if (old.thickness !== this.metrics.thickness)
        this.element.style[thicknessKey] = `${this.metrics.thickness}px`;
      if (this.lastThumbSize !== this.thumbSize) {
        this.thumb.style[sizeKey] = `${this.thumbSize}px`;
        this.lastThumbSize = this.thumbSize;
      }
      if (
        this.drag &&
        (old.trackSize !== this.metrics.trackSize || old.viewport !== this.metrics.viewport)
      )
        this.drag.geometryDirty = true;
      this.updatePosition(this.metrics.position);
    }

    updatePosition(position) {
      this.metrics.position = clamp(finite(position), 0, this.maximum || 0);
      const offset = this.maximum ? (this.metrics.position / this.maximum) * this.travel : 0;
      if (offset === this.lastOffset) return;
      this.lastOffset = offset;
      // The editor samples its own scroll timeline on both axes. Updating
      // the underlying CSS as well dirties style before it measures a
      // selection. Keep the logical position live for pointer takeover.
      if (this.motion && this.timelineOwnsPosition) return;
      this.writeOffset();
    }

    writeOffset() {
      const offset = this.lastOffset;
      this.thumb.style.transform =
        this.orientation === "horizontal" ? `translateX(${offset}px)` : `translateY(${offset}px)`;
    }

    // In a right-to-left scrollport the inline timeline starts at the
    // right edge. The overlay still measures both offsets from the left.
    followPort(port, rtl = false) {
      const { ScrollTimeline } = port.ownerDocument.defaultView;
      if (!ScrollTimeline || this.drag || !this.maximum || !this.travel) return this.follow(null);
      if (this.motion && this.motionTravel === this.travel && this.motionRTL === rtl) return;
      const vertical = this.orientation === "vertical";
      const timeline =
        this.motion?.timeline ??
        new ScrollTimeline({ source: port, axis: vertical ? "block" : "inline" });
      this.motionTravel = this.travel;
      this.motionRTL = rtl;
      const translate = vertical ? "translateY" : "translateX";
      this.follow(timeline, [
        { transform: `${translate}(${rtl ? this.travel : 0}px)` },
        { transform: `${translate}(${rtl ? 0 : this.travel}px)` },
      ]);
    }

    // Install the final position before cancelling the compositor effect,
    // including a drag or a keyboard command in the middle of a gesture.
    follow(timeline, frames) {
      if (!timeline || this.drag) {
        if (this.motion && this.timelineOwnsPosition) this.writeOffset();
        this.motion?.cancel();
        this.motion = null;
      } else if (this.motion?.timeline === timeline) {
        this.motion.effect.setKeyframes(frames);
      } else {
        this.motion?.cancel();
        this.motion = this.thumb.animate(frames, { timeline, fill: "both" });
      }
    }

    pointerDown(event) {
      if (this.destroyed || event.button !== 0 || !this.metrics.canScroll || !this.maximum) return;
      event.preventDefault();
      event.stopPropagation();
      this.endDrag();
      if (this.destroyed || this.drag) return;
      this.follow(null);
      const rect = this.element.getBoundingClientRect();
      const horizontal = this.orientation === "horizontal";
      const coordinate = horizontal ? event.clientX : event.clientY;
      const start = horizontal ? rect.left : rect.top;
      const onThumb = event.target === this.thumb || this.thumb.contains(event.target);
      const drag = {
        id: event.pointerId,
        start,
        offset: onThumb ? coordinate - start - this.lastOffset : this.thumbSize / 2,
        geometryDirty: false,
      };
      this.drag = drag;
      this.element.classList.add("is-dragging");
      this.onDragChange(true, this.metrics.position);
      // Taking over a glide can synchronously hide or replace the owner.
      if (this.destroyed || this.drag !== drag) return;
      try {
        this.element.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer tests do not create an active platform pointer.
      }
      const position = onThumb ? this.metrics.position : this.positionForCoordinate(coordinate);
      this.updatePosition(position);
      this.onScroll(position, { jump: !onThumb });
    }

    positionForCoordinate(coordinate) {
      if (!this.travel) return 0;
      return (
        clamp((coordinate - this.drag.start - this.drag.offset) / this.travel, 0, 1) * this.maximum
      );
    }

    pointerMove(event) {
      if (!this.drag || this.drag.id !== event.pointerId || this.destroyed) return;
      event.preventDefault();
      event.stopPropagation();
      if (this.drag.geometryDirty) {
        const rect = this.element.getBoundingClientRect();
        this.drag.start = this.orientation === "horizontal" ? rect.left : rect.top;
        this.drag.geometryDirty = false;
      }
      const coordinate = this.orientation === "horizontal" ? event.clientX : event.clientY;
      const position = this.positionForCoordinate(coordinate);
      if (position === this.metrics.position) return;
      this.updatePosition(position);
      this.onScroll(position, { jump: false });
    }

    endDrag() {
      const drag = this.drag;
      if (!drag) return;
      this.drag = null;
      this.element.classList.remove("is-dragging");
      if (this.element.hasPointerCapture?.(drag.id)) this.element.releasePointerCapture(drag.id);
      this.onDragChange(false, this.metrics.position);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.follow(null);
      this.endDrag();
      for (const [name, callback] of Object.entries(this.listeners))
        this.element.removeEventListener(name, callback);
      this.element.remove();
    }
  }

  return { clamp, ScrollbarActivity, OverlayScrollbar, scrollbarSize, scrollbarPresentation };
};
