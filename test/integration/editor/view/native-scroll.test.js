"use strict";

const { beforeEach, describe, it } = require("node:test");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const assert = require("node:assert/strict");
const { mount, manualFrames, replacementEditor } = require("../../../helpers/native-scroll");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");

const frame = () => new Promise(requestAnimationFrame);

// Make the first few hundred rows unrepresentative of the wrapping in
// the rest of the document. No background task runs during this resize.
function narrowDocument(t, longFirst = false) {
  const { editor, element, view, port } = mount(t, {
    softWrapped: true,
    softWrapMinColumn: 0,
    softWrapMaxColumn: 0,
    wheelScrollMultiplier: 1,
  });
  const wide = "    example ".repeat(9) + "\n";
  editor.setText(
    longFirst ? wide.repeat(300) + "text\n".repeat(900) : "text\n".repeat(300) + wide.repeat(900),
  );
  editor.setCursorBufferPosition([0, 0]);
  element.style.width = "1600px";
  view.didResize();
  view.updateSync();
  editor.doBackgroundWork({ timeRemaining: () => Infinity });
  assert.equal(editor.getScreenLineCount(), editor.getLineCount());
  element.style.width = "430px";
  view.didResize();
  view.updateSync();
  assert.ok(editor.displayLayer.indexedBufferRowCount < editor.getLineCount());
  return { editor, element, view, port };
}

function assertRow(view, row, expected) {
  const origin = view.refs.clientContainer.getBoundingClientRect().top;
  for (const selector of [".line", ".line-number"]) {
    const node = view.element.querySelector(`${selector}[data-screen-row="${row}"]`);
    const actual = node.getBoundingClientRect().top - origin;
    assert.ok(
      Math.abs(actual - expected) <= 1,
      `${selector} row ${row} at ${actual}, expected ${expected}`,
    );
  }
}

function assertThumb(view, top) {
  const rail = view.refs.verticalScrollbar.scrollbar;
  const offset = rail.thumb.getBoundingClientRect().top - rail.element.getBoundingClientRect().top;
  const expected = (top / rail.maximum) * rail.travel;
  assert.ok(Math.abs(offset - expected) < 1, `thumb at ${offset}, expected ${expected}`);
}

