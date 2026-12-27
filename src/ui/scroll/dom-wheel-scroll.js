const ScrollAnimator = require("./scroll-animator");
const WheelInput = require("./wheel-input");
const activeScrolls = new WeakMap();

// Keep exact subpixel positions between events even on a scrollport that
// quantizes every write. External navigation always wins over a queued frame.
module.exports = class DOMWheelScroll {
  constructor(navigation, options, signal) {
    this.navigation = navigation;
    this.options = options;
    this.element = navigation.viewport;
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
    (options.target ?? this.element).addEventListener("wheel", (event) => this.handle(event), {
      passive: false,
      signal,
    });
  }

  // A measured list may correct the estimate of rows above the first
  // visible item. Move the entire trajectory by the accepted correction.
  // An unrelated external movement still cancels it on the next frame.
  static restoreAnchor(port, previous, top) {
    port.scrollTop = top;
    const owner = activeScrolls.get(port);
    if (!owner || previous !== owner.publishedTop) return;
    owner.publishedTop = port.scrollTop;
    const delta = owner.publishedTop - previous;
    owner.top += delta;
    owner.animator.rebaseVertical(delta);
  }

  get active() {
    return this.animator.isAnimating();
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
    if (!port.isConnected || !port.clientHeight || !port.clientWidth) return false;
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
    // The native scroll notification may arrive next frame. Move the thumb
    // and pin hover before the owner can release any outgoing rows.
    this.navigation.manager.documents
      .get(port.ownerDocument)
      ?.controllers.get(port)
      ?.syncPosition(top, left);
    this.navigation.options.onScroll?.(top, left);
  }

  handle(event) {
    if (event.defaultPrevented || !event.cancelable || event.ctrlKey || event.metaKey) return;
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
          ".lumine-scrollport:not([data-scroll-wheel]), input:not([type=checkbox],[type=radio]), textarea, select, [contenteditable=true]",
        )
      )
        return;
      if (node.localName === "lumine-text-editor" && !node.getModel?.()?.getAutoHeight?.()) return;
    }
    if (!this.prepareScrollFrame()) {
      this.cancel();
      if (!this.prepareScrollFrame()) return;
    }
    const nav = this.navigation;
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
    const duration = nav.smoothScrolling
      ? WheelInput.durationFor(nav.setting("wheelScrollDuration"), x, y, distanceScale)
      : 0;
    if (
      this.animator.scrollBy({
        x: x * this.sign,
        y: y * verticalScale,
        timestamp: event.timeStamp,
        direct: direct || !duration,
        duration,
        distanceScale,
      })
    )
      event.preventDefault();
  }

  cancel() {
    if (this.active) this.animator.cancel();
  }
};
