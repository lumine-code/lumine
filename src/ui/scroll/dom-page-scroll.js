const AnimationFrame = require("../animation-frame");
const inputActivity = require("../input-activity");
const PageScroll = require("./page-scroll");

// A view can own focus on its root while a child owns the native scroll offset.
module.exports = class DOMPageScroll extends PageScroll {
  constructor(manager, element, options = {}) {
    super();
    this.manager = manager;
    this.element = element;
    this.options = options;
    this.viewport = options.viewport ?? element;
    this.scrolling = false;
    this.published = null;
    this.frame = new AnimationFrame();
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    if (options.wheel) {
      const DOMWheelScroll = require("./dom-wheel-scroll");
      this.wheel = new DOMWheelScroll(this, options.wheel, signal);
    }
    this.viewport.addEventListener(
      "scroll",
      () => {
        this.scrolling = true;
        if (this.page || this.wheel?.active) inputActivity.noteScroll(this.window);
      },
      { signal },
    );
    this.viewport.addEventListener("scrollend", () => (this.scrolling = false), { signal });
    element.addEventListener(
      "keydown",
      (event) => {
        if (this.wheel?.active && !["Alt", "Control", "Shift", "Meta"].includes(event.key))
          this.interrupt();
        if (this.owner && this.owner !== this.window) this.interrupt();
        this.keydown(event);
      },
      { signal },
    );
    element.addEventListener("keyup", (event) => this.keyup(event), { signal });
    element.addEventListener(
      "focusout",
      (event) => {
        // A view may move focus from replaceable content to its stable scrollport.
        if (event.relatedTarget === this.viewport && this.viewport.contains(event.target)) return;
        this.interrupt();
      },
      { signal },
    );
    const capture = { capture: true, passive: true, signal };
    element.addEventListener("pointerdown", () => this.interrupt(), capture);
    element.addEventListener(
      "wheel",
      () => {
        // Interrupt a key or reveal, but let repeated pulses retarget the
        // current wheel gesture. The wheel handler runs after child controls.
        if (!this.wheel?.active) this.interrupt();
      },
      capture,
    );
  }

  get window() {
    return this.element.ownerDocument.defaultView;
  }

  // An inactive pane item can still have a real height. Never force its
  // skipped layout just to discover that a queued gesture lost its owner.
  canNavigate() {
    return (
      !this.listeners.signal.aborted &&
      this.element.isConnected &&
      this.viewport.isConnected &&
      !this.viewport.closest("[data-pane-layout-inactive]")
    );
  }

  get active() {
    return this.completion != null && (!this.wheel?.native || this.wheel.nativeMoved === true);
  }

  get finished() {
    return this.completion?.promise ?? Promise.resolve();
  }

  beginMotion() {
    this.completion = Promise.withResolvers();
    this.watchWindow();
  }

  setting(name) {
    return this.manager.environment.config.get("core." + name);
  }

  get smoothScrolling() {
    if (this.motionWindow !== this.window) {
      this.motionWindow = this.window;
      this.reducedMotion = this.window.matchMedia("(prefers-reduced-motion: reduce)");
    }
    return this.setting("smoothScrolling") && !this.reducedMotion.matches;
  }

  get stepDuration() {
    return this.setting("commandScrollDuration");
  }

  get stepDistance() {
    const height =
      this.options.getHeight?.() ??
      this.viewport.clientHeight - this.manager.getGeometry(this.viewport).scrollEndInset;
    return Math.max(0, height) * this.setting("commandScrollDistance");
  }

  revealScrollbars() {
    // Adoption can precede the destination document's next layout scan.
    const controller = this.manager.documents
      .get(this.viewport.ownerDocument)
      ?.controllers.get(this.viewport);
    if (!controller || controller.destroyed) this.manager.attach(this.viewport);
    this.manager.reveal(this.viewport);
  }

  canScroll(direction) {
    const port = this.viewport;
    if (direction < 0) return port.scrollTop > 0;
    const maximum = port.scrollHeight - port.clientHeight;
    // At fractional zoom the native limit can be just below the integer
    // extent. Stop once the requested position has reached that extent.
    return (
      port.scrollTop < maximum && (port.scrollTop !== this.published || this.position < maximum)
    );
  }

  scrollTo(options) {
    if (this.listeners.signal.aborted) return;
    this.interrupt();
    if (!this.wheel) require("./dom-wheel-scroll").forPort(this.viewport)?.cancel();
    const scroll = (target) => {
      const request = this.viewport.scrollTo(target);
      this.nativeScroll = request;
      request?.then(() => {
        if (this.nativeScroll === request) this.nativeScroll = null;
      });
      return request;
    };
    if (options?.behavior !== "smooth") return scroll(options);

    // Keep an owned reveal cancellable until its first frame. Before the
    // compositor moves, an instant write of the current offset can be a no-op.
    const owner = this.window;
    if (!owner) return Promise.resolve({ interrupted: true });
    const target = { ...options };
    const pending = (this.pendingReveal = Promise.withResolvers());
    this.frame.schedule(owner, () => {
      if (this.pendingReveal !== pending) return;
      if (this.window !== owner || !this.canNavigate()) return this.interrupt();
      this.pendingReveal = null;
      try {
        // A new native smooth reveal replaces the old browser trajectory.
        // Retiring its wheel corrections first lets the new frames advance.
        const wheel = this.wheel ?? require("./dom-wheel-scroll").forPort(this.viewport);
        if (wheel?.retired) {
          wheel.releaseRetired();
          wheel.configure();
        }
        pending.resolve(scroll(target));
      } catch (error) {
        pending.reject(error);
      }
    });
    return pending.promise;
  }

  get movedExternally() {
    return this.published !== null && this.viewport.scrollTop !== this.published;
  }

  scroll(event, direction, { precise = false } = {}) {
    if (!this.canNavigate()) return;
    if (this.owner && this.owner !== this.window) this.interrupt();
    event?.stopPropagation?.();
    // A view command can change scrollTop between frames. Retire only the
    // stale motion, keeping the new keydown available to start a fresh step.
    if (this.page && this.movedExternally) this.cancel();
    this.claimPageKey(event?.originalEvent, event?.type);
    this.revealScrollbars();
    this.scrollByPage(direction, event?.originalEvent, { precise });
  }

  interrupt() {
    this.published = null;
    super.interrupt();
  }

  move(top) {
    const port = this.viewport;
    const maximum = port.scrollHeight - port.clientHeight;
    this.position = Math.max(0, Math.min(top, maximum));
    port.scrollTo({ top: top >= maximum ? port.scrollHeight : top, behavior: "instant" });
    this.published = port.scrollTop;
    (this.wheel ?? require("./dom-wheel-scroll").forPort(port))?.rememberPosition();
    this.options.onScroll?.(this.published, port.scrollLeft);
  }

  applyStep(step, page) {
    this.cancel();
    if (!step || !this.viewport.clientHeight) return;
    // A declarative wheel can own this viewport separately. A dispatched
    // command has no physical keydown to retire that wheel for us.
    if (!this.wheel) require("./dom-wheel-scroll").forPort(this.viewport)?.cancel();
    if (this.options.onStart) {
      const version = this.inputVersion;
      const owner = this.window;
      this.options.onStart();
      if (version !== this.inputVersion || !this.canNavigate() || this.window !== owner) return;
    }
    const top = this.viewport.scrollTop;
    if (top !== this.published) this.position = top;
    const owner = this.window;
    // Chromium can deliver one last compositor delta after a native smooth
    // reveal is stopped. Only take over that frame if scrolling was underway.
    const takeover = this.scrolling || this.nativeScroll != null;
    const canScroll = this.canScroll(step);
    if (!page || !canScroll) {
      if (takeover) {
        this.beginMotion();
        const completion = this.completion;
        this.frame.schedule(owner, () => {
          if (this.completion !== completion) return;
          if (this.window !== owner || !this.canNavigate()) return this.interrupt();
          if (this.movedExternally) this.move(this.position);
          if (this.completion === completion) this.cancel();
        });
      }
      this.move(canScroll ? this.position + step : top);
      return;
    }
    this.viewport.scrollTo({ top, behavior: "instant" });
    this.published = takeover ? null : top;

    this.beginMotion();
    const advance = this.pageMotion(page);
    let time = owner.performance.now();
    const draw = (timestamp) => {
      if (this.page !== page) return;
      if (
        this.window !== owner ||
        !this.canNavigate() ||
        !this.viewport.clientHeight ||
        this.movedExternally
      )
        return this.interrupt();
      const elapsed = Math.max(0, timestamp - time);
      time += elapsed;
      const frame = advance(elapsed, this.position);
      if (!frame) return this.cancel();
      this.move(frame.top);
      if (this.page !== page) return;
      if (frame.isDone()) this.cancel();
      else this.frame.schedule(owner, draw);
    };
    this.frame.schedule(owner, draw);
  }

  cancel() {
    this.wheel?.cancel();
    this.frame.cancel();
    this.pendingReveal?.resolve({ interrupted: true });
    this.pendingReveal = null;
    this.page = null;
    this.endMotion();
  }

  endMotion() {
    this.completion?.resolve();
    this.completion = null;
    this.stopWatchingIfIdle();
  }

  dispose() {
    this.interrupt();
    this.listeners.abort();
    this.frame.dispose();
  }
};
