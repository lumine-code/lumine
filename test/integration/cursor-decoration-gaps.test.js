const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Cursor hit testing across generated decoration content", () => {
  let editor, element, component, style;
  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
    editor.setText("01234 56789\n" + "filler\n".repeat(30));
    element = editor.element;
    element.style.cssText = "width:800px;height:100px";
    attachToDOM(element);
    element.setUpdatedSynchronously(true);
    component = element.component;
    style = document.createElement("style");
    style.textContent = `
      .spec-generated-label::before { content: "TYPE HINT"; display:inline-block; padding:0 8px; }
      .spec-appended-label::after { content: "TYPE HINT"; display:inline-block; padding:0 8px; }
      .spec-padded-text { margin-left:0.375px; padding-right:28px; }
    `;
    document.head.appendChild(style);
  });
  afterEach(() => {
    editor.destroy();
    element.remove();
    style.remove();
  });

  for (const cursorAnchor of ["start", "end"]) {
    it(`anchors the caret and native input before generated text at a ${cursorAnchor} boundary`, () => {
      editor.setCursorBufferPosition([0, 5]);
      component.updateSync();
      const caret = () => element.querySelector(".cursor").getBoundingClientRect();
      const input = () => element.querySelector(".hidden-input").getBoundingClientRect();
      const original = caret();
      const marker = editor.markBufferRange(
        cursorAnchor === "start"
          ? [
              [0, 5],
              [0, 6],
            ]
          : [
              [0, 4],
              [0, 5],
            ],
      );
      const properties = {
        type: "text",
        class: cursorAnchor === "start" ? "spec-generated-label" : "spec-appended-label",
      };
      const decoration = editor.decorateMarker(marker, { ...properties, cursorAnchor });
      component.updateSync();

      assert.ok(Math.round(Math.abs(caret().left - original.left) * 100) <= 5);
      assert.ok(Math.round(Math.abs(input().left - original.left) * 100) <= 5);
      const anchoredWidth = caret().width;
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 5]);

      // Retiring the anchor keeps the label and returns both to glyph geometry.
      decoration.setProperties(properties);
      component.updateSync();
      assert.ok(caret().left > original.left + 20);
      assert.ok(Math.round(Math.abs(input().left - caret().left) * 100) <= 5);
      // Compare widths with the same glyph positions and pixel rounding.
      assert.equal(caret().width, anchoredWidth);

      marker.destroy();
      component.updateSync();
      assert.ok(Math.round(Math.abs(caret().left - original.left) * 100) <= 5);
      assert.ok(Math.round(Math.abs(input().left - original.left) * 100) <= 5);
    });
  }

  for (const offscreen of [false, true]) {
    it(`maps every pixel of a generated label to its source boundary (${offscreen ? "offscreen" : "onscreen"})`, (t) => {
      editor.decorateMarker(
        editor.markBufferRange([
          [0, 5],
          [0, 6],
        ]),
        {
          type: "text",
          class: "spec-generated-label",
        },
      );
      component.updateSync();
      if (offscreen) {
        // Keep the decorated row mounted, but outside the browser viewport.
        element.style.transform = "translateY(-2000px)";
      }
      // Chromium's caret API can return null, a foreign node, or a range
      // whose vertical extent excludes the mouse in the line's leading.
      // The fallback must work independently of which one it returns.
      t.mock.method(document, "caretRangeFromPoint", () => null);
      const error = t.mock.method(console, "error", () => {});
      const begin =
        component.pixelPositionForScreenPosition({ row: 0, column: 4 }).left +
        component.getBaseCharacterWidth();
      const end = component.pixelPositionForScreenPosition({ row: 0, column: 5 }).left;
      assert.ok(end - begin > 20);
      const top =
        component.pixelPositionForScreenPosition({ row: 0, column: 0 }).top +
        component.getLineHeight() / 2;
      for (let left = begin + 0.25; left < end; left += 0.5)
        assert.deepEqual(component.screenPositionForPixelPosition({ top, left }).toArray(), [0, 5]);
      assert.ok(!(error.mock.callCount() > 0));
    });
  }

  it("maps CSS padding and fractional margins to the adjacent source boundary", (t) => {
    editor.decorateMarker(
      editor.markBufferRange([
        [0, 2],
        [0, 5],
      ]),
      {
        type: "text",
        class: "spec-padded-text",
      },
    );
    component.updateSync();
    t.mock.method(document, "caretRangeFromPoint", () => null);
    const error = t.mock.method(console, "error", () => {});
    const node = element.querySelector(".spec-padded-text").firstChild;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    const origin = component.refs.lineTiles.getBoundingClientRect().left;
    const top = component.getLineHeight() / 2;
    for (let x = rect.right + 0.25; x < rect.right + 28; x += 0.5)
      assert.deepEqual(
        component.screenPositionForPixelPosition({ top, left: x - origin }).toArray(),
        [0, 5],
      );
    assert.deepEqual(
      component
        .screenPositionForPixelPosition({ top, left: rect.left - origin - 0.1875 })
        .toArray(),
      [0, 2],
    );
    assert.ok(!(error.mock.callCount() > 0));
  });
});
