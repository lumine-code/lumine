// Front-load the acceleration just enough for a 50px detent to move a
// physical pixel in the first 120 Hz interval. Keep zero starting velocity
// on reversal and preserve actual velocity when extending a running curve.
const CURVE_X1 = 0.22;
const CURVE_X2 = 0.55;
const RAMP_START = 120; // px
const RAMP_END = 480; // px
const MIN_DURATION_RATIO = 0.5;
const X_A = 1 - 3 * CURVE_X2 + 3 * CURVE_X1;
const X_B = 3 * (CURVE_X2 - 2 * CURVE_X1);
const X_C = 3 * CURVE_X1;

// Chromium-style cubic retargeting and inverse-distance duration selection.
// The upstream notices and reference revision are retained in THIRD_PARTY_NOTICES. Each
// axis has its own segment and a stricter duration bound to prevent overshoot.
function createCurve(position, velocity, target, maxDuration, timingDistance = target - position) {
  const distance = target - position;
  if (distance === 0) return null;
  if (distance * velocity < 0) velocity = 0;
  const ramp = clamp((Math.abs(timingDistance) - RAMP_START) / (RAMP_END - RAMP_START), 0, 1);
  let duration = Math.max(0, maxDuration) * (1 - (1 - MIN_DURATION_RATIO) * ramp);
  if (distance * velocity > 0) {
    // Keeping the first Y control point at/below the endpoint makes the curve
    // monotone while retaining the incoming velocity, even for a nearby target.
    duration = Math.min(duration, Math.abs(distance / (CURVE_X1 * velocity)));
  }
  return {
    position,
    target,
    distance,
    timingDistance,
    initialVelocity: velocity,
    maxDuration,
    duration,
    elapsed: 0,
    y1: duration === 0 ? 0 : clamp((CURVE_X1 * velocity * duration) / distance, 0, 1),
  };
}

// The same fraction of a segment remains in its physical and base-input
// distances. Retain that base distance across modifier changes rather than
// reinterpreting every unfinished input using the latest Alt multiplier.
function remainingTimingDistance(pending, curve) {
  if (!curve || curve.timingDistance === curve.distance) return pending;
  return (pending / curve.distance) * curve.timingDistance;
}

function cubicX(parameter) {
  return ((X_A * parameter + X_B) * parameter + X_C) * parameter;
}

function cubicXDerivative(parameter) {
  return (3 * X_A * parameter + 2 * X_B) * parameter + X_C;
}

// X is strictly increasing. Newton converges quickly for these control points;
// a bracketed fallback also handles progress extremely close to an endpoint.
function curveParameter(progress) {
  let parameter = progress;
  for (let iteration = 0; iteration < 8; iteration++) {
    const error = cubicX(parameter) - progress;
    if (Math.abs(error) < 1e-12) return parameter;
    const next = parameter - error / cubicXDerivative(parameter);
    if (next < 0 || next > 1) break;
    parameter = next;
  }
  let lower = 0;
  let upper = 1;
  for (let iteration = 0; iteration < 40; iteration++) {
    parameter = (lower + upper) / 2;
    const value = cubicX(parameter);
    if (Math.abs(value - progress) < 1e-12) break;
    if (value < progress) lower = parameter;
    else upper = parameter;
  }
  return parameter;
}

function advanceCurve(curve, elapsed, position, target) {
  if (!curve) return { position: target, velocity: 0 };
  curve.elapsed += elapsed;
  if (curve.duration === 0 || curve.elapsed >= curve.duration) {
    return { position: curve.target, velocity: 0 };
  }
  if (curve.elapsed <= 0) return { position, velocity: curve.initialVelocity };
  const parameter = curveParameter(curve.elapsed / curve.duration);
  const remaining = 1 - parameter;
  const progress =
    3 * remaining * remaining * parameter * curve.y1 +
    3 * remaining * parameter * parameter +
    parameter * parameter * parameter;
  const derivative =
    3 * remaining * remaining * curve.y1 + 6 * remaining * parameter * (1 - curve.y1);
  return {
    position: clamp(
      curve.position + curve.distance * progress,
      Math.min(curve.position, curve.target),
      Math.max(curve.position, curve.target),
    ),
    velocity: (curve.distance / curve.duration) * (derivative / cubicXDerivative(parameter)),
  };
}

