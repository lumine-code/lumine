const PRECISE_RATIO = 0.25;
const ROWS_PER_SECOND = 30;
const REPEAT_TIMEOUT = 350;
const MAX_FRAME_MS = 50;
const EPSILON = 1e-6; // pixels, for fractional frame and line heights

// Key events are synchronous, editor commands can wait behind input. Keep
// the identity of the physical press through the queue, including keyup.
module.exports = class KeyboardScroll {
  constructor(component) {
    this.component = component;
    this.animator = component.scrollAnimator;
    this.presses = new WeakMap();
    this.claimedPageKeys = new Set();
    this.inputVersion = 0;
    this.press = null;
    this.page = null;
    this.pin = null;
    this.direction = 0;
    this.blur = this.blur.bind(this);
  }

  get model() {
    return this.component.props.model;
  }

  watchWindow() {
    const owner = this.component.window;
    if (owner === this.owner) return;
    this.owner?.removeEventListener("blur", this.blur);
    this.owner = owner;
    owner.addEventListener("blur", this.blur);
  }

  stopWatchingIfIdle() {
    if (this.press || this.page || this.pin) return;
    this.owner?.removeEventListener("blur", this.blur);
    this.owner = null;
  }

  // Claim only chords that the keymap actually routed to a scroll command.
  // Ownership lasts until physical keyup, even if another key cancels motion.
  claimPageKey(event, command) {
    const press = this.presses.get(event);
    // Chord resolution can replay the original DOM event after keyup. A
    // replay can request a tap, but cannot create a new physical press.
    if (!press || press !== this.press || press.command) return;
    this.claimedPageKeys.add(press.id);
    press.command = command;
    press.initialShift = event.shiftKey;
    this.watchWindow();
  }

  keydown(event) {
    const { key, repeat } = event;
    const id = event.code || key;
    if (!repeat) this.claimedPageKeys.delete(id);
    else if (this.claimedPageKeys.has(id)) {
      // Do not resolve the chord a second time with different modifiers.
      // Discrete scrolling still needs one command per system repeat.
      event.preventDefault();
      event.stopPropagation();
      const press = this.press;
      if (press?.id === id && press.command) {
        if (!this.model.getSmoothScrolling() || this.model.getCommandScrollDuration() === 0) {
          this.presses.set(event, press);
          lumine.keymaps.dispatchCommandEvent(press.command, event.target, event);
        } else {
          this.component.revealScrollbars();
        }
      }
      return;
    }

    const arrow = key === "ArrowUp" || key === "ArrowDown";
    if (key === "Shift" && this.press) this.press.shift = true;
    if (this.pin && (!repeat || key !== this.pin.press.key)) {
      if (arrow && key !== this.pin.press.key) this.animator.cancel();
      else this.animator.finish();
    }
    if (key === "Alt" || key === "Shift") return;
    // The next command, not the physical key, determines whether queued
    // steps can be combined. Keep unfinished taps until it is resolved.
    if (!repeat || this.press?.id !== id) {
      this.endPress();
      this.press = {
        key,
        id,
        shift: event.shiftKey,
        alt: event.altKey,
        ctrl: event.ctrlKey,
        meta: event.metaKey,
        version: this.inputVersion,
      };
      if (arrow) this.watchWindow();
    }
    this.presses.set(event, this.press);
  }

  keyup({ key, code }) {
    const id = code || key;
    this.claimedPageKeys.delete(id);
    const press = this.press;
    if (!press) return;
    if (key === "Shift") press.shift = false;
    if (
      id === press.id ||
      (key === "Alt" && press.alt) ||
      (key === "Control" && press.ctrl) ||
      (key === "Meta" && press.meta)
    )
      this.endPress();
  }

  endPress() {
    this.press = null;
    const request = this.component.pendingAutoscroll;
    if (request?.direction) request.direction = 0;
    if (this.page && !this.page.steps.length) this.animator.cancel();
    this.stopWatchingIfIdle();
  }

  blur() {
    this.inputVersion++;
    this.endPress();
    if (this.pin) this.animator.finish();
    else if (this.page) this.animator.cancel();
  }

  interrupt() {
    this.inputVersion++;
    this.endPress();
    if (this.pin || this.page) this.animator.cancel();
  }

  // Every tap commits one complete step. Keep the outstanding time and
  // distance of prior taps when a new step follows in the same direction.
  scrollByPage(direction, event, { precise = false } = {}) {
    const duration = this.model.getCommandScrollDuration();
    const smooth = this.model.getSmoothScrolling() && duration > 0;
    const press = this.presses.get(event);
    if (press && press.version !== this.inputVersion) return;
    if (press?.command && event.repeat) {
      if (smooth) return;
      if (press.initialShift !== event.shiftKey) precise = !precise;
    }
    const distance =
      direction * this.component.element.offsetHeight * this.model.getCommandScrollDistance();
    const step = precise ? distance * PRECISE_RATIO : distance;
    if (!smooth) return this.component.applyScrollDelta(0, step, { smooth: false });

    // The command picks the initial mode. Shift inverts it relative to the
    // original chord, including when a user swaps the two bindings.
    const page = {
      direction,
      distance,
      duration,
      press: press?.command ? press : null,
      precise,
      initialShift: event?.shiftKey,
    };
    const segment = { speed: step / duration, remaining: duration };
    if (this.page?.direction === direction) {
      Object.assign(this.page, page);
      this.page.steps.push(segment);
      return;
    }
    page.steps = [segment];
    this.component.applyScrollDelta(0, step, { smooth: true, page });
  }

  startPage(page, step) {
    if (!this.animator.canScrollBy(0, step)) return false;
    this.page = page;
    // A scroll observer can append another tap during the last frame.
    const isHeld = () => page.press && page.press === this.press;
    const isDone = () =>
      (!isHeld() && !page.steps.length) || !this.animator.canScrollBy(0, page.direction);
    return this.start(this.component.getScrollTop(), (elapsed, position) => {
      if (!this.model.getSmoothScrolling() || this.model.getCommandScrollDuration() === 0)
        return null;
      let top = position;
      let time = Math.min(elapsed, MAX_FRAME_MS);
      while (time > 0 && page.steps.length) {
        const segment = page.steps[0];
        const used = Math.min(segment.remaining, time);
        top += used * segment.speed;
        time -= used;
        segment.remaining -= used;
        if (segment.remaining < 1e-6) page.steps.shift();
      }
      if (isHeld() && time > 0) {
        const flipped = page.press.shift !== page.initialShift;
        const ratio = page.precise !== flipped ? PRECISE_RATIO : 1;
        top += (page.distance * ratio * time) / page.duration;
      }
      return { top, target: top, isDone };
    });
  }

  moveCursorVertically(direction, event) {
    const press = this.presses.get(event);
    if (press && press.version !== this.inputVersion) return;
    const repeat =
      event?.repeat &&
      press &&
      press === this.press &&
      press.key === (direction > 0 ? "ArrowDown" : "ArrowUp") &&
      this.model.getSmoothScrolling() &&
      !this.model.hasMultipleCursors() &&
      this.model.getLastSelection().isEmpty();
    if (repeat && this.pin?.press === press) {
      this.pin.sinceRepeat = 0;
      return;
    }
    return this.moveCursorRows(direction, 1, repeat);
  }

  moveCursorRows(direction, count, repeat) {
    const previous = this.direction;
    this.direction = repeat ? direction : 0;
    try {
      return direction > 0 ? this.model.moveDown(count) : this.model.moveUp(count);
    } finally {
      this.direction = previous;
    }
  }

  followCursor(request, row) {
    const { component } = this;
    const top = request.animatedTop;
    if (!request.direction || !this.press || !this.model.getSmoothScrolling()) {
      component.setScrollTop(top);
      return;
    }
    if (this.pin) return;
    const y = component.pixelPositionAfterBlocksForRow(row) - top;
    this.pin = { press: this.press, direction: request.direction, sinceRepeat: 0, y };
    component.pinCursor(row, y);
    this.start(top, (elapsed, position, target) => this.advanceCursor(elapsed, position, target));
  }

  advanceCursor(elapsed, position, target) {
    const { pin, model, component } = this;
    pin.sinceRepeat += elapsed;
    const height = component.getLineHeight();
    if (height <= 0) return null;
    const distance = (Math.min(elapsed, MAX_FRAME_MS) * ROWS_PER_SECOND * height) / 1000;
    const top = position + pin.direction * distance;
    const beyond = (top - target) * pin.direction;
    if (beyond < -EPSILON) return { top, target };
    if (
      this.press !== pin.press ||
      pin.sinceRepeat > REPEAT_TIMEOUT ||
      // The scroll limit is rounded to whole CSS pixels, row offsets are not.
      (pin.direction > 0 ? Math.round(target) >= component.getMaxScrollTop() : target <= 0) ||
      model.hasPendingTextInput() ||
      !model.getSmoothScrolling() ||
      model.hasMultipleCursors()
    )
      return null;
    if (beyond <= EPSILON) return { top: target, target };

    // Enter the next row only after crossing the previous endpoint.
    this.moveCursorRows(pin.direction, Math.ceil((beyond - EPSILON) / height), true);
    if (this.pin !== pin) return null;
    const next =
      component.pixelPositionAfterBlocksForRow(model.getCursorScreenPosition().row) - pin.y;
    if (
      (next - target) * pin.direction <= 0 ||
      next < 0 ||
      Math.round(next) > component.getMaxScrollTop()
    )
      return null;
    return { top: pin.direction > 0 ? Math.min(top, next) : Math.max(top, next), target: next };
  }

  start(top, step) {
    this.watchWindow();
    const release = () => {
      const pin = this.pin;
      this.pin = this.page = null;
      if (pin) this.component.releaseCursorPin();
      this.stopWatchingIfIdle();
    };
    const accepted = this.animator.scrollContinuously(top, step, release);
    if (!accepted) release();
    return accepted;
  }
};
