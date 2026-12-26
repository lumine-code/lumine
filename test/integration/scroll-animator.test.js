const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("@lumine-code/event-kit");
const ScrollAnimator = require("../../src/scroll-animator");

const FRAME = 1000 / 60;

describe("ScrollAnimator", () => {
  describe("animation against a component", () => {
    let component, animator, rafCallbacks, canceledHandles, now;

    function buildMockComponent() {
      return {
        scrollTop: 0,
        scrollLeft: 0,
        maxScrollTop: 1000,
        maxScrollLeft: 500,
        scrollFrameUpdateCount: 0,
        element: { emitter: new Emitter() },
        getScrollTop() {
          return this.scrollTop;
        },
        getScrollLeft() {
          return this.scrollLeft;
        },
        getMaxScrollTop() {
          return this.maxScrollTop;
        },
        getMaxScrollLeft() {
          return this.maxScrollLeft;
        },
        // The component stores exact positions; rendered outputs quantize.
        setScrollTop(value) {
          value = Math.max(0, Math.min(this.maxScrollTop, value));
          if (value === this.scrollTop) return false;
          this.scrollTop = value;
          return true;
        },
        setScrollLeft(value) {
          value = Math.max(0, Math.min(this.maxScrollLeft, value));
          if (value === this.scrollLeft) return false;
          this.scrollLeft = value;
          return true;
        },
        updateScrollAnimationFrame() {
          this.scrollFrameUpdateCount++;
        },
      };
    }

    function tick(elapsed = FRAME) {
      now += elapsed;
      animator.step(now);
    }

    function onNextPublishedFrame(callback) {
      const publish = component.updateScrollAnimationFrame;
      component.updateScrollAnimationFrame = function (changes) {
        this.updateScrollAnimationFrame = publish;
        publish.call(this, changes);
        callback();
      };
    }

    function runUntilDone(maxFrames = 1000) {
      let frames = 0;
      while (animator.isAnimating() && frames < maxFrames) {
        tick();
        frames++;
      }
      assert.equal(animator.isAnimating(), false);
      return frames;
    }

    beforeEach(() => {
      now = 0;
      component = buildMockComponent();
      rafCallbacks = [];
      canceledHandles = [];
      animator = new ScrollAnimator(component, {
        requestAnimationFrame: (callback) => rafCallbacks.push(callback),
        cancelAnimationFrame: (handle) => canceledHandles.push(handle),
        now: () => now,
      });
    });

    it("uses its editor's window clock and frames and cancels in the original window after adoption", (t) => {
      const windows = [100, 10000].map((time) => ({
        callbacks: [],
        performance: { now: () => time },
        requestAnimationFrame(callback) {
          return this.callbacks.push(callback);
        },
        cancelAnimationFrame: t.mock.fn(),
      }));
      component.element.ownerDocument = { defaultView: windows[0] };
      animator = new ScrollAnimator(component);
      animator.scrollBy({ y: 100, duration: 120 });
      assert.equal(windows[0].callbacks.length, 1);
      windows[0].callbacks[0](100 + FRAME);
      assert.ok(component.scrollTop > 0);
      assert.ok(component.scrollTop < 100);
      component.element.ownerDocument = { defaultView: windows[1] };
      animator.cancel();
      assert.deepEqual(
        windows[0].cancelAnimationFrame.mock.calls.map((call) => call.arguments),
        [[2]],
      );
      assert.equal(windows[1].cancelAnimationFrame.mock.callCount(), 0);
      const initial = component.scrollTop;
      animator.scrollBy({ y: 100, duration: 120 });
      // An already dispatched callback can arrive after cancellation.
      windows[0].callbacks[1](100 + 2 * FRAME);
      assert.equal(windows[1].callbacks.length, 1);
      assert.equal(component.scrollTop, initial);
      windows[1].callbacks[0](10000 + FRAME);
      assert.ok(component.scrollTop > initial);
      assert.ok(component.scrollTop < initial + 100);
      animator.cancel();
    });

    it("leaves no scheduled frame when a start observer cancels the glide", () => {
      component.element.emitter.on("did-start-scroll-animation", () => animator.cancel());
      animator.scrollBy({ y: 100, duration: 120 });
      assert.equal(animator.isAnimating(), false);
      assert.deepEqual(rafCallbacks, []);
      assert.equal(animator.frameHandle, null);
    });

    it("stops a glide when its editor loses the window and resumes on the new clock", () => {
      component.element.ownerDocument = { defaultView: { closed: false } };
      animator.scrollBy({ y: 120, duration: 120 });
      component.element.ownerDocument = { defaultView: null };
      rafCallbacks[0](80);
      assert.equal(component.scrollTop, 0);
      assert.equal(animator.isAnimating(), false);
      assert.equal(animator.scrollBy({ y: 80, duration: 120 }), false);
      component.element.ownerDocument = { defaultView: { closed: false } };
      animator.scrollBy({ y: 40, duration: 120 });
      rafCallbacks[1](200);
      assert.equal(component.scrollTop, 40);
    });

    it("lets a scroll observer replace a glide without scheduling a second frame", () => {
      onNextPublishedFrame(() => {
        animator.cancel();
        animator.scrollBy({ y: 80, duration: 120 });
      });
      animator.scrollBy({ y: 100, duration: 120 });
      now = FRAME;
      rafCallbacks[0](now);
      assert.equal(rafCallbacks.length, 2);
      const position = component.scrollTop;
      rafCallbacks[0](now + 200);
      assert.equal(component.scrollTop, position);
      rafCallbacks[1](now + 200);
      assert.equal(component.scrollTop, position + 80);
      assert.equal(animator.isAnimating(), false);
    });

    it("publishes momentum accepted while notifying observers of the final frame", (t) => {
      const end = t.mock.fn();
      component.element.emitter.on("did-end-scroll-animation", end);
      onNextPublishedFrame(() => {
        assert.equal(animator.scrollBy({ x: 10, y: 50, momentum: true }), true);
      });
      animator.scrollBy({ y: 100, duration: 120 });
      now = 120;
      rafCallbacks[0](now);
      assert.equal(component.scrollTop, 100);
      assert.equal(component.scrollLeft, 0);
      assert.equal(end.mock.callCount(), 0);
      assert.equal(rafCallbacks.length, 2);
      rafCallbacks[1](now + FRAME);
      assert.equal(component.scrollTop, 150);
      assert.equal(component.scrollLeft, 10);
      assert.equal(end.mock.callCount(), 1);
    });

    it("retires the old frame before a finish observer retargets the glide", () => {
      onNextPublishedFrame(() => animator.scrollBy({ y: 50, duration: 120 }));
      animator.scrollBy({ y: 100, duration: 120 });
      animator.finish();
      assert.deepEqual(canceledHandles, [1]);
      assert.equal(rafCallbacks.length, 2);
      rafCallbacks[0](60);
      assert.equal(component.scrollTop, 100);
      assert.equal(rafCallbacks.length, 2);
      assert.equal(animator.frameHandle, 2);
      rafCallbacks[1](120);
      assert.equal(component.scrollTop, 150);
      assert.equal(animator.isAnimating(), false);
    });

    it("keeps a single frame when a start observer finishes and a scroll observer retargets", () => {
      component.element.emitter.once("did-start-scroll-animation", () => animator.finish());
      onNextPublishedFrame(() => animator.scrollBy({ y: 50, duration: 120 }));
      animator.scrollBy({ y: 100, duration: 120 });
      assert.equal(rafCallbacks.length, 1);
      rafCallbacks[0](120);
      assert.equal(component.scrollTop, 150);
      assert.equal(animator.isAnimating(), false);
    });

    it("glides to the requested position and lands exactly on target", () => {
      assert.equal(animator.scrollBy({ y: 100, duration: 120 }), true);
      assert.equal(animator.isAnimating(), true);
      assert.equal(component.scrollTop, 0);

      const frames = runUntilDone();
      assert.ok(frames > 1);
      assert.equal(component.scrollTop, 100);
      assert.equal(animator.targetScrollTop, 100);
      assert.ok(component.scrollFrameUpdateCount > 0);
    });

    it("approaches the target monotonically", () => {
      animator.scrollBy({ y: 200, duration: 120 });
      let previous = component.scrollTop;
      while (animator.isAnimating()) {
        tick();
        assert.ok(component.scrollTop >= previous);
        assert.ok(component.scrollTop <= 200);
        previous = component.scrollTop;
      }
      assert.equal(component.scrollTop, 200);
    });

    it("animates both axes simultaneously", () => {
      animator.scrollBy({ x: 60, y: 90, duration: 120 });
      runUntilDone();
      assert.equal(component.scrollLeft, 60);
      assert.equal(component.scrollTop, 90);
    });

    it("rejects requests that cannot scroll in the requested direction", () => {
      assert.equal(animator.scrollBy({ y: -10, duration: 120 }), false);
      assert.equal(animator.isAnimating(), false);

      component.scrollTop = component.maxScrollTop;
      assert.equal(animator.scrollBy({ y: 10, duration: 120 }), false);

      // Room on the other axis is enough to accept the request.
      assert.equal(animator.scrollBy({ x: 10, y: 10, duration: 120 }), true);
    });

    it("accumulates targets across requests while animating", () => {
      animator.scrollBy({ y: 100, duration: 120 });
      tick();
      assert.equal(animator.scrollBy({ y: 100, duration: 120 }), true);
      assert.equal(animator.targetScrollTop, 200);
      runUntilDone();
      assert.equal(component.scrollTop, 200);
    });

    it("keeps accepting requests at the edge while a glide is active", () => {
      animator.scrollBy({ y: component.maxScrollTop, duration: 120 });
      tick();
      assert.equal(animator.scrollBy({ y: 50, duration: 120 }), true);
      assert.equal(animator.targetScrollTop, component.maxScrollTop);
    });

    it("restarts from the current position when reset is true", () => {
      animator.scrollBy({ y: 400, duration: 120 });
      tick();
      const positionAtReset = component.scrollTop;
      animator.scrollBy({ y: 100, duration: 120, reset: true });
      assert.ok(Math.abs(animator.targetScrollTop - (positionAtReset + 100)) < 0.5 * 10 ** -6);
      runUntilDone();
      assert.equal(component.scrollTop, positionAtReset + 100);
    });

    it("re-clamps the target when the scrollable area shrinks mid-glide", () => {
      animator.scrollBy({ y: 800, duration: 120 });
      tick();
      component.maxScrollTop = 100;
      runUntilDone();
      assert.ok(component.scrollTop <= 100);
      assert.ok(animator.targetScrollTop <= 100);
    });

    it("supports absolute targets via scrollTo", () => {
      component.scrollTop = 300;
      assert.equal(animator.scrollTo({ top: 100, duration: 120 }), true);
      runUntilDone();
      assert.equal(component.scrollTop, 100);
    });

    it("stops without moving when cancelled and ignores further frames", () => {
      animator.scrollBy({ y: 300, duration: 120 });
      tick();
      const positionAtCancel = component.scrollTop;

      animator.cancel();
      assert.equal(animator.isAnimating(), false);
      assert.equal(component.scrollTop, positionAtCancel);
      assert.equal(animator.targetScrollTop, positionAtCancel);

      tick();
      assert.equal(component.scrollTop, positionAtCancel);
    });

    it("cancels the scheduled animation frame on cancel", () => {
      animator.scrollBy({ y: 300, duration: 120 });
      assert.equal(rafCallbacks.length, 1);
      animator.cancel();
      assert.equal(canceledHandles.length, 1);
    });

    it("finishes accepted motion before ending the lifecycle and cancels the queued frame", () => {
      const destinations = [];
      component.element.emitter.on("did-end-scroll-animation", () => {
        destinations.push([component.scrollTop, component.scrollLeft]);
      });
      animator.scrollBy({ x: 60.125, y: 300.25, duration: 120 });
      tick();
      const updates = component.scrollFrameUpdateCount;
      const requests = rafCallbacks.length;

      animator.finish();

      assert.equal(component.scrollTop, 300.25);
      assert.equal(component.scrollLeft, 60.125);
      assert.equal(component.scrollFrameUpdateCount, updates + 1);
      assert.equal(animator.isAnimating(), false);
      assert.equal(animator.frameHandle, null);
      assert.equal(canceledHandles.length, 1);
      assert.equal(rafCallbacks.length, requests);
      assert.deepEqual(destinations, [[300.25, 60.125]]);
      animator.finish();
      tick();
      assert.equal(destinations.length, 1);
      assert.equal(component.scrollFrameUpdateCount, updates + 1);
    });

    it("bounds the final destination when the scroll range shrinks before finishing", () => {
      animator.scrollBy({ x: 400, y: 900, duration: 120 });
      tick();
      component.maxScrollTop = 100;
      component.maxScrollLeft = 30;

      animator.finish();

      assert.equal(component.scrollTop, 100);
      assert.equal(component.scrollLeft, 30);
      assert.equal(animator.isAnimating(), false);
      assert.equal(animator.velocityX, 0);
      assert.equal(animator.velocityY, 0);
    });

    it("conserves fractional distance across same-direction requests", () => {
      const deltas = [0.125, 4.75, 9.0625, 0.03125, 32.5];
      for (const delta of deltas) {
        animator.scrollBy({ x: delta / 2, y: delta, duration: 120 });
        tick(FRAME / 2);
      }
      const total = deltas.reduce((sum, delta) => sum + delta, 0);
      runUntilDone();
      assert.equal(component.scrollTop, total);
      assert.equal(component.scrollLeft, total / 2);
    });

    it("preserves position and velocity when a same-direction pulse arrives", () => {
      animator.scrollBy({ x: 40, y: 100, duration: 120 });
      tick();
      const top = animator.virtualScrollTop;
      const left = animator.virtualScrollLeft;
      const velocityY = animator.velocityY;
      const velocityX = animator.velocityX;
      assert.ok(velocityY > 0);
      assert.ok(velocityX > 0);

      animator.scrollBy({ x: 20, y: 50, duration: 120 });
      assert.equal(animator.virtualScrollTop, top);
      assert.equal(animator.virtualScrollLeft, left);
      assert.equal(animator.velocityY, velocityY);
      assert.equal(animator.velocityX, velocityX);
      assert.equal(animator.targetScrollTop, 150);
      assert.equal(animator.targetScrollLeft, 60);
    });

    it("reverses promptly instead of completing the old direction first", () => {
      animator.scrollBy({ y: 400, duration: 120 });
      tick(50);
      const top = animator.virtualScrollTop;
      assert.ok(top > 10);
      animator.scrollBy({ y: -10, duration: 120 });
      assert.equal(animator.targetScrollTop, top - 10);
      assert.equal(animator.velocityY, 0);
      tick();
      assert.ok(component.scrollTop < top);
      runUntilDone();
      assert.equal(component.scrollTop, top - 10);
    });

    it("reverses only the affected axis", () => {
      animator.scrollBy({ x: 100, y: 200, duration: 120 });
      tick(50);
      const left = animator.virtualScrollLeft;
      const velocityY = animator.velocityY;
      animator.scrollBy({ x: -5, y: 20, duration: 120 });
      assert.equal(animator.targetScrollLeft, left - 5);
      assert.equal(animator.velocityX, 0);
      assert.equal(animator.targetScrollTop, 220);
      assert.equal(animator.velocityY, velocityY);
      runUntilDone();
      assert.equal(component.scrollLeft, left - 5);
      assert.equal(component.scrollTop, 220);
    });

    it("clears old velocity when restarting from the current position", () => {
      animator.scrollBy({ x: 100, y: 400, duration: 120 });
      tick();
      animator.scrollBy({ y: 100, duration: 120, reset: true });
      assert.equal(animator.velocityX, 0);
      assert.equal(animator.velocityY, 0);
    });

    it("clamps position and velocity when a reflow puts them past the end", () => {
      animator.scrollBy({ y: 800, duration: 120 });
      tick(50);
      assert.ok(component.scrollTop > 100);
      component.maxScrollTop = 100;
      tick();
      assert.equal(component.scrollTop, 100);
      assert.equal(animator.targetScrollTop, 100);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("preserves the absolute endpoint when scrollTo reverses a running glide", () => {
      component.scrollTop = 300;
      animator.scrollTo({ top: 450, duration: 120 });
      tick();
      animator.scrollTo({ top: 100, duration: 120 });
      assert.equal(animator.targetScrollTop, 100);
      assert.equal(animator.velocityY, 0);
      runUntilDone();
      assert.equal(component.scrollTop, 100);
    });

    it("does not overshoot a nearby absolute target while moving quickly", () => {
      animator.scrollBy({ y: 800, duration: 120 });
      tick(50);
      const target = component.scrollTop + 1;
      const velocityY = animator.velocityY;
      assert.ok(velocityY > 0);
      animator.scrollTo({ top: target, duration: 120 });
      assert.equal(animator.velocityY, velocityY);
      for (let frames = 0; animator.isAnimating() && frames < 1000; frames++) {
        tick();
        assert.ok(component.scrollTop <= target);
      }
      assert.equal(animator.isAnimating(), false);
      assert.equal(component.scrollTop, target);
      assert.equal(animator.velocityY, 0);
    });

    it("stops old velocity when the absolute destination is the current position", () => {
      animator.scrollBy({ y: 800, duration: 120 });
      tick(50);
      const top = component.scrollTop;
      assert.ok(animator.velocityY > 0);
      animator.scrollTo({ top, duration: 120 });
      assert.equal(animator.targetScrollTop, top);
      assert.equal(animator.velocityY, 0);
      tick();
      assert.equal(component.scrollTop, top);
      assert.equal(animator.isAnimating(), false);
    });

    it("clears both velocities on cancellation", () => {
      animator.scrollBy({ x: 60, y: 300, duration: 120 });
      tick();
      animator.cancel();
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.velocityX, 0);
    });

    it("lands exactly on small fractional endpoints after a long frame", () => {
      animator.scrollBy({ x: 0.0125, y: 0.02, duration: 120 });
      tick(1000);
      runUntilDone();
      assert.equal(component.scrollTop, 0.02);
      assert.equal(component.scrollLeft, 0.0125);
    });

    it("does not move when no time has elapsed", () => {
      animator.scrollBy({ y: 100, duration: 120 });
      tick(0);
      assert.equal(component.scrollTop, 0);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.isAnimating(), true);
    });

    it("skips interpolation for a zero duration", () => {
      component.scrollTop = 50;
      animator.scrollBy({ y: 25, duration: 0 });
      tick(0);
      assert.equal(component.scrollTop, 75);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("interprets small positive durations as milliseconds", () => {
      animator.scrollBy({ y: 60, duration: 2 });
      tick(0);
      assert.equal(component.scrollTop, 0);
      tick(1);
      assert.ok(component.scrollTop > 0);
      assert.ok(component.scrollTop < 60);
      assert.equal(animator.isAnimating(), true);
      tick(1);
      assert.equal(component.scrollTop, 60);
      assert.equal(animator.isAnimating(), false);
    });

    it("ignores negative elapsed time without reversing the trajectory", () => {
      animator.scrollBy({ y: 100, duration: 120 });
      tick();
      const top = component.scrollTop;
      const velocityY = animator.velocityY;
      animator.advance(-50);
      assert.equal(component.scrollTop, top);
      assert.equal(animator.velocityY, velocityY);
      runUntilDone();
      assert.equal(component.scrollTop, 100);
    });

    it("settles safely after a long pause", () => {
      animator.scrollBy({ x: 80, y: 300, duration: 120 });
      tick(5000);
      assert.equal(component.scrollTop, 300);
      assert.equal(component.scrollLeft, 80);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.velocityX, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("ends a small glide at a finite deadline with zero velocity", () => {
      animator.scrollBy({ x: 60, y: 90, duration: 120 });
      tick(119);
      assert.ok(component.scrollTop > 0);
      assert.ok(component.scrollTop < 90);
      assert.equal(animator.isAnimating(), true);
      tick(1);
      assert.equal(component.scrollTop, 90);
      assert.equal(component.scrollLeft, 60);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.velocityX, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("completes a large movement faster than a small movement", () => {
      const largeComponent = buildMockComponent();
      const large = new ScrollAnimator(largeComponent, {
        now: () => now,
        requestAnimationFrame: () => 0,
      });
      animator.scrollBy({ y: 120, duration: 120 });
      large.scrollBy({ y: 480, duration: 120 });
      tick(60);
      large.step(now);
      assert.equal(largeComponent.scrollTop, 480);
      assert.equal(large.velocityY, 0);
      assert.equal(large.isAnimating(), false);
      assert.ok(component.scrollTop > 0);
      assert.ok(component.scrollTop < 120);
      assert.equal(animator.isAnimating(), true);
      tick(60);
      assert.equal(component.scrollTop, 120);
      assert.equal(animator.isAnimating(), false);
    });

    it("does not postpone the endpoint for repeated requests clamped to the same edge", () => {
      animator.scrollBy({ y: component.maxScrollTop, duration: 120 });
      for (let i = 0; i < 9; i++) {
        tick(6);
        animator.scrollBy({ y: 100, duration: 120 });
      }
      tick(6);
      assert.equal(component.scrollTop, component.maxScrollTop);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("does not restart the curve when its absolute target stays the same", () => {
      animator.scrollTo({ top: 480, duration: 120 });
      tick(30);
      animator.scrollTo({ top: 480, duration: 120 });
      tick(30);
      assert.equal(component.scrollTop, 480);
      assert.equal(animator.velocityY, 0);
      assert.equal(animator.isAnimating(), false);
    });

    it("does not extend one axis when the other axis receives new input", () => {
      animator.scrollBy({ x: 480, duration: 120 });
      tick(30);
      animator.scrollBy({ y: 120, duration: 120 });
      tick(30);
      assert.equal(component.scrollLeft, 480);
      assert.equal(animator.velocityX, 0);
      assert.ok(component.scrollTop < 120);
      runUntilDone();
      assert.equal(component.scrollTop, 120);
    });

    it("retains the exact accumulated endpoint for very small fractional pulses", () => {
      const deltas = Array.from({ length: 40 }, (_, i) => [0.001, 0.0001, 0.0000001][i % 3]);
      for (const delta of deltas) {
        animator.scrollBy({ x: delta / 2, y: delta, duration: 120 });
        tick(2);
      }
      runUntilDone();
      const total = deltas.reduce((sum, delta) => sum + delta, 0);
      assert.equal(component.scrollTop, total);
      assert.equal(component.scrollLeft, total / 2);
    });

    it("responds within one 120 Hz interval and limits catch-up on a free-spinning wheel", () => {
      component.maxScrollTop = 5000;
      let previous = 0;
      for (let i = 0; i < 30; i++) {
        animator.scrollBy({ y: 50, duration: 120 });
        tick(1000 / 120);
        const distance = component.scrollTop - previous;
        if (i === 0) assert.ok(distance >= 1);
        assert.ok(distance > 0);
        assert.ok(distance < 55);
        previous = component.scrollTop;
      }
      runUntilDone();
      assert.equal(component.scrollTop, 1500);
    });

    it("uses actual elapsed time for the first frame at a high refresh rate", () => {
      now = 1000;
      animator.scrollBy({ y: 100, duration: 120 });
      tick(FRAME / 2);
      const top = component.scrollTop;
      const velocityY = animator.velocityY;
      const referenceComponent = buildMockComponent();
      const reference = new ScrollAnimator(referenceComponent, {
        now: () => 1000,
        requestAnimationFrame: () => 0,
      });
      reference.scrollBy({ y: 100, duration: 120 });
      reference.advance(FRAME / 2);
      assert.ok(top > 0);
      assert.ok(Math.abs(top - referenceComponent.scrollTop) < 0.5 * 10 ** -10);
      assert.ok(Math.abs(velocityY - reference.velocityY) < 0.5 * 10 ** -10);
    });

    it("gives a fresh pulse only its own elapsed time after a delayed frame", () => {
      const referenceComponent = buildMockComponent();
      const reference = new ScrollAnimator(referenceComponent, {
        now: () => now,
        requestAnimationFrame: () => 0,
      });
      animator.scrollBy({ y: 100, duration: 120 });
      reference.scrollBy({ y: 100, duration: 120 });
      tick();
      reference.advance(FRAME);
      now = 119;
      reference.advance(119 - FRAME);
      const positionBeforeRetarget = referenceComponent.scrollTop;
      animator.scrollBy({ y: 100, duration: 120, timestamp: 119 });
      reference.scrollBy({ y: 100, duration: 120, timestamp: 119 });
      assert.ok(Math.abs(animator.virtualScrollTop - positionBeforeRetarget) < 0.5 * 10 ** -8);
      assert.ok(animator.virtualScrollTop > component.scrollTop);
      animator.step(120);
      reference.advance(1);
      assert.ok(Math.abs(component.scrollTop - referenceComponent.scrollTop) < 0.5 * 10 ** -8);
      assert.ok(Math.abs(animator.velocityY - reference.velocityY) < 0.5 * 10 ** -8);
      assert.ok(component.scrollTop < 200);
      assert.equal(animator.isAnimating(), true);
      assert.equal(animator.targetScrollTop, 200);
    });

    it("batches input-time movement into the next frame even at the same timestamp", () => {
      animator.scrollBy({ y: 100, duration: 120 });
      tick();
      const top = component.scrollTop;
      const updates = component.scrollFrameUpdateCount;
      now = 50;
      animator.scrollBy({ y: 50, duration: 120, timestamp: now });
      assert.equal(component.scrollTop, top);
      assert.equal(component.scrollFrameUpdateCount, updates);
      assert.ok(animator.virtualScrollTop > top);
      animator.step(now);
      assert.equal(component.scrollTop, animator.virtualScrollTop);
      assert.equal(component.scrollFrameUpdateCount, updates + 1);
    });

    it("uses the injected clock when a request omits its timestamp", () => {
      const explicitComponent = buildMockComponent();
      const explicit = new ScrollAnimator(explicitComponent, {
        now: () => now,
        requestAnimationFrame: () => 0,
      });
      animator.scrollBy({ y: 100, duration: 120 });
      explicit.scrollBy({ y: 100, duration: 120 });
      tick();
      explicit.step(now);
      now = 90;
      animator.scrollBy({ y: 50, duration: 120 });
      explicit.scrollBy({ y: 50, duration: 120, timestamp: 90 });
      animator.step(100);
      explicit.step(100);
      assert.ok(Math.abs(component.scrollTop - explicitComponent.scrollTop) < 0.5 * 10 ** -10);
      assert.ok(Math.abs(animator.velocityY - explicit.velocityY) < 0.5 * 10 ** -10);
    });

    it("does not rewind its clock for stale request or frame timestamps", () => {
      const referenceComponent = buildMockComponent();
      const reference = new ScrollAnimator(referenceComponent, {
        now: () => now,
        requestAnimationFrame: () => 0,
      });
      animator.scrollBy({ y: 100, duration: 120, timestamp: 0 });
      reference.scrollBy({ y: 100, duration: 120, timestamp: 0 });
      tick(50);
      reference.step(50);
      const top = component.scrollTop;
      animator.step(30);
      assert.equal(component.scrollTop, top);
      animator.scrollBy({ y: 20, duration: 120, timestamp: 30 });
      reference.scrollBy({ y: 20, duration: 120, timestamp: 50 });
      animator.step(60);
      reference.step(60);
      assert.ok(Math.abs(component.scrollTop - referenceComponent.scrollTop) < 0.5 * 10 ** -10);
      assert.ok(Math.abs(animator.velocityY - reference.velocityY) < 0.5 * 10 ** -10);
      runUntilDone();
      assert.equal(component.scrollTop, 120);
    });

    describe("distance scaling", () => {
      function referenceAnimator(referenceComponent) {
        return new ScrollAnimator(referenceComponent, {
          now: () => now,
          requestAnimationFrame: () => 0,
        });
      }

      it("scales diagonal distance without changing the normal animation phase", () => {
        const reference = buildMockComponent();
        const normal = referenceAnimator(reference);
        animator.scrollBy({ x: 180, y: 450, distanceScale: 7.5, duration: 120 });
        normal.scrollBy({ x: 24, y: 60, duration: 120 });
        for (let frames = 0; animator.isAnimating() && frames < 1000; frames++) {
          tick();
          normal.step(now);
          assert.ok(Math.abs(component.scrollTop / 7.5 - reference.scrollTop) < 0.5 * 10 ** -9);
          assert.ok(Math.abs(component.scrollLeft / 7.5 - reference.scrollLeft) < 0.5 * 10 ** -9);
          assert.ok(Math.abs(animator.velocityY / 7.5 - normal.velocityY) < 0.5 * 10 ** -9);
          assert.ok(Math.abs(animator.velocityX / 7.5 - normal.velocityX) < 0.5 * 10 ** -9);
          assert.equal(animator.isAnimating(), normal.isAnimating());
        }
        assert.equal(component.scrollTop, 450);
        assert.equal(component.scrollLeft, 180);
        assert.equal(animator.isAnimating(), false);
      });

      it("retains the original timing debt when normal and Alt inputs are mixed", () => {
        const reference = buildMockComponent();
        const combined = referenceAnimator(reference);
        animator.scrollBy({ y: 60, duration: 120 });
        combined.scrollBy({ y: 60, duration: 120 });
        tick(30);
        combined.step(now);
        const velocityY = animator.velocityY;
        const remainingNormalDistance = animator.pendingY();
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        assert.ok(
          Math.abs(animator.curveY.timingDistance - (remainingNormalDistance + 60)) <
            0.5 * 10 ** -9,
        );
        assert.equal(animator.velocityY, velocityY);
        animator.scrollBy({ y: 60, duration: 120 });
        assert.equal(animator.velocityY, velocityY);

        // The simultaneous 450px Alt and 60px normal inputs carry 120px of
        // timing distance. Combining them must keep the earlier normal debt.
        combined.scrollBy({ y: 510, distanceScale: 4.25, duration: 120 });
        for (let frames = 0; animator.isAnimating() && frames < 1000; frames++) {
          tick();
          combined.step(now);
          assert.ok(Math.abs(component.scrollTop - reference.scrollTop) < 0.5 * 10 ** -8);
          assert.ok(Math.abs(animator.velocityY - combined.velocityY) < 0.5 * 10 ** -8);
        }
        assert.equal(component.scrollTop, 570);
        assert.equal(animator.isAnimating(), false);
      });

      it("drops the reversed axis's old timing debt", () => {
        component.scrollTop = 1000;
        component.maxScrollTop = 10000;
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const top = component.scrollTop;
        animator.scrollBy({ y: -30, distanceScale: 7.5, duration: 120 });
        assert.equal(animator.curveY.timingDistance, -4);
        assert.equal(animator.velocityY, 0);
        runUntilDone();
        assert.equal(component.scrollTop, top - 30);
      });

      it("keeps normal timing when a scaled destination is clamped by a reflow", () => {
        const reference = buildMockComponent();
        const normal = referenceAnimator(reference);
        component.maxScrollTop = 10000;
        animator.scrollBy({ y: 3600, distanceScale: 7.5, duration: 120 });
        normal.scrollBy({ y: 480, duration: 120 });
        tick(20);
        normal.step(now);
        component.maxScrollTop = 1800;
        reference.maxScrollTop = 240;
        for (let frames = 0; animator.isAnimating() && frames < 1000; frames++) {
          tick();
          normal.step(now);
          assert.ok(Math.abs(component.scrollTop / 7.5 - reference.scrollTop) < 0.5 * 10 ** -8);
          assert.ok(Math.abs(animator.velocityY / 7.5 - normal.velocityY) < 0.5 * 10 ** -8);
          assert.equal(animator.isAnimating(), normal.isAnimating());
        }
        assert.equal(component.scrollTop, 1800);
        assert.equal(animator.isAnimating(), false);
      });

      it("retains timing metadata and the deadline when momentum translates a scaled glide", () => {
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const curve = animator.curveY;
        const timingDistance = curve.timingDistance;
        const velocityY = animator.velocityY;
        const deadline = now + curve.duration - curve.elapsed;
        animator.scrollBy({ y: 75, distanceScale: 7.5, momentum: true });
        assert.equal(animator.curveY, curve);
        assert.equal(curve.timingDistance, timingDistance);
        assert.equal(animator.velocityY, velocityY);
        assert.equal(now + curve.duration - curve.elapsed, deadline);
        runUntilDone();
        assert.equal(component.scrollTop, 525);
      });

      it("uses the new input's scale when resetting an existing glide", () => {
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const top = component.scrollTop;
        animator.scrollBy({ y: 60, duration: 120, reset: true });
        assert.ok(Math.abs(animator.curveY.timingDistance - 60) < 0.5 * 10 ** -9);
        assert.equal(animator.velocityY, 0);
        runUntilDone();
        assert.equal(component.scrollTop, top + 60);
      });

      it("uses the actual distance for a changed absolute destination", () => {
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const top = component.scrollTop;
        animator.scrollTo({ top: 480, duration: 120 });
        assert.equal(animator.curveY.timingDistance, 480 - top);
        runUntilDone();
        assert.equal(component.scrollTop, 480);
      });

      it("does not reinterpret an unchanged absolute destination", () => {
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const curve = animator.curveY;
        const timingDistance = curve.timingDistance;
        animator.scrollTo({ top: 450, duration: 120 });
        assert.equal(animator.curveY, curve);
        assert.equal(curve.timingDistance, timingDistance);
        tick(90);
        assert.equal(component.scrollTop, 450);
        assert.equal(animator.isAnimating(), false);
      });

      it("preserves scaled timing debt when only absolute duration changes on an axis", () => {
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const velocityY = animator.velocityY;
        animator.scrollTo({ left: 100, duration: 300 });
        assert.equal(animator.targetScrollTop, 450);
        assert.ok(
          Math.abs(animator.curveY.timingDistance - animator.pendingY() / 7.5) < 0.5 * 10 ** -9,
        );
        assert.equal(animator.velocityY, velocityY);
        tick(10);
        const nextVelocityY = animator.velocityY;
        animator.scrollTo({ top: 450, duration: 120 });
        assert.ok(
          Math.abs(animator.curveY.timingDistance - animator.pendingY() / 7.5) < 0.5 * 10 ** -9,
        );
        assert.equal(animator.velocityY, nextVelocityY);
        runUntilDone();
        assert.equal(component.scrollTop, 450);
        assert.equal(component.scrollLeft, 100);
      });

      it("does not extend the other axis when input changes distance scale", () => {
        animator.scrollBy({ x: 480, duration: 120 });
        tick(30);
        const curveX = animator.curveX;
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        assert.equal(animator.curveX, curveX);
        tick(30);
        assert.equal(component.scrollLeft, 480);
        assert.equal(animator.velocityX, 0);
        assert.ok(component.scrollTop < 450);
        runUntilDone();
        assert.equal(component.scrollTop, 450);
      });

      it("keeps a clamped request from replacing a scaled curve or postponing its endpoint", () => {
        component.maxScrollTop = 450;
        animator.scrollBy({ y: 450, distanceScale: 7.5, duration: 120 });
        tick(30);
        const curve = animator.curveY;
        const timingDistance = curve.timingDistance;
        animator.scrollBy({ y: 60, duration: 120 });
        assert.equal(animator.curveY, curve);
        assert.equal(curve.timingDistance, timingDistance);
        tick(90);
        assert.equal(component.scrollTop, 450);
        assert.equal(animator.isAnimating(), false);
      });

      it("retains exact fractional totals for scaled input", () => {
        const deltas = [0.125, 4.75, 9.0625, 0.03125, 32.5];
        for (const delta of deltas) {
          animator.scrollBy({
            x: (delta * 7.5) / 2,
            y: delta * 7.5,
            distanceScale: 7.5,
            duration: 120,
          });
          tick(FRAME / 2);
        }
        runUntilDone();
        const total = deltas.reduce((sum, delta) => sum + delta * 7.5, 0);
        assert.equal(component.scrollTop, total);
        assert.equal(component.scrollLeft, total / 2);
      });

      it("treats invalid distance scales as normal input", () => {
        for (const distanceScale of [0, -1, NaN, Infinity]) {
          component.scrollTop = 0;
          animator.scrollBy({ y: 60, distanceScale, duration: 120 });
          assert.equal(animator.curveY.timingDistance, 60);
          tick(119);
          assert.ok(component.scrollTop < 60);
          tick(1);
          assert.equal(component.scrollTop, 60);
          assert.equal(animator.isAnimating(), false);
        }
      });
    });

    describe("system momentum", () => {
      it("batches fractional idle momentum into one frame without an easing curve", () => {
        assert.equal(
          animator.scrollBy({ x: 5.125, y: 10.25, duration: 120, momentum: true }),
          true,
        );
        assert.equal(animator.scrollBy({ x: 0.375, y: 3.75, duration: 120, momentum: true }), true);
        assert.equal(component.scrollLeft, 0);
        assert.equal(component.scrollTop, 0);
        assert.equal(animator.pendingX(), 0);
        assert.equal(animator.pendingY(), 0);
        assert.equal(animator.curveX, null);
        assert.equal(animator.curveY, null);
        assert.equal(rafCallbacks.length, 1);

        tick(1000 / 120);

        assert.equal(component.scrollLeft, 5.5);
        assert.equal(component.scrollTop, 14);
        assert.equal(component.scrollFrameUpdateCount, 1);
        assert.equal(animator.isAnimating(), false);
        assert.equal(rafCallbacks.length, 1);
      });

      it("retains the wheel deadline and endpoint without a transition jump", () => {
        const frame = 1000 / 120;
        let previousStep = 0;
        for (let input = 0; input < 12; input++) {
          animator.scrollBy({ y: 9.6, duration: 120, timestamp: now });
          const previousPosition = component.scrollTop;
          tick(frame);
          previousStep = component.scrollTop - previousPosition;
        }
        const position = component.scrollTop;
        const pending = animator.pendingY();
        const curve = animator.curveY;
        const deadline = now + curve.duration - curve.elapsed;
        const endpoint = animator.targetScrollTop + 9.6;
        const velocity = animator.velocityY;

        animator.scrollBy({ y: 9.6, duration: 120, momentum: true, timestamp: now });

        assert.equal(component.scrollTop, position);
        assert.ok(Math.abs(animator.pendingY() - pending) < 0.5 * 10 ** -10);
        assert.equal(animator.velocityY, velocity);
        assert.equal(animator.curveY, curve);
        assert.equal(now + curve.duration - curve.elapsed, deadline);
        tick(frame);
        assert.ok(component.scrollTop - position < previousStep * 3);
        assert.ok(component.scrollTop < endpoint);
        runUntilDone();
        assert.equal(component.scrollTop, endpoint);
        assert.ok(now < deadline + FRAME);
      });

      it("does not flush or retarget the other axis for horizontal-only momentum", () => {
        const reference = buildMockComponent();
        const referenceAnimator = new ScrollAnimator(reference, {
          now: () => now,
          requestAnimationFrame: () => 0,
        });
        animator.scrollBy({ x: 40, y: 100, duration: 120 });
        referenceAnimator.scrollBy({ x: 40, y: 100, duration: 120 });
        tick();
        referenceAnimator.step(now);
        const curveY = animator.curveY;
        const deadline = now + curveY.duration - curveY.elapsed;

        animator.scrollBy({ x: 4, duration: 300, momentum: true, timestamp: now });

        assert.equal(animator.duration, 120);
        assert.equal(animator.curveY, curveY);
        assert.equal(now + curveY.duration - curveY.elapsed, deadline);
        tick();
        referenceAnimator.step(now);
        assert.equal(component.scrollTop, reference.scrollTop);
        assert.ok(Math.abs(component.scrollLeft - (reference.scrollLeft + 4)) < 0.5 * 10 ** -10);
        runUntilDone();
        assert.equal(component.scrollTop, 100);
        assert.equal(component.scrollLeft, 44);
      });

      it("accepts edge momentum until the existing glide reaches its original deadline", () => {
        animator.scrollBy({ y: component.maxScrollTop, duration: 120 });
        tick();
        const curve = animator.curveY;
        const deadline = now + curve.duration - curve.elapsed;
        const virtualPosition = animator.virtualScrollTop;

        assert.equal(animator.scrollBy({ y: 50, momentum: true, timestamp: now }), true);
        assert.equal(animator.curveY, curve);
        assert.equal(animator.virtualScrollTop, virtualPosition);
        assert.equal(now + curve.duration - curve.elapsed, deadline);
        tick();
        assert.ok(component.scrollTop < component.maxScrollTop);
        runUntilDone();
        assert.equal(component.scrollTop, component.maxScrollTop);
        assert.equal(animator.scrollBy({ y: 50, momentum: true }), false);
        assert.equal(animator.isAnimating(), false);
      });

      it("translates a glide by only the accepted part of a bounded momentum delta", () => {
        component.scrollTop = 800;
        animator.scrollBy({ y: 100, duration: 120 });
        tick();
        const position = animator.virtualScrollTop;
        const curve = animator.curveY;
        const origin = curve.position;
        const deadline = now + curve.duration - curve.elapsed;

        animator.scrollBy({ y: 200, momentum: true, timestamp: now });

        assert.equal(animator.targetScrollTop, 1000);
        assert.equal(animator.virtualScrollTop, position + 100);
        assert.equal(curve.position, origin + 100);
        assert.equal(curve.distance, 100);
        assert.equal(now + curve.duration - curve.elapsed, deadline);
        runUntilDone();
        assert.equal(component.scrollTop, 1000);
      });

      it("cancels only the reversed axis's old glide before applying its momentum delta", () => {
        animator.scrollBy({ x: 100, y: 200, duration: 120 });
        tick();
        const positionX = component.scrollLeft;
        const curveY = animator.curveY;
        const deadlineY = now + curveY.duration - curveY.elapsed;

        animator.scrollBy({ x: -2, momentum: true, timestamp: now });

        assert.equal(animator.curveX, null);
        assert.equal(animator.velocityX, 0);
        assert.equal(animator.targetScrollLeft, positionX - 2);
        assert.equal(animator.curveY, curveY);
        assert.equal(now + curveY.duration - curveY.elapsed, deadlineY);
        tick();
        assert.equal(component.scrollLeft, positionX - 2);
        assert.ok(component.scrollTop > 0);
        runUntilDone();
        assert.equal(component.scrollLeft, positionX - 2);
        assert.equal(component.scrollTop, 200);
      });

      it("bounds reversal and an extent shrink before publishing momentum", () => {
        animator.scrollBy({ x: 400, y: 800, duration: 120 });
        tick();
        component.maxScrollTop = 70;
        component.maxScrollLeft = 20;

        animator.scrollBy({ x: -100, y: 20, momentum: true, timestamp: now });
        tick();
        assert.equal(component.scrollLeft, 0);
        assert.ok(component.scrollTop <= 70);
        assert.equal(animator.targetScrollTop, 70);
        runUntilDone();
        assert.equal(component.scrollTop, 70);
        assert.equal(component.scrollLeft, 0);
      });

      it("can cancel unpublished momentum or finish it together with a remaining wheel glide", (t) => {
        animator.scrollBy({ x: 4, y: 10, momentum: true });
        animator.cancel();
        tick();
        assert.equal(component.scrollLeft, 0);
        assert.equal(component.scrollTop, 0);
        assert.equal(animator.isAnimating(), false);
        assert.equal(canceledHandles.length, 1);

        animator.scrollBy({ y: 100, duration: 120 });
        tick();
        animator.scrollBy({ x: 4, y: 25, momentum: true, timestamp: now });
        const end = t.mock.fn();
        component.element.emitter.on("did-end-scroll-animation", end);
        animator.finish();
        assert.equal(component.scrollLeft, 4);
        assert.equal(component.scrollTop, 125);
        assert.equal(animator.isAnimating(), false);
        assert.equal(end.mock.callCount(), 1);
        tick();
        assert.equal(end.mock.callCount(), 1);
      });
    });

    describe("continuous wheel input", () => {
      function runTrain(events, fps = 60, distanceScale = 1) {
        let time = 0;
        const trainComponent = buildMockComponent();
        trainComponent.maxScrollTop = 100000;
        const trainAnimator = new ScrollAnimator(trainComponent, {
          now: () => time,
          requestAnimationFrame: () => 0,
        });
        const positions = [0];
        const velocities = [0];
        const lifecycle = { started: 0, ended: 0 };
        trainComponent.element.emitter.on("did-start-scroll-animation", () => lifecycle.started++);
        trainComponent.element.emitter.on("did-end-scroll-animation", () => lifecycle.ended++);
        let eventIndex = 0;
        const duration = events[events.length - 1].time + 1000;
        for (let frame = 1; (frame * 1000) / fps <= duration; frame++) {
          const timestamp = (frame * 1000) / fps;
          while (eventIndex < events.length && events[eventIndex].time <= timestamp) {
            const event = events[eventIndex++];
            time = event.time;
            trainAnimator.scrollBy({
              y: event.delta * distanceScale,
              distanceScale,
              duration: 120,
              momentum: event.momentum,
              timestamp: time,
            });
          }
          time = timestamp;
          trainAnimator.step(timestamp);
          positions.push(trainComponent.scrollTop);
          velocities.push(trainAnimator.velocityY);
        }
        for (let frames = 0; trainAnimator.isAnimating() && frames < 1000; frames++) {
          time += FRAME;
          trainAnimator.step(time);
        }
        assert.equal(trainAnimator.isAnimating(), false);
        return { component: trainComponent, positions, velocities, lifecycle };
      }

      it("keeps Alt timing and lifecycles equal to normal input across wheel sequences", () => {
        const sequences = [
          [{ time: 0, delta: 60 }],
          Array.from({ length: 8 }, (_, i) => ({ time: i * 17, delta: 60 })),
          [0, 16, 33, 52, 74, 100, 132, 171, 218, 276, 345, 428, 528, 648, 790, 955].map(
            (time) => ({ time, delta: 60 }),
          ),
          Array.from({ length: 40 }, (_, i) => ({ time: i * 17, delta: 60 * Math.pow(0.92, i) })),
          [
            { time: 0, delta: 60 },
            { time: 30, delta: 10, momentum: true },
            { time: 40, delta: 60 },
          ],
        ];
        for (const events of sequences) {
          const normal = runTrain(events);
          const scaled = runTrain(events, 60, 7.5);
          assert.equal(scaled.positions.length, normal.positions.length);
          for (let frame = 0; frame < normal.positions.length; frame++) {
            assert.ok(
              Math.abs(scaled.positions[frame] / 7.5 - normal.positions[frame]) < 0.5 * 10 ** -7,
            );
            assert.ok(
              Math.abs(scaled.velocities[frame] / 7.5 - normal.velocities[frame]) < 0.5 * 10 ** -7,
            );
          }
          assert.deepEqual(scaled.lifecycle, normal.lifecycle);
          assert.ok(
            Math.abs(scaled.component.scrollTop / 7.5 - normal.component.scrollTop) <
              0.5 * 10 ** -8,
          );
        }
      });

      it("preserves distance and forward motion as fixed pulses become farther apart", () => {
        const times = [0, 16, 33, 52, 74, 100, 132, 171, 218, 276, 345, 428, 528, 648, 790, 955];
        const events = times.map((time) => ({ time, delta: 48 }));
        const result = runTrain(events);
        for (let i = 1; i < result.positions.length; i++) {
          assert.ok(result.positions[i] >= result.positions[i - 1]);
        }
        assert.equal(result.component.scrollTop, events.length * 48);
      });

      it("preserves distance and forward motion as pulse amplitudes decline", () => {
        const events = Array.from({ length: 80 }, (_, i) => ({
          time: i * 12.5,
          delta: 48 * Math.pow(0.96, i),
        }));
        const result = runTrain(events);
        for (let i = 1; i < result.positions.length; i++) {
          assert.ok(result.positions[i] >= result.positions[i - 1]);
        }
        assert.ok(
          Math.abs(
            result.component.scrollTop - events.reduce((sum, event) => sum + event.delta, 0),
          ) <
            0.5 * 10 ** -8,
        );
      });

      it("keeps a timestamped pulse train consistent at 60, 120 and 144 Hz", () => {
        const events = [0, 11, 35, 73, 124, 189, 270, 366, 478].map((time, i) => ({
          time,
          delta: 50 - i * 4.5,
        }));
        const rates = [60, 120, 144];
        const results = rates.map((fps) => runTrain(events, fps));
        const at500ms = results.map((result, index) => result.positions[rates[index] / 2]);
        assert.ok(Math.abs(at500ms[0] - at500ms[1]) < 0.5 * 10 ** -7);
        assert.ok(Math.abs(at500ms[0] - at500ms[2]) < 0.5 * 10 ** -7);
        const total = events.reduce((sum, event) => sum + event.delta, 0);
        for (const result of results) assert.equal(result.component.scrollTop, total);
      });
    });

    describe("events", () => {
      let started, ended;

      beforeEach(() => {
        started = 0;
        ended = 0;
        component.element.emitter.on("did-start-scroll-animation", () => started++);
        component.element.emitter.on("did-end-scroll-animation", () => ended++);
      });

      it("emits start and end exactly once per glide", () => {
        animator.scrollBy({ y: 100, duration: 120 });
        assert.equal(started, 1);
        assert.equal(ended, 0);

        // Additional requests during the glide don't re-emit start.
        animator.scrollBy({ y: 50, duration: 120 });
        assert.equal(started, 1);

        runUntilDone();
        assert.equal(ended, 1);
      });

      it("keeps one animation lifecycle throughout an extended wheel train", () => {
        for (let i = 0; i < 20; i++) {
          animator.scrollBy({ y: 20, duration: 120 });
          tick(25);
        }
        assert.equal(started, 1);
        assert.equal(ended, 0);
        runUntilDone();
        assert.equal(ended, 1);
      });

      it("keeps the same animation lifecycle when changing direction", () => {
        animator.scrollBy({ y: 100, duration: 120 });
        tick();
        animator.scrollBy({ y: -5, duration: 120 });
        assert.equal(started, 1);
        assert.equal(ended, 0);
        runUntilDone();
        assert.equal(ended, 1);
      });

      it("emits end when cancelled mid-glide, and not when already idle", () => {
        animator.scrollBy({ y: 100, duration: 120 });
        animator.cancel();
        assert.equal(ended, 1);
        animator.cancel();
        assert.equal(ended, 1);
      });
    });
  });
});
