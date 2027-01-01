// WheelEvent has no portable device type. Classify the raw gesture before
// applying user gain, line height or axis swapping. A fast free-spinning
// mechanical wheel still produces multiples of a detent, even at high rates.
const GESTURE_GAP = 160;
const RAPID_INTERVAL = 40;
const SMALL_DELTA = 16;
const FULL_GLIDE_DELTA = 40;

// A diagonal gesture can exhaust a child whose overscroll policy blocks
// just one axis. Keep the original event, units and modifiers for ancestors.
const containedAxis = new WeakMap();

function integral(value) {
  return Math.abs(value - Math.round(value)) < 0.001;
}

// A burst may start with two detents, then three. Infer a common step
// only from small whole multiples so unrelated trackpad deltas don't fit.
function sharedStep(a, b) {
  const smaller = Math.min(a, b);
  const larger = Math.max(a, b);
  for (let n = 1; n <= 8 && smaller / n >= SMALL_DELTA; n++) {
    const step = smaller / n;
    if (integral(larger / step)) return step;
  }
  return null;
}

module.exports = class WheelInput {
  // The reflected state normalizes empty and mixed-case attributes.
  // Callers already walk ancestors, including the editing host itself.
  static isEditingHost(node) {
    const mode = node.contentEditable;
    return mode === "true" || mode === "plaintext-only";
  }

  static contain(event, axis) {
    containedAxis.set(event, axis);
  }

  // Fade in the configured glide over short normalized steps. At 120 ms
  // a 17 px pulse takes 5 ms, while a 40 px detent keeps its whole curve.
  // Measure before editor gain and grid compression and undo the Alt boost.
  static durationFor(duration, x, y, distanceScale) {
    const distance = Math.max(Math.abs(x), Math.abs(y)) / distanceScale;
    if (distance >= FULL_GLIDE_DELTA) return duration;
    return (duration * Math.max(0, distance - SMALL_DELTA)) / (FULL_GLIDE_DELTA - SMALL_DELTA);
  }

  reducedMotion(owner) {
    if (!owner) return true;
    this.media ??= new WeakMap();
    if (!this.media.has(owner))
      this.media.set(owner, owner.matchMedia("(prefers-reduced-motion: reduce)"));
    return this.media.get(owner).matches;
  }

  isDirect(event, owner) {
    if (!owner) return true;
    const x = Math.abs(event.deltaX || 0);
    const y = Math.abs(event.deltaY || 0);
    if (!x && !y) return false;
    const time = event.timeStamp ?? owner.performance.now();
    const elapsed = time - this.time;
    const sameWindow = this.owner?.deref() === owner;
    const scale = owner.devicePixelRatio;
    const continuing =
      sameWindow &&
      this.scale === scale &&
      elapsed >= 0 &&
      elapsed < GESTURE_GAP &&
      !this.momentum &&
      this.unit != null;
    this.scale = scale;
    this.momentum = event.momentum;
    if (!sameWindow) this.owner = new WeakRef(owner);
    this.time = time;
    const delta = x || y;
    if (event.deltaMode) {
      this.unit = null;
      this.direct = !!event.momentum;
      return this.direct;
    }
    const step = continuing ? sharedStep(delta, this.unit) : delta;
    this.unit = step ?? delta;
    // Browser zoom can make even a discrete wheel step fractional.
    const fractional = !integral(delta) && !integral(delta * scale);
    const varying = continuing && elapsed < RAPID_INTERVAL && step == null;
    this.direct =
      !!event.momentum ||
      (continuing && this.direct) ||
      !!(x && y) ||
      delta <= SMALL_DELTA ||
      fractional ||
      varying;
    return this.direct;
  }

  read(event, viewport, lineHeight, altMultiplier, platform) {
    let x = event.deltaX || 0;
    let y = event.deltaY || 0;
    const direct = this.isDirect(event, viewport.ownerDocument.defaultView);
    if (event.deltaMode === 1) {
      x *= lineHeight;
      y *= lineHeight;
    } else if (event.deltaMode === 2) {
      x *= viewport.offsetWidth;
      y *= viewport.offsetHeight;
    }
    // Chromium redirects Shift only when there is no horizontal input.
    // Preserve native X and both components of diagonal trackpad gestures.
    if (platform !== "darwin" && event.shiftKey && !x) [x, y] = [y, 0];
    const blocked = containedAxis.get(event);
    if (blocked === "x") x = 0;
    if (blocked === "y") y = 0;
    const distanceScale = event.altKey ? altMultiplier : 1;
    return { x: x * distanceScale, y: y * distanceScale, distanceScale, direct };
  }
};
