"use strict";

const bindModifiedWheel = require("../../../ui/scroll/modified-wheel");
const { roundToPhysicalPixelBoundary } = require("../component-helpers");
const { originForOffset } = require("./scroll-coordinate-space");

// Keep the full input range in Blink. Only the animation, never the wheel
// destination, is clamped to the rows the renderer has actually mounted.
// Stay below the layout limit even at high zoom. Very large documents
// continue to use the editor's bounded logical coordinate space.
const MAX_EXTENT = 4_000_000;
// A small initial band keeps its edges close to the rasterized viewport.
// Expand it for bursts that could exhaust this reserve in a single long task.
const DEFAULT_TILES = 3;
const FOCUSED_TILES = 8;
const FAST_TILES = 16;
const FAST_SPEED = 6; // CSS pixels per millisecond
const LOOKAHEAD_MS = 64;
const JUMP_TILES = 0;
const GROW_INTERVAL = 48;
const RESERVE_IDLE = 180;
const GESTURE_GAP = 160;

function verticalFrame(offset, translation) {
  return { offset, transform: `translateY(${translation}px)` };
}

function horizontalFrame(offset, translation) {
  return { offset, transform: `translateX(${translation}px)` };
}

// Make the extra track length an integral number of physical pixels.
// Otherwise Blink can round the viewport and track in opposite directions
// and leave the logical end unreachable at fractional zoom.
function physicalRange(maximum, gain, scale) {
  if (!maximum) return 0;
  return Math.max(1 / scale, roundToPhysicalPixelBoundary(Math.ceil(maximum / gain), scale));
}

// At high offsets Blink's readback can still lose a fraction of a pixel.
function logicalOffset(value, range, maximum, scale) {
  if (value <= 0) return 0;
  if (range - value <= 0.5 / scale + 1 / 64) return maximum;
  return (value * maximum) / range;
}

function keyframes(start, end, maximum, scale, from = 0, to = start - end, frame = verticalFrame) {
  const span = end - start;
  const steps = Math.round(span * scale);
  if (steps <= 0 || !maximum) return [frame(0, from), frame(1, from)];
  // Keep integer samples away from the boundary of each step. A half-pixel
  // bias can round up again when Blink converts a long timeline to ticks.
  const bias = 0.25 / scale;
  const first = Math.max(0, (start - bias) / maximum);
  const last = Math.min(1, (end - bias) / maximum);
  const frames = [];
  if (first > 0) frames.push(frame(0, from));
  const motion = frame(first, from);
  motion.easing = `steps(${steps}, end)`;
  frames.push(motion, frame(last, to));
  if (last < 1) frames.push(frame(1, to));
  return frames;
}

function insertWrapper(element, className) {
  const wrapper = element.ownerDocument.createElement("div");
  wrapper.className = className;
  element.parentNode.insertBefore(wrapper, element);
  wrapper.moveBefore(element, null);
  return wrapper;
}

function unwrap(wrapper) {
  const parent = wrapper.parentNode;
  while (wrapper.firstChild) parent.moveBefore(wrapper.firstChild, wrapper);
  wrapper.remove();
}

// Keep the scrollbars, overlays and hit-test viewport stationary. Move
// the existing nodes in place so the hidden input keeps focus and IME.
function mountFrame({ scrollContainer, gutterContainer, content }) {
  const track = insertWrapper(scrollContainer, "editor-scroll-track");
  const clip = insertWrapper(scrollContainer, "editor-scroll-frame");
  clip.moveBefore(gutterContainer.element, scrollContainer);
  const bands = [
    insertWrapper(content, "editor-scroll-band"),
    insertWrapper(gutterContainer.innerElement, "editor-scroll-band"),
  ];
  return { track, clip, bands };
}

class NativeScroll {
  static releaseFrame(view) {
    const frame = view.nativeScrollFrame;
    if (!frame) return;
    view.nativeScrollFrame = null;
    for (const band of frame.bands) unwrap(band);
    unwrap(frame.clip);
    unwrap(frame.track);
  }

