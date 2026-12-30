"use strict";

const { beforeEach, describe, it } = require("node:test");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const { conditionPromise } = require("../../../../spec/helpers/async-spec-helpers");

function documents() {
  lumine.config.set("editor.softWrap", false);
  const workspace = lumine.workspace.getElement();
  workspace.style.cssText = "position:fixed;left:0;top:0;width:720px;height:420px";
  globalThis.attachToDOM(workspace);
  const pane = lumine.workspace.getCenter().getActivePane();
  const build = () => {
    const editor = new TextEditor({
      autoWidth: false,
      autoHeight: false,
      softWrapped: false,
      wheelScrollMultiplier: 1,
    });
    editor.setText(Array.from({ length: 600 }, (_, i) => "Line " + i + "x".repeat(120)).join("\n"));
    return editor;
  };
  const editor = build();
  const other = build();
  const show = () => pane.activateItem(editor, { activatePane: true });
  const switchAway = () => pane.activateItem(other, { activatePane: true });
  show();
  const element = editor.getElement();
  const view = element.getComponent();
  const port = view.refs.clientContainer;
  assert.ok(view.nativeScroll);
  return { workspace, editor, element, other, view, port, show, switchAway, build };
}

function pulse(scroll, altKey = false) {
  return scroll.wheelMode({
    isTrusted: true,
    target: scroll.port,
    deltaY: 100,
    deltaMode: 0,
    timeStamp: performance.now(),
    altKey,
  });
}

