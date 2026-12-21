const path = require("node:path");
const fs = require("node:fs");
const { ipcRenderer } = require("electron");
const { DOMScrollbarManager } = require("../src/overlay-scrollbar");

describe("DOM scrollbar navigation", () => {
  let element, content, controller, binding, originalKeys;

  beforeEach(() => {
    spyOn(window.performance, "now").and.callFake(() => Date.now());
    element = document.createElement("div");
    element.tabIndex = -1;
    element.dataset.scrollbarKind = "panel";
    element.style.cssText = "position:fixed;left:-1000px;width:240px;height:140px;overflow:auto";
    content = document.createElement("div");
    content.style.cssText = "width:700px;height:1500px;line-height:20px";
    element.append(content);
    jasmine.attachToDOM(element);
    originalKeys = lumine.keymaps.add(
      "scrollbar-dom-navigation-core-spec",
      lumine.keymaps.readKeymap(
        path.join(lumine.application.getResourcePath(), "keymaps", "base.json"),
      ),
    );
    binding = lumine.scrollbars.bindNavigation(element);
    controller = lumine.scrollbars.documents.get(document).controllers.get(element);
    for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
    controller.activity.clear();
  });

  afterEach(() => {
    binding.dispose();
    originalKeys.dispose();
    controller.dispose();
    element.remove();
  });

  function revealed() {
    return controller.activity.active;
  }

  function sendKey(target, type, key, options = {}) {
    const event = new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      altKey: true,
      code: key,
      key,
      ...options,
    });
    target.dispatchEvent(event);
    return event;
  }

  function enableMotion() {
    lumine.config.set("editor.smoothScrolling", true);
    const media = window.matchMedia.bind(window);
    spyOn(window, "matchMedia").and.callFake((query) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches: false } : media(query),
    );
  }

  describe("owned wheel gestures", () => {
    let paint;
    beforeEach(() => {
      binding.dispose();
      paint = jasmine.createSpy();
      binding = lumine.scrollbars.bindNavigation(element, {
        wheel: { getLineHeight: () => 20 },
        onScroll: paint,
      });
      lumine.config.set("editor.wheelScrollMultiplier", 0.5);
      lumine.config.set("editor.altWheelScrollMultiplier", 4);
    });

    function wheel(deltaY, options = {}) {
      const event = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY,
        ...options,
      });
      content.dispatchEvent(event);
      return event.defaultPrevented;
    }

    it("leaves zoom, non-cancellable events and edges to the parent", () => {
      content.classList.add("lumine-scrollport");
      expect(wheel(100)).toBeFalse();
      content.classList.remove("lumine-scrollport");
      const field = document.createElement("input");
      field.type = "range";
      field.disabled = true;
      content.append(field);
      expect(
        field.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 30, cancelable: true, bubbles: true }),
        ),
      ).toBeTrue();
      expect(wheel(-100)).toBeFalse();
      expect(wheel(100, { ctrlKey: true })).toBeFalse();
      expect(wheel(100, { cancelable: false })).toBeFalse();
      content.addEventListener("wheel", (e) => e.preventDefault(), { once: true });
      wheel(100);
      expect(binding.active).toBeFalse();
      expect(paint).not.toHaveBeenCalled();
    });

    it("keeps the original wheel distance when the text editor multiplier changes", async () => {
      enableMotion();
      for (const multiplier of [0.1, 0.5, 3]) {
        lumine.config.set("editor.wheelScrollMultiplier", multiplier);
        const start = element.scrollTop;
        expect(wheel(100)).toBeTrue();
        await binding.finished;
        expect(element.scrollTop - start).toBeNear(100);
      }
    });

    it("respects popup direction and leaves clipped axes alone", async () => {
      element.style.direction = "rtl";
      expect(wheel(0, { deltaX: -12 })).toBeTrue();
      await binding.finished;
      expect(element.scrollLeft).toBeNear(-12);
      element.style.overflowX = "hidden";
      expect(wheel(0, { deltaX: -12 })).toBeFalse();
      expect(wheel(12)).toBeTrue();
      await binding.finished;
      expect(element.scrollLeft).toBeNear(-12);
      expect(element.scrollTop).toBeNear(12);
    });

    it("retains fractional deltas across frames and paints both axes together", async () => {
      enableMotion();
      for (let frame = 0; frame < 4; frame++) {
        expect(wheel(1.25, { deltaX: 2 })).toBeTrue();
        const finished = binding.finished;
        expect(wheel(1.25, { deltaX: 2 })).toBeTrue();
        expect(binding.finished).toBe(finished);
        await finished;
        expect(paint).toHaveBeenCalledTimes(frame + 1);
      }
      expect(element.scrollTop).toBeNear(10);
      expect(element.scrollLeft).toBeNear(16);
      expect(controller.scrollTop).toBe(element.scrollTop);
      expect(controller.scrollLeft).toBe(element.scrollLeft);
      expect(paint).toHaveBeenCalledWith(element.scrollTop, element.scrollLeft);
    });

    it("applies line units and Alt speed exactly once with motion disabled", async () => {
      lumine.config.set("editor.smoothScrolling", false);
      expect(wheel(2, { deltaMode: 1, altKey: true })).toBeTrue();
      await binding.finished;
      expect(element.scrollTop).toBeNear(160);
      expect(paint).toHaveBeenCalledTimes(1);
    });

    it("yields to external movement, pointer input and disposal before the next frame", async () => {
      enableMotion();
      wheel(100);
      element.scrollTop = 350;
      await binding.finished;
      expect(element.scrollTop).toBeNear(350);
      wheel(100);
      const interrupted = binding.finished;
      element.dispatchEvent(new PointerEvent("pointerdown"));
      await interrupted;
      expect(binding.active).toBeFalse();
      wheel(100);
      const disposed = binding.finished;
      binding.dispose();
      await disposed;
      expect(wheel(100)).toBeFalse();
      expect(paint).not.toHaveBeenCalled();
    });
  });

  it("owns declarative wheel input for the lifetime of a list and its rail", async () => {
    binding.dispose();
    const manager = lumine.scrollbars.documents.get(document);
    const send = (target) =>
      target.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }),
      );
    lumine.config.set("editor.wheelScrollMultiplier", 2);
    expect(send(content)).toBeTrue();
    element.setAttribute("data-scroll-wheel", "");
    manager.scan(element);
    const wheel = controller.wheelBinding;
    expect(send(content)).toBeFalse();
    await wheel.finished;
    expect(element.scrollTop).toBeNear(10);
    manager.scan(element);
    expect(controller.wheelBinding).toBe(wheel);
    expect(send(controller.layer)).toBeFalse();
    await wheel.finished;
    expect(element.scrollTop).toBeNear(20);
    send(content);
    lumine.scrollbars.reveal(element);
    expect(wheel.active).toBeFalse();
    expect(element.scrollTop).toBeNear(20);
    element.removeAttribute("data-scroll-wheel");
    manager.scan(element);
    expect(send(content)).toBeTrue();
    element.setAttribute("data-scroll-wheel", "");
    manager.scan(element);
    send(content);
    const pending = controller.wheelBinding.finished;
    controller.dispose();
    await pending;
    expect(send(content)).toBeTrue();
  });

  it("hands an exhausted list to its parent once, without scaling the gesture twice", async () => {
    binding.dispose();
    lumine.config.set("editor.wheelScrollMultiplier", 0.5);
    const outer = lumine.scrollbars.bindNavigation(element, { wheel: true });
    const child = document.createElement("div");
    child.style.cssText = "height:60px;overflow:auto";
    child.setAttribute("data-scroll-wheel", "");
    const body = document.createElement("div");
    body.style.height = "120px";
    child.append(body);
    content.append(child);
    const inner = lumine.scrollbars.attach(child);
    try {
      const wheel = () =>
        body.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 12, bubbles: true, cancelable: true }),
        );
      expect(wheel()).toBeFalse();
      await inner.wheelBinding.finished;
      expect(child.scrollTop).toBeNear(12);
      expect(element.scrollTop).toBe(0);
      child.scrollTop = child.scrollHeight;
      expect(wheel()).toBeFalse();
      await outer.finished;
      expect(element.scrollTop).toBeNear(12);
    } finally {
      inner.dispose();
      outer.dispose();
    }
  });

  it("keeps compressed table deltas fractional until a single frame is published", async () => {
    binding.dispose();
    lumine.config.set("editor.wheelScrollMultiplier", 2);
    const repaint = jasmine.createSpy();
    binding = lumine.scrollbars.bindNavigation(element, {
      wheel: { getVerticalScale: () => 0.125 },
      onScroll: repaint,
    });
    for (let i = 0; i < 8; i++)
      content.dispatchEvent(
        new WheelEvent("wheel", { deltaX: 1, deltaY: 3, cancelable: true, bubbles: true }),
      );
    await binding.finished;
    expect(element.scrollTop).toBeNear(3);
    expect(element.scrollLeft).toBeNear(8);
    expect(repaint).toHaveBeenCalledTimes(1);
  });

  it("reports step completion across queued taps, interruption and disposal", async () => {
    enableMotion();
    element.focus();
    const tap = () => {
      sendKey(element, "keydown", "PageDown");
      sendKey(element, "keyup", "PageDown");
    };
    expect(binding.active).toBeFalse();
    await binding.finished;
    tap();
    const first = binding.finished;
    tap();
    expect(binding.active).toBeTrue();
    expect(binding.finished).toBe(first);
    binding.interrupt();
    await first;
    expect(binding.active).toBeFalse();
    tap();
    const next = binding.finished;
    expect(next).not.toBe(first);
    binding.dispose();
    await next;
    expect(binding.active).toBeFalse();
  });

  it("cancels a pending native reveal at the scroll boundary before handing it to Chromium", async () => {
    const scroller = lumine.scrollbars.createPageScroller(element);
    const nativeScroll = spyOn(element, "scrollTo").and.callThrough();
    const reveal = { top: 500, behavior: "smooth" };
    try {
      const first = scroller.scrollTo(reveal);
      scroller.scroll(null, -1);
      expect(await first).toEqual({ interrupted: true });
      await scroller.finished;
      expect(element.scrollTop).toBe(0);
      expect(nativeScroll).not.toHaveBeenCalledWith(reveal);

      scroller.scrollTo({ top: 250, behavior: "instant" });
      expect(element.scrollTop).toBe(250);
      scroller.scrollTo({ top: 0, behavior: "auto" });
      expect(element.scrollTop).toBe(0);

      const second = scroller.scrollTo(reveal);
      scroller.dispose();
      expect(await second).toEqual({ interrupted: true });
      expect(nativeScroll).not.toHaveBeenCalledWith(reveal);
    } finally {
      scroller.dispose();
    }
  });

  it("starts a fresh step if another command moved the port between frames", async () => {
    enableMotion();
    lumine.config.set("editor.commandScrollDuration", 50);
    const scroller = lumine.scrollbars.createPageScroller(element, { getHeight: () => 120 });
    const frames = [];
    spyOn(scroller.frame, "schedule").and.callFake((owner, callback) => frames.push(callback));
    try {
      scroller.scroll(null, 1);
      const old = scroller.finished;
      frames.shift()(window.performance.now() + 20);
      expect(element.scrollTop).toBe(12);
      element.scrollTop = 500;
      scroller.scroll(null, 1);
      expect(scroller.finished).not.toBe(old);
      // The cancelled frame may already have been copied to the browser queue.
      for (const draw of frames.splice(0)) draw(window.performance.now() + 50);
      expect(scroller.active).toBeFalse();
      expect(element.scrollTop).toBe(530);
      await old;
    } finally {
      scroller.dispose();
    }
  });

  it("finishes a held step at a fractional native limit", async () => {
    enableMotion();
    binding.dispose();
    const scroller = lumine.scrollbars.createPageScroller(element);
    // At 110% zoom the last physical pixel can precede the rounded CSS limit.
    const limit = element.scrollHeight - element.clientHeight - 0.1;
    spyOnProperty(element, "scrollTop", "get").and.returnValue(limit);
    const frames = [];
    spyOn(scroller.frame, "schedule").and.callFake((owner, callback) => frames.push(callback));
    try {
      const key = sendKey(element, "keydown", "PageDown");
      scroller.scroll({ originalEvent: key, type: "test:step" }, 1);
      const finished = scroller.finished;
      frames.shift()(window.performance.now() + 25);
      expect(scroller.active).toBeFalse();
      expect(frames.length).toBe(0);
      await finished;
    } finally {
      sendKey(element, "keyup", "PageDown");
      scroller.dispose();
    }
  });

  for (const stepsOnly of [false, true]) {
    it(`binds normal and precise steps locally with stepsOnly=${stepsOnly}`, async () => {
      binding.dispose();
      binding = lumine.scrollbars.bindNavigation(element, { stepsOnly });
      lumine.config.set("editor.smoothScrolling", false);
      element.focus();
      const height = element.clientHeight - lumine.scrollbars.getGeometry(element).scrollEndInset;
      expect(lumine.commands.canDispatch(element, "core:page-down")).toBe(!stepsOnly);
      expect(sendKey(element, "keydown", "PageDown").defaultPrevented).toBeTrue();
      sendKey(element, "keyup", "PageDown");
      expect(element.scrollTop).toBeNear(height / 4);
      expect(revealed()).toBeTrue();
      const top = element.scrollTop;
      sendKey(element, "keydown", "PageUp", { shiftKey: true });
      sendKey(element, "keyup", "PageUp");
      expect(element.scrollTop).toBeNear(top - height / 16);
      const before = element.scrollTop;
      await lumine.commands.dispatch(element, "core:scroll-down-precisely");
      expect(element.scrollTop).toBeNear(before + height / 16);
      const input = document.createElement("input");
      content.appendChild(input);
      input.focus({ preventScroll: true });
      expect(lumine.commands.canDispatch(input, "core:scroll-down")).toBeFalse();
      expect(sendKey(input, "keydown", "PageDown").defaultPrevented).toBeFalse();
      binding.dispose();
      expect(lumine.commands.canDispatch(element, "core:scroll-down")).toBeFalse();
    });
  }

  for (const smooth of [false, true]) {
    it(`carries fractional scroll steps between taps with smooth scrolling ${smooth}`, () => {
      lumine.config.set("editor.smoothScrolling", smooth);
      lumine.config.set("editor.commandScrollDistance", 1 / 64);
      lumine.config.set("editor.commandScrollDuration", 50);
      const scroller = lumine.scrollbars.createPageScroller(element, { getHeight: () => 64 });
      const frames = [];
      spyOn(scroller.frame, "schedule").and.callFake((owner, callback) => frames.push(callback));
      const tap = (direction) => {
        scroller.scroll(null, direction, { precise: true });
        if (frames.length) frames.shift()(window.performance.now() + 50);
        expect(frames.length).toBe(0);
      };
      try {
        for (let i = 0; i < 16; ++i) tap(1);
        expect(element.scrollTop).toBe(4);
        tap(1);
        element.scrollTop = 100;
        tap(1);
        expect(element.scrollTop).toBe(100);
        for (let i = 0; i < 5; ++i) tap(-1);
        expect(element.scrollTop).toBe(99);
      } finally {
        scroller.dispose();
      }
    });
  }

  it("uses the frame clock across steps, precision changes, release and interruption", () => {
    const port = document.createElement("div");
    port.style.cssText = "width:200px;height:120px;overflow:auto";
    port.innerHTML = '<div style="height:2000px"></div>';
    element.appendChild(port);
    const scroller = lumine.scrollbars.createPageScroller(element, {
      viewport: port,
      getHeight: () => 120,
    });
    const start = window.performance.now();
    enableMotion();
    const frames = [];
    spyOn(scroller.frame, "schedule").and.callFake((owner, callback) => {
      expect(owner).toBe(window);
      frames.push(callback);
    });
    const tick = (time) => frames.shift()(start + time);
    const lease = lumine.commands.add(port, { "test:page": (event) => scroller.scroll(event, 1) });
    const keys = lumine.keymaps.add(
      "page-scroll-test",
      { ".test-page-target": { "ctrl-f8": "test:page" } },
      1000,
    );
    port.classList.add("test-page-target");
    const down = () => sendKey(port, "keydown", "F8", { altKey: false, ctrlKey: true });
    try {
      down();
      for (let ms = 25; ms <= 300; ms += 25) tick(ms);
      expect(port.scrollTop).toBeNear(60);
      sendKey(port, "keydown", "Shift", { shiftKey: true, altKey: false, ctrlKey: true });
      for (let ms = 325; ms <= 500; ms += 25) tick(ms);
      expect(port.scrollTop).toBeNear(70);
      sendKey(port, "keyup", "F8");
      tick(525);
      expect(port.scrollTop).toBeNear(70);
      expect(frames.length).toBe(0);
      down();
      port.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
      tick(550);
      expect(port.scrollTop).toBeNear(70);
      down();
      scroller.dispose();
      tick(575);
      expect(port.scrollTop).toBeNear(70);
    } finally {
      scroller.dispose();
      lease.dispose();
      keys.dispose();
    }
  });

  it("retains the pointer path through nested native scrolling until the mouse moves", async () => {
    element.style.cssText =
      "position:fixed;left:40px;top:40px;width:240px;height:140px;overflow:auto;z-index:10000";
    const inner = document.createElement("ol");
    inner.style.cssText = "padding:0;margin:0;width:180px;height:100px;overflow:auto";
    const items = Array.from({ length: 20 }, (_, i) => {
      const item = document.createElement("li");
      item.style.height = "20px";
      item.textContent = String(i);
      return item;
    });
    inner.append(...items);
    content.appendChild(inner);
    const nested = lumine.scrollbars.attach(inner);
    const move = (x, y) =>
      ipcRenderer.invoke("lumine:window", "sendInputEvent", { type: "mouseMove", x, y });
    const marker = "data-scroll-hover-muted";
    try {
      await move(90, 90);
      await waitForFrames(() => inner.matches(":hover"), { frames: 60 });
      const first = document.elementFromPoint(90, 90);
      expect(items).toContain(first);
      element.scrollTop = 10;
      await waitForFrames(() => element.hasAttribute(marker), { frames: 60 });
      inner.scrollTop = 80;
      await waitForFrames(() => nested.scrollTop === 80, { frames: 60 });
      const next = document.elementFromPoint(90, 90);
      expect(next).not.toBe(first);
      next.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 90, clientY: 90 }),
      );
      expect(first.hasAttribute("data-scroll-hover")).toBeTrue();
      expect(next.hasAttribute("data-scroll-hover")).toBeFalse();
      expect(element.hasAttribute(marker)).toBeTrue();
      await move(91, 90);
      await waitForFrames(() => !element.hasAttribute(marker), { frames: 60 });
      expect(first.hasAttribute("data-scroll-hover")).toBeFalse();
      inner.scrollTop = 40;
      await waitForFrames(() => inner.hasAttribute(marker), { frames: 60 });
      nested.dispose();
      expect(inner.hasAttribute(marker)).toBeFalse();
      expect(next.hasAttribute("data-scroll-hover")).toBeFalse();
    } finally {
      nested.dispose();
      await move(5, 5);
    }
  });

  it("owns line, page, edge and horizontal commands with boundary activity", async () => {
    for (const command of ["core:move-up", "core:page-up", "core:move-to-top"]) {
      await lumine.commands.dispatch(element, command);
      expect(element.scrollTop).toBe(0);
      expect(revealed()).toBeTrue();
      controller.activity.clear();
    }
    await lumine.commands.dispatch(element, "core:move-down");
    const line = element.scrollTop;
    expect(line).toBeGreaterThan(0);
    await lumine.commands.dispatch(element, "core:page-down");
    expect(element.scrollTop).toBeGreaterThan(line);
    await lumine.commands.dispatch(element, "core:move-to-bottom");
    expect(element.scrollTop).toBe(element.scrollHeight - element.clientHeight);
    await lumine.commands.dispatch(element, "core:move-right");
    expect(element.scrollLeft).toBeGreaterThan(0);
    await lumine.commands.dispatch(element, "core:move-left");
    expect(element.scrollLeft).toBe(0);
  });

  it("leaves controls, editable descendants and custom selection widgets to their handlers", () => {
    for (const tag of ["input", "textarea", "select", "button", "a", "summary"]) {
      const control = document.createElement(tag);
      content.append(control);
      expect(lumine.commands.canDispatch(control, "core:page-down")).toBeFalse();
      control.remove();
    }
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    const child = document.createElement("span");
    editable.append(child);
    content.append(editable);
    expect(lumine.commands.canDispatch(child, "core:page-down")).toBeFalse();
    editable.remove();
    for (const role of [
      "listbox",
      "tree",
      "grid",
      "menu",
      "button",
      "checkbox",
      "slider",
      "tab",
      "switch checkbox",
    ]) {
      const widget = document.createElement("div");
      widget.setAttribute("role", role);
      content.append(widget);
      expect(lumine.commands.canDispatch(widget, "core:page-down")).toBeFalse();
      widget.remove();
    }
    expect(revealed()).toBeFalse();
  });

  it("does not claim a nested managed scrollport or change text selection", async () => {
    const inner = document.createElement("div");
    inner.style.cssText = "width:100px;height:60px;overflow:auto";
    inner.textContent = "read-only text";
    content.append(inner);
    const nested = lumine.scrollbars.attach(inner, { layout: "gutter" });
    try {
      expect(lumine.commands.canDispatch(inner, "core:page-down")).toBeFalse();
      const range = document.createRange();
      range.selectNodeContents(inner);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      const selected = window.getSelection().toString();
      await lumine.commands.dispatch(element, "core:page-down");
      expect(window.getSelection().toString()).toBe(selected);
    } finally {
      window.getSelection().removeAllRanges();
      nested.dispose();
    }
  });

  async function checkNavigationAfterAdoption(command) {
    lumine.config.set("editor.smoothScrolling", false);
    content.style.width = "100px";
    for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
    const inner = document.createElement("div");
    inner.style.cssText = "width:100px;height:60px;overflow:auto";
    content.append(inner);
    const nested = lumine.scrollbars.attach(inner, { layout: "gutter" });
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;left:-1000px;top:0;width:500px;height:300px";
    jasmine.attachToDOM(frame);
    const targetDocument = frame.contentDocument;
    const targetWindow = frame.contentWindow;
    spyOn(targetWindow.performance, "now").and.callFake(() => Date.now());
    spyOn(targetWindow, "setTimeout").and.callFake((callback, delay) =>
      window.setTimeout(callback, delay),
    );
    spyOn(targetWindow, "clearTimeout").and.callFake((id) => window.clearTimeout(id));
    const style = targetDocument.createElement("style");
    style.textContent = fs.readFileSync(
      path.join(lumine.application.getResourcePath(), "static", "core-ui", "scrollbars.css"),
      "utf8",
    );
    targetDocument.head.append(style);
    const reads = [],
      writes = [];
    const schedule = (queue) => (callback) => {
      const request = { callback, disposed: false };
      queue.push(request);
      return { dispose: () => (request.disposed = true) };
    };
    const destination = new DOMScrollbarManager({
      document: targetDocument,
      scheduleRead: schedule(reads),
      scheduleWrite: schedule(writes),
    });
    lumine.scrollbars.documents.set(targetDocument, destination);
    try {
      targetDocument.adoptNode(element);
      targetDocument.body.append(element);
      element.style.left = "0px";
      expect(destination.controllers.has(element)).toBeFalse();
      expect(lumine.commands.canDispatch(inner, "core:page-down")).toBeFalse();
      const dimensions = ["clientWidth", "clientHeight", "scrollWidth", "scrollHeight"].map(
        (property) => spyOnProperty(element, property, "get").and.callThrough(),
      );
      await lumine.commands.dispatch(element, command);
      const adopted = destination.controllers.get(element);
      expect(adopted).toBeDefined();
      if (command === "core:move-down")
        expect(dimensions.every((measurement) => measurement.calls.count() === 0)).toBeTrue();
      expect(element.scrollTop).toBeGreaterThan(0);
      if (!adopted) return;
      for (let pass = 0; pass < 8; pass++) {
        await Promise.resolve();
        for (const queue of [reads, writes])
          for (const request of queue.splice(0)) if (!request.disposed) request.callback();
      }
      expect(adopted.activity?.active).toBeTrue();
      expect(adopted.layer.classList.contains("is-revealed")).toBeTrue();
      advanceClock(700);
      expect(adopted.activity.active).toBeFalse();
      lumine.scrollbars.releaseDocument(targetDocument);
      expect(lumine.commands.canDispatch(element, "core:page-down")).toBeFalse();
      expect(element.hasAttribute("data-lumine-scroll-navigation")).toBeFalse();
    } finally {
      nested.dispose();
      lumine.scrollbars.releaseDocument(targetDocument);
      frame.remove();
    }
  }

  for (const command of ["core:move-down", "core:scroll-down"]) {
    it(`keeps the first ${command} intent after adoption before the destination layout scan`, () =>
      checkNavigationAfterAdoption(command));
  }

  it("leaves inert documents unavailable until their content belongs to a window", () => {
    const inert = document.implementation.createHTMLDocument("inert scrollport");
    const port = inert.createElement("div");
    inert.body.append(port);
    const registration = lumine.scrollbars.bindNavigation(port);
    try {
      expect(lumine.commands.canDispatch(port, "core:page-down")).toBeFalse();
    } finally {
      registration.dispose();
    }
  });

  it("keeps wheel, restoration and content changes outside the navigation deadline", async () => {
    await lumine.commands.dispatch(element, "core:move-down");
    advanceClock(600);
    element.scrollTop = 400;
    element.dispatchEvent(new Event("scroll"));
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    content.append(document.createElement("span"));
    expect(revealed()).toBeTrue();
    advanceClock(100);
    expect(revealed()).toBeFalse();
    element.scrollTop = 500;
    element.dispatchEvent(new Event("scroll"));
    expect(revealed()).toBeFalse();
  });

  it("removes only its own commands and bindings on disposal", () => {
    expect(lumine.commands.canDispatch(element, "core:page-down")).toBeTrue();
    expect(() => lumine.scrollbars.bindNavigation(element)).toThrow();
    binding.dispose();
    expect(lumine.commands.canDispatch(element, "core:page-down")).toBeFalse();
    expect(element.hasAttribute("data-lumine-scroll-navigation")).toBeFalse();
    binding = lumine.scrollbars.bindNavigation(element);
    expect(lumine.commands.canDispatch(element, "core:page-down")).toBeTrue();
  });

  it("shares keymaps across view owners and keeps the surviving owner's bindings", () => {
    const count = () =>
      lumine.keymaps.getKeyBindings().filter((key) => key.source === "core-scrollbar-navigation")
        .length;
    const before = count();
    expect(before).toBeGreaterThan(0);
    const other = document.createElement("div");
    jasmine.attachToDOM(other);
    const registration = lumine.scrollbars.bindNavigation(other);
    try {
      expect(count()).toBe(before);
      binding.dispose();
      expect(count()).toBe(before);
      expect(lumine.commands.canDispatch(other, "core:page-down")).toBeTrue();
    } finally {
      registration.dispose();
      lumine.scrollbars.documents.get(document)?.controllers.get(other)?.dispose();
      other.remove();
    }
  });

  it("disables navigation in a hidden view and accepts it immediately after showing", async () => {
    const wrapper = document.createElement("div");
    element.before(wrapper);
    wrapper.append(element);
    wrapper.hidden = true;
    expect(lumine.commands.canDispatch(element, "core:move-down")).toBeFalse();
    wrapper.hidden = false;
    await lumine.commands.dispatch(element, "core:move-down");
    expect(element.scrollTop).toBeGreaterThan(0);
    wrapper.before(element);
    wrapper.remove();
  });

  jasmine.itWithDocumentFocus(
    "routes actual keys on read-only native content without hijacking a button",
    async () => {
      jasmine.useRealClock();
      const native = document.createElement("div");
      native.className = "native-key-bindings";
      native.tabIndex = 0;
      content.append(native);
      const input = async (keyCode, modifiers = []) => {
        for (const type of ["keyDown", "char", "keyUp"])
          await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode, modifiers });
      };
      native.focus({ preventScroll: true });
      const activityChanged = spyOn(controller.activity, "onChange").and.callThrough();
      const didReveal = () => activityChanged.calls.allArgs().some(([active]) => active);
      await input("Down");
      await window.waitForFrames(() => element.scrollTop > 0 && didReveal(), {
        description: "native ArrowDown to scroll and reveal the scrollbar",
      });
      expect(element.scrollTop).toBeGreaterThan(0);
      expect(didReveal()).toBeTrue();
      await input("Home");
      await window.waitForFrames(() => element.scrollTop === 0, {
        description: "native Home to return to the start",
      });
      expect(element.scrollTop).toBe(0);
      controller.activity.clear();
      activityChanged.calls.reset();
      await input("Up");
      // The viewport does not move at the boundary. Record the activation even
      // if the transient chrome has expired by the time the test observes it.
      await conditionPromise(didReveal, "ArrowUp at the scroll boundary to reveal the scrollbar");
      expect(element.scrollTop).toBe(0);
      await input(" ");
      await window.waitForFrames(() => element.scrollTop > 0, {
        description: "native Space to scroll down",
      });
      expect(element.scrollTop).toBeGreaterThan(0);
      await input(" ", ["shift"]);
      await window.waitForFrames(() => element.scrollTop === 0, {
        description: "native Shift+Space to scroll back to the start",
      });
      expect(element.scrollTop).toBe(0);
      const button = document.createElement("button");
      const clicked = jasmine.createSpy("click");
      button.textContent = "Action";
      button.addEventListener("click", clicked);
      content.prepend(button);
      button.focus({ preventScroll: true });
      expect(document.activeElement).toBe(button);
      controller.activity.clear();
      await input(" ");
      await window.waitForFrames(() => clicked.calls.count() === 1, {
        description: "native Space activation to reach the focused button",
      });
      expect(clicked).toHaveBeenCalledTimes(1);
      expect(revealed()).toBeFalse();
      const custom = document.createElement("div");
      custom.setAttribute("role", "button");
      custom.tabIndex = 0;
      const activated = jasmine.createSpy("ARIA action");
      custom.addEventListener("keydown", (event) => {
        if (event.key === " ") {
          event.preventDefault();
          activated();
        }
      });
      content.prepend(custom);
      custom.focus({ preventScroll: true });
      await input(" ");
      await window.waitForFrames(() => activated.calls.count() === 1, {
        description: "native Space activation to reach the focused ARIA button",
      });
      expect(activated).toHaveBeenCalledTimes(1);
      expect(revealed()).toBeFalse();
    },
  );
});
