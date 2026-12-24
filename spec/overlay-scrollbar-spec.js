const {
  OverlayScrollbar,
  ScrollbarActivity,
  scrollbarPresentation,
} = require("../src/overlay-scrollbar");

describe("Scrollbar activity deadline", () => {
  function clock() {
    let now = 0;
    let id = 0;
    const timers = new Map();
    const window = {
      performance: { now: () => now },
      setTimeout: jasmine.createSpy("setTimeout").and.callFake((callback, delay) => {
        const handle = id++;
        timers.set(handle, { at: now + delay, callback });
        return handle;
      }),
      clearTimeout: jasmine
        .createSpy("clearTimeout")
        .and.callFake((handle) => timers.delete(handle)),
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

  it("extends one deadline without replacing a timer for repeated activity", () => {
    const time = clock();
    const onChange = jasmine.createSpy("visibility");
    const activity = new ScrollbarActivity({ window: time.window, onChange });
    activity.reveal();
    time.tick(600);
    for (let index = 0; index < 100; index++) activity.reveal();
    expect(time.window.setTimeout).toHaveBeenCalledTimes(1);
    expect(time.window.clearTimeout).not.toHaveBeenCalled();
    time.tick(699);
    expect(activity.active).toBeTrue();
    expect(time.timers.size).toBe(1);
    time.tick(1);
    expect(activity.active).toBeFalse();
    expect(onChange.calls.allArgs()).toEqual([[true], [false]]);
    expect(time.timers.size).toBe(0);
  });

  it("clears handle zero and retires a disposed controller without callbacks", () => {
    const time = clock();
    const onChange = jasmine.createSpy("visibility");
    const activity = new ScrollbarActivity({ window: time.window, onChange });
    activity.reveal();
    activity.clear();
    expect(time.window.clearTimeout).toHaveBeenCalledWith(0);
    expect(onChange.calls.allArgs()).toEqual([[true], [false]]);
    activity.reveal();
    activity.dispose();
    activity.reveal();
    time.tick(2000);
    expect(activity.active).toBeFalse();
    expect(onChange.calls.allArgs()).toEqual([[true], [false], [true]]);
    expect(time.timers.size).toBe(0);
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
    const onScroll = jasmine.createSpy("scroll");
    const onDragChange = jasmine.createSpy("drag");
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
    spyOn(component.element, "getBoundingClientRect").and.returnValue({ top: 10, left: 10 });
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

  for (const orientation of ["vertical", "horizontal"]) {
    it(`jumps immediately to the ${orientation} track click with a minimum-size thumb`, () => {
      const { component, onScroll, onDragChange } = bar(orientation);
      pointer(component, component.element, 50);
      expect(component.thumbSize).toBe(20);
      expect(onScroll).toHaveBeenCalledOnceWith(450, { jump: true });
      expect(component.metrics.position).toBe(450);
      expect(onDragChange).toHaveBeenCalledWith(true, 0);
      pointer(component, component.element, 100, "pointermove");
      expect(onScroll).toHaveBeenCalledWith(900, { jump: false });
      pointer(component, component.element, 0, "pointermove");
      expect(onScroll).toHaveBeenCalledWith(0, { jump: false });
      expect(component.element.getBoundingClientRect).toHaveBeenCalledTimes(1);
    });

    it(`claims the ${orientation} thumb without changing its grab offset`, () => {
      const { component, onScroll } = bar(orientation, { position: 450 });
      pointer(component, component.thumb, 45);
      expect(onScroll).toHaveBeenCalledOnceWith(450, { jump: false });
      pointer(component, component.element, 53, "pointermove");
      expect(onScroll).toHaveBeenCalledWith(540, { jump: false });
    });
  }

  it("keeps fractional huge-document offsets out of native scroll dimensions", () => {
    const { component } = bar("vertical", { extent: 1e12, position: 10498244.805 });
    expect(component.metrics.position).toBe(10498244.805);
    expect(component.element.scrollHeight).toBeLessThan(1000);
    const bounds = component.element.getBoundingClientRect;
    component.updatePosition(10498244.825);
    expect(bounds).not.toHaveBeenCalled();
    expect(component.metrics.position).toBe(10498244.825);
    expect(component.element.tabIndex).toBe(-1);
  });

  it("releases an active gesture exactly once on destruction", () => {
    const { component, onDragChange, onScroll } = bar();
    pointer(component, component.element, 50);
    component.destroy();
    component.destroy();
    pointer(component, component.element, 80, "pointermove");
    expect(onDragChange.calls.allArgs()).toEqual([
      [true, 0],
      [false, 450],
    ]);
    expect(onScroll).toHaveBeenCalledTimes(1);
  });

  it("ignores release and cancellation from unrelated or retired pointers", () => {
    const { component, onDragChange } = bar();
    pointer(component, component.element, 50);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
      component.element.dispatchEvent(new PointerEvent(type, { pointerId: 2 }));
    expect(component.drag.id).toBe(1);
    expect(onDragChange).toHaveBeenCalledTimes(1);
    component.element.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }));
    expect(component.drag).toBeNull();
    expect(onDragChange).toHaveBeenCalledTimes(2);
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
    jasmine.attachToDOM(fixture);
    fixtures.push(fixture);
    const controller = lumine.scrollbars.attach(element, { layout: "overlay", ...options });
    components.push(controller);
    measure(controller);
    return { fixture, element, content, controller };
  }

  it("fits the thumb to a resized track before the next document batch", () => {
    const { fixture, controller } = scrollport({ policy: "always" });
    for (const width of [180, 400, 300]) {
      fixture.style.width = width + "px";
      controller.manager.resizePort(controller);
      expect(controller.horizontal.metrics.viewport).toBe(width);
      expect(controller.horizontal.thumbSize).toBeCloseTo(((width - 10) * width) / 900, 1);
    }
  });

  it("overlays a DOM scrollport without wrapping content or reserving a native gutter", () => {
    const { fixture, element, content, controller } = scrollport();
    expect(element.parentElement).toBe(fixture);
    expect(element.firstElementChild).toBe(content);
    expect(element.offsetWidth).toBe(element.clientWidth);
    expect(controller.layer.parentElement).toBe(fixture);
    expect(controller.layer.getBoundingClientRect().width).toBe(300);
    expect(controller.vertical.element.getBoundingClientRect().right).toBe(
      element.getBoundingClientRect().right,
    );
    expect(controller.horizontal.metrics.trackSize).toBe(290);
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
        expect(port.width).not.toBe(initial.width);
        expect(port.height).not.toBe(initial.height);
        expect(controller.geometry).toBe(published);
        expect(vertical.top).toBe(top);
        expect(vertical.bottom).toBe(bottom);
        expect(horizontal.bottom).toBe(bottom);
        if (direction === "rtl") {
          expect(vertical.left).toBe(left);
          expect(horizontal.left).toBe(vertical.right);
          expect(horizontal.right).toBe(right);
        } else {
          expect(vertical.right).toBe(right);
          expect(horizontal.left).toBe(left);
          expect(horizontal.right).toBe(vertical.left);
        }
      }
    });
  }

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

    expect(getComputedStyle(element).anchorName).toBe("--authored-scrollport");
    expect(element.style.anchorName).toBe("");
    expect(dependent.getBoundingClientRect().left).toBe(element.getBoundingClientRect().right);
    expect(dependent.getBoundingClientRect().top).toBe(element.getBoundingClientRect().bottom);

    controller.destroy();
    fixture.style.width = "240px";
    expect(controller.layer.isConnected).toBeFalse();
    expect(getComputedStyle(element).anchorName).toBe("--authored-scrollport");
    expect(dependent.getBoundingClientRect().left).toBe(element.getBoundingClientRect().right);
    expect(dependent.getBoundingClientRect().top).toBe(element.getBoundingClientRect().bottom);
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
        expect(vertical.height).toBe(bounds.height);
        expect(vertical.bottom).toBe(bounds.bottom);
        expect(horizontal.width).toBe(element.clientWidth - (layout === "overlay" ? 10 : 0));
        expect(direction === "rtl" ? horizontal.left : horizontal.right).toBe(
          direction === "rtl" ? vertical.right : vertical.left,
        );
        const geometry = lumine.scrollbars.getGeometry(element);
        expect(geometry.verticalTrackSize).toBe(vertical.height);
        expect(geometry.horizontalTrackSize).toBe(horizontal.width);
        expect(geometry.viewportHeight).toBe(bounds.height - (layout === "gutter" ? 10 : 0));
        const x = vertical.left + vertical.width / 2;
        const y = bounds.bottom - 2;
        const cornerTarget = document.elementFromPoint(x, y);
        expect(cornerTarget).toBe(controller.vertical.element);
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
        expect(element.scrollTop).toBe(element.scrollHeight - element.clientHeight);
        expect(element.scrollLeft).toBe(0);
        element.scrollTo({ top: element.scrollHeight, left: direction === "rtl" ? -10000 : 10000 });
        controller.syncPosition();
        const thumb = controller.vertical.thumb.getBoundingClientRect();
        expect(thumb.bottom).toBeCloseTo(bounds.bottom, 0);
        const target = document.elementFromPoint(
          vertical.left + vertical.width / 2,
          bounds.bottom - 2,
        );
        expect(target).toBe(controller.vertical.thumb);
        expect(controller.horizontal.element.contains(target)).toBeFalse();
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
        expect(vertical.left).toBe(edge === "left" ? bounds.left : bounds.right - 10);
        expect(horizontal.left).toBe(bounds.left + (edge === "left" ? 10 : 0));
        expect(horizontal.right).toBe(bounds.right - (edge === "right" ? 10 : 0));
        element.scrollTop = element.scrollHeight;
        controller.syncPosition();
        const target = document.elementFromPoint(
          vertical.left + vertical.width / 2,
          vertical.bottom - 2,
        );
        expect(target).toBe(controller.vertical.thumb);
        expect(controller.horizontal.element.contains(target)).toBeFalse();
      });
    }

    for (const kind of ["document", "panel"]) {
      it(`keeps the visible ${direction} ${kind} vertical slot consistent when only X overflows`, () => {
        const { element, content, controller } = scrollport({ kind, policy: "always" });
        element.style.direction = direction;
        content.style.height = "20px";
        measure(controller);
        expect(controller.geometry.canScrollVertically).toBeFalse();
        expect(controller.geometry.canScrollHorizontally).toBeTrue();
        const bounds = element.getBoundingClientRect();
        const horizontal = controller.horizontal.element.getBoundingClientRect();
        const size = kind === "document" ? 10 : 0;
        expect(horizontal.width).toBe(element.clientWidth - size);
        expect(horizontal.left).toBe(bounds.left + (direction === "rtl" ? size : 0));
        expect(getComputedStyle(controller.vertical.element).visibility).toBe(
          kind === "document" ? "visible" : "hidden",
        );
        expect(lumine.scrollbars.getGeometry(element).horizontalTrackSize).toBe(horizontal.width);
      });
    }
  }

  it("updates only the thumb during ordinary DOM scrolling", () => {
    const { element, controller } = scrollport();
    const measure = spyOn(controller, "read").and.callThrough();
    element.scrollTop = 100;
    element.dispatchEvent(new Event("scroll"));
    expect(controller.vertical.metrics.position).toBe(100);
    expect(measure).not.toHaveBeenCalled();
    expect(controller.vertical.thumb.style.transform).not.toBe("translateY(0px)");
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

  it("routes rail wheels through authored scrollport handlers and preserves cancellation", () => {
    const { fixture, element, controller } = scrollport();
    const owner = jasmine.createSpy("owned wheel").and.callFake((event) => {
      expect(event.target).toBe(element);
      event.preventDefault();
    });
    const ancestor = jasmine.createSpy("ancestor wheel");
    element.addEventListener("wheel", owner);
    fixture.addEventListener("wheel", ancestor);
    const event = wheel(controller.vertical.thumb);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(ancestor).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBeTrue();
    expect(element.scrollTop).toBe(0);
  });

  it("respects authored wheel ownership without applying a host's scroll twice", () => {
    const { fixture, element, controller } = scrollport();
    const host = jasmine.createSpy("custom wheel host").and.callFake((event) => {
      element.scrollTop += 15;
      event.preventDefault();
    });
    fixture.addEventListener("wheel", host);
    wheel(controller.vertical.element);
    expect(host).toHaveBeenCalledTimes(1);
    expect(element.scrollTop).toBe(15);
  });

  it("respects ancestor capture ownership before forwarding a rail wheel", () => {
    const { fixture, element, controller } = scrollport();
    const owner = jasmine.createSpy("owned wheel");
    const capture = jasmine.createSpy("capture host").and.callFake((event) => {
      element.scrollTop += 15;
      event.preventDefault();
    });
    element.addEventListener("wheel", owner);
    fixture.addEventListener("wheel", capture, { capture: true });
    wheel(controller.vertical.thumb);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(owner).not.toHaveBeenCalled();
    expect(element.scrollTop).toBe(15);
  });

  it("ignores a rail whose owner was adopted into an inert document before cleanup", () => {
    const { element, controller } = scrollport();
    const retiredDocument = document.implementation.createHTMLDocument("");
    retiredDocument.body.appendChild(element);
    expect(() => wheel(controller.vertical.thumb)).not.toThrow();
    expect(element.scrollTop).toBe(0);
  });

  it("does not apply a native default after an authored handler retires its controller", () => {
    const { element, controller } = scrollport();
    element.addEventListener("wheel", () => controller.destroy());
    wheel(controller.vertical.thumb);
    expect(element.scrollTop).toBe(0);
  });

  it("preserves a nested scrollport's propagation stop before an ancestor editor", () => {
    const { fixture, element, controller } = scrollport();
    const ancestor = jasmine.createSpy("ancestor editor");
    element.addEventListener("wheel", (event) => event.stopPropagation());
    fixture.addEventListener("wheel", ancestor);
    wheel(controller.vertical.thumb);
    expect(element.scrollTop).toBe(40);
    expect(ancestor).not.toHaveBeenCalled();
  });

  for (const [mode, expected] of [
    [0, 2],
    [1, 40],
    [2, 360],
  ]) {
    it(`normalizes native rail wheel mode ${mode} without reading layout`, () => {
      const { element, controller } = scrollport();
      element.style.lineHeight = "20px";
      measure(controller);
      const style = spyOn(window, "getComputedStyle").and.callThrough();
      const read = spyOn(controller, "read").and.callThrough();
      wheel(controller.vertical.thumb, { deltaY: 2, deltaMode: mode });
      expect(element.scrollTop).toBe(expected);
      expect(style).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });
  }

  it("preserves horizontal and Shift wheel motion on native rails", () => {
    const { element, controller } = scrollport();
    wheel(controller.horizontal.element, { deltaX: 30, deltaY: 0 });
    expect(element.scrollLeft).toBe(30);
    wheel(controller.vertical.thumb, { deltaY: 25, shiftKey: true });
    const mac = /Mac/i.test(navigator.platform);
    expect(element.scrollLeft).toBe(mac ? 30 : 55);
    expect(element.scrollTop).toBe(mac ? 25 : 0);
  });

  it("removes the wheel bridge with a retired controller", () => {
    const { element, controller } = scrollport();
    const thumb = controller.vertical.thumb;
    controller.destroy();
    wheel(thumb);
    expect(element.scrollTop).toBe(0);
  });

  it("reserves space only for overflowing inline axes and detaches an empty gutter", () => {
    const { element, content, controller } = scrollport({ layout: "gutter" });
    content.style.cssText = "width:100%;height:20px";
    measure(controller);
    const visibility = (bar) => getComputedStyle(bar.element).visibility;
    expect(element.clientWidth).toBe(300);
    expect(element.clientHeight).toBe(180);
    expect(controller.layer.parentNode).toBeNull();
    expect(controller.vertical.element.isConnected).toBeFalse();
    expect(controller.horizontal.element.isConnected).toBeFalse();
    content.style.height = "1000px";
    measure(controller);
    expect(element.clientWidth).toBe(290);
    expect(element.clientHeight).toBe(180);
    expect(controller.geometry.viewportWidth).toBe(290);
    expect(controller.vertical.metrics.trackSize).toBe(180);
    expect(controller.layer.classList.contains("is-persistent")).toBeTrue();
    expect(visibility(controller.vertical)).toBe("visible");
    expect(visibility(controller.horizontal)).toBe("hidden");
    expect(controller.vertical.element.getBoundingClientRect().left).toBe(
      element.getBoundingClientRect().left + element.clientWidth,
    );
    content.style.width = "900px";
    measure(controller);
    expect(element.clientHeight).toBe(170);
    expect(controller.horizontal.metrics.trackSize).toBe(290);
    expect(controller.vertical.metrics.trackSize).toBe(180);
    const bounds = element.getBoundingClientRect();
    const corner = document.elementFromPoint(bounds.right - 2, bounds.bottom - 2);
    expect(controller.vertical.element.contains(corner)).toBeTrue();
    expect(controller.horizontal.element.contains(corner)).toBeFalse();
    content.style.cssText = "width:100%;height:20px";
    measure(controller);
    expect(element.clientWidth).toBe(300);
    expect(element.clientHeight).toBe(180);
    expect(controller.layer.parentNode).toBeNull();
    expect(controller.vertical.element.isConnected).toBeFalse();
    expect(controller.horizontal.element.isConnected).toBeFalse();
  });

  it("reports the same full-height gutter track before and after attaching bordered content", () => {
    const { element, controller } = scrollport({ layout: "gutter" });
    controller.destroy();
    element.dataset.scrollbarLayout = "gutter";
    element.style.border = "3px solid transparent";
    element.style.padding = "4px";
    const before = lumine.scrollbars.getGeometry(element);
    expect(before.verticalTrackSize).toBe(element.clientHeight + 10);
    expect(before.verticalTrackSize).toBe(element.offsetHeight - 6);
    const replacement = lumine.scrollbars.attach(element);
    components.push(replacement);
    replacement.write(replacement.read());
    expect(lumine.scrollbars.getGeometry(element)).toEqual(before);
    expect(replacement.vertical.element.getBoundingClientRect().bottom).toBe(
      element.getBoundingClientRect().bottom - 3,
    );
  });

  it("uses overlay only for primary ports and keeps nested or modal content in gutters", () => {
    const { fixture, element, content } = scrollport();
    fixture.className = "item-views";
    expect(scrollbarPresentation(element).layout).toBe("overlay");
    expect(scrollbarPresentation(element).policy).toBe("always");
    const nested = document.createElement("div");
    nested.style.overflow = "auto";
    content.appendChild(nested);
    expect(scrollbarPresentation(nested).layout).toBe("gutter");
    element.dataset.scrollbarLayout = "overlay";
    expect(scrollbarPresentation(nested).layout).toBe("gutter");
    delete element.dataset.scrollbarLayout;
    fixture.classList.add("panel", "modal");
    expect(scrollbarPresentation(element).layout).toBe("gutter");
    expect(scrollbarPresentation(element).policy).toBe("always");
  });

  it("puts the RTL horizontal rail after the left gutter and reaches the right edge", () => {
    const { element, controller } = scrollport({ layout: "gutter" });
    element.style.direction = "rtl";
    measure(controller);
    const rect = controller.horizontal.element.getBoundingClientRect();
    const outer = element.getBoundingClientRect();
    expect(rect.left).toBe(outer.left + 10);
    expect(rect.right).toBe(outer.right);
    const target = document.elementFromPoint(rect.right - 2, rect.top + 5);
    expect(controller.horizontal.element.contains(target)).toBeTrue();
  });

  it("uses a utility panel preset in the center without leaking it into nested ports", () => {
    const { fixture, element, content, controller } = scrollport();
    fixture.className = "item-views";
    fixture.dataset.scrollbarKind = "panel";
    expect(scrollbarPresentation(element).kind).toBe("panel");
    expect(scrollbarPresentation(element).layout).toBe("overlay");
    expect(scrollbarPresentation(element).policy).toBe("hover");
    measure(controller);
    expect(controller.layer.classList.contains("is-document")).toBeFalse();
    expect(controller.layer.classList.contains("is-persistent")).toBeFalse();
    const nested = document.createElement("div");
    nested.style.cssText = "width:100px;height:40px;overflow:auto";
    content.appendChild(nested);
    expect(scrollbarPresentation(nested).kind).toBe("inline");
    expect(scrollbarPresentation(nested).layout).toBe("gutter");
    expect(scrollbarPresentation(nested).policy).toBe("always");
    element.dataset.scrollbarKind = "document";
    measure(controller);
    expect(controller.layer.classList.contains("is-document")).toBeTrue();
    expect(controller.layer.classList.contains("is-persistent")).toBeTrue();
  });

  it("reveals a panel for navigation rather than static focus without changing viewport dimensions", () => {
    const { element, content, controller } = scrollport({ kind: "panel" });
    const input = document.createElement("input");
    content.appendChild(input);
    const before = [element.clientWidth, element.clientHeight];
    input.focus();
    spyOn(controller.owner, "matches").and.returnValue(false);
    spyOn(controller.layer, "matches").and.returnValue(false);
    controller.syncVisibility();
    expect(controller.layer.classList.contains("is-revealed")).toBeFalse();
    expect(lumine.scrollbars.reveal(element)).toBeTrue();
    expect(controller.layer.classList.contains("is-revealed")).toBeTrue();
    expect([element.clientWidth, element.clientHeight]).toEqual(before);
  });

  it("retains hover and dragging after activity expires without measuring or publishing geometry", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    let hover = true;
    const matches = controller.owner.matches;
    spyOn(controller.owner, "matches").and.callFake((selector) =>
      selector === ":hover" ? hover : matches.call(controller.owner, selector),
    );
    spyOn(controller.layer, "matches").and.returnValue(false);
    spyOn(controller, "read").and.callThrough();
    const callback = jasmine.createSpy("geometry");
    controller.callbacks.add(callback);
    const geometry = controller.publicGeometry;
    for (let index = 0; index < 100; index++) lumine.scrollbars.reveal(element);
    controller.activity.clear();
    expect(controller.layer.classList.contains("is-revealed")).toBeTrue();
    hover = false;
    controller.vertical.drag = { id: 1 };
    controller.syncVisibility();
    expect(controller.layer.classList.contains("is-revealed")).toBeTrue();
    controller.vertical.drag = null;
    controller.syncVisibility();
    expect(controller.layer.classList.contains("is-revealed")).toBeFalse();
    expect(controller.publicGeometry).toBe(geometry);
    expect(controller.read).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("projects native scrolling without starting navigation activity", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    spyOn(controller.activity, "reveal").and.callThrough();
    element.scrollTop = 100;
    element.dispatchEvent(new Event("scroll"));
    expect(controller.vertical.metrics.position).toBe(100);
    element.dispatchEvent(new Event("scroll"));
    element.scrollLeft = 100;
    element.dispatchEvent(new Event("scroll"));
    expect(controller.horizontal.metrics.position).toBe(100);
    expect(controller.activity.reveal).not.toHaveBeenCalled();
    expect(controller.activity.active).toBeFalse();
  });

  it("does not renew or cancel navigation activity when either axis scrolls", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    spyOn(window.performance, "now").and.callFake(() => Date.now());
    lumine.scrollbars.reveal(element);
    advanceClock(600);
    element.scrollTop = 100;
    element.scrollLeft = 100;
    element.dispatchEvent(new Event("scroll"));
    expect(controller.activity.active).toBeTrue();
    advanceClock(100);
    expect(controller.activity.active).toBeFalse();
    expect(controller.vertical.metrics.position).toBe(100);
    expect(controller.horizontal.metrics.position).toBe(100);
  });

  it("routes common select-list navigation to its actual list scrollport", async () => {
    const list = lumine.workspace.buildSelectList({
      items: ["one", "two"],
      renderItem: (item) => ({ primary: item }),
    });
    const element = list.getElement();
    jasmine.attachToDOM(element);
    fixtures.push(element);
    components.push({ destroy: () => list.destroy() });
    await list.setQuery("");
    spyOn(lumine.scrollbars, "reveal").and.callThrough();
    for (const command of [
      "core:move-up",
      "core:move-down",
      "core:move-to-top",
      "core:move-to-bottom",
    ])
      lumine.commands.dispatch(element, command);
    expect(lumine.scrollbars.reveal).toHaveBeenCalledTimes(4);
    for (const call of lumine.scrollbars.reveal.calls.allArgs())
      expect(call).toEqual([list.component.refs.items]);
    lumine.commands.dispatch(element, "unknown:navigation");
    expect(lumine.scrollbars.reveal).toHaveBeenCalledTimes(4);
  });

  it("allocates no activity timer for persistent, gutter or nonoverflowing surfaces", () => {
    for (const options of [{ kind: "document" }, { layout: "gutter" }, { kind: "panel" }]) {
      const { element, content, controller } = scrollport(options);
      if (options.kind === "panel") {
        content.style.cssText = "width:10px;height:10px";
        measure(controller);
      }
      expect(lumine.scrollbars.reveal(element)).toBeFalse();
      expect(controller.activity).toBeFalsy();
    }
  });

  it("retains navigation activity when expanding a fitting panel introduces overflow", () => {
    const { element, content, controller } = scrollport({ kind: "panel" });
    content.style.cssText = "width:10px;height:10px";
    measure(controller);
    expect(lumine.scrollbars.reveal(element)).toBeFalse();
    expect(controller.activity).toBeFalsy();
    content.style.height = "1000px";
    measure(controller);
    expect(controller.activity.active).toBeTrue();
    expect(controller.layer.classList.contains("is-revealed")).toBeTrue();
  });

  it("retains accepted navigation when a hidden panel becomes visible before its next measurement", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    element.hidden = true;
    measure(controller);
    expect(controller.geometry.visible).toBeFalse();
    expect(controller.activity).toBeFalsy();
    const commands = lumine.scrollbars.navigationCommands(element, {
      "test:show-panel": () => {
        element.hidden = false;
      },
    });
    const read = spyOn(controller, "read").and.callThrough();
    commands["test:show-panel"]();
    expect(read).not.toHaveBeenCalled();
    expect(controller.activity).toBeFalsy();
    measure(controller);
    expect(controller.geometry.visible).toBeTrue();
    expect(controller.activity.active).toBeTrue();
  });

  it("disposes activity when hidden, made persistent or detached", () => {
    const { element, controller } = scrollport({ kind: "panel" });
    lumine.scrollbars.reveal(element);
    const activity = controller.activity;
    element.hidden = true;
    measure(controller);
    expect(activity.disposed).toBeTrue();
    expect(activity.timer).toBeNull();
    element.hidden = false;
    measure(controller);
    lumine.scrollbars.reveal(element);
    const next = controller.activity;
    controller.options.policy = "always";
    measure(controller);
    expect(next.disposed).toBeTrue();
    expect(lumine.scrollbars.reveal(element)).toBeFalse();
    controller.options.policy = "hover";
    measure(controller);
    const last = controller.activity;
    lumine.scrollbars.reveal(element);
    controller.destroy();
    expect(last.disposed).toBeTrue();
    expect(last.timer).toBeNull();
  });

  it("places RTL menu tracks on the left and maps negative native horizontal offsets", () => {
    const { element, controller } = scrollport();
    element.style.direction = "rtl";
    measure(controller);
    expect(controller.layer.classList.contains("is-left")).toBeTrue();
    expect(controller.horizontal.metrics.position).toBe(600);
    element.scrollLeft = -300;
    element.dispatchEvent(new Event("scroll"));
    expect(controller.horizontal.metrics.position).toBe(300);
  });

  it("keeps fixed popup tracks in their own stacking context and actual hit region", () => {
    const { fixture, element, controller } = scrollport();
    fixture.style.zIndex = "99999";
    fixture.style.position = "fixed";
    element.style.cssText =
      "position:fixed;left:40px;top:40px;width:200px;height:100px;overflow:auto";
    measure(controller);
    controller.layer.classList.add("is-revealed");
    expect(controller.layer.parentElement).toBe(fixture);
    expect(element.nextSibling).toBe(controller.layer);
    const rect = controller.vertical.element.getBoundingClientRect();
    const target = document.elementFromPoint(rect.left + 5, rect.top + 60);
    expect(controller.vertical.element.contains(target)).toBeTrue();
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
    expect(rect.top).toBe(element.getBoundingClientRect().top);
    expect(rect.height).toBe(180);
    const target = document.elementFromPoint(rect.right - 3, rect.top + 40);
    expect(track.contains(target)).toBeTrue();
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
    expect(element.scrollTop).toBe(element.scrollHeight - element.clientHeight);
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
    expect(controller.vertical.element.contains(target)).toBeTrue();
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
    expect(list.isConnected).toBeTrue();
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(select.value).toBe("0");
  });

  it("keeps marker geometry independent of the active editor", () => {
    const { element } = scrollport();
    const geometry = lumine.scrollbars.getGeometry(element);
    expect(geometry.viewportWidth).toBe(300);
    expect(geometry.viewportHeight).toBe(180);
    expect(geometry.scrollHeight).toBe(1010);
    expect(geometry.verticalSize).toBe(10);
  });

  it("resolves relative theme thickness before computing layout and hit areas", () => {
    const { element, controller } = scrollport();
    element.style.fontSize = "20px";
    element.style.setProperty("--scrollbar-size", "1em");
    measure(controller);
    expect(lumine.scrollbars.getGeometry(element).verticalSize).toBe(20);
    expect(controller.vertical.element.style.width).toBe("20px");
    expect(controller.horizontal.metrics.trackSize).toBe(280);
  });

  it("keeps inert documents free of presentation state and binds after adoption", async () => {
    const inert = document.implementation.createHTMLDocument("Detached output");
    const element = inert.createElement("div");
    element.style.cssText = "width:300px;height:180px;overflow:auto";
    const content = inert.createElement("div");
    content.style.cssText = "width:900px;height:1000px";
    element.appendChild(content);
    inert.body.appendChild(element);
    expect(lumine.scrollbars.attach(element)).toBeNull();
    expect(lumine.scrollbars.getVerticalTrack(element)).toBeNull();
    expect(lumine.scrollbars.getGeometry(element).verticalSize).toBe(10);
    const callback = jasmine.createSpy("inert output geometry");
    const subscription = lumine.scrollbars.observe(element, callback);
    components.push({ destroy: () => subscription.dispose() });
    jasmine.attachToDOM(document.adoptNode(element));
    fixtures.push(element);
    await flush();
    await flush();
    expect(lumine.scrollbars.getVerticalTrack(element).ownerDocument).toBe(document);
    expect(callback.calls.mostRecent().args[0].scrollHeight).toBe(1000);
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
    jasmine.attachToDOM(host);
    fixtures.push(host);
    await flush();
    expect(host.lastElementChild).toBe(table);
    cell.textContent = "documentation".repeat(60);
    await flush();
    expect(table.scrollWidth).toBeGreaterThan(table.clientWidth);
    expect(table.classList.contains("lumine-scrollport-gutter")).toBeTrue();
    const thumb = host.querySelector(".horizontal.is-scrollable > .scrollbar-thumb");
    expect(thumb).not.toBeNull();
    expect(table.rows[0]).toBe(row);
    expect(table.querySelector("[data-scrollbar-chrome]")).toBeNull();
    // A renderer can retain the table while syncing its attributes and
    // siblings with pristine Markdown output.
    table.removeAttribute("class");
    table.removeAttribute("style");
    table.style.cssText = "display:block;width:max-content;max-width:100%;overflow:auto";
    host.replaceChildren(table);
    await flush();
    expect(table.classList.contains("lumine-scrollport-gutter")).toBeTrue();
    expect(host.querySelectorAll(".horizontal.is-scrollable")).toHaveSize(1);
    cell.textContent = "short";
    await flush();
    expect(host.lastElementChild).toBe(table);
    table.remove();
    await flush();
    expect(host.querySelector("[data-scrollbar-chrome]")).toBeNull();
  });

  it("skips detached icon cleanup but discovers the row when mounted again", async () => {
    const { content, controller } = scrollport();
    const row = document.createElement("div");
    const icon = document.createElement("span");
    icon.className = "icon icon-file";
    row.appendChild(icon);
    content.appendChild(row);
    await flush();
    const addRoot = spyOn(controller.manager, "addRoot").and.callThrough();
    row.remove();
    icon.classList.remove("icon-file");
    icon.style.color = "red";
    const temporary = document.createElement("div");
    content.appendChild(temporary);
    temporary.remove();
    await flush();
    expect(addRoot).not.toHaveBeenCalledWith(icon);
    expect(addRoot).not.toHaveBeenCalledWith(temporary);
    row.style.cssText = "height:20px;overflow:auto";
    content.appendChild(row);
    await flush();
    expect(controller.manager.controllers.has(row)).toBeTrue();
    row.remove();
    await flush();
    expect(controller.manager.controllers.has(row)).toBeFalse();
  });

  it("retains authored stacking when a disconnected scrollport gets new chrome", async () => {
    const { fixture, element, controller } = scrollport();
    element.dataset.scrollbarKind = "panel";
    element.dataset.scrollbarZIndex = "101";
    measure(controller);
    expect(controller.layer.style.zIndex).toBe("101");
    fixture.remove();
    await flush();
    await flush();
    expect(controller.destroyed).toBeTrue();
    jasmine.attachToDOM(fixture);
    await flush();
    await flush();
    const restored = lumine.scrollbars.documents.get(document)?.controllers.get(element);
    expect(restored).toBeDefined();
    expect(restored).not.toBe(controller);
    components.push(restored);
    expect(restored.layer.style.zIndex).toBe("101");
    expect(restored.geometry.layout).toBe("overlay");
    expect(restored.layer.classList.contains("is-persistent")).toBeFalse();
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
      jasmine.attachToDOM(element);
      fixtures.push(element);
      await flush();
      await flush();
      const controller = lumine.scrollbars.documents.get(document)?.controllers.get(element);
      expect(controller).toBeDefined();
      components.push(controller);
      expect(controller.geometry.layout).toBe(layout);
      expect(controller.geometry.canScrollVertically).toBeTrue();
    });
  }

  it("publishes geometry changes independently of scroll position and supports multiple consumers", async () => {
    const { element, content, controller } = scrollport();
    const first = jasmine.createSpy("first geometry consumer");
    const second = jasmine.createSpy("second geometry consumer");
    const subscriptions = [
      lumine.scrollbars.observe(element, first),
      lumine.scrollbars.observe(element, second),
    ];
    components.push({
      destroy: () => subscriptions.forEach((subscription) => subscription.dispose()),
    });
    expect(first).toHaveBeenCalledTimes(1);
    element.scrollTop = 200;
    element.dispatchEvent(new Event("scroll"));
    await flush();
    expect(first).toHaveBeenCalledTimes(1);
    content.style.height = "1400px";
    controller.refresh();
    await flush();
    await flush();
    expect(first.calls.mostRecent().args[0].scrollHeight).toBe(1410);
    expect(second.calls.mostRecent().args[0].scrollHeight).toBe(1410);
    subscriptions[0].dispose();
    content.style.height = "1600px";
    controller.refresh();
    await flush();
    await flush();
    expect(first.calls.mostRecent().args[0].scrollHeight).toBe(1410);
    expect(second.calls.mostRecent().args[0].scrollHeight).toBe(1610);
  });

  it("rebinds identical geometry to an adopted document without restoring native chrome", async () => {
    const { element, controller } = scrollport();
    element.style.width = "300px";
    element.style.height = "180px";
    const callback = jasmine.createSpy("adopted geometry");
    const subscription = lumine.scrollbars.observe(element, callback);
    const frame = document.createElement("iframe");
    jasmine.attachToDOM(frame);
    fixtures.push(frame);
    const targetDocument = frame.contentDocument;
    targetDocument.body.appendChild(targetDocument.adoptNode(element));
    try {
      await flush();
      await flush();
      const track = lumine.scrollbars.getVerticalTrack(element);
      expect(track.ownerDocument).toBe(targetDocument);
      expect(controller.destroyed).toBeTrue();
      expect(element.style.scrollbarWidth).toBe("none");
      expect(callback.calls.count()).toBeGreaterThan(1);
      expect(callback.calls.mostRecent().args[0].viewportWidth).toBe(300);
    } finally {
      subscription.dispose();
      lumine.scrollbars.releaseDocument(targetDocument);
    }
  });
});
