"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

function mount(t) {
  const port = document.createElement("div");
  port.style.cssText = "position:fixed;left:-1000px;width:240px;height:140px;overflow:auto";
  const content = document.createElement("div");
  content.style.cssText = "width:700px;height:1500px";
  port.append(content);
  globalThis.attachToDOM(port);
  const controller = lumine.scrollbars.attach(port);
  t.after(() => {
    controller.dispose();
    port.remove();
  });
  for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
  assert.ok(!port.contains(controller.layer));
  return { port, content, controller };
}

function grab(rail) {
  const rect = rail.thumb.getBoundingClientRect();
  rail.thumb.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerId: 7,
      clientX: rect.left + 2,
      clientY: rect.top + 2,
    }),
  );
  assert.ok(rail.drag);
}

describe("Taking over DOM navigation with a scrollbar thumb", () => {
  for (const axis of ["vertical", "horizontal"]) {
    it(`stops an explicit ${axis} wheel without moving the thumb and accepts a fresh gesture`, async (t) => {
      const { port, content, controller } = mount(t);
      lumine.config.set("core.wheelScrollDuration", 50);
      lumine.config.set("core.wheelScrollMultiplier", 1);
      const binding = lumine.scrollbars.bindNavigation(port, { wheel: true });
      t.after(() => binding.dispose());
      const rail = controller[axis];
      const position = axis === "vertical" ? "scrollTop" : "scrollLeft";
      const pulse = () => {
        const event = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaY: axis === "vertical" ? 80 : 0,
          deltaX: axis === "horizontal" ? 80 : 0,
        });
        content.dispatchEvent(event);
        assert.ok(event.defaultPrevented);
        assert.ok(binding.active);
        return binding.finished;
      };
      const pending = pulse();
      grab(rail);
      assert.equal(binding.active, false);
      await pending;
      await new Promise(requestAnimationFrame);
      assert.equal(port[position], 0);
      rail.endDrag();
      await pulse();
      assert.ok(Math.abs(port[position] - 80) <= 1);
    });
  }

  it("interrupts a keyboard step without a wheel binding only on the claimed port", async (t) => {
    lumine.config.set("core.smoothScrolling", true);
    lumine.config.set("core.commandScrollDuration", 150);
    const media = window.matchMedia.bind(window);
    t.mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: false } : media(query),
    );
    const first = mount(t);
    const second = mount(t);
    const a = lumine.scrollbars.createPageScroller(first.port);
    const b = lumine.scrollbars.createPageScroller(second.port);
    t.after(() => {
      a.dispose();
      b.dispose();
    });
    a.scroll(null, 1);
    b.scroll(null, 1);
    assert.ok(a.active && b.active);
    const pending = a.finished;
    grab(first.controller.vertical);
    assert.equal(a.active, false);
    assert.equal(b.active, true);
    await pending;
    await b.finished;
    assert.equal(first.port.scrollTop, 0);
    assert.ok(second.port.scrollTop > 0);
  });

  it("cancels a queued reveal and leaves disposed controllers alone", async (t) => {
    const { port, controller } = mount(t);
    const old = lumine.scrollbars.createPageScroller(port);
    old.dispose();
    const retired = t.mock.method(old, "interrupt");
    const current = lumine.scrollbars.createPageScroller(port);
    t.after(() => current.dispose());
    const reveal = current.scrollTo({ top: 500, behavior: "smooth" });
    grab(controller.vertical);
    assert.deepEqual(await reveal, { interrupted: true });
    assert.equal(retired.mock.callCount(), 0);
    assert.equal(port.scrollTop, 0);
  });
});
