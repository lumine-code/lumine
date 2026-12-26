const PRECISE_RATIO = 0.25;
const MAX_FRAME_MS = 50;

// Shared by the editor and DOM scrollports. Track the physical key through
// keymap resolution, queued commands and keyup. Each view publishes frames
// using its own coordinate system and animation lifecycle.
module.exports = class PageScroll {
  constructor() {
    this.presses = new WeakMap();
    this.claimedPageKeys = new Set();
    this.inputVersion = 0;
    this.press = null;
    this.page = null;
    this.blur = this.blur.bind(this);
  }

  get trackingCursor() {
    return false;
  }

  get active() {
    return this.page != null;
  }

  watchWindow() {
    const owner = this.window;
    if (owner === this.owner) return;
    this.owner?.removeEventListener("blur", this.blur);
    this.owner = owner;
    owner.addEventListener("blur", this.blur);
  }

  stopWatchingIfIdle() {
    if (this.press || this.active || this.trackingCursor) return;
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
        if (!this.smoothScrolling || this.stepDuration === 0) {
          this.presses.set(event, press);
          lumine.keymaps.dispatchCommandEvent(press.command, event.target, event);
        } else {
          this.revealScrollbars();
        }
      }
      return;
    }

    if (key === "Shift" && this.press) this.press.shift = true;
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
    if (this.page && !this.page.steps.length) this.cancel();
    this.stopWatchingIfIdle();
  }

  interrupt() {
    this.inputVersion++;
    this.endPress();
    this.cancel();
  }

  blur() {
    this.interrupt();
  }

  // Every tap commits one complete step. Keep the outstanding time and
  // distance of prior taps when a new step follows in the same direction.
  scrollByPage(direction, event, { precise = false } = {}) {
    const duration = this.stepDuration;
    const smooth = this.smoothScrolling && duration > 0;
    const press = this.presses.get(event);
    if (press && press.version !== this.inputVersion) return;
    if (press?.command && event.repeat) {
      if (smooth) return;
      if (press.initialShift !== event.shiftKey) precise = !precise;
    }
    const distance = direction * this.stepDistance;
    const step = precise ? distance * PRECISE_RATIO : distance;
    if (!smooth) return this.applyStep(step);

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
    this.applyStep(step, page);
  }

  pageMotion(page) {
    this.page = page;
    // A scroll observer can append another tap during the last frame.
    const isHeld = () => page.press && page.press === this.press;
    const isDone = () => (!isHeld() && !page.steps.length) || !this.canScroll(page.direction);
    return (elapsed, position) => {
      if (!this.smoothScrolling || this.stepDuration === 0) return null;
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
    };
  }
};
