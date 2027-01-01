"use strict";

const { beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mount } = require("../../../helpers/native-scroll");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");

function setup(t, cols = 480) {
  const { editor, element: el, view } = mount(t, {}, 180);
  const text = ("X".repeat(cols) + "\n").repeat(180);
  editor.setText(text);
  view.updateSync();
  assert.ok(view.nativeScroll);
  const { clientContainer: port, lineTiles: tiles, contentViewport: viewport } = view.refs;
  const scroll = (top, left = port.scrollLeft) => {
    port.scrollTo({ top, left, behavior: "instant" });
    port.dispatchEvent(new Event("scroll"));
  };
  const end = () => port.dispatchEvent(new Event("scrollend"));
  return { el, view, editor, port, tiles, viewport, scroll, end, text };
}
describe("Painting a wide document while scrolling vertically", () => {
  beforeEach((t) => enableScrollMotion(t));
  for (const side of ["beginning", "middle", "end"]) {
    it("keeps the visible columns and selection at the " + side + " of a wide line", (t) => {
      const { el, view, editor, port, tiles, viewport, scroll, end, text } = setup(t);
      const right = view.getMaxScrollLeft();
      assert.ok(right > view.getScrollContainerClientWidth() * 3);
      const left = side === "beginning" ? 0 : side === "middle" ? Math.floor(right / 2) : right;
      editor.setSelectedBufferRange(
        [
          [0, 40],
          [70, 32],
        ],
        { reversed: true, autoscroll: false },
      );
      el.setScrollLeft(left);
      view.updateSync();
      const initial = tiles.getBoundingClientRect().width;
      const before = editor.getSelectedBufferRange().serialize();
      const track = port.scrollWidth;
      const verify = () => {
        assert.equal(el.getScrollLeft(), left);
        assert.equal(tiles.scrollLeft, 0);
        assert.equal(view.refs.content.scrollLeft, 0);
        assert.equal(tiles.getBoundingClientRect().width, initial);
        assert.equal(port.scrollWidth, track);
        assert.equal(view.getMaxScrollLeft(), right);
        const rect = viewport.getBoundingClientRect();
        const row = view.getFirstVisibleRow() + 5;
        const line = view.lineComponentForRow(row)?.element;
        assert.ok(line?.isConnected, "missing line");
        const bounds = line.getBoundingClientRect();
        for (const clientX of [rect.left + 6, rect.right - 36]) {
          const clientY = bounds.top + 7;
          assert.ok(
            line.contains(document.elementFromPoint(clientX, clientY)),
            "visible line clipped",
          );
          assert.equal(view.screenPositionForMouseEvent({ clientX, clientY }).row, row);
        }
      };
      assert.equal(tiles.style.clipPath, "");
      scroll(800);
      assert.ok(tiles.style.clipPath, "unbounded horizontal paint area during motion");
      verify();
      scroll(2052);
      verify();
      scroll(1020);
      verify();
      end();
      assert.equal(tiles.style.clipPath, "");
      assert.equal(editor.getText(), text);
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), before);
      assert.ok(editor.getLastSelection().isReversed());
    });
  }
  it("clears the temporary limit as soon as motion turns horizontal", (t) => {
    const { view, port, tiles, scroll, end } = setup(t);
    scroll(600);
    assert.ok(tiles.style.clipPath);
    scroll(660, 3200);
    assert.equal(view.getScrollLeft(), 1600);
    assert.equal(port.scrollLeft, 3200);
    assert.equal(tiles.style.clipPath, "");
    end();
    assert.equal(tiles.style.clipPath, "");
  });
  it("releases the paint limit when the editor narrows its text or is hidden", (t) => {
    const { view, editor, tiles, scroll } = setup(t);
    scroll(380);
    assert.ok(tiles.style.clipPath);
    editor.setText("small\n".repeat(180));
    view.updateSync();
    assert.equal(view.getMaxScrollLeft(), 0);
    assert.equal(tiles.style.clipPath, "");
    editor.setText(("width ".repeat(80) + "\n").repeat(180));
    view.updateSync();
    scroll(640);
    assert.ok(tiles.style.clipPath);
    view.didHide();
    assert.equal(tiles.style.clipPath, "");
  });
  it("preserves an existing or replacement inline clip during the whole gesture", (t) => {
    const { tiles, scroll, end, view } = setup(t);
    tiles.style.clipPath = "inset(1px)";
    scroll(120);
    end();
    assert.equal(tiles.style.clipPath, "inset(1px)");
    tiles.style.clipPath = "";
    scroll(240);
    assert.ok(tiles.style.clipPath);
    tiles.style.clipPath = "inset(2px)";
    view.updateSync();
    end();
    assert.equal(tiles.style.clipPath, "inset(2px)");
    view.didHide();
    assert.equal(tiles.style.clipPath, "inset(2px)");
  });
  it("leaves ordinary width text alone on each frame", (t) => {
    const { view, tiles, scroll, end } = setup(t, 54);
    assert.ok(view.getMaxScrollLeft() < view.getScrollContainerClientWidth());
    scroll(100);
    assert.equal(tiles.style.clipPath, "");
    scroll(640);
    assert.equal(tiles.style.clipPath, "");
    end();
    assert.equal(tiles.style.clipPath, "");
  });
});
