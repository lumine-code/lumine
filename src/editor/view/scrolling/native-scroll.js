"use strict";

const bindModifiedWheel = require("../../../ui/scroll/modified-wheel");
const { roundToPhysicalPixelBoundary } = require("../component-helpers");
const { originForOffset } = require("./scroll-coordinate-space");
const LinkedMotion = require("./linked-motion");

// Keep the full input range in Blink. Only the animation, never the wheel
// destination, is clamped to the rows the renderer has actually mounted.
// Stay below the layout limit even at high zoom. Very large documents
// continue to use the editor's bounded logical coordinate space.
const MAX_EXTENT = 4_000_000;
// A small initial band keeps its edges close to the rasterized viewport.
// Expand it for bursts that could exhaust this reserve in a single long task.
const DEFAULT_TILES = 3;
const REVEAL_TILES = 1;
const FOCUSED_TILES = 8;
const FAST_TILES = 16;
const FAST_SPEED = 6; // CSS pixels per millisecond
const LOOKAHEAD_MS = 64;
const JUMP_TILES = 0;
const GROW_INTERVAL = 48;
const RESERVE_IDLE = 180;
const GESTURE_GAP = 160;
// The same tie break on either side of the layer handoff. A round trip
// through the timeline percentage can put 42549.5 just below the half.
const HALF_PIXEL = 0.5 + 1e-8;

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
  // Blink exposes its device-pixel offset through a single-precision CSS
  // value. Recover the actual ScrollTimeline fraction before applying gain.
  return (Math.round(value * scale) * maximum) / Math.round(range * scale);
}

function keyframes(start, end, maximum, scale, from = 0, to = start - end, frame = verticalFrame) {
  const firstPixel = Math.round(start * scale);
  const lastPixel = Math.round(end * scale);
  const steps = lastPixel - firstPixel;
  if (steps <= 0 || !maximum) return [frame(0, from), frame(1, from)];
  // Match the resting transform's nearest physical pixel. Place exact
  // half pixels just inside the upper step when Blink rounds timeline ticks.
  const offset = (pixel) => Math.min(1, (pixel - HALF_PIXEL) / (maximum * scale));
  const frames = [frame(0, from)];
  if (firstPixel > 0) {
    frames.push(frame(offset(firstPixel), from));
  } else {
    // At zero the notional previous step begins outside the timeline.
    // Clamping its start to zero would stretch every boundary in the band.
    frames[0].easing = "step-end";
    frames.push(frame(offset(1), from + (to - from) / steps));
  }
  const remaining = firstPixel ? steps : steps - 1;
  if (remaining) {
    frames.at(-1).easing = `steps(${remaining}, end)`;
    frames.push(frame(offset(lastPixel), to));
  }
  if (frames.at(-1).offset < 1) frames.push(frame(1, to));
  return frames;
}

