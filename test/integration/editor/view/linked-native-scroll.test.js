"use strict";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const TextEditor = require("../../../../src/editor/text-editor");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");

const frame = () => new Promise(requestAnimationFrame);

function mount(t, gain = 1, rows = 1500, width = 320, options = {}) {
  const editor = new TextEditor({
    autoHeight: false,
    autoWidth: false,
    softWrapped: false,
    scrollPastEnd: false,
    wheelScrollMultiplier: gain,
    ...options,
  });
  editor.setText(Array.from({ length: rows }, (_, i) => "word ".repeat(24) + i).join("\n"));
  const element = editor.getElement();
  element.style.cssText = "height:280px;font-size:16px;line-height:20px;width:" + width + "px";
  const host = document.createElement("div");
  host.className = "item-views";
  host.appendChild(element);
  globalThis.attachToDOM(host);
  t.after(() => {
    editor.destroy();
    host.remove();
  });
  element.setUpdatedSynchronously(false);
  const component = element.getComponent();
  component.updateSync();
  const native = component.nativeScroll;
  assert.equal(!!native, options.nativeScrolling !== false);
  return { editor, element, component, native, port: native?.port };
}

function scroll({ port }, top, left) {
  if (top != null) port.scrollTop = top;
  if (left != null) port.scrollLeft = left;
  port.dispatchEvent(new Event("scroll"));
}

function hold(t, { port }, name) {
  const stop = (event) => event.stopImmediatePropagation();
  port.addEventListener(name, stop, true);
  const release = () => port.removeEventListener(name, stop, true);
  t.after(release);
  return release;
}

function relative(side, row, number = false) {
  const node = number
    ? side.element.querySelector('.line-number[data-screen-row="' + row + '"]')
    : side.component.lineComponentForRow(row)?.element;
  assert.ok(node?.isConnected, "mounted row " + row);
  const rect = node.getBoundingClientRect();
  const origin = side.port.getBoundingClientRect();
  return { top: rect.top - origin.top, left: rect.left - origin.left };
}