  static eligible(view) {
    const model = view.props.model;
    const presentation = view.scrollbarPresentation;
    if (
      !presentation.primary ||
      presentation.kind !== "document" ||
      presentation.layout !== "overlay" ||
      !view.visible ||
      !view.hasInitialMeasurements ||
      !view.refs.gutterContainer ||
      !model.nativeScrolling ||
      model.isMini() ||
      model.getAutoWidth() ||
      model.getAutoHeight() ||
      !model.getSmoothScrolling() ||
      model.getWheelScrollDuration() !== 120 ||
      !view.window.ScrollTimeline ||
      !view.element.moveBefore
    )
      return false;
    const gain = model.getWheelScrollMultiplier();
    const extent = Math.max(view.getMaxScrollTop(), view.getMaxScrollLeft());
    return Number.isFinite(gain) && gain > 0 && extent > 0 && extent / gain < MAX_EXTENT;
  }

  constructor(view) {
    this.view = view;
    this.window = view.window;
    const port = view.refs.clientContainer;
    this.port = port;
    this.timeline = new this.window.ScrollTimeline({ source: port, axis: "block" });
    this.recentTiles = new Map();
    this.active = false;
    this.extra = DEFAULT_TILES;
    this.base = 0;
    this.origin = 0;
    // Blink can reveal the focused input when we wrap it in a scrollport,
    // or restore old offsets after display:none even if the frame was
    // unwrapped. Only a fresh, unfocused port has a known zero position.
    const atOrigin =
      view.nativeScrollFrame === undefined && !port.contains(port.ownerDocument.activeElement);
    this.nativeTop = this.nativeLeft = atOrigin ? 0 : null;
    const frame = (view.nativeScrollFrame ??= mountFrame(view.refs));
    this.track = frame.track;
    this.clip = frame.clip;
    this.bands = frame.bands;
    this.layers = new Map();
    for (const band of this.bands) this.addLayer(band);
    for (const layer of view.element.verticalScrollLayers ?? []) this.addLayer(layer);
    port.classList.add("editor-native-scroll");
    port.style.overflow = "auto";
    view.element.removeEventListener("wheel", view.didMouseWheel);
    this.bindWheel();
    this.onScroll = this.onScroll.bind(this);
    this.onEnd = this.onEnd.bind(this);
    port.addEventListener("scroll", this.onScroll, { passive: true });
    port.addEventListener("scrollend", this.onEnd);
  }

  dispose(retainFrame = false) {
    const { port, view } = this;
    port.removeEventListener("scroll", this.onScroll);
    port.removeEventListener("scrollend", this.onEnd);
    if (this.wheelTimer != null) this.window.clearTimeout(this.wheelTimer);
    this.wheel?.dispose();
    view.element.addEventListener("wheel", view.didMouseWheel, { passive: false });
    if (this.reserveTimer != null) this.window.clearTimeout(this.reserveTimer);
    for (const layer of this.layers.keys()) this.removeLayer(layer);
    port.style.overflow = "clip";
    port.classList.remove("editor-native-scroll");
    if (!retainFrame) NativeScroll.releaseFrame(view);
    this.onEnd();
  }

  clearRecentTiles() {
    for (const tile of this.recentTiles.values()) tile.destroy();
    this.recentTiles.clear();
  }

  bindWheel() {
    this.wheel = bindModifiedWheel(this.view.element, this.view.didMouseWheel);
  }

  // Reading token colors immediately after inserting rows forces Blink
  // to recalculate styles inline. Newly exposed rows in a large jump can
  // finish their ligature checks in the next task, even if input stops.
  deferScrollShaping() {
    const { view } = this;
    if (!this.verticalActive || !view.shapingUpdates.size) return false;
    const first = view.getFirstVisibleRow();
    const last = view.getLastVisibleRow();
    let exposed = false;
    for (const { props } of view.shapingUpdates) {
      if (props.screenLine === view.previousLongestLine || props.offScreen) return false;
      const row = props.screenRow;
      if (row < first || row > last) continue;
      if (
        !this.gesture?.largeStep ||
        (row >= view.mountedTileStartRow && row < view.mountedTileEndRow)
      )
        return false;
      exposed = true;
    }
    if (exposed && this.shapingTimer == null) {
      this.shapingTimer = this.window.setTimeout(() => {
        this.shapingTimer = null;
        if (view.nativeScroll === this && this.shapingPending) view.updateShapingBoundaries();
      }, 0);
    }
    this.shapingPending = true;
    return true;
  }

