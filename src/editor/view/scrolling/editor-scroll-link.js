"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");

// One link owns the two directions. Public scroll notifications remain
// synchronous. A diagonal native sample publishes both axes in one render.
module.exports = class EditorScrollLink {
  constructor(first, second, horizontal, isEnabled = () => true) {
    this.isEnabled = isEnabled;
    this.views = [first, second];
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.both = { vertical: true, horizontal, signal };
    this.vertical = { vertical: true, horizontal: false, signal };
    this.horizontal = { vertical: false, horizontal: true, signal };
    this.subscriptions = new CompositeDisposable();
    this.visible = new Set();
    for (const view of this.views) {
      view.scrollLink = this;
      if (view.isVisible()) this.visible.add(view);
      this.subscriptions.add(
        view.onDidChangeScrollTop(() => this.changed(view, this.vertical)),
        view.onDidChangeVisibility((visible) => {
          if (!visible) {
            this.visible.delete(view);
            this.release();
          } else {
            this.visible.add(view);
            this.syncFrom(this.other(view));
          }
        }),
        view.getModelIfCreated().onDidDestroy(() => this.dispose()),
      );
      if (horizontal)
        this.subscriptions.add(
          view.onDidChangeScrollLeft(() => this.changed(view, this.horizontal)),
        );
    }
  }

  other(view) {
    return view === this.views[0] ? this.views[1] : this.views[0];
  }

  isActive() {
    return this.visible.size === 2 && this.isEnabled() && !this.controller.signal.aborted;
  }

  // Keep the animator's pending distance when the pointer crosses the split.
  // Otherwise its queued frame can cancel a reversal on the new side.
  wheelLeader(view) {
    const peer = this.other(view);
    const animator = peer.component?.scrollAnimator;
    if (animator?.isAnimating() && (this.both.horizontal || animator.curveY)) return peer;
    return view;
  }

  continuingWheel(view) {
    const peer = this.other(view.element).component;
    if (
      peer?.nativeScroll?.wheelTimer != null &&
      peer.scrollAnimator.isAnimating() &&
      !peer.keyboardScroll.active &&
      peer.window === view.window &&
      !view.nativeScroll.hasNativeInput() &&
      this.isActive() &&
      peer.props.model.getWheelScrollMultiplier() === view.props.model.getWheelScrollMultiplier() &&
      peer.getMaxScrollTop() === view.getMaxScrollTop()
    )
      return peer;
  }

  changed(view, axes) {
    if (view.scrollSync?.source === this.other(view)) return;
    if (!this.isActive()) return this.release();
    if (this.sample?.view === view) {
      this.sample.axes = this.sample.axes && this.sample.axes !== axes ? this.both : axes;
      if (this.sample.diagonal) return;
    }
    this.other(view).syncScrollFrom(view, axes);
  }

  syncFrom(view, axes = this.both) {
    if (!this.visible.has(view) || !this.isActive()) return;
    this.other(view).syncScrollFrom(view, axes);
  }

  applyNative(source, pending) {
    const view = source.view.element;
    const previous = this.sample;
    const sample = (this.sample = {
      view,
      diagonal: this.both.horizontal && pending.top != null && pending.left != null,
    });
    let applied;
    try {
      applied = source.applyPending(pending);
    } finally {
      this.sample = previous;
    }
    if (
      applied &&
      sample.axes &&
      this.visible.size === 2 &&
      view.scrollLink === this &&
      view.component?.nativeScroll === source
    ) {
      const intent = source.view.scrollIntentVersion;
      if (sample.diagonal) this.syncFrom(view, sample.axes);
      if (view.component?.nativeScroll !== source || source.view.scrollIntentVersion !== intent)
        return false;
      if (view.scrollLink !== this || !this.isActive()) return applied;
      const target = this.other(view).component?.nativeScroll;
      if (target) source.shareMotion(target, this.both.horizontal);
    }
    return applied;
  }

  release() {
    for (const view of this.views) view.component?.nativeScroll?.linkedMotion?.dispose();
  }

  dispose() {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.visible.clear();
    this.subscriptions.dispose();
    this.release();
    for (const view of this.views) if (view.scrollLink === this) view.scrollLink = null;
    this.views = [];
    this.isEnabled = () => false;
  }
};