// Inputs advance the virtual trajectory to their own timestamps. Only rAF
// publishes it to the component, so a burst of wheel events still renders once
// per frame. Retargeting samples the current position and analytic velocity.
class ScrollAnimator {
  constructor(
    component,
    { requestAnimationFrame, cancelAnimationFrame, now, onStart, onEnd } = {},
  ) {
    this.onStart = onStart ?? (() => component.element.emitter.emit("did-start-scroll-animation"));
    this.onEnd = onEnd ?? (() => component.element.emitter.emit("did-end-scroll-animation"));
    this.component = component;
    this.raf =
      requestAnimationFrame ||
      ((callback) => this.animation.window.requestAnimationFrame(callback));
    this.caf =
      cancelAnimationFrame || ((handle) => this.animation.window.cancelAnimationFrame(handle));
    this.now = now || (() => this.ownerWindow.performance.now());
    this.animation = null;
    this.frameHandle = null;
    this.lastUpdateTime = null;
    this.duration = 0;
    this.targetScrollTop = 0;
    this.targetScrollLeft = 0;
    this.virtualScrollTop = 0;
    this.virtualScrollLeft = 0;
    this.velocityX = 0;
    this.velocityY = 0;
    this.curveX = null;
    this.curveY = null;
    this.applyingFrame = false;
  }

  get ownerWindow() {
    const document = this.component.element.ownerDocument;
    return document ? document.defaultView : globalThis.window;
  }

  isAnimating() {
    return this.animation !== null;
  }

  scrollBy({
    x = 0,
    y = 0,
    duration,
    momentum = false,
    direct = momentum,
    keepTarget = false,
    reset = false,
    timestamp,
    distanceScale = 1,
  } = {}) {
    const time = this.prepareRequest(timestamp, reset);
    if (time === null) return false;
    if (direct) return this.requestDirectScroll(x, y, time);
    // A resumed native sequence still includes the whole detent, even
    // if later pulses reverse before it has finished.
    return this.requestScroll(
      x,
      y,
      duration,
      time,
      keepTarget ? "resume" : "relative",
      distanceScale,
    );
  }

  scrollTo({ top, left, duration, reset = false, timestamp } = {}) {
    const time = this.prepareRequest(timestamp, reset);
    if (time === null) return false;
    const x = left != null ? left - this.targetScrollLeft : 0;
    const y = top != null ? top - this.targetScrollTop : 0;
    return this.requestScroll(x, y, duration, time, "absolute");
  }

  // Return null to settle at the last accepted position. A frame's optional
  // isDone predicate runs after scroll observers have seen the new position.
  scrollContinuously(top, stepVertical, release) {
    if (this.animation) return false;
    const time = this.prepareRequest();
    if (time === null) return false;
    this.targetScrollTop = top;
    this.start(time, stepVertical, release);
    return true;
  }

  prepareRequest(timestamp, reset) {
    // A window transfer also changes the time origin for input and frames.
    const window = this.ownerWindow;
    if (this.animation && (this.animation.window !== window || window?.closed)) this.cancel();
    if (window === null || window?.closed) return null;
    const time = Number.isFinite(timestamp) ? timestamp : this.now();
    if (reset || !this.animation) {
      this.syncToComponent();
      this.lastUpdateTime = this.animation ? Math.max(this.lastUpdateTime, time) : time;
    } else {
      const elapsed = Math.max(0, time - this.lastUpdateTime);
      this.advanceMotion(elapsed);
      this.lastUpdateTime += elapsed;
    }
    return this.lastUpdateTime;
  }

  cancel() {
    if (this.frameHandle != null) {
      if (!this.animation.window?.closed) this.caf(this.frameHandle);
      this.frameHandle = null;
    }
    this.endAnimation();
  }

  endAnimation() {
    const animation = this.animation;
    this.animation = null;
    this.lastUpdateTime = null;
    this.syncToComponent();
    if (!animation) return;
    // An end observer can start a new gesture synchronously.
    animation.release?.();
    this.onEnd();
  }

