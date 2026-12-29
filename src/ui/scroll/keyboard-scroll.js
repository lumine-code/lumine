const PageScroll = require("./page-scroll");
const ROWS_PER_SECOND = 30;
const REPEAT_TIMEOUT = 350;
const MAX_FRAME_MS = 50;
const EPSILON = 1e-6; // pixels, for fractional frame and line heights

module.exports = class KeyboardScroll extends PageScroll {
  constructor(component) {
    super();
    this.component = component;
    this.animator = component.scrollAnimator;
    this.pin = null;
    this.direction = 0;
  }

  get model() {
    return this.component.props.model;
  }
  get window() {
    return this.component.window;
  }
  get trackingCursor() {
    return this.pin != null;
  }
  get smoothScrolling() {
    return this.model.getSmoothScrolling() && !this.component.scrollPreferences?.motion.matches;
  }
  get stepDuration() {
    return this.model.getCommandScrollDuration();
  }
  get stepDistance() {
    return this.component.element.offsetHeight * this.model.getCommandScrollDistance();
  }
  revealScrollbars() {
    this.component.revealScrollbars();
  }
  canScroll(direction) {
    return this.animator.canScrollBy(0, direction);
  }
  applyStep(step, page) {
    return this.component.applyScrollDelta(0, step, { smooth: !!page, page });
  }
  startPage(page, step) {
    if (!this.canScroll(step)) return false;
    return this.start(this.component.getScrollTop(), this.pageMotion(page));
  }

  keydown(event) {
    const { key, repeat } = event;
    const arrow = key === "ArrowUp" || key === "ArrowDown";
    if (this.pin && (!repeat || key !== this.pin.press.key)) {
      if (arrow && key !== this.pin.press.key) this.animator.cancel();
      else this.animator.finish();
    }
    super.keydown(event);
    if (arrow && this.press?.key === key) this.watchWindow();
  }

  endPress() {
    const request = this.component.pendingAutoscroll;
    if (request?.direction) request.direction = 0;
    super.endPress();
  }

  blur() {
    this.inputVersion++;
    this.endPress();
    if (this.pin) this.animator.finish();
    else this.cancel();
  }

  cancel() {
    if (this.pin || this.page) this.animator.cancel();
  }

  moveCursorVertically(direction, event) {
    const press = this.presses.get(event);
    if (press && press.version !== this.inputVersion) return;
    const repeat =
      event?.repeat &&
      press &&
      press === this.press &&
      press.key === (direction > 0 ? "ArrowDown" : "ArrowUp") &&
      this.smoothScrolling &&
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
    if (!request.direction || !this.press || !this.smoothScrolling) {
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
      !this.smoothScrolling ||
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
