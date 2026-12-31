const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const { MAX_DOM_EXTENT } = require("../../../../src/editor/view/scrolling/scroll-coordinate-space");

describe("TextEditor horizontal windows", () => {
  let editor;
  afterEach(() => {
    return editor?.destroy();
  });

  function attach(text) {
    editor = new TextEditor({
      buffer: new TextBuffer(text),
      softWrapped: false,
      autoHeight: false,
      unwrappedLineLengthLimit: Infinity,
    });
    editor.unwrappedLineLengthLimit = Infinity;
    editor.displayLayer.reset({ softWrapColumn: Infinity });
    const element = editor.getElement();
    element.style.width = "700px";
    element.style.height = "300px";
    globalThis.attachToDOM(element);
    const component = element.getComponent();
    component.updateSync();
    return { element, component };
  }

  it("chooses each long row once for syntax and paint, including an autoscroll target", (t) => {
    const { element, component } = attach(
      "short\n".repeat(150) + "a".repeat(30000) + "\nshort\n" + "b".repeat(30000),
    );
    element.setUpdatedSynchronously(false);
    const mode = editor.buffer.getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = t.mock.fn();
    const measure = t.mock.method(component, "screenLineWindowRange");

    // The target and the left edge are on opposite sides of a window boundary.
    editor.setCursorBufferPosition([150, 16384]);
    component.updateSync();
    assert.deepEqual(
      globalThis.callArgs(measure).map(([row]) => row),
      [150, 152],
    );
    assert.equal(mode.requestHighlighting.mock.callCount(), 1);
    const [owner, , , { windows }] = mode.requestHighlighting.mock.calls[0].arguments;
    assert.equal(owner, editor.displayLayer);
    for (const row of [150, 152]) {
      const line = component.renderedScreenLineForRow(row);
      const range = windows.find(({ start }) => start.row === row);
      assert.equal(range.start.column, line.startScreenColumn);
      assert.equal(range.end.column, line.startScreenColumn + line.lineText.length);
    }

    measure.mock.resetCalls();
    mode.requestHighlighting.mock.resetCalls();
    component.setScrollLeft(0);
    component.updateSync();
    assert.deepEqual(
      globalThis.callArgs(measure).map(([row]) => row),
      [150, 152],
    );
    assert.equal(mode.requestHighlighting.mock.callCount(), 1);
    assert.equal(component.renderedScreenLineForRow(150).startScreenColumn, 0);
  });

  it("discards a measured window if syntax invalidates its line during preparation", (t) => {
    const { element, component } = attach("a".repeat(30000));
    element.setUpdatedSynchronously(false);
    const previous = component.renderedScreenLineForRow(0);
    const mode = editor.buffer.getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = t.mock.fn(() => {
      mode.emitter.emit("did-change-highlighting", [
        [0, 0],
        [0, 10],
      ]);
    });

    component.updateSync();
    assert.equal(mode.requestHighlighting.mock.callCount(), 1);
    assert.notEqual(component.renderedScreenLineForRow(0), previous);
  });

  it(
    "renders a bounded window, cursor, selection and IME anchor beyond the CSS width limit",
    { timeout: 60000 },
    (t) => {
      const length = 6_000_000;
      const { element, component } = attach("a".repeat(length));
      t.mock.method(editor.buffer, "lineForRow", () => {
        throw new Error("renderer materialized an entire long line");
      });
      editor.setCursorBufferPosition([0, length]);
      component.updateSync();
      component.updateSync();
      const line = component.renderedScreenLineForRow(0);
      assert.ok(line.startScreenColumn > length - 10000);
      assert.ok(line.lineText.length <= 5000);
      assert.ok(component.getScrollWidth() > 33554432);
      assert.ok(component.refs.content.getBoundingClientRect().width <= MAX_DOM_EXTENT);
      const viewport = component.refs.scrollContainer.getBoundingClientRect();
      assert.ok(
        component.refs.horizontalScrollbar.element.getBoundingClientRect().width <= viewport.width,
      );
      assert.equal(component.refs.horizontalScrollbar.element.scrollLeft, 0);
      const cursor = element.querySelector(".cursor").getBoundingClientRect();
      const input = component.refs.cursorsAndInput.refs.hiddenInput.getBoundingClientRect();
      assert.ok(cursor.left >= viewport.left);
      assert.ok(cursor.left <= viewport.right);
      assert.ok(Math.abs(input.left - cursor.left) < 0.5 * 10 ** -0);
      editor.setSelectedBufferRange([
        [0, length - 10],
        [0, length],
      ]);
      component.updateSync();
      assert.ok(element.querySelector(".highlight .region").getBoundingClientRect().width > 0);
      editor.insertText("END");
      component.updateSync();
      assert.equal(component.renderedScreenLineForRow(0).lineText.endsWith("END"), true);
    },
  );

  it("retires the previous horizontal window on an immediate wrap or replacement", () => {
    const { element, component } = attach("a".repeat(30000));
    element.setUpdatedSynchronously(false);
    editor.setCursorBufferPosition([0, 22000]);
    component.updateSync();
    assert.ok(component.renderedScreenLineForRow(0).startScreenColumn > 0);
    editor.setSoftWrapped(true);
    const point = { row: 0, column: 15 };
    const afterWrap = component.pixelPositionForScreenPosition(point);
    component.updateSync();
    assert.deepEqual(afterWrap, component.pixelPositionForScreenPosition(point));
    editor.setText("abc");
    const hit = component.screenPositionForMouseEvent({
      clientX: component.refs.scrollContainer.getBoundingClientRect().right - 10,
      clientY: component.refs.scrollContainer.getBoundingClientRect().top + 8,
    });
    assert.deepEqual(hit.toArray(), [0, 3]);
  });

  it("refreshes the scroll extent when a same-length edit changes offscreen glyph widths", () => {
    const { component } = attach("a".repeat(80000));
    const original = component.getScrollWidth();
    const width = component.getBaseCharacterWidth();
    editor.getBuffer().setTextInRange(
      [
        [0, 24000],
        [0, 64000],
      ],
      "e\u0301".repeat(20000),
    );
    component.updateSync();
    assert.equal(editor.lineLengthForScreenRow(0), 80000);
    assert.equal(component.renderedScreenLineForRow(0).startScreenColumn, 0);
    // Both extents round up to CSS pixels independently.
    assert.ok(Math.abs(component.getScrollWidth() - (original - 20000 * width)) < 1);
    editor.undo();
    component.updateSync();
    assert.equal(component.getScrollWidth(), original);
  });

  it("keeps visible CJK, astral, tabs, decorations and hit testing aligned", () => {
    const text = "prefix".repeat(10000) + "\t我😀xyz" + "a".repeat(200);
    const { element, component } = attach(text);
    const column = 60004;
    editor.setCursorBufferPosition([0, column]);
    component.updateSync();
    component.updateSync();
    const screen = editor.screenPositionForBufferPosition([0, column]);
    const pixel = component.pixelPositionForScreenPosition(screen);
    const hit = component.screenPositionForPixelPosition(pixel);
    assert.deepEqual(hit.toArray(), screen.toArray());
    const marker = editor.markBufferRange([
      [0, 60001],
      [0, 60007],
    ]);
    editor.decorateMarker(marker, { type: "text", class: "window-text-decoration" });
    component.updateSync();
    assert.ok(element.querySelector(".window-text-decoration").textContent.includes("我😀"));
    const windowLine = component.renderedScreenLineForRow(0);
    assert.equal(/^[\udc00-\udfff]/.test(windowLine.lineText), false);
    assert.equal(/[\ud800-\udbff]$/.test(windowLine.lineText), false);
    const logical = component.pixelPositionForMouseEvent({
      clientX:
        component.refs.lineTiles.getBoundingClientRect().left +
        pixel.left -
        component.renderOriginLeft,
      clientY:
        component.refs.lineTiles.getBoundingClientRect().top +
        pixel.top +
        component.getLineHeight() / 2,
    });
    assert.deepEqual(component.screenPositionForPixelPosition(logical).toArray(), screen.toArray());
  });

  it("keeps the caret and native input anchored in a scrolled text window", () => {
    const column = 200_000;
    const { element, component } = attach(`${"a".repeat(column)}suffix${"b".repeat(100)}`);
    const style = document.createElement("style");
    style.textContent =
      '.spec-inline-preview::before { content: "preview"; display: inline-block; }';
    document.head.appendChild(style);
    try {
      editor.setCursorBufferPosition([0, column]);
      component.updateSync();
      const screen = editor.screenPositionForBufferPosition([0, column]);
      const oldLeft = element.querySelector(".cursor").getBoundingClientRect().left;
      const oldGlyph = component.pixelPositionForScreenPosition(screen).left;
      assert.ok(component.renderedScreenLineForRow(0).startScreenColumn > 0);

      editor.decorateMarker(
        editor.markBufferRange([
          [0, column],
          [0, column + 1],
        ]),
        {
          type: "text",
          class: "spec-inline-preview",
          cursorAnchor: "start",
        },
      );
      component.updateSync();
      assert.ok(component.pixelPositionForScreenPosition(screen).left > oldGlyph);
      assert.ok(
        Math.abs(element.querySelector(".cursor").getBoundingClientRect().left - oldLeft) <
          0.5 * 10 ** -1,
      );
      assert.ok(
        Math.abs(element.querySelector(".hidden-input").getBoundingClientRect().left - oldLeft) <
          0.5 * 10 ** -1,
      );
    } finally {
      style.remove();
    }
  });
});