  // An individual input larger than a screen is already a jump. Chromium
  // can cap the first animated wheel step at the height of its scrollport.
  // Let the editor accumulate these bursts, keeping the native offset for
  // programmatic writes only until this gesture has gone quiet.
  wheelMode(event) {
    if (!event.isTrusted || !this.port.contains(event.target)) return "editor";
    const modified = event.altKey || event.ctrlKey || event.metaKey;
    // A renderer stall can coalesce an entire sequence of precision events
    // into one large delta. The compositor already owns that gesture.
    const continuing = event.timeStamp - this.lastWheelTime < GESTURE_GAP;
    this.lastWheelTime = event.timeStamp;
    const first = this.wheelTimer == null;
    if (first) {
      if (
        !modified &&
        (continuing || event.shiftKey || event.deltaMode || Math.abs(event.deltaY) <= this.height)
      )
        return this.wheel.claim() ? "native" : "editor";
      if (!modified) this.resizeReserve(JUMP_TILES);
      this.port.style.overflow = "hidden";
      this.wheel.dispose();
      this.wheel = null;
      this.view.element.addEventListener("wheel", this.view.didMouseWheel, { passive: false });
    } else this.window.clearTimeout(this.wheelTimer);
    this.wheelTimer = this.window.setTimeout(() => {
      this.wheelTimer = null;
      this.port.style.overflow = "auto";
      this.bindWheel();
    }, GESTURE_GAP);
    this.onEnd();
    // The compositor may already have advanced the first step before its
    // passive event reaches us. Easing from the old position would rewind it.
    if (first && !modified) return "jump";
    // Blink may combine the first few pulses into a screen-sized jump,
    // then deliver smaller pulses separately. Keep the whole burst direct
    // so reversing it cannot discard the unfinished part of a glide.
    if (
      !modified &&
      !event.shiftKey &&
      !event.deltaMode &&
      this.extra === JUMP_TILES &&
      event.deltaY
    )
      return "direct";
    return "editor";
  }

  // An external layer (for example file and hunk controls spanning both
  // gutters) must use exactly the same timeline and origin as the text.
  addLayer(layer) {
    const animation = layer.animate([verticalFrame(0, 0), verticalFrame(1, 0)], {
      timeline: this.timeline,
      fill: "both",
      easing: "linear",
    });
    this.layers.set(layer, animation);
    if (!this.verticalActive) animation.effect.target = null;
    if (this.height != null) this.updateLayer(layer, animation);
  }

  removeLayer(layer) {
    this.layers.get(layer)?.cancel();
    this.layers.delete(layer);
    layer.style.height = "";
    layer.style.transform = "";
  }

  updateLayer(layer, animation) {
    const height = this.view.getPhysicalScrollHeight() + "px";
    if (layer.style.height !== height) layer.style.height = height;
    if (!this.verticalActive || !this.frames) {
      if (animation.effect.target) animation.effect.target = null;
      layer.style.transform = this.directTransform();
    } else {
      animation.effect.setKeyframes(this.frames);
      if (!animation.effect.target) animation.effect.target = layer;
      layer.style.transform = "";
    }
  }

  updateLayers() {
    for (const [layer, animation] of this.layers) this.updateLayer(layer, animation);
    // The full input range can run ahead of the rows on screen. Project
    // the same two stops and pixel steps onto the thumb's shorter track.
    const rail = this.view.refs.verticalScrollbar.scrollbar;
    if (!this.verticalActive || !this.frames || !rail.maximum) return rail.follow(null);
    const ratio = rail.travel / rail.maximum;
    rail.follow(
      this.timeline,
      keyframes(this.base, this.end, this.maximum, this.scale, this.base * ratio, this.end * ratio),
    );
  }

