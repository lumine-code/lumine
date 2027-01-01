const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specClock = require("../../../../spec/helpers/test-clock")();
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});
const path = require("node:path");
const fs = require("node:fs");
const { ipcRenderer } = require("electron");
const { DOMScrollbarManager } = require("../../../../src/ui/scroll/overlay-scrollbar");

describe("DOM scrollbar navigation", () => {
  let element, content, controller, binding, originalKeys;

  beforeEach((t) => {
    t.mock.method(window.performance, "now", () => Date.now());
    element = document.createElement("div");
    element.tabIndex = -1;
    element.dataset.scrollbarKind = "panel";
    element.style.cssText = "position:fixed;left:-1000px;width:240px;height:140px;overflow:auto";
    content = document.createElement("div");
    content.style.cssText = "width:700px;height:1500px;line-height:20px";
    element.append(content);
    globalThis.attachToDOM(element);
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
    lumine.config.set("core.smoothScrolling", true);
    const media = window.matchMedia.bind(window);
    const preference = Object.assign(new EventTarget(), { matches: false });
    testMocks.method(window, "matchMedia", (query) =>
      query === "(prefers-reduced-motion: reduce)" ? preference : media(query),
    );
    return preference;
  }

  it("reports cancellation only for an armed custom wheel listener and releases it", () => {
    // Keep synthetic events inside the shadow root so window capture
    // cannot pre-arm the listener as it does for forwarded wheel input.
    const port = document.createElement("div");
    content.attachShadow({ mode: "open" }).append(port);
    const seen = [];
    const input = lumine.scrollbars.bindWheelInput(port, (event, canCancel) => {
      seen.push(canCancel);
      if (canCancel) event.preventDefault();
    });
    const wheel = (options = {}) => {
      const event = new WheelEvent("wheel", { cancelable: true, deltaY: 40, ...options });
      port.dispatchEvent(event);
      return event.defaultPrevented;
    };
    try {
      assert.equal(wheel(), false);
      sendKey(window, "keydown", "Alt");
      assert.equal(wheel({ altKey: true }), true);
      assert.equal(wheel({ altKey: true, cancelable: false }), false);
      sendKey(window, "keyup", "Alt", { altKey: false });
      assert.equal(wheel(), false);
    } finally {
      input.dispose();
      sendKey(window, "keyup", "Alt", { altKey: false });
    }
    wheel();
    assert.deepEqual(seen, [false, true, false, false]);
  });

  describe("owned wheel gestures", () => {
    let paint, preference;
    beforeEach((t) => {
      binding.dispose();
      // The wheel controller subscribes to the media query at construction.
      // Configure the fixture before it sees the host's motion preference.
      preference = enableMotion();
      paint = t.mock.fn();
      binding = lumine.scrollbars.bindNavigation(element, {
        wheel: { getLineHeight: () => 20 },
        onScroll: paint,
      });
      lumine.config.set("editor.wheelScrollMultiplier", 0.5);
      lumine.config.set("core.altWheelScrollMultiplier", 4);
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

    it("never cancels or replays a cancelable pulse delivered to a passive listener", (t) => {
      const shadow = content.attachShadow({ mode: "open" });
      const port = document.createElement("div");
      port.style.cssText = "width:120px;height:60px;overflow:auto";
      const rows = document.createElement("div");
      rows.style.height = "600px";
      port.append(rows);
      shadow.append(port);
      const nav = lumine.scrollbars.createPageScroller(port, { wheel: true });
      t.after(() => nav.dispose());
      assert.equal(nav.wheel.binding.blocking, false);
      // The window capture listener cannot arm a non-composed event.
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 80 });
      const cancel = t.mock.method(event, "preventDefault");
      rows.dispatchEvent(event);
      assert.equal(cancel.mock.callCount(), 0);
      assert.equal(nav.active, false);
      assert.equal(port.scrollTop, 0);
    });

    it("arms a parent only after the pointer leaves its active child", (t) => {
      binding.dispose();
      const child = document.createElement("div");
      content.append(child);
      const parentNav = lumine.scrollbars.createPageScroller(element, { wheel: true });
      const childNav = lumine.scrollbars.createPageScroller(child, { wheel: true });
      t.after(() => {
        childNav.dispose();
        parentNav.dispose();
      });
      const over = (target, relatedTarget) =>
        target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, relatedTarget }));
      assert.equal(childNav.wheel.binding.claim(), true);
      assert.equal(parentNav.wheel.binding.blocking, false);
      over(content, child);
      assert.equal(parentNav.wheel.binding.blocking, true);
      over(child, content);
      assert.equal(parentNav.wheel.binding.blocking, false);
    });

    it("lets a real wheel drive the port and thumb and restores explicit timing on change", async () => {
      lumine.config.set("editor.smoothScrolling", false);
      lumine.config.set("editor.wheelScrollDuration", 0);
      element.style.left = "40px";
      element.style.top = "40px";
      element.style.zIndex = "10000";
      element.focus({ preventScroll: true });
      lumine.config.set("core.wheelScrollDuration", 120);
      const inputs = [];
      let timeline;
      element.addEventListener("scroll", () => {
        timeline ??= controller.vertical.motion?.timeline;
      });
      element.addEventListener("wheel", (event) => inputs.push(event), { passive: true });
      const send = () =>
        ipcRenderer.invoke("lumine:window", "sendInputEvent", {
          type: "mouseWheel",
          x: 90,
          y: 90,
          deltaX: 0,
          deltaY: -80,
          modifiers: [],
          canScroll: true,
        });
      // The fixture starts outside the window. Wait for a real hit test
      // before sending input to the compositor at the new location.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type: "mouseMove",
        x: 90,
        y: 90,
      });
      await waitForFrames(() => element.matches(":hover"), {
        frames: 60,
        description: "wheel target under the pointer",
      });
      await send();
      await waitForFrames(() => inputs.length > 0, {
        frames: 60,
        description: "trusted list wheel input",
      });
      assert.equal(inputs[0].isTrusted, true);
      assert.equal(inputs[0].defaultPrevented, false);
      assert.equal(inputs[0].deltaY, 80);
      assert.ok(element.scrollHeight > element.clientHeight);
      await waitForFrames(() => element.scrollTop > 0, {
        frames: 60,
        description: "native list wheel movement",
      });
      await binding.finished;
      assert.equal(timeline.source, element);
      assert.ok(Math.abs(element.scrollTop - 80) <= 1);
      assert.ok(paint.mock.callCount() > 0);
      assert.equal(controller.vertical.motion, null);
      lumine.config.set("core.wheelScrollDuration", 50);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await send();
      await waitForFrames(() => inputs.length === 2, {
        frames: 60,
        description: "wheel with custom timing",
      });
      assert.equal(inputs[1].defaultPrevented, true);
      await binding.finished;
      assert.ok(Math.abs(element.scrollTop - 160) <= 1);
    });

    it("leaves zoom, non-cancellable events and edges to the parent", () => {
      content.classList.add("lumine-scrollport");
      assert.equal(wheel(100), false);
      content.classList.remove("lumine-scrollport");
      const field = document.createElement("input");
      field.type = "range";
      field.disabled = true;
      content.append(field);
      assert.equal(
        field.dispatchEvent(
          new WheelEvent("wheel", { deltaY: 30, cancelable: true, bubbles: true }),
        ),
        true,
      );
      assert.equal(wheel(-100), false);
      assert.equal(wheel(100, { ctrlKey: true }), false);
      assert.equal(wheel(100, { cancelable: false }), false);
      content.addEventListener("wheel", (e) => e.preventDefault(), { once: true });
      wheel(100);
      assert.equal(binding.active, false);
      assert.equal(paint.mock.callCount(), 0);
    });

    it("keeps one animated gesture over a label, checkboxes and radio buttons", async () => {
      const label = document.createElement("label");
      content.append(label);
      for (const type of ["checkbox", "radio"]) {
        const field = document.createElement("input");
        field.type = type;
        label.append(field);
        for (const target of [label, field]) {
          const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
          target.dispatchEvent(event);
          assert.ok(event.defaultPrevented);
          assert.equal(binding.active, true);
        }
        assert.equal(field.checked, false);
      }
      assert.equal(element.scrollTop, 0);
      await binding.finished;
      assert.equal(element.scrollTop, 400);
    });

    it("carries an active vertical gesture across unfocused single-line fields only", async () => {
      const field = document.createElement("input");
      content.append(field);
      const send = (options = {}) => {
        const event = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaY: 100,
          ...options,
        });
        field.dispatchEvent(event);
        return event.defaultPrevented;
      };
      assert.equal(send(), false);
      assert.equal(wheel(100), true);
      assert.equal(send(), true);
      field.type = "search";
      assert.equal(send(), true);
      assert.equal(send({ deltaX: 3 }), false);
      assert.equal(send({ shiftKey: true }), false);
      field.type = "number";
      assert.equal(send(), false);
      field.type = "text";
      field.focus({ preventScroll: true });
      assert.equal(document.activeElement, field);
      assert.equal(send(), false);
      await binding.finished;
      assert.equal(element.scrollTop, 300);
      field.blur();
      assert.equal(send(), false);
    });

    it("leaves the wheel to an editable region in every supported editing mode", async () => {
      const field = document.createElement("div");
      const target = field.appendChild(document.createElement("span"));
      content.append(field);
      const send = () => {
        const input = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
        target.dispatchEvent(input);
        return input.defaultPrevented;
      };
      for (const mode of ["true", "", "plaintext-only", "PLAINtext-ONLY"]) {
        field.setAttribute("contenteditable", mode);
        assert.equal(target.isContentEditable, true);
        assert.equal(send(), false, mode || "empty attribute");
        assert.equal(binding.active, false);
      }
      field.contentEditable = "false";
      assert.equal(send(), true);
      await binding.finished;
      assert.equal(element.scrollTop, 100);
    });

    it("preserves native wheel handling on editable fields, pickers and ranges", () => {
      for (const type of ["text", "number", "color", "range", "textarea", "select"]) {
        const field = document.createElement(
          ["textarea", "select"].includes(type) ? type : "input",
        );
        if (field.localName === "input") field.type = type;
        content.append(field);
        const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 });
        field.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
      }
      assert.equal(binding.active, false);
    });

    it("keeps the original wheel distance when the text editor multiplier changes", async () => {
      for (const multiplier of [0.1, 0.5, 3]) {
        lumine.config.set("editor.wheelScrollMultiplier", multiplier);
        const start = element.scrollTop;
        assert.equal(wheel(100), true);
        await binding.finished;
        assert.ok(Math.abs(element.scrollTop - start - 100) <= 1);
      }
    });

    it("scales both list axes with Core and combines the Alt boost exactly once", async () => {
      lumine.config.set("editor.altWheelScrollMultiplier", 9);
      lumine.config.set("core.smoothScrolling", false);
      lumine.config.set("core.wheelScrollMultiplier", 1.5);
      assert.equal(wheel(20, { deltaX: 10, altKey: true }), true);
      await binding.finished;
      assert.equal(element.scrollTop, 120);
      assert.equal(element.scrollLeft, 60);
      lumine.config.set("core.wheelScrollMultiplier", 0.5);
      assert.equal(wheel(20), true);
      await binding.finished;
      assert.equal(element.scrollTop, 130);
    });

    it("switches native scrolling when reduced motion changes on a bound port", () => {
      binding.dispose();
      preference.matches = true;
      const scroller = lumine.scrollbars.createPageScroller(element, { wheel: true });
      try {
        assert.equal(scroller.wheel.useNative, false);
        preference.matches = false;
        preference.dispatchEvent(new Event("change"));
        assert.equal(scroller.wheel.useNative, true);
        preference.matches = true;
        preference.dispatchEvent(new Event("change"));
        assert.equal(scroller.wheel.useNative, false);
      } finally {
        scroller.dispose();
      }
    });

    it("keeps list steps independent of editor settings and responds to live Core changes", () => {
      binding.dispose();
      const scroller = lumine.scrollbars.createPageScroller(element, {
        getHeight: () => 400,
        wheel: true,
      });
      try {
        lumine.config.set("editor.smoothScrolling", false);
        lumine.config.set("editor.commandScrollDistance", 0.5);
        lumine.config.set("editor.commandScrollDuration", 0);
        assert.equal(scroller.smoothScrolling, true);
        assert.equal(scroller.stepDuration, 150);
        assert.equal(scroller.stepDistance, 100);
        assert.equal(scroller.wheel.useNative, true);
        lumine.config.set("core.wheelScrollMultiplier", 2);
        assert.equal(scroller.wheel.useNative, false);
        lumine.config.set("core.wheelScrollMultiplier", 1);
        assert.equal(scroller.wheel.useNative, true);
        lumine.config.set("core.smoothScrolling", false);
        lumine.config.set("core.commandScrollDuration", 250);
        lumine.config.set("core.commandScrollDistance", 0.75);
        assert.equal(scroller.wheel.useNative, false);
        assert.equal(scroller.stepDuration, 250);
        scroller.scroll(null, 1);
        assert.equal(element.scrollTop, 300);
      } finally {
        scroller.dispose();
      }
    });

    it("respects popup direction and leaves clipped axes alone", async () => {
      element.style.direction = "rtl";
      assert.equal(wheel(0, { deltaX: -12 }), true);
      await binding.finished;
      assert.ok(Math.abs(element.scrollLeft - -12) <= 1);
      element.style.overflowX = "hidden";
      assert.equal(wheel(0, { deltaX: -12 }), false);
      assert.equal(wheel(12), true);
      await binding.finished;
      assert.ok(Math.abs(element.scrollLeft - -12) <= 1);
      assert.ok(Math.abs(element.scrollTop - 12) <= 1);
    });

    it("retains fractional deltas across frames and paints both axes together", async () => {
      for (let frame = 0; frame < 4; frame++) {
        assert.equal(wheel(1.25, { deltaX: 2 }), true);
        const finished = binding.finished;
        assert.equal(wheel(1.25, { deltaX: 2 }), true);
        assert.equal(binding.finished, finished);
        await finished;
        assert.equal(paint.mock.callCount(), frame + 1);
      }
      assert.ok(Math.abs(element.scrollTop - 10) <= 1);
      assert.ok(Math.abs(element.scrollLeft - 16) <= 1);
      assert.equal(controller.scrollTop, element.scrollTop);
      assert.equal(controller.scrollLeft, element.scrollLeft);
      globalThis.assertCalledWith(paint, element.scrollTop, element.scrollLeft);
    });

    it("applies line units and Alt speed exactly once with motion disabled", async () => {
      lumine.config.set("core.smoothScrolling", false);
      assert.equal(wheel(2, { deltaMode: 1, altKey: true }), true);
      await binding.finished;
      assert.ok(Math.abs(element.scrollTop - 160) <= 1);
      assert.equal(paint.mock.callCount(), 1);
    });

    it("yields to external movement, pointer input and disposal before the next frame", async () => {
      wheel(100);
      element.scrollTop = 350;
      await binding.finished;
      assert.ok(Math.abs(element.scrollTop - 350) <= 1);
      wheel(100);
      const interrupted = binding.finished;
      element.dispatchEvent(new PointerEvent("pointerdown"));
      await interrupted;
      assert.equal(binding.active, false);
      wheel(100);
      const disposed = binding.finished;
      binding.dispose();
      await disposed;
      assert.equal(wheel(100), false);
      assert.equal(paint.mock.callCount(), 0);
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
    assert.equal(send(content), true);
    element.setAttribute("data-scroll-wheel", "");
    manager.scan(element);
    const wheel = controller.wheelBinding;
    assert.equal(send(content), false);
    await wheel.finished;
    assert.ok(Math.abs(element.scrollTop - 10) <= 1);
    manager.scan(element);
    assert.equal(controller.wheelBinding, wheel);
    assert.equal(send(controller.vertical.thumb), false);
    await wheel.finished;
    assert.ok(Math.abs(element.scrollTop - 20) <= 1);
    send(content);
    lumine.scrollbars.reveal(element);
    assert.equal(wheel.active, false);
    assert.ok(Math.abs(element.scrollTop - 20) <= 1);
    element.removeAttribute("data-scroll-wheel");
    manager.scan(element);
    assert.equal(send(content), true);
    element.setAttribute("data-scroll-wheel", "");
    manager.scan(element);
    send(content);
    const pending = controller.wheelBinding.finished;
    controller.dispose();
    await pending;
    assert.equal(send(content), true);
  });

  for (const behavior of ["contain", "none"]) {
    it(`respects ${behavior} on both axes at the edge of a nested list and its rails`, async () => {
      binding.dispose();
      lumine.config.set("core.smoothScrolling", false);
      const outer = lumine.scrollbars.bindNavigation(element, { wheel: true });
      const child = document.createElement("div");
      child.style.cssText = `width:120px;height:60px;overflow:auto;overscroll-behavior:${behavior}`;
      child.setAttribute("data-scroll-wheel", "");
      const body = document.createElement("div");
      body.style.cssText = "width:240px;height:120px";
      child.append(body);
      content.append(child);
      const inner = lumine.scrollbars.attach(child);
      try {
        for (let pass = 0; pass < 3; pass++) inner.write(inner.read());
        child.scrollTop = child.scrollHeight;
        child.scrollLeft = child.scrollWidth;
        const pulse = (target, deltaX, deltaY) => {
          const event = new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaX,
            deltaY,
          });
          target.dispatchEvent(event);
          assert.equal(event.defaultPrevented, true);
          assert.equal(outer.active, false);
        };
        pulse(body, 0, 12);
        pulse(body, 12, 0);
        pulse(inner.vertical.thumb, 0, 12);
        pulse(inner.horizontal.thumb, 12, 0);
        await outer.finished;
        assert.equal(element.scrollTop, 0);
        assert.equal(element.scrollLeft, 0);
        pulse(body, 0, -12);
        await inner.wheelBinding.finished;
        assert.ok(child.scrollTop < child.scrollHeight - child.clientHeight);
      } finally {
        inner.dispose();
        outer.dispose();
      }
    });
  }

  it("reports actual overflow axes on the scrollport and clears them on resize and disposal", () => {
    const read = () => {
      for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
      return element.getAttribute("data-lumine-scrollable");
    };
    assert.equal(read(), "x y");
    content.style.width = "40px";
    assert.equal(read(), "y");
    content.style.height = "20px";
    assert.equal(read(), null);
    content.style.width = "700px";
    assert.equal(read(), "x");
    controller.dispose();
    assert.equal(element.hasAttribute("data-lumine-scrollable"), false);
  });

  it("passes only the unrestricted component of a diagonal gesture through an exhausted list", async () => {
    binding.dispose();
    lumine.config.set("core.smoothScrolling", false);
    lumine.config.set("core.wheelScrollMultiplier", 2);
    const outer = lumine.scrollbars.bindNavigation(element, { wheel: true });
    const child = document.createElement("div");
    child.style.cssText = "width:120px;height:60px;overflow:auto;overscroll-behavior-y:contain";
    child.setAttribute("data-scroll-wheel", "");
    const body = document.createElement("div");
    body.style.cssText = "width:220px;height:120px";
    child.append(body);
    content.append(child);
    const inner = lumine.scrollbars.attach(child);
    try {
      for (let pass = 0; pass < 3; pass++) inner.write(inner.read());
      child.scrollTop = child.scrollHeight;
      child.scrollLeft = child.scrollWidth;
      const send = async (target) => {
        target.dispatchEvent(
          new WheelEvent("wheel", { deltaX: 10, deltaY: 12, bubbles: true, cancelable: true }),
        );
        await outer.finished;
      };
      await send(body);
      assert.equal(element.scrollLeft, 20);
      assert.equal(element.scrollTop, 0);
      child.style.overscrollBehavior = "none auto";
      await send(inner.vertical.thumb);
      assert.equal(element.scrollLeft, 20);
      assert.equal(element.scrollTop, 24);
    } finally {
      inner.dispose();
      outer.dispose();
    }
  });

  it("uses the current CSS boundary when a plain native rail reverses direction", () => {
    const child = document.createElement("div");
    child.style.cssText = "width:120px;height:60px;overflow:auto";
    const body = document.createElement("div");
    body.style.height = "120px";
    child.append(body);
    content.append(child);
    const inner = lumine.scrollbars.attach(child);
    const send = (deltaY) =>
      inner.vertical.thumb.dispatchEvent(
        new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
      );
    try {
      for (let pass = 0; pass < 3; pass++) inner.write(inner.read());
      child.scrollTop = child.scrollHeight;
      child.style.overscrollBehaviorY = "contain";
      assert.equal(send(12), false);
      assert.equal(element.scrollTop, 0);
      assert.equal(send(-12), false);
      assert.equal(child.scrollTop, 48);
      child.scrollTop = child.scrollHeight;
      child.style.overscrollBehaviorY = "auto";
      assert.equal(send(12), false);
      assert.equal(element.scrollTop, 12);
    } finally {
      inner.dispose();
    }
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
      assert.equal(wheel(), false);
      await inner.wheelBinding.finished;
      assert.ok(Math.abs(child.scrollTop - 12) <= 1);
      assert.equal(element.scrollTop, 0);
      child.scrollTop = child.scrollHeight;
      assert.equal(wheel(), false);
      await outer.finished;
      assert.ok(Math.abs(element.scrollTop - 12) <= 1);
    } finally {
      inner.dispose();
      outer.dispose();
    }
  });

  it("keeps compressed table deltas fractional until a single frame is published", async (t) => {
    binding.dispose();
    lumine.config.set("editor.wheelScrollMultiplier", 2);
    const repaint = t.mock.fn();
    binding = lumine.scrollbars.bindNavigation(element, {
      wheel: { getVerticalScale: () => 0.125 },
      onScroll: repaint,
    });
    for (let i = 0; i < 8; i++)
      content.dispatchEvent(
        new WheelEvent("wheel", { deltaX: 1, deltaY: 3, cancelable: true, bubbles: true }),
      );
    await binding.finished;
    assert.ok(Math.abs(element.scrollTop - 3) <= 1);
    assert.ok(Math.abs(element.scrollLeft - 8) <= 1);
    assert.equal(repaint.mock.callCount(), 1);
  });

  it("pauses status animation for a moving keyboard page, including a non-editor list", (t) => {
    const activity = require("../../../../src/ui/input-activity");
    const active = () => document.body.hasAttribute("data-lumine-input-active");
    enableMotion();
    element.focus();
    activity.stopScrolling(window);
    t.after(() => activity.stopScrolling(window));
    element.dispatchEvent(new Event("scroll"));
    assert.equal(active(), false, "an idle scroll notification must not start a gesture");
    element.dispatchEvent(new Event("scrollend"));
    sendKey(element, "keydown", "PageDown");
    try {
      assert.equal(binding.active, true);
      element.scrollTop = 10;
      element.dispatchEvent(new Event("scroll"));
      assert.ok(active());
    } finally {
      sendKey(element, "keyup", "PageDown");
      binding.interrupt();
    }
  });

  it("reports step completion across queued taps, interruption and disposal", async () => {
    enableMotion();
    element.focus();
    const tap = () => {
      sendKey(element, "keydown", "PageDown");
      sendKey(element, "keyup", "PageDown");
    };
    assert.equal(binding.active, false);
    await binding.finished;
    tap();
    const first = binding.finished;
    tap();
    assert.equal(binding.active, true);
    assert.equal(binding.finished, first);
    binding.interrupt();
    await first;
    assert.equal(binding.active, false);
    tap();
    const next = binding.finished;
    assert.notEqual(next, first);
    binding.dispose();
    await next;
    assert.equal(binding.active, false);
  });

  it("cancels a pending native reveal at the scroll boundary before handing it to Chromium", async (t) => {
    const scroller = lumine.scrollbars.createPageScroller(element);
    const nativeScroll = t.mock.method(element, "scrollTo");
    const reveal = { top: 500, behavior: "smooth" };
    try {
      const first = scroller.scrollTo(reveal);
      scroller.scroll(null, -1);
      assert.deepEqual(await first, { interrupted: true });
      await scroller.finished;
      assert.equal(element.scrollTop, 0);
      assert.ok(
        !nativeScroll.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [reveal])),
      );

      scroller.scrollTo({ top: 250, behavior: "instant" });
      assert.equal(element.scrollTop, 250);
      scroller.scrollTo({ top: 0, behavior: "auto" });
      assert.equal(element.scrollTop, 0);

      const second = scroller.scrollTo(reveal);
      scroller.dispose();
      assert.deepEqual(await second, { interrupted: true });
      assert.ok(
        !nativeScroll.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [reveal])),
      );
    } finally {
      scroller.dispose();
    }
  });

  it("starts a fresh step if another command moved the port between frames", async (t) => {
    enableMotion();
    lumine.config.set("core.commandScrollDuration", 50);
    const scroller = lumine.scrollbars.createPageScroller(element, { getHeight: () => 120 });
    const frames = [];
    t.mock.method(scroller.frame, "schedule", (owner, callback) => frames.push(callback));
    try {
      scroller.scroll(null, 1);
      const old = scroller.finished;
      frames.shift()(window.performance.now() + 20);
      assert.equal(element.scrollTop, 12);
      element.scrollTop = 500;
      scroller.scroll(null, 1);
      assert.notEqual(scroller.finished, old);
      // The cancelled frame may already have been copied to the browser queue.
      for (const draw of frames.splice(0)) draw(window.performance.now() + 50);
      assert.equal(scroller.active, false);
      assert.equal(element.scrollTop, 530);
      await old;
    } finally {
      scroller.dispose();
    }
  });

  it("finishes a held step at a fractional native limit", async (t) => {
    enableMotion();
    binding.dispose();
    const scroller = lumine.scrollbars.createPageScroller(element);
    // At 110% zoom the last physical pixel can precede the rounded CSS limit.
    const limit = element.scrollHeight - element.clientHeight - 0.1;
    testMocks.getter(element, "scrollTop", () => limit);
    const frames = [];
    t.mock.method(scroller.frame, "schedule", (owner, callback) => frames.push(callback));
    try {
      const key = sendKey(element, "keydown", "PageDown");
      scroller.scroll({ originalEvent: key, type: "test:step" }, 1);
      const finished = scroller.finished;
      frames.shift()(window.performance.now() + 25);
      assert.equal(scroller.active, false);
      assert.equal(frames.length, 0);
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
      lumine.config.set("core.smoothScrolling", false);
      element.focus();
      const height = element.clientHeight - lumine.scrollbars.getGeometry(element).scrollEndInset;
      assert.equal(lumine.commands.canDispatch(element, "core:page-down"), !stepsOnly);
      assert.equal(sendKey(element, "keydown", "PageDown").defaultPrevented, true);
      sendKey(element, "keyup", "PageDown");
      assert.ok(Math.abs(element.scrollTop - height / 4) <= 1);
      assert.equal(revealed(), true);
      const top = element.scrollTop;
      sendKey(element, "keydown", "PageUp", { shiftKey: true });
      sendKey(element, "keyup", "PageUp");
      assert.ok(Math.abs(element.scrollTop - (top - height / 16)) <= 1);
      const before = element.scrollTop;
      await lumine.commands.dispatch(element, "core:scroll-down-precisely");
      assert.ok(Math.abs(element.scrollTop - (before + height / 16)) <= 1);
      const input = document.createElement("input");
      content.appendChild(input);
      input.focus({ preventScroll: true });
      assert.equal(lumine.commands.canDispatch(input, "core:scroll-down"), false);
      assert.equal(sendKey(input, "keydown", "PageDown").defaultPrevented, false);
      binding.dispose();
      assert.equal(lumine.commands.canDispatch(element, "core:scroll-down"), false);
    });
  }

  for (const smooth of [false, true]) {
    it(`carries fractional scroll steps between taps with smooth scrolling ${smooth}`, (t) => {
      lumine.config.set("core.smoothScrolling", smooth);
      lumine.config.set("core.commandScrollDistance", 1 / 64);
      lumine.config.set("core.commandScrollDuration", 50);
      const scroller = lumine.scrollbars.createPageScroller(element, { getHeight: () => 64 });
      const frames = [];
      t.mock.method(scroller.frame, "schedule", (owner, callback) => frames.push(callback));
      const tap = (direction) => {
        scroller.scroll(null, direction, { precise: true });
        if (frames.length) frames.shift()(window.performance.now() + 50);
        assert.equal(frames.length, 0);
      };
      try {
        for (let i = 0; i < 16; ++i) tap(1);
        assert.equal(element.scrollTop, 4);
        tap(1);
        element.scrollTop = 100;
        tap(1);
        assert.equal(element.scrollTop, 100);
        for (let i = 0; i < 5; ++i) tap(-1);
        assert.equal(element.scrollTop, 99);
      } finally {
        scroller.dispose();
      }
    });
  }

  it("uses the frame clock across steps, precision changes, release and interruption", (t) => {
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
    t.mock.method(scroller.frame, "schedule", (owner, callback) => {
      assert.equal(owner, window);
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
      assert.ok(Math.abs(port.scrollTop - 60) <= 1);
      sendKey(port, "keydown", "Shift", { shiftKey: true, altKey: false, ctrlKey: true });
      for (let ms = 325; ms <= 500; ms += 25) tick(ms);
      assert.ok(Math.abs(port.scrollTop - 70) <= 1);
      sendKey(port, "keyup", "F8");
      tick(525);
      assert.ok(Math.abs(port.scrollTop - 70) <= 1);
      assert.equal(frames.length, 0);
      down();
      port.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
      tick(550);
      assert.ok(Math.abs(port.scrollTop - 70) <= 1);
      down();
      scroller.dispose();
      tick(575);
      assert.ok(Math.abs(port.scrollTop - 70) <= 1);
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
      assert.ok(items.includes(first));
      element.scrollTop = 10;
      await waitForFrames(() => element.hasAttribute(marker), { frames: 60 });
      inner.scrollTop = 80;
      await waitForFrames(() => nested.scrollTop === 80, { frames: 60 });
      const next = document.elementFromPoint(90, 90);
      assert.notEqual(next, first);
      next.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 90, clientY: 90 }),
      );
      assert.equal(first.hasAttribute("data-scroll-hover"), true);
      assert.equal(next.hasAttribute("data-scroll-hover"), false);
      assert.equal(element.hasAttribute(marker), true);
      await move(91, 90);
      await waitForFrames(() => !element.hasAttribute(marker), { frames: 60 });
      assert.equal(first.hasAttribute("data-scroll-hover"), false);
      inner.scrollTop = 40;
      await waitForFrames(() => inner.hasAttribute(marker), { frames: 60 });
      nested.dispose();
      assert.equal(inner.hasAttribute(marker), false);
      assert.equal(next.hasAttribute("data-scroll-hover"), false);
    } finally {
      nested.dispose();
      await move(5, 5);
    }
  });

  it("owns line, page, edge and horizontal commands with boundary activity", async () => {
    for (const command of ["core:move-up", "core:page-up", "core:move-to-top"]) {
      await lumine.commands.dispatch(element, command);
      assert.equal(element.scrollTop, 0);
      assert.equal(revealed(), true);
      controller.activity.clear();
    }
    await lumine.commands.dispatch(element, "core:move-down");
    const line = element.scrollTop;
    assert.ok(line > 0);
    await lumine.commands.dispatch(element, "core:page-down");
    assert.ok(element.scrollTop > line);
    await lumine.commands.dispatch(element, "core:move-to-bottom");
    assert.equal(element.scrollTop, element.scrollHeight - element.clientHeight);
    await lumine.commands.dispatch(element, "core:move-right");
    assert.ok(element.scrollLeft > 0);
    await lumine.commands.dispatch(element, "core:move-left");
    assert.equal(element.scrollLeft, 0);
  });

  it("leaves controls, editable descendants and custom selection widgets to their handlers", () => {
    for (const tag of ["input", "textarea", "select", "button", "a", "summary"]) {
      const control = document.createElement(tag);
      content.append(control);
      assert.equal(lumine.commands.canDispatch(control, "core:page-down"), false);
      control.remove();
    }
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    const child = document.createElement("span");
    editable.append(child);
    content.append(editable);
    assert.equal(lumine.commands.canDispatch(child, "core:page-down"), false);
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
      assert.equal(lumine.commands.canDispatch(widget, "core:page-down"), false);
      widget.remove();
    }
    assert.equal(revealed(), false);
  });

  it("does not claim a nested managed scrollport or change text selection", async () => {
    const inner = document.createElement("div");
    inner.style.cssText = "width:100px;height:60px;overflow:auto";
    inner.textContent = "read-only text";
    content.append(inner);
    const nested = lumine.scrollbars.attach(inner, { layout: "gutter" });
    try {
      assert.equal(lumine.commands.canDispatch(inner, "core:page-down"), false);
      const range = document.createRange();
      range.selectNodeContents(inner);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      const selected = window.getSelection().toString();
      await lumine.commands.dispatch(element, "core:page-down");
      assert.equal(window.getSelection().toString(), selected);
    } finally {
      window.getSelection().removeAllRanges();
      nested.dispose();
    }
  });

  async function checkNavigationAfterAdoption(command) {
    lumine.config.set("core.smoothScrolling", false);
    content.style.width = "100px";
    for (let pass = 0; pass < 3; pass++) controller.write(controller.read());
    const inner = document.createElement("div");
    inner.style.cssText = "width:100px;height:60px;overflow:auto";
    content.append(inner);
    const nested = lumine.scrollbars.attach(inner, { layout: "gutter" });
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;left:-1000px;top:0;width:500px;height:300px";
    globalThis.attachToDOM(frame);
    const targetDocument = frame.contentDocument;
    const targetWindow = frame.contentWindow;
    testMocks.method(targetWindow.performance, "now", () => Date.now());
    testMocks.method(targetWindow, "setTimeout", (callback, delay) =>
      window.setTimeout(callback, delay),
    );
    testMocks.method(targetWindow, "clearTimeout", (id) => window.clearTimeout(id));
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
      assert.equal(destination.controllers.has(element), false);
      assert.equal(lumine.commands.canDispatch(inner, "core:page-down"), false);
      const dimensions = ["clientWidth", "clientHeight", "scrollWidth", "scrollHeight"].map(
        (property) => testMocks.getter(element, property),
      );
      await lumine.commands.dispatch(element, command);
      const adopted = destination.controllers.get(element);
      assert.notEqual(adopted, undefined);
      if (command === "core:move-down")
        assert.equal(
          dimensions.every((measurement) => measurement.mock.callCount() === 0),
          true,
        );
      assert.ok(element.scrollTop > 0);
      if (!adopted) return;
      for (let pass = 0; pass < 8; pass++) {
        await Promise.resolve();
        for (const queue of [reads, writes])
          for (const request of queue.splice(0)) if (!request.disposed) request.callback();
      }
      assert.equal(adopted.activity?.active, true);
      assert.equal(adopted.layer.classList.contains("is-revealed"), true);
      specClock.tick(700);
      assert.equal(adopted.activity.active, false);
      lumine.scrollbars.releaseDocument(targetDocument);
      assert.equal(lumine.commands.canDispatch(element, "core:page-down"), false);
      assert.equal(element.hasAttribute("data-lumine-scroll-navigation"), false);
    } finally {
      nested.dispose();
      lumine.scrollbars.releaseDocument(targetDocument);
      frame.remove();
    }
  }

  for (const command of ["core:move-down", "core:scroll-down"]) {
    it(`keeps the first ${command} intent after adoption before the destination layout scan`, () => {
      return checkNavigationAfterAdoption(command);
    });
  }

  it("leaves inert documents unavailable until their content belongs to a window", () => {
    const inert = document.implementation.createHTMLDocument("inert scrollport");
    const port = inert.createElement("div");
    inert.body.append(port);
    const registration = lumine.scrollbars.bindNavigation(port);
    try {
      assert.equal(lumine.commands.canDispatch(port, "core:page-down"), false);
    } finally {
      registration.dispose();
    }
  });

  it("keeps wheel, restoration and content changes outside the navigation deadline", async () => {
    await lumine.commands.dispatch(element, "core:move-down");
    specClock.tick(600);
    element.scrollTop = 400;
    element.dispatchEvent(new Event("scroll"));
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    content.append(document.createElement("span"));
    assert.equal(revealed(), true);
    specClock.tick(100);
    assert.equal(revealed(), false);
    element.scrollTop = 500;
    element.dispatchEvent(new Event("scroll"));
    assert.equal(revealed(), false);
  });

  it("removes only its own commands and bindings on disposal", () => {
    assert.equal(lumine.commands.canDispatch(element, "core:page-down"), true);
    assert.throws(() => lumine.scrollbars.bindNavigation(element));
    binding.dispose();
    assert.equal(lumine.commands.canDispatch(element, "core:page-down"), false);
    assert.equal(element.hasAttribute("data-lumine-scroll-navigation"), false);
    binding = lumine.scrollbars.bindNavigation(element);
    assert.equal(lumine.commands.canDispatch(element, "core:page-down"), true);
  });

  it("shares keymaps across view owners and keeps the surviving owner's bindings", () => {
    const count = () =>
      lumine.keymaps.getKeyBindings().filter((key) => key.source === "core-scrollbar-navigation")
        .length;
    const before = count();
    assert.ok(before > 0);
    const other = document.createElement("div");
    globalThis.attachToDOM(other);
    const registration = lumine.scrollbars.bindNavigation(other);
    try {
      assert.equal(count(), before);
      binding.dispose();
      assert.equal(count(), before);
      assert.equal(lumine.commands.canDispatch(other, "core:page-down"), true);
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
    assert.equal(lumine.commands.canDispatch(element, "core:move-down"), false);
    wrapper.hidden = false;
    await lumine.commands.dispatch(element, "core:move-down");
    assert.ok(element.scrollTop > 0);
    wrapper.before(element);
    wrapper.remove();
  });

  it("rejects a saved target in a retained tab without reading its geometry", async (t) => {
    const pane = document.createElement("div");
    element.before(pane);
    pane.append(element);
    t.after(() => {
      pane.before(element);
      pane.remove();
    });
    const height = t.mock.getter(element, "clientHeight");
    const move = t.mock.method(element, "scrollTo");
    pane.setAttribute("data-pane-layout-inactive", "");
    for (const command of ["core:move-down", "core:page-down", "core:scroll-down"]) {
      assert.equal(lumine.commands.canDispatch(content, command), false);
      lumine.commands.dispatch(content, command);
    }
    assert.equal(height.mock.callCount(), 0);
    assert.equal(move.mock.callCount(), 0);
    pane.removeAttribute("data-pane-layout-inactive");
    await lumine.commands.dispatch(content, "core:page-down");
    assert.ok(element.scrollTop > 0);
  });

  it("cancels a pending reveal and a running page step when their tab is covered", async (t) => {
    binding.dispose();
    enableMotion();
    const scroller = lumine.scrollbars.createPageScroller(element);
    const frames = [];
    t.mock.method(scroller.frame, "schedule", (owner, callback) => frames.push(callback));
    const draw = () => frames.shift()(window.performance.now() + 40);
    try {
      const reveal = scroller.scrollTo({ top: 500, behavior: "smooth" });
      element.setAttribute("data-pane-layout-inactive", "");
      draw();
      assert.deepEqual(await reveal, { interrupted: true });
      assert.equal(element.scrollTop, 0);
      element.removeAttribute("data-pane-layout-inactive");
      scroller.scroll(null, 1);
      assert.ok(scroller.active);
      const finished = scroller.finished;
      element.setAttribute("data-pane-layout-inactive", "");
      draw();
      assert.equal(scroller.active, false);
      await finished;
      assert.equal(element.scrollTop, 0);
    } finally {
      scroller.dispose();
    }
  });

  it("stops a custom wheel before reading a retained scrollport", (t) => {
    binding.dispose();
    enableMotion();
    const scroller = lumine.scrollbars.createPageScroller(element, { wheel: true });
    try {
      const height = t.mock.getter(element, "clientHeight");
      element.setAttribute("data-pane-layout-inactive", "");
      assert.equal(scroller.wheel.prepareScrollFrame(), false);
      assert.equal(height.mock.callCount(), 0);
      element.removeAttribute("data-pane-layout-inactive");
      assert.equal(scroller.wheel.prepareScrollFrame(), true);
    } finally {
      scroller.dispose();
    }
  });

  it("abandons a page command when its start hook closes the view", (t) => {
    binding.dispose();
    enableMotion();
    const scroller = lumine.scrollbars.createPageScroller(element, {
      onStart() {
        scroller.dispose();
      },
    });
    const move = t.mock.method(element, "scrollTo");
    scroller.scroll(null, 1);
    assert.equal(scroller.active, false);
    assert.equal(move.mock.callCount(), 0);
  });

  window.itWithDocumentFocus(
    "routes actual keys on read-only native content without hijacking a button",
    async (t) => {
      specClock.useRealClock();
      const native = document.createElement("div");
      native.className = "native-key-bindings";
      native.tabIndex = 0;
      content.append(native);
      const input = async (keyCode, modifiers = []) => {
        for (const type of ["keyDown", "char", "keyUp"])
          await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode, modifiers });
      };
      native.focus({ preventScroll: true });
      const activityChanged = t.mock.method(controller.activity, "onChange");
      const didReveal = () => globalThis.callArgs(activityChanged).some(([active]) => active);
      await input("Down");
      await window.waitForFrames(() => element.scrollTop > 0 && didReveal(), {
        description: "native ArrowDown to scroll and reveal the scrollbar",
      });
      assert.ok(element.scrollTop > 0);
      assert.equal(didReveal(), true);
      await input("Home");
      await window.waitForFrames(() => element.scrollTop === 0, {
        description: "native Home to return to the start",
      });
      assert.equal(element.scrollTop, 0);
      controller.activity.clear();
      activityChanged.mock.resetCalls();
      await input("Up");
      // The viewport does not move at the boundary. Record the activation even
      // if the transient chrome has expired by the time the test observes it.
      await conditionPromise(didReveal, "ArrowUp at the scroll boundary to reveal the scrollbar");
      assert.equal(element.scrollTop, 0);
      await input(" ");
      await window.waitForFrames(() => element.scrollTop > 0, {
        description: "native Space to scroll down",
      });
      assert.ok(element.scrollTop > 0);
      await input(" ", ["shift"]);
      await window.waitForFrames(() => element.scrollTop === 0, {
        description: "native Shift+Space to scroll back to the start",
      });
      assert.equal(element.scrollTop, 0);
      const button = document.createElement("button");
      const clicked = t.mock.fn();
      button.textContent = "Action";
      button.addEventListener("click", clicked);
      content.prepend(button);
      button.focus({ preventScroll: true });
      assert.equal(document.activeElement, button);
      controller.activity.clear();
      await input(" ");
      await window.waitForFrames(() => clicked.mock.callCount() === 1, {
        description: "native Space activation to reach the focused button",
      });
      assert.equal(clicked.mock.callCount(), 1);
      assert.equal(revealed(), false);
      const custom = document.createElement("div");
      custom.setAttribute("role", "button");
      custom.tabIndex = 0;
      const activated = t.mock.fn();
      custom.addEventListener("keydown", (event) => {
        if (event.key === " ") {
          event.preventDefault();
          activated();
        }
      });
      content.prepend(custom);
      custom.focus({ preventScroll: true });
      await input(" ");
      await window.waitForFrames(() => activated.mock.callCount() === 1, {
        description: "native Space activation to reach the focused ARIA button",
      });
      assert.equal(activated.mock.callCount(), 1);
      assert.equal(revealed(), false);
    },
  );
});
