const { describe, mock, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specClock = require("../../../../spec/helpers/test-clock")();
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});
const {
  OverlayScrollbar,
  ScrollbarActivity,
  scrollbarPresentation,
} = require("../../../../src/ui/scroll/overlay-scrollbar");

describe("Native horizontal scrollbar motion", () => {
  for (const direction of ["ltr", "rtl"]) {
    it(`tracks the ${direction} scrollport without renderer position writes`, async (t) => {
      const port = document.createElement("div");
      port.style.cssText = `width:200px;height:40px;overflow:auto;direction:${direction};scrollbar-width:none`;
      const content = document.createElement("div");
      content.style.cssText = "width:1000px;height:20px";
      port.append(content);
      const rail = new OverlayScrollbar({ document, orientation: "horizontal" });
      attachToDOM(port);
      attachToDOM(rail.element);
      t.after(() => {
        rail.destroy();
        port.remove();
      });
      rail.update({ extent: 1000, viewport: 200, position: 0 });
      const rtl = direction === "rtl";
      rail.followPort(port, rtl);
      const motion = rail.motion;
      assert.equal(motion.timeline.source, port);
      port.scrollLeft = rtl ? -200 : 200;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const offset =
        rail.thumb.getBoundingClientRect().left - rail.element.getBoundingClientRect().left;
      assert.ok(Math.abs(offset - rail.travel * (rtl ? 0.75 : 0.25)) < 1, `offset ${offset}`);
      rail.followPort(port, rtl);
      assert.equal(rail.motion, motion);
      rail.follow(null);
      assert.equal(rail.thumb.getAnimations().length, 0);
    });
  }
});

describe("Scrollbar activity deadline", () => {
  function clock() {
    let now = 0;
    let id = 0;
    const timers = new Map();
    const window = {
      performance: { now: () => now },
      setTimeout: mock.fn((callback, delay) => {
        const handle = id++;
        timers.set(handle, { at: now + delay, callback });
        return handle;
      }),
      clearTimeout: mock.fn((handle) => timers.delete(handle)),
    };
    return {
      window,
      timers,
      tick(duration) {
        const end = now + duration;
        for (;;) {
          const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > end) break;
          now = next[1].at;
          timers.delete(next[0]);
          next[1].callback();
        }
        now = end;
      },
    };
  }

  it("extends one deadline without replacing a timer for repeated activity", (t) => {
    const time = clock();
    const onChange = t.mock.fn();
    const activity = new ScrollbarActivity({ window: time.window, onChange });
    activity.reveal();
    time.tick(600);
    for (let index = 0; index < 100; index++) activity.reveal();
    assert.equal(time.window.setTimeout.mock.callCount(), 1);
    assert.equal(time.window.clearTimeout.mock.callCount(), 0);
    time.tick(699);
    assert.equal(activity.active, true);
    assert.equal(time.timers.size, 1);
    time.tick(1);
    assert.equal(activity.active, false);
    assert.deepEqual(globalThis.callArgs(onChange), [[true], [false]]);
    assert.equal(time.timers.size, 0);
  });

  it("clears handle zero and retires a disposed controller without callbacks", (t) => {
    const time = clock();
    const onChange = t.mock.fn();
    const activity = new ScrollbarActivity({ window: time.window, onChange });
    activity.reveal();
    activity.clear();
    globalThis.assertCalledWith(time.window.clearTimeout, 0);
    assert.deepEqual(globalThis.callArgs(onChange), [[true], [false]]);
    activity.reveal();
    activity.dispose();
    activity.reveal();
    time.tick(2000);
    assert.equal(activity.active, false);
    assert.deepEqual(globalThis.callArgs(onChange), [[true], [false], [true]]);
    assert.equal(time.timers.size, 0);
  });
});