  // Only fully mounted lines can pan independently. Very long lines
  // need the renderer to replace their horizontal window first.
  updateHorizontalMotion() {
    const { view, right, scale } = this;
    if (
      !right ||
      this.direct ||
      originForOffset(right) ||
      view.renderedScreenLines.some((line) => line.startScreenColumn != null)
    )
      return this.stopHorizontalMotion();
    const rail = view.refs.horizontalScrollbar.scrollbar;
    const y = (view.renderOriginTop || 0) - this.origin;
    const previous = this.horizontalMotion;
    if (
      previous &&
      previous.y === y &&
      previous.right === right &&
      previous.scale === scale &&
      previous.travel === rail.travel
    )
      return;
    const timeline =
      previous?.animation.timeline ??
      new this.window.ScrollTimeline({ source: this.port, axis: "inline" });
    const frames = keyframes(
      0,
      right,
      right,
      scale,
      0,
      -roundToPhysicalPixelBoundary(right, scale),
      (offset, x) => ({ offset, transform: `translate(${x}px, ${y}px)` }),
    );
    const animation =
      previous?.animation ?? view.refs.content.animate(frames, { timeline, fill: "both" });
    if (previous) animation.effect.setKeyframes(frames);
    this.horizontalMotion = { animation, right, scale, y, travel: rail.travel };
    rail.follow(timeline, keyframes(0, right, right, scale, 0, rail.travel, horizontalFrame));
  }

  stopHorizontalMotion() {
    if (!this.horizontalMotion) return;
    this.horizontalMotion.animation.cancel();
    this.horizontalMotion = null;
    this.view.refs.horizontalScrollbar?.scrollbar.follow(null);
  }

  // When successive samples skip entire screens, preparing two large
  // margins on every tick starves the next input. Keep the native range,
  // but publish a small tile window and its transform in one render.
  willMove(from, to) {
    this.animatorStep = this.view.scrollAnimator.applyingFrame;
    const time = this.window.performance.now();
    const elapsed = this.time == null ? Infinity : time - this.time;
    this.time = time;
    const delta = Math.abs(to - from);
    let speed = delta / Math.max(8, elapsed);
    if (this.top !== to) {
      this.gesture = null;
      if (speed > 32 || (elapsed < 80 && delta >= this.view.getClientContainerHeight()))
        this.resizeReserve(JUMP_TILES);
      return;
    }

    if (this.extra === JUMP_TILES) this.resizeReserve(DEFAULT_TILES);
    const direction = Math.sign(to - from);
    if (!this.gesture || elapsed >= GESTURE_GAP)
      this.gesture = { time, top: to, direction, turn: from };
    const gesture = this.gesture;
    gesture.largeStep = delta >= this.height / 2;
    if (direction !== gesture.direction) {
      // The starting viewport is the first end of a scan. A long pass
      // cannot fit in the reserve, so don't bias a later refill towards
      // an unrelated midpoint as we cross it on the way back.
      const tileHeight = this.view.getRowsPerTile() * this.view.getLineHeight();
      const span = Math.abs(gesture.turn - from);
      gesture.center = span <= (this.extra - 2) * tileHeight ? (gesture.turn + from) / 2 : null;
      gesture.turn = from;
      gesture.direction = direction;
    }

    // A cold viewport reacts to the first fast sample. Once it has a
    // working margin, use displacement over a whole growth interval so
    // coalesced pulses and short reversals don't inflate the reserve.
    if (this.extra >= FOCUSED_TILES) {
      const interval = time - gesture.time;
      if (interval < GROW_INTERVAL) return;
      speed = Math.abs(to - gesture.top) / interval;
      gesture.top = to;
      gesture.time = time;
    }
    if (
      speed > FAST_SPEED &&
      this.extra < FAST_TILES &&
      speed * LOOKAHEAD_MS > this.extra * this.view.getRowsPerTile() * this.view.getLineHeight() &&
      (this.lastGrowth == null || time - this.lastGrowth >= GROW_INTERVAL)
    ) {
      // Mounting the entire fast reserve in one turn also measures every
      // newly highlighted row in that turn. Add just one tile on each side.
      this.lastGrowth = time;
      this.resizeReserve(this.extra + 1);
    }
  }

  resizeReserve(extra) {
    if (this.extra === extra) return;
    this.extra = extra;
    this.refill = true;
    if (extra <= DEFAULT_TILES) this.lastGrowth = null;
  }

  // Only the focused document prepares extra rows between gestures. Share
  // one timer with the post-burst shrink and never grow an already complete
  // document. A jump first returns to the small, immediately usable band.
  restingTiles() {
    if (!this.view.focused || this.extra === JUMP_TILES) return DEFAULT_TILES;
    if (this.base === 0 && this.end === this.maximum) return Math.min(this.extra, FOCUSED_TILES);
    return FOCUSED_TILES;
  }

