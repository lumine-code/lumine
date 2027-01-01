"use strict";

const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");
const { mount, manualFrames, replacementEditor } = require("../../../helpers/native-scroll");

describe("Native scroll origins after layout and explicit writes", () => {
  beforeEach((t) => enableScrollMotion(t));

  for (const axis of ["vertical", "horizontal", "diagonal"]) {
    it(
      "resumes passive " +
        axis +
        " scrolling from the last written origin after a late compositor sample",
      async (t) => {
        const { editor, element, view, port } = mount(t);
        editor.setText(("column ".repeat(45) + "\n").repeat(300));
        const animator = manualFrames(view);
        element.setScrollTop(300);
        element.setScrollLeft(40);
        view.updateSync();
        const stale = [port.scrollLeft, port.scrollTop];
        element.setScrollTop(1900);
        element.setScrollLeft(420);
        view.updateSync();
        const current = [port.scrollLeft, port.scrollTop];
        assert.deepEqual(current, [840, 3800]);
        const native = view.nativeScroll;
        const start = performance.now();
        const pulse = (amount, offset) =>
          view.didMouseWheel(
            {
              isTrusted: true,
              target: port,
              cancelable: false,
              deltaMode: 0,
              deltaX: axis === "vertical" ? 0 : amount,
              deltaY: axis === "horizontal" ? 0 : amount,
              timeStamp: start + offset,
            },
            false,
          );
        pulse(120, 0);
        port.scrollTo({
          top: axis === "horizontal" ? current[1] : stale[1] + 1,
          left: axis === "vertical" ? current[0] : stale[0] + 1,
          behavior: "instant",
        });
        const pending = native.pendingPosition();
        assert.equal(
          pending?.top ?? element.getScrollTop(),
          1900,
          "pointer hit testing used the previous vertical origin",
        );
        assert.equal(
          pending?.left ?? element.getScrollLeft(),
          420,
          "pointer hit testing used the previous horizontal origin",
        );
        port.dispatchEvent(new Event("scroll"));
        assert.deepEqual([element.getScrollLeft(), element.getScrollTop()], [420, 1900]);
        assert.ok(native.wheel && !native.wheel.blocking, "ordinary input must stay passive");
        pulse(120, 16);
        pulse(-120, 32);
        animator.finish();
        view.updateSync();
        const goal = [
          420 + (axis === "vertical" ? 0 : 60),
          1900 + (axis === "horizontal" ? 0 : 60),
        ];
        assert.deepEqual([element.getScrollLeft(), element.getScrollTop()], goal);
        assert.deepEqual(
          [port.scrollLeft, port.scrollTop],
          goal.map((n) => n * 2),
        );
        port.scrollTo({ top: stale[1], left: stale[0], behavior: "instant" });
        port.dispatchEvent(new Event("scroll"));
        assert.deepEqual(
          [port.scrollLeft, port.scrollTop],
          goal.map((n) => n * 2),
        );
        await conditionPromise(() => port.style.overflow === "auto", "native motion resumed");
        assert.ok(native.wheel && !native.wheel.blocking);
        // An animation frame can arrive just after the timer restores
        // overflow. The finished position is still authoritative until
        // a new gesture actually starts.
        port.scrollTo({
          top: goal[1] * 2 + (axis === "horizontal" ? 0 : 311),
          left: goal[0] * 2 + (axis === "vertical" ? 0 : 145),
          behavior: "instant",
        });
        assert.equal(native.pendingPosition(), undefined);
        port.dispatchEvent(new Event("scroll"));
        assert.deepEqual([element.getScrollLeft(), element.getScrollTop()], goal);
        assert.deepEqual(
          [port.scrollLeft, port.scrollTop],
          goal.map((n) => n * 2),
        );
        assert.ok(native.wheel && !native.wheel.blocking);
        pulse(120, 750);
        port.scrollTo({
          top: goal[1] * 2 + (axis === "horizontal" ? 0 : 120),
          left: goal[0] * 2 + (axis === "vertical" ? 0 : 120),
          behavior: "instant",
        });
        port.dispatchEvent(new Event("scroll"));
        assert.equal(element.getScrollTop(), goal[1] + (axis === "horizontal" ? 0 : 60));
        assert.equal(element.getScrollLeft(), goal[0] + (axis === "vertical" ? 0 : 60));
      },
    );
  }

  it("recognizes the previous origin clamped to the end of a smaller native track", (t) => {
    const { editor, element, view, port } = mount(t);
    const animator = manualFrames(view);
    element.setScrollTop(11000);
    view.updateSync();
    const previous = port.scrollTop;
    editor.setText("row\n".repeat(220));
    element.setScrollTop(1900);
    view.updateSync();
    assert.ok(previous > port.scrollHeight - port.clientHeight && port.scrollTop === 3800);
    const wheel = {
      isTrusted: true,
      target: port,
      deltaMode: 0,
      deltaY: 120,
      timeStamp: performance.now(),
    };
    view.didMouseWheel(wheel, false);
    port.scrollTop = previous;
    port.dispatchEvent(new Event("scroll"));
    animator.finish();
    assert.equal(element.getScrollTop(), 1960);
  });

  it("never corrects a legitimate sample on the way back across the last written offset", (t) => {
    const { element, view, port } = mount(t);
    element.setScrollTop(1050);
    element.setScrollTop(1000);
    view.updateSync();
    view.didMouseWheel(
      { isTrusted: true, target: port, deltaMode: 0, deltaY: 120, timeStamp: performance.now() },
      false,
    );
    port.scrollTop = 2100;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 1050);
    assert.equal(port.style.overflow, "auto");
    assert.ok(!view.scrollAnimator.isAnimating());
  });

  it("keeps explicit native writes authoritative without a new gesture", (t) => {
    const { element, view, port } = mount(t);
    element.setScrollTop(1700);
    element.setScrollTop(8000);
    view.updateSync();
    port.scrollTop = 3400;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 1700);
    assert.equal(port.style.overflow, "auto");
  });
  it("recognizes a late pulse from the first origin across two writes in one layout", (t) => {
    const { element, view, port } = mount(t);
    const animator = manualFrames(view);
    element.setScrollTop(2000);
    view.updateSync();
    element.setScrollTop(100);
    view.updateSync();
    element.setScrollTop(850);
    view.updateSync();
    view.didMouseWheel(
      { isTrusted: true, target: port, deltaMode: 0, deltaY: -120, timeStamp: performance.now() },
      false,
    );
    port.scrollTop = 3997;
    port.dispatchEvent(new Event("scroll"));
    animator.finish();
    assert.equal(element.getScrollTop(), 790);
  });

  it("keeps a native port idle when the owner is replaced during recovery", (t) => {
    const { editor, element, view, port } = mount(t);
    element.setScrollTop(340);
    view.updateSync();
    element.setScrollTop(1260);
    view.updateSync();
    const native = view.nativeScroll;
    const next = replacementEditor(t);
    const onEnd = native.onEnd;
    t.mock.method(native, "onEnd", function () {
      onEnd.call(this);
      if (view.props.model === editor) element.setModel(next);
    });
    view.didMouseWheel(
      { isTrusted: true, target: port, deltaMode: 0, deltaY: -120, timeStamp: performance.now() },
      false,
    );
    port.scrollTop = 679;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(element.getModel() === next);
    assert.ok(!view.scrollAnimator.isAnimating());
    assert.equal(next.getSelectedText(), "");
    assert.equal(element.getScrollTop(), 0);
  });

  it("keeps wheel echo protection scoped to the current write", async (t) => {
    const { view, element, port } = mount(t);
    element.setScrollTop(300);
    element.setScrollTop(1800);
    view.updateSync();
    const began = performance.now();
    await conditionPromise(() => performance.now() - began > 200, "write protection expired");
    view.didMouseWheel(
      { isTrusted: true, target: port, deltaMode: 0, deltaY: 120, timeStamp: performance.now() },
      false,
    );
    port.scrollTop = 601;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 300.5);
    assert.equal(port.style.overflow, "auto");
  });

  for (const axis of ["vertical", "horizontal"]) {
    it(
      "respects a newer " + axis + " reveal during the handoff from a stale native origin",
      (t) => {
        const { element, editor, view, port } = mount(t);
        const animator = manualFrames(view);
        editor.setText(("width ".repeat(45) + "\n").repeat(300));
        element.setScrollTop(200);
        element.setScrollLeft(100);
        view.updateSync();
        element.setScrollTop(1700);
        element.setScrollLeft(240);
        view.updateSync();
        const native = view.nativeScroll;
        const end = native.onEnd;
        let once = true;
        t.mock.method(native, "onEnd", function () {
          end.call(this);
          if (!once) return;
          once = false;
          if (axis === "vertical") element.setScrollTop(60);
          else element.setScrollLeft(120);
        });
        view.didMouseWheel(
          {
            isTrusted: true,
            target: port,
            cancelable: false,
            deltaMode: 0,
            deltaY: 120,
            deltaX: 120,
            timeStamp: performance.now(),
          },
          false,
        );
        port.scrollTo({ top: 401, left: 201, behavior: "instant" });
        port.dispatchEvent(new Event("scroll"));
        animator.finish();
        view.updateSync();
        assert.equal(once, false, "no handoff");
        if (axis === "vertical") assert.equal(element.getScrollTop(), 60);
        else {
          assert.equal(element.getScrollLeft(), 120);
          assert.equal(element.getScrollTop(), 1760);
        }
      },
    );
  }

  it("keeps the explicit column if a late vertical step arrives during diagonal scrolling", (t) => {
    const { element, editor, view, port } = mount(t);
    const animator = manualFrames(view);
    editor.setText(("item ".repeat(45) + "\n").repeat(300));
    element.setScrollTop(450);
    element.setScrollLeft(100);
    view.updateSync();
    element.setScrollTop(1600);
    element.setScrollLeft(420);
    view.updateSync();
    view.didMouseWheel(
      {
        isTrusted: true,
        target: port,
        cancelable: false,
        deltaMode: 0,
        deltaY: -120,
        deltaX: -120,
        timeStamp: performance.now(),
      },
      false,
    );
    element.setScrollLeft(125);
    port.scrollTo({ top: 897, left: 191, behavior: "instant" });
    port.dispatchEvent(new Event("scroll"));
    animator.finish();
    view.updateSync();
    assert.equal(element.getScrollLeft(), 125);
    assert.equal(element.getScrollTop(), 1540);
    assert.deepEqual([port.scrollTop, port.scrollLeft], [3080, 250]);
  });
});
