"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");

const frame = () => new Promise(requestAnimationFrame);
const lines = (text) => Array(150).fill(text).join("\n");

function mount(t, options = {}, text = lines("a".repeat(75))) {
  require("../../../../spec/helpers/enable-scroll-motion")(t);
  const editor = new TextEditor({
    autoHeight: false,
    autoWidth: false,
    softWrapped: false,
    scrollPastEnd: false,
    wheelScrollMultiplier: 0.5,
    ...options,
  });
  editor.setText(text);
  const element = editor.getElement();
  element.style.cssText = "width:550px;height:360px;line-height:20px;font-size:16px";
  const host = document.createElement("div");
  host.className = "item-views";
  host.append(element);
  attachToDOM(host);
  t.after(() => {
    editor.destroy();
    host.remove();
  });
  element.setUpdatedSynchronously(true);
  const view = element.getComponent();
  view.updateSync();
  const port = view.refs.clientContainer;
  const estimate = view.getMaxScrollLeft();
  assert.ok(estimate > 30);
  if (view.nativeScroll) {
    port.scrollLeft = port.scrollWidth;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
  } else element.setScrollLeft(estimate);
  // A windowed line measures its final glyphs only after the pan. Its
  // initial character-width estimate can differ from that measured extent.
  const maximum = view.getMaxScrollLeft();
  assert.ok(maximum > 30);
  assert.equal(element.getScrollLeft(), maximum);
  return { editor, element, view, maximum };
}

function checkBounds(view) {
  const { clientContainer: port, horizontalScrollbar, contentViewport } = view.refs;
  const maximum = view.getMaxScrollLeft();
  assert.equal(view.getScrollLeft(), maximum);
  assert.ok(Math.abs(view.renderedScrollLeft - maximum) <= 1);
  if (view.nativeScroll)
    assert.ok(
      Math.abs(port.scrollLeft - maximum / view.props.model.getWheelScrollMultiplier()) <= 1,
    );
  const rail = horizontalScrollbar.scrollbar;
  assert.equal(rail.element.classList.contains("is-scrollable"), maximum > 0);
  assert.ok(Math.abs(rail.metrics.position - maximum) <= 1);
  const viewport = contentViewport.getBoundingClientRect();
  const component = view.lineComponentForRow(view.getFirstVisibleRow());
  const node = maximum ? component.textNodes.at(-1) : component.textNodes[0];
  const glyph = document.createRange();
  const index = maximum ? node.length - 1 : 0;
  glyph.setStart(node, index);
  glyph.setEnd(node, index + 1);
  const rect = glyph.getBoundingClientRect();
  assert.ok(
    rect.width > 0 && rect.left >= viewport.left - 1 && rect.right <= viewport.right + 1,
    "glyph " + rect.left + ".." + rect.right + " outside " + viewport.left + ".." + viewport.right,
  );
  if (!maximum) assert.ok(Math.abs(rect.left - viewport.left) <= 1);
  else {
    const thumb = rail.thumb.getBoundingClientRect();
    const track = rail.element.getBoundingClientRect();
    assert.ok(Math.abs(thumb.right - track.right) <= 1);
  }
}