describe("linked Chromium scroll timelines", () => {
  beforeEach((t) => enableScrollMotion(t));
  it("moves both panes, gutters, thumbs and extra bands while a scroll notification is held", async (t) => {
    const a = mount(t, 0.5),
      b = mount(t, 1, 1600);
    const link = a.element.linkScroll(b.element);
    const time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    hold(t, a, "scrollend");
    scroll(a, 12);
    assert.equal(b.element.getScrollTop(), 6);
    const timeline = a.native.timeline;
    const external = document.createElement("div");
    globalThis.attachToDOM(external);
    const layer = b.element.bindVerticalScrollLayer(external);
    t.after(() => layer.dispose());
    for (const node of [...a.native.bands, ...b.native.bands, external]) {
      assert.ok(node.getAnimations()[0]?.timeline === timeline, "same block timeline");
    }
    assert.ok(
      b.component.refs.verticalScrollbar.scrollbar.motion?.timeline === timeline,
      "linked thumb",
    );
    assert.equal(b.element.getVerticalScrollLayerLayout().animated, true);
    const release = hold(t, a, "scroll");
    a.port.scrollTop = 112;
    await frame();
    await frame();
    assert.equal(a.element.getScrollTop(), 6);
    assert.equal(b.element.getScrollTop(), 6);
    for (const side of [a, b]) {
      for (const number of [false, true]) assert.equal(relative(side, 6, number).top, 64);
    }
    assert.equal(new DOMMatrix(getComputedStyle(external).transform).m42, -56);
    a.port.scrollTop = 12000;
    await frame();
    await frame();
    assert.equal(relative(a, 9).top, relative(b, 9).top, "same compositor limit");
    release();
    a.port.dispatchEvent(new Event("scroll"));
    await frame();
    await frame();
    for (const side of [a, b]) {
      assert.equal(side.element.getScrollTop(), 6000);
      assert.equal(relative(side, 302).top, 40);
    }
    link.dispose();
    assert.equal(b.element.getVerticalScrollLayerLayout().animated, false);
    assert.equal(b.native.bands[0].getAnimations().length, 0);
    assert.equal(external.getAnimations().length, 0);
    assert.equal(b.component.refs.verticalScrollbar.scrollbar.motion, null);
    assert.equal(a.native.bands[0].getAnimations().length, 1);
    a.native.onEnd();
    assert.equal(a.native.bands[0].getAnimations().length, 0);
  });

  it("suspends native and explicit synchronization while a comparison realigns", (t) => {
    const a = mount(t),
      b = mount(t);
    let enabled = true;
    const link = a.element.linkScroll(b.element, { isEnabled: () => enabled });
    hold(t, a, "scrollend");
    scroll(a, 40);
    assert.ok(a.native.linkedMotion);
    enabled = false;
    scroll(a, 80, 20);
    link.syncFrom(a.element);
    assert.ok(!a.native.linkedMotion);
    assert.equal(b.element.getScrollTop(), 40);
    assert.equal(b.element.getScrollLeft(), 0);
    enabled = true;
    link.syncFrom(a.element);
    assert.equal(b.element.getScrollTop(), 80);
    assert.equal(b.element.getScrollLeft(), 20);
    link.dispose();
  });

  it("renders a diagonal sample once and limits X to the shorter track", async (t) => {
    const a = mount(t, 1),
      b = mount(t, 0.5, 1500, 500);
    const link = a.element.linkScroll(b.element);
    hold(t, a, "scrollend");
    const time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    const frames = [];
    b.element.onDidLayoutVisibleLines((frame) => frames.push([frame.scrollTop, frame.scrollLeft]));
    scroll(a, 17, 42);
    assert.deepEqual(frames, [[17, 42]]);
    assert.ok(a.native.horizontalMotion && b.native.horizontalMotion);
    assert.ok(
      a.native.horizontalMotion.animation.timeline === b.native.horizontalMotion.animation.timeline,
      "same inline timeline",
    );
    const release = hold(t, a, "scroll");
    await frame();
    await frame();
    const old = relative(b, 3);
    a.port.scrollLeft = 98;
    await frame();
    await frame();
    assert.equal(relative(b, 3).left, old.left - 56);
    assert.equal(b.element.getScrollLeft(), 42);
    release();
    scroll(a, 42, a.port.scrollWidth);
    assert.equal(b.element.getScrollLeft(), b.component.getMaxScrollLeft());
    assert.ok(a.element.getScrollLeft() > b.element.getScrollLeft());
    a.native.onEnd();
    assert.equal(b.native.horizontalMotion, null);
    link.dispose();
  });

  it("rebases the follower once after a burst and ignores a late scroll event", async (t) => {
    const a = mount(t),
      b = mount(t, 0.5);
    a.element.linkScroll(b.element, { horizontal: false });
    const write = t.mock.method(b.port, "scrollTo");
    b.element.setScrollLeft(35);
    b.component.updateSync();
    write.mock.resetCalls();
    hold(t, a, "scrollend");
    a.native.rememberWheel(0, 120, false);
    for (const y of [10, 33, 45, 73, 54]) {
      scroll(a, y);
      assert.equal(b.element.getScrollTop(), y);
      assert.equal(b.element.getScrollLeft(), 35);
    }
    assert.ok(write.mock.callCount() <= 1, "no intermediate physical writes");
    assert.ok(!b.native.horizontalMotion);
    await conditionPromise(
      () => !a.native.active && !a.native.linkedMotion,
      "both panes to settle on idle",
    );
    assert.equal(b.port.scrollTop, 108);
    assert.equal(write.mock.callCount(), 2);
    b.port.dispatchEvent(new Event("scroll"));
    assert.equal(a.element.getScrollTop(), 54);
    assert.equal(b.native.bands[0].getAnimations().length, 0);
  });

  for (const delta of [80, -80]) {
    it(`keeps a wheel delta of ${delta} when crossing an unfinished linked glide`, (t) => {
      const a = mount(t),
        b = mount(t);
      const link = a.element.linkScroll(b.element);
      for (const { component } of [a, b]) {
        component.scrollAnimator.raf = () => 1;
        component.scrollAnimator.caf = () => {};
      }
      a.element.setScrollTop(500);
      a.component.updateSync();
      a.component.applyWheelScroll(0, 300, 0);
      a.component.scrollAnimator.advance(16);
      const turn = a.element.getScrollTop();
      assert.ok(turn > 500 && turn < 800);
      b.component.applyWheelScroll(0, delta, 16);
      // The old side has the earlier queued callback.
      a.component.scrollAnimator.advance(8);
      a.component.scrollAnimator.finish();
      b.component.scrollAnimator.finish();
      const expected = (delta > 0 ? 800 : turn) + delta;
      assert.equal(a.element.getScrollTop(), expected);
      assert.equal(b.element.getScrollTop(), expected);
      link.dispose();
    });
  }

  for (const end of ["finish", "cancel"]) {
    it(`rebases a linked wheel takeover once before ${end} listeners run`, (t) => {
      const a = mount(t, 0.5),
        b = mount(t);
      const link = a.element.linkScroll(b.element);
      const animator = a.component.scrollAnimator;
      animator.raf = () => 1;
      animator.caf = () => {};
      const write = t.mock.method(a.port, "scrollTo");
      let atEnd;
      const sub = a.element.onDidEndScrollAnimation(() => {
        atEnd = [a.port.scrollTop, a.port.scrollLeft];
      });
      t.after(() => sub.dispose());
      assert.ok(a.component.applyWheelScroll(120, 600, 0));
      for (let i = 0; i < 3; i++) {
        animator.advance(8);
        assert.ok(a.element.getScrollTop() > 0);
        assert.equal(a.component.renderedScrollTop, b.component.renderedScrollTop);
        assert.equal(a.component.renderedScrollLeft, b.component.renderedScrollLeft);
        assert.equal(write.mock.callCount(), 0);
      }
      assert.ok(a.component.applyWheelScroll(-10, -20, 24));
      animator.advance(8);
      assert.equal(write.mock.callCount(), 0);
      animator[end]();
      const top = a.element.getScrollTop(),
        left = a.element.getScrollLeft();
      assert.equal(write.mock.callCount(), 1);
      assert.ok(Math.abs(atEnd[0] - top * 2) <= 0.5);
      assert.ok(Math.abs(atEnd[1] - left * 2) <= 0.5);
      a.port.dispatchEvent(new Event("scroll"));
      a.port.dispatchEvent(new Event("scrollend"));
      assert.equal(b.element.getScrollTop(), top);
      assert.equal(b.element.getScrollLeft(), left);
      link.dispose();
    });
  }

  it("settles a completed precision pulse without promoting stationary text", async (t) => {
    const a = mount(t),
      b = mount(t);
    a.element.linkScroll(b.element);
    for (const top of [12, 24, 36]) {
      a.native.rememberWheel(0, 12, true);
      scroll(a, top);
      a.port.dispatchEvent(new Event("scrollend"));
      assert.equal(b.port.scrollTop, top);
      assert.ok(!a.native.linkedMotion && !b.native.linkedMotion);
    }
    await frame();
    assert.equal(b.native.bands[0].getAnimations().length, 0);
  });

  it("transfers leadership and tears down the old controller on a programmatic takeover", (t) => {
    const a = mount(t),
      b = mount(t);
    const link = a.element.linkScroll(b.element);
    scroll(a, 37);
    scroll(b, 99);
    assert.equal(a.element.getScrollTop(), 99);
    assert.ok(a.native.bands[0].getAnimations()[0]?.timeline === b.native.timeline);
    a.element.setScrollTop(44);
    assert.equal(b.element.getScrollTop(), 44);
    assert.ok(!a.native.linkedMotion && !b.native.linkedMotion);
    link.dispose();
    scroll(a, 70);
    assert.equal(b.element.getScrollTop(), 44);
  });

  it("rejects late wheel steps after the other pane takes over even at the same offset", (t) => {
    const a = mount(t),
      b = mount(t);
    a.element.linkScroll(b.element, { horizontal: false });
    a.native.rememberWheel(0, 200, false);
    scroll(a, 12);
    scroll(a, 57);
    b.element.setScrollLeft(42);
    assert.ok(a.native.linkedMotion?.live, "an unlinked horizontal axis leaves Y alone");
    b.element.setScrollTop(57);
    assert.ok(!a.native.linkedMotion);
    scroll(a, 135);
    assert.equal(a.element.getScrollTop(), 57);
    assert.equal(b.element.getScrollTop(), 57);
    assert.equal(a.port.scrollTop, 57);
    assert.equal(b.element.getScrollLeft(), 42);
  });

  it("uses the last painted half-gain sample on release and accepts a new native axis", async (t) => {
    const a = mount(t, 0.5),
      b = mount(t);
    const link = a.element.linkScroll(b.element);
    hold(t, a, "scrollend");
    const time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    a.native.rememberWheel(0, 120, false);
    scroll(a, 5);
    scroll(a, 39);
    assert.ok(a.native.linkedMotion?.live);
    assert.equal(b.element.getScrollTop(), 19.5);
    assert.notEqual(b.port.scrollTop, 20);
    await frame();
    await frame();
    const before = relative(a, 4).top;
    assert.equal(relative(b, 4).top, before);
    a.native.onEnd();
    assert.equal(relative(b, 4).top, before);
    assert.equal(relative(a, 4).top, before);
    assert.equal(b.native.nativeTop, b.port.scrollTop);
    a.native.rememberWheel(0, 110, false);
    scroll(a, 47);
    scroll(a, 81);
    scroll(b, null, 65);
    assert.equal(b.native.nativeTop, b.port.scrollTop);
    assert.equal(b.element.getScrollTop(), 40.5);
    assert.equal(a.element.getScrollLeft(), 65);
    assert.equal(b.native.pendingPosition(), undefined);
    link.dispose();
  });
  it("uses logical synchronization when either pane opts out of native scrolling", (t) => {
    const a = mount(t),
      b = mount(t, 1, 200, 320, { nativeScrolling: false });
    assert.ok(!b.native);
    a.element.linkScroll(b.element);
    scroll(a, 81);
    assert.equal(b.element.getScrollTop(), 81);
    assert.ok(!a.native.linkedMotion);
    b.editor.destroy();
    assert.ok(!a.element.scrollLink);
  });

  it("releases delayed work before reusing a pane and keeps a new pair independent", async (t) => {
    const a = mount(t),
      b = mount(t),
      c = mount(t);
    const first = a.element.linkScroll(b.element);
    assert.throws(() => b.element.linkScroll(c.element), /already has a scroll link/);
    a.native.rememberWheel(0, 20, false);
    scroll(a, 20);
    const pending = a.native.linkedMotion;
    assert.ok(pending && pending.frame != null);
    first.dispose();
    assert.equal(pending.frame, null);
    const second = b.element.linkScroll(c.element);
    first.dispose();
    scroll(c, 45);
    await frame();
    assert.equal(a.element.getScrollTop(), 20);
    assert.equal(b.element.getScrollTop(), 45);
    assert.ok(b.element.scrollLink === second, "the new link still owns the pane");
  });

  it("retires the follower's horizontal animation when a tab hides and restores both axes on reveal", async (t) => {
    const a = mount(t),
      b = mount(t);
    a.element.linkScroll(b.element);
    scroll(a, 18, 57);
    const animation = b.native.horizontalMotion.animation;
    b.component.didHide();
    assert.equal(animation.playState, "idle");
    assert.ok(!a.native.linkedMotion);
    scroll(a, 31, 76);
    b.component.didShow();
    assert.equal(b.element.getScrollTop(), 31);
    assert.equal(b.element.getScrollLeft(), 76);
    await frame();
    assert.equal(b.element.getScrollTop(), 31);
  });

  it("keeps the shorter pane clamped and accepts the reversal from the long side", (t) => {
    const a = mount(t),
      b = mount(t, 1, 25);
    a.element.linkScroll(b.element, { horizontal: false });
    scroll(a, 300);
    assert.equal(a.element.getScrollTop(), 300);
    assert.equal(b.element.getScrollTop(), b.component.getMaxScrollTop());
    scroll(a, 180);
    assert.equal(b.element.getScrollTop(), 180);
    assert.equal(a.element.getScrollTop(), 180);
  });

  it("does not revive a link disposed between diagonal notifications", (t) => {
    const a = mount(t),
      b = mount(t);
    const link = a.element.linkScroll(b.element);
    b.element.onDidChangeScrollTop(() => link.dispose());
    scroll(a, 48, 64);
    assert.equal(b.element.getScrollTop(), 48);
    assert.equal(b.element.getScrollLeft(), 0);
    assert.ok(!a.native.linkedMotion && !b.native.linkedMotion);
  });
});