  // A hidden surface needs no more frames, but retains all accepted motion
  // for its next reveal. Publish the bounded destination before ending the
  // lifecycle so scroll observers see the final position too.
  finish() {
    if (!this.animation) return;
    if (this.frameHandle != null && !this.animation.window?.closed) this.caf(this.frameHandle);
    // Publishing the endpoint can synchronously accept another scroll. Keep
    // the lifecycle, but retire callbacks from before this forced publication.
    this.animation = { window: this.animation.window, release: this.animation.release };
    this.targetScrollTop = this.virtualScrollTop = clamp(
      this.targetScrollTop,
      0,
      this.component.getMaxScrollTop(),
    );
    this.targetScrollLeft = this.virtualScrollLeft = clamp(
      this.targetScrollLeft,
      0,
      this.component.getMaxScrollLeft(),
    );
    this.velocityX = this.velocityY = 0;
    this.curveX = this.curveY = null;
    this.advance(0);
  }

  requestScroll(x, y, duration, timestamp, mode, distanceScale = 1) {
    if (!this.animation && !this.canScrollBy(x, y)) return false;
    const previousTargetX = this.targetScrollLeft;
    const previousTargetY = this.targetScrollTop;
    const previousVelocityX = this.velocityX;
    const previousVelocityY = this.velocityY;
    const absolute = mode !== "relative";
    const retimeBoth = mode === "absolute" && duration != null;
    const scale = Number.isFinite(distanceScale) && distanceScale > 0 ? distanceScale : 1;
    let timingDistanceX = remainingTimingDistance(this.pendingX(), this.curveX);
    let timingDistanceY = remainingTimingDistance(this.pendingY(), this.curveY);
    if (duration != null) this.duration = duration;

    // Relative reversal cancels unfinished motion on that axis. An absolute
    // destination can move closer while still remaining ahead of the viewport.
    const directionX = absolute ? x + this.pendingX() : x;
    const directionY = absolute ? y + this.pendingY() : y;
    if (
      directionX * this.pendingX() < 0 ||
      directionX * this.velocityX < 0 ||
      (absolute && directionX === 0)
    ) {
      if (!absolute) {
        this.targetScrollLeft = this.virtualScrollLeft;
        timingDistanceX = 0;
      }
      this.velocityX = 0;
    }
    if (
      directionY * this.pendingY() < 0 ||
      directionY * this.velocityY < 0 ||
      (absolute && directionY === 0)
    ) {
      if (!absolute) {
        this.targetScrollTop = this.virtualScrollTop;
        timingDistanceY = 0;
      }
      this.velocityY = 0;
    }
    const inputOriginX = this.targetScrollLeft;
    const inputOriginY = this.targetScrollTop;
    this.targetScrollLeft = clamp(inputOriginX + x, 0, this.component.getMaxScrollLeft());
    this.targetScrollTop = clamp(inputOriginY + y, 0, this.component.getMaxScrollTop());

    // Wheel pulses can have different durations even with one configured
    // setting. Only an explicit scrollTo duration can retime an unchanged axis.
    if (
      this.targetScrollLeft !== previousTargetX ||
      this.velocityX !== previousVelocityX ||
      (retimeBoth && this.curveX?.maxDuration !== duration)
    ) {
      this.retargetX(
        absolute && this.targetScrollLeft !== previousTargetX
          ? this.pendingX()
          : timingDistanceX + (this.targetScrollLeft - inputOriginX) / scale,
        this.duration,
      );
    }
    if (
      this.targetScrollTop !== previousTargetY ||
      this.velocityY !== previousVelocityY ||
      (retimeBoth && this.curveY?.maxDuration !== duration)
    ) {
      this.retargetY(
        absolute && this.targetScrollTop !== previousTargetY
          ? this.pendingY()
          : timingDistanceY + (this.targetScrollTop - inputOriginY) / scale,
        this.duration,
      );
    }
    if (this.pendingX() === 0 && this.pendingY() === 0) {
      // The opposite pulse may have cancelled all outstanding motion
      // before the next frame. It still belongs to this editor.
      return (
        mode === "resume" &&
        (this.targetScrollLeft !== previousTargetX || this.targetScrollTop !== previousTargetY)
      );
    }
    this.start(timestamp);
    return true;
  }

  rebaseVertical(delta) {
    this.targetScrollTop += delta;
    this.virtualScrollTop += delta;
    if (this.curveY) {
      this.curveY.position += delta;
      this.curveY.target += delta;
    }
  }