describe("Horizontal scroll bounds after layout changes", () => {
  for (const nativeScrolling of [true, false]) {
    const mode = nativeScrolling ? "native" : "renderer";
    for (const action of [
      "widening the viewport",
      "shortening lines",
      "remeasuring a smaller font",
    ]) {
      it(
        "reveals the first character after " + action + " with " + mode + " scrolling",
        async (t) => {
          const { editor, element, view } = mount(t, { nativeScrolling });
          assert.equal(Boolean(view.nativeScroll), nativeScrolling);
          const changes = [];
          const subscription = element.onDidChangeScrollLeft((value) => changes.push(value));
          t.after(() => subscription.dispose());
          if (action === "widening the viewport") {
            element.style.width = "1300px";
            view.didResize();
          } else if (action === "shortening lines") {
            editor.getBuffer().setText(lines("short"));
          } else {
            element.style.fontSize = "7px";
            view.didUpdateStyles();
          }
          assert.equal(view.getMaxScrollLeft(), 0);
          checkBounds(view);
          assert.equal(changes.at(-1), 0);
          await frame();
          await frame();
          checkBounds(view);
        },
      );
    }
    for (const softWrapped of [true, false]) {
      it(
        "keeps the right edge visible when " +
          (softWrapped ? "fixed-column wrapped" : "unwrapped") +
          " text still overflows with " +
          mode +
          " scrolling",
        (t) => {
          const { element, view, maximum } = mount(t, {
            nativeScrolling,
            softWrapped,
            softWrapMinColumn: 75,
            softWrapMaxColumn: 75,
          });
          element.style.width = 550 + Math.floor(maximum / 2) + "px";
          view.didResize();
          assert.ok(view.getMaxScrollLeft() > 0 && view.getMaxScrollLeft() < maximum);
          checkBounds(view);
          element.setScrollLeft(3.125);
          element.style.width = "555px";
          view.didResize();
          assert.equal(view.getScrollLeft(), 3.125);
        },
      );
    }
  }

  it("uses the reduced extent on the first scheduled layout during a native pan", async (t) => {
    const { editor, element, view } = mount(
      t,
      { wheelScrollMultiplier: 1 },
      lines("a".repeat(180)),
    );
    const { port } = view.nativeScroll;
    port.scrollLeft -= 10;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(view.nativeScroll.active);
    element.setUpdatedSynchronously(false);
    const layout = view.getNextUpdatePromise();
    editor.getBuffer().setText(lines("a".repeat(80)));
    await layout;
    assert.ok(view.getMaxScrollLeft() > 0);
    checkBounds(view);
    await frame();
    await frame();
    checkBounds(view);
  });

  it("repositions a bounded long-line window after shortening and removing horizontal overflow", (t) => {
    const { view, editor } = mount(
      t,
      { unwrappedLineLengthLimit: Infinity },
      "a".repeat(120000) + "\n" + "short\n".repeat(150),
    );
    assert.ok(view.renderOriginLeft > 0);
    assert.ok(view.renderedScreenLineForRow(0).startScreenColumn > 0);
    checkBounds(view);
    editor.getBuffer().setTextInRange(
      [
        [0, 24000],
        [0, 120000],
      ],
      "",
    );
    assert.ok(view.getMaxScrollLeft() > 0);
    assert.equal(view.renderOriginLeft, 0);
    assert.ok(view.renderedScreenLineForRow(0).lineText.length <= 5000);
    checkBounds(view);
    editor.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 24000],
      ],
      "short",
    );
    assert.equal(view.getMaxScrollLeft(), 0);
    checkBounds(view);
  });

  it("resets the offset during offscreen sizing before revealing a wrapped example", (t) => {
    const { editor, view } = mount(
      t,
      { autoHeight: true, softWrapMinColumn: 0, softWrapMaxColumn: 0 },
      "a".repeat(150) + "\nshort",
    );
    view.didHide();
    editor.setReadOnly(true);
    editor.setSoftWrapped(true);
    assert.ok(!view.visible && view.canMeasureOffscreenAutoHeight());
    assert.equal(view.getMaxScrollLeft(), 0);
    assert.equal(view.getScrollLeft(), 0);
    assert.equal(view.renderedScrollLeft, 0);
    view.didShow();
    checkBounds(view);
  });

  it("drops the offset without forcing a deferred width when wrapping fits", (t) => {
    const { editor, view } = mount(
      t,
      { autoHeight: true, softWrapMinColumn: 0, softWrapMaxColumn: 0 },
      "a".repeat(150) + "\nshort",
    );
    editor.setReadOnly(true);
    editor.setSoftWrapped(true);
    assert.equal(view.softWrapFitsViewport(), true);
    assert.ok(view.deferredWidthLine);
    checkBounds(view);
    assert.ok(view.deferredWidthLine);
    assert.ok(view.getLongestLineWidth() > 0);
    assert.equal(view.deferredWidthLine, null);
  });
});
