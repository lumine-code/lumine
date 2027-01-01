"use strict";

const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const { mount, manualFrames, replacementEditor } = require("../../../helpers/native-scroll");

function press(t, nativeScrolling = false) {
  const active = mount(t, { nativeScrolling });
  const { view, element, port } = active;
  element.setScrollTop(1200);
  view.updateSync();
  assert.equal(!!view.nativeScroll, nativeScrolling);
  const animator = manualFrames(view);
  const box = view.refs.contentViewport.getBoundingClientRect();
  const origin = {
    button: 0,
    buttons: 1,
    detail: 1,
    isTrusted: true,
    clientX: box.left + 44,
    clientY: box.top + 175,
    timeStamp: performance.now(),
  };
  const anchor = view.screenPositionForMouseEvent(origin);
  const listen = t.mock.method(element, "addEventListener");
  view.didMouseDownOnContent(origin);
  const listeners = listen.mock.calls
    .filter((call) => call.arguments[0] === "wheel")
    .map((call) => call.arguments[1]);
  listen.mock.restore();
  assert.ok(view.stopDragging);
  t.after(() => view.stopDragging?.());
  const advance = (dt, amount = 120) => {
    const event = {
      target: port,
      isTrusted: true,
      cancelable: !nativeScrolling,
      deltaY: amount,
      deltaMode: 0,
      deltaX: 0,
      timeStamp: origin.timeStamp + dt,
      preventDefault: t.mock.fn(),
    };
    view.didMouseWheel(event, !nativeScrolling);
    if (view.stopDragging) for (const listener of listeners) listener.call(element, event);
    return event.preventDefault.mock.callCount();
  };
  const release = (dt = 260) => {
    const point = { ...origin, buttons: 0, type: "mouseup", timeStamp: origin.timeStamp + dt };
    view.stopDragging(point);
    return point;
  };
  return { ...active, animator, anchor, advance, release, origin };
}

describe("Wheel events queued before a selection ends", () => {
  beforeEach((t) => enableScrollMotion(t));
  it("keeps a delayed release in place when older pulses are delivered afterwards", (t) => {
    const { view, editor, animator, anchor, advance, release, origin } = press(t);
    advance(10, 320);
    animator.step(origin.timeStamp + 90);
    const top = view.getScrollTop();
    assert.ok(top > 1200);
    const expected = view.screenPositionForMouseEvent(origin);
    release();
    assert.equal(animator.isAnimating(), false);
    assert.deepEqual(editor.getLastSelection().getHeadScreenPosition(), expected);
    assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
    for (const ts of [24, 42, 76]) assert.equal(advance(ts), 1);
    animator.finish();
    assert.equal(view.getScrollTop(), top);
    assert.equal(advance(280), 1);
    animator.finish();
    assert.equal(view.getScrollTop(), top + 60);
  });
  it("ignores an entire delayed burst after a click and an immediate edit", (t) => {
    const { editor, view, animator, advance, release } = press(t);
    release();
    const text = editor.getText();
    editor.insertText("q");
    view.updateSync();
    const top = view.getScrollTop();
    for (let i = 1; i <= 12; i++) assert.equal(advance(i * 11), 1);
    animator.finish();
    assert.equal(view.getScrollTop(), top);
    assert.ok(editor.getCursorScreenPosition().row >= view.getFirstVisibleRow());
    editor.undo();
    assert.equal(editor.getText(), text);
  });
  it("does not cancel current momentum or a later input", (t) => {
    const { view, animator, advance, release } = press(t);
    advance(5);
    release(10);
    assert.ok(animator.isAnimating());
    advance(32);
    animator.finish();
    assert.equal(view.getScrollTop(), 1320);
  });
  it("does not suppress the first event from a different performance clock", (t) => {
    const { view, animator, advance, release } = press(t);
    release();
    view.selectionReleaseOrigin = -1;
    advance(32);
    animator.finish();
    assert.equal(view.getScrollTop(), 1260);
  });
  it("keeps a native port passive and stable after a stalled selection", (t) => {
    const { view, port, advance, release, editor } = press(t, true);
    const native = view.nativeScroll;
    advance(10);
    advance(20);
    port.scrollTop = 2456;
    port.dispatchEvent(new Event("scroll"));
    release();
    const range = editor.getSelectedBufferRange().serialize();
    const y = port.scrollTop;
    assert.equal(y, 2456);
    port.scrollTop += 120;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(port.scrollTop, y);
    assert.equal(view.getScrollTop(), 1228);
    assert.ok(native.wheel && !native.wheel.blocking);
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), range);
    advance(278);
    view.scrollAnimator.finish();
    assert.equal(view.getScrollTop(), 1288);
  });
  it("leaves an editor selected by the scroll end listener untouched", (t) => {
    const { view, element, animator, advance, release, origin } = press(t);
    advance(10, 320);
    animator.step(origin.timeStamp + 80);
    const next = replacementEditor(t);
    const sub = element.onDidEndScrollAnimation(() => {
      sub.dispose();
      element.setModel(next);
      element.setScrollTop(400);
    });
    t.after(() => sub.dispose());
    release();
    assert.ok(element.getModel() === next, "scroll end did not install its editor");
    advance(99);
    animator.finish();
    assert.equal(view.getScrollTop(), 400);
    assert.ok(next.getLastSelection().isEmpty());
  });
});