describe("Native document scrolling", () => {
  beforeEach((t) => enableScrollMotion(t));

  it("keeps status animations paused across a handoff between scrolling and typing", async (t) => {
    const { editor, element, view } = mount(t, { cursorBlinkResumeDelay: 10000 });
    const active = () => document.body.hasAttribute("data-lumine-input-active");
    const activity = require("../../../../src/ui/input-activity");
    t.after(() => activity.stopScrolling(window));
    element.focus();
    view.resumeCursorBlinking();
    await conditionPromise(() => !active(), "wait for any previous gesture to end");

    // A keyboard or thumb step can arrive without a wheel event.
    assert.ok(view.applyScrollDelta(0, 20, { smooth: false }));
    assert.ok(active());
    editor.setCursorBufferPosition([4, 1], { autoscroll: false });
    assert.equal(view.cursorsBlinking, false);
    activity.stopScrolling(window);
    assert.ok(active(), "the active caret still owns the pause");
    assert.ok(view.applyScrollDelta(0, 20, { smooth: false }));
    view.resumeCursorBlinking();
    assert.ok(active(), "resuming blinking must not end the second gesture");
    await conditionPromise(() => !active(), "resume status animation after scrolling stops");
  });

  for (const action of ["scrollToBottom", "thumb", "native"])
    it(`reaches the exact wrapped end via ${action} before background indexing finishes`, (t) => {
      const { editor, element, view, port } = narrowDocument(t);
      const estimate = view.getMaxScrollTop();
      if (action === "scrollToBottom") element.scrollToBottom();
      if (action === "thumb")
        view.didScrollScrollbar({ orientation: "vertical", position: estimate });
      if (action === "native") {
        port.scrollTop = port.scrollHeight;
        port.dispatchEvent(new Event("scroll"));
      }
      const top = view.getScrollTop();
      const last = view.getLastVisibleRow();
      const count = editor.getScreenLineCount();
      assert.ok(view.getMaxScrollTop() > estimate);
      assert.equal(top, view.getMaxScrollTop());
      assert.equal(last, count - 1);
      assert.ok(view.lineComponentForRow(last).element.isConnected);
      assert.equal(port.scrollTop, port.scrollHeight - port.clientHeight);
    });

  it("keeps ordinary wrapped scrolling local and corrects an overestimated end", (t) => {
    const { editor, element, view } = narrowDocument(t, true);
    const estimate = view.getMaxScrollTop();
    element.setScrollTop(120);
    assert.equal(view.getScrollTop(), 120);
    assert.ok(editor.displayLayer.indexedBufferRowCount < editor.getLineCount());
    element.scrollToBottom();
    const top = view.getScrollTop();
    const last = view.getLastVisibleRow();
    assert.equal(last, editor.getScreenLineCount() - 1);
    assert.ok(view.getMaxScrollTop() < estimate);
    assert.equal(top, view.getMaxScrollTop());
  });

  it("continues indexing after resize and updates the scroll track when only row count changes", (t) => {
    const { editor, view, port } = narrowDocument(t);
    const oldHeight = port.scrollHeight;
    assert.ok(editor.backgroundWorkHandle != null);
    editor.doBackgroundWork({ timeRemaining: () => Infinity });
    assert.equal(editor.backgroundWorkHandle, null);
    assert.equal(editor.displayLayer.indexedBufferRowCount, editor.getLineCount());
    assert.ok(port.scrollHeight > oldHeight);
    assert.equal(port.scrollHeight - port.clientHeight, view.getMaxScrollTop());
    assert.equal(view.getScrollTop(), 0);
  });

  it("inherits Core scrolling in embedded editors unless explicitly overridden", (t) => {
    lumine.config.set("core.smoothScrolling", false);
    lumine.config.set("core.wheelScrollDuration", 0);
    lumine.config.set("core.commandScrollDuration", 0);
    lumine.config.set("core.commandScrollDistance", 0.75);
    lumine.config.set("core.wheelScrollMultiplier", 1.5);
    lumine.config.set("core.altWheelScrollMultiplier", 3);
    const { editor, view } = mount(t, { wheelScrollMultiplier: undefined });
    assert.ok(!view.nativeScroll);
    assert.equal(editor.getSmoothScrolling(), false);
    assert.equal(editor.getWheelScrollDuration(), 0);
    assert.equal(editor.getCommandScrollDuration(), 0);
    assert.equal(editor.getCommandScrollDistance(), 0.75);
    assert.equal(editor.getWheelScrollMultiplier(), 1.5);
    assert.equal(editor.getAltWheelScrollMultiplier(), 3);
    lumine.config.set("editor.smoothScrolling", true);
    lumine.config.set("editor.wheelScrollDuration", 120);
    lumine.config.set("editor.commandScrollDuration", 150);
    lumine.config.set("editor.commandScrollDistance", 0.25);
    view.updateSync();
    assert.ok(view.nativeScroll);
    assert.equal(editor.getSmoothScrolling(), true);
    assert.equal(editor.getWheelScrollDuration(), 120);
    assert.equal(editor.getCommandScrollDuration(), 150);
    assert.equal(editor.getCommandScrollDistance(), 0.25);
    lumine.config.set("core.smoothScrolling", true);
    editor.update({ smoothScrolling: false });
    assert.ok(!view.nativeScroll);
  });

  for (const scrollPastEnd of [false, true]) {
    it(`publishes the caret and both rails in the first layout after a join with scrollPastEnd=${scrollPastEnd}`, (t) => {
      const { editor, element, view, port } = mount(t, { scrollPastEnd });
      const row = 120;
      const half = "x".repeat(
        Math.floor((view.getContentViewportWidth() / view.getBaseCharacterWidth()) * 0.6),
      );
      const text = "line\n".repeat(row) + half + "\ncut\n" + half + "\nline".repeat(180);
      editor.setText(text);
      editor.setSelectedBufferRange(
        [
          [row, half.length],
          [row + 2, 0],
        ],
        { autoscroll: false },
      );
      element.setScrollTop((row - 6) * view.getLineHeight());
      view.updateSync();
      assert.ok(view.nativeScroll && view.canScrollVertically());
      assert.equal(view.canScrollHorizontally(), false);
      const top = view.getScrollTop();
      const scheduler = view.constructor.getScheduler();
      element.setUpdatedSynchronously(false);
      const published = [];
      const layout = element.onDidLayoutVisibleLines(() => {
        published.push({
          horizontal: view.canScrollHorizontally(),
          vertical: view.canScrollVertically(),
          width: port.scrollWidth > port.clientWidth,
          top: view.getScrollTop(),
          text: view.lineComponentForRow(row)?.element.textContent,
          caret: editor.getCursorBufferPosition().toArray(),
        });
      });
      t.after(() => layout.dispose());
      editor.insertText("q");
      scheduler.performDocumentUpdate();
      assert.deepEqual(published, [
        {
          horizontal: true,
          vertical: true,
          width: true,
          top,
          text: half + "q" + half,
          caret: [row, half.length + 1],
        },
      ]);
      assert.equal(view.pendingScheduledUpdates, 0);
      assertRow(view, row, 6 * view.getLineHeight());
      editor.undo();
      scheduler.performDocumentUpdate();
      assert.equal(editor.getText(), text);
      assert.equal(published.length, 2);
      assert.equal(published[1].horizontal, false);
      assert.equal(published[1].width, false);
      assert.equal(published[1].text, half);
      assert.equal(view.pendingScheduledUpdates, 0);
      assertRow(view, row, 6 * view.getLineHeight());
    });
  }

  it("requeries the viewport if a new horizontal rail moves the bottom caret", (t) => {
    const { editor, element, view, port } = mount(t, {}, 200);
    editor.setVerticalScrollMargin(0);
    editor.setCursorBufferPosition([199, 0], { autoscroll: false });
    element.setScrollTop(Infinity);
    view.updateSync();
    const initial = view.getScrollTop();
    assert.ok(view.nativeScroll && !view.canScrollHorizontally());
    const scheduler = view.constructor.getScheduler();
    element.setUpdatedSynchronously(false);
    editor.insertText("x".repeat(150));
    editor.scrollToCursorPosition({ mode: "nearest" });
    scheduler.performDocumentUpdate();
    scheduler.performDocumentUpdate();
    assert.ok(view.canScrollHorizontally());
    assert.equal(view.getScrollTop(), initial + view.getHorizontalScrollbarHeight());
    assert.equal(view.getScrollTop(), view.getMaxScrollTop());
    assert.equal(port.scrollTop, port.scrollHeight - port.clientHeight);
    assert.equal(view.getLastVisibleRow(), 199);
    assertRow(view, 199, view.getContentViewportHeight() - view.getLineHeight());
    assertThumb(view, view.getScrollTop());
  });

  for (const trigger of ["next scroll", "geometry read", "scrollend"]) {
    it(`finishes shaping new reserve rows on the ${trigger}`, (t) => {
      const { view, element, editor, port } = mount(t, { wheelScrollMultiplier: 1 });
      element.setScrollTop(8000);
      const row = view.mountedTileEndRow + 3;
      const style = document.createElement("style");
      style.textContent = ".line .spec-scroll-token { color: rgb(20, 170, 35) !important; }";
      document.head.append(style);
      t.after(() => style.remove());
      editor.decorateMarker(
        editor.markBufferRange([
          [row, 0],
          [row, 2],
        ]),
        {
          type: "text",
          class: "spec-scroll-token",
        },
      );
      element.setUpdatedSynchronously(false);
      view.updateSync();
      assert.equal(view.lineComponentForRow(row), undefined);
      port.scrollTop = 8360;
      port.dispatchEvent(new Event("scroll"));
      assert.ok(row > view.getLastVisibleRow());
      const line = view.lineComponentForRow(row);
      assert.ok(line.element.querySelector(".spec-scroll-token"));
      assert.ok(view.shapingUpdates.has(line));
      if (trigger === "next scroll") {
        port.scrollTop += 20;
        port.dispatchEvent(new Event("scroll"));
      } else if (trigger === "geometry read") {
        view.pixelPositionForScreenPosition({ row, column: 3 });
      } else {
        port.dispatchEvent(new Event("scrollend"));
      }
      assert.ok(!view.shapingUpdates.has(line));
      assert.ok(line.shapingBoundaries?.length);
      assert.equal(line.element.textContent, "Line " + row);
    });
  }

  it("finishes shaping newly exposed text after a large step without another pulse", async (t) => {
    const { view, element, editor, port } = mount(t, { wheelScrollMultiplier: 1 });
    const row = 491;
    const style = document.createElement("style");
    style.textContent = ".line .spec-entering-token { color: rgb(40, 130, 45) !important; }";
    document.head.append(style);
    t.after(() => style.remove());
    editor.decorateMarker(
      editor.markBufferRange([
        [row, 0],
        [row, 2],
      ]),
      {
        type: "text",
        class: "spec-entering-token",
      },
    );
    element.setScrollTop(8000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    assert.ok(row >= view.mountedTileEndRow);
    port.scrollTop = 9800;
    port.dispatchEvent(new Event("scroll"));
    const line = view.lineComponentForRow(row);
    assert.equal(view.getFirstVisibleRow(), row - 1);
    assert.equal(line.element.textContent, "Line " + row);
    assert.ok(line.element.querySelector(".spec-entering-token"));
    assert.ok(view.shapingUpdates.has(line));
    await conditionPromise(() => !view.shapingUpdates.has(line), "shape exposed text");
    assert.ok(line.shapingBoundaries?.length);
    assert.equal(view.nativeScroll.shapingPending, false);
    await frame();
    assertRow(view, row, 20);
  });

  for (const interval of [8, 2]) {
    it(`slides a warm reserve without recentering on small wheel steps every ${interval} ms`, (t) => {
      const { view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
      element.setScrollTop(8000);
      const native = view.nativeScroll;
      native.resizeReserve(8);
      view.updateSync();
      const rows = view.getRowsPerTile();
      const original = view.mountedTileStartRow;
      let previous = original;
      let time = performance.now();
      t.mock.method(window.performance, "now", () => time);
      for (let step = 0; step < 25; step++) {
        time += interval;
        port.scrollTop += 60;
        port.dispatchEvent(new Event("scroll"));
        assert.equal(view.getScrollTop(), port.scrollTop);
        assert.ok(view.mountedTileStartRow - previous <= rows);
        previous = view.mountedTileStartRow;
        assert.ok(view.getFirstVisibleRow() >= view.mountedTileStartRow);
        assert.ok(view.getLastVisibleRow() < view.mountedTileEndRow);
      }
      // The faster series reaches the first growth threshold on its last step.
      assert.equal(native.extra, interval === 2 ? 9 : 8);
      assert.ok(previous > original + rows);
      port.dispatchEvent(new Event("scrollend"));
      assertRow(view, 476, 20);
    });
  }

  it("reuses compatible token markup when the wheel brings in similarly highlighted rows", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const { view, port, editor, element } = mount(t, { wheelScrollMultiplier: 1 });
    const source = Array.from({ length: 600 }, (_, i) => "const score" + i + " = 1;");
    editor.setText(source.join("\n"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    await editor.whenGrammarSettled();
    element.setScrollTop(5000);
    view.updateSync();
    const row = view.mountedTileStartRow;
    const line = view.lineComponentForRow(row);
    const token = line.element.querySelector(".syntax--keyword, .syntax--storage");
    assert.ok(token && line.unpooledContents);
    const id = line.props.screenLine.id;
    port.scrollTop = 5700;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(view.mountedTileStartRow > row);
    assert.ok(!view.lineComponentsByScreenLineId.has(id));
    assert.ok(line.element.isConnected);
    assert.ok(line.element.contains(token));
    const next = line.props.screenRow;
    assert.ok(next > row);
    assert.ok(view.lineComponentForRow(next) === line);
    assert.equal(line.element.textContent, source[next]);
    port.scrollTop = 5000;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.lineComponentForRow(row).element.textContent, source[row]);
    port.dispatchEvent(new Event("scrollend"));
  });

  it("reuses a detached tile on reversal without exposing it to hit tests or retaining it at rest", async (t) => {
    const { view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(5000);
    const move = (top) => {
      port.scrollTop = top;
      port.dispatchEvent(new Event("scroll"));
    };
    const row = 246;
    const tile = view.lineTileComponentsById.get(view.idsByTileStartRow.get(row));
    const line = tile.lineComponents[0];
    const id = line.props.screenLine.id;
    const cache = view.nativeScroll.recentTiles;
    view.horizontalPixelPositionsByScreenLineId.set(id, new Map([[2, 40]]));
    move(5800);
    assert.equal(cache.get(row), tile);
    assert.equal(line.element.isConnected, false);
    assert.equal(view.lineComponentsByScreenLineId.has(id), false);
    assert.equal(view.horizontalPixelPositionsByScreenLineId.has(id), false);
    move(5000);
    assert.equal(view.lineComponentsByScreenLineId.get(id), line);
    assert.equal(line.element.isConnected, true);
    assert.equal(cache.has(row), false);
    await frame();
    await frame();
    assertRow(view, 251, 20);
    for (let top = 5800; top < 19000; top += 800) {
      move(top);
      assert.ok(cache.size <= 24);
    }
    assert.ok(cache.size > 0);
    const retained = [...cache.values()];
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(cache.size, 0);
    for (const old of retained) assert.equal(old.lineComponents.length, 0);
  });

  it("rebuilds rows whose detached token markup changed before returning", (t) => {
    const { element, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(5000);
    const row = element.querySelector('.line[data-screen-row="246"]');
    port.scrollTop = 5800;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(row.isConnected, false);
    row.querySelector("span").textContent = "changed by a package";
    port.scrollTop = 5000;
    port.dispatchEvent(new Event("scroll"));
    const current = element.querySelector('.line[data-screen-row="246"]');
    assert.equal(current.textContent, "Line 246");
  });

  it("drops detached rows before rendering a different style", (t) => {
    const { element, port, view } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(5000);
    port.scrollTop = 5800;
    port.dispatchEvent(new Event("scroll"));
    const cache = view.nativeScroll.recentTiles;
    assert.ok(cache.size > 0);
    element.style.lineHeight = "23px";
    view.didUpdateStyles();
    view.updateSync();
    assert.equal(cache.size, 0);
    assert.equal(view.getLineHeight(), 23);
  });

  it("discards saved rows when the buffer changes and when the view detaches", (t) => {
    const { editor, element, port, view } = mount(t, { wheelScrollMultiplier: 1 });
    const cache = view.nativeScroll.recentTiles;
    element.setScrollTop(5000);
    port.scrollTop = 5800;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(cache.size > 0);
    editor.setTextInBufferRange(
      [
        [246, 0],
        [246, 8],
      ],
      "edited",
    );
    view.updateSync();
    assert.equal(cache.size, 0);
    port.scrollTop = 5000;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.querySelector('.line[data-screen-row="246"]').textContent, "edited");
    assert.ok(cache.size > 0);
    element.remove();
    assert.equal(cache.size, 0);
  });

  it("uses the full document for input and only the mounted rows for motion", async (t) => {
    const { view, port, element } = mount(t);
    const native = view.nativeScroll;
    assert.ok(native);
    // Hold the gesture open while the compositor moves without delivering
    // scroll events. Two real frames can exceed the idle deadline on a busy host.
    const time = window.performance.now();
    t.mock.method(window.performance, "now", () => time);
    assert.equal(native.timeline.source, port);
    assert.equal(port.scrollHeight - port.clientHeight, view.getMaxScrollTop() * 2);
    assert.ok(view.mountedTileEndRow < 200);
    const initialEnd = view.mountedTileEndRow;
    const rail = view.refs.verticalScrollbar.element;
    const railTop = rail.getBoundingClientRect().top;
    // Let the timeline advance without delivering the scroll notification.
    // The last mounted row must stay at the lower edge until the refill.
    const hold = (e) => e.stopImmediatePropagation();
    port.addEventListener("scrollend", hold, true);
    port.scrollTop = 2;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(native.active);
    port.addEventListener("scroll", hold, true);
    port.scrollTop = 16000;
    await frame();
    await frame();
    assert.equal(element.getScrollTop(), 1);
    assert.equal(view.mountedTileEndRow, initialEnd);
    assertRow(view, initialEnd - 1, 340);
    assertThumb(view, native.end);
    assert.equal(view.refs.verticalScrollbar.scrollbar.motion.timeline, native.timeline);
    assert.equal(rail.getBoundingClientRect().top, railTop);
    port.removeEventListener("scroll", hold, true);
    port.dispatchEvent(new Event("scroll"));
    await frame();
    await frame();
    assert.equal(element.getScrollTop(), 8000);
    assert.equal(port.scrollTop, 16000);
    assertRow(view, 401, 20);
    assertThumb(view, 8000);
    assert.equal(view.refs.verticalScrollbar.props.scrollTop, 8000);
    assert.equal(
      view.screenPositionForMouseEvent({
        clientX: view.refs.scrollContainer.getBoundingClientRect().left + 1,
        clientY: port.getBoundingClientRect().top + 25,
      }).row,
      401,
    );

    const first = view.mountedTileStartRow;
    port.addEventListener("scroll", hold, true);
    port.scrollTop = 0;
    await frame();
    await frame();
    assert.ok(native.active);
    assert.equal(view.mountedTileStartRow, first);
    assertRow(view, first, 0);
    assertThumb(view, native.base);
    port.removeEventListener("scroll", hold, true);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 0);
    port.removeEventListener("scrollend", hold, true);
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(view.refs.verticalScrollbar.scrollbar.motion, null);
    assertThumb(view, 0);
  });

  it("prepares a bounded reserve only in the focused document and releases it on blur", async (t) => {
    const { element, view } = mount(t);
    const other = mount(t);
    const native = view.nativeScroll;
    const initial = native.extra;
    element.setScrollTop(8000);
    element.focus();
    await conditionPromise(() => native.extra === 8, "focused document reserve");
    assert.equal(other.view.nativeScroll.extra, initial);
    assert.equal(view.getScrollTop(), 8000);
    assertRow(view, 401, 20);
    assert.equal(native.active, false);
    other.element.focus();
    await conditionPromise(() => native.extra === initial, "release unfocused reserve");
    assertRow(view, 401, 20);
  });

  it("postpones optional reserve growth across a key without losing the next idle refill", async (t) => {
    const { editor, element, view } = mount(t);
    const native = view.nativeScroll;
    const initial = native.extra;
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    element.focus();
    element.setScrollTop(0);
    view.updateSync();
    assert.ok(view.focused);
    assert.equal(view.lineComponentForRow(0).element.textContent, "Line 0");
    // Deliver exactly one pending refill after the completed input. Further
    // refills use the real window clock.
    window.clearTimeout(native.reserveTimer);
    native.reserveTimer = null;
    const timer = t.mock.method(window, "setTimeout");
    native.scheduleReserve();
    const refill = timer.mock.calls.find((call) => call.result === native.reserveTimer);
    timer.mock.restore();
    window.clearTimeout(native.reserveTimer);
    assert.ok(refill);
    editor.insertText("q");
    view.updateSync();
    const later = performance.now() + 500;
    const clock = t.mock.method(window.performance, "now", () => later);
    refill.arguments[0]();
    clock.mock.restore();
    assert.equal(native.extra, initial);
    assert.equal(view.lineComponentForRow(0).element.textContent, "qLine 0");
    await conditionPromise(() => native.extra === 8, "restore focused reserve after typing");
    assertRow(view, 0, 0);
  });

  it("retires the thumb and text animations after a missing scrollend", async (t) => {
    const { view, port, element } = mount(t);
    port.addEventListener("scrollend", (event) => event.stopImmediatePropagation(), true);
    port.scrollTop = 320;
    port.dispatchEvent(new Event("scroll"));
    const rail = view.refs.verticalScrollbar.scrollbar;
    assert.ok(rail.motion);
    await conditionPromise(() => !view.nativeScroll.active, "idle gesture release");
    assert.equal(rail.motion, null);
    assert.equal(element.getScrollTop(), 160);
    assertThumb(view, 160);
    assertRow(view, 9, 20);
  });

  it("settles both native offsets if the idle callback overtakes the last notification", async (t) => {
    const { editor, element, view, port } = mount(t);
    editor.setText(("a".repeat(160) + "\n").repeat(800));
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    view.updateSync();
    const hold = (event) => event.stopImmediatePropagation();
    port.addEventListener("scrollend", hold, true);
    port.scrollTop = 320;
    port.dispatchEvent(new Event("scroll"));
    const native = view.nativeScroll;
    assert.ok(native.active);
    const ended = [];
    const sub = element.onDidEndScrollAnimation(() => {
      ended.push([view.getScrollTop(), view.getScrollLeft()]);
    });
    t.after(() => sub.dispose());
    port.addEventListener("scroll", hold, true);
    port.scrollTop = 16000;
    port.scrollLeft = 144;
    assert.equal(element.getScrollTop(), 160);
    await conditionPromise(() => !native.active, "settle the pending offset");
    assert.deepEqual(ended, [[8000, 72]]);
    assertRow(view, 401, 20);
    assertThumb(view, 8000);
    port.removeEventListener("scroll", hold, true);
    port.removeEventListener("scrollend", hold, true);
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(native.active, false);
    assert.deepEqual(ended, [[8000, 72]]);
  });

  it("keeps precise programmatic positions and ignores delayed scroll echoes", async (t) => {
    const { element, view, port } = mount(t);
    const changes = [];
    const subscription = element.onDidChangeScrollTop((top) => changes.push(top));
    t.after(() => subscription.dispose());
    element.setScrollTop(2000.125);
    assertRow(view, 101, 20);
    await frame();
    await frame();
    assert.equal(element.getScrollTop(), 2000.125);
    assert.deepEqual(changes, [2000.125]);
    port.scrollTop = 8000;
    element.setScrollTop(1240);
    await frame();
    await frame();
    assert.equal(port.scrollTop, 2480);
    assert.equal(element.getScrollTop(), 1240);
    assertRow(view, 63, 20);
    element.focus();
    assert.equal(port.scrollTop, 2480);
  });

  it("slides the reserve one tile at a time for scroll commands and keeps the selection", async (t) => {
    const { editor, element, view, port } = mount(t, {
      commandScrollDistance: 0.25,
      commandScrollDuration: 150,
    });
    const animator = manualFrames(view);
    editor.setSelectedBufferRange(
      [
        [404, 2],
        [406, 3],
      ],
      { reversed: true, autoscroll: false },
    );
    element.setScrollTop(8000);
    element.setUpdatedSynchronously(false);
    view.nativeScroll.resizeReserve(8);
    view.updateSync();
    const current = editor.captureSelectionState();
    const step = element.offsetHeight / 4;
    const rows = view.getRowsPerTile();
    const taps = 18;
    for (const [command, direction] of [
      ["editor:scroll-down", 1],
      ["editor:scroll-up", -1],
    ]) {
      let previous = view.mountedTileStartRow;
      const start = view.getScrollTop();
      for (let i = 0; i < taps; i++) await lumine.commands.dispatch(element, command);
      let refills = 0;
      for (let i = 0; i < taps * 10; i++) {
        animator.advance(15);
        const change = view.mountedTileStartRow - previous;
        if (change) {
          assert.equal(change, direction * rows);
          previous = view.mountedTileStartRow;
          refills++;
        }
        assert.ok(view.getFirstVisibleRow() >= view.mountedTileStartRow);
        assert.ok(view.getLastVisibleRow() < view.mountedTileEndRow);
        assert.ok(Math.abs(port.scrollTop - 2 * view.getScrollTop()) <= 1);
      }
      assert.ok(refills > 1);
      assert.equal(animator.isAnimating(), false);
      assert.equal(view.getScrollTop(), start + taps * direction * step);
      assert.ok(current());
      const row = view.getFirstVisibleRow() + 1;
      assertRow(view, row, row * view.getLineHeight() - view.getScrollTop());
      assertThumb(view, view.getScrollTop());
    }
  });

  it("reaches newly appended rows during a page command without clipping to the old track", async (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const animator = manualFrames(view);
    const maximum = view.getMaxScrollTop();
    element.setScrollTop(maximum - 1);
    element.setUpdatedSynchronously(false);
    await lumine.commands.dispatch(element, "editor:scroll-down");
    editor.getBuffer().append("\nmore".repeat(20));
    animator.advance(25);
    assert.ok(view.getScrollTop() > maximum);
    assert.ok(Math.abs(port.scrollTop - view.getScrollTop()) <= 1);
  });

  it("resizes the native range without rewriting an unchanged scroll position on edit", async (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(2000);
    const height = port.scrollHeight;
    const write = t.mock.method(port, "scrollTo");
    editor.getBuffer().append("\nmore");
    view.updateSync();
    assert.equal(port.scrollHeight, height + view.getLineHeight());
    assert.equal(write.mock.callCount(), 0);
    assert.equal(port.scrollTop, 2000);
    assertRow(view, 101, 20);
    editor.update({ wheelScrollMultiplier: 0.5 });
    view.updateSync();
    await frame();
    assert.equal(port.scrollTop, 4000);
    assert.equal(element.getScrollTop(), 2000);
    assertRow(view, 101, 20);
  });

  it("keeps a fixed overlay on its line through native scroll and immediate scrollend", async (t) => {
    const { editor, element, view, port } = mount(t);
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    element.setScrollTop(2000);
    const row = view.getFirstVisibleRow() + 8;
    const item = document.createElement("div");
    item.style.cssText = "width: 80px; height: 24px; margin: 3px";
    editor.decorateMarker(editor.markScreenPosition([row, 20]), { type: "overlay", item });
    element.setUpdatedSynchronously(false);
    view.updateSync();
    await frame();
    await frame();

    const line = () => view.lineComponentForRow(row).element.getBoundingClientRect();
    const box = () => item.parentElement.getBoundingClientRect();
    const column = box().left - line().left;
    assert.equal(item.parentElement.dataset.overlayPosition, "below");
    assert.ok(Math.abs(box().top - line().bottom) <= 1);
    const initial = port.scrollTop;
    for (const [dy, left] of [
      [120, 0],
      [240, 96],
      [-80, 48],
      [0, 0],
    ]) {
      // A discrete wheel can deliver both events before Blink has sampled
      // the new timeline transform. No subsequent wheel repairs the last one.
      port.scrollTo({ top: initial + dy, left, behavior: "instant" });
      port.dispatchEvent(new Event("scroll"));
      port.dispatchEvent(new Event("scrollend"));
      assert.equal(element.getScrollTop(), 2000 + dy / 2);
      assert.equal(element.getScrollLeft(), left / 2);
      assert.ok(Math.abs(box().top - line().bottom) <= 1, "vertical anchor at " + dy);
      assert.ok(Math.abs(box().left - line().left - column) <= 1, "horizontal anchor at " + left);
      await frame();
      assert.ok(Math.abs(box().top - line().bottom) <= 1);
    }
  });

  for (const timing of ["layout", "release"]) {
    it(
      "rechecks a held selection at " + timing + " when an inline label arrives after scrollend",
      async (t) => {
        const { editor, view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
        editor.setText(("0123456789".repeat(12) + "\n").repeat(400));
        element.setUpdatedSynchronously(false);
        const style = document.createElement("style");
        style.textContent =
          ".late-selection-label::before { content: 'new inline label'; display: inline-block; width: 110px; }";
        document.head.append(style);
        t.after(() => style.remove());
        view.updateSync();
        const bounds = view.refs.contentViewport.getBoundingClientRect();
        const at = {
          clientX: Math.floor(bounds.left + 125),
          clientY: Math.floor(bounds.top + 110),
        };
        const anchor = view.screenPositionForMouseEvent(at);
        view.didMouseDownOnContent({ ...at, button: 0, buttons: 1, detail: 1 });
        t.after(() => view.stopDragging?.());
        port.scrollTo({ top: 500, behavior: "instant" });
        await waitForFrames(
          () => view.getScrollTop() === 500 && !view.nativeScroll.active,
          "settle before adding a label",
        );
        await frame();
        const previous = editor.getCursorScreenPosition();
        const row = previous.row;
        const marker = editor.markScreenRange([
          [row, 4],
          [row, 5],
        ]);
        editor.decorateMarker(marker, { type: "text", class: "late-selection-label" });
        view.updateSync();
        const wanted = view.screenPositionForMouseEvent(at);
        assert.equal(wanted.row, row);
        assert(wanted.column < previous.column);
        if (timing === "layout") {
          await frame();
          await frame();
          assert.deepEqual(editor.getCursorScreenPosition(), wanted);
          marker.destroy();
          view.updateSync();
          await frame();
          await frame();
          assert.deepEqual(editor.getCursorScreenPosition(), previous);
        }
        window.dispatchEvent(new MouseEvent("mouseup", at));
        await frame();
        assert.deepEqual(editor.getCursorScreenPosition(), timing === "layout" ? previous : wanted);
        assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
        assert.equal(view.getScrollTop(), 500);
        assert.equal(view.stopDragging, null);
      },
    );
  }

  for (const direction of [-1, 1]) {
    it(
      "uses the settled glyphs when releasing a stationary pointer after a " +
        (direction > 0 ? "downward" : "reverse") +
        " wheel move",
      async (t) => {
        const { editor, view, element, port } = mount(t, { wheelScrollMultiplier: 1 });
        editor.setText(("0123456789".repeat(12) + "\n").repeat(400));
        element.setScrollTop(2000);
        element.setUpdatedSynchronously(false);
        view.updateSync();
        const bounds = view.refs.contentViewport.getBoundingClientRect();
        const at = {
          clientX: Math.floor(bounds.left + 125),
          clientY: Math.floor(bounds.top + 110),
        };
        const anchor = view.screenPositionForMouseEvent(at);
        view.didMouseDownOnContent({ ...at, button: 0, buttons: 1, detail: 1 });
        t.after(() => view.stopDragging?.());
        const target = 2000 + direction * 520;
        port.scrollTo({ top: target, behavior: "instant" });
        await waitForFrames(
          () => view.getScrollTop() === target && !view.nativeScroll.active,
          "settle the stationary drag",
        );
        await frame();
        const prior = editor.getCursorScreenPosition();
        assert.equal(prior.row, anchor.row + direction * 26);
        const line = view.lineComponentForRow(prior.row).element;
        // A late style or syntax change can alter widths after the last
        // scroll and before mouseup, without a final pointer move.
        line.style.letterSpacing = "6px";
        const wanted = view.screenPositionForMouseEvent(at);
        assert.equal(wanted.row, prior.row);
        assert.ok(wanted.column < prior.column, "the line relaid out under the stationary pointer");
        window.dispatchEvent(new MouseEvent("mouseup", at));
        assert.deepEqual(editor.getLastSelection().getHeadScreenPosition(), wanted);
        assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
        assert.equal(editor.getLastSelection().isReversed(), direction < 0);
        assert.equal(view.getScrollTop(), target);
      },
    );
  }

  it("does not apply the same endpoint again when its last hit is still current", async (t) => {
    const { editor, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const bounds = view.refs.contentViewport.getBoundingClientRect();
    const at = { clientX: Math.floor(bounds.left + 15), clientY: Math.floor(bounds.top + 110) };
    view.didMouseDownOnContent({ ...at, button: 0, buttons: 1, detail: 1 });
    t.after(() => view.stopDragging?.());
    port.scrollTo({ top: 500, behavior: "instant" });
    await waitForFrames(
      () => view.getScrollTop() === 500 && !view.nativeScroll.active,
      "finish the wheel before release",
    );
    await frame();
    const previous = editor.getSelectedBufferRange();
    assert(!previous.isEmpty());
    const apply = t.mock.method(editor, "selectToScreenPosition");
    window.dispatchEvent(new MouseEvent("mouseup", at));
    assert.deepEqual(editor.getSelectedBufferRange(), previous);
    assert.equal(apply.mock.callCount(), 0);
  });

  it("preserves a newer selection made after a wheel drag came to rest", async (t) => {
    const { editor, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const bounds = view.refs.contentViewport.getBoundingClientRect();
    const at = { clientX: Math.floor(bounds.left + 40), clientY: Math.floor(bounds.top + 110) };
    view.didMouseDownOnContent({ ...at, button: 0, buttons: 1, detail: 1 });
    t.after(() => view.stopDragging?.());
    port.scrollTo({ top: 500, behavior: "instant" });
    await waitForFrames(
      () => view.getScrollTop() === 500 && !view.nativeScroll.active,
      "finish scrolling",
    );
    await frame();
    const row = editor.getCursorScreenPosition().row;
    const line = view.lineComponentForRow(row).element;
    editor.setSelectedScreenRange(
      [
        [row - 1, 1],
        [row + 1, 3],
      ],
      { reversed: true, autoscroll: false },
    );
    const previous = editor.getSelectedBufferRange();
    line.style.letterSpacing = "6px";
    window.dispatchEvent(new MouseEvent("mouseup", at));
    assert.deepEqual(editor.getSelectedBufferRange(), previous);
    assert.equal(editor.getLastSelection().isReversed(), true);
  });

  it("preserves a selection replaced synchronously by the final layout read", async (t) => {
    const { editor, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const bounds = view.refs.contentViewport.getBoundingClientRect();
    const at = { clientX: Math.floor(bounds.left + 42), clientY: Math.floor(bounds.top + 110) };
    view.didMouseDownOnContent({ ...at, button: 0, buttons: 1, detail: 1 });
    t.after(() => view.stopDragging?.());
    port.scrollTo({ top: 500, behavior: "instant" });
    await waitForFrames(() => view.getScrollTop() === 500 && !view.nativeScroll.active);
    await frame();
    const row = editor.getCursorScreenPosition().row;
    view.lineComponentForRow(row).element.style.letterSpacing = "6px";
    const expected = [
      [row - 2, 1],
      [row - 1, 2],
    ];
    const measure = view.screenPositionForMouseEvent;
    const hit = t.mock.method(view, "screenPositionForMouseEvent", function (event) {
      const position = measure.call(this, event);
      editor.setSelectedScreenRange(expected, { reversed: true, autoscroll: false });
      return position;
    });
    window.dispatchEvent(new MouseEvent("mouseup", at));
    await frame();
    assert.equal(hit.mock.callCount(), 1);
    assert.deepEqual(editor.getSelectedScreenRange().serialize(), expected);
    assert.equal(editor.getLastSelection().isReversed(), true);
    assert.equal(view.stopDragging, null);
  });

  it("tracks a held pointer across native scrolls on both axes and stops on release", async (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.scrollContainer.getBoundingClientRect();
    const at = { clientX: rect.left + 100, clientY: rect.top + 110 };
    const anchor = view.screenPositionForMouseEvent(at);
    view.didMouseDownOnContent({ ...at, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    await frame();
    port.scrollTo({ top: 800, left: 80, behavior: "instant" });
    await waitForFrames(() => view.getScrollTop() === 800 && view.getScrollLeft() === 80);
    await frame();
    const head = editor.getCursorScreenPosition();
    assert.equal(head.row, anchor.row + 40);
    assert.ok(head.column > anchor.column);
    assert.deepEqual(head, view.screenPositionForMouseEvent(at));
    assert.deepEqual(editor.getSelectedScreenRange().start, anchor);

    port.scrollLeft = 0;
    await waitForFrames(() => view.getScrollLeft() === 0);
    window.dispatchEvent(new MouseEvent("mouseup", at));
    const end = editor.getCursorScreenPosition();
    assert.equal(end.row, head.row);
    assert.equal(end.column, anchor.column);
    port.scrollTop = 0;
    await waitForFrames(() => view.getScrollTop() === 0);
    await frame();
    assert.deepEqual(editor.getCursorScreenPosition(), end);
  });

  it("uses the same native wheel path during a press and publishes the head with both offsets", (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const point = { clientX: rect.left + 100, clientY: rect.top + 110 };
    const anchor = view.screenPositionForMouseEvent(point);
    view.didMouseDownOnContent({ ...point, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    view.updateSync();
    assert.equal(view.nativeScroll.wheel.blocking, false);
    const wheel = { isTrusted: true, cancelable: true, target: port, deltaY: 100, deltaMode: 0 };
    assert.equal(view.nativeScroll.wheelMode(wheel), "native");
    assert.equal(port.style.overflow, "auto");

    // A real move already has a drag callback when the wheel changes both axes.
    const moved = { clientX: point.clientX + 35, clientY: point.clientY + 40 };
    window.dispatchEvent(new MouseEvent("mousemove", { ...moved, buttons: 1 }));
    port.scrollTo({ top: 2200, left: 80, behavior: "instant" });
    port.dispatchEvent(new Event("scroll"));
    const head = editor.getCursorScreenPosition();
    assert.equal(head.row, anchor.row + 12);
    assert.ok(head.column > anchor.column);
    assert.deepEqual(head, view.screenPositionForMouseEvent(moved));
    assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);

    // Blink can send mouseup before notifying the editor of the final offset.
    port.scrollTop = 2160;
    assert.equal(view.screenPositionForMouseEvent(moved).row, head.row - 2);
    window.dispatchEvent(new MouseEvent("mouseup", moved));
    assert.equal(editor.getCursorScreenPosition().row, head.row - 2);
    assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
    assert.equal(view.stopDragging, null);
  });

  it("uses the normal reserve when a large wheel selection is replaced, then restores it at rest", async (t) => {
    const { editor, element, port, view } = mount(t, {}, 600);
    const native = view.nativeScroll;
    const initial = native.extra;
    element.focus();
    element.setScrollTop(5000);
    editor.setSelectedBufferRange(
      [
        [258, 0],
        [304, 0],
      ],
      { reversed: true, autoscroll: false },
    );
    element.setUpdatedSynchronously(false);
    native.resizeReserve(8);
    view.updateSync();
    const before = view.mountedTileEndRow - view.mountedTileStartRow;
    const original = editor.getText();
    const selection = editor.getSelectedBufferRange().serialize();
    native.holdWheel();

    editor.insertText("x");
    view.updateSync();
    assert.equal(native.extra, initial);
    assert.ok(view.mountedTileEndRow - view.mountedTileStartRow < before);
    assert.equal(editor.lineTextForBufferRow(258), "xLine 304");
    assert.ok(view.getFirstVisibleRow() <= 258 && view.getLastVisibleRow() >= 258);
    assertRow(view, 258, 258 * 20 - view.pixelScrollTop());
    assertThumb(view, view.getScrollTop());
    assert.equal(port.scrollTop, 2 * view.getScrollTop());

    editor.undo();
    view.updateSync();
    assert.equal(editor.getText(), original);
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), selection);
    assert.equal(editor.getLastSelection().isReversed(), true);
    await conditionPromise(
      () => native.wheelTimer == null && native.extra === 8,
      "restore wheel reserve",
    );
    view.updateSync();
    const top = view.getScrollTop();
    port.scrollTop += 240;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(view.getScrollTop(), top + 120);
    const row = view.getFirstVisibleRow() + 2;
    assertRow(view, row, row * 20 - view.pixelScrollTop());
    assertThumb(view, top + 120);
  });

  it("avoids refilling the deleted rows on a large keyboard selection replacement", (t) => {
    const { editor, element, view, port } = mount(t);
    const native = view.nativeScroll;
    const initial = native.extra;
    element.focus();
    element.setScrollTop(8000);
    editor.setSelectedBufferRange(
      [
        [405, 2],
        [445, 2],
      ],
      { reversed: true, autoscroll: false },
    );
    element.setUpdatedSynchronously(false);
    native.resizeReserve(8);
    view.updateSync();
    const previousEnd = view.mountedTileEndRow;
    assert.ok(native.wheelTimer == null);
    editor.insertText("q");
    view.updateSync();
    assert.equal(native.extra, initial);
    assert.ok(view.mountedTileEndRow < previousEnd);
    assert.equal(view.lineComponentForRow(405).element.textContent, "Liqne 445");
    assertRow(view, 405, 100);
    assertThumb(view, 8000);
    port.scrollTop += 240;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(element.getScrollTop(), 8120);
    assertRow(view, 407, 20);
    editor.undo();
    view.updateSync();
    assert.equal(editor.getLastSelection().isReversed(), true);
    assert.equal(editor.lineTextForBufferRow(405), "Line 405");
  });

  it("keeps the larger reserve for a single-row edit during a wheel takeover", (t) => {
    const { editor, element, view } = mount(t, {}, 600);
    element.setScrollTop(5000);
    editor.setCursorBufferPosition([258, 1], { autoscroll: false });
    element.setUpdatedSynchronously(false);
    const native = view.nativeScroll;
    native.resizeReserve(8);
    view.updateSync();
    native.holdWheel();
    editor.insertText("x");
    view.updateSync();
    assert.equal(native.extra, 8);
    assert.equal(editor.lineTextForBufferRow(258), "Lxine 258");
    assertRow(view, 258, 258 * 20 - view.pixelScrollTop());
  });

  it("uses the mounted wheel range for a late pulse while replacing a reversed selection", (t) => {
    const { editor, element, port, view } = mount(t, {}, 600);
    editor.setSelectedBufferRange(
      [
        [261, 0],
        [307, 0],
      ],
      { reversed: true, autoscroll: false },
    );
    element.setScrollTop(5000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    assert.equal(port.scrollTop, 10000);
    const oldMaximum = view.nativeScroll.maximum;
    editor.insertText("x");
    assert.ok(view.getMaxScrollTop() < oldMaximum);

    // Blink is still sending pixels from the old track while the new
    // document height waits for its first paint.
    port.scrollTop -= 80;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(view.getScrollTop(), 4960);
    const row = editor.getCursorScreenPosition().row;
    assert.ok(view.getFirstVisibleRow() <= row && row <= view.getLastVisibleRow());
  });

  it("uses the last pointer move before an active scroll timeline has been sampled", (t) => {
    const { editor, element, port, view } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const point = { clientX: rect.left + 10, clientY: rect.top + 90 };
    const anchor = view.screenPositionForMouseEvent(point);
    view.didMouseDownOnContent({ ...point, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    view.updateSync();

    port.scrollTop += 100;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(view.nativeScroll.active);
    const moved = { ...point, clientY: point.clientY + 40 };
    window.dispatchEvent(new MouseEvent("mousemove", { ...moved, buttons: 1 }));
    window.dispatchEvent(new MouseEvent("mouseup", moved));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(editor.getCursorScreenPosition().row, anchor.row + 7);
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(moved));
  });

  it("keeps explicit wheel input ahead of edge autoscroll and resumes after the pause", async (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const point = { clientX: rect.left + 70, clientY: rect.bottom - 5 };
    view.didMouseDownOnContent({ ...point, clientY: rect.top + 90, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    let time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    window.dispatchEvent(new MouseEvent("mousemove", { ...point, buttons: 1 }));
    port.scrollTop = 1880;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    await frame();
    await frame();
    assert.equal(element.getScrollTop(), 1880);
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(point));
    time += 500;
    await frame();
    await frame();
    assert.ok(element.getScrollTop() > 1880);
    window.dispatchEvent(new MouseEvent("mouseup", point));
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(point));
  });

  it("extends a gutter selection through a reversal without measuring text columns", (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const point = { clientX: rect.left - 10, clientY: rect.top + 90 };
    const anchor = view.screenPositionForMouseEvent(point).row;
    const hit = t.mock.method(view, "screenPositionForPixelPosition");
    view.didMouseDownOnLineNumberGutter({ ...point, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    view.updateSync();

    port.scrollTop += 100;
    port.dispatchEvent(new Event("scroll"));
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
      [anchor, 0],
      [anchor + 6, 0],
    ]);

    // The port can move in the other direction before the release reaches
    // the application. Resolve the final row even over the middle of a line.
    port.scrollTop -= 160;
    window.dispatchEvent(new MouseEvent("mouseup", { ...point, clientX: rect.left + 90 }));
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
      [anchor - 3, 0],
      [anchor + 1, 0],
    ]);
    assert.ok(editor.getLastSelection().isReversed());
    assert.equal(hit.mock.callCount(), 0, "row selection does not need a glyph hit test");
    assert.equal(view.stopDragging, null);
  });

  it("integrates edge motion over elapsed time at different refresh rates", (t) => {
    const { view, element } = mount(t);
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const at = { clientX: rect.left + 80, clientY: rect.bottom - 6 };
    const travel = (hz) => {
      element.setScrollTop(2000);
      for (let i = 0; i < hz / 10; i++) view.autoscrollOnMouseDrag(at, true, 1000 / hz);
      return element.getScrollTop() - 2000;
    };
    const at60 = travel(60);
    assert.ok(at60 > 0);
    assert.ok(Math.abs(travel(120) - at60) < 0.01);
  });

  it("moves the mounted rows between selection changes during a slow edge drag", (t) => {
    const { editor, element, view, port } = mount(t);
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const press = { clientX: rect.left + 70, clientY: rect.top + 90, detail: 1, button: 0 };
    const edge = { clientX: press.clientX, clientY: rect.bottom - 30 };
    const drag = t.mock.method(view, "handleMouseDragUntilMouseUp");
    view.didMouseDownOnContent(press);
    t.after(() => view.stopDragging?.());
    const { didDrag } = drag.mock.calls[0].arguments[0];
    didDrag(edge);
    const anchor = editor.getLastSelection().getTailScreenPosition();
    const head = editor.getCursorScreenPosition();
    const before = element.getScrollTop();
    const query = t.mock.method(view, "queryDecorationsToRender");
    const layouts = [];
    const subscription = element.onDidLayoutVisibleLines(({ scrollTop }) =>
      layouts.push(scrollTop),
    );
    t.after(() => subscription.dispose());
    for (let i = 0; i < 4; i++) {
      didDrag(edge, true, 1000 / 120);
      assert.deepEqual(view.screenPositionForMouseEvent(edge), head);
      assert.deepEqual(editor.getCursorScreenPosition(), head);
      assert.equal(layouts.at(-1), element.getScrollTop());
      assertRow(view, head.row, head.row * view.getLineHeight() - element.getScrollTop());
      assertThumb(view, element.getScrollTop());
    }
    assert.ok(element.getScrollTop() > before);
    assert.ok(Math.abs(port.scrollTop - element.getScrollTop() * 2) <= 1);
    assert.equal(layouts.length, 4);
    assert.equal(query.mock.callCount(), 0, "a stationary head needs no new decorations");

    const moved = { ...edge, clientY: edge.clientY + 20 };
    didDrag(moved);
    assert.ok(query.mock.callCount() > 0, "advancing the head must repaint the selection");
    assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(moved));
    assert.ok(editor.getCursorScreenPosition().row > head.row);
  });

  it("keeps modified wheel input on the editor clock and updates both selection endpoints", async (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    t.mock.method(editor, "getAltWheelScrollMultiplier", () => 1);
    const animator = manualFrames(view);
    const native = view.nativeScroll;
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rect = view.refs.scrollContainer.getBoundingClientRect();
    const at = { clientX: rect.left + 100, clientY: rect.top + 110 };
    const anchor = view.screenPositionForMouseEvent(at);
    const wheel = (deltaY, deltaX = 0) => {
      const event = {
        isTrusted: true,
        cancelable: true,
        altKey: true,
        target: port,
        deltaMode: 0,
        deltaX,
        deltaY,
        timeStamp: animator.now(),
        preventDefault: t.mock.fn(),
      };
      view.didMouseWheel(event);
      assert.equal(event.preventDefault.mock.callCount(), 1);
    };
    assert.equal(native.wheel.blocking, false);
    view.didMouseDownOnContent({ ...at, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    view.updateSync();
    assert.equal(native.wheel.blocking, false);
    wheel(200);
    assert.ok(animator.isAnimating());
    assert.equal(port.style.overflow, "hidden");
    for (let i = 0; i < 10; i++) {
      animator.advance(16);
      assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(at));
      assert.deepEqual(editor.getSelectedScreenRange().start, anchor);
    }
    assert.equal(element.getScrollTop(), 2200);
    wheel(-80, 60);
    animator.advance(16);
    assert.ok(element.getScrollLeft() > 0);
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(at));
    await conditionPromise(() => native.wheelTimer == null, "finish the held wheel gesture");
    assert.equal(native.wheel.blocking, false);
    window.dispatchEvent(new MouseEvent("mouseup", at));
    assert.equal(native.wheel.blocking, false);
    assert.equal(port.style.overflow, "auto");
    assert.equal(native.wheelMode({ isTrusted: true, target: port, deltaY: 100 }), "native");
  });

  it("releases a held selection on blur without blocking native wheel input", (t) => {
    const { view } = mount(t);
    const rect = view.refs.scrollContainer.getBoundingClientRect();
    view.didMouseDownOnContent({
      clientX: rect.left + 70,
      clientY: rect.top + 80,
      button: 0,
      detail: 1,
    });
    t.after(() => view.stopDragging?.());
    assert.ok(view.extendSelectionOnScroll);
    assert.equal(view.nativeScroll.wheel.blocking, false);
    window.dispatchEvent(new Event("blur"));
    assert.equal(view.extendSelectionOnScroll, null);
    assert.equal(view.nativeScroll.wheel.blocking, false);
    assert.equal(view.stopDragging, null);
  });

  for (const surface of ["Content", "LineNumberGutter"]) {
    it(`allows a pending edit to close its editor during a ${surface} press`, (t) => {
      const { view, editor, element } = mount(t);
      element.setUpdatedSynchronously(false);
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 3],
        ],
        "updated",
      );
      const rect = view.refs.scrollContainer.getBoundingClientRect();
      const subscription = element.onDidLayoutVisibleLines(() => {
        subscription.dispose();
        editor.destroy();
      });
      t.after(() => subscription.dispose());
      view[`didMouseDownOn${surface}`]({
        button: 0,
        detail: 1,
        clientX: rect.left + 54,
        clientY: rect.top + 90,
      });
      assert.ok(editor.isDestroyed());
      assert.ok(!view.stopDragging);
    });

    it(`does not start a ${surface} drag after a click observer replaces the editor`, (t) => {
      const { view, editor, element } = mount(t);
      const next = replacementEditor(t);
      const sub = editor.onDidChangeCursorPosition(() => element.setModel(next));
      t.after(() => sub.dispose());
      const rect = view.refs.scrollContainer.getBoundingClientRect();
      view[`didMouseDownOn${surface}`]({
        button: 0,
        detail: 1,
        clientX: rect.left + (surface === "Content" ? 65 : -10),
        clientY: rect.top + 110,
      });
      assert.ok(element.getModel() === next);
      assert.ok(!view.stopDragging);
      assert.ok(!view.extendSelectionOnScroll);
      view.updateSync();
      assert.equal(view.nativeScroll.wheel.blocking, false);
    });

    it(`keeps a held ${surface} selection when a second button is released`, async (t) => {
      const { editor, view, element } = mount(t, { wheelScrollMultiplier: 1 });
      const rect = view.refs.scrollContainer.getBoundingClientRect();
      const point = {
        clientX: rect.left + (surface === "Content" ? 65 : -10),
        clientY: rect.top + 110,
      };
      view[`didMouseDownOn${surface}`]({ ...point, button: 0, detail: 1 });
      t.after(() => view.stopDragging?.());
      const anchor = editor.getLastSelection().getTailBufferPosition();
      const head = editor.getCursorBufferPosition();
      window.dispatchEvent(new MouseEvent("mouseup", { ...point, button: 2, buttons: 1 }));
      assert.ok(view.extendSelectionOnScroll);
      assert.equal(view.nativeScroll.wheel.blocking, false);
      element.setScrollTop(200);
      await frame();
      assert.equal(editor.getCursorBufferPosition().row, head.row + 10);
      assert.deepEqual(editor.getLastSelection().getTailBufferPosition(), anchor);
      window.dispatchEvent(new MouseEvent("mouseup", { ...point, button: 0 }));
      assert.equal(view.nativeScroll.wheel.blocking, false);
      assert.equal(view.stopDragging, null);
    });
  }

  for (const source of ["animator", "native"]) {
    it(`ends the old ${source} gesture before binding a replacement editor`, (t) => {
      const { view, element, port } = mount(t, { wheelScrollMultiplier: 1 });
      const next = replacementEditor(t);
      const animator = manualFrames(view);
      if (source === "animator") {
        assert.ok(view.applyWheelScroll(0, 200, 0));
        assert.ok(animator.isAnimating());
      } else {
        port.scrollTop = 100;
        port.dispatchEvent(new Event("scroll"));
        assert.ok(view.nativeScroll.active);
      }
      const ended = t.mock.fn();
      const sub = element.onDidEndScrollAnimation(ended);
      t.after(() => sub.dispose());
      element.setModel(next);
      view.updateSync();
      assert.equal(ended.mock.callCount(), 1);
      assert.equal(animator.isAnimating(), false);
      assert.ok(!view.nativeScroll?.active);
      assert.ok(element.getModel() === next);
    });
  }

  for (const surface of ["Content", "LineNumberGutter"]) {
    it(`abandons a ${surface} press if measuring the pending edit replaces its editor`, (t) => {
      const { view, editor, element } = mount(t);
      const next = replacementEditor(t);
      element.setUpdatedSynchronously(false);
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 3],
        ],
        "updated",
      );
      const selection = editor.getSelectedBufferRange().serialize();
      const replacementSelection = next.getSelectedBufferRange().serialize();
      const rect = view.refs.scrollContainer.getBoundingClientRect();
      const subscription = element.onDidLayoutVisibleLines(() => {
        subscription.dispose();
        element.setModel(next);
      });
      t.after(() => subscription.dispose());
      view[`didMouseDownOn${surface}`]({
        button: 0,
        detail: 1,
        clientX: rect.left + 54,
        clientY: rect.top + 90,
      });
      assert.ok(element.getModel() === next, "the pending layout replaced the model");
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), selection, "old selection");
      assert.deepEqual(
        next.getSelectedBufferRange().serialize(),
        replacementSelection,
        "new selection",
      );
      assert.ok(!view.stopDragging, "no retired drag remains");
    });

    it(`stops a ${surface} drag if edge scrolling replaces the document`, async (t) => {
      const { view, editor, element } = mount(t);
      const next = replacementEditor(t);
      const rect = view.refs.scrollContainer.getBoundingClientRect();
      view[`didMouseDownOn${surface}`]({
        button: 0,
        detail: 1,
        clientX: rect.left + (surface === "Content" ? 65 : -10),
        clientY: rect.top + 110,
      });
      t.after(() => view.stopDragging?.());
      const initial = editor.getSelectedBufferRange();
      const sub = element.onDidChangeScrollTop(() => {
        sub.dispose();
        element.setModel(next);
      });
      t.after(() => sub.dispose());
      window.dispatchEvent(
        new MouseEvent("mousemove", {
          clientX: rect.right + 30,
          clientY: rect.bottom + 30,
          buttons: 1,
        }),
      );
      await frame();
      assert.ok(element.getModel() === next);
      assert.equal(view.stopDragging, null);
      assert.deepEqual(editor.getSelectedBufferRange(), initial);
      assert.ok(next.getLastSelection().isEmpty());
    });
  }

  for (const action of [
    "Content",
    "LineNumberGutter",
    "wheel",
    "page",
    "native",
    "top",
    "left",
    "rail",
    "railAfterWheel",
  ]) {
    it(`does not apply a ${action} gesture to a document installed by a scroll-end observer`, (t) => {
      const { view, editor, element, port } = mount(t);
      editor.setText(("a".repeat(150) + "\n").repeat(400));
      element.setScrollTop(500);
      const next = replacementEditor(t);
      next.setText(("b".repeat(150) + "\n").repeat(400));
      const before = next.getCursorBufferPosition();
      const animator = manualFrames(view);
      if (action === "railAfterWheel") view.applyWheelScroll(0, -180, 0);
      else view.keyboardScroll.scrollByPage(-1);
      assert.ok(animator.isAnimating());
      let actual;
      const sub = element.onDidEndScrollAnimation(() => {
        sub.dispose();
        element.setModel(next);
        actual = [view.getScrollTop(), view.getScrollLeft()];
      });
      t.after(() => {
        sub.dispose();
        view.stopDragging?.();
      });
      if (action === "native") {
        port.scrollTop += 200;
        port.dispatchEvent(new Event("scroll"));
      } else if (action === "wheel") view.applyWheelScroll(0, 100, 0);
      else if (action === "page") view.keyboardScroll.scrollByPage(1);
      else if (action === "rail" || action === "railAfterWheel")
        view.didScrollScrollbar({ orientation: "vertical", position: 970 });
      else if (action === "top") view.setScrollTop(1000);
      else if (action === "left") view.setScrollLeft(100);
      else {
        const rect = view.refs.scrollContainer.getBoundingClientRect();
        view[`didMouseDownOn${action}`]({
          button: 0,
          detail: 1,
          clientX: rect.left + (action === "Content" ? 65 : -10),
          clientY: rect.top + 110,
        });
      }
      assert.ok(element.getModel() === next);
      assert.ok(!view.stopDragging);
      assert.ok(!animator.isAnimating());
      assert.deepEqual([view.getScrollTop(), view.getScrollLeft()], actual);
      assert.deepEqual(next.getCursorBufferPosition(), before);
    });
  }

  for (const change of ["replace", "reveal", "hide"]) {
    it(`discards a wheel takeover after a native scroll-end observer requests ${change}`, (t) => {
      const { view, element, port } = mount(t, { wheelScrollMultiplier: 1 });
      const animator = manualFrames(view);
      const next = replacementEditor(t);
      port.scrollTop = 500;
      port.dispatchEvent(new Event("scroll"));
      if (change === "replace") {
        const rect = view.refs.scrollContainer.getBoundingClientRect();
        view.didMouseDownOnContent({
          button: 0,
          detail: 1,
          clientX: rect.left + 70,
          clientY: rect.top + 110,
        });
        t.after(() => view.stopDragging?.());
        assert.ok(view.extendSelectionOnScroll);
      }
      assert.ok(view.nativeScroll.active);
      let position;
      const sub = element.onDidEndScrollAnimation(() => {
        sub.dispose();
        if (change === "replace") element.setModel(next);
        else if (change === "reveal") element.setScrollTop(1200);
        else view.didHide();
        position = view.getScrollTop();
      });
      t.after(() => sub.dispose());
      const preventDefault = t.mock.fn();
      view.didMouseWheel({
        isTrusted: true,
        target: port,
        // A held button keeps ordinary scrolling native. Alt still takes over.
        altKey: true,
        cancelable: true,
        deltaX: 0,
        deltaY: 100,
        deltaMode: 0,
        timeStamp: 0,
        preventDefault,
      });
      assert.equal(preventDefault.mock.callCount(), 1);
      if (change === "replace") assert.ok(element.getModel() === next);
      if (change === "reveal") assert.equal(position, 1200);
      if (change === "hide") assert.equal(view.visible, false);
      assert.equal(animator.isAnimating(), false);
      assert.equal(view.getScrollTop(), position);
    });
  }

  for (const sync of [true, false]) {
    it(`keeps a horizontal reveal from a native vertical scroll observer (sync=${sync})`, async (t) => {
      const { editor, element, view, port } = mount(t);
      editor.setText(("a".repeat(160) + "\n").repeat(800));
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      view.updateSync();
      element.setUpdatedSynchronously(sync);
      const changed = [];
      const left = element.onDidChangeScrollLeft((x) => changed.push(x));
      const top = element.onDidChangeScrollTop(() => element.setScrollLeft(120));
      t.after(() => {
        left.dispose();
        top.dispose();
      });
      port.scrollTop = 800;
      port.scrollLeft = 144;
      port.dispatchEvent(new Event("scroll"));
      await frame();
      await frame();
      assert.deepEqual(changed, [120]);
      assert.equal(element.getScrollTop(), 400);
      assert.equal(element.getScrollLeft(), 120);
      assert.equal(port.scrollLeft, 240);
      assert.equal(view.refs.horizontalScrollbar.props.scrollLeft, 120);
    });
  }

  it("does not scroll the new document on the second axis of an immediate diagonal wheel", (t) => {
    const { editor, element, view } = mount(t, { smoothScrolling: false });
    editor.setText(("a".repeat(150) + "\n").repeat(400));
    const next = replacementEditor(t);
    const sub = element.onDidChangeScrollLeft(() => {
      sub.dispose();
      element.setModel(next);
    });
    t.after(() => sub.dispose());
    assert.equal(view.applyWheelScroll(100, 200, 0), true);
    assert.ok(element.getModel() === next);
    assert.equal(view.getScrollTop(), 0);
  });

  it("preserves a replacement chosen in a scroll-end observer", (t) => {
    const { view, element } = mount(t);
    const next = replacementEditor(t);
    const chosen = replacementEditor(t);
    manualFrames(view);
    assert.ok(view.applyWheelScroll(0, 200, 0));
    const sub = element.onDidEndScrollAnimation(() => element.setModel(chosen));
    t.after(() => sub.dispose());
    element.setModel(next);
    view.updateSync();
    assert.ok(element.getModel() === chosen);
    assert.ok(view.blockDecorationOwner.model === chosen);
  });

  for (const change of ["replace", "hide"]) {
    it(`ends a thumb drag when the editor changes visibility or model (${change})`, (t) => {
      const { view, element } = mount(t);
      const rail = view.refs.verticalScrollbar.scrollbar;
      const point = rail.thumb.getBoundingClientRect();
      rail.thumb.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientY: point.top + 2,
        }),
      );
      assert.ok(rail.drag);
      if (change === "hide") view.didHide();
      else element.setModel(replacementEditor(t));
      assert.equal(rail.drag, null);
      assert.equal(rail.element.classList.contains("is-dragging"), false);
    });
  }

  it("keeps a stationary edge click still through duplicate moves and retires it when hidden", async (t) => {
    const { editor, element, view } = mount(t);
    const rect = view.refs.scrollContainer.getBoundingClientRect();
    const point = { clientX: Math.floor(rect.left + 100), clientY: Math.floor(rect.bottom - 4) };
    view.didMouseDownOnContent({ ...point, button: 0, detail: 1 });
    t.after(() => view.stopDragging?.());
    window.dispatchEvent(new MouseEvent("mousemove", { ...point, buttons: 1 }));
    await frame();
    await frame();
    assert.equal(element.getScrollTop(), 0);
    assert.ok(editor.getLastSelection().isEmpty());
    view.didHide();
    assert.equal(view.stopDragging, null);
    view.didShow();
    assert.equal(view.nativeScroll.wheel.blocking, false);
  });

  it("keeps the gutter and rails stationary during diagonal motion", async (t) => {
    const { editor, view, port } = mount(t);
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    view.updateSync();
    const gutter = view.refs.gutterContainer.element;
    const x = gutter.getBoundingClientRect().left;
    const left = view.refs.scrollContainer.getBoundingClientRect().left;
    port.scrollTo({ left: 100, top: 400, behavior: "instant" });
    await conditionPromise(() => view.getScrollTop() === 200, "native scroll event");
    await frame();
    assert.equal(view.getScrollLeft(), 50);
    assert.equal(gutter.getBoundingClientRect().left, x);
    assert.equal(view.refs.scrollContainer.getBoundingClientRect().left, left);
    assert.equal(view.refs.horizontalScrollbar.props.scrollLeft, 50);
    assertRow(view, 11, 20);
  });

  it("pans complete rows and the horizontal thumb while scroll notifications are held", async (t) => {
    const { editor, view, port, element } = mount(t);
    editor.setText(("0123456789".repeat(24) + "\n").repeat(300));
    view.updateSync();
    const hold = (event) => event.stopImmediatePropagation();
    port.addEventListener("scrollend", hold, true);
    const left = () => view.refs.lineTiles.getBoundingClientRect().left;
    const start = left();
    const gutter = view.refs.gutterContainer.element;
    const gutterLeft = gutter.getBoundingClientRect().left;
    port.scrollLeft = 10;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.refs.gutterContainer.innerElement.parentElement.getAnimations().length, 0);
    port.addEventListener("scroll", hold, true);
    port.scrollLeft = 440;
    await frame();
    await frame();
    assert.equal(view.getScrollLeft(), 5);
    assert.equal(left(), start - 220);
    assert.equal(gutter.getBoundingClientRect().left, gutterLeft);
    const rail = view.refs.horizontalScrollbar.scrollbar;
    const thumb =
      rail.thumb.getBoundingClientRect().left - rail.element.getBoundingClientRect().left;
    assert.ok(Math.abs(thumb - (220 * rail.travel) / rail.maximum) < 1);
    port.removeEventListener("scroll", hold, true);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.getScrollLeft(), 220);
    element.setScrollLeft(35);
    assert.equal(left(), start - 35);
    assert.equal(rail.motion, null);
    assert.equal(view.refs.content.getAnimations().length, 0);
  });

  it("keeps Shift+wheel passive and lets Alt take over", (t) => {
    const { view, port, element } = mount(t);
    const native = view.nativeScroll;
    const key = (type, options) =>
      element.dispatchEvent(new KeyboardEvent(type, { bubbles: true, ...options }));
    try {
      key("keydown", { key: "Shift", shiftKey: true });
      assert.equal(native.wheel.blocking, false);
      assert.equal(
        native.wheelMode({
          isTrusted: true,
          target: port,
          deltaY: 100,
          shiftKey: true,
          timeStamp: 10,
        }),
        "native",
      );
      key("keydown", { key: "Alt", altKey: true, shiftKey: true });
      assert.equal(native.wheel.blocking, true);
    } finally {
      key("keyup", { key: "Alt", shiftKey: true });
      key("keyup", { key: "Shift" });
    }
    assert.equal(native.wheel.blocking, false);
  });

  for (const wheelScrollMultiplier of [1, 0.5]) {
    it(`keeps both offsets when a focused editor first overflows at gain ${wheelScrollMultiplier}`, async (t) => {
      const { editor, element, view, port } = mount(t, { wheelScrollMultiplier }, 2);
      editor.setText(Array(12).fill("x".repeat(38)).join("\n"));
      editor.setCursorBufferPosition([6, 20], { autoscroll: false });
      element.focus();
      assert.equal(document.activeElement, view.getHiddenInput());
      assert.ok(!view.nativeScroll);
      const moved = t.mock.fn();
      const subscriptions = [
        element.onDidChangeScrollLeft(moved),
        element.onDidChangeScrollTop(moved),
      ];
      t.after(() => subscriptions.forEach((subscription) => subscription.dispose()));
      element.style.width = "110px";
      element.style.height = "80px";
      view.didResize();
      await frame();
      await frame();
      assert.ok(view.nativeScroll);
      assert.ok(view.getMaxScrollLeft() > 50 && view.getMaxScrollTop() > 50);
      assert.deepEqual([element.getScrollLeft(), element.getScrollTop()], [0, 0]);
      assert.deepEqual([port.scrollLeft, port.scrollTop], [0, 0]);
      assert.equal(moved.mock.callCount(), 0);
      assert.equal(document.activeElement, view.getHiddenInput());
      assertRow(view, 1, 20);
    });
  }

  it("preserves explicit fractional offsets on first mount and accepts the next native scroll", async (t) => {
    const { editor, element, view, port } = mount(t, { nativeScrolling: false }, 2);
    editor.setText(Array(12).fill("x".repeat(38)).join("\n"));
    editor.setCursorBufferPosition([6, 20], { autoscroll: false });
    element.focus();
    element.style.width = "110px";
    element.style.height = "80px";
    view.didResize();
    element.setScrollTop(31.125);
    element.setScrollLeft(24.125);
    const write = t.mock.method(port, "scrollTo");
    editor.update({ nativeScrolling: true });
    await frame();
    await frame();
    assert.ok(view.nativeScroll);
    assert.equal(element.getScrollTop(), 31.125);
    assert.equal(element.getScrollLeft(), 24.125);
    assert.ok(Math.abs(port.scrollTop - 62.25) <= 1);
    assert.ok(Math.abs(port.scrollLeft - 48.25) <= 1);
    write.mock.resetCalls();
    view.updateSync();
    assert.equal(write.mock.callCount(), 0);
    port.scrollTo({ left: 80, top: 100, behavior: "instant" });
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollLeft(), 40);
    assert.equal(element.getScrollTop(), 50);
  });

  it("uses a native scrollport for wide documents that fit vertically", (t) => {
    const { editor, view, port } = mount(t, {}, 2);
    const write = t.mock.method(port, "scrollTo");
    editor.setText("wide ".repeat(70));
    view.updateSync();
    assert.equal(view.getMaxScrollTop(), 0);
    assert.ok(view.getMaxScrollLeft() > 100);
    assert.ok(view.nativeScroll);
    assert.equal(write.mock.callCount(), 0, "an unfocused first mount needs no scroll readback");
    port.scrollLeft = 80;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.getScrollLeft(), 40);
    assert.equal(view.getScrollTop(), 0);
  });

  it("restores both scroll paths across settings changes, detachment and a shorter buffer", async (t) => {
    const { host, editor, view, port, element } = mount(t);
    element.setScrollTop(2000);
    const original = view.nativeScroll;
    assert.ok(original);
    editor.update({ nativeScrolling: false });
    assert.ok(!view.nativeScroll);
    assert.equal(port.querySelector(".editor-scroll-track"), null);
    assert.equal(element.getScrollTop(), 2000);
    assertRow(view, 101, 20);
    editor.update({ nativeScrolling: true, wheelScrollMultiplier: 1 });
    assert.ok(view.nativeScroll);
    assert.equal(port.scrollTop, 2000);
    editor.update({ wheelScrollDuration: 250 });
    assert.ok(!view.nativeScroll);
    editor.update({ wheelScrollDuration: 120 });
    assert.ok(view.nativeScroll);
    element.remove();
    assert.ok(!view.nativeScroll);
    host.append(element);
    assert.ok(view.nativeScroll);
    assert.equal(port.querySelectorAll(".editor-scroll-track").length, 1);
    await frame();
    await frame();
    assertRow(view, 101, 20);
    editor.setText("short");
    view.updateSync();
    assert.equal(element.getScrollTop(), 0);
    assert.ok(!view.nativeScroll);
    assertRow(view, 0, 0);
  });

  it("keeps retained text and gutter in the same layer coordinates across refills", async (t) => {
    const { element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(8000);
    const { content, gutterContainer } = view.refs;
    const layerGeometry = () => [
      content.style.transform,
      gutterContainer.innerElement.style.transform,
      ...view.nativeScroll.bands.map((band) => band.style.height),
    ];
    const row = element.querySelector('.line[data-screen-row="418"]');
    const initial = layerGeometry();
    const first = view.mountedTileStartRow;
    port.scrollTop = 8360;
    await conditionPromise(() => element.getScrollTop() === 8360, "native refill");
    await frame();
    assert.ok(view.mountedTileStartRow > first);
    assert.equal(element.querySelector('.line[data-screen-row="418"]'), row);
    assert.deepEqual(layerGeometry(), initial);
    assertRow(view, 418, 0);
    assertThumb(view, 8360);
  });

  it("rebases both layers only when the first mounted tile crosses 500,000 pixels", async (t) => {
    const { element, view, port } = mount(t, { wheelScrollMultiplier: 1 }, 26000);
    element.setScrollTop(500160);
    await frame();
    await frame();
    assert.ok(view.nativeScroll.base < 500000);
    assert.equal(view.renderOriginTop, 0);
    port.scrollTop = 501200;
    await conditionPromise(() => element.getScrollTop() === 501200, "move past origin");
    await frame();
    assert.equal(view.nativeScroll.origin, 500000);
    assertRow(view, 25060, 0);
    port.scrollTop = 499960;
    await conditionPromise(() => element.getScrollTop() === 499960, "reverse across origin");
    await frame();
    assert.equal(view.nativeScroll.origin, 0);
    assertRow(view, 24998, 0);
    assertRow(view, 24999, 20);
  });

  it("distinguishes the native end from the previous physical pixel at fractional zoom", async (t) => {
    const { webFrame } = require("electron");
    const previous = webFrame.getZoomFactor();
    t.after(() => webFrame.setZoomFactor(previous));
    webFrame.setZoomFactor(1.1);
    await frame();
    const { element, view, port } = mount(t, {}, 60000);
    element.style.lineHeight = "21px";
    element.style.height = "365px";
    view.didUpdateStyles();
    view.didResize();
    view.updateSync();
    await frame();
    const maximum = view.getMaxScrollTop();
    const pixels = view.nativeScroll.rangeY * window.devicePixelRatio;
    assert.ok(Math.abs(pixels - Math.round(pixels)) < 0.00001);
    port.scrollTop = port.scrollHeight;
    await conditionPromise(() => element.getScrollTop() === maximum, "fractional zoom EOF");
    port.scrollTop -= 1 / window.devicePixelRatio;
    await conditionPromise(() => element.getScrollTop() < maximum, "one physical pixel before EOF");
    port.scrollTop = port.scrollHeight;
    await conditionPromise(() => element.getScrollTop() === maximum, "return to EOF");
  });

  it("keeps the editor animator for custom timing, disabled smoothing and embedded views", (t) => {
    const { editor, view, host, element } = mount(t, { smoothScrolling: false });
    assert.ok(!view.nativeScroll);
    editor.update({ smoothScrolling: true });
    assert.ok(view.nativeScroll);
    host.className = "";
    view.didResize();
    assert.ok(!view.nativeScroll);
    assert.equal(element.querySelector(".editor-scroll-band"), null);
  });

  it("retains the first short return trip but ignores a distant turning point", (t) => {
    const { view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
    element.setScrollTop(8000);
    const native = view.nativeScroll;
    native.resizeReserve(8);
    view.updateSync();
    const move = (top) => {
      port.scrollTop = top;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.getScrollTop(), top);
      assert.ok(view.getFirstVisibleRow() >= view.mountedTileStartRow);
      assert.ok(view.getLastVisibleRow() < view.mountedTileEndRow);
    };
    move(8720);
    move(8000);
    assert.equal(native.gesture.center, 8360);
    const first = view.mountedTileStartRow;
    const last = view.mountedTileEndRow;
    move(8720);
    assert.equal(view.mountedTileStartRow, first);
    assert.equal(view.mountedTileEndRow, last);
    move(14000);
    move(13800);
    assert.equal(native.gesture.center, null);
    port.dispatchEvent(new Event("scrollend"));
    move(13200);
    assert.equal(native.gesture.turn, 13800);
  });

  it("does not grow a warm reserve for fast pulses that repeatedly cancel each other", (t) => {
    const { view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
    const native = view.nativeScroll;
    element.setScrollTop(8000);
    native.resizeReserve(8);
    view.updateSync();
    const first = view.mountedTileStartRow;
    const last = view.mountedTileEndRow;
    let time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    for (let i = 0; i < 24; i++) {
      time += 8;
      port.scrollTop += i % 2 ? -160 : 160;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.mountedTileStartRow, first);
      assert.equal(view.mountedTileEndRow, last);
      assert.equal(native.extra, 8);
    }
    assert.equal(element.getScrollTop(), 8000);
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(native.gesture, null);
    assertRow(view, 401, 20);
  });

  it("adds at most one tile per side every 48 ms and restores the reserve after idle", async (t) => {
    const { view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const native = view.nativeScroll;
    const initial = native.extra;
    const span = () => view.mountedTileEndRow - view.mountedTileStartRow;
    const original = span();
    let time = performance.now();
    const clock = t.mock.method(window.performance, "now", () => time);
    function move(ms, distance) {
      time += ms;
      port.scrollTop += distance;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.getScrollTop(), port.scrollTop);
      assert.ok(view.getFirstVisibleRow() >= view.mountedTileStartRow);
      assert.ok(view.getLastVisibleRow() < view.mountedTileEndRow);
    }
    move(0, 20);
    move(10, 90);
    assert.equal(native.extra, initial + 1);
    assert.equal(span(), original + 2 * view.getRowsPerTile());
    move(47, 330);
    assert.equal(native.extra, initial + 1);
    move(1, 90);
    assert.equal(native.extra, initial + 2);
    // At 350 px per 48 ms the existing five tiles already cover the
    // projected distance. A long gesture alone must not fill the cap.
    for (let i = 0; i < 6; i++) move(48, 350);
    assert.equal(native.extra, initial + 2);
    for (let i = 0; i < 16; i++) move(48, 1500);
    assert.equal(native.extra, 16);
    move(60, -60);
    assert.equal(native.extra, 16);
    clock.mock.restore();
    // Return the controller to real time before waiting for its idle reset.
    move(0, 1);
    await conditionPromise(() => span() === original, "release fast wheel tiles");
    assert.equal(native.extra, initial);
    assert.equal(view.getScrollTop(), port.scrollTop);
  });

  for (const extra of [4, 8]) {
    it(`keeps both render passes on the same rows when restoring a tab with ${extra} reserve tiles`, (t) => {
      const { view, element } = mount(t);
      element.setScrollTop(12000);
      view.nativeScroll.resizeReserve(extra);
      view.updateSync();
      const first = view.getFirstVisibleRow();
      const last = view.getLastVisibleRow();
      const lines = () =>
        Array.from({ length: last - first + 1 }, (_, i) => view.lineComponentForRow(first + i));
      const retained = lines();
      assert.ok(retained.every(Boolean));

      element.style.display = "none";
      view.didHide();
      element.style.height = "300px";
      element.style.display = "";
      view.didShow();
      const check = () => {
        assert.equal(view.getScrollTop(), 12000);
        assert.equal(view.mountedTileStartRow, view.renderedScreenLinesStartRow);
        assert.equal(
          view.mountedTileEndRow,
          view.mountedTileStartRow + view.renderedScreenLines.length,
        );
        assert.ok(view.getLastVisibleRow() < view.mountedTileEndRow);
        for (const tile of view.lineTileComponentsById.values()) {
          assert.equal(tile.lineComponents.length, tile.props.screenLines.length);
          for (const [i, line] of tile.lineComponents.entries()) {
            assert.ok(line.props.screenLine === tile.props.screenLines[i]);
            assert.equal(line.props.screenRow, tile.props.tileStartRow + i);
          }
        }
        for (let row = first; row <= view.getLastVisibleRow(); row++)
          assert.ok(view.lineComponentForRow(row) === retained[row - first], "retained row " + row);
        assertRow(view, first, 0);
      };
      check();
      view.updateSync();
      check();
    });
  }

  it("uses a small render window for rapid rail jumps and restores its reserve at rest", async (t) => {
    const { view, element } = mount(t, {}, 6500);
    const span = () => view.mountedTileEndRow - view.mountedTileStartRow;
    const initial = span();
    for (let i = 1; i <= 50; i++) {
      view.didScrollScrollbar({ orientation: "vertical", position: i * 2000 });
    }
    assert.ok(span() < initial / 2);
    assert.equal(element.getScrollTop(), 100000);
    assertRow(view, 5001, 20);
    const resize = t.mock.method(view.nativeScroll, "resizeReserve");
    await conditionPromise(() => span() === initial, "restore scroll reserve");
    assert.deepEqual(
      resize.mock.calls.map((call) => call.arguments[0]),
      [1, 2, 3],
    );
    await frame();
    assertRow(view, 5001, 20);
  });

  it("uses the mounted viewport for small thumb moves and flushes unrelated editor changes", (t) => {
    const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    editor.setText(("a".repeat(130) + "\n").repeat(400));
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const render = t.mock.method(view, "renderSync");
    const layout = t.mock.fn();
    const sub = element.onDidLayoutVisibleLines(layout);
    t.after(() => sub.dispose());
    view.didScrollScrollbar({ orientation: "vertical", position: 2005 });
    view.didScrollScrollbar({ orientation: "horizontal", position: 15 });
    assert.equal(render.mock.callCount(), 0);
    assert.equal(layout.mock.callCount(), 2);
    assert.equal(port.scrollTop, 2005);
    assert.equal(port.scrollLeft, 15);
    assert.equal(view.refs.verticalScrollbar.props.scrollTop, 2005);
    assert.equal(view.refs.horizontalScrollbar.props.scrollLeft, 15);
    assertRow(view, 101, 15);

    editor.getBuffer().insert([101, 0], "fresh");
    view.didScrollScrollbar({ orientation: "vertical", position: 2010 });
    assert.ok(render.mock.callCount() > 0);
    assert.ok(view.lineComponentForRow(101).element.textContent.startsWith("fresh"));
    assertRow(view, 101, 10);
  });

  for (const trigger of ["release", "explicit width read", "horizontal overflow"]) {
    it(`keeps the wrapped width measurable during a thumb drag until ${trigger}`, (t) => {
      const { editor, element, view } = mount(t, {
        softWrapped: true,
        softWrapMinColumn: 0,
        softWrapMaxColumn: 0,
        wheelScrollMultiplier: 1,
      });
      editor.setText("longest ".repeat(5) + "\n" + "short\n".repeat(1600));
      element.setUpdatedSynchronously(false);
      view.updateSync();
      assert.equal(view.softWrapFitsViewport(), true);
      const width = view.getLongestLineWidth();
      assert.ok(width > 0);
      const rail = view.refs.verticalScrollbar.scrollbar;
      rail.thumb.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientY: rail.thumb.getBoundingClientRect().top + 2,
        }),
      );
      assert.ok(rail.drag);
      const measured = t.mock.method(view, "measureLongestLineWidth");
      view.previousLongestLine = null;
      view.didScrollScrollbar({ orientation: "vertical", position: 11000 });
      assert.ok(view.deferredWidthLine);
      assert.equal(measured.mock.callCount(), 0);
      view.didScrollScrollbar({ orientation: "vertical", position: 18000 });
      assert.equal(measured.mock.callCount(), 0);
      assert.ok(
        view.lineComponentsByScreenLineId.get(view.deferredWidthLine.id)?.element.isConnected,
      );
      if (trigger === "release") rail.endDrag();
      if (trigger === "explicit width read") assert.equal(view.getLongestLineWidth(), width);
      if (trigger === "horizontal overflow") {
        editor.setSoftWrapped(false);
        editor.getBuffer().insert([0, 0], "extra".repeat(30));
        view.updateSync();
        assert.ok(view.canScrollHorizontally());
        assert.ok(view.getLongestLineWidth() > width);
      }
      assert.equal(view.deferredWidthLine, null);
      assert.ok(measured.mock.callCount() > 0);
      if (trigger !== "horizontal overflow") assert.equal(view.getLongestLineWidth(), width);
      rail.endDrag();
      assert.ok(!rail.drag);
    });
  }

  it("shapes the surviving lines when a fast vertical thumb drag ends", (t) => {
    const { editor, element, view } = mount(t, { wheelScrollMultiplier: 1 });
    const style = document.createElement("style");
    style.textContent = ".line .rail-token { color: rgb(20, 170, 35) !important; }";
    document.head.append(style);
    t.after(() => style.remove());
    editor.decorateMarker(
      editor.markBufferRange([
        [551, 0],
        [551, 2],
      ]),
      {
        type: "text",
        class: "rail-token",
      },
    );
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const rail = view.refs.verticalScrollbar.scrollbar;
    rail.thumb.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 7,
        clientY: rail.thumb.getBoundingClientRect().top + 2,
      }),
    );
    assert.ok(rail.drag);
    view.nativeScroll.resizeReserve(0);
    view.didScrollScrollbar({ orientation: "vertical", position: 11000 });
    const line = view.lineComponentForRow(551);
    assert.equal(line.element.textContent, "Line 551");
    assert.ok(line.element.querySelector(".rail-token"));
    assert.ok(view.shapingUpdates.has(line));
    rail.endDrag();
    assert.ok(!view.shapingUpdates.has(line));
    assert.ok(line.shapingBoundaries?.length);
    assertRow(view, 551, 20);
  });

  it("does not retake a native gesture when a stall coalesces its wheel events", async (t) => {
    const { view, port } = mount(t);
    const native = view.nativeScroll;
    const wheel = (deltaY, timeStamp) =>
      native.wheelMode({ target: port, isTrusted: true, deltaY, timeStamp, deltaMode: 0 });
    assert.equal(wheel(48, 100), "native");
    assert.equal(wheel(1300, 220), "native");
    assert.equal(wheel(2000, 600), "jump");
    assert.equal(port.style.overflow, "hidden");
    assert.equal(wheel(2000, 620), "direct");
    assert.equal(wheel(80, 650), "direct");
    await conditionPromise(() => port.style.overflow === "auto", "resume native input");
    assert.equal(wheel(80, 900), "native");
  });

  it("keeps large and small deltas through a reversal after a coalesced jump", (t) => {
    const { view, port, element } = mount(t);
    element.setScrollTop(8000);
    const start = performance.now();
    for (const [i, deltaY] of [1800, 1800, 240, -240, -1800, -1800].entries()) {
      view.didMouseWheel({
        isTrusted: true,
        target: port,
        deltaMode: 0,
        deltaX: 0,
        deltaY,
        timeStamp: start + 5 * i,
        cancelable: true,
        preventDefault() {},
      });
    }
    view.scrollAnimator.finish();
    assert.equal(element.getScrollTop(), 8000);
    assert.equal(port.scrollTop, 16000);
    assertRow(view, 401, 20);
  });

  it("exposes the mounted window and its rebased origin to a synchronized layer", (t) => {
    const { editor, element, view, port } = mount(t, {}, 32000);
    const layer = document.createElement("div");
    const mark = document.createElement("div");
    layer.style.cssText = "position:absolute;inset:0;pointer-events:none";
    mark.style.cssText = "position:absolute;height:1px;width:1px";
    layer.append(mark);
    view.refs.scrollContainer.append(layer);
    const binding = element.bindVerticalScrollLayer(layer);
    t.after(() => binding.dispose());
    const verify = (active) => {
      const layout = element.getVerticalScrollLayerLayout();
      assert.ok(Object.isFrozen(layout));
      assert.equal(layout.animated, active);
      assert.equal(layout.renderedScrollTop, view.renderedScrollTop);
      assert.equal(layout.renderedScrollLeft, view.renderedScrollLeft);
      assert.equal(layout.firstScreenRow, view.mountedTileStartRow);
      assert.equal(layout.lastScreenRow, view.mountedTileEndRow - 1);
      const row = element.getFirstVisibleScreenRow() + 2;
      assert.ok(layout.firstScreenRow <= row && row <= layout.lastScreenRow);
      const offset = element.pixelPositionAfterBlocksForScreenRow(row) - layout.origin;
      mark.style.top = offset + "px";
      const line = view.lineComponentForRow(row).element;
      assert.ok(Math.abs(line.getBoundingClientRect().top - mark.getBoundingClientRect().top) < 1);
      return layout;
    };
    const first = verify(false);
    element.setScrollTop(525000);
    const last = verify(false);
    assert.ok(last.origin > first.origin);
    const snapshots = [];
    const subscription = element.onDidLayoutVisibleLines(() => {
      snapshots.push(element.getVerticalScrollLayerLayout());
    });
    t.after(() => subscription.dispose());
    port.scrollTop += 128;
    port.dispatchEvent(new Event("scroll"));
    assert.deepEqual(verify(true), snapshots.at(-1));
    port.dispatchEvent(new Event("scrollend"));
    verify(false);
    view.didHide();
    assert.equal(element.getVerticalScrollLayerLayout(), null);
    view.didShow();
    verify(false);
    editor.update({ nativeScrolling: false });
    const direct = verify(false);
    assert.equal(direct.origin, direct.renderedScrollTop);
  });

  it("positions a new layer before its scroll timeline has been sampled", (t) => {
    const { element, view, port } = mount(t);
    element.setScrollTop(3600);
    port.scrollTop += 5;
    port.dispatchEvent(new Event("scroll"));
    const layer = document.createElement("div");
    layer.style.cssText = "position:absolute;inset:0;pointer-events:none";
    view.refs.scrollContainer.append(layer);
    const binding = element.bindVerticalScrollLayer(layer);
    t.after(() => binding.dispose());
    const { origin } = element.getVerticalScrollLayerLayout();
    const fallback = `translateY(${origin - view.renderedScrollTop}px)`;
    // The animation may remain pending until the next rendering step.
    // Its underlying position must already match the two editor bands.
    for (const surface of [layer, ...view.nativeScroll.bands]) {
      assert.equal(surface.style.transform, fallback);
      assert.equal(surface.getAnimations()[0].timeline, view.nativeScroll.timeline);
    }
  });

  it("keeps a dormant element passive when reading scroll layer geometry", () => {
    const element = document.createElement("lumine-text-editor");
    assert.equal(element.component == null, true);
    assert.equal(element.getVerticalScrollLayerLayout(), null);
    assert.equal(element.component == null, true);
  });

  for (const axis of ["vertical", "horizontal"]) {
    it(`hands the latest ${axis} position from the timeline to the thumb without rewriting it each frame`, (t) => {
      const { editor, element, view, port } = mount(t);
      editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
      view.updateSync();
      const vertical = axis === "vertical";
      const rail = (vertical ? view.refs.verticalScrollbar : view.refs.horizontalScrollbar)
        .scrollbar;
      const advance = (pixels) => {
        if (vertical) port.scrollTop = pixels;
        else port.scrollLeft = pixels;
        port.dispatchEvent(new Event("scroll"));
        assert.ok(rail.motion);
        assert.equal(
          rail.metrics.position,
          vertical ? element.getScrollTop() : element.getScrollLeft(),
        );
      };
      advance(20);
      const initial = rail.thumb.style.transform;
      const start = new DOMMatrix(initial);
      assert.ok(Math.abs((vertical ? start.m42 : start.m41) - rail.lastOffset) < 0.001);
      for (const position of [40, 100, 60]) advance(position);
      assert.equal(rail.thumb.style.transform, initial);
      const expected = (rail.metrics.position / rail.maximum) * rail.travel;
      port.dispatchEvent(new Event("scrollend"));
      assert.equal(rail.motion, null);
      const physical = () => {
        const key = vertical ? "top" : "left";
        return rail.thumb.getBoundingClientRect()[key] - rail.element.getBoundingClientRect()[key];
      };
      assert.ok(Math.abs(physical() - expected) < 1);
      advance(180);
      const target = (rail.metrics.position / rail.maximum) * rail.travel;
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
      assert.equal(rail.motion, null);
      assert.ok(Math.abs(physical() - target) < 1);
      rail.endDrag();
    });
  }

  it("releases a synchronized layer without cancelling either editor band", async (t) => {
    const { host, element, view } = mount(t);
    const layer = document.createElement("div");
    host.append(layer);
    const binding = element.bindVerticalScrollLayer(layer);
    const port = view.refs.clientContainer;
    port.scrollTop = 100;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(layer.getAnimations()[0].timeline, view.nativeScroll.timeline);
    element.setScrollTop(2000);
    assert.ok(layer.style.transform);
    binding.dispose();
    await frame();
    assert.equal(layer.style.transform, "");
    assert.equal(layer.style.height, "");
    assert.equal(layer.getAnimations().length, 0);
    assertRow(view, 101, 20);
  });

  it("releases animated text layers at rest and preserves the last row across toggles", async (t) => {
    const { view, editor, port, element } = mount(t, { scrollPastEnd: true });
    port.scrollTop = port.scrollHeight;
    await conditionPromise(
      () => element.getScrollTop() === view.getMaxScrollTop() && !view.nativeScroll.active,
      "scroll to bottom",
    );
    const y = element.getScrollTop();
    const last = editor.getLastScreenRow();
    const lineTop = () =>
      element.querySelector(`.line[data-screen-row="${last}"]`).getBoundingClientRect().top;
    const top = lineTop();
    for (const enabled of [false, true, false, true]) {
      editor.update({ nativeScrolling: enabled });
      await frame();
      await frame();
      assert.equal(element.getScrollTop(), y);
      assert.equal(lineTop(), top);
      if (enabled)
        for (const band of view.nativeScroll.bands) assert.equal(band.getAnimations().length, 0);
    }
  });

  for (const axis of ["horizontal", "vertical"]) {
    it(`retains a pending ${axis} native offset when the other axis is written`, (t) => {
      const { view, port, editor, element } = mount(t, { wheelScrollMultiplier: 1 });
      editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
      element.setScrollTop(2000);
      element.setUpdatedSynchronously(false);
      view.updateSync();
      if (axis === "vertical") {
        port.scrollTop = 2100;
        view.setScrollLeft(60);
      } else {
        port.scrollLeft = 60;
        view.setScrollTop(2100);
      }
      view.nativeScroll.syncPosition();
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.getScrollLeft(), 60);
      assert.equal(view.getScrollTop(), 2100);
      assert.equal(port.scrollLeft, 60);
      assert.equal(port.scrollTop, 2100);
    });
  }

  it("applies pending native motion before taking over a modified wheel", (t) => {
    const { editor, element, port, view } = mount(t, { wheelScrollMultiplier: 1 });
    t.mock.method(editor, "getAltWheelScrollMultiplier", () => 1);
    element.setScrollTop(2000);
    const animator = manualFrames(view);
    port.scrollTop = 2100;
    const preventDefault = t.mock.fn();
    view.didMouseWheel({
      target: port,
      isTrusted: true,
      cancelable: true,
      altKey: true,
      deltaY: 100,
      deltaX: 0,
      deltaMode: 0,
      timeStamp: animator.now(),
      preventDefault,
    });
    animator.finish();
    assert.equal(preventDefault.mock.callCount(), 1);
    assert.equal(view.getScrollTop(), 2200);
    assert.equal(port.scrollTop, 2200);
  });

  it("keeps both pulses when a competing editor closes before the next animation frame", (t) => {
    const first = mount(t);
    const { view, port } = mount(t, { wheelScrollMultiplier: 1 });
    const animator = manualFrames(view);
    const wheel = { isTrusted: true, deltaY: 100, deltaX: 0, deltaMode: 0, timeStamp: 0 };
    assert.equal(first.view.nativeScroll.wheelMode({ ...wheel, target: first.port }), "native");
    for (let i = 0; i < 2; i++) {
      const preventDefault = t.mock.fn();
      view.didMouseWheel({ ...wheel, target: port, cancelable: true, preventDefault });
      if (!preventDefault.mock.callCount()) {
        port.scrollTop += 100;
        port.dispatchEvent(new Event("scroll"));
      }
      if (!i) first.view.didHide();
    }
    animator.finish();
    assert.equal(view.getScrollTop(), 200);
    assert.equal(port.scrollTop, 200);
  });

  it("ignores empty pulses before taking a wheel gesture or priming a large jump", (t) => {
    const { view, port } = mount(t);
    const next = mount(t);
    const pulse = {
      target: port,
      isTrusted: true,
      cancelable: true,
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      timeStamp: 1,
    };
    view.didMouseWheel(pulse);
    assert.equal(next.view.nativeScroll.wheel.blocking, false);
    assert.equal(view.nativeScroll.wheelMode({ ...pulse, deltaY: 2000, timeStamp: 25 }), "jump");
  });

  it("expires the previous wheel owner even when the idle timer has not run", (t) => {
    const first = mount(t),
      second = mount(t);
    let time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    assert.equal(first.view.nativeScroll.wheel.claim(), true);
    assert.equal(second.view.nativeScroll.wheel.blocking, true);
    time += 350;
    assert.equal(second.view.nativeScroll.wheel.claim(), true);
    assert.equal(first.view.nativeScroll.wheel.blocking, true);
    window.dispatchEvent(new Event("blur"));
    assert.equal(first.view.nativeScroll.wheel.blocking, false);
    assert.equal(second.view.nativeScroll.wheel.blocking, false);
  });

  it("keeps new wheel input over the second pane out of the first compositor gesture", async (t) => {
    const first = mount(t),
      second = mount(t);
    const pulse = ({ view, port }, timeStamp) =>
      view.nativeScroll.wheelMode({
        target: port,
        isTrusted: true,
        deltaY: 90,
        timeStamp,
        deltaMode: 0,
      });
    assert.equal(pulse(first, 10), "native");
    assert.equal(pulse(second, 30), "editor");
    assert.equal(pulse(first, 50), "native");
    assert.equal(pulse(second, 80), "editor");
    await conditionPromise(
      () => second.view.nativeScroll.wheel?.blocking === false,
      "release native wheel ownership",
    );
    assert.equal(pulse(second, 400), "native");
  });

  for (const delta of [-55, 55]) {
    it(`commits a release ${delta}px from the last pointer after wheel selection`, (t) => {
      const { editor, element, port, view } = mount(t);
      element.setScrollTop(2000);
      const rect = view.refs.contentViewport.getBoundingClientRect();
      const press = { clientX: rect.left + 24, clientY: rect.top + 154 };
      const release = { clientX: press.clientX + 16, clientY: press.clientY + delta };
      const anchor = view.screenPositionForMouseEvent(press);
      view.didMouseDownOnContent({ ...press, button: 0, detail: 1 });
      t.after(() => view.stopDragging?.());
      port.scrollTop += 240;
      port.dispatchEvent(new Event("scroll"));
      const target = view.screenPositionForMouseEvent(release);
      assert.notDeepEqual(editor.getCursorScreenPosition(), target);
      const top = view.getScrollTop();
      window.dispatchEvent(new MouseEvent("mouseup", release));
      assert.deepEqual(editor.getCursorScreenPosition(), target);
      assert.deepEqual(editor.getLastSelection().getTailScreenPosition(), anchor);
      assert.equal(view.getScrollTop(), top);
    });
  }

  it("does not turn a click into a drag based on the release position alone", (t) => {
    const { editor, view } = mount(t);
    const rect = view.refs.contentViewport.getBoundingClientRect();
    const at = { clientX: rect.left + 24, clientY: rect.top + 100 };
    view.didMouseDownOnContent({ ...at, detail: 1, button: 0 });
    window.dispatchEvent(new MouseEvent("mouseup", { ...at, clientY: at.clientY + 40 }));
    assert.ok(editor.getLastSelection().isEmpty());
    assert.deepEqual(editor.getCursorScreenPosition(), view.screenPositionForMouseEvent(at));
  });

  it("forwards a passive wheel over a fitting overlay, including after synchronous dismissal", (t) => {
    const { editor, element, view } = mount(t, { wheelScrollMultiplier: 1 });
    const item = document.createElement("div");
    item.style.cssText = "width:200px;height:40px;overflow:auto";
    const content = document.createElement("div");
    content.style.height = "20px";
    item.appendChild(content);
    element.setScrollTop(2000);
    const marker = editor.markBufferPosition([106, 1]);
    const decoration = editor.decorateMarker(marker, { type: "overlay", item });
    view.updateSync();
    const layer = item.parentNode;
    assert.equal(layer.localName, "lumine-overlay");
    const animator = manualFrames(view);
    const pulse = (target, defaultPrevented = false) => {
      view.didMouseWheel(
        {
          target,
          defaultPrevented,
          isTrusted: true,
          cancelable: false,
          deltaY: 120,
          timeStamp: performance.now(),
          composedPath: () => [target, item, layer, element],
          preventDefault: () => assert.fail("passive wheel must not be canceled"),
        },
        false,
      );
      animator.finish();
    };
    pulse(content, true);
    assert.equal(element.getScrollTop(), 2000);
    for (const mode of ["true", "", "plaintext-only", "PLAINtext-ONLY"]) {
      item.setAttribute("contenteditable", mode);
      assert.ok(content.isContentEditable);
      pulse(content);
      assert.equal(element.getScrollTop(), 2000, mode || "empty attribute");
    }
    item.contentEditable = "false";
    content.style.height = "200px";
    pulse(content);
    assert.equal(element.getScrollTop(), 2000);
    content.style.height = "20px";
    pulse(content);
    assert.equal(element.getScrollTop(), 2120);
    decoration.destroy();
    view.updateSync();
    pulse(layer);
    assert.equal(element.getScrollTop(), 2240);
  });

  for (const zoom of [1, 1.25, 1.35]) {
    it(`keeps both axes on the painted pixels when the text layers retire at zoom ${zoom}`, async (t) => {
      const { webFrame } = require("electron");
      const previous = webFrame.getZoomFactor();
      t.after(() => webFrame.setZoomFactor(previous));
      webFrame.setZoomFactor(zoom);
      await frame();
      const { view, port, editor, element } = mount(t, { wheelScrollMultiplier: 0.5 });
      editor.setText(("0123456789".repeat(16) + "\n").repeat(4000));
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      element.setUpdatedSynchronously(false);
      view.updateSync();
      const native = view.nativeScroll;
      const scale = window.devicePixelRatio;
      const hold = (event) => event.stopImmediatePropagation();
      // Keep scrollend and the idle fallback from ending the gesture before
      // the compositor samples the half-pixel position.
      const time = performance.now();
      t.mock.method(window.performance, "now", () => time);
      const read = () => {
        const rect = view.refs.content.getBoundingClientRect();
        return [rect.top, rect.left, native.bands[1].getBoundingClientRect().top];
      };
      for (const [top, left] of [
        [3, 5],
        [85199, 13],
        [85099, 51],
      ]) {
        port.addEventListener("scrollend", hold, true);
        port.scrollTo({ top: top / scale, left: left / scale, behavior: "instant" });
        port.dispatchEvent(new Event("scroll"));
        await frame();
        await frame();
        const active = read();
        const logical = [element.getScrollTop(), element.getScrollLeft()];
        assert.ok(native.verticalActive);
        assert.ok(native.horizontalMotion);
        port.removeEventListener("scrollend", hold, true);
        port.dispatchEvent(new Event("scrollend"));
        assert.equal(native.active, false);
        assert.equal(native.horizontalMotion, null);
        assert.equal(native.layers.get(native.bands[0]).effect.target, null);
        assert.deepEqual([element.getScrollTop(), element.getScrollLeft()], logical);
        view.updateSync();
        await frame();
        for (const [i, value] of read().entries()) {
          const delta = (value - active[i]) * scale;
          assert.ok(Math.abs(delta) < 0.25, `coordinate ${i} moved ${delta}px at ${top}`);
        }
      }
    });
  }

  function beginWheel(view, port, deltaY, deltaX = 0) {
    const event = {
      target: port,
      isTrusted: true,
      deltaX,
      deltaY,
      deltaMode: 0,
      timeStamp: performance.now(),
      cancelable: false,
    };
    view.didMouseWheel(event, false);
  }

  function finishWheel(port, dy, dx = 0) {
    port.scrollTop += dy;
    if (dx) port.scrollLeft += dx;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
  }

  it("keeps the native port stable when typing after a completed wheel reversal", (t) => {
    const { editor, element, view, port } = mount(t);
    editor.setCursorBufferPosition([105, 2], { autoscroll: false });
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    const native = view.nativeScroll;
    const end = t.mock.fn();
    const subscription = element.onDidEndScrollAnimation(end);
    t.after(() => subscription.dispose());
    beginWheel(view, port, 40);
    finishWheel(port, 40);
    // The target can differ from Blink's final offset by half a device pixel.
    beginWheel(view, port, -40 + 0.5 / window.devicePixelRatio);
    finishWheel(port, -40);
    assert.equal(end.mock.callCount(), 2);
    assert.equal(native.active, false);
    assert.equal(native.hasNativeInput(), true);
    assert.equal(view.getScrollTop(), 2000);
    editor.insertText("x");
    view.updateSync();
    assert.equal(editor.lineTextForBufferRow(105), "Lixne 105");
    assert.equal(port.style.overflow, "auto");
    assert.equal(native.wheel?.blocking, false);
    assertRow(view, 105, 100);

    // Blink may still report a late physical offset after scrollend.
    port.scrollTop += 30;
    assert.equal(native.pendingPosition(), undefined);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(port.scrollTop, 4000);
    assert.equal(view.getScrollTop(), 2000);
    assert.equal(end.mock.callCount(), 2);
    assertRow(view, 105, 100);
  });

  it("still blocks a wheel that ends short of its target before typing", (t) => {
    const { editor, element, view, port } = mount(t);
    editor.setCursorBufferPosition([105, 2], { autoscroll: false });
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    beginWheel(view, port, 120);
    finishWheel(port, 40);
    editor.insertText("x");
    view.updateSync();
    assert.equal(port.style.overflow, "hidden");
    port.scrollTop += 80;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(port.scrollTop, 4040);
    assert.equal(view.getScrollTop(), 2020);
    assertRow(view, 105, 80);
  });

  it("trims a large replacement after scrollend and releases the offset guard at rest", (t) => {
    const { editor, element, view, port } = mount(t, {}, 600);
    const native = view.nativeScroll;
    const initial = native.extra;
    element.setScrollTop(5000);
    editor.setSelectedBufferRange(
      [
        [258, 0],
        [304, 0],
      ],
      { reversed: true, autoscroll: false },
    );
    element.setUpdatedSynchronously(false);
    native.resizeReserve(8);
    view.updateSync();
    beginWheel(view, port, 40);
    finishWheel(port, 40);
    assert.equal(native.extra, 8);
    editor.insertText("x");
    view.updateSync();
    assert.equal(native.wheel?.blocking, false);
    assert.equal(native.extra, initial);
    assert.equal(editor.lineTextForBufferRow(258), "xLine 304");
    const later = performance.now() + 500;
    t.mock.method(window.performance, "now", () => later);
    const top = view.getScrollTop();
    port.scrollTop += 40;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.getScrollTop(), top + 20);
  });

  it("accepts a new diagonal pulse immediately after a settled wheel and edit", (t) => {
    const { editor, element, view, port } = mount(t);
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    editor.setCursorBufferPosition([105, 30], { autoscroll: false });
    element.setScrollTop(2000);
    element.setScrollLeft(100);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    beginWheel(view, port, 40, 20);
    finishWheel(port, 40, 20);
    editor.insertText("x");
    view.updateSync();
    assert.equal(view.nativeScroll.wheel?.blocking, false);
    assert.deepEqual([element.getScrollTop(), element.getScrollLeft()], [2020, 110]);
    beginWheel(view, port, -40, -20);
    finishWheel(port, -40, -20);
    assert.deepEqual([element.getScrollTop(), element.getScrollLeft()], [2000, 100]);
    assertRow(view, 105, 100);

    // Only the horizontal component is still moving at this scrollend.
    beginWheel(view, port, 40, 80);
    finishWheel(port, 40, 20);
    editor.insertText("y");
    view.updateSync();
    assert.equal(port.style.overflow, "hidden");
    port.scrollLeft += 60;
    port.dispatchEvent(new Event("scroll"));
    assert.deepEqual([element.getScrollTop(), element.getScrollLeft()], [2020, 110]);
    assert.deepEqual([port.scrollTop, port.scrollLeft], [4040, 220]);
  });

  it("keeps a top command ahead of a pending offset even at the current logical position", (t) => {
    const { element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
    element.setUpdatedSynchronously(false);
    port.scrollTop = 90;
    element.scrollToTop();
    view.updateSync();
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.getScrollTop(), 0);
    assert.equal(port.scrollTop, 0);
  });

  for (const kind of ["type", "reveal", "scrollToTop", "explicit"]) {
    it(`ignores the rest of the preceding wheel after ${kind}`, (t) => {
      const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      element.setUpdatedSynchronously(false);
      view.updateSync();
      beginWheel(view, port, 240);
      port.scrollTop = 70;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.getScrollTop(), 70);
      if (kind === "type") editor.insertText("x");
      if (kind === "reveal") editor.scrollToBufferPosition([500, 2], { mode: "center" });
      if (kind === "scrollToTop") element.scrollToTop();
      if (kind === "explicit") element.setScrollTop(5000);
      // The port can move both before the requested frame and after scrollend.
      port.scrollTop = 90;
      port.dispatchEvent(new Event("scroll"));
      view.updateSync();
      const intended = element.getScrollTop();
      for (const delta of [30, 70, 120]) {
        port.dispatchEvent(new Event("scrollend"));
        port.scrollTop = intended + delta;
        port.dispatchEvent(new Event("scroll"));
        assert.equal(view.getScrollTop(), intended);
        assert.equal(port.scrollTop, intended);
      }
      if (kind === "reveal")
        assert.ok(view.getFirstVisibleRow() <= 500 && view.getLastVisibleRow() >= 500);
      else assert.equal(intended, kind === "explicit" ? 5000 : 0);
      if (kind === "type") assert.ok(editor.getText().startsWith("x"));
    });
  }

  for (const change of [120, -120]) {
    it(`transfers native motion to a renderer wheel of ${change}px exactly once`, (t) => {
      const { view, port, element } = mount(t, { wheelScrollMultiplier: 1 });
      element.setScrollTop(2000);
      const animator = manualFrames(view);
      beginWheel(view, port, 120);
      port.scrollTop = 2035;
      view.applyWheelScroll(0, change, performance.now());
      animator.finish();
      const target = change > 0 ? 2240 : 1915;
      assert.equal(element.getScrollTop(), target);
      port.scrollTop = 2120;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(element.getScrollTop(), target);
      assert.equal(port.scrollTop, target);
    });
  }

  for (const axis of ["X", "Y"]) {
    it(`overrides only axis ${axis} while a wheel is advancing the other axis`, (t) => {
      const { view, port, element, editor } = mount(t, { wheelScrollMultiplier: 0.5 });
      editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
      element.setUpdatedSynchronously(false);
      element.setScrollTop(2000);
      element.setScrollLeft(100);
      view.updateSync();
      const x = axis === "X";
      beginWheel(view, port, x ? 120 : 0, x ? 0 : 120);
      if (x) {
        port.scrollTop += 120;
        element.setScrollLeft(40);
      } else {
        port.scrollLeft += 120;
        element.setScrollTop(1900);
      }
      view.updateSync();
      port.dispatchEvent(new Event("scroll"));
      assert.equal(view.getScrollTop(), x ? 2060 : 1900);
      assert.equal(view.getScrollLeft(), x ? 40 : 160);
    });
  }

  it("protects the new column when a horizontal wheel keeps moving after a reveal", (t) => {
    const { view, port, element, editor } = mount(t, { wheelScrollMultiplier: 1 });
    editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
    element.setScrollLeft(100);
    beginWheel(view, port, 0, 120);
    port.scrollLeft = 120;
    port.dispatchEvent(new Event("scroll"));
    element.setScrollLeft(300);
    view.updateSync();
    port.scrollLeft = 395;
    port.dispatchEvent(new Event("scroll"));
    assert.equal(view.getScrollLeft(), 300);
    assert.equal(port.scrollLeft, 300);
  });

  for (const wrapping of [true, false]) {
    it(`applies the next native delta to the reflowed anchor when wrapping becomes ${wrapping}`, (t) => {
      const { view, port, element, editor } = mount(t, {
        wheelScrollMultiplier: 1,
        softWrapped: !wrapping,
      });
      editor.setText(("0123456789".repeat(13) + "\n").repeat(600));
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      element.setScrollTop(2000);
      element.setUpdatedSynchronously(false);
      view.updateSync();
      const before = element.getScrollTop();
      editor.setSoftWrapped(wrapping);
      // The horizontal scrollbar changes the midpoint. Use the actual buffer
      // anchor captured during the reset with its updated viewport height.
      const anchor = view.pendingReflowScrollAnchor;
      assert.ok(anchor);
      const row = editor.screenPositionForBufferPosition(anchor.bufferPosition).row;
      const expected = view.pixelPositionForRowEdge(row, anchor.rowEdge) - anchor.offset + 65;
      port.scrollTop = before + 65;
      port.dispatchEvent(new Event("scroll"));
      view.updateSync();
      assert.equal(view.pendingReflowScrollAnchor, null);
      assert.equal(view.getScrollTop(), expected);
      assert.equal(port.scrollTop, expected);
    });
  }

  for (const [dx, dy, shiftKey] of [
    [1200, 0, false],
    [1200, 100, false],
    [0, 1200, true],
  ]) {
    it(`does not cap an initial wheel of ${dx}/${dy} at the viewport width`, (t) => {
      const { editor, element, view, port } = mount(t, { wheelScrollMultiplier: 1 });
      editor.setText(("0123456789".repeat(48) + "\n").repeat(400));
      element.setScrollTop(2000);
      view.props.platform = "win32";
      const event = {
        target: port,
        isTrusted: true,
        cancelable: false,
        deltaX: dx,
        deltaY: dy,
        deltaMode: 0,
        shiftKey,
        timeStamp: performance.now(),
      };
      view.didMouseWheel(event, false);
      view.updateSync();
      assert.equal(view.getScrollLeft(), 1200);
      assert.equal(view.getScrollTop(), 2000 + (shiftKey ? 0 : dy));
    });
  }

  for (const horizontal of [false, true]) {
    it(`preserves the independent part of diagonal motion after a ${horizontal ? "horizontal" : "vertical"} write`, (t) => {
      const { view, port, editor, element } = mount(t, { wheelScrollMultiplier: 0.5 });
      editor.setText(("0123456789".repeat(16) + "\n").repeat(400));
      element.setScrollTop(2000);
      element.setScrollLeft(100);
      element.setUpdatedSynchronously(false);
      beginWheel(view, port, 120, 120);
      port.scrollTo({ top: 4060, left: 260, behavior: "instant" });
      if (horizontal) element.setScrollLeft(40);
      else element.setScrollTop(1900);
      view.updateSync();
      port.dispatchEvent(new Event("scroll"));
      assert.deepEqual(
        [element.getScrollTop(), element.getScrollLeft()],
        horizontal ? [2030, 40] : [1900, 130],
      );
      port.scrollTo({ top: 4120, left: 320, behavior: "instant" });
      port.dispatchEvent(new Event("scroll"));
      assert.deepEqual(
        [element.getScrollTop(), element.getScrollLeft()],
        horizontal ? [2060, 40] : [1900, 160],
      );
      assert.deepEqual([port.scrollTop, port.scrollLeft], horizontal ? [4120, 80] : [3800, 320]);
    });
  }

  it("uses a single editor gesture for repeated Alt-wheel input regardless of cancelability", (t) => {
    const { view, port } = mount(t);
    for (const cancelable of [false, true, false]) {
      view.didMouseWheel({
        isTrusted: true,
        target: port,
        cancelable,
        preventDefault() {},
        altKey: true,
        deltaMode: 0,
        deltaY: 100,
        timeStamp: performance.now(),
      });
    }
    view.scrollAnimator.finish();
    assert.equal(view.getScrollTop(), 1200);
    assert.equal(view.nativeScroll.active, false);
    assertRow(view, 61, 20);
  });
});
