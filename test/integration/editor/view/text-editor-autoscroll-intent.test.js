const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Editor autoscroll intent", () => {
  let editor, element, component;

  beforeEach(() => {
    editor = new TextEditor({
      softWrapped: false,
      smoothScrolling: false,
      autoHeight: false,
    });
    element = editor.getElement();
    element.style.cssText = "width:480px;height:300px";
    element.setUpdatedSynchronously(false);
    globalThis.attachToDOM(element);
    component = element.getComponent();
    editor.setText(
      Array.from({ length: 330 }, (_, row) => `row-${row}-${"abcdefgh ".repeat(48)}`).join("\n"),
    );
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    component.updateSync();
  });

  afterEach(() => {
    editor.destroy();
    element.remove();
  });

  function scrollToRow(bufferRow) {
    const row = editor.screenPositionForBufferPosition([bufferRow, 0]).row;
    element.setScrollTop(component.pixelPositionAfterBlocksForRow(row) + 2.5);
    component.updateSync();
  }

  function expectVisible(position) {
    const row = editor.screenPositionForBufferPosition(position).row;
    assert.ok(row >= component.getFirstVisibleRow());
    assert.ok(row <= component.getLastVisibleRow());
  }

  for (const revealAfterWrap of [false, true]) {
    it(`reveals the requested buffer position when queued ${revealAfterWrap ? "after" : "before"} a wrap reset`, () => {
      const position = [170, 0];
      scrollToRow(20);
      if (revealAfterWrap) editor.setSoftWrapped(true);
      editor.scrollToBufferPosition(position, { mode: "center" });
      if (!revealAfterWrap) editor.setSoftWrapped(true);
      component.updateSync();
      expectVisible(position);
    });
  }

  for (const operation of ["delete", "fold", "rollback"]) {
    it(`updates the queued buffer reveal after ${operation}`, () => {
      const range = [
        [30, 0],
        [100, 0],
      ];
      const position = [170, 0];
      scrollToRow(20);
      editor.scrollToBufferPosition(position, { mode: "center" });
      if (operation === "fold") editor.foldBufferRange(range);
      else if (operation === "delete") editor.getBuffer().delete(range);
      else {
        editor.transact(() => {
          editor.getBuffer().delete([
            [30, 0],
            [185, 0],
          ]);
          editor.abortTransaction();
        });
      }
      component.updateSync();
      expectVisible(operation === "delete" ? [100, 0] : position);
    });
  }

  it("uses the precise map for a queued target between disjoint prepared replacements", async () => {
    const buffer = editor.getBuffer();
    const insertion = "inserted\n".repeat(12);
    const plan = await buffer.prepareReplaceAllMatches(/^row-(?:30|220)-/gm, insertion + "$&");
    scrollToRow(20);

    editor.scrollToBufferPosition([170, 0], { mode: "center" });
    assert.equal(TextBuffer.commitPreparedReplacements([plan]), 2);
    component.updateSync();

    assert.match(editor.lineTextForBufferRow(182), /^row-170-/);
    expectVisible([182, 0]);
  });

  it("reprojects a queued cursor reveal after a fold", () => {
    scrollToRow(20);
    editor.setCursorBufferPosition([170, 0], { mode: "center" });
    editor.foldBufferRange([
      [30, 0],
      [100, 0],
    ]);
    component.updateSync();
    expectVisible(editor.getCursorBufferPosition());
  });

  it("projects an unobserved cursor reveal only when the view applies it", (t) => {
    scrollToRow(20);
    editor.setCursorBufferPosition([170, 0], { autoscroll: false });
    const cursor = editor.getLastCursor();
    const project = t.mock.method(cursor, "getScreenRange");

    cursor.autoscroll({ mode: "center" });
    assert.equal(project.mock.callCount(), 0);

    component.updateSync();
    assert.equal(project.mock.callCount(), 1);
    expectVisible([170, 0]);
  });

  it("keeps a wheel scroll made after a queued reveal", () => {
    const scrollWheel = () => {
      const event = new WheelEvent("wheel", { deltaY: 80, bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      component.updateSync();
      assert.equal(event.defaultPrevented, true);
    };
    scrollToRow(20);
    scrollWheel();
    const target = element.getScrollTop();
    scrollToRow(20);
    assert.ok(element.getScrollTop() < target);
    editor.scrollToBufferPosition([170, 0], { mode: "center" });
    scrollWheel();
    assert.equal(element.getScrollTop(), target);
  });

  it("uses the reflowed reading position as the baseline for a wheel scroll", () => {
    const scrollWheel = () => {
      const event = new WheelEvent("wheel", { deltaY: 80, bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      component.updateSync();
      return element.getScrollTop();
    };
    scrollToRow(20);
    editor.setSoftWrapped(true);
    component.updateSync();
    const settledTarget = scrollWheel();

    editor.setSoftWrapped(false);
    component.updateSync();
    scrollToRow(20);
    editor.setSoftWrapped(true);

    assert.equal(scrollWheel(), settledTarget);
  });

  it("delivers a newer reveal queued by a scroll observer during the frame", async () => {
    scrollToRow(20);
    const position = [250, 0];
    const scrollSubscription = element.onDidChangeScrollTop(() => {
      scrollSubscription.dispose();
      editor.scrollToBufferPosition(position, { mode: "center" });
    });
    try {
      editor.scrollToBufferPosition([120, 0], { mode: "center" });
      await component.getNextUpdatePromise();
      if (component.pendingAutoscroll) await component.getNextUpdatePromise();
      expectVisible(position);
    } finally {
      scrollSubscription.dispose();
    }
  });

  for (const reversed of [false, true]) {
    it(`reveals the active end of a multiline selection with crossing columns, reversed=${reversed}`, () => {
      scrollToRow(17);
      const start = [20, 200];
      const end = [21, 1];
      if (!reversed) {
        element.setScrollLeft(1200);
        component.updateSync();
      }
      editor.setSelectedBufferRange([start, end], { reversed });
      component.updateSync();
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), reversed ? start : end);
      const { left } = component.pixelPositionForScreenPosition(editor.getCursorScreenPosition());
      assert.ok(left >= element.getScrollLeft());
      assert.ok(left <= element.getScrollLeft() + component.getContentViewportWidth());
    });
  }

  for (const cursorAnchor of ["start", "end"]) {
    it(`reveals the visual caret at an inline ${cursorAnchor} anchor`, () => {
      scrollToRow(17);
      const style = document.createElement("style");
      style.textContent = `
        .wide-prefix::before, .wide-suffix::after { content: "inlay"; display:inline-block; width:600px; }
      `;
      document.head.appendChild(style);
      const cursor = [20, 10];
      const range = cursorAnchor === "start" ? [cursor, [20, 11]] : [[20, 9], cursor];
      const marker = editor.markBufferRange(range);
      editor.decorateMarker(marker, {
        type: "text",
        class: cursorAnchor === "start" ? "wide-prefix" : "wide-suffix",
        cursorAnchor,
      });
      try {
        editor.setCursorBufferPosition(cursor, { autoscroll: false });
        component.updateSync();
        const left = component.hiddenInputPosition.pixelLeft;
        const glyph = component.pixelPositionForScreenPosition(editor.getCursorScreenPosition());
        assert.ok(glyph.left > left + component.getContentViewportWidth());
        editor.scrollToCursorPosition();
        component.updateSync();
        assert.ok(left >= element.getScrollLeft());
        assert.ok(left <= element.getScrollLeft() + component.getContentViewportWidth());
      } finally {
        marker.destroy();
        style.remove();
      }
    });
  }
});
