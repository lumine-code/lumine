"use strict";

const { beforeEach, describe, it } = require("node:test");
const enableScrollMotion = require("../../../../spec/helpers/enable-scroll-motion");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");
const { mount, replacementEditor } = require("../../../helpers/native-scroll");

describe("Viewport position when replacing an editor model", () => {
  beforeEach((t) => enableScrollMotion(t));

  for (const restore of ["origin", "saved", "anchor", "redirect"]) {
    it("uses the incoming document position on an idle model switch with " + restore, (t) => {
      const { element, view, editor, port } = mount(t);
      const text = "width ".repeat(42);
      editor.setText((text + "\n").repeat(260));
      element.setScrollTop(2600);
      element.setScrollLeft(425);
      view.updateSync();
      assert.equal(element.getScrollTop(), 2600);
      assert.equal(element.getScrollLeft(), 425);
      element.setModel(editor);
      view.updateSync();
      assert.equal(element.getScrollTop(), 2600, "a no-op switch reset the current document");
      assert.equal(element.getScrollLeft(), 425);
      const next = new TextEditor({
        autoHeight: false,
        autoWidth: false,
        softWrapped: false,
        scrollPastEnd: false,
        initialScrollTopRow: restore === "origin" ? undefined : 73,
        initialScrollLeftColumn: restore === "origin" ? undefined : 14,
        initialScrollAnchor:
          restore === "anchor" ? { type: "row", bufferPosition: [61, 1], offset: 55 } : undefined,
        buffer: new TextBuffer({ text: ("next " + text + "\n").repeat(220) }),
      });
      t.after(() => next.destroy());
      assert.ok(next.getLineCount() > 200);
      if (restore === "redirect") {
        const handler = () => {
          element.setScrollTop(800);
          element.setScrollLeft(50);
        };
        const disposable = element.emitter.on("did-change-model", handler);
        t.after(() => disposable.dispose());
      }
      element.setModel(next);
      view.updateSync();
      assert.ok(element.getModel() === next);
      const top =
        restore === "origin"
          ? 0
          : restore === "redirect"
            ? 800
            : restore === "anchor"
              ? view.pixelPositionBeforeBlocksForRow(61) - 55
              : view.pixelPositionBeforeBlocksForRow(73);
      const left =
        restore === "origin" ? 0 : restore === "redirect" ? 50 : 14 * view.getBaseCharacterWidth();
      assert.equal(element.getScrollTop(), top, "the old top offset won");
      assert.ok(
        Math.abs(element.getScrollLeft() - left) < 0.01,
        "the old column won: " + element.getScrollLeft() + " instead of " + left,
      );
      assert.ok(
        view.lineComponentForRow(view.getFirstVisibleRow())?.element?.isConnected,
        "first row missing",
      );
      assert.ok(
        view.lineComponentForRow(view.getLastVisibleRow())?.element?.isConnected,
        "last row missing",
      );
      assert.equal(view.renderedScrollTop, view.pixelScrollTop());
      assert.equal(view.renderedScrollLeft, view.pixelScrollLeft());
      port.dispatchEvent(new Event("scroll"));
      port.dispatchEvent(new Event("scrollend"));
      view.updateSync();
      assert.equal(element.getScrollTop(), top);
      assert.ok(Math.abs(element.getScrollLeft() - left) < 0.01);
    });
  }

  it("keeps the newest binding if retiring visibility replaces the model", (t) => {
    const { element, view, editor } = mount(t);
    const later = replacementEditor(t),
      abandoned = replacementEditor(t);
    const initial = editor.setVisible.bind(editor);
    let once = true;
    t.mock.method(editor, "setVisible", (visible) => {
      initial(visible);
      if (once && !visible) {
        once = false;
        element.setModel(later);
        element.setScrollTop(125);
      }
    });
    element.setModel(abandoned);
    view.updateSync();
    assert.ok(element.getModel() === later, "overwrote a newer binding");
    assert.ok(
      later.component === view && abandoned.component !== view,
      "one view was left with two owners",
    );
    assert.equal(element.getScrollTop(), 125);
  });

  it("restores both axes on first show after replacing a covered document during a row reveal", (t) => {
    const { view, element } = mount(t);
    const create = (row, column) => {
      const editor = new TextEditor({
        autoHeight: false,
        autoWidth: false,
        softWrapped: false,
        scrollPastEnd: false,
        initialScrollTopRow: row,
        initialScrollLeftColumn: column,
        buffer: new TextBuffer({ text: ("source ".repeat(48) + "\n").repeat(240) }),
      });
      t.after(() => editor.destroy());
      return editor;
    };
    const next = create(42, 5),
      later = create(98, 12);
    const handler = element.onDidChangeScrollTop((top) => {
      if (!top || element.getModel() !== next) return;
      handler.dispose();
      view.didHide();
      element.setModel(later);
    });
    t.after(() => handler.dispose());
    element.setModel(next);
    assert.ok(element.getModel() === later, "the newer document was lost");
    view.didShow();
    view.updateSync();
    assert.equal(view.getScrollTopRow(), 98);
    assert.equal(view.getScrollLeftColumn(), 12);
    assert.ok(view.lineComponentForRow(98)?.element?.isConnected);
  });

  for (const edge of ["left", "right"]) {
    it("respects a newer " + edge + " request before restoring a saved column", (t) => {
      const { element, view, editor } = mount(t);
      const text = ("columns ".repeat(36) + "\n").repeat(160);
      editor.setText(text);
      element.setScrollLeft(350);
      view.updateSync();
      const next = new TextEditor({
        autoHeight: false,
        autoWidth: false,
        softWrapped: false,
        initialScrollTopRow: 25,
        initialScrollLeftColumn: 31,
        buffer: new TextBuffer({ text }),
      });
      t.after(() => next.destroy());
      const old = next.setVisible.bind(next);
      let requested = false;
      t.mock.method(next, "setVisible", (visible) => {
        old(visible);
        if (!visible || requested) return;
        requested = true;
        if (edge === "left") element.setScrollLeft(0);
        else element.setScrollRight(120 + view.getScrollContainerClientWidth());
      });
      element.setModel(next);
      view.updateSync();
      assert.ok(requested);
      assert.equal(view.getScrollTopRow(), 25);
      assert.equal(view.getScrollLeft(), edge === "left" ? 0 : 120);
    });
  }
});