  scheduleReserve(delay) {
    if (this.reserveTimer != null || (!this.active && this.extra === this.restingTiles())) return;
    this.reserveTimer = this.window.setTimeout(() => {
      this.reserveTimer = null;
      const elapsed = this.window.performance.now() - (this.time ?? -Infinity);
      if (elapsed < RESERVE_IDLE) return this.scheduleReserve(RESERVE_IDLE - elapsed);
      // On a busy renderer this timeout can overtake a native scroll event.
      // Consume any pending movement before retiring the mounted rows.
      if (this.active) {
        const moved = this.onScroll();
        if (this.view.nativeScroll !== this) return;
        if (moved && this.active) return this.scheduleReserve(RESERVE_IDLE);
      }
      // Some input sources omit scrollend. Release animated text and the
      // thumb even if the last movement didn't require mounting any rows.
      this.onEnd();
      if (this.view.nativeScroll !== this) return;
      const target = this.restingTiles();
      if (target === this.extra) return;
      if (this.view.updateScheduled) return this.scheduleReserve(RESERVE_IDLE);
      const grow = this.extra >= DEFAULT_TILES && this.extra < target;
      this.resizeReserve(grow ? this.extra + 1 : target);
      if (grow) this.scheduleReserve(GROW_INTERVAL);
      this.view.scheduleUpdate();
    }, delay);
  }

  // Keep the existing tiles until the remaining distance is small enough
  // to need a refill. A reversal can reuse the rows behind the viewport.
  startRow(first, rows, mounted) {
    const view = this.view;
    const center = first - this.extra * rows;
    // Keep short taps and reversals inside the reserve. In sustained
    // motion slide just far enough to retain half the margin on each side.
    // Recentering many tiles at once delays keyboard and drag updates.
    const steadyWheel =
      this.extra >= FOCUSED_TILES &&
      this.gesture &&
      !this.gesture.largeStep &&
      this.gesture.center == null;
    // Growing a moving wheel reserve already adds two tiles. Slide from
    // the mounted start, so that one small step cannot also recenter it.
    // The slack uses the new span and never consults the old end row.
    const slidingAnimation =
      !this.refill &&
      (view.keyboardScroll.active || (this.animatorStep && view.scrollAnimator.isAnimating()));
    if ((steadyWheel || slidingAnimation) && mounted != null && this.previousRows === rows) {
      const slack = Math.floor(this.extra / 2) * rows;
      return Math.max(0, Math.min(center + slack, Math.max(mounted, center - slack)));
    }
    const top = view.getScrollTop();
    const tileHeight = rows * view.getLineHeight();
    const margin = this.extra * tileHeight * 0.5;
    let candidate = Math.max(0, center);
    // Keep a short scan mounted only while both sides retain their margin.
    if (this.gesture?.center != null && candidate > 0) {
      const shift = Math.round((this.gesture.center - top) / tileHeight);
      if (Math.abs(shift) + 1 <= this.extra / 2) candidate = Math.max(0, candidate + shift * rows);
    }
    if (mounted == null || this.refill || this.previousRows !== rows) return candidate;
    // Both render passes must refer to the same committed tile range. This
    // pass may have already moved the bands before measurement runs again.
    const endRow = view.mountedTileEndRow;
    if (
      (mounted === 0 || top - view.pixelPositionBeforeBlocksForRow(mounted) >= margin) &&
      (endRow >= view.props.model.getApproximateScreenLineCount() ||
        view.pixelPositionBeforeBlocksForRow(endRow) - view.getScrollBottom() >= margin) &&
      first >= mounted &&
      view.getLastVisibleRow() < view.mountedTileEndRow
    )
      return mounted;
    return candidate;
  }

  prepare() {
    const view = this.view;
    this.base = roundToPhysicalPixelBoundary(
      view.pixelPositionBeforeBlocksForRow(view.getRenderedStartRow()),
      this.window.devicePixelRatio,
    );
    // Keep retained rows at the same coordinates in the composited layer.
    // Changing the paint origin on every refill invalidates pixels Blink
    // could reuse. Only the animation limits follow the mounted rows.
    this.origin = roundToPhysicalPixelBoundary(
      originForOffset(this.base),
      this.window.devicePixelRatio,
    );
    // scrollTo and its readback can force layout. Do that before replacing
    // the token DOM during editor-driven motion. When the document grows,
    // let sync() resize the track first or Blink can clip the new position.
    if (
      !view.measuredContent &&
      (this.wheelTimer != null ||
        view.keyboardScroll.active ||
        view.refs.verticalScrollbar?.scrollbar.drag ||
        view.refs.horizontalScrollbar?.scrollbar.drag) &&
      this.maximum === view.getMaxScrollTop() &&
      this.right === view.getMaxScrollLeft()
    )
      this.syncPosition();
  }