  requestDirectScroll(x, y, timestamp) {
    // Both pulses of a reversal are consumed even when they cancel out
    // before the queued frame. Returning false would replay the last one.
    const horizontal = this.translateAxis(x, true);
    const vertical = this.translateAxis(y, false);
    if (!horizontal && !vertical) return false;
    this.start(timestamp);
    return true;
  }

  translateAxis(delta, horizontal) {
    if (delta === 0) return false;
    const targetKey = horizontal ? "targetScrollLeft" : "targetScrollTop";
    const positionKey = horizontal ? "virtualScrollLeft" : "virtualScrollTop";
    const velocityKey = horizontal ? "velocityX" : "velocityY";
    const curveKey = horizontal ? "curveX" : "curveY";
    const maximum = horizontal
      ? this.component.getMaxScrollLeft()
      : this.component.getMaxScrollTop();

    // A reversal takes over this axis instead of completing its old glide.
    // The other axis keeps its own curve, velocity and deadline.
    const pending = this[targetKey] - this[positionKey];
    if (delta * pending < 0 || delta * this[velocityKey] < 0) {
      this[targetKey] = this[positionKey];
      this[velocityKey] = 0;
      this[curveKey] = null;
    }

    const target = clamp(this[targetKey] + delta, 0, maximum);
    const accepted = target - this[targetKey];
    // A glide can still be approaching its clamped target. Once this axis
    // reaches the edge, further outward movement belongs to the parent.
    if (accepted === 0) return this[positionKey] !== this[targetKey];
    this[targetKey] = target;
    this[positionKey] += accepted;

    // The system supplies this motion's deceleration. Translate the existing
    // unfinished glide rather than replacing it with a new easing curve or
    // paying its whole remaining distance in the first momentum frame.
    const curve = this[curveKey];
    if (curve) {
      curve.position += accepted;
      curve.target = target;
    }
    return true;
  }

  // A reflow can clamp an existing curve without new input on this axis.
  // Reuse its original limit before applying the distance and velocity bounds.
  retargetX(
    timingDistance = remainingTimingDistance(this.pendingX(), this.curveX),
    maxDuration = this.curveX?.maxDuration ?? this.duration,
  ) {
    this.curveX = createCurve(
      this.virtualScrollLeft,
      this.velocityX,
      this.targetScrollLeft,
      maxDuration,
      timingDistance,
    );
    this.velocityX = this.curveX?.initialVelocity ?? 0;
  }

  retargetY(
    timingDistance = remainingTimingDistance(this.pendingY(), this.curveY),
    maxDuration = this.curveY?.maxDuration ?? this.duration,
  ) {
    this.curveY = createCurve(
      this.virtualScrollTop,
      this.velocityY,
      this.targetScrollTop,
      maxDuration,
      timingDistance,
    );
    this.velocityY = this.curveY?.initialVelocity ?? 0;
  }

  canScrollBy(x, y) {
    return (
      (x < 0 && this.getInputScrollLeft() > 0) ||
      (x > 0 && this.getInputScrollLeft() < this.component.getMaxScrollLeft()) ||
      (y < 0 && this.getInputScrollTop() > 0) ||
      (y > 0 && this.getInputScrollTop() < this.component.getMaxScrollTop())
    );
  }

  syncToComponent() {
    this.targetScrollTop = this.virtualScrollTop = this.getInputScrollTop();
    this.targetScrollLeft = this.virtualScrollLeft = this.getInputScrollLeft();
    this.velocityX = this.velocityY = 0;
    this.curveX = this.curveY = null;
  }

  // A vertical-only link can supply Y while this controller is animating
  // its own X. Publish the new baseline without cancelling the X curve or
  // letting the next frame write the previous Y back to the leader.
  followScrollTop(top) {
    if (!this.animation || this.applyingFrame || this.animation.stepVertical || this.curveY)
      return this.component.setScrollTop(top);
    this.targetScrollTop = this.virtualScrollTop = clamp(top, 0, this.component.getMaxScrollTop());
    this.applyingFrame = true;
    try {
      return this.component.setScrollTop(this.virtualScrollTop);
    } finally {
      this.applyingFrame = false;
    }
  }

  getInputScrollTop() {
    return this.component.getScrollTop();
  }

  getInputScrollLeft() {
    return this.component.getScrollLeft();
  }