describe("Native scroll state in background tabs", () => {
  beforeEach((t) => enableScrollMotion(t));

  it("keeps recent text layouts without exposing their contents or stealing focus", async () => {
    const { editor, other, element, view, switchAway, show } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    element.setScrollTop(2000);
    const height = element.clientHeight;
    const line = view.lineComponentForRow(view.getFirstVisibleRow() + 1).element;
    const input = view.getHiddenInput();
    switchAway();
    assert.equal(view.visible, false);
    assert.equal(element.clientHeight, height);
    assert.equal(getComputedStyle(element).contentVisibility, "hidden");
    assert.equal(element.hasAttribute("tabindex"), false);
    assert.equal(line.checkVisibility(), false);
    const focus = document.activeElement;
    assert.ok(other.getElement().contains(focus));
    input.focus();
    element.focus();
    assert.equal(document.activeElement, focus);
    show();
    assert.equal(view.visible, true);
    assert.equal(element.getAttribute("tabindex"), "-1");
    assert.equal(document.activeElement, input);
    assert.ok(line.isConnected && line.checkVisibility());
    assert.equal(element.getScrollTop(), 2000);
    assert.ok(!element.hasAttribute("data-pane-layout-inactive"));

    switchAway();
    const third = new TextEditor({ autoHeight: false });
    third.setText("test\n".repeat(200));
    pane.activateItem(third, { activatePane: true });
    assert.equal(element.clientHeight, height);
    assert.ok(element.hasAttribute("data-pane-layout-inactive"));
    assert.equal(other.getElement().hasAttribute("data-pane-layout-inactive"), true);
    const active = document.activeElement;
    for (const hidden of [element, other.getElement()]) {
      assert.equal(hidden.isVisible(), false);
      assert.equal(hidden.hasAttribute("tabindex"), false);
      HTMLElement.prototype.focus.call(hidden);
      hidden.getComponent().getHiddenInput().focus();
      assert.ok(document.activeElement === active);
    }
    show();
    await conditionPromise(() => view.visible, "revive recent layout");
    assert.ok(line.isConnected && line.checkVisibility());
    assert.equal(element.getScrollTop(), 2000);
    assert.equal(document.activeElement, input);
  });

  it("preserves interactive host overrides without letting a retained editor take focus", () => {
    const { element, view, switchAway, show } = documents();
    const check = () => {
      const active = document.activeElement;
      assert.equal(getComputedStyle(element).interactivity, "inert");
      element.focus();
      view.getHiddenInput().focus();
      assert.ok(document.activeElement === active);
    };
    element.tabIndex = 0;
    switchAway();
    check();
    show();
    assert.equal(element.tabIndex, 0);
    element.tabIndex = -1;
    switchAway();
    element.tabIndex = 3;
    check();
    show();
    assert.equal(element.tabIndex, 3);
    element.tabIndex = -1;
    element.setAttribute("role", "textbox");
    switchAway();
    check();
    show();
    assert.equal(element.getAttribute("tabindex"), "-1");
    assert.equal(element.getAttribute("role"), "textbox");
  });

  it("evicts older layouts without forgetting their scroll or focus target", async () => {
    const { editor, element, view, show, switchAway, build } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const input = view.getHiddenInput();
    element.setScrollTop(2000);
    switchAway();
    for (let i = 0; i < 10; i++) pane.activateItem(build(), { activatePane: true });
    const retained = pane
      .getElement()
      .querySelectorAll("lumine-text-editor[data-pane-layout-inactive]");
    assert.equal(retained.length, 1);
    assert.equal(element.clientHeight, 0);
    assert.equal(element.getAttribute("tabindex"), "-1");
    assert.ok(!element.hasAttribute("data-pane-layout-inactive"));
    show();
    await conditionPromise(() => view.visible, "revive evicted layout");
    assert.equal(element.getScrollTop(), 2000);
    assert.ok(document.activeElement === input);
  });

  it("keeps surviving gutter tiles mounted when a bottom panel shortens an evicted tab", async (t) => {
    const { editor, element, view, port, show, switchAway, build } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const field = document.createElement("input");
    field.style.cssText = "display:block;height:110px";
    const panel = lumine.workspace.addBottomPanel({ item: field, visible: false });
    t.after(() => panel.destroy());

    // Populate both margins in one distant jump so the retired leading
    // tiles precede the surviving ones in the gutter's DOM order.
    element.setUpdatedSynchronously(false);
    element.setScrollTop(4000);
    element.setScrollLeft(40);
    view.nativeScroll.resizeReserve(8);
    view.updateSync();
    const height = port.clientHeight;
    const first = view.getFirstVisibleRow();
    const edited = first + 2;
    const start = view.mountedTileStartRow;
    const gutter = view.refs.gutterContainer.refs.lineNumberGutter;
    const original = new Map(
      Array.from(gutter.tilesById.values(), (tile) => [tile.startRow, tile.element]),
    );
    assert.ok(height > 110 && start > 0);
    assert.equal(view.nativeScroll.extra, 8);

    switchAway();
    for (let i = 0; i < 10; i++) pane.activateItem(build(), { activatePane: true });
    assert.equal(element.clientHeight, 0);
    editor.getBuffer().setTextInRange(
      [
        [edited, 0],
        [edited, 4],
      ],
      "Edit",
    );
    panel.show();
    field.focus();
    assert.ok(document.activeElement === field, "The bottom panel should own focus before reveal");

    // Final parent and identity alone cannot detect an insertBefore move.
    const removed = new Set();
    const focusStates = [];
    const layouts = element.onDidLayoutVisibleLines(() => {
      focusStates.push(element.classList.contains("is-focused"));
    });
    t.after(() => layouts.dispose());
    const observer = new MutationObserver((records) => {
      for (const record of records) for (const node of record.removedNodes) removed.add(node);
    });
    observer.observe(gutter.element, { childList: true });
    t.after(() => observer.disconnect());
    assert.ok(element.classList.contains("is-focused"), "The covered editor kept its focus class");
    show();
    assert.equal(port.style.contentVisibility, "");
    assert.ok(
      focusStates.length > 0 && focusStates.every(Boolean),
      "Focus styling blinked during reveal",
    );
    assert.equal(view.nativeScroll.extra, 1);
    assert.equal(view.mountedTileStartRow, view.tileStartRowForRow(first) - view.getRowsPerTile());
    assert.ok(view.mountedTileStartRow > start, "The leading gutter tiles must retire");
    // The idle timer can grow the reserve again before a slow second frame.
    const survivors = Array.from(gutter.tilesById.values());

    for (const frame of ["first", "second"]) {
      await new Promise(requestAnimationFrame);
      assert.ok(port.clientHeight > 0 && port.clientHeight < height, frame + " viewport");
      assert.ok(document.activeElement === view.getHiddenInput(), frame + " editor focus");
      assert.equal(element.getScrollTop(), 4000, frame);
      assert.equal(element.getScrollLeft(), 40, frame);
      assert.equal(view.getFirstVisibleRow(), first, frame);
      assert.ok(removed.has(original.get(start)), frame + " retired leading tile");
      for (const tile of survivors) {
        const previous = original.get(tile.startRow);
        assert.ok(
          tile.element === previous && previous.isConnected && !removed.has(previous),
          frame + " tile " + tile.startRow,
        );
      }
      const origin = port.getBoundingClientRect().top;
      for (const row of [first, edited, view.getLastVisibleRow()]) {
        const line = element.querySelector(`.line[data-screen-row="${row}"]`);
        const number = element.querySelector(`.line-number[data-screen-row="${row}"]`);
        assert.equal(line.textContent, editor.lineTextForBufferRow(row), frame);
        assert.equal(number.textContent.trim(), String(row + 1), frame);
        assert.ok(
          number.parentElement === original.get(view.tileStartRowForRow(row)),
          frame + " gutter parent",
        );
        const expected = origin + row * view.getLineHeight() - 4000;
        for (const node of [line, number])
          assert.ok(
            Math.abs(node.getBoundingClientRect().top - expected) <= 1,
            frame + " row " + row,
          );
      }
    }
  });

  it("restores the wheel reserve on the first scroll after a cold reveal", async () => {
    const { editor, element, view, port, show, switchAway, build } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    element.setScrollTop(2000);
    switchAway();
    for (let i = 0; i < 10; i++) pane.activateItem(build(), { activatePane: true });
    assert.equal(element.clientHeight, 0);
    show();
    const scroll = view.nativeScroll;
    assert.equal(scroll.extra, 1);
    const initial = port.scrollTop;
    for (const delta of [80, -40, 0]) {
      port.scrollTop = initial + delta;
      scroll.onScroll();
      assert.ok(scroll.extra >= 3, "the native gesture needs its normal margin");
      assert.equal(element.getScrollTop(), 2000 + delta);
      for (const row of [view.getFirstVisibleRow(), view.getLastVisibleRow()]) {
        const line = view.lineComponentForRow(row);
        assert.ok(line.element.isConnected, "scroll exposed a missing line");
        assert.equal(line.element.textContent, editor.lineTextForBufferRow(row));
      }
    }
    scroll.onEnd();
    await conditionPromise(() => scroll.extra === 8, "restore focused reserve at idle");
    assert.equal(element.getScrollTop(), 2000);
    assert.ok(document.activeElement === view.getHiddenInput(), "scroll stole editor focus");
  });

  it("releases the evicted view before paint while the search field keeps focus", async (t) => {
    const { editor, element, view, port, switchAway, build } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const field = document.createElement("input");
    globalThis.attachToDOM(field);
    t.after(() => field.remove());
    element.setScrollTop(2000);
    switchAway();
    for (let i = 0; i < 10; i++) pane.activateItem(build(), { activatePane: true });
    assert.equal(element.clientHeight, 0);
    field.focus();
    pane.activateItem(editor, { activatePane: false });
    await globalThis.flushMicrotasks();
    assert.equal(port.style.contentVisibility, "");
    await waitForFrames(() => view.visible, {
      description: "the evicted document to return without focus",
    });
    assert.ok(document.activeElement === field, "Search lost focus on a background reveal");
    assert.equal(element.getScrollTop(), 2000);
    const line = view.lineComponentForRow(view.getFirstVisibleRow()).element;
    assert.ok(line.checkVisibility(), "The restored document must have visible text");
    assert.equal(element.classList.contains("is-focused"), false);
  });

  it("respects a new focus owner during the first layout of an evicted tab", (t) => {
    const { element, view, port, show, switchAway, build } = documents();
    const pane = lumine.workspace.getCenter().getActivePane();
    const field = document.createElement("input");
    globalThis.attachToDOM(field);
    t.after(() => field.remove());
    element.setUpdatedSynchronously(false);
    switchAway();
    for (let i = 0; i < 10; i++) pane.activateItem(build(), { activatePane: true });
    assert.equal(element.clientHeight, 0);
    const subscription = element.onDidChangeVisibility((visible) => {
      if (visible) field.focus();
    });
    t.after(() => subscription.dispose());
    show();
    assert.ok(document.activeElement === field, "Visibility listener must keep focus");
    assert.equal(view.focused, false);
    assert.equal(element.classList.contains("is-focused"), false);
    assert.equal(port.style.contentVisibility, "");
    subscription.dispose();
    element.focus();
    assert.ok(document.activeElement === view.getHiddenInput(), "Editing should resume");
  });

  it("adapts to a smaller working set after a one-way tour", () => {
    const { editor, build } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const active = (item) => pane.activateItem(item, { activatePane: true });
    const held = () =>
      Array.from(
        pane.getElement().querySelectorAll("lumine-text-editor[data-pane-layout-inactive]"),
      );
    const items = Array.from({ length: 12 }, build);
    for (const item of items) active(item);
    assert.equal(held().length, 1);
    const recent = items.slice(-3);
    for (let i = 0; i < 3; i++) for (const item of recent) active(item);
    assert.equal(held().length, 2);
    for (const item of recent.slice(0, -1)) assert.ok(held().includes(item.getElement()));
    for (let i = 0; i < 10; i++) active(recent[1 + (i % 2)]);
    assert.equal(held().length, 1);
    assert.ok(held()[0] === recent[1].getElement());
    assert.equal(recent[0].getElement().clientHeight, 0);
  });

  it("keeps only the direct return when a single editor exceeds the text allowance", () => {
    const { editor, element, switchAway, show } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    switchAway();
    const dense = new TextEditor({
      autoWidth: false,
      autoHeight: false,
      softWrapped: false,
      unwrappedLineLengthLimit: 8192,
    });
    dense.setText(("x".repeat(4096) + "\n").repeat(140));
    pane.activateItem(dense, { activatePane: true });
    const target = dense.getElement();
    assert.ok(target.getComponent().nativeScroll);
    assert.ok(
      target
        .getComponent()
        .renderedScreenLines.reduce((sum, line) => sum + line.lineText.length, 0) > 65536,
    );
    show();
    const retained = pane
      .getElement()
      .querySelectorAll("lumine-text-editor[data-pane-layout-inactive]");
    assert.equal(retained.length, 1);
    assert.ok(retained[0] === target);
    assert.equal(element.isVisible(), true);
  });

  it("ignores an old hidden intersection after reactivation and still hides offscreen", async (t) => {
    const NativeObserver = window.IntersectionObserver;
    const callbacks = new WeakMap();
    t.mock.method(window, "IntersectionObserver", function (callback, options) {
      const observer = new NativeObserver(callback, options);
      callbacks.set(observer, callback);
      return observer;
    });
    const { workspace, editor, other, element, view } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const button = document.createElement("button");
    globalThis.attachToDOM(button);
    button.focus();
    const activate = (item) => pane.activateItem(item, { activatePane: false });
    activate(other);
    assert.ok(element.hasAttribute("data-pane-layout-inactive"));
    assert.equal(view.visible, false);
    const previous = view.intersectionObserver;
    activate(editor);
    await waitForFrames(() => view.visible, { description: "the retained editor to return" });

    // A clipped intersection from the covered frame can arrive after the
    // resize callback has already restored the correct rows.
    callbacks.get(previous)(
      [{ target: element, intersectionRect: { width: 0, height: 0 } }],
      previous,
    );
    assert.equal(view.visible, true);
    assert.ok(document.activeElement === button);

    workspace.style.top = window.innerHeight + 20 + "px";
    await waitForFrames(() => !view.visible, {
      description: "the active editor to leave the viewport",
    });
    activate(other);
    activate(editor);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(view.visible, false);
    workspace.style.top = "0px";
    await waitForFrames(() => view.visible, {
      description: "the active editor to reenter the viewport",
    });
    assert.ok(document.activeElement === button);
  });

  it("resumes a tab restored before the visibility observers see it leave", async (t) => {
    const { editor, other, view, element } = documents();
    const pane = lumine.workspace.paneForItem(editor);
    const button = document.createElement("button");
    globalThis.attachToDOM(button);
    t.after(() => button.remove());
    const frame = () => new Promise(requestAnimationFrame);
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    button.focus();
    for (let i = 0; i < 4; i++) await frame();
    assert.ok(document.activeElement === button);
    const row = view.getFirstVisibleRow() + 1;
    editor.getBuffer().setTextInRange(
      [
        [row, 0],
        [row, 4],
      ],
      "Edit",
    );
    pane.activateItem(other, { activatePane: false });
    view.updateSync({ useScheduler: true });
    assert.equal(view.visible, false);
    const layouts = [];
    const subscription = element.onDidLayoutVisibleLines(() => {
      const line = view.lineComponentForRow(row)?.element;
      const number = element.querySelector(`.line-number[data-screen-row="${row}"]`);
      layouts.push({
        text: line?.textContent,
        offset: line?.getBoundingClientRect().top - number?.getBoundingClientRect().top,
      });
    });
    t.after(() => subscription.dispose());
    pane.activateItem(editor, { activatePane: false });
    for (let i = 0; i < 3; i++) await frame();
    assert.ok(document.activeElement === button);
    assert.equal(view.visible, true);
    assert.ok(view.nativeScroll);
    assert.equal(element.getScrollTop(), 2000);
    assert.ok(layouts.length > 0);
    assert.equal(layouts[0].text, editor.lineTextForBufferRow(row));
    assert.ok(Math.abs(layouts[0].offset) < 1);
    assert.equal(
      view.lineComponentForRow(row).element.textContent,
      editor.lineTextForBufferRow(row),
    );
  });

  it("retires a hidden tab before a queued update measures its token styles", async (t) => {
    const { editor, element, view, switchAway, show } = documents();
    element.setScrollTop(2000);
    element.setUpdatedSynchronously(false);
    const row = view.getFirstVisibleRow() + 1;
    const update = view.getNextUpdatePromise();
    editor.getBuffer().setTextInRange(
      [
        [row, 0],
        [row, 4],
      ],
      "Edit",
    );
    switchAway();
    assert.equal(view.isHiddenPaneItem(), true);
    const measure = t.mock.method(view, "measureContentDuringUpdateSync");
    // The queued document write can precede the intersection notification.
    view.updateSync({ useScheduler: true });
    await update;
    assert.equal(measure.mock.callCount(), 0);
    assert.equal(view.visible, false);
    assert.ok(!view.nativeScroll);
    show();
    assert.equal(view.visible, true);
    assert.equal(element.getScrollTop(), 2000);
    const text = view.lineComponentForRow(row).element.textContent;
    assert.equal(text, editor.lineTextForBufferRow(row));
    assert.ok(text.startsWith("Edit "));
  });

  it("keeps a resting scrollport intact until the retained tab returns", async (t) => {
    const { editor, element, view, port, show, switchAway } = documents();
    editor.setCursorBufferPosition([120, 25]);
    const top = Math.round(115 * view.getLineHeight());
    element.setScrollTop(top);
    element.setScrollLeft(40);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    assert.ok(element.classList.contains("is-focused"));
    const { bands } = view.nativeScroll;
    const styles = () => bands.map((band) => [band.style.height, band.style.transform]);
    const before = styles();
    const changes = new MutationObserver(() => {});
    t.after(() => changes.disconnect());
    changes.observe(port, { attributes: true, attributeFilter: ["class"] });
    switchAway();
    assert.ok(!view.nativeScroll);
    assert.deepEqual(styles(), before);
    assert.equal(port.style.overflow, "auto");
    assert.ok(port.classList.contains("editor-native-scroll"));
    show();
    assert.equal(changes.takeRecords().length, 0);
    assert.ok(view.nativeScroll);
    assert.equal(port.scrollTop, top);
    assert.equal(port.scrollLeft, 40);
    for (let frame = 1; frame <= 2; frame++) {
      await new Promise(requestAnimationFrame);
      const row = editor.getCursorScreenPosition().row;
      const line = view.lineComponentForRow(row).element.getBoundingClientRect();
      assert.ok(row >= view.getFirstVisibleRow() && row <= view.getLastVisibleRow());
      const caret = element.querySelector(".cursor").getBoundingClientRect();
      const number = element.querySelector('.line-number[data-screen-row="' + row + '"]');
      assert.ok(Math.abs(line.top - caret.top) <= 1, "caret on frame " + frame);
      assert.ok(
        Math.abs(line.top - number.getBoundingClientRect().top) <= 1,
        "gutter on frame " + frame,
      );
      assert.ok(element.contains(document.activeElement), "focus on frame " + frame);
      assert.equal(element.getScrollTop(), top);
      assert.equal(element.getScrollLeft(), 40);
    }
  });

  it("shows a solid cursor and reserves rows without requesting a second focus render", (t) => {
    const { editor, element, view, show, switchAway } = documents();
    editor.setCursorBufferPosition([120, 25]);
    const top = Math.round(115 * view.getLineHeight());
    element.setScrollTop(top);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    switchAway();
    const update = t.mock.method(view, "updateSyncBeforeMeasuringContent");
    show();
    assert.ok(view.focused && !view.cursorsBlinking);
    assert.ok(element.querySelector(".cursors:not(.is-blinking):not(.blink-off)"));
    assert.ok(view.nativeScroll.reserveTimer != null, "prepare additional rows after focus");
    assert.ok(element.classList.contains("is-focused"));
    assert.ok(document.activeElement === view.getHiddenInput(), "restore input focus");
    assert.equal(update.mock.callCount(), 1);
    assert.equal(view.updateScheduled, false);
  });

  it("keeps an edit requested by the first layout callback on focus", async (t) => {
    const { editor, element, view, show, switchAway } = documents();
    editor.setCursorBufferPosition([120, 25]);
    const top = Math.round(115 * view.getLineHeight());
    element.setScrollTop(top);
    element.setUpdatedSynchronously(false);
    view.updateSync();
    switchAway();
    const subscription = element.onDidLayoutVisibleLines(() => {
      subscription.dispose();
      editor.getBuffer().setTextInRange(
        [
          [120, 0],
          [120, 4],
        ],
        "Edit",
      );
    });
    t.after(() => subscription.dispose());
    show();
    await waitForFrames(
      () => view.lineComponentForRow(120)?.element.textContent.startsWith("Edit "),
      {
        description: "an edit requested while restoring the first visible layout",
      },
    );
    assert.ok(document.activeElement === view.getHiddenInput(), "keep editor focus after the edit");
  });

  it("reuses just the wrappers and releases the active gesture, timer and layers", (t) => {
    const { workspace, editor, element, view, port, show, switchAway, other } = documents();
    const layer = document.createElement("div");
    globalThis.attachToDOM(layer);
    const binding = element.bindVerticalScrollLayer(layer);
    t.after(() => binding.dispose());
    const previous = view.nativeScroll;
    const { track, clip, bands } = previous;
    const ended = t.mock.fn();
    const subscription = element.onDidEndScrollAnimation(ended);
    t.after(() => subscription.dispose());
    element.setScrollTop(2000);
    assert.equal(pulse(previous), "native");
    port.scrollTop = 2650;
    port.scrollLeft = 32;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(previous.active);
    assert.ok(previous.horizontalMotion);
    const top = element.getScrollTop();
    const left = element.getScrollLeft();
    const width = port.clientWidth;
    const row = view.getFirstVisibleRow() + 1;
    const timer = previous.reserveTimer;
    assert.ok(timer != null);
    const clear = t.mock.method(window, "clearTimeout");
    switchAway();
    // Deliver the hidden state before the next browser scrollend.
    view.didHide();
    assert.equal(ended.mock.callCount(), 1);
    assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer));
    assert.ok(!view.nativeScroll);
    assert.equal(previous.layers.size, 0);
    assert.equal(previous.recentTiles.size, 0);
    assert.ok(!previous.horizontalMotion);
    assert.equal(layer.getAnimations().length, 0);
    assert.equal(layer.style.transform, "");
    assert.equal(layer.style.height, "");
    assert.ok(track.isConnected);
    assert.equal(pulse(other.getElement().getComponent().nativeScroll), "native");
    binding.dispose();

    workspace.style.width = "530px";
    editor.getBuffer().setTextInRange(
      [
        [row, 0],
        [row, 4],
      ],
      "Edit",
    );
    editor.update({ wheelScrollMultiplier: 0.5 });
    show();
    const current = view.nativeScroll;
    assert.ok(current !== previous);
    assert.ok(current.track === track && current.clip === clip);
    assert.ok(current.bands.every((band, i) => band === bands[i]));
    assert.equal(current.layers.has(layer), false);
    assert.ok(port.clientWidth < width);
    assert.equal(element.getScrollTop(), top);
    assert.equal(element.getScrollLeft(), left);
    assert.ok(Math.abs(port.scrollTop - 2 * top) <= 1);
    assert.ok(Math.abs(port.scrollLeft - 2 * left) <= 1);
    const line = element.querySelector('.line[data-screen-row="' + row + '"]');
    assert.equal(line.textContent, editor.lineTextForBufferRow(row));
    assert.ok(line.textContent.startsWith("Edit "));
    const gutter = element.querySelector('.line-number[data-screen-row="' + row + '"]');
    assert.ok(Math.abs(line.getBoundingClientRect().top - gutter.getBoundingClientRect().top) <= 1);
    assert.ok(element.contains(document.activeElement));
  });

  it("does not rearm scrolling when an end observer refreshes the hidden editor", (t) => {
    const { view, port, element, switchAway } = documents();
    port.scrollTop = 500;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(view.nativeScroll.active);
    const refresh = t.mock.fn(() => view.updateSync());
    const subscription = element.onDidEndScrollAnimation(refresh);
    t.after(() => subscription.dispose());
    switchAway();
    view.didHide();
    assert.equal(refresh.mock.callCount(), 1);
    assert.ok(!view.nativeScroll);
    assert.equal(element.isVisible(), false);
  });

  for (const hidden of ["tab", "workspace"]) {
    it(`honors a reset on both axes while the ${hidden} is hidden`, () => {
      const { workspace, view, port, element, switchAway, show } = documents();
      element.setScrollTop(2000);
      element.setScrollLeft(40);
      assert.ok(port.scrollTop > 0 && port.scrollLeft > 0);
      if (hidden === "tab") switchAway();
      else workspace.style.display = "none";
      view.didHide();
      element.setScrollTop(0);
      element.setScrollLeft(0);
      if (hidden === "tab") show();
      else {
        workspace.style.display = "";
        view.didShow();
      }
      port.dispatchEvent(new Event("scroll"));
      assert.equal(port.scrollTop, 0);
      assert.equal(port.scrollLeft, 0);
      assert.equal(element.getScrollTop(), 0);
      assert.equal(element.getScrollLeft(), 0);
      assert.ok(!view.nativeScroll.active);
    });
  }

  it("drops the retained wrappers when a background tab no longer qualifies", (t) => {
    const { editor, element, view, port, switchAway, show } = documents();
    element.setScrollTop(2000);
    const { track } = view.nativeScroll;
    assert.equal(pulse(view.nativeScroll, true), "editor");
    const timer = view.nativeScroll.wheelTimer;
    assert.ok(timer != null);
    const clear = t.mock.method(window, "clearTimeout");
    switchAway();
    view.didHide();
    assert.ok(clear.mock.calls.some((call) => call.arguments[0] === timer));
    assert.ok(track.isConnected);
    editor.update({ nativeScrolling: false });
    show();
    assert.ok(!view.nativeScroll);
    assert.equal(port.querySelector(".editor-scroll-track"), null);
    assert.equal(port.style.overflow, "clip");
    assert.equal(element.getScrollTop(), 2000);
    editor.update({ nativeScrolling: true });
    view.updateSync();
    assert.ok(view.nativeScroll.track !== track);
    assert.equal(port.querySelectorAll(".editor-scroll-track").length, 1);
    assert.equal(element.getScrollTop(), 2000);
    switchAway();
    view.didHide();
    editor.setText("short");
    show();
    assert.equal(element.getScrollTop(), 0);
    assert.equal(port.querySelector(".editor-scroll-track"), null);
  });

  it("retires the hidden frame before moving a document to a different window", async (t) => {
    const { editor, element, view, port, switchAway } = documents();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    t.after(() => lumine.workspace.discardEditorWindows());
    enableScrollMotion(t, extra.getDOMWindow());
    const targetPane = extra.getEditorContainer().getActivePane();
    element.setScrollTop(2000);
    const { track } = view.nativeScroll;
    switchAway();
    await conditionPromise(() => !view.visible, "hide source tab");
    assert.ok(track.isConnected);
    await lumine.workspace.movePaneItem(editor, { targetPane });
    assert.ok(!track.isConnected);
    assert.ok(element.ownerDocument === extra.getDocument());
    await conditionPromise(() => view.nativeScroll, "resume destination tab");
    assert.ok(view.nativeScroll.window === extra.getDOMWindow());
    assert.equal(port.querySelectorAll(".editor-scroll-track").length, 1);
    assert.equal(element.getScrollTop(), 2000);
    assert.equal(pulse(view.nativeScroll), "native");
  });
});