  // Keep the variable extent on the two boxes that need it. An inherited
  // custom property makes Blink restyle every token when a line is added.
  resizeTrack(dimension, range) {
    this.track.style[dimension] = `calc(100% + ${range}px)`;
    this.clip.style[dimension] = `calc(100% - ${range}px)`;
  }

  sync() {
    const view = this.view;
    const gain = view.props.model.getWheelScrollMultiplier();
    const maximum = view.getMaxScrollTop();
    const right = view.getMaxScrollLeft();
    const height = view.getScrollContainerClientHeight();
    const scale = this.window.devicePixelRatio;
    const endRow = view.getRenderedEndRow();
    const bottom = view.pixelPositionBeforeBlocksForRow(endRow);
    const end =
      endRow === view.props.model.getApproximateScreenLineCount()
        ? maximum
        : Math.max(
            this.base,
            Math.min(maximum, roundToPhysicalPixelBoundary(bottom - height, scale)),
          );
    // The first pass has queried the new tiles but the mounted bounds still
    // belong to the previous frame. A restored tab can have a smaller reserve.
    // Only let startRow reuse those bounds once both passes have finished.
    if (view.measuredContent) {
      this.refill = false;
      this.previousRows = view.getRowsPerTile();
    }
    // For gain 0.5 Chromium traverses two native pixels per editor pixel.
    // Enter and soft wraps usually preserve that ratio. Keep the last write
    // in that case to avoid forcing scrollTo and a layout readback mid-render.
    const rescale = this.scale !== scale || this.gain !== gain;
    if (this.maximum !== maximum || rescale) {
      const range = physicalRange(maximum, gain, scale);
      if (rescale || !maximum || this.rangeY / this.maximum !== range / maximum)
        this.top = this.nativeTop === 0 ? 0 : null;
      this.rangeY = range;
      this.resizeTrack("height", range);
    }
    if (this.right !== right || rescale) {
      const range = physicalRange(right, gain, scale);
      if (rescale || !right || this.rangeX / this.right !== range / right)
        this.left = this.nativeLeft === 0 ? 0 : null;
      this.right = right;
      this.rangeX = range;
      this.resizeTrack("width", range);
    }
    this.gain = gain;
    if (
      this.maximum !== maximum ||
      this.start !== this.base ||
      this.end !== end ||
      this.scale !== scale ||
      this.height !== height ||
      this.direct !== (this.extra === JUMP_TILES)
    ) {
      this.maximum = maximum;
      this.start = this.base;
      this.end = end;
      this.scale = scale;
      this.height = height;
      this.direct = this.extra === JUMP_TILES;
      this.frames = this.direct
        ? null
        : keyframes(this.base, end, maximum, scale, this.origin - this.base, this.origin - end);
      this.updateLayers();
    }
    this.syncPosition();
    if (this.horizontalMotion) this.updateHorizontalMotion();
    if (view.measuredContent) this.scheduleReserve(RESERVE_IDLE);
  }

  // Keep the text off animated layers at rest. Blink otherwise rasterizes
  // glyphs in grayscale even when the scroll timeline is stationary.
  // Programmatic jumps must also be measurable in the same JavaScript turn.
  directTransform() {
    const offset = this.origin - roundToPhysicalPixelBoundary(this.view.getScrollTop(), this.scale);
    return `translateY(${offset}px)`;
  }

  publishDirectPosition() {
    const transform = this.directTransform();
    for (const [layer, animation] of this.layers) {
      if (animation.effect.target) animation.effect.target = null;
      if (layer.style.transform !== transform) layer.style.transform = transform;
    }
  }