  start(timestamp, stepVertical, release) {
    if (this.animation) return;
    const animation = { window: this.ownerWindow, stepVertical, release };
    this.animation = animation;
    this.lastUpdateTime = timestamp;
    this.onStart();
    if (this.animation === animation) this.#scheduleFrame(animation);
  }

  #scheduleFrame(animation) {
    // Reuse a callback until a cancellation, finish or window change.
    animation.step ??= (time) => {
      if (this.animation !== animation) return;
      if (this.ownerWindow !== animation.window || animation.window?.closed) return this.cancel();
      if (this.component.prepareScrollFrame?.() === false) return this.cancel();
      this.step(time);
    };
    this.frameHandle = this.raf(animation.step);
  }

  step(timestamp) {
    this.advance(Math.max(0, timestamp - this.lastUpdateTime));
  }

  advance(elapsed) {
    const animation = this.animation;
    if (!animation) return;
    this.frameHandle = null;
    elapsed = Math.max(0, elapsed);
    this.lastUpdateTime += elapsed;
    let isDone;
    if (animation.stepVertical) {
      const frame = animation.stepVertical(elapsed, this.virtualScrollTop, this.targetScrollTop);
      if (this.animation !== animation) return;
      const max = this.component.getMaxScrollTop();
      this.targetScrollTop = clamp(frame?.target ?? this.targetScrollTop, 0, max);
      this.virtualScrollTop = clamp(frame?.top ?? this.targetScrollTop, 0, max);
      if (!frame) animation.stepVertical = null;
      else isDone = frame.isDone;
    } else {
      this.advanceMotion(elapsed);
    }

    // Publish one coherent position. Scroll observers can advance the virtual
    // viewport again while either setter or the render callback is running.
    const top = this.virtualScrollTop;
    const left = this.virtualScrollLeft;
    this.applyingFrame = true;
    let changedX, changedY;
    try {
      // Inputs may already have advanced virtual motion. A zero-time frame
      // still needs to publish that motion to the visible editor.
      changedY = this.component.setScrollTop(top);
      if (this.animation !== animation) return;
      changedX = this.component.setScrollLeft(left);
    } finally {
      this.applyingFrame = false;
    }
    if (this.animation !== animation) return;
    if (changedX || changedY) {
      this.component.updateScrollAnimationFrame({ horizontal: changedX, vertical: changedY });
    }
    if (this.animation !== animation) return;

    if (isDone?.()) animation.stepVertical = null;
    const unpublished = top !== this.virtualScrollTop || left !== this.virtualScrollLeft;
    if (animation.stepVertical || unpublished || this.pendingX() !== 0 || this.pendingY() !== 0) {
      this.#scheduleFrame(animation);
    } else {
      this.endAnimation();
    }
  }

  advanceMotion(elapsed) {
    const maxTop = this.component.getMaxScrollTop();
    const maxLeft = this.component.getMaxScrollLeft();
    const targetTop = clamp(this.targetScrollTop, 0, maxTop);
    const targetLeft = clamp(this.targetScrollLeft, 0, maxLeft);
    const top = clamp(this.virtualScrollTop, 0, maxTop);
    const left = clamp(this.virtualScrollLeft, 0, maxLeft);
    if (targetTop !== this.targetScrollTop || top !== this.virtualScrollTop) {
      if (top !== this.virtualScrollTop) this.velocityY = 0;
      this.targetScrollTop = targetTop;
      this.virtualScrollTop = top;
      this.retargetY();
    }
    if (targetLeft !== this.targetScrollLeft || left !== this.virtualScrollLeft) {
      if (left !== this.virtualScrollLeft) this.velocityX = 0;
      this.targetScrollLeft = targetLeft;
      this.virtualScrollLeft = left;
      this.retargetX();
    }
    const vertical = advanceCurve(this.curveY, elapsed, top, targetTop);
    const horizontal = advanceCurve(this.curveX, elapsed, left, targetLeft);
    this.virtualScrollTop = vertical.position;
    this.virtualScrollLeft = horizontal.position;
    this.velocityY = vertical.velocity;
    this.velocityX = horizontal.velocity;
  }

  pendingY() {
    return this.targetScrollTop - this.virtualScrollTop;
  }

  pendingX() {
    return this.targetScrollLeft - this.virtualScrollLeft;
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

module.exports = ScrollAnimator;
