"use strict";

const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DOMWheelScroll = require("../../../../src/ui/scroll/dom-wheel-scroll");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");

function mount(t, { declarative = false, parent, short = false, behavior = "auto" } = {}) {
  const port = document.createElement("div");
  port.style.cssText = parent
    ? "width:130px;height:80px;overflow:auto"
    : "position:fixed;left:-1000px;width:240px;height:140px;overflow:auto";
  port.style.overscrollBehavior = behavior;
  if (declarative) port.setAttribute("data-scroll-wheel", "");
  const content = document.createElement("div");
  content.style.cssText = short ? "width:40px;height:35px" : "width:1200px;height:4400px";
  port.append(content);
  if (parent) parent.append(port);
  else globalThis.attachToDOM(port);
  const controller = lumine.scrollbars.attach(port);
  const moves = [];
  const binding = lumine.scrollbars.bindNavigation(port, {
    wheel: !declarative,
    onScroll: (top, left) => moves.push([top, left]),
  });
  t.after(() => {
    binding.dispose();
    controller.dispose();
    port.remove();
  });
  for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
  const wheel = DOMWheelScroll.forPort(port);
  const navigation = controller.wheelBinding ?? binding;
  return { port, content, controller, moves, binding, wheel, navigation };
}

// Deliver the renderer notifications in a controlled order. In Chromium an
// earlier scrollend can arrive after new input, and the old animation can
// publish several more offsets after an instant programmatic scroll.
function pulse(target, deltaY, deltaX = 0) {
  return {
    target,
    deltaY,
    deltaX,
    isTrusted: true,
    cancelable: false,
    timeStamp: performance.now(),
  };
}

function publish(port, top, left = 0) {
  port.scrollTo({ top, left, behavior: "instant" });
  port.dispatchEvent(new Event("scroll"));
}

function start({ port, content, wheel, navigation }) {
  assert.equal(wheel.binding.blocking, false);
  wheel.handle({ ...pulse(content, 100, 100), currentTarget: port }, false);
  port.dispatchEvent(new Event("scrollend"));
  publish(port, 257, 215);
  assert.equal(navigation.active, true);
}

function tail(port, top, left) {
  for (const delta of [3, 10, 14, 8]) {
    publish(port, top + delta, left + delta);
    port.dispatchEvent(new Event("scrollend"));
    assert.deepEqual([port.scrollTop, port.scrollLeft], [top, left]);
  }
}