describe("Shared overlay scrollbars", () => {
  let components, fixtures;
  beforeEach(() => {
    components = [];
    fixtures = [];
  });
  afterEach(() => {
    for (const component of components) component.destroy();
    for (const fixture of fixtures) fixture.remove();
  });

  function bar(orientation = "vertical", metrics = {}) {
    const onScroll = mock.fn();
    const onDragChange = mock.fn();
    const component = new OverlayScrollbar({ document, orientation, onScroll, onDragChange });
    components.push(component);
    component.update({
      extent: 1000,
      viewport: 100,
      trackSize: 100,
      position: 0,
      thickness: 10,
      ...metrics,
    });
    const bounds = { top: 10, left: 10 };
    testMocks.method(component.element, "getBoundingClientRect", () => bounds);
    return { component, onScroll, onDragChange };
  }

  function pointer(component, target, position, type = "pointerdown") {
    const event = new PointerEvent(type, {
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      pointerId: 1,
      clientX: position + 10,
      clientY: position + 10,
      bubbles: true,
    });
    target.dispatchEvent(event);
  }

  it("does not capture or scroll after the owner ends a drag during pointerdown", (t) => {
    const { component, onScroll, onDragChange } = bar();
    const capture = t.mock.method(component.element, "setPointerCapture", () => {});
    onDragChange.mock.mockImplementation((dragging) => {
      if (dragging) component.endDrag();
    });
    component.pointerDown({
      button: 0,
      pointerId: 7,
      target: component.element,
      clientY: 60,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(component.drag, null);
    assert.equal(onScroll.mock.callCount(), 0);
    assert.equal(capture.mock.callCount(), 0);
  });

  it("preserves a replacement drag started from a release observer", () => {
    const { component, onScroll } = bar();
    pointer(component, component.thumb, 0);
    let replaced = false;
    onScroll.mock.mockImplementation(() => {
      if (replaced) return;
      replaced = true;
      component.pointerDown({
        button: 0,
        pointerId: 2,
        target: component.thumb,
        clientY: 50,
        preventDefault() {},
        stopPropagation() {},
      });
    });
    pointer(component, component.element, 40, "pointerup");
    assert.ok(replaced);
    assert.equal(component.drag?.id, 2);
  });

  it("does not begin a new drag if ending the old one destroys the rail", () => {
    const { component, onDragChange, onScroll } = bar();
    pointer(component, component.thumb, 0);
    onDragChange.mock.mockImplementation((dragging) => {
      if (!dragging) component.destroy();
    });
    pointer(component, component.thumb, 20);
    assert.equal(component.destroyed, true);
    assert.equal(component.drag, null);
    assert.equal(onScroll.mock.callCount(), 1);
  });

  for (const orientation of ["vertical", "horizontal"]) {
    it(`jumps immediately to the ${orientation} track click with a minimum-size thumb`, () => {
      const { component, onScroll, onDragChange } = bar(orientation);
      pointer(component, component.element, 50);
      assert.equal(component.thumbSize, 20);
      assert.deepEqual(globalThis.callArgs(onScroll), [[450, { jump: true }]]);
      assert.equal(component.metrics.position, 450);
      globalThis.assertCalledWith(onDragChange, true, 0);
      pointer(component, component.element, 100, "pointermove");
      globalThis.assertCalledWith(onScroll, 900, { jump: false });
      pointer(component, component.element, 0, "pointermove");
      globalThis.assertCalledWith(onScroll, 0, { jump: false });
      assert.equal(component.element.getBoundingClientRect.mock.callCount(), 1);
    });

    it(`claims the ${orientation} thumb without changing its grab offset`, () => {
      const { component, onScroll } = bar(orientation, { position: 450 });
      pointer(component, component.thumb, 45);
      assert.deepEqual(globalThis.callArgs(onScroll), [[450, { jump: false }]]);
      pointer(component, component.element, 53, "pointermove");
      globalThis.assertCalledWith(onScroll, 540, { jump: false });
    });
  }

  it("keeps fractional huge-document offsets out of native scroll dimensions", () => {
    const { component } = bar("vertical", { extent: 1e12, position: 10498244.805 });
    assert.equal(component.metrics.position, 10498244.805);
    assert.ok(component.element.scrollHeight < 1000);
    const bounds = component.element.getBoundingClientRect;
    component.updatePosition(10498244.825);
    assert.equal(bounds.mock.callCount(), 0);
    assert.equal(component.metrics.position, 10498244.825);
    assert.equal(component.element.tabIndex, -1);
  });

  it("releases an active gesture exactly once on destruction", () => {
    const { component, onDragChange, onScroll } = bar();
    pointer(component, component.element, 50);
    component.destroy();
    component.destroy();
    pointer(component, component.element, 80, "pointermove");
    assert.deepEqual(globalThis.callArgs(onDragChange), [
      [true, 0],
      [false, 450],
    ]);
    assert.equal(onScroll.mock.callCount(), 1);
  });

  it("ignores release and cancellation from unrelated or retired pointers", () => {
    const { component, onDragChange } = bar();
    pointer(component, component.element, 50);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      component.element.dispatchEvent(new PointerEvent(type, { pointerId: 2 }));
    assert.equal(component.drag.id, 1);
    assert.equal(onDragChange.mock.callCount(), 1);
    component.element.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }));
    assert.equal(component.drag, null);
    assert.equal(onDragChange.mock.callCount(), 2);
  });

  function measure(controller) {
    for (let pass = 0; pass < 4; pass++) {
      controller.prepareRead();
      controller.write(controller.read());
    }
  }

  function scrollport(options = {}) {
    const fixture = document.createElement("div");
    fixture.style.cssText = "position:absolute;left:30px;top:30px;width:300px;height:180px;";
    const element = document.createElement("div");
    element.style.cssText = "width:100%;height:100%;overflow:auto";
    const content = document.createElement("div");
    content.style.cssText = "width:900px;height:1000px";
    element.appendChild(content);
    fixture.appendChild(element);
    globalThis.attachToDOM(fixture);
    fixtures.push(fixture);
    const controller = lumine.scrollbars.attach(element, { layout: "overlay", ...options });
    components.push(controller);
    measure(controller);
    return { fixture, element, content, controller };
  }

  it("updates only the changed row observations when a list scrolls", async (t) => {
    const { element, content, controller } = scrollport();
    const outgoing = document.createElement("div");
    const incoming = document.createElement("div");
    element.append(outgoing);
    await Promise.resolve();
    const observe = t.mock.method(controller.observer, "observe");
    const unobserve = t.mock.method(controller.observer, "unobserve");
    const disconnect = t.mock.method(controller.observer, "disconnect");
    outgoing.replaceWith(incoming);
    content.textContent = "retained";
    await Promise.resolve();
    assert.deepEqual(globalThis.callArgs(observe), [[incoming]]);
    assert.deepEqual(globalThis.callArgs(unobserve), [[outgoing]]);
    assert.equal(disconnect.mock.callCount(), 0);
  });

  it("fits the thumb to a resized track before the next document batch", () => {
    const { fixture, controller } = scrollport({ policy: "always" });
    for (const width of [180, 400, 300]) {
      fixture.style.width = width + "px";
      controller.manager.resizePort(controller);
      assert.equal(controller.horizontal.metrics.viewport, width);
      assert.ok(
        Math.abs(controller.horizontal.thumbSize - ((width - 10) * width) / 900) < 0.5 * 10 ** -1,
      );
    }
  });

  it("overlays a DOM scrollport without wrapping content or reserving a native gutter", () => {
    const { fixture, element, content, controller } = scrollport();
    assert.equal(element.parentElement, fixture);
    assert.equal(element.firstElementChild, content);
    assert.equal(element.offsetWidth, element.clientWidth);
    assert.equal(controller.layer.parentElement, fixture);
    assert.equal(controller.layer.getBoundingClientRect().width, 300);
    assert.equal(
      controller.vertical.element.getBoundingClientRect().right,
      element.getBoundingClientRect().right,
    );
    assert.equal(controller.horizontal.metrics.trackSize, 290);
  });

  for (const [direction, nested] of [
    ["ltr", false],
    ["rtl", true],
  ]) {
    it(`keeps both rails aligned while an ${direction.toUpperCase()} ${nested ? "nested" : "inset"} scrollport resizes`, () => {
      const { fixture, element, controller } = scrollport({ policy: "always" });
      element.style.direction = direction;
      if (nested) {
        const wrapper = document.createElement("div");
        wrapper.style.cssText = "margin:12px 18px;height:calc(100% - 24px)";
        fixture.prepend(wrapper);
        wrapper.appendChild(element);
        element.style.boxSizing = "border-box";
        element.style.borderStyle = "solid";
        element.style.borderWidth = "3px 4px 5px 6px";
      } else {
        element.style.position = "absolute";
        element.style.inset = "12px 18px";
        element.style.width = element.style.height = "auto";
      }
      measure(controller);
      const published = controller.geometry;
      const initial = element.getBoundingClientRect();

      for (const [width, height] of [
        [385, 230],
        [245, 133],
      ]) {
        fixture.style.width = `${width}px`;
        fixture.style.height = `${height}px`;
        const port = element.getBoundingClientRect();
        const left = port.left + element.clientLeft;
        const top = port.top + element.clientTop;
        const right = left + element.clientWidth;
        const bottom = top + element.clientHeight;
        const vertical = controller.vertical.element.getBoundingClientRect();
        const horizontal = controller.horizontal.element.getBoundingClientRect();

        // Check the paint geometry before delivering observers or a document update.
        assert.notEqual(port.width, initial.width);
        assert.notEqual(port.height, initial.height);
        assert.equal(controller.geometry, published);
        assert.equal(vertical.top, top);
        assert.equal(vertical.bottom, bottom);
        assert.equal(horizontal.bottom, bottom);
        if (direction === "rtl") {
          assert.equal(vertical.left, left);
          assert.equal(horizontal.left, vertical.right);
          assert.equal(horizontal.right, right);
        } else {
          assert.equal(vertical.right, right);
          assert.equal(horizontal.left, left);
          assert.equal(horizontal.right, vertical.left);
        }
      }
    });
  }

  it("moves a static child's anchored gutter with a paint-contained document", async (t) => {
    const { fixture, element, content, controller } = scrollport({ layout: "gutter" });
    fixture.style.cssText += "contain:paint; overflow:auto";
    element.style.height = "80px";
    content.style.height = "35px";
    const spacer = document.createElement("div");
    spacer.style.height = "3400px";
    fixture.prepend(spacer);
    fixture.append(spacer.cloneNode());
    measure(controller);

    const horizontal = controller.horizontal;
    const routed = () => controller.manager.scrollDependents.get(fixture)?.has(controller) ?? false;
    assert.ok(controller.geometry.anchorBorders, "The rail should be anchored to the child");
    assert.ok(controller.layer.parentElement === fixture, "The port and rail share a parent");
    assert.ok(controller.geometry.canScrollHorizontally);
    assert.ok(!routed() && !controller.watchingIntersection);
    assert.equal(getComputedStyle(horizontal.element).willChange, "auto");
    const invalidate = t.mock.method(controller.manager, "invalidate");
    const check = () => {
      const rail = horizontal.element.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      assert.ok(rail.width > 0 && rail.height > 0);
      assert.equal(rail.left, bounds.left);
      assert.equal(rail.right, bounds.right);
      assert.equal(rail.bottom, bounds.bottom);
      const layer = controller.layer.getBoundingClientRect();
      assert.equal(layer.top, rail.top);
      assert.equal(layer.height, rail.height);
    };
    for (const top of [3330, 0, 6400, 3370]) {
      invalidate.mock.resetCalls();
      fixture.scrollTop = top;
      fixture.dispatchEvent(new Event("scroll"));
      assert.equal(fixture.scrollTop, top);
      assert.ok(!invalidate.mock.calls.some((call) => call.arguments[0] === controller));
      check();
    }
    await new Promise(requestAnimationFrame);
    check();
    // Drag from the real thumb after a distant reveal.
    const thumb = horizontal.thumb.getBoundingClientRect();
    const x = thumb.left + thumb.width / 2;
    const y = thumb.top + thumb.height / 2;
    assert.ok(document.elementFromPoint(x, y) === horizontal.thumb, "Thumb must accept input");
    for (const type of ["pointerdown", "pointermove", "pointerup"]) {
      horizontal.thumb.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 12,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: type === "pointerdown" ? x : x + horizontal.travel,
          clientY: y,
        }),
      );
    }
    assert.equal(horizontal.drag, null);
    assert.equal(element.scrollLeft, element.scrollWidth - element.clientWidth);
    assert.equal(fixture.scrollTop, 3370);

    element.style.width = "180px";
    await globalThis.waitForFrames(() => controller.geometry.viewportWidth === 180, {
      description: "an anchored gutter to track the resized port",
    });
    check();
    assert.ok(!routed());
    content.style.height = "500px";
    measure(controller);
    assert.ok(routed() && controller.watchingIntersection);
    assert.equal(
      controller.layer.getBoundingClientRect().height,
      element.getBoundingClientRect().height,
    );
    content.style.height = "35px";
    measure(controller);
    check();
    assert.ok(!routed());
    // An intervening scrolling clip or a sticky child still needs routing.
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "width:160px;overflow:hidden";
    element.before(wrapper);
    wrapper.append(element);
    measure(controller);
    assert.ok(routed() && controller.watchingIntersection);
    assert.equal(getComputedStyle(horizontal.element).willChange, "transform");
    wrapper.replaceWith(element);
    measure(controller);
    assert.ok(!routed() && !controller.watchingIntersection);
    element.style.position = "sticky";
    measure(controller);
    assert.ok(routed() && controller.watchingIntersection);
    element.style.position = "static";
    fixture.style.contain = "layout";
    measure(controller);
    assert.ok(routed());
  });

  it("preserves authored anchors through scrollbar measurement and disposal", () => {
    const { fixture, element, controller } = scrollport();
    const style = document.createElement("style");
    style.textContent = ".scrollbar-authored-anchor { anchor-name: --authored-scrollport; }";
    fixture.prepend(style);
    element.classList.add("scrollbar-authored-anchor");
    const dependent = document.createElement("div");
    dependent.style.cssText =
      "position:absolute;position-anchor:--authored-scrollport;left:anchor(right);top:anchor(bottom);width:5px;height:5px";
    fixture.appendChild(dependent);
    measure(controller);

    assert.equal(getComputedStyle(element).anchorName, "--authored-scrollport");
    assert.equal(element.style.anchorName, "");
    assert.equal(dependent.getBoundingClientRect().left, element.getBoundingClientRect().right);
    assert.equal(dependent.getBoundingClientRect().top, element.getBoundingClientRect().bottom);

    controller.destroy();
    fixture.style.width = "240px";
    assert.equal(controller.layer.isConnected, false);
    assert.equal(getComputedStyle(element).anchorName, "--authored-scrollport");
    assert.equal(dependent.getBoundingClientRect().left, element.getBoundingClientRect().right);
    assert.equal(dependent.getBoundingClientRect().top, element.getBoundingClientRect().bottom);
  });

  for (const direction of ["ltr", "rtl"]) {
    for (const layout of ["overlay", "gutter"]) {
      it(`gives the ${direction} ${layout} intersection to the full-height vertical rail`, () => {
        const { element, controller } = scrollport({ layout, policy: "always" });
        element.style.direction = direction;
        measure(controller);
        const bounds = element.getBoundingClientRect();
        const vertical = controller.vertical.element.getBoundingClientRect();
        const horizontal = controller.horizontal.element.getBoundingClientRect();
        assert.equal(vertical.height, bounds.height);
        assert.equal(vertical.bottom, bounds.bottom);
        assert.equal(horizontal.width, element.clientWidth - (layout === "overlay" ? 10 : 0));
        assert.equal(
          direction === "rtl" ? horizontal.left : horizontal.right,
          direction === "rtl" ? vertical.right : vertical.left,
        );
        const geometry = lumine.scrollbars.getGeometry(element);
        assert.equal(geometry.verticalTrackSize, vertical.height);
        assert.equal(geometry.horizontalTrackSize, horizontal.width);
        assert.equal(geometry.viewportHeight, bounds.height - (layout === "gutter" ? 10 : 0));
        const x = vertical.left + vertical.width / 2;
        const y = bounds.bottom - 2;
        const cornerTarget = document.elementFromPoint(x, y);
        assert.equal(cornerTarget, controller.vertical.element);
        for (const type of ["pointerdown", "pointerup"])
          cornerTarget.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              button: 0,
              pointerId: 1,
              clientX: x,
              clientY: y,
            }),
          );
        assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
        assert.equal(element.scrollLeft, 0);
        element.scrollTo({ top: element.scrollHeight, left: direction === "rtl" ? -10000 : 10000 });
        controller.syncPosition();
        const thumb = controller.vertical.thumb.getBoundingClientRect();
        assert.ok(Math.abs(thumb.bottom - bounds.bottom) < 0.5 * 10 ** -0);
        const target = document.elementFromPoint(
          vertical.left + vertical.width / 2,
          bounds.bottom - 2,
        );
        assert.equal(target, controller.vertical.thumb);
        assert.equal(controller.horizontal.element.contains(target), false);
      });
    }

    for (const edge of ["left", "right"]) {
      it(`honors an explicit ${edge} overlay edge in ${direction} without crossing rails`, () => {
        const { element, controller } = scrollport({ edge, policy: "always" });
        element.style.direction = direction;
        measure(controller);
        const bounds = element.getBoundingClientRect();
        const vertical = controller.vertical.element.getBoundingClientRect();
        const horizontal = controller.horizontal.element.getBoundingClientRect();
        assert.equal(vertical.left, edge === "left" ? bounds.left : bounds.right - 10);
        assert.equal(horizontal.left, bounds.left + (edge === "left" ? 10 : 0));
        assert.equal(horizontal.right, bounds.right - (edge === "right" ? 10 : 0));
        element.scrollTop = element.scrollHeight;
        controller.syncPosition();
        const target = document.elementFromPoint(
          vertical.left + vertical.width / 2,
          vertical.bottom - 2,
        );
        assert.equal(target, controller.vertical.thumb);
        assert.equal(controller.horizontal.element.contains(target), false);
      });
    }

    for (const kind of ["document", "panel"]) {
      it(`keeps the visible ${direction} ${kind} vertical slot consistent when only X overflows`, () => {
        const { element, content, controller } = scrollport({ kind, policy: "always" });
        element.style.direction = direction;
        content.style.height = "20px";
        measure(controller);
        assert.equal(controller.geometry.canScrollVertically, false);
        assert.equal(controller.geometry.canScrollHorizontally, true);
        const bounds = element.getBoundingClientRect();
        const horizontal = controller.horizontal.element.getBoundingClientRect();
        const size = kind === "document" ? 10 : 0;
        assert.equal(horizontal.width, element.clientWidth - size);
        assert.equal(horizontal.left, bounds.left + (direction === "rtl" ? size : 0));
        assert.equal(
          getComputedStyle(controller.vertical.element).visibility,
          kind === "document" ? "visible" : "hidden",
        );
        assert.equal(lumine.scrollbars.getGeometry(element).horizontalTrackSize, horizontal.width);
      });
    }
  }

  it("updates only the thumb during ordinary DOM scrolling", (t) => {
    const { element, controller } = scrollport();
    const measure = t.mock.method(controller, "read");
    element.scrollTop = 100;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(controller.vertical.metrics.position, 100);
    assert.equal(measure.mock.callCount(), 0);
    assert.notEqual(controller.vertical.thumb.style.transform, "translateY(0px)");
  });

  function wheel(target, options = {}) {
    const event = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 40,
      ...options,
    });
    target.dispatchEvent(event);
    return event;
  }

  it("keeps the overlay out of wheel hit testing while both rails stay interactive", () => {
    const { element, controller } = scrollport({ kind: "document", policy: "always" });
    const { layer, vertical, horizontal } = controller;
    assert.equal(getComputedStyle(layer).visibility, "hidden");
    assert.equal(wheel(layer).defaultPrevented, false);
    const bounds = element.getBoundingClientRect();
    assert.ok(element.contains(document.elementFromPoint(bounds.left + 50, bounds.top + 50)));
    for (const { thumb } of [vertical, horizontal]) {
      assert.equal(getComputedStyle(thumb).visibility, "visible");
      const rect = thumb.getBoundingClientRect();
      assert.equal(
        document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        thumb,
      );
    }
    assert.equal(wheel(vertical.thumb).defaultPrevented, true);
    assert.equal(wheel(horizontal.thumb, { deltaX: 20, deltaY: 0 }).defaultPrevented, true);
    assert.equal(element.scrollTop, 40);
    assert.equal(element.scrollLeft, 20);
  });

  it("routes rail wheels through authored scrollport handlers and preserves cancellation", (t) => {
    const { fixture, element, controller } = scrollport();
    const owner = t.mock.fn((event) => {
      assert.equal(event.target, element);
      event.preventDefault();
    });
    const ancestor = t.mock.fn();
    element.addEventListener("wheel", owner);
    fixture.addEventListener("wheel", ancestor);
    const event = wheel(controller.vertical.thumb);
    assert.equal(owner.mock.callCount(), 1);
    assert.equal(ancestor.mock.callCount(), 1);
    assert.equal(event.defaultPrevented, true);
    assert.equal(element.scrollTop, 0);
  });

  it("respects authored wheel ownership without applying a host's scroll twice", (t) => {
    const { fixture, element, controller } = scrollport();
    const host = t.mock.fn((event) => {
      element.scrollTop += 15;
      event.preventDefault();
    });
    fixture.addEventListener("wheel", host);
    wheel(controller.vertical.element);
    assert.equal(host.mock.callCount(), 1);
    assert.equal(element.scrollTop, 15);
  });

  it("respects ancestor capture ownership before forwarding a rail wheel", (t) => {
    const { fixture, element, controller } = scrollport();
    const owner = t.mock.fn();
    const capture = t.mock.fn((event) => {
      element.scrollTop += 15;
      event.preventDefault();
    });
    element.addEventListener("wheel", owner);
    fixture.addEventListener("wheel", capture, { capture: true });
    wheel(controller.vertical.thumb);
    assert.equal(capture.mock.callCount(), 1);
    assert.equal(owner.mock.callCount(), 0);
    assert.equal(element.scrollTop, 15);
  });

  it("ignores a rail whose owner was adopted into an inert document before cleanup", () => {
    const { element, controller } = scrollport();
    const retiredDocument = document.implementation.createHTMLDocument("");
    retiredDocument.body.appendChild(element);
    assert.doesNotThrow(() => wheel(controller.vertical.thumb));
    assert.equal(element.scrollTop, 0);
  });

  it("does not apply a native default after an authored handler retires its controller", () => {
    const { element, controller } = scrollport();
    element.addEventListener("wheel", () => controller.destroy());
    wheel(controller.vertical.thumb);
    assert.equal(element.scrollTop, 0);
  });

  it("preserves a nested scrollport's propagation stop before an ancestor editor", (t) => {
    const { fixture, element, controller } = scrollport();
    const ancestor = t.mock.fn();
    element.addEventListener("wheel", (event) => event.stopPropagation());
    fixture.addEventListener("wheel", ancestor);
    wheel(controller.vertical.thumb);
    assert.equal(element.scrollTop, 40);
    assert.equal(ancestor.mock.callCount(), 0);
  });

  for (const [mode, expected] of [
    [0, 2],
    [1, 40],
    [2, 360],
  ]) {
    it(`normalizes native rail wheel mode ${mode} without reading layout`, (t) => {
      const { element, controller } = scrollport();
      element.style.lineHeight = "20px";
      measure(controller);
      const style = t.mock.method(window, "getComputedStyle");
      const read = t.mock.method(controller, "read");
      wheel(controller.vertical.thumb, { deltaY: 2, deltaMode: mode });
      assert.equal(element.scrollTop, expected);
      assert.equal(style.mock.callCount(), 0);
      assert.equal(read.mock.callCount(), 0);
    });
  }

  it("preserves horizontal and Shift wheel motion on native rails", () => {
    const { element, controller } = scrollport();
    wheel(controller.horizontal.element, { deltaX: 30, deltaY: 0 });
    assert.equal(element.scrollLeft, 30);
    wheel(controller.vertical.thumb, { deltaY: 25, shiftKey: true });
    const mac = /Mac/i.test(navigator.platform);
    assert.equal(element.scrollLeft, mac ? 30 : 55);
    assert.equal(element.scrollTop, mac ? 25 : 0);
  });

  it("removes the wheel bridge with a retired controller", () => {
    const { element, controller } = scrollport();
    const thumb = controller.vertical.thumb;
    controller.destroy();
    wheel(thumb);
    assert.equal(element.scrollTop, 0);
  });

  it("reserves space only for overflowing inline axes and detaches an empty gutter", () => {
    const { element, content, controller } = scrollport({ layout: "gutter" });
    content.style.cssText = "width:100%;height:20px";
    measure(controller);
    const visibility = (bar) => getComputedStyle(bar.element).visibility;
    assert.equal(element.clientWidth, 300);
    assert.equal(element.clientHeight, 180);
    assert.equal(controller.layer.parentNode, null);
    assert.equal(controller.vertical.element.isConnected, false);
    assert.equal(controller.horizontal.element.isConnected, false);
    content.style.height = "1000px";
    measure(controller);
    assert.equal(element.clientWidth, 290);
    assert.equal(element.clientHeight, 180);
    assert.equal(controller.geometry.viewportWidth, 290);
    assert.equal(controller.vertical.metrics.trackSize, 180);
    assert.equal(controller.layer.classList.contains("is-persistent"), true);
    assert.equal(visibility(controller.vertical), "visible");
    assert.equal(visibility(controller.horizontal), "hidden");
    assert.equal(
      controller.vertical.element.getBoundingClientRect().left,
      element.getBoundingClientRect().left + element.clientWidth,
    );
    content.style.width = "900px";
    measure(controller);
    assert.equal(element.clientHeight, 170);
    assert.equal(controller.horizontal.metrics.trackSize, 290);
    assert.equal(controller.vertical.metrics.trackSize, 180);
    const bounds = element.getBoundingClientRect();
    const corner = document.elementFromPoint(bounds.right - 2, bounds.bottom - 2);
    assert.equal(controller.vertical.element.contains(corner), true);
    assert.equal(controller.horizontal.element.contains(corner), false);
    content.style.cssText = "width:100%;height:20px";
    measure(controller);
    assert.equal(element.clientWidth, 300);
    assert.equal(element.clientHeight, 180);
    assert.equal(controller.layer.parentNode, null);
    assert.equal(controller.vertical.element.isConnected, false);
    assert.equal(controller.horizontal.element.isConnected, false);
  });

  it("reports the same full-height gutter track before and after attaching bordered content", () => {
    const { element, controller } = scrollport({ layout: "gutter" });
    controller.destroy();
    element.dataset.scrollbarLayout = "gutter";
    element.style.border = "3px solid transparent";
    element.style.padding = "4px";
    const before = lumine.scrollbars.getGeometry(element);
    assert.equal(before.verticalTrackSize, element.clientHeight + 10);
    assert.equal(before.verticalTrackSize, element.offsetHeight - 6);
    const replacement = lumine.scrollbars.attach(element);
    components.push(replacement);
    replacement.write(replacement.read());
    assert.deepEqual(lumine.scrollbars.getGeometry(element), before);
    assert.equal(
      replacement.vertical.element.getBoundingClientRect().bottom,
      element.getBoundingClientRect().bottom - 3,
    );
  });

  it("uses overlay only for primary ports and keeps nested or modal content in gutters", () => {
    const { fixture, element, content } = scrollport();
    fixture.className = "item-views";
    assert.equal(scrollbarPresentation(element).layout, "overlay");
    assert.equal(scrollbarPresentation(element).policy, "always");
    const nested = document.createElement("div");
    nested.style.overflow = "auto";
    content.appendChild(nested);
    assert.equal(scrollbarPresentation(nested).layout, "gutter");
    element.dataset.scrollbarLayout = "overlay";
    assert.equal(scrollbarPresentation(nested).layout, "gutter");
    delete element.dataset.scrollbarLayout;
    fixture.classList.add("panel", "modal");
    assert.equal(scrollbarPresentation(element).layout, "gutter");
    assert.equal(scrollbarPresentation(element).policy, "always");
  });

  it("puts the RTL horizontal rail after the left gutter and reaches the right edge", () => {
    const { element, controller } = scrollport({ layout: "gutter" });
    element.style.direction = "rtl";
    measure(controller);
    const rect = controller.horizontal.element.getBoundingClientRect();
    const outer = element.getBoundingClientRect();
    assert.equal(rect.left, outer.left + 10);
    assert.equal(rect.right, outer.right);
    const target = document.elementFromPoint(rect.right - 2, rect.top + 5);
    assert.equal(controller.horizontal.element.contains(target), true);
  });

  it("uses a utility panel preset in the center without leaking it into nested ports", () => {
    const { fixture, element, content, controller } = scrollport();
    fixture.className = "item-views";
    fixture.dataset.scrollbarKind = "panel";
    assert.equal(scrollbarPresentation(element).kind, "panel");
    assert.equal(scrollbarPresentation(element).layout, "overlay");
    assert.equal(scrollbarPresentation(element).policy, "hover");
    measure(controller);
    assert.equal(controller.layer.classList.contains("is-document"), false);
    assert.equal(controller.layer.classList.contains("is-persistent"), false);
    const nested = document.createElement("div");
    nested.style.cssText = "width:100px;height:40px;overflow:auto";
    content.appendChild(nested);
    assert.equal(scrollbarPresentation(nested).kind, "inline");
    assert.equal(scrollbarPresentation(nested).layout, "gutter");
    assert.equal(scrollbarPresentation(nested).policy, "always");
    element.dataset.scrollbarKind = "document";
    measure(controller);
    assert.equal(controller.layer.classList.contains("is-document"), true);
    assert.equal(controller.layer.classList.contains("is-persistent"), true);
  });

  it("reveals a panel for navigation rather than static focus without changing viewport dimensions", (t) => {
    const { element, content, controller } = scrollport({ kind: "panel" });
    const input = document.createElement("input");
    content.appendChild(input);
    const before = [element.clientWidth, element.clientHeight];
    input.focus();
    t.mock.method(controller.owner, "matches", () => false);
    t.mock.method(controller.layer, "matches", () => false);
    controller.syncVisibility();
    assert.equal(controller.layer.classList.contains("is-revealed"), false);
    assert.equal(lumine.scrollbars.reveal(element), true);
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
    assert.deepEqual([element.clientWidth, element.clientHeight], before);
  });

  it("retains hover and dragging after activity expires without measuring or publishing geometry", (t) => {
    const { element, controller } = scrollport({ kind: "panel" });
    let hover = true;
    const matches = controller.owner.matches;
    t.mock.method(controller.owner, "matches", (selector) =>
      selector === ":hover" ? hover : matches.call(controller.owner, selector),
    );
    t.mock.method(controller.layer, "matches", () => false);
    t.mock.method(controller, "read");
    const callback = t.mock.fn();
    controller.callbacks.add(callback);
    const geometry = controller.publicGeometry;
    for (let index = 0; index < 100; index++) lumine.scrollbars.reveal(element);
    controller.activity.clear();
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
    hover = false;
    controller.vertical.drag = { id: 1 };
    controller.syncVisibility();
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
    controller.vertical.drag = null;
    controller.syncVisibility();
    assert.equal(controller.layer.classList.contains("is-revealed"), false);
    assert.equal(controller.publicGeometry, geometry);
    assert.equal(controller.read.mock.callCount(), 0);
    assert.equal(callback.mock.callCount(), 0);
  });

  it("projects native scrolling without starting navigation activity", (t) => {
    const { element, controller } = scrollport({ kind: "panel" });
    t.mock.method(controller.activity, "reveal");
    element.scrollTop = 100;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(controller.vertical.metrics.position, 100);
    element.dispatchEvent(new Event("scroll"));
    element.scrollLeft = 100;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(controller.horizontal.metrics.position, 100);
    assert.equal(controller.activity.reveal.mock.callCount(), 0);
    assert.equal(controller.activity.active, false);
  });

  it("does not renew or cancel navigation activity when either axis scrolls", (t) => {
    const { element, controller } = scrollport({ kind: "panel" });
    t.mock.method(window.performance, "now", () => Date.now());
    lumine.scrollbars.reveal(element);
    specClock.tick(600);
    element.scrollTop = 100;
    element.scrollLeft = 100;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(controller.activity.active, true);
    specClock.tick(100);
    assert.equal(controller.activity.active, false);
    assert.equal(controller.vertical.metrics.position, 100);
    assert.equal(controller.horizontal.metrics.position, 100);
  });

  it("routes common select-list navigation to its actual list scrollport", async (t) => {
    const list = lumine.workspace.buildSelectList({
      items: ["one", "two"],
      renderItem: (item) => ({ primary: item }),
    });
    const element = list.getElement();
    globalThis.attachToDOM(element);
    fixtures.push(element);
    components.push({ destroy: () => list.destroy() });
    await list.setQuery("");
    t.mock.method(lumine.scrollbars, "reveal");
    for (const command of [
      "core:move-up",
      "core:move-down",
      "core:move-to-top",
      "core:move-to-bottom",
    ])
      lumine.commands.dispatch(element, command);
    assert.equal(lumine.scrollbars.reveal.mock.callCount(), 4);
    for (const call of globalThis.callArgs(lumine.scrollbars.reveal))
      assert.deepEqual(call, [list.component.refs.items]);
    lumine.commands.dispatch(element, "unknown:navigation");
    assert.equal(lumine.scrollbars.reveal.mock.callCount(), 4);
  });

  it("allocates no activity timer for persistent, gutter or nonoverflowing surfaces", () => {
    for (const options of [{ kind: "document" }, { layout: "gutter" }, { kind: "panel" }]) {
      const { element, content, controller } = scrollport(options);
      if (options.kind === "panel") {
        content.style.cssText = "width:10px;height:10px";
        measure(controller);
      }
      assert.equal(lumine.scrollbars.reveal(element), false);
      assert.ok(!controller.activity);
    }
  });

  it("retains navigation activity when expanding a fitting panel introduces overflow", () => {
    const { element, content, controller } = scrollport({ kind: "panel" });
    content.style.cssText = "width:10px;height:10px";
    measure(controller);
    assert.equal(lumine.scrollbars.reveal(element), false);
    assert.ok(!controller.activity);
    content.style.height = "1000px";
    measure(controller);
    assert.equal(controller.activity.active, true);
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
  });

  it("retains accepted navigation when a hidden panel becomes visible before its next measurement", (t) => {
    const { element, controller } = scrollport({ kind: "panel" });
    element.hidden = true;
    measure(controller);
    assert.equal(controller.geometry.visible, false);
    assert.ok(!controller.activity);
    const commands = lumine.scrollbars.navigationCommands(element, {
      "test:show-panel": () => {
        element.hidden = false;
      },
    });
    const read = t.mock.method(controller, "read");
    commands["test:show-panel"]();
    assert.equal(read.mock.callCount(), 0);
    assert.ok(!controller.activity);
    measure(controller);
    assert.equal(controller.geometry.visible, true);
    assert.equal(controller.activity.active, true);
  });

  it("disposes activity when hidden, made persistent or detached", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    lumine.scrollbars.reveal(element);
    const activity = controller.activity;
    element.hidden = true;
    measure(controller);
    assert.equal(activity.disposed, true);
    assert.equal(activity.timer, null);
    element.hidden = false;
    measure(controller);
    lumine.scrollbars.reveal(element);
    const next = controller.activity;
    controller.options.policy = "always";
    measure(controller);
    assert.equal(next.disposed, true);
    assert.equal(lumine.scrollbars.reveal(element), false);
    controller.options.policy = "hover";
    measure(controller);
    const last = controller.activity;
    lumine.scrollbars.reveal(element);
    controller.destroy();
    assert.equal(last.disposed, true);
    assert.equal(last.timer, null);
  });

  it("places RTL menu tracks on the left and maps negative native horizontal offsets", () => {
    const { element, controller } = scrollport();
    element.style.direction = "rtl";
    measure(controller);
    assert.equal(controller.layer.classList.contains("is-left"), true);
    assert.equal(controller.horizontal.metrics.position, 600);
    element.scrollLeft = -300;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(controller.horizontal.metrics.position, 300);
  });

  it("keeps fixed popup tracks in their own stacking context and actual hit region", () => {
    const { fixture, element, controller } = scrollport();
    fixture.style.zIndex = "99999";
    fixture.style.position = "fixed";
    element.style.cssText =
      "position:fixed;left:40px;top:40px;width:200px;height:100px;overflow:auto";
    measure(controller);
    controller.layer.classList.add("is-revealed");
    assert.equal(controller.layer.parentElement, fixture);
    assert.equal(element.nextSibling, controller.layer);
    const rect = controller.vertical.element.getBoundingClientRect();
    const target = document.elementFromPoint(rect.left + 5, rect.top + 60);
    assert.equal(controller.vertical.element.contains(target), true);
  });

  it("keeps a panel rail above sticky content without changing its viewport range", () => {
    const { fixture, element, controller } = scrollport({ zIndex: 101 });
    const sticky = document.createElement("div");
    sticky.style.cssText =
      "position:absolute;top:0;left:0;right:0;height:60px;z-index:100;background:white";
    fixture.appendChild(sticky);
    controller.layer.classList.add("is-revealed");
    const track = controller.vertical.element;
    const rect = track.getBoundingClientRect();
    assert.equal(rect.top, element.getBoundingClientRect().top);
    assert.equal(rect.height, 180);
    const target = document.elementFromPoint(rect.right - 3, rect.top + 40);
    assert.equal(track.contains(target), true);
    target.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: rect.right - 3,
        clientY: rect.bottom - 1,
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
  });

  it("scrolls an actual popup track without dismissing the popup or choosing an option", async () => {
    const select = lumine.menu.createSelectBox({
      items: Array.from({ length: 100 }, (_, index) => String(index)),
      value: "0",
    });
    document.body.appendChild(select.element);
    fixtures.push(select.element);
    components.push({ destroy: () => select.destroy() });
    await select.open();
    const list = select.listElement;
    list.style.maxHeight = "120px";
    const controller = lumine.scrollbars.attach(list);
    components.push(controller);
    measure(controller);
    controller.layer.classList.add("is-revealed");
    const rect = controller.vertical.element.getBoundingClientRect();
    const x = rect.left + rect.width / 2,
      y = rect.top + rect.height * 0.75;
    const target = document.elementFromPoint(x, y);
    assert.equal(controller.vertical.element.contains(target), true);
    target.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      }),
    );
    target.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, buttons: 1, clientX: x, clientY: y, bubbles: true }),
    );
    assert.equal(list.isConnected, true);
    assert.ok(list.scrollTop > 0);
    assert.equal(select.value, "0");
  });

  it("keeps marker geometry independent of the active editor", () => {
    const { element } = scrollport();
    const geometry = lumine.scrollbars.getGeometry(element);
    assert.equal(geometry.viewportWidth, 300);
    assert.equal(geometry.viewportHeight, 180);
    assert.equal(geometry.scrollHeight, 1010);
    assert.equal(geometry.verticalSize, 10);
  });

  it("resolves relative theme thickness before computing layout and hit areas", () => {
    const { element, controller } = scrollport();
    element.style.fontSize = "20px";
    element.style.setProperty("--scrollbar-size", "1em");
    measure(controller);
    assert.equal(lumine.scrollbars.getGeometry(element).verticalSize, 20);
    assert.equal(controller.vertical.element.style.width, "20px");
    assert.equal(controller.horizontal.metrics.trackSize, 280);
  });

  it("keeps inert documents free of presentation state and binds after adoption", async (t) => {
    const inert = document.implementation.createHTMLDocument("Detached output");
    const element = inert.createElement("div");
    element.style.cssText = "width:300px;height:180px;overflow:auto";
    const content = inert.createElement("div");
    content.style.cssText = "width:900px;height:1000px";
    element.appendChild(content);
    inert.body.appendChild(element);
    assert.equal(lumine.scrollbars.attach(element), null);
    assert.equal(lumine.scrollbars.getVerticalTrack(element), null);
    assert.equal(lumine.scrollbars.getGeometry(element).verticalSize, 10);
    const callback = t.mock.fn();
    const subscription = lumine.scrollbars.observe(element, callback);
    components.push({ destroy: () => subscription.dispose() });
    globalThis.attachToDOM(document.adoptNode(element));
    fixtures.push(element);
    await flush();
    await flush();
    assert.equal(lumine.scrollbars.getVerticalTrack(element).ownerDocument, document);
    assert.equal(callback.mock.calls.at(-1).arguments[0].scrollHeight, 1000);
  });

  const flush = async () => {
    for (let pass = 0; pass < 4; pass++)
      await new Promise((resolve) =>
        lumine.views.readDocument(() => lumine.views.updateDocument(resolve)),
      );
  };

  it("discovers horizontal scrollbars on wide block tables without wrapping their rows", async () => {
    const host = document.createElement("article");
    host.style.cssText = "position:absolute;left:40px;top:40px;width:220px";
    const table = document.createElement("table");
    table.style.cssText = "display:block;width:max-content;max-width:100%;overflow:auto";
    const row = table.insertRow();
    const cell = row.insertCell();
    cell.textContent = "short";
    host.append(table);
    globalThis.attachToDOM(host);
    fixtures.push(host);
    await flush();
    assert.equal(host.lastElementChild, table);
    cell.textContent = "documentation".repeat(60);
    await flush();
    assert.ok(table.scrollWidth > table.clientWidth);
    assert.equal(table.classList.contains("lumine-scrollport-gutter"), true);
    const thumb = host.querySelector(".horizontal.is-scrollable > .scrollbar-thumb");
    assert.notEqual(thumb, null);
    assert.equal(table.rows[0], row);
    assert.equal(table.querySelector("[data-scrollbar-chrome]"), null);
    // A renderer can retain the table while syncing its attributes and
    // siblings with pristine Markdown output.
    table.removeAttribute("class");
    table.removeAttribute("style");
    table.style.cssText = "display:block;width:max-content;max-width:100%;overflow:auto";
    host.replaceChildren(table);
    await flush();
    assert.equal(table.classList.contains("lumine-scrollport-gutter"), true);
    assert.equal(host.querySelectorAll(".horizontal.is-scrollable").length, 1);
    cell.textContent = "short";
    await flush();
    assert.equal(host.lastElementChild, table);
    table.remove();
    await flush();
    assert.equal(host.querySelector("[data-scrollbar-chrome]"), null);
  });

  for (const deliverTwice of [false, true]) {
    it(`skips redundant focus-class scans across ${deliverTwice ? "two deliveries" : "one delivery"}`, async (t) => {
      const { content, controller } = scrollport();
      const host = document.createElement("section");
      host.className = "pane is-focused";
      const sibling = document.createElement("div");
      host.appendChild(sibling);
      content.appendChild(host);
      await flush();
      const manager = controller.manager;
      const scan = t.mock.method(manager, "scan");
      host.classList.remove("is-focused");
      if (deliverTwice) await Promise.resolve();
      const extra = document.createElement("section");
      extra.style.cssText = "height:25px;overflow:auto";
      host.appendChild(extra);
      host.classList.add("is-focused");
      await flush();
      assert.equal(
        scan.mock.calls.some((call) => call.arguments[0] === host),
        false,
      );
      assert.equal(manager.controllers.has(extra), true);
      assert.equal(manager.controllers.has(sibling), false);
      components.push(manager.controllers.get(extra));
    });
  }

  it("still discovers descendant scrollports when the final class changes", async (t) => {
    const { content, controller } = scrollport();
    const host = document.createElement("section");
    const style = document.createElement("style");
    const row = document.createElement("div");
    style.textContent = ".changed-scroll-fixture > div {height:28px;overflow:auto}";
    host.append(style, row);
    content.appendChild(host);
    await flush();
    const manager = controller.manager;
    assert.equal(manager.controllers.has(row), false);
    const scan = t.mock.method(manager, "scan");
    host.className = "intermediate";
    await Promise.resolve();
    host.className = "changed-scroll-fixture";
    await flush();
    assert.equal(scan.mock.calls.filter((call) => call.arguments[0] === host).length, 1);
    assert.equal(manager.controllers.has(row), true);
    components.push(manager.controllers.get(row));
  });

  it("skips detached icon cleanup but discovers the row when mounted again", async (t) => {
    const { content, controller } = scrollport();
    const row = document.createElement("div");
    const icon = document.createElement("span");
    icon.className = "icon icon-file";
    row.appendChild(icon);
    content.appendChild(row);
    await flush();
    const addRoot = t.mock.method(controller.manager, "addRoot");
    row.remove();
    icon.classList.remove("icon-file");
    icon.style.color = "red";
    const temporary = document.createElement("div");
    content.appendChild(temporary);
    temporary.remove();
    await flush();
    assert.ok(!addRoot.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [icon])));
    assert.ok(!addRoot.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [temporary])));
    row.style.cssText = "height:20px;overflow:auto";
    content.appendChild(row);
    await flush();
    assert.equal(controller.manager.controllers.has(row), true);
    row.remove();
    await flush();
    assert.equal(controller.manager.controllers.has(row), false);
  });

  it("retains authored stacking when a disconnected scrollport gets new chrome", async () => {
    const { fixture, element, controller } = scrollport();
    element.dataset.scrollbarKind = "panel";
    element.dataset.scrollbarZIndex = "101";
    measure(controller);
    assert.equal(controller.layer.style.zIndex, "101");
    fixture.remove();
    await flush();
    await flush();
    assert.equal(controller.destroyed, true);
    globalThis.attachToDOM(fixture);
    await flush();
    await flush();
    const restored = lumine.scrollbars.documents.get(document)?.controllers.get(element);
    assert.notEqual(restored, undefined);
    assert.notEqual(restored, controller);
    components.push(restored);
    assert.equal(restored.layer.style.zIndex, "101");
    assert.equal(restored.geometry.layout, "overlay");
    assert.equal(restored.layer.classList.contains("is-persistent"), false);
  });

  for (const [attribute, value, layout] of [
    ["data-scrollbar-kind", "panel", "overlay"],
    ["data-scrollbar-layout", "gutter", "gutter"],
  ]) {
    it(`discovers custom scrollports declared only through ${attribute}`, async () => {
      const element = document.createElement("demo-scrollport");
      element.setAttribute(attribute, value);
      element.style.cssText = "display:block;width:300px;height:180px;overflow:auto";
      const content = document.createElement("div");
      content.style.height = "1000px";
      element.appendChild(content);
      globalThis.attachToDOM(element);
      fixtures.push(element);
      await flush();
      await flush();
      const controller = lumine.scrollbars.documents.get(document)?.controllers.get(element);
      assert.notEqual(controller, undefined);
      components.push(controller);
      assert.equal(controller.geometry.layout, layout);
      assert.equal(controller.geometry.canScrollVertically, true);
    });
  }

  it("publishes geometry changes independently of scroll position and supports multiple consumers", async (t) => {
    const { element, content, controller } = scrollport();
    const first = t.mock.fn();
    const second = t.mock.fn();
    const subscriptions = [
      lumine.scrollbars.observe(element, first),
      lumine.scrollbars.observe(element, second),
    ];
    components.push({
      destroy: () => subscriptions.forEach((subscription) => subscription.dispose()),
    });
    assert.equal(first.mock.callCount(), 1);
    element.scrollTop = 200;
    element.dispatchEvent(new Event("scroll"));
    await flush();
    assert.equal(first.mock.callCount(), 1);
    content.style.height = "1400px";
    controller.refresh();
    await flush();
    await flush();
    assert.equal(first.mock.calls.at(-1).arguments[0].scrollHeight, 1410);
    assert.equal(second.mock.calls.at(-1).arguments[0].scrollHeight, 1410);
    subscriptions[0].dispose();
    content.style.height = "1600px";
    controller.refresh();
    await flush();
    await flush();
    assert.equal(first.mock.calls.at(-1).arguments[0].scrollHeight, 1410);
    assert.equal(second.mock.calls.at(-1).arguments[0].scrollHeight, 1610);
  });

  it("rebinds identical geometry to an adopted document without restoring native chrome", async (t) => {
    const { element, controller } = scrollport();
    element.style.width = "300px";
    element.style.height = "180px";
    const callback = t.mock.fn();
    const subscription = lumine.scrollbars.observe(element, callback);
    const frame = document.createElement("iframe");
    globalThis.attachToDOM(frame);
    fixtures.push(frame);
    const targetDocument = frame.contentDocument;
    targetDocument.body.appendChild(targetDocument.adoptNode(element));
    try {
      await flush();
      await flush();
      const track = lumine.scrollbars.getVerticalTrack(element);
      assert.equal(track.ownerDocument, targetDocument);
      assert.equal(controller.destroyed, true);
      assert.equal(element.style.scrollbarWidth, "none");
      assert.ok(callback.mock.callCount() > 1);
      assert.equal(callback.mock.calls.at(-1).arguments[0].viewportWidth, 300);
    } finally {
      subscription.dispose();
      lumine.scrollbars.releaseDocument(targetDocument);
    }
  });
});
