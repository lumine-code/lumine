"use strict";

// A ScrollTimeline reports a fraction of the source's physical track.
// Both panes must turn that fraction into the same logical pixel, even
// with different wheel gains, mounted row reserves and render origins.
module.exports = class LinkedMotion {
  constructor(source, target, horizontal) {
    this.source = source;
    this.target = target;
    this.horizontal = horizontal;
    source.linkedMotion = target.linkedMotion = this;
    // Blink delivers scroll and scrollend together for an instantaneous
    // precision pulse. Its offsets have already been rendered. Only arm
    // compositor layers if the motion survives to the first paint.
    const start = () => {
      this.frame = null;
      if (source.linkedMotion !== this || !source.active) return;
      this.live = true;
      this.refresh();
    };
    if (source.hasNativeInput() && source.atWheelTarget())
      this.frame = source.window.requestAnimationFrame(start);
    else start();
  }

  refresh() {
    const { source, target } = this;
    if (source.direct || target.direct || source.scale !== target.scale) return this.dispose();
    if (source.verticalActive) {
      if (!source.maximum || !target.maximum) return this.dispose();
      // Do not show an unmounted row on either side while JavaScript is
      // busy. At a real document edge only the shorter pane stops.
      const start = Math.max(source.start, target.start);
      const end = target.end === target.maximum ? source.end : Math.min(source.end, target.end);
      if (end <= start || target.maximum < start) return this.dispose();
      source.shareBand(source, start, end);
      target.shareBand(source, start, Math.min(end, target.maximum));
    }
    if (this.horizontal && source.horizontalMotion) target.updateHorizontalMotion(source);
  }

  releaseLayers() {
    const { source, target } = this;
    if (this.frame != null) source.window.cancelAnimationFrame(this.frame);
    this.frame = null;
    if (!this.live) return;
    this.live = false;
    source.sharedBand = target.sharedBand = null;
    if (source.view.nativeScroll === source && source.verticalActive) source.applyLayers();
    target.stopHorizontalMotion();
    if (target.view.nativeScroll !== target) return;
    if (source.lastPaintedTop?.logical === target.view.getScrollTop())
      target.lastPaintedTop = source.lastPaintedTop;
    if (this.horizontal && source.lastPaintedLeft?.logical === target.view.getScrollLeft())
      target.lastPaintedLeft = source.lastPaintedLeft;
    target.applyLayers();
    target.view.updateContentScrollTransform();
  }

  takeOver(controller, horizontal, incoming) {
    if (horizontal && !this.horizontal) return;
    this.dispose(incoming);
    // Grabbing the other pane or reversing there must also cancel the
    // original compositor gesture. A late step could otherwise lead again.
    if (controller !== this.target || !this.source.hasNativeInput()) return;
    if (horizontal == null) this.source.interruptWheel();
    else this.source.overrideAxis(horizontal);
  }

  dispose(incoming) {
    const { source, target } = this;
    if (source.linkedMotion !== this) return;
    source.linkedMotion = target.linkedMotion = null;
    this.releaseLayers();
    if (target.view.nativeScroll !== target) return;
    // The secondary port stayed stationary while its layers followed the
    // primary timeline. Rebase once, leaving an incoming native axis alone.
    const y = this.deferredTop && incoming?.top == null;
    const x = this.deferredLeft && incoming?.left == null;
    if (
      (y || x) &&
      target.view.visible &&
      target.view.attached &&
      !target.view.props.model.isDestroyed()
    ) {
      target.writePosition(y, x);
      // The pending sample predates the independent axis's write. Do not
      // restore its old physical baseline when committing the takeover.
      if (incoming && y) incoming.y = target.nativeTop;
      if (incoming && x) incoming.x = target.nativeLeft;
    }
  }
};
