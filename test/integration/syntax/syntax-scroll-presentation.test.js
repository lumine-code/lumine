const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const { Point, Range } = require("../../../src/buffer/text-buffer");

describe("Scrolling while syntax is unavailable", () => {
  let service, editor, mode, element, component, snapshots, stamp;

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    service = new Service(lumine.grammars);
    editor = lumine.workspace.buildTextEditor({
      autoHeight: false,
      softWrapped: false,
      wheelScrollMultiplier: 1,
      wheelScrollDuration: 120,
    });
    editor.setText(("const value = 1; // " + "details ".repeat(60) + "\n").repeat(300));
    mode = new WorkerMode({
      buffer: editor.getBuffer(),
      service,
      grammar: lumine.grammars.grammarForScopeName("source.js"),
    });
    editor.getBuffer().setLanguageMode(mode);
    element = editor.getElement();
    element.style.cssText = "height:200px;width:800px";
    await mode.ready;
    editor.update({
      softWrapped: false,
      unwrappedLineLengthLimit: Infinity,
      wheelScrollMultiplier: 1,
      wheelScrollDuration: 120,
    });
    const owner = {};
    const copy = (first, last) =>
      mode.cache.captureRange(new Point(first, 0), new Point(last, 0), new Point(first, 0), []);
    snapshots = {};
    for (const [name, first, last] of [
      ["initial", 0, 40],
      ["first", 80, 150],
      ["last", 180, 260],
    ]) {
      mode.requestHighlighting(owner, [[first, last - 1]], false, { priority: 0, prefetch: false });
      await mode.refresh();
      assert.ok(
        mode.scopeDescriptorForPosition([first + 10, 14]).scopes.includes("constant.numeric.js"),
      );
      snapshots[name] = copy(first, last);
    }
    stamp = {
      revision: editor.getBuffer().getTextRevision(),
      generation: mode.session.generation,
      presentation: mode.presentationVersion,
    };
    // Keep real parser-produced colors, then prevent any more worker work.
    // Navigation must finish even if no syntax reply ever arrives.
    t.mock.method(mode, "schedule", () => {});
    clearTimeout(mode.timer);
    mode.timer = null;
    mode.requestHighlighting(owner, [], false);
    mode.cache.clear();
    globalThis.attachToDOM(element);
    element.setUpdatedSynchronously(true);
    component = element.component;
    component.scrollAnimator.raf = () => 0;
    component.scrollAnimator.caf = () => {};
    component.updateSync();
  });

  afterEach(async () => {
    editor?.destroy();
    element?.remove();
    await service?.dispose();
  });

  function finishAnimation() {
    let frames = 0;
    while (component.scrollAnimator.isAnimating() && frames++ < 100)
      component.scrollAnimator.advance(1000 / 60);
    assert.equal(component.scrollAnimator.isAnimating(), false);
  }

  function expectVisible(row) {
    assert.ok(editor.getFirstVisibleScreenRow() <= row);
    assert.ok(editor.getLastVisibleScreenRow() >= row);
    assert.ok(component.renderedScreenLinesStartRow <= row);
    assert.ok(component.renderedScreenLinesStartRow + component.renderedScreenLines.length > row);
    const request = mode.requestsByOwner.get(editor.displayLayer);
    assert.equal(request.priority, 0);
    assert.equal(
      request.ranges.some(([first, last]) => first <= row && last >= row),
      true,
    );
  }

  function publish(name, first, last) {
    mode.cache.replace(snapshots[name], stamp);
    mode.emitter.emit("did-change-highlighting", new Range([first, 0], [last, 0]));
    component.updateSync();
  }

  for (const smooth of [false, true])
    it(`moves both wheel axes without syntax replies (smooth=${smooth})`, async (t) => {
      editor.update({ smoothScrolling: smooth });
      const top = 100 * component.getLineHeight();
      const preventDefault = t.mock.fn();
      const updated = component.getNextUpdatePromise();
      const transform = component.refs.content.style.transform;
      component.didMouseWheel({ deltaX: 300, deltaY: top, deltaMode: 0, preventDefault });
      assert.equal(preventDefault.mock.callCount(), 1);
      if (smooth) {
        component.scrollAnimator.advance(1000 / 60);
        assert.ok(component.getScrollTop() > 0);
        assert.ok(component.getScrollLeft() > 0);
        assert.notEqual(component.refs.content.style.transform, transform);
        finishAnimation();
      }
      assert.equal(component.getScrollTop(), top);
      assert.equal(component.getScrollLeft(), 300);
      expectVisible(100);
      assert.equal(mode.cache.snapshots.length, 0);
      await updated;
    });

  it("lets thumb drags and track clicks take over both axes before colors arrive", () => {
    const height = component.getLineHeight();
    component.scrollAnimator.scrollBy({ x: 100, y: height * 10, duration: 120 });
    component.scrollAnimator.advance(1000 / 60);
    assert.equal(component.scrollAnimator.isAnimating(), true);
    const rail = component.refs.verticalScrollbar.element;
    const thumb = rail.querySelector(".scrollbar-thumb");
    const rect = thumb.getBoundingClientRect();
    const pointer = {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    thumb.dispatchEvent(new PointerEvent("pointerdown", pointer));
    assert.equal(component.scrollAnimator.isAnimating(), false);
    rail.dispatchEvent(new PointerEvent("pointerup", pointer));
    component.didScrollScrollbar({ orientation: "vertical", position: 100 * height });
    assert.equal(component.getScrollTop(), 100 * height);
    expectVisible(100);
    component.didScrollScrollbar({ orientation: "horizontal", position: 250 });
    assert.equal(component.getScrollLeft(), 250);
    component.scrollAnimator.scrollBy({ x: 100, y: height * 10, duration: 120 });
    component.didScrollScrollbar({ orientation: "vertical", position: 200 * height, jump: true });
    component.didScrollScrollbar({ orientation: "horizontal", position: 500, jump: true });
    assert.equal(component.scrollAnimator.isAnimating(), false);
    assert.equal(component.getScrollTop(), 200 * height);
    assert.equal(component.getScrollLeft(), 500);
    assert.equal(component.refs.verticalScrollbar.props.scrollTop, 200 * height);
    assert.equal(component.refs.horizontalScrollbar.props.scrollLeft, 500);
    expectVisible(200);
    assert.equal(mode.cache.snapshots.length, 0);
  });

  it("reveals search selections and programmatic destinations without colors", async () => {
    // Buffer search preserves its selection, then reveals the result through
    // this separate scroll request.
    const updated = component.getNextUpdatePromise();
    editor.setSelectedBufferRange(
      [
        [100, 6],
        [100, 11],
      ],
      { autoscroll: false },
    );
    editor.scrollToCursorPosition({ mode: "center" });
    component.updateSync();
    assert.equal(editor.getSelectedText(), "value");
    expectVisible(100);
    editor.setCursorBufferPosition([200, 0], { autoscroll: true });
    component.updateSync();
    expectVisible(200);
    editor.scrollToBufferPosition([120, 0], { mode: "center" });
    component.updateSync();
    expectVisible(120);
    element.setScrollTop(220 * component.getLineHeight());
    element.setScrollLeft(400);
    component.updateSync();
    assert.equal(component.getScrollTop(), 220 * component.getLineHeight());
    assert.equal(component.getScrollLeft(), 400);
    expectVisible(220);
    assert.equal(mode.cache.snapshots.length, 0);
    await updated;
  });

  it("schedules rendered updates for bottom and right API destinations", async (t) => {
    const top = 100 * component.getLineHeight();
    const updated = component.getNextUpdatePromise();
    const schedule = t.mock.method(component, "scheduleUpdate");
    assert.equal(element.setScrollBottom(top + component.getScrollContainerClientHeight()), true);
    assert.equal(element.setScrollRight(300 + component.getScrollContainerClientWidth()), true);
    assert.equal(schedule.mock.callCount(), 2);
    assert.equal(component.getScrollTop(), top);
    assert.equal(component.getScrollLeft(), 300);
    expectVisible(100);
    await updated;
    schedule.mock.resetCalls();
    assert.equal(element.setScrollBottom(element.getScrollBottom()), false);
    assert.equal(element.setScrollRight(element.getScrollRight()), false);
    assert.equal(schedule.mock.callCount(), 0);
    assert.equal(mode.cache.snapshots.length, 0);
  });

  it("recolors the mounted destination without replaying obsolete navigation", async () => {
    const height = component.getLineHeight();
    const updated = component.getNextUpdatePromise();
    component.didScrollScrollbar({ orientation: "vertical", position: 100 * height });
    component.didScrollScrollbar({ orientation: "vertical", position: 200 * height });
    expectVisible(200);
    assert.equal(element.querySelectorAll(".syntax--constant").length, 0);
    await updated;
    const mounted = component.mountedTileStartRow;
    const transform = component.refs.lineTiles.style.transform;
    publish("first", 80, 150);
    assert.equal(component.getScrollTop(), 200 * height);
    assert.equal(element.querySelectorAll(".syntax--constant").length, 0);
    publish("last", 180, 260);
    assert.equal(component.getScrollTop(), 200 * height);
    assert.equal(component.mountedTileStartRow, mounted);
    assert.equal(component.refs.lineTiles.style.transform, transform);
    assert.ok(element.querySelectorAll(".syntax--constant").length > 0);
    publish("initial", 0, 40);
    assert.equal(component.getScrollTop(), 200 * height);
    expectVisible(200);
  });

  it("keeps new text out of old tiles when a worker reply overtakes the edit frame", async (t) => {
    element.setUpdatedSynchronously(false);
    const previous = component.lineComponentForRow(0).element.textContent;
    const pending = component.getNextUpdatePromise();
    editor.setCursorBufferPosition([0, 6]);
    editor.insertText("abc");
    const build = t.mock.method(component, "screenLinesForRendering");
    for (let i = 0; i < 3; i++)
      mode.emitter.emit("did-change-highlighting", new Range([0, 0], [3, 0]));
    assert.equal(component.lineComponentForRow(0).element.textContent, previous);
    assert.equal(build.mock.callCount(), 0);
    component.constructor.getScheduler().performDocumentUpdate();
    await pending;
    assert.equal(build.mock.callCount(), 1);
    assert.equal(
      component.lineComponentForRow(0).element.textContent,
      editor.lineTextForBufferRow(0),
    );
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 9]);
    build.mock.resetCalls();
    mode.emitter.emit("did-change-highlighting", new Range([0, 0], [3, 0]));
    assert.ok(build.mock.callCount() > 0, "settled rows still receive immediate colors");
  });

  it("paints visible tokens immediately and reads their styles once during scheduled measurement", async (t) => {
    element.setUpdatedSynchronously(false);
    const shape = t.mock.method(component, "updateShapingBoundaries");
    const updated = component.getNextUpdatePromise();
    mode.cache.replace(snapshots.initial, stamp);
    for (const [first, last] of [
      [0, 3],
      [3, 6],
    ]) {
      mode.emitter.emit("did-change-highlighting", new Range([first, 0], [last, 0]));
    }

    assert.ok(element.querySelector(".syntax--constant"));
    assert.equal(shape.mock.callCount(), 0);
    component.constructor.getScheduler().performDocumentUpdate();
    await updated;
    assert.equal(shape.mock.callCount(), 1);
    assert.equal(component.shapingUpdates.size, 0);
    assert.equal(component.getScrollTop(), 0);
  });

  it("keeps the accepted destination when hidden and revealed before syntax is ready", () => {
    editor.update({ smoothScrolling: true });
    const top = 200 * component.getLineHeight();
    component.didMouseWheel({ deltaY: top, preventDefault() {} });
    component.scrollAnimator.advance(1000 / 60);
    component.didHide();
    assert.equal(component.scrollAnimator.isAnimating(), false);
    assert.equal(component.getScrollTop(), top);
    publish("first", 80, 150);
    component.didShow();
    component.updateSync();
    assert.equal(component.getScrollTop(), top);
    expectVisible(200);
    publish("last", 180, 260);
    assert.equal(component.getScrollTop(), top);
    assert.ok(element.querySelectorAll(".syntax--constant").length > 0);
  });
});