// At fractional zoom ScrollTimeline can advance a fraction of a device
// pixel less or more than the rounded DOM readback. Preserve its last painted
// pixel across release only if it represents the same physical input sample.
// An unsampled scroll, a reveal or a newer geometry still owns its position.
function lastPaintedPixel(timeline, physical, range, maximum, logical, scale) {
  if (!range || !logical) return;
  const fraction = timeline.currentTime?.value / 100;
  const offset = fraction * maximum * scale;
  // Beyond 2^23 device pixels a float readback has lost the subpixel bit.
  // Never reuse a sample more than half an output pixel behind the view.
  if (!Number.isFinite(offset) || Math.abs(offset - logical * scale) > HALF_PIXEL) return;
  if (
    range * scale < 2 ** 23 &&
    Math.round(fraction * range * scale) !== Math.round(physical * scale)
  )
    return;
  const pixel = Math.floor(offset + HALF_PIXEL) / scale;
  if (pixel !== roundToPhysicalPixelBoundary(logical, scale)) return { logical, pixel, scale };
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
    const port = view.refs.clientContainer;
    port.style.overflow = "clip";
    port.classList.remove("editor-native-scroll");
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
      view.scrollPreferences?.motion.matches ||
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
    // An evicted tab must lay out its tokens again. Cover the viewport and
    // one tile on either side first. Retained tabs keep the normal reserve.
    this.extra = view.pendingPaneReveal ? REVEAL_TILES : DEFAULT_TILES;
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
    if (!port.classList.contains("editor-native-scroll"))
      port.classList.add("editor-native-scroll");
    if (port.style.overflow !== "auto") port.style.overflow = "auto";
    view.element.removeEventListener("wheel", view.didMouseWheel);
    this.bindWheel();
    this.onScroll = this.onScroll.bind(this);
    this.onEnd = this.onEnd.bind(this);
    port.addEventListener("scroll", this.onScroll, { passive: true });
    port.addEventListener("scrollend", this.onEnd);
  }

  dispose(retainFrame = false) {
    this.clearPaintWindow();
    this.linkedMotion?.dispose();
    const { port, view } = this;
    port.removeEventListener("scroll", this.onScroll);
    port.removeEventListener("scrollend", this.onEnd);
    if (this.wheelTimer != null) this.window.clearTimeout(this.wheelTimer);
    this.wheel?.dispose({ retire: view.props.model.isDestroyed() && this.hasNativeInput() });
    view.element.addEventListener("wheel", view.didMouseWheel, { passive: false });
    if (this.reserveTimer != null) this.window.clearTimeout(this.reserveTimer);
    // A resting tab keeps its layout until the next controller reconciles
    // both offsets. Interrupt any outstanding native gesture on hide.
    const keepLayout =
      retainFrame &&
      !view.visible &&
      !this.active &&
      !this.hasNativeInput() &&
      this.wheelTimer == null;
    for (const layer of this.layers.keys())
      this.removeLayer(layer, keepLayout && this.bands.includes(layer));
    if (!retainFrame) NativeScroll.releaseFrame(view);
    else if (!keepLayout) port.style.overflow = "clip";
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

  // Chromium can deliver more scroll offsets after an instant write or
  // a scrollend. Keep the port in sync with the current renderer-owned
  // position until the previous native gesture has actually gone quiet.
  holdWheel({ passive = false } = {}) {
    this.tailDeadline = null;
    this.fixedAxis = null;
    if (this.wheelTimer == null) {
      this.port.style.overflow = "hidden";
      // A stale compositor offset needs a different motion source for
      // this burst, but can keep its passive binding and owner.
      if (!passive) {
        this.wheel.dispose();
        this.wheel = null;
        this.view.element.addEventListener("wheel", this.view.didMouseWheel, { passive: false });
      }
    } else this.window.clearTimeout(this.wheelTimer);
    const timer = this.window.setTimeout(() => {
      if (this.wheelTimer !== timer || this.view.nativeScroll !== this) return;
      const { keyboardScroll, scrollAnimator } = this.view;
      if (!keyboardScroll.active && !keyboardScroll.trackingCursor) scrollAnimator.finish();
      if (this.wheelTimer !== timer || this.view.nativeScroll !== this) return;
      this.wheelTimer = null;
      this.port.style.overflow = "auto";
      if (!this.wheel) this.bindWheel();
      // Restoring overflow can deliver one more compositor frame,
      // particularly if the timer ran during a long layout. A new
      // wheel event clears this guard immediately in rememberWheel.
      else this.tailDeadline = this.window.performance.now() + GESTURE_GAP;
    }, GESTURE_GAP);
    this.wheelTimer = timer;
  }

  rememberWheel(x, y, continuing) {
    this.tailDeadline = null;
    const { view } = this;
    const top = view.getScrollTop();
    const left = view.getScrollLeft();
    const dx = x * this.gain;
    const dy = y * this.gain;
    const baseTop = continuing && (this.targetTop - top) * dy > 0 ? this.targetTop : top;
    const baseLeft = continuing && (this.targetLeft - left) * dx > 0 ? this.targetLeft : left;
    this.targetTop = Math.max(0, Math.min(this.maximum, baseTop + dy));
    this.targetLeft = Math.max(0, Math.min(this.right, baseLeft + dx));
    this.fixedAxis = null;
    if (x && this.clipValue) this.clearPaintWindow();
    this.wheelX = !!x;
    this.wheelY = !!y;
    const now = this.window.performance.now();
    if (y && this.writtenY) this.writtenY.armed = now - this.writtenY.time <= GESTURE_GAP;
    if (x && this.writtenX) this.writtenX.armed = now - this.writtenX.time <= GESTURE_GAP;
    this.nativeDeadline = now + RESERVE_IDLE;
  }

  hasNativeInput() {
    return (
      this.nativeDeadline != null &&
      (this.active || this.window.performance.now() < this.nativeDeadline)
    );
  }

  atWheelTarget() {
    const tolerance = (HALF_PIXEL * this.gain) / this.scale;
    return (
      (!this.wheelY || Math.abs(this.targetTop - this.top) <= tolerance) &&
      (!this.wheelX || Math.abs(this.targetLeft - this.left) <= tolerance)
    );
  }

  // An explicit DOM write can arrive before scroll. Mark only its own
  // coordinate dirty, even if the logical position already matches. A
  // pending pulse on the other axis must still reach a held selection.
  overrideAxis(horizontal) {
    this.linkedMotion?.takeOver(this, horizontal);
    if (horizontal) this.left = null;
    else this.top = null;
    if (!(horizontal ? this.wheelX : this.wheelY)) return;
    if (horizontal) this.targetLeft = undefined;
    else this.targetTop = undefined;
    const axis = horizontal ? "x" : "y";
    if (this.wheelX && this.wheelY && (!this.fixedAxis || this.fixedAxis === axis)) {
      // A diagonal pulse can still be advancing the independent axis.
      // Keep that timeline live until the next gesture or a full takeover.
      if (this.hasNativeInput()) this.fixedAxis = axis;
    } else this.interruptWheel();
  }

  interruptWheel(options) {
    this.linkedMotion?.takeOver(this);
    if (!this.hasNativeInput()) return;
    this.nativeDeadline = null;
    // Replacing a passive wheel listener repaints the scroll frame both
    // here and when the listener is restored. After a completed gesture
    // guard against a late offset without changing the listener or port.
    // An early scrollend can still leave either axis short of its target.
    if (!this.active && this.atWheelTarget()) {
      this.tailDeadline = this.window.performance.now() + GESTURE_GAP;
      return;
    }
    this.holdWheel(options);
    this.verticalActive = false;
    this.clearPaintWindow();
    this.stopHorizontalMotion();
    this.view.refs.verticalScrollbar?.scrollbar.follow(null);
    this.publishDirectPosition();
  }

  takeWheel(x, y) {
    this.linkedMotion?.takeOver(this);
    if (this.wheelTimer == null && this.onScroll() === false) return;
    const { view } = this;
    const intent = view.scrollIntentVersion;
    if (this.hasNativeInput()) {
      // Preserve unfinished distance only for a continuation on that axis.
      // Reversing direction starts from the actual reading position.
      const dy = this.targetTop - view.getScrollTop();
      const dx = this.targetLeft - view.getScrollLeft();
      if (y * dy > 0) y += dy;
      if (x * dx > 0) x += dx;
    }
    this.nativeDeadline = null;
    this.holdWheel();
    this.onEnd();
    if (view.nativeScroll === this && view.scrollIntentVersion === intent) return { x, y };
  }

  correctWheelTail(axis) {
    const { port } = this;
    const y = axis !== "x" && this.nativeTop != null && port.scrollTop !== this.nativeTop;
    const x = axis !== "y" && this.nativeLeft != null && port.scrollLeft !== this.nativeLeft;
    if (!x && !y) return;
    port.scrollTo({
      top: y ? this.nativeTop : undefined,
      left: x ? this.nativeLeft : undefined,
      behavior: "instant",
    });
    if (y) this.nativeTop = port.scrollTop;
    if (x) this.nativeLeft = port.scrollLeft;
    if (!axis && this.tailDeadline == null) this.holdWheel();
  }

  // An individual input larger than a screen is already a jump. Chromium
  // can cap the first animated wheel step at the height of its scrollport.
  // Let the editor accumulate these bursts, keeping the native offset for
  // programmatic writes only until this gesture has gone quiet.
  wheelMode(event, blocking = true) {
    if (!event.isTrusted || !this.port.contains(event.target)) return "editor";
    const modified = event.altKey || event.ctrlKey || event.metaKey;
    // A renderer stall can coalesce an entire sequence of precision events
    // into one large delta. The compositor already owns that gesture.
    const continuing = event.timeStamp - this.lastWheelTime < GESTURE_GAP;
    this.lastWheelTime = event.timeStamp;
    const first = this.wheelTimer == null;
    const shift = event.shiftKey && !event.deltaX && this.view.getPlatform() !== "darwin";
    const x = shift ? event.deltaY : event.deltaX || 0;
    const y = shift ? 0 : event.deltaY || 0;
    const jump =
      first &&
      !modified &&
      !continuing &&
      !event.deltaMode &&
      (Math.abs(y) > this.height || (x && Math.abs(x) > this.view.getClientContainerWidth()));
    if (!modified && !jump && this.wheel?.claim()) {
      if (!first) return "recover";
      this.rememberWheel(x, y, continuing);
      return "native";
    }
    // A native child can still chain a passive pulse to this document.
    // Hiding the parent port here would swallow the browser's default action.
    if (!jump && !blocking) return "editor";
    if (jump) this.resizeReserve(JUMP_TILES);
    this.holdWheel();
    this.onEnd();
    // The compositor may already have advanced the first step before its
    // passive event reaches us. Easing from the old position would rewind it.
    if (jump) return "jump";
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
      timeline: this.sharedBand?.timeline ?? this.timeline,
      fill: "both",
      easing: "linear",
    });
    this.layers.set(layer, animation);
    if (!this.verticalActive && !this.sharedBand) animation.effect.target = null;
    if (this.height != null) this.updateLayer(layer, animation);
  }

  removeLayer(layer, keepLayout = false) {
    this.layers.get(layer)?.cancel();
    this.layers.delete(layer);
    if (keepLayout) return;
    layer.style.height = "";
    layer.style.transform = "";
  }

  updateLayer(layer, animation) {
    const height = this.view.getPhysicalScrollHeight() + "px";
    if (layer.style.height !== height) layer.style.height = height;
    // A layer bound during the scroll callback can paint before its
    // ScrollTimeline is sampled. Give it the same underlying position as
    // the text and gutter. The active animation replaces this transform.
    const transform = this.directTransform();
    if (layer.style.transform !== transform) layer.style.transform = transform;
    const band = this.sharedBand ?? this;
    if (animation.timeline !== band.timeline) animation.timeline = band.timeline;
    if ((!this.verticalActive && !this.sharedBand) || !band.frames) {
      if (animation.effect.target) animation.effect.target = null;
    } else {
      animation.effect.setKeyframes(band.frames);
      if (!animation.effect.target) animation.effect.target = layer;
    }
  }

  updateLayers() {
    if (this.linkedMotion?.live && this.linkedMotion.source.verticalActive)
      return this.linkedMotion.refresh();
    this.applyLayers();
  }

  shareBand(source, start, end) {
    const band = this.sharedBand;
    const rail = this.view.refs.verticalScrollbar.scrollbar;
    const { origin, scale } = this;
    if (
      band &&
      band.start === start &&
      band.end === end &&
      band.origin === origin &&
      band.height === this.height &&
      band.scale === scale &&
      band.maximum === source.maximum &&
      band.travel === rail.travel &&
      band.railMaximum === rail.maximum
    )
      return;
    this.sharedBand = {
      timeline: source.timeline,
      maximum: source.maximum,
      start,
      end,
      origin,
      height: this.height,
      scale,
      travel: rail.travel,
      railMaximum: rail.maximum,
      frames: keyframes(
        start,
        end,
        source.maximum,
        scale,
        origin - start,
        origin - roundToPhysicalPixelBoundary(end, scale),
      ),
    };
    this.applyLayers();
  }

  applyLayers() {
    const band = this.sharedBand ?? this;
    for (const [layer, animation] of this.layers) this.updateLayer(layer, animation);
    // The full input range can run ahead of the rows on screen. Project
    // the same two stops and pixel steps onto the thumb's shorter track.
    const rail = this.view.refs.verticalScrollbar.scrollbar;
    if ((!this.verticalActive && !this.sharedBand) || !band.frames || !rail.maximum)
      return rail.follow(null);
    // Match the first text position even before Blink samples the new
    // timeline. Later positions are published by the animation until release.
    if (!rail.motion) rail.updatePosition(this.view.getScrollTop());
    const ratio = rail.travel / rail.maximum;
    rail.follow(
      band.timeline,
      keyframes(
        band.start,
        band.end,
        band.maximum,
        this.scale,
        band.start * ratio,
        band.end * ratio,
      ),
    );
  }

  // Only fully mounted lines can pan independently. Very long lines
  // need the renderer to replace their horizontal window first.
  updateHorizontalMotion(source = this) {
    this.clearPaintWindow();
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
    const maximum = source.right;
    const end = Math.min(right, maximum);
    const shared = source !== this ? source.horizontalMotion?.animation.timeline : null;
    if (source !== this && !shared) return this.stopHorizontalMotion();
    if (
      previous &&
      previous.y === y &&
      previous.right === right &&
      previous.maximum === maximum &&
      previous.shared === shared &&
      previous.scale === scale &&
      previous.travel === rail.travel
    )
      return;
    const timeline =
      shared ??
      (previous?.shared ? null : previous?.animation.timeline) ??
      new this.window.ScrollTimeline({ source: this.port, axis: "inline" });
    const frames = keyframes(
      0,
      end,
      maximum,
      scale,
      0,
      -roundToPhysicalPixelBoundary(end, scale),
      (offset, x) => ({ offset, transform: `translate(${x}px, ${y}px)` }),
    );
    const animation =
      previous?.animation ?? view.refs.content.animate(frames, { timeline, fill: "both" });
    if (previous) {
      if (animation.timeline !== timeline) animation.timeline = timeline;
      animation.effect.setKeyframes(frames);
    }
    this.horizontalMotion = { animation, right, maximum, shared, scale, y, travel: rail.travel };
    rail.follow(
      timeline,
      keyframes(0, end, maximum, scale, 0, (rail.travel * end) / right, horizontalFrame),
    );
    const motion = this.linkedMotion;
    if (motion?.source === this && motion.live && motion.horizontal)
      motion.target.updateHorizontalMotion(this);
  }

  stopHorizontalMotion() {
    if (!this.horizontalMotion) return;
    if (this.linkedMotion?.source === this && this.linkedMotion.horizontal)
      this.linkedMotion.target.stopHorizontalMotion();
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

    if (this.extra < DEFAULT_TILES) this.resizeReserve(DEFAULT_TILES);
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

  // A large selection replacement shifts the reserve as well as the
  // visible lines, even when the previous gesture has already settled.
  // Use the normal margin for this paint. Keep the full scroll range.
  trimForReveal() {
    if (this.verticalActive || this.extra <= DEFAULT_TILES) return;
    const { view } = this;
    if (
      (view.renderedRowGeometryVersion !== view.rowGeometryVersion || this.guardingWheelTail()) &&
      this.height === view.getScrollContainerClientHeight() &&
      this.maximum - view.getMaxScrollTop() >= view.getLineHeight() * view.getRowsPerTile()
    ) {
      this.resizeReserve(DEFAULT_TILES);
      view.derivedDimensionsCache = {};
    }
  }

  // An overlay rail changes the usable inset, but leaves the scrollport
  // and its tiles in place. The normal final write can fit both tracks
  // unless measuring the line also moved the viewport or changed its owner.
  canFinishOverlayResize() {
    const { view } = this;
    return (
      NativeScroll.eligible(view) &&
      view.getScrollTop() === this.top &&
      view.getScrollLeft() === this.left &&
      view.renderedRowGeometryVersion === view.rowGeometryVersion &&
      view.getRenderedStartRow() === view.renderedScreenLinesStartRow &&
      view.getRenderedEndRow() ===
        view.renderedScreenLinesStartRow + view.renderedScreenLines.length
    );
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

  scheduleReserve(delay = RESERVE_IDLE) {
    if (this.reserveTimer != null || (!this.active && this.extra === this.restingTiles())) return;
    const version = this.view.rowGeometryVersion;
    this.reserveTimer = this.window.setTimeout(() => {
      this.reserveTimer = null;
      if (this.view.nativeScroll !== this) return;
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
      // Rebuild one tile per side after a jump. Once the normal margin
      // is ready, keep optional refills out of a burst of edits. An edit
      // can already have painted by the time this callback runs.
      const grow = this.extra < target;
      if (
        this.view.updateScheduled ||
        (grow && this.extra >= DEFAULT_TILES && this.view.rowGeometryVersion !== version)
      )
        return this.scheduleReserve(RESERVE_IDLE);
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

  // A wide text layer can make Chromium rasterize several screens of
  // token backgrounds for a vertical scroll. Keep layout and selection
  // geometry intact and bound only painting, with a margin on both sides.
  updatePaintWindow(clear = false) {
    const { view } = this;
    if (
      clear ||
      !this.verticalActive ||
      this.horizontalMotion ||
      this.sharedBand ||
      !this.right ||
      !view.visible
    )
      return this.clearPaintWindow();
    const viewport = view.getScrollContainerClientWidth();
    if (viewport <= 0 || this.right <= viewport) return this.clearPaintWindow();
    const left = view.pixelScrollLeft() - (view.renderOriginLeft || 0);
    const guard = Math.ceil(viewport / 4);
    const start = Math.max(0, Math.floor(left) - guard);
    const end = Math.max(0, Math.floor(view.getPhysicalScrollWidth() - left - viewport) - guard);
    if (!start && !end) return this.clearPaintWindow();
    if (this.clipValue && start === this.clipStart && end === this.clipEnd) return;
    const style = view.refs.lineTiles.style;
    if (style.clipPath !== (this.clipValue || "")) return;
    this.clipStart = start;
    this.clipEnd = end;
    style.clipPath = "inset(0px " + end + "px 0px " + start + "px)";
    this.clipValue = style.clipPath;
  }

  clearPaintWindow() {
    if (!this.clipValue) return;
    const style = this.view.refs.lineTiles.style;
    if (style.clipPath === this.clipValue) style.clipPath = "";
    this.clipValue = null;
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
        : keyframes(
            this.base,
            end,
            maximum,
            scale,
            this.origin - this.base,
            this.origin - roundToPhysicalPixelBoundary(end, scale),
          );
      this.updateLayers();
    }
    this.syncPosition();
    if (this.horizontalMotion)
      this.updateHorizontalMotion(this.horizontalMotion.shared ? this.linkedMotion.source : this);
    if (this.verticalActive || this.clipValue) this.updatePaintWindow();
    if (view.measuredContent) this.scheduleReserve(RESERVE_IDLE);
  }

  // Keep the text off animated layers at rest. Blink otherwise rasterizes
  // glyphs in grayscale even when the scroll timeline is stationary.
  // Programmatic jumps must also be measurable in the same JavaScript turn.
  directTransform() {
    const offset = this.origin - this.view.pixelScrollTop();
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
    const { view } = this;
    const top = view.getScrollTop(),
      left = view.getScrollLeft();
    if (this.direct || (!this.verticalActive && !this.sharedBand)) this.publishDirectPosition();
    if (this.top === top && this.left === left) return;
    const y = this.top !== top,
      x = this.left !== left;
    if (y) this.lastPaintedTop = null;
    if (x) this.lastPaintedLeft = null;
    this.top = top;
    this.left = left;
    // Another editor owns this native wheel sequence. Keeping its peer's
    // physical port out of the hot path avoids scrollTo + layout readback
    // per frame. The modified-wheel binding guards input crossing panes.
    const motion = this.linkedMotion;
    const following =
      motion?.target === this &&
      motion.live &&
      motion.source.hasNativeInput() &&
      view.element.scrollSync?.source === motion.source.view.element;
    if (following) {
      motion.deferredTop ||= y;
      motion.deferredLeft ||= x && motion.horizontal;
      if (motion.horizontal || !x) return;
    }
    this.writePosition(!following && y, x);
    if (this.active && (y || this.horizontalMotion)) this.onEnd();
  }

  // Committing a deferred position must not invalidate the last sampled
  // physical pixel. At fractional scale it may differ from CSS rounding.
  writePosition(y, x) {
    const { view, port } = this;
    const previousTop = this.nativeTop,
      previousLeft = this.nativeLeft;
    port.scrollTo({
      top: y && this.maximum ? (view.getScrollTop() * this.rangeY) / this.maximum : undefined,
      left: x && this.right ? (view.getScrollLeft() * this.rangeX) / this.right : undefined,
      behavior: "instant",
    });
    // A write to one axis cannot acknowledge a still-undelivered scroll
    // on the other.
    if (y) this.nativeTop = port.scrollTop;
    if (x) this.nativeLeft = port.scrollLeft;
    if (y && previousTop !== this.nativeTop)
      this.writtenY = this.rememberWrite(previousTop, this.writtenY);
    if (x && previousLeft !== this.nativeLeft)
      this.writtenX = this.rememberWrite(previousLeft, this.writtenX);
  }

  rememberWrite(previous, earlier) {
    if (previous == null || this.active || this.wheelTimer != null) return;
    const time = this.window.performance.now();
    // Closing a dock or replacing a document can issue two writes in
    // the same layout. Blink may still be animating from the first one.
    const secondary =
      earlier && !earlier.armed && time - earlier.time <= GESTURE_GAP ? earlier.previous : null;
    return { previous, secondary, time };
  }

  // Accept a legitimate reversal through a previous position. A stale
  // detent follows its old trajectory outside the entire requested step.
  staleStep(value, write, current, range, maximum, target) {
    if (!write?.armed || target == null || !maximum) return false;
    const distance = (target * range) / maximum - current;
    const tolerance = 1 / this.scale;
    const covers = (start) =>
      value >= start + Math.min(0, distance) - tolerance &&
      value <= start + Math.max(0, distance) + tolerance;
    if (covers(current)) return false;
    return (
      covers(Math.min(range, write.previous)) ||
      (write.secondary != null && covers(Math.min(range, write.secondary)))
    );
  }

  restartWheel() {
    const { view } = this;
    const intent = view.scrollIntentVersion;
    const x = this.wheelX && this.targetLeft != null && view.getScrollLeft() === this.left;
    const y = this.wheelY && this.targetTop != null && view.getScrollTop() === this.top;
    const top = view.getScrollTop(),
      left = view.getScrollLeft();
    const dy = y ? (this.targetTop - top) / this.gain : 0;
    let dx = x ? (this.targetLeft - left) / this.gain : 0;
    this.writtenY = this.writtenX = null;
    this.nativeDeadline = null;
    this.holdWheel({ passive: true });
    this.correctWheelTail();
    this.onEnd();
    if (
      view.nativeScroll !== this ||
      view.scrollIntentVersion !== intent ||
      view.props.model.isDestroyed()
    )
      return false;
    if (x && (this.left == null || view.getScrollLeft() !== left)) dx = 0;
    const direct = view.wheelInput.isDirect(
      { deltaX: dx, deltaY: dy, timeStamp: this.lastWheelTime },
      this.window,
    );
    view.applyWheelScroll(dx, dy, this.lastWheelTime, direct);
    return view.nativeScroll === this;
  }

  guardingWheelTail() {
    if (this.tailDeadline != null) {
      if (this.window.performance.now() < this.tailDeadline) return true;
      this.tailDeadline = null;
    }
    return this.wheelTimer != null;
  }

  // Mouseup can precede the scroll notification. Hit testing and the
  // eventual notification must interpret the pending port offsets alike.
  pendingPosition() {
    const { port, view, left } = this;
    if (
      view.nativeScroll !== this ||
      this.guardingWheelTail() ||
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
    const fixed = this.fixedAxis && this.hasNativeInput() ? this.fixedAxis : null;
    const vertical =
      fixed !== "y" && y !== this.nativeTop && this.rangeY > 0 && view.getScrollTop() === this.top;
    const horizontal =
      fixed !== "x" && x !== this.nativeLeft && this.rangeX > 0 && view.getScrollLeft() === left;
    if (!vertical && !horizontal) return;
    if (
      ((vertical &&
        this.wheelY &&
        this.staleStep(
          y,
          this.writtenY,
          this.nativeTop,
          this.rangeY,
          this.maximum,
          this.targetTop,
        )) ||
        (horizontal &&
          this.wheelX &&
          this.staleStep(
            x,
            this.writtenX,
            this.nativeLeft,
            this.rangeX,
            this.right,
            this.targetLeft,
          ))) &&
      this.hasNativeInput()
    )
      return { restart: true };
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
    if (this.view.nativeScroll !== this || !this.view.visible) return;
    if (this.guardingWheelTail()) {
      this.correctWheelTail();
      return;
    }
    if (this.fixedAxis) {
      if (this.hasNativeInput()) this.correctWheelTail(this.fixedAxis);
      else this.fixedAxis = null;
    }
    const pending = this.pendingPosition();
    if (!pending) return;
    if (pending.restart) return this.restartWheel();
    if (pending.top != null) this.writtenY = null;
    if (pending.left != null) this.writtenX = null;
    if (this.linkedMotion?.target === this) this.linkedMotion.takeOver(this, null, pending);
    const link = this.view.element.scrollLink;
    return link ? link.applyNative(this, pending) : this.applyPending(pending);
  }

  applyPending(pending) {
    const { view, left } = this;
    const { x, y } = pending;
    let { top } = pending;
    const vertical = top != null;
    const horizontal = pending.left != null;
    if (this.shapingPending) view.updateShapingBoundaries();
    this.nativeTop = y;
    this.nativeLeft = x;
    if (!view.interruptScrollForInput("keyboard") || view.nativeScroll !== this) return false;
    let rebase = 0;
    if (vertical && (view.pendingScrollAnchor || view.pendingReflowScrollAnchor)) {
      const previous = this.top;
      if (!view.settleScrollAnchor() || view.nativeScroll !== this) return false;
      rebase = view.getScrollTop() - previous;
      top += rebase;
      if (this.targetTop != null) this.targetTop += rebase;
    }
    view.takeOverScroll({ horizontalOnly: !vertical, native: true });
    const intent = view.scrollIntentVersion;
    if (vertical) {
      this.lastPaintedTop = null;
      // The display layer may have refined a wrapped line count since the
      // last paint. The physical end still means the current document end.
      // A delta from the old layout needs a new physical position, too.
      this.top = rebase ? null : top;
      view.setScrollTop(y > 0 && pending.top === this.maximum ? Infinity : top);
      if (view.nativeScroll !== this || view.props.model.isDestroyed()) return false;
    }
    // A vertical scroll observer can reveal a different column synchronously.
    // Its logical offset may already have reached the port, or still be pending.
    if (horizontal && this.nativeLeft === x && view.getScrollLeft() === left) {
      if (!vertical) this.time = this.window.performance.now();
      this.lastPaintedLeft = null;
      this.left = pending.left;
      view.setScrollLeft(x > 0 && this.left === this.right ? Infinity : this.left);
    }
    if (view.nativeScroll !== this || view.props.model.isDestroyed()) return false;
    if (vertical && !this.verticalActive) {
      this.verticalActive = true;
      this.updatePaintWindow(horizontal);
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
    return view.nativeScroll === this && view.scrollIntentVersion === intent;
  }

  shareMotion(target, horizontal) {
    if (
      !this.active ||
      this.guardingWheelTail() ||
      this.direct ||
      target.direct ||
      target.active ||
      this.window !== target.window ||
      this.view.nativeScroll !== this ||
      !this.view.visible ||
      !target.view.visible ||
      !this.view.attached ||
      !target.view.attached
    )
      return;
    if (!this.linkedMotion) new LinkedMotion(this, target, horizontal);
  }

  onEnd() {
    if (this.shapingTimer != null) {
      this.window.clearTimeout(this.shapingTimer);
      this.shapingTimer = null;
    }
    if (!this.active) return;
    this.active = false;
    if (this.view.nativeScroll === this && !this.wheelTimer && !this.direct && this.view.visible) {
      if (this.verticalActive)
        this.lastPaintedTop = lastPaintedPixel(
          this.timeline,
          this.nativeTop,
          this.rangeY,
          this.maximum,
          this.top,
          this.scale,
        );
      if (this.horizontalMotion)
        this.lastPaintedLeft = lastPaintedPixel(
          this.horizontalMotion.animation.timeline,
          this.nativeLeft,
          this.rangeX,
          this.right,
          this.left,
          this.scale,
        );
      if (this.lastPaintedTop || this.lastPaintedLeft) {
        this.view.updateContentScrollTransform();
        if (this.view.overlayComponents.size) this.view.scheduleUpdate();
      }
    }
    if (this.shapingPending && this.view.nativeScroll === this) this.view.updateShapingBoundaries();
    this.clearRecentTiles();
    this.verticalActive = false;
    this.clearPaintWindow();
    this.gesture = null;
    this.linkedMotion?.dispose();
    this.stopHorizontalMotion();
    this.view.refs.verticalScrollbar?.scrollbar.follow(null);
    this.publishDirectPosition();
    this.view.element.emitter.emit("did-end-scroll-animation");
  }
}

module.exports = NativeScroll;