  // Keyboard, reveals, programmatic jumps and rail drags own logical
  // coordinates. Ignore their delayed DOM echo, retaining fractional offsets.
  syncPosition() {
    const { view, port } = this;
    const top = view.getScrollTop(),
      left = view.getScrollLeft();
    if (this.direct || !this.verticalActive) this.publishDirectPosition();
    if (this.top === top && this.left === left) return;
    const y = this.top !== top,
      x = this.left !== left;
    this.top = top;
    this.left = left;
    port.scrollTo({
      top: y && this.maximum ? (top * this.rangeY) / this.maximum : undefined,
      left: x && this.right ? (left * this.rangeX) / this.right : undefined,
      behavior: "instant",
    });
    this.nativeTop = port.scrollTop;
    this.nativeLeft = port.scrollLeft;
    if (this.active && (y || this.horizontalMotion)) this.onEnd();
  }

  // Mouseup can precede the scroll notification. Hit testing and the
  // eventual notification must interpret the pending port offsets alike.
  pendingPosition() {
    const { port, view, left } = this;
    if (
      view.nativeScroll !== this ||
      this.wheelTimer != null ||
      !view.visible ||
      !view.attached ||
      view.props.model.isDestroyed()
    )
      return;
    const y = port.scrollTop,
      x = port.scrollLeft;
    // display:none resets the browser offset before the visibility observer
    // retires a covered tab. Its logical reading position must survive.
    if (!y && !x && (!port.clientHeight || !port.clientWidth)) return;
    const vertical = y !== this.nativeTop && this.rangeY > 0 && view.getScrollTop() === this.top;
    const horizontal = x !== this.nativeLeft && this.rangeX > 0 && view.getScrollLeft() === left;
    if (!vertical && !horizontal) return;
    // The port still has its last painted range. An edit may already
    // have changed the logical extent while its new track is pending.
    return {
      x,
      y,
      top: vertical ? logicalOffset(y, this.rangeY, this.maximum, this.scale) : null,
      left: horizontal ? logicalOffset(x, this.rangeX, this.right, this.scale) : null,
    };
  }

  onScroll() {
    const pending = this.pendingPosition();
    if (!pending) return;
    const { view, left } = this;
    const { x, y, top } = pending;
    const vertical = top != null;
    const horizontal = pending.left != null;
    if (this.shapingPending) view.updateShapingBoundaries();
    this.nativeTop = y;
    this.nativeLeft = x;
    if (!view.interruptScrollForInput("keyboard") || view.nativeScroll !== this) return;
    view.takeOverScroll({ horizontalOnly: !vertical });
    if (vertical) {
      // The display layer may have refined a wrapped line count since the
      // last paint. The physical end still means the current document end.
      this.top = top;
      view.setScrollTop(y > 0 && top === this.maximum ? Infinity : top);
      if (view.nativeScroll !== this || view.props.model.isDestroyed()) return;
    }
    // A vertical scroll observer can reveal a different column synchronously.
    // Its logical offset may already have reached the port, or still be pending.
    if (horizontal && this.nativeLeft === x && view.getScrollLeft() === left) {
      if (!vertical) this.time = this.window.performance.now();
      this.left = pending.left;
      view.setScrollLeft(x > 0 && this.left === this.right ? Infinity : this.left);
    }
    if (view.nativeScroll !== this || view.props.model.isDestroyed()) return;
    if (vertical && !this.verticalActive) {
      this.verticalActive = true;
      this.updateLayers();
    }
    if (!this.active) {
      this.active = true;
      this.scheduleReserve(RESERVE_IDLE);
      view.element.emitter.emit("did-start-scroll-animation");
    }
    if (view.nativeScroll === this && view.visible)
      view.updateScrollAnimationFrame({ horizontal, vertical });
    if (horizontal && this.active && !this.horizontalMotion && view.nativeScroll === this)
      this.updateHorizontalMotion();
    return true;
  }

  onEnd() {
    if (this.shapingTimer != null) {
      this.window.clearTimeout(this.shapingTimer);
      this.shapingTimer = null;
    }
    if (!this.active) return;
    this.active = false;
    if (this.shapingPending && this.view.nativeScroll === this) this.view.updateShapingBoundaries();
    this.clearRecentTiles();
    this.verticalActive = false;
    this.gesture = null;
    this.stopHorizontalMotion();
    this.view.refs.verticalScrollbar?.scrollbar.follow(null);
    this.publishDirectPosition();
    this.view.element.emitter.emit("did-end-scroll-animation");
  }
}

module.exports = NativeScroll;