describe("Wheel input on a managed DOM scrollport", () => {
  beforeEach((t) => {
    lumine.config.set("core.smoothScrolling", true);
    lumine.config.set("core.wheelScrollDuration", 120);
    lumine.config.set("core.wheelScrollMultiplier", 1);
    lumine.config.set("core.commandScrollDuration", 150);
    lumine.config.set("core.commandScrollDistance", 0.25);
    const media = window.matchMedia.bind(window);
    const motion = Object.assign(new EventTarget(), { matches: false });
    t.mock.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? motion : media(query),
    );
  });

  for (const declarative of [false, true]) {
    const kind = declarative ? "declarative" : "explicit";

    it("stops " + kind + " wheel input on a dispatched edge command", async (t) => {
      const fixture = mount(t, { declarative });
      start(fixture);
      const { port, navigation } = fixture;
      await lumine.commands.dispatch(port, "core:move-to-top");
      assert.equal(navigation.active, false);
      assert.equal(port.scrollTop, 0);
      tail(port, 0, 215);
    });

    it(
      "interrupts " + kind + " wheel input from a navigation binding on the same port",
      async (t) => {
        const fixture = mount(t, { declarative });
        start(fixture);
        const { port, navigation, binding } = fixture;
        binding.interrupt();
        port.scrollTop = 500;
        assert.equal(navigation.active, false);
        await Promise.resolve();
        tail(port, 500, 215);
      },
    );

    it("preserves a reveal through late " + kind + " wheel input on both axes", async (t) => {
      const parent = mount(t);
      const child = mount(t, { declarative, parent: parent.content, behavior: "contain" });
      const { port, navigation, binding } = child;
      publish(parent.port, 257, 215);
      start(child);
      // Only one native wheel can own the gesture. Use the independent
      // keyboard controller to verify that interrupt stays on this port.
      await lumine.commands.dispatch(parent.port, "core:scroll-up");
      assert.equal(parent.binding.active, true);
      const finished = navigation.finished;
      lumine.scrollbars.interrupt(port);
      port.scrollTop = 950;
      lumine.scrollbars.interrupt(port);
      assert.equal(port.scrollTop, 950);
      assert.equal(parent.binding.active, true);
      parent.binding.interrupt();
      await finished;
      assert.equal(navigation.active, false);
      tail(port, 950, 215);
      lumine.scrollbars.interrupt(port);
      port.scrollTo({ top: 30, left: 16, behavior: "instant" });
      await Promise.resolve();
      tail(port, 30, 16);
      await lumine.commands.dispatch(port, "core:scroll-down");
      assert.ok(binding.active);
      lumine.scrollbars.interrupt(port);
      port.scrollTop = 67;
      await binding.finished;
      assert.equal(binding.active, false);
      tail(port, 67, 16);
      assert.deepEqual([parent.port.scrollTop, parent.port.scrollLeft], [257, 215]);
      assert.doesNotThrow(() => lumine.scrollbars.interrupt(document.createElement("div")));
    });

    it("keeps a grabbed thumb at rest after " + kind + " wheel input ends", async (t) => {
      const fixture = mount(t, { declarative });
      const { port, controller, navigation, wheel } = fixture;
      start(fixture);
      const old = navigation.finished;
      const rail = controller.vertical;
      const y = rail.thumb.getBoundingClientRect().top + 2;
      rail.thumb.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 7, clientY: y }),
      );
      assert.ok(rail.drag);
      await old;
      assert.equal(navigation.active, false);
      tail(port, 257, 215);
      rail.endDrag();
      await conditionPromise(
        () => wheel.binding && !wheel.binding.blocking,
        "passive wheel after handoff",
      );
      start(fixture);
    });

    it("preserves a page step through a late " + kind + " wheel tail", async (t) => {
      const fixture = mount(t, { declarative });
      const { port, binding } = fixture;
      start(fixture);
      const step = (port.clientHeight - lumine.scrollbars.getGeometry(port).scrollEndInset) / 4;
      await lumine.commands.dispatch(port, "core:scroll-up");
      assert.ok(binding.active);
      tail(port, 257, 215);
      await binding.finished;
      assert.ok(Math.abs(port.scrollTop - (257 - step)) <= 1);
      tail(port, port.scrollTop, 215);
    });

    it("reverses " + kind + " input through the overlay rail", async (t) => {
      const fixture = mount(t, { declarative });
      const { port, navigation, controller } = fixture;
      start(fixture);
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -80 });
      controller.vertical.thumb.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      tail(port, 257, 215);
      await navigation.finished;
      tail(port, 177, 215);
    });

    it("carries a fresh noncancelable pulse after interrupting " + kind + " input", async (t) => {
      const fixture = mount(t, { declarative });
      const { port, navigation, wheel, content } = fixture;
      start(fixture);
      navigation.interrupt();
      wheel.handle({ ...pulse(content, -40, 30), currentTarget: port });
      await navigation.finished;
      tail(port, 217, 245);
    });
  }

  it("removes late scroll corrections with a disposed binding", (t) => {
    const fixture = mount(t);
    const { port, binding } = fixture;
    start(fixture);
    binding.interrupt();
    binding.dispose();
    publish(port, 370);
    assert.equal(port.scrollTop, 370);
    assert.equal(DOMWheelScroll.forPort(port), undefined);
  });

  it("keeps a replacement gesture independent of a retired navigation handle", (t) => {
    const fixture = mount(t, { declarative: true });
    const { binding, navigation } = fixture;
    binding.dispose();
    start(fixture);
    binding.interrupt();
    assert.equal(navigation.active, true);
  });

  it("drops the retired motion when the port leaves its document", (t) => {
    const fixture = mount(t);
    const { port, binding, wheel } = fixture;
    start(fixture);
    binding.interrupt();
    port.remove();
    port.dispatchEvent(new Event("scroll"));
    assert.equal(wheel.retired, null);
    assert.ok(wheel.binding);
  });

  for (const declarative of [false, true]) {
    const kind = declarative ? "declarative" : "explicit";

    it("accounts native motion on the port that moved below the " + kind + " list", (t) => {
      const outer = mount(t);
      const child = mount(t, { declarative, parent: outer.content });
      child.port.scrollTop = child.port.scrollHeight;
      const event = pulse(child.content, 60);
      event.currentTarget = child.port;
      child.wheel.handle(event, false);
      event.currentTarget = outer.port;
      outer.wheel.handle(event, false);
      publish(outer.port, 10);
      assert.equal(child.navigation.active, false);
      assert.equal(outer.navigation.active, true);
      assert.deepEqual(outer.moves, [[10, 0]]);
      assert.deepEqual(child.moves, []);
      publish(outer.port, 60);
      outer.port.dispatchEvent(new Event("scrollend"));
      assert.equal(outer.navigation.active, false);
      assert.deepEqual(outer.moves, [
        [10, 0],
        [60, 0],
      ]);
    });

    it("leaves a fitting " + kind + " child off the wheel path during an outer gesture", (t) => {
      const outer = mount(t);
      const child = mount(t, { declarative, parent: outer.content, short: true });
      const claim = t.mock.method(child.wheel.binding, "claim");
      const prepare = t.mock.method(child.wheel, "prepareScrollFrame");
      assert.ok(outer.wheel.binding.claim());
      for (const [deltaY, deltaX, shiftKey] of [
        [60, 0, false],
        [0, 60, false],
        [60, 0, true],
        [60, 60, false],
      ]) {
        const event = {
          ...pulse(child.content, deltaY, deltaX),
          currentTarget: child.port,
          shiftKey,
          cancelable: true,
        };
        child.wheel.handle(event, true);
      }
      assert.equal(claim.mock.callCount(), 0);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(child.navigation.active, false);
    });

    it("applies the parent multiplier once at the limits of the " + kind + " list", async (t) => {
      lumine.config.set("core.smoothScrolling", false);
      lumine.config.set("core.wheelScrollMultiplier", 2);
      const outer = mount(t);
      const child = mount(t, { declarative, parent: outer.content });
      let previous = 0;
      for (const [deltaY, from] of [
        [60, child.port.scrollHeight],
        [-60, 0],
      ]) {
        child.port.scrollTop = from;
        for (const target of [child.content, child.controller.vertical.thumb]) {
          const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
          target.dispatchEvent(event);
          assert.equal(event.defaultPrevented, true);
          assert.equal(child.navigation.active, false);
          await outer.navigation.finished;
          previous += 2 * deltaY;
          assert.equal(outer.port.scrollTop, previous);
        }
      }
      assert.deepEqual(outer.moves, [
        [120, 0],
        [240, 0],
        [120, 0],
        [0, 0],
      ]);
    });
  }

  for (const behavior of ["contain", "none"]) {
    it("preserves " + behavior + " on an exhausted explicitly bound child", (t) => {
      lumine.config.set("core.smoothScrolling", false);
      const outer = mount(t);
      const child = mount(t, { parent: outer.content, behavior });
      child.port.scrollTop = child.port.scrollHeight;
      for (const target of [child.content, child.controller.vertical.thumb]) {
        const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 60 });
        target.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
        assert.equal(outer.navigation.active, false);
        assert.equal(outer.port.scrollTop, 0);
      }
    });
  }
});
