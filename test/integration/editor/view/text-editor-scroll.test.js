const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../../src/editor/text-editor");
const { openSampleEditor } = require("../../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });

  function attachEditorWithFiveRowsPerPage() {
    // Page commands move by screen rows. Keep them aligned with the asserted
    // buffer rows even when the spec window is too narrow for sample.js.
    editor.update({ autoHeight: false, softWrapped: false });
    const element = editor.getElement();
    globalThis.attachToDOM(element);
    element.measureDimensions();
    const { component } = element;
    const scrollbarHeight = component.canScrollHorizontally()
      ? component.getHorizontalScrollbarHeight()
      : 0;
    // getRowsPerPage rounds up, so discard the fractional pixel at the bottom.
    element.style.height = Math.floor(component.getLineHeight() * 5) + scrollbarHeight + "px";
    element.measureDimensions();
  }

  describe(".pageUp/Down()", () => {
    it("moves the cursor down one page length", () => {
      attachEditorWithFiveRowsPerPage();
      assert.equal(editor.getCursorBufferPosition().row, 0);

      assert.equal(editor.getRowsPerPage(), 5);

      editor.pageDown();
      assert.equal(editor.getCursorBufferPosition().row, 5);

      editor.pageDown();
      assert.equal(editor.getCursorBufferPosition().row, 10);

      editor.pageUp();
      assert.equal(editor.getCursorBufferPosition().row, 5);

      editor.pageUp();
      assert.equal(editor.getCursorBufferPosition().row, 0);
    });
  });

  describe(".selectPageUp/Down()", () => {
    it("selects one screen height of text up or down", () => {
      attachEditorWithFiveRowsPerPage();
      assert.equal(editor.getCursorBufferPosition().row, 0);

      editor.selectPageDown();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [0, 0],
            [5, 0],
          ],
        ],
      );

      editor.selectPageDown();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [0, 0],
            [10, 0],
          ],
        ],
      );

      editor.selectPageDown();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [0, 0],
            [12, 2],
          ],
        ],
      );

      editor.moveToBottom();
      editor.selectPageUp();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [7, 0],
            [12, 2],
          ],
        ],
      );

      editor.selectPageUp();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [2, 0],
            [12, 2],
          ],
        ],
      );

      editor.selectPageUp();
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [0, 0],
            [12, 2],
          ],
        ],
      );
    });
  });

  describe("::scrollToScreenPosition(position, [options])", () => {
    it("triggers ::onDidRequestAutoscroll with the logical coordinates along with the options", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);

      editor.scrollToScreenPosition([8, 20]);
      editor.scrollToScreenPosition([8, 20], { mode: "center" });
      editor.scrollToScreenPosition([8, 20], { mode: "nearest", reversed: true });

      const screenRange = [
        [8, 20],
        [8, 20],
      ];
      assert.deepEqual(
        scrollSpy.mock.calls.map((call) =>
          call.arguments.map((event) => ({ ...event, screenRange: event.screenRange.serialize() })),
        ),
        [
          [{ screenRange, options: { mode: [0, 100] } }],
          [{ screenRange, options: { mode: [50, 50] } }],
          [{ screenRange, options: { mode: [0, 100], reversed: true } }],
        ],
      );
    });

    it("normalizes an explicit numeric mode to a pair of percentages without reordering it", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);

      editor.scrollToScreenPosition([8, 20], { mode: 25 });
      assert.deepEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [25, 25]);

      // An inverted pair is the maximum-scroll form, not a mistake to fix up.
      editor.scrollToScreenPosition([8, 20], { mode: [75, 10] });
      assert.deepEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [75, 10]);

      editor.scrollToScreenPosition([8, 20], { mode: [-5, 150] });
      assert.deepEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [0, 100]);
    });

    it("does not mutate the options object it was given", () => {
      const options = { mode: 25 };
      editor.scrollToScreenPosition([8, 20], options);
      assert.deepEqual(options, { mode: 25 });
    });
  });

  describe("::scrollToCursorPosition([options])", () => {
    it("defaults to nearest and resolves explicit center mode", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);
      editor.scrollToCursorPosition();
      assert.deepEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [0, 100]);
      editor.scrollToCursorPosition({ mode: "center" });
      assert.deepEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [50, 50]);
    });
  });

  describe("scroll past end", () => {
    it("returns true by default but can be customized", () => {
      assert.equal(editor.getScrollPastEnd(), true);
      editor.update({ scrollPastEnd: false });
      assert.equal(editor.getScrollPastEnd(), false);
      editor.update({ scrollPastEnd: true });
      assert.equal(editor.getScrollPastEnd(), true);
    });

    it("always returns false when autoHeight is on", () => {
      editor.update({ autoHeight: true, scrollPastEnd: true });
      assert.equal(editor.getScrollPastEnd(), false);
      editor.update({ autoHeight: false });
      assert.equal(editor.getScrollPastEnd(), true);
    });
  });

  describe("auto height", () => {
    it("returns true by default but can be customized", () => {
      editor = new TextEditor();
      assert.equal(editor.getAutoHeight(), true);
      editor.update({ autoHeight: false });
      assert.equal(editor.getAutoHeight(), false);
      editor.update({ autoHeight: true });
      assert.equal(editor.getAutoHeight(), true);
      editor.destroy();
    });
  });

  describe("auto width", () => {
    it("returns false by default but can be customized", () => {
      assert.equal(editor.getAutoWidth(), false);
      editor.update({ autoWidth: true });
      assert.equal(editor.getAutoWidth(), true);
      editor.update({ autoWidth: false });
      assert.equal(editor.getAutoWidth(), false);
    });
  });

  describe(".get/setPlaceholderText()", () => {
    it("can be created with placeholderText", (t) => {
      const newEditor = new TextEditor({
        mini: true,
        placeholderText: "yep",
      });
      t.after(() => newEditor.destroy());
      assert.equal(newEditor.getPlaceholderText(), "yep");
    });

    it("models placeholderText and emits an event when changed", (t) => {
      let handler;
      editor.onDidChangePlaceholderText((handler = t.mock.fn()));

      assert.equal(editor.getPlaceholderText(), undefined);

      editor.setPlaceholderText("OK");
      globalThis.assertCalledWith(handler, "OK");
      assert.equal(editor.getPlaceholderText(), "OK");
    });
  });
});
