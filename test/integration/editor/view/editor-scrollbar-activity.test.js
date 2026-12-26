const { describe, beforeEach, afterEach, it } = require("node:test");
const useTestClock = require("../../../../spec/helpers/test-clock");
const clock = useTestClock({ observeTimeouts: true });
const assert = require("node:assert/strict");
describe("Editor scrollbar activity", () => {
  let editor, element, component, itemViews;

  beforeEach((t) => {
    t.mock.method(window.performance, "now", () => Date.now());
    lumine.config.set("editor.softWrap", false);
    editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
    editor.setText(Array(100).fill("long source line ".repeat(20)).join("\n"));
    editor.setCursorBufferPosition([0, 0]);
    element = editor.getElement();
    element.dataset.scrollbarKind = "panel";
    element.style.cssText = "width:360px;height:160px;--scrollbar-size-editor:10px";
    component = element.getComponent();
    component.setScrollTop(0);
    component.setScrollLeft(0);
    itemViews = document.createElement("div");
    itemViews.className = "item-views";
    itemViews.style.cssText = "position:fixed;left:20px;top:20px";
    itemViews.appendChild(element);
    attachToDOM(itemViews);
    element.setUpdatedSynchronously(true);
    editor.setSoftWrapped(false);
    component.updateSync();
    component.setScrollTop(0);
    component.setScrollLeft(0);
    component.updateSync();
    component.scrollbarActivity?.clear();
  });

  afterEach(() => {
    editor.destroy();
    element.remove();
    itemViews.remove();
  });

  function revealed() {
    return component.refs.scrollContainer.classList.contains("is-revealed");
  }

  function pointer(target, type, position) {
    const bounds = target.getBoundingClientRect();
    position ??= { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        pointerId: 1,
        clientX: position.x,
        clientY: position.y,
      }),
    );
    return position;
  }

  it("shares one recent-activity deadline across explicit navigation commands", async () => {
    assert.equal(revealed(), false);
    window.setTimeout.mock.resetCalls();
    await lumine.commands.dispatch(element, "core:move-down");
    assert.equal(editor.getCursorBufferPosition().row, 1);
    assert.equal(revealed(), true);
    clock.tick(600);
    await lumine.commands.dispatch(element, "core:move-right");
    assert.equal(editor.getCursorBufferPosition().column, 1);
    assert.equal(
      globalThis.callArgs(window.setTimeout).filter((args) => args[1] === 700).length,
      1,
    );
    clock.tick(100);
    assert.equal(revealed(), true);
    clock.tick(599);
    assert.equal(revealed(), true);
    clock.tick(1);
    assert.equal(revealed(), false);
  });

  for (const smoothScrolling of [false, true]) {
    it(`keeps wheel scrolling and its animation frames quiet with smoothScrolling=${smoothScrolling}`, (t) => {
      editor.update({ smoothScrolling });
      t.mock.method(component.scrollAnimator, "raf", () => 1);
      t.mock.method(component.scrollAnimator, "caf", () => {});
      window.setTimeout.mock.resetCalls();
      const event = new WheelEvent("wheel", {
        deltaX: 80,
        deltaY: 100,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(revealed(), false);
      if (smoothScrolling) {
        assert.equal(component.getScrollTop(), 0);
        component.scrollAnimator.advance(1000 / 60);
        assert.ok(component.getScrollTop() > 0);
        assert.equal(revealed(), false);
        component.scrollAnimator.advance(1000);
      }
      assert.ok(component.getScrollTop() > 0);
      assert.ok(component.getScrollLeft() > 0);
      assert.equal(revealed(), false);
      assert.equal(
        window.setTimeout.mock.calls.map((call) => call.arguments).filter((args) => args[1] === 700)
          .length,
        0,
      );
    });

    it(`does not extend or cancel a command deadline with wheel or momentum when smoothScrolling=${smoothScrolling}`, async (t) => {
      editor.update({ smoothScrolling });
      t.mock.method(component.scrollAnimator, "raf", () => 1);
      t.mock.method(component.scrollAnimator, "caf", () => {});
      await lumine.commands.dispatch(element, "core:move-down");
      clock.tick(600);
      assert.equal(component.applyWheelScroll(80, 100, performance.now()), true);
      if (smoothScrolling) component.scrollAnimator.advance(1000 / 60);
      assert.equal(revealed(), true);
      clock.tick(99);
      assert.equal(revealed(), true);
      clock.tick(1);
      assert.equal(revealed(), false);
      assert.equal(component.applyWheelScroll(20, 30, performance.now(), true), true);
      if (smoothScrolling) component.scrollAnimator.advance(1000);
      assert.equal(revealed(), false);
    });
  }

  it("reveals an explicit cursor command inside the viewport without requiring a scroll", async () => {
    await lumine.commands.dispatch(element, "core:move-down");
    assert.equal(editor.getCursorBufferPosition().row, 1);
    assert.equal(component.getScrollTop(), 0);
    assert.equal(revealed(), true);
    clock.tick(700);
    assert.equal(revealed(), false);
  });

  it("keeps programmatic cursor, selection and scroll changes quiet", () => {
    window.setTimeout.mock.resetCalls();
    editor.moveDown();
    editor.setSelectedBufferRange([
      [2, 1],
      [3, 4],
    ]);
    element.setScrollTop(30);
    element.setScrollLeft(40);
    assert.equal(component.getScrollTop(), 30);
    assert.equal(component.getScrollLeft(), 40);
    component.refs.scrollContainer.dispatchEvent(new Event("scroll"));
    assert.equal(revealed(), false);
    assert.equal(
      window.setTimeout.mock.calls.map((call) => call.arguments).filter((args) => args[1] === 700)
        .length,
      0,
    );
  });

  it("does not renew a command deadline during a programmatic animated scroll", async (t) => {
    t.mock.method(component.scrollAnimator, "raf", () => 1);
    t.mock.method(component.scrollAnimator, "caf", () => {});
    await lumine.commands.dispatch(element, "core:move-down");
    clock.tick(600);
    assert.equal(component.scrollAnimator.scrollTo({ top: 100, left: 80, duration: 120 }), true);
    component.scrollAnimator.advance(1000 / 60);
    assert.equal(revealed(), true);
    clock.tick(100);
    assert.equal(revealed(), false);
    component.scrollAnimator.advance(1000);
    assert.equal(component.getScrollTop(), 100);
    assert.equal(component.getScrollLeft(), 80);
    assert.equal(revealed(), false);
  });

  for (const command of ["core:move-up", "editor:scroll-up", "editor:scroll-to-cursor"]) {
    it(`reveals handled ${command} at the document boundary`, async () => {
      await lumine.commands.dispatch(element, command);
      assert.equal(editor.getCursorBufferPosition().row, 0);
      assert.equal(component.getScrollTop(), 0);
      assert.equal(revealed(), true);
      clock.tick(700);
      assert.equal(revealed(), false);
    });
  }

  it("does not treat text edits and reload selection adjustments as navigation", () => {
    editor.insertText("x");
    assert.equal(revealed(), false);
    component.didChangeSelectionRange({ textChanged: false, origin: "reload" });
    assert.equal(revealed(), false);
  });

  it("does not create activity timers for an editor whose content fits", () => {
    editor.update({ scrollPastEnd: false });
    editor.setText("short");
    component.updateSync();
    assert.equal(component.canScrollVertically(), false);
    assert.equal(component.canScrollHorizontally(), false);
    assert.ok(!component.scrollbarActivity);
    window.setTimeout.mock.resetCalls();
    editor.moveRight();
    assert.equal(lumine.scrollbars.reveal(element), false);
    assert.equal(
      window.setTimeout.mock.calls.map((call) => call.arguments).filter((args) => args[1] === 700)
        .length,
      0,
    );
  });

  it("reveals through the public API without rendering or invalidating marker geometry", (t) => {
    const changes = [];
    const subscription = element.onDidChangeScrollGeometry((geometry) => changes.push(geometry));
    const geometry = component.lastScrollGeometry;
    t.mock.method(component, "updateSync");
    try {
      assert.equal(lumine.scrollbars.reveal(element), true);
      assert.equal(revealed(), true);
      clock.tick(700);
      assert.equal(revealed(), false);
      assert.equal(component.updateSync.mock.callCount(), 0);
      assert.equal(component.lastScrollGeometry, geometry);
      assert.deepEqual(changes, []);
    } finally {
      subscription.dispose();
    }
  });

  itWithDocumentFocus("lets a recent pulse expire while keyboard focus remains", () => {
    itemViews.style.left = "-1000px";
    component.didFocus();
    const rail = component.refs.verticalScrollbar.element;
    rail.style.transition = "none";
    assert.equal(document.activeElement, component.getHiddenInput());
    assert.equal(component.revealScrollbars(), true);
    assert.equal(revealed(), true);
    clock.tick(700);
    assert.equal(component.focused, true);
    assert.equal(document.activeElement, component.getHiddenInput());
    assert.equal(revealed(), false);
    assert.equal(getComputedStyle(rail).opacity, "0");
  });

  for (const release of ["pointerup", "pointercancel"]) {
    it(`keeps a stationary drag visible after the pulse expires until ${release}`, () => {
      const scrollbar = component.refs.verticalScrollbar.scrollbar;
      component.revealScrollbars();
      const position = pointer(scrollbar.thumb, "pointerdown");
      clock.tick(701);
      assert.equal(component.scrollbarActivity.active, false);
      assert.equal(revealed(), true);
      pointer(scrollbar.element, release, position);
      assert.equal(revealed(), false);
    });
  }

  for (const orientation of ["vertical", "horizontal"]) {
    it(`keeps a ${orientation} track click visible only while held without creating activity`, () => {
      const scrollbar = component.refs[`${orientation}Scrollbar`].scrollbar;
      const bounds = scrollbar.element.getBoundingClientRect();
      const position = {
        x: bounds.left + bounds.width * (orientation === "horizontal" ? 0.8 : 0.5),
        y: bounds.top + bounds.height * (orientation === "vertical" ? 0.8 : 0.5),
      };
      window.setTimeout.mock.resetCalls();
      pointer(scrollbar.element, "pointerdown", position);
      assert.ok(
        (orientation === "vertical" ? component.getScrollTop() : component.getScrollLeft()) > 0,
      );
      assert.equal(component.scrollbarActivity.active, false);
      assert.equal(revealed(), true);
      clock.tick(701);
      assert.equal(revealed(), true);
      pointer(scrollbar.element, "pointerup", position);
      assert.equal(revealed(), false);
      assert.equal(
        window.setTimeout.mock.calls.map((call) => call.arguments).filter((args) => args[1] === 700)
          .length,
        0,
      );
    });
  }

  for (const [layout, kind] of [
    ["overlay", "document"],
    ["gutter", "inline"],
  ]) {
    it(`keeps the ${layout} ${kind} presentation persistent without an activity timer`, () => {
      element.dataset.scrollbarLayout = layout;
      element.dataset.scrollbarKind = kind;
      component.updateSync();
      window.setTimeout.mock.resetCalls();
      component.setScrollTop(30);
      component.setScrollLeft(40);
      assert.ok(!component.scrollbarActivity);
      assert.equal(component.revealScrollbars(), false);
      assert.equal(
        window.setTimeout.mock.calls.map((call) => call.arguments).filter((args) => args[1] === 700)
          .length,
        0,
      );
      assert.equal(component.refs.scrollContainer.classList.contains("is-persistent"), true);
    });
  }

  it("retires a pulse when the presentation becomes persistent", () => {
    component.revealScrollbars();
    element.dataset.scrollbar = "always";
    component.updateSync();
    assert.ok(!component.scrollbarActivity);
    assert.equal(revealed(), false);
    clock.tick(701);
    element.dataset.scrollbar = "hover";
    component.updateSync();
    assert.equal(revealed(), false);
    assert.equal(component.revealScrollbars(), true);
    assert.equal(revealed(), true);
  });

  it("retires activity and captured drags on detach and starts clean when reattached", () => {
    const scrollbar = component.refs.verticalScrollbar.scrollbar;
    component.revealScrollbars();
    pointer(scrollbar.thumb, "pointerdown");
    element.remove();
    assert.equal(scrollbar.drag, null);
    assert.ok(!component.scrollbarActivity);
    assert.equal(revealed(), false);
    assert.equal(component.revealScrollbars(), false);
    clock.tick(1000);
    itemViews.appendChild(element);
    component.updateSync();
    assert.equal(revealed(), false);
    assert.equal(component.revealScrollbars(), true);
  });

  it("cancels the active deadline when the model is destroyed before DOM removal", (t) => {
    component.revealScrollbars();
    editor.destroy();
    assert.ok(!component.scrollbarActivity);
    assert.equal(revealed(), false);
    t.mock.method(component, "syncScrollbarVisibility");
    clock.tick(1000);
    assert.equal(component.syncScrollbarVisibility.mock.callCount(), 0);
  });
});
