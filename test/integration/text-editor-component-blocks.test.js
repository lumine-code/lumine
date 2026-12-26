const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { conditionPromise, timeoutPromise: wait } = require("../../spec/helpers/async-spec-helpers");
const {
  assertPixels,
  useEditorComponents,
  SCROLLBAR_SIZE,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  lineNumberNodeForScreenRow,
  lineNodeForScreenRow,
  setScrollTop,
  queryOnScreenLineElements,
} = require("../helpers/editor-component");

function getElementHeight(element) {
  const topRuler = document.createElement("div");
  const bottomRuler = document.createElement("div");
  let height;
  if (document.body.contains(element)) {
    element.parentElement.insertBefore(topRuler, element);
    element.parentElement.insertBefore(bottomRuler, element.nextSibling);
    height = bottomRuler.offsetTop - topRuler.offsetTop;
  } else {
    globalThis.attachToDOM(topRuler);
    globalThis.attachToDOM(element);
    globalThis.attachToDOM(bottomRuler);
    height = bottomRuler.offsetTop - topRuler.offsetTop;
    element.remove();
  }

  topRuler.remove();
  bottomRuler.remove();
  return height;
}

describe("TextEditorComponent", () => {
  const { buildEditor, buildComponent } = useEditorComponents();

  describe("block decorations", () => {
    describe("selection", () => {
      it("selects decorations whose visual positions lie within a selection", async () => {
        const { component, element, editor } = buildComponent({
          text: "zero\none\ntwo\nthree\n",
        });
        element.style.setProperty("--syntax-selection-color", "rgb(1, 2, 3)");

        const { item: beforeRow1 } = createBlockDecorationAtScreenRow(editor, 1, {
          height: 10,
          position: "before",
        });
        const { item: afterRow1 } = createBlockDecorationAtScreenRow(editor, 1, {
          height: 10,
          position: "after",
        });
        const { item: beforeRow2 } = createBlockDecorationAtScreenRow(editor, 2, {
          height: 10,
          position: "before",
        });
        const { item: afterRow2 } = createBlockDecorationAtScreenRow(editor, 2, {
          height: 10,
          position: "after",
        });
        afterRow1.style.backgroundColor = "rgb(4, 5, 6)";

        editor.setSelectedBufferRange([
          [1, 2],
          [2, 1],
        ]);
        await component.getNextUpdatePromise();

        assert.equal(beforeRow1.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(afterRow1.hasAttribute("data-block-decoration-selected"), true);
        assert.equal(beforeRow2.hasAttribute("data-block-decoration-selected"), true);
        assert.equal(afterRow2.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(getComputedStyle(afterRow1).backgroundColor, "rgb(1, 2, 3)");

        editor.setSelectedBufferRange([
          [2, 0],
          [3, 0],
        ]);
        await component.getNextUpdatePromise();

        assert.equal(beforeRow1.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(afterRow1.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(beforeRow2.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(afterRow2.hasAttribute("data-block-decoration-selected"), true);
        assert.equal(getComputedStyle(afterRow1).backgroundColor, "rgb(4, 5, 6)");

        editor.setCursorBufferPosition([2, 0]);
        await component.getNextUpdatePromise();
        assert.equal(afterRow2.hasAttribute("data-block-decoration-selected"), false);
      });

      it("uses any selection and follows visual positions through soft wrapping", async () => {
        const { component, editor } = buildComponent({
          text: "abcdefghij\nsecond\nthird\n",
          autoHeight: false,
        });
        const item = document.createElement("div");
        item.style.height = "10px";
        editor.decorateMarker(editor.markBufferPosition([0, Infinity]), {
          type: "block",
          position: "after",
          item,
        });

        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();
        await setEditorWidthInCharacters(component, 4);
        assert.ok(
          editor.screenRangeForBufferRange([
            [0, 0],
            [0, Infinity],
          ]).end.row > 0,
        );

        editor.setSelectedBufferRanges([
          [
            [2, 1],
            [2, 3],
          ],
          [
            [0, 5],
            [1, 1],
          ],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(item.hasAttribute("data-block-decoration-selected"), true);

        editor.setSelectedBufferRange([
          [0, 2],
          [0, 8],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(item.hasAttribute("data-block-decoration-selected"), false);
      });

      it("indexes selection ranges once per render regardless of the block count", async (t) => {
        const { component, editor } = buildComponent({ text: "row\n".repeat(24) });
        editor.setSelectedBufferRanges([
          [
            [1, 1],
            [4, 1],
          ],
          [
            [8, 1],
            [12, 1],
          ],
        ]);
        await component.getNextUpdatePromise();
        const rangeSpies = editor
          .getSelections()
          .map((selection) => t.mock.method(selection, "getScreenRange"));
        const decorationQueries = t.mock.method(component, "queryDecorationsToRender");

        for (let row = 0; row < 20; row++) {
          createBlockDecorationAtScreenRow(editor, row, {
            height: 1,
            position: row % 2 === 0 ? "before" : "after",
          });
        }
        await component.getNextUpdatePromise();

        assert.notEqual(decorationQueries.mock.callCount(), 0);
        for (const rangeSpy of rangeSpies) {
          assert.equal(rangeSpy.mock.callCount(), decorationQueries.mock.callCount());
        }
      });

      it("respects document boundaries and cleans up on destruction", async () => {
        const { component, editor } = buildComponent({ text: "one\ntwo" });
        const beforeFirstItem = document.createElement("div");
        beforeFirstItem.style.height = "10px";
        editor.decorateMarker(editor.markBufferPosition([0, 0]), {
          type: "block",
          position: "before",
          item: beforeFirstItem,
        });
        const afterLastItem = document.createElement("div");
        afterLastItem.style.height = "10px";
        editor.decorateMarker(editor.markBufferPosition([1, Infinity]), {
          type: "block",
          position: "after",
          item: afterLastItem,
        });

        editor.setSelectedBufferRange([
          [0, 0],
          [1, Infinity],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(beforeFirstItem.hasAttribute("data-block-decoration-selected"), false);
        assert.equal(afterLastItem.hasAttribute("data-block-decoration-selected"), false);

        const selectedItem = document.createElement("div");
        selectedItem.style.height = "10px";
        const selectedDecoration = editor.decorateMarker(editor.markBufferPosition([0, Infinity]), {
          type: "block",
          position: "after",
          item: selectedItem,
        });
        editor.setSelectedBufferRange([
          [0, 1],
          [1, 0],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(selectedItem.hasAttribute("data-block-decoration-selected"), true);

        selectedDecoration.destroy();
        assert.equal(selectedItem.hasAttribute("data-block-decoration-selected"), false);
      });

      it("clears selection state when a decoration leaves the rendered rows", async () => {
        const { component, element, editor } = buildComponent({
          text: "row\n".repeat(20),
          autoHeight: false,
          rowsPerTile: 2,
        });
        await setEditorHeightInLines(component, 2);
        const { item } = createBlockDecorationAtScreenRow(editor, 1, {
          height: 10,
          position: "after",
        });
        editor.setSelectedBufferRange(editor.bufferRangeForBufferRow(1, { includeNewline: true }));
        await component.getNextUpdatePromise();
        assert.equal(item.hasAttribute("data-block-decoration-selected"), true);

        await setScrollTop(component, 12 * component.getLineHeight());
        assert.equal(element.contains(item), false);
        assert.equal(item.hasAttribute("data-block-decoration-selected"), false);
      });
    });

    it("renders visible block decorations between the appropriate lines, refreshing and measuring them as needed", async () => {
      const editor = buildEditor({ autoHeight: false });
      const { item: item1, decoration: decoration1 } = createBlockDecorationAtScreenRow(editor, 0, {
        height: 11,
        position: "before",
      });
      const { item: item2, decoration: decoration2 } = createBlockDecorationAtScreenRow(editor, 2, {
        height: 22,
        margin: 10,
        position: "before",
      });

      // render an editor that already contains some block decorations
      const { component, element } = buildComponent({ editor, rowsPerTile: 3 });
      element.style.height = 4 * component.getLineHeight() + SCROLLBAR_SIZE + "px";
      // Drive the resize directly instead of racing ResizeObserver delivery.
      component.didResize();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item1) +
          getElementHeight(item2),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item1) + getElementHeight(item2),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(item1.previousSibling, null);
      assert.equal(item1.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 2));

      // add block decorations
      const { item: item3, decoration: decoration3 } = createBlockDecorationAtScreenRow(editor, 4, {
        height: 33,
        position: "before",
      });
      const { item: item4 } = createBlockDecorationAtScreenRow(editor, 7, {
        height: 44,
        position: "before",
      });
      const { item: item5 } = createBlockDecorationAtScreenRow(editor, 7, {
        height: 50,
        marginBottom: 5,
        position: "after",
      });
      const { item: item6 } = createBlockDecorationAtScreenRow(editor, 12, {
        height: 60,
        marginTop: 6,
        position: "after",
      });
      await component.getNextUpdatePromise();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item1) +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item1) + getElementHeight(item2),
        },
        {
          tileStartRow: 3,
          height: 3 * component.getLineHeight() + getElementHeight(item3),
        },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(item1.previousSibling, null);
      assert.equal(item1.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 2));
      assert.equal(item3.previousSibling, lineNodeForScreenRow(component, 3));
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 4));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // destroy decoration1
      decoration1.destroy();
      await component.getNextUpdatePromise();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2),
        },
        {
          tileStartRow: 3,
          height: 3 * component.getLineHeight() + getElementHeight(item3),
        },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 2));
      assert.equal(item3.previousSibling, lineNodeForScreenRow(component, 3));
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 4));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // move decoration2 and decoration3
      decoration2.getMarker().setHeadScreenPosition([1, 0]);
      decoration3.getMarker().setHeadScreenPosition([0, 0]);
      await component.getNextUpdatePromise();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2) + getElementHeight(item3),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // change the text
      editor.getBuffer().setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        "\n\n",
      );
      await component.getNextUpdatePromise();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item3),
        },
        {
          tileStartRow: 3,
          height: 3 * component.getLineHeight() + getElementHeight(item2),
        },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, null);
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 3));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(element.contains(item4), false);
      assert.equal(element.contains(item5), false);
      assert.equal(element.contains(item6), false);

      // scroll past the first tile
      await setScrollTop(component, 3 * component.getLineHeight() + getElementHeight(item3));
      await wait(100);
      assert.equal(component.getRenderedStartRow(), 3);
      assert.equal(component.getRenderedEndRow(), 12);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 3,
          height: 3 * component.getLineHeight() + getElementHeight(item2),
        },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, null);
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 3));
      assert.equal(element.contains(item3), false);
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 9));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 9));
      assert.equal(element.contains(item6), false);
      await setScrollTop(component, 0);

      // undo the previous change
      editor.undo();
      await component.getNextUpdatePromise();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2) + getElementHeight(item3),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // invalidate decorations. this also tests a case where two decorations in
      // the same tile change their height without affecting the tile height nor
      // the content height.
      item3.style.height = "22px";
      item3.style.margin = "10px";
      item2.style.height = "33px";
      item2.style.margin = "0px";
      component.didResizeBlockDecorations([
        { target: item2, contentRect: { height: item2.getBoundingClientRect().height } },
        { target: item3, contentRect: { height: item3.getBoundingClientRect().height } },
      ]);
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2) + getElementHeight(item3),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // make decoration before row 0 as wide as the editor, and insert some text into it so that it wraps.
      item3.style.height = "";
      item3.style.margin = "";
      item3.style.width = "";
      item3.style.wordWrap = "break-word";
      const contentWidthInCharacters = Math.floor(
        component.getScrollContainerClientWidth() / component.getBaseCharacterWidth(),
      );
      item3.textContent = "x".repeat(contentWidthInCharacters * 2);
      component.didResizeBlockDecorations([
        { target: item3, contentRect: { height: item3.getBoundingClientRect().height } },
      ]);

      // make the editor wider, so that the decoration doesn't wrap anymore.
      component.element.style.width =
        component.getGutterContainerWidth() +
        component.getScrollContainerClientWidth() * 2 +
        SCROLLBAR_SIZE +
        "px";
      // Drive the resize directly instead of waiting on ResizeObserver
      // delivery; didResize performs the update synchronously, so awaiting
      // getNextUpdatePromise() here would hang.
      component.didResize();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2) + getElementHeight(item3),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 9);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(element.contains(item6), false);

      // make the editor taller and wider and the same time, ensuring the number
      // of rendered lines is correct.
      setEditorHeightInLines(component, 13);
      setEditorWidthInCharacters(component, 50);
      await conditionPromise(
        () => component.getRenderedStartRow() === 0 && component.getRenderedEndRow() === 13,
      );
      assertPixels(
        component.getScrollHeight(),
        editor.getScreenLineCount() * component.getLineHeight() +
          getElementHeight(item2) +
          getElementHeight(item3) +
          getElementHeight(item4) +
          getElementHeight(item5) +
          getElementHeight(item6),
      );
      assertTilesAreSizedAndPositionedCorrectly(component, [
        {
          tileStartRow: 0,
          height: 3 * component.getLineHeight() + getElementHeight(item2) + getElementHeight(item3),
        },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        {
          tileStartRow: 6,
          height: 3 * component.getLineHeight() + getElementHeight(item4) + getElementHeight(item5),
        },
      ]);
      assertLinesAreAlignedWithLineNumbers(component);
      assert.equal(queryOnScreenLineElements(element).length, 13);
      assert.equal(element.contains(item1), false);
      assert.equal(item2.previousSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 1));
      assert.equal(item3.previousSibling, null);
      assert.equal(item3.nextSibling, lineNodeForScreenRow(component, 0));
      assert.equal(item4.previousSibling, lineNodeForScreenRow(component, 6));
      assert.equal(item4.nextSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.previousSibling, lineNodeForScreenRow(component, 7));
      assert.equal(item5.nextSibling, lineNodeForScreenRow(component, 8));
      assert.equal(item6.previousSibling, lineNodeForScreenRow(component, 12));
    });

    it("correctly positions line numbers when block decorations are located at tile boundaries", async () => {
      const { editor, component } = buildComponent({ rowsPerTile: 3 });
      createBlockDecorationAtScreenRow(editor, 0, {
        height: 5,
        position: "before",
      });
      createBlockDecorationAtScreenRow(editor, 2, {
        height: 7,
        position: "after",
      });
      createBlockDecorationAtScreenRow(editor, 3, {
        height: 9,
        position: "before",
      });
      createBlockDecorationAtScreenRow(editor, 3, {
        height: 11,
        position: "after",
      });
      createBlockDecorationAtScreenRow(editor, 5, {
        height: 13,
        position: "after",
      });

      await component.getNextUpdatePromise();
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() + 5 + 7 },
        {
          tileStartRow: 3,
          height: 3 * component.getLineHeight() + 9 + 11 + 13,
        },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
    });

    it("keeps the viewport top stable while a block below it is added, resized, moved, and removed", async () => {
      const { editor, component } = buildComponent({ autoHeight: false });
      await setEditorHeightInLines(component, 8);
      // The cursor is deliberately visible, below the block: block geometry
      // anchors the top of the viewport, never the cursor, so the block pushes
      // the cursor's row around while the top edge holds still.
      editor.setCursorScreenPosition([12, 0], { autoscroll: false });
      await setScrollTop(
        component,
        component.pixelPositionBeforeBlocksForRow(12) - 3 * component.getLineHeight(),
      );

      const topRow = component.getFirstVisibleRow();
      const topOffset = () =>
        component.pixelPositionBeforeBlocksForRow(topRow) - component.getScrollTop();
      const cursorOffset = () =>
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();
      const expectedOffset = topOffset();
      const cursorOffsetBefore = cursorOffset();

      const { item, decoration, marker } = createBlockDecorationAtScreenRow(editor, 10, {
        height: 30,
        position: "before",
      });
      await component.getNextUpdatePromise();
      assertPixels(topOffset(), expectedOffset);
      // The block sits between the viewport top and the cursor, so the cursor
      // is what moves — by exactly the block's height.
      assertPixels(cursorOffset(), cursorOffsetBefore + 30);

      item.style.height = "70px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 70 } }]);
      assertPixels(topOffset(), expectedOffset);

      item.style.height = "15px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 15 } }]);
      assertPixels(topOffset(), expectedOffset);

      marker.setHeadScreenPosition([14, 0]);
      await component.getNextUpdatePromise();
      assertPixels(topOffset(), expectedOffset);

      marker.setHeadScreenPosition([10, 0]);
      await component.getNextUpdatePromise();
      assertPixels(topOffset(), expectedOffset);

      decoration.destroy();
      marker.destroy();
      await component.getNextUpdatePromise();
      assertPixels(topOffset(), expectedOffset);

      // The original regression accumulated one displacement per run/clear
      // cycle, so exercise the lifecycle repeatedly rather than only once.
      for (let i = 0; i < 3; i++) {
        const result = createBlockDecorationAtScreenRow(editor, 10, {
          height: 20 + i * 5,
          position: "before",
        });
        await component.getNextUpdatePromise();
        assertPixels(topOffset(), expectedOffset);
        result.decoration.destroy();
        result.marker.destroy();
        await component.getNextUpdatePromise();
        assertPixels(topOffset(), expectedOffset);
      }
    });

    it("anchors one batch of block measurements without scrolling for blocks below the viewport top", async () => {
      const { editor, component } = buildComponent({ autoHeight: false });
      await setEditorHeightInLines(component, 8);
      editor.setCursorScreenPosition([12, 0], { autoscroll: false });
      await setScrollTop(
        component,
        component.pixelPositionBeforeBlocksForRow(12) - 3 * component.getLineHeight(),
      );

      // A `before` block on the top row itself inserts below that row's anchor
      // pixel, so even it needs no compensation: everything lands below the
      // viewport's top edge, and nothing scrolls.
      const scrollTopBefore = component.getScrollTop();
      createBlockDecorationAtScreenRow(editor, 9, { height: 12, position: "before" });
      createBlockDecorationAtScreenRow(editor, 10, { height: 18, position: "before" });
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTop(), scrollTopBefore);

      const { item } = createBlockDecorationAtScreenRow(editor, 14, {
        height: 25,
        position: "before",
      });
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTop(), scrollTopBefore);

      item.style.height = "50px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 50 } }]);
      assert.equal(component.getScrollTop(), scrollTopBefore);
    });

    it("keeps the viewport top stable when a block marker is invalidated", async () => {
      const { editor, component } = buildComponent({ autoHeight: false });
      await setEditorHeightInLines(component, 8);
      // Visible cursor below the block on purpose: the top edge, not the
      // cursor, is what the removal must hold still.
      editor.setCursorScreenPosition([12, 0], { autoscroll: false });
      await setScrollTop(
        component,
        component.pixelPositionBeforeBlocksForRow(12) - 3 * component.getLineHeight(),
      );
      const { marker } = createBlockDecorationAtScreenRow(editor, 10, {
        height: 35,
        position: "before",
        invalidate: "touch",
      });
      await component.getNextUpdatePromise();

      const topRow = component.getFirstVisibleRow();
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(topRow) - component.getScrollTop();
      const range = marker.bufferMarker.getRange();
      marker.bufferMarker.update(range, { valid: false });
      await component.getNextUpdatePromise();
      assertPixels(
        component.pixelPositionBeforeBlocksForRow(topRow) - component.getScrollTop(),
        offsetBefore,
      );
    });

    it("keeps the viewport top stable when block geometry changes while scrolled past the end", async () => {
      // Scrolled more than half a screen past the end, a growing block at the
      // end of the file must extend into the empty past-end gap below it, not
      // scroll the text up to keep the gap's size. The reflow paths preserve
      // the gap deliberately; the block path anchors the first visible row
      // like everywhere else.
      const { editor, component } = buildComponent({ autoHeight: false });
      editor.update({ scrollPastEnd: true });
      await setEditorHeightInLines(component, 8);
      await setScrollTop(component, component.getMaxScrollTop());

      const scrollTopBefore = component.getScrollTop();
      const maxScrollTopBefore = component.getMaxScrollTop();
      const { item, decoration } = createBlockDecorationAtScreenRow(
        editor,
        editor.getLastScreenRow(),
        {
          height: 30,
          position: "before",
        },
      );
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTop(), scrollTopBefore);
      // The growth went into the scroll extent — the gap absorbed it.
      assert.equal(component.getMaxScrollTop(), maxScrollTopBefore + 30);

      item.style.height = "60px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 60 } }]);
      assert.equal(component.getScrollTop(), scrollTopBefore);

      decoration.destroy();
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTop(), scrollTopBefore);
      assert.equal(component.getScrollTop(), component.getMaxScrollTop());
    });

    it("removes block decorations whose markers have been destroyed", async () => {
      const { editor, component } = buildComponent({ rowsPerTile: 3 });
      const { marker } = createBlockDecorationAtScreenRow(editor, 2, {
        height: 5,
        position: "before",
      });
      await component.getNextUpdatePromise();
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() + 5 },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);

      marker.destroy();
      await component.getNextUpdatePromise();
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
    });

    it("removes block decorations whose markers are invalidated, and adds them back when they become valid again", async () => {
      const editor = buildEditor({ rowsPerTile: 3, autoHeight: false });
      const { item, decoration, marker } = createBlockDecorationAtScreenRow(editor, 3, {
        height: 44,
        position: "before",
        invalidate: "touch",
      });
      const { component } = buildComponent({ editor, rowsPerTile: 3 });

      // Invalidating the marker removes the block decoration.
      editor.getBuffer().deleteRows(2, 3);
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement, null);
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);

      // Moving invalid markers is ignored.
      marker.setScreenRange([
        [2, 0],
        [2, 0],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement, null);
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);

      // Making the marker valid again adds back the block decoration.
      marker.bufferMarker.valid = true;
      marker.setScreenRange([
        [3, 0],
        [3, 0],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(item.nextSibling, lineNodeForScreenRow(component, 3));
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() + 44 },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);

      // Destroying the decoration and invalidating the marker at the same time
      // removes the block decoration correctly.
      editor.getBuffer().deleteRows(2, 3);
      decoration.destroy();
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement, null);
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
    });

    it("does not render block decorations when decorating invalid markers", async () => {
      const editor = buildEditor({ rowsPerTile: 3, autoHeight: false });
      const { component } = buildComponent({ editor, rowsPerTile: 3 });

      const marker = editor.markScreenPosition([3, 0], { invalidate: "touch" });
      const item = document.createElement("div");
      item.style.height = 30 + "px";
      item.style.width = 30 + "px";
      editor.getBuffer().deleteRows(1, 4);

      editor.decorateMarker(marker, {
        type: "block",
        item,
        position: "before",
      });
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement, null);
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);

      // Making the marker valid again causes the corresponding block decoration
      // to be added to the editor.
      marker.bufferMarker.valid = true;
      marker.setScreenRange([
        [2, 0],
        [2, 0],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(item.nextSibling, lineNodeForScreenRow(component, 2));
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() + 30 },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
    });

    it("does not try to remeasure block decorations whose markers are invalid (regression)", async () => {
      const editor = buildEditor({ rowsPerTile: 3, autoHeight: false });
      const { component } = buildComponent({ editor, rowsPerTile: 3 });
      createBlockDecorationAtScreenRow(editor, 2, {
        height: "12px",
        invalidate: "touch",
      });
      editor.getBuffer().deleteRows(0, 3);
      await component.getNextUpdatePromise();

      // Trigger a re-measurement of all block decorations.
      await setEditorWidthInCharacters(component, 20);
      assertLinesAreAlignedWithLineNumbers(component);
      assertTilesAreSizedAndPositionedCorrectly(component, [
        { tileStartRow: 0, height: 3 * component.getLineHeight() },
        { tileStartRow: 3, height: 3 * component.getLineHeight() },
        { tileStartRow: 6, height: 3 * component.getLineHeight() },
      ]);
    });

    it("does not throw exceptions when destroying a block decoration inside a marker change event (regression)", async () => {
      const { editor, component } = buildComponent({ rowsPerTile: 3 });

      const marker = editor.markScreenPosition([2, 0]);
      marker.onDidChange(() => {
        marker.destroy();
      });
      const item = document.createElement("div");
      editor.decorateMarker(marker, { type: "block", item });

      await component.getNextUpdatePromise();
      assert.equal(item.nextSibling, lineNodeForScreenRow(component, 2));

      marker.setBufferRange([
        [0, 0],
        [0, 0],
      ]);
      assert.equal(marker.isDestroyed(), true);

      await component.getNextUpdatePromise();
      assert.equal(item.parentElement, null);
    });

    it("does not attempt to render block decorations located outside the visible range", async () => {
      // Build a text editor with only two rows per tile.
      const { editor, element, component } = buildComponent({
        autoHeight: false,
        rowsPerTile: 2,
      });

      // Set `line-height` to an integer to save us headaches later. (We
      // believe that Chromium used to guarantee fixed increments of line
      // height, but doesn't anymore — so we must specify it as an integer
      // value ourselves if we want the math to be simpler.)
      element.style.lineHeight = "20px";
      component.measureCharacterDimensions();

      // Make the editor tall enough to fit only two lines at a time.
      await setEditorHeightInLines(component, 2);

      assert.equal(component.getRenderedStartRow(), 0);

      // This suggests one extra tile is rendered below the viewport just out
      // of view. (But why is this `4` rather than `3`, since we're
      // zero-indexed? This seems like a mistake in `getRenderedEndRow` logic.)
      assert.equal(component.getRenderedEndRow(), 4);

      // Create a marker spanning the fourth and fifth rows…
      const marker1 = editor.markScreenRange(
        [
          [3, 0],
          [5, 0],
        ],
        {
          reversed: false,
        },
      );

      // …and decorate it with a DIV.
      const item1 = document.createElement("div");
      editor.decorateMarker(marker1, { type: "block", item: item1 });

      // Repeat, but with the marker reversed.
      const marker2 = editor.markScreenRange(
        [
          [3, 0],
          [5, 0],
        ],
        {
          reversed: true,
        },
      );
      const item2 = document.createElement("div");
      editor.decorateMarker(marker2, { type: "block", item: item2 });

      await component.getNextUpdatePromise();

      // We do not expect the first block decoration to be rendered; its head
      // is outside the renderered range.
      assert.equal(item1.parentElement, null);

      // But we expect the second decoration to be present because its head
      // _is_ within the rendered range. (Remember that a “reversed” marker has
      // its head _before_ its tail, but a non-reversed marker starts with its
      // tail and ends with its head. Read the text-buffer docs for `Marker`
      // for further understanding.)
      //
      // This comment does not imply understanding of the reasoning behind
      // this — just that this is the relevant difference in behavior between
      // the two decorations.
      assert.equal(item2.nextSibling, lineNodeForScreenRow(component, 3));

      // Scroll down so that the fifth line is the first one visible.
      await setScrollTop(component, 4 * component.getLineHeight());

      // Again, lines 4-5-6-7 (zero-indexed) are understood to be visible, but
      // `getRenderedEndRow` will report an end row of `8`, which is its own
      // quirk.
      assert.equal(component.getRenderedStartRow(), 4);
      assert.equal(component.getRenderedEndRow(), 8);

      // Now the logic is reversed; the rendered range includes the head of
      // the first decoration, but not of the second decoration. Hence the
      // first decoration is renderered and the second isn't.
      assert.equal(item1.nextSibling, lineNodeForScreenRow(component, 5));
      assert.equal(item2.parentElement, null);
    });

    it("computes sane derived dimensions when revealed with a block decoration added while detached (regression)", () => {
      const { editor, component, element } = buildComponent({
        autoHeight: false,
        attach: false,
      });
      const marker = editor.markScreenPosition([0, 0]);
      const item = document.createElement("div");
      item.textContent = "block decoration";
      editor.decorateMarker(marker, { type: "block", item });

      // The constructor's initial renderSync runs before any measurements and
      // caches a NaN firstVisibleRow. Revealing the editor with this block
      // decoration pending measures it under a scroll anchor before that
      // cache is reset, so the anchor used to build Point(NaN, 0) and throw -
      // swallowed by the custom-element callback boundary, visible only as an
      // uncaught error on the console.
      globalThis.attachToDOM(element);
      assert.equal(component.getFirstVisibleRow(), 0);
    });

    it("measures block decorations correctly when they are added before the component width has been updated", () => {
      {
        const { editor, component, element } = buildComponent({
          autoHeight: false,
          width: 500,
          attach: false,
        });
        const marker = editor.markScreenPosition([0, 0]);
        const item = document.createElement("div");
        item.textContent = "block decoration";
        editor.decorateMarker(marker, {
          type: "block",
          item,
        });

        globalThis.attachToDOM(element);
        assertLinesAreAlignedWithLineNumbers(component);
        // Detach this editor once verified. Leaving it attached pushes the next
        // editor below the window's fold, where the IntersectionObserver can
        // hide it before its scheduled update flushes — updateSync then bails
        // without resolving getNextUpdatePromise(), hanging the spec (observed
        // as a deterministic 120s timeout on macOS CI).
        element.remove();
      }

      {
        const { editor, component, element } = buildComponent({
          autoHeight: false,
          width: 800,
        });
        const marker = editor.markScreenPosition([0, 0]);
        const item = document.createElement("div");
        item.textContent = "block decoration that could wrap many times";
        editor.decorateMarker(marker, {
          type: "block",
          item,
        });

        element.style.width = "50px";
        // Drive the resize directly instead of waiting on ResizeObserver
        // delivery; didResize performs the update synchronously.
        component.didResize();
        assertLinesAreAlignedWithLineNumbers(component);
      }
    });

    it("skips width-independent blocks on resize but honors explicit height changes", async (t) => {
      const { editor, component, element } = buildComponent({ autoHeight: false, width: 800 });
      const spacer = document.createElement("div");
      spacer.style.height = "18px";
      const fixed = editor.decorateMarker(editor.markScreenPosition([1, 0]), {
        type: "block",
        item: spacer,
        heightDependsOnWidth: false,
      });
      const content = document.createElement("div");
      content.textContent = "wrapping block";
      const flexible = editor.decorateMarker(editor.markScreenPosition([2, 0]), {
        type: "block",
        item: content,
      });
      await component.getNextUpdatePromise();
      assert.equal(component.heightsByBlockDecoration.get(fixed), 18);
      const resize = t.mock.method(component.lineTopIndex, "resizeBlock");
      element.style.width = "400px";
      component.didResize();
      const measured = globalThis.callArgs(resize).map(([decoration]) => decoration);
      assert.ok(measured.includes(flexible));
      assert.ok(!measured.includes(fixed));

      spacer.style.height = "32px";
      component.invalidateBlockDecorationDimensions(fixed);
      await component.getNextUpdatePromise();
      assert.equal(component.heightsByBlockDecoration.get(fixed), 32);
    });

    it("bases the width of the block decoration measurement area on the editor scroll width", () => {
      const { component, element } = buildComponent({
        autoHeight: false,
        width: 150,
      });
      assert.equal(
        component.refs.blockDecorationMeasurementArea.offsetWidth,
        component.getScrollWidth(),
      );

      element.style.width = "800px";
      // Drive the resize directly instead of waiting on ResizeObserver
      // delivery; didResize performs the update synchronously.
      component.didResize();
      assert.equal(
        component.refs.blockDecorationMeasurementArea.offsetWidth,
        component.getScrollWidth(),
      );
    });

    it("does not change the cursor position when clicking on a block decoration", async () => {
      const { editor, component } = buildComponent();

      const decorationElement = document.createElement("div");
      decorationElement.textContent = "Parent";
      const childElement = document.createElement("div");
      childElement.textContent = "Child";
      decorationElement.appendChild(childElement);
      const marker = editor.markScreenPosition([4, 0]);
      editor.decorateMarker(marker, { type: "block", item: decorationElement });
      await component.getNextUpdatePromise();

      const decorationElementClientRect = decorationElement.getBoundingClientRect();
      component.didMouseDownOnContent({
        target: decorationElement,
        detail: 1,
        button: 0,
        clientX: decorationElementClientRect.left,
        clientY: decorationElementClientRect.top,
      });
      assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));

      const childElementClientRect = childElement.getBoundingClientRect();
      component.didMouseDownOnContent({
        target: childElement,
        detail: 1,
        button: 0,
        clientX: childElementClientRect.left,
        clientY: childElementClientRect.top,
      });
      assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
    });

    it("uses the order property to control the order of block decorations at the same screen row", async () => {
      const editor = buildEditor({ autoHeight: false });
      const { component, element } = buildComponent({ editor });
      element.style.height = 10 * component.getLineHeight() + SCROLLBAR_SIZE + "px";
      await component.getNextUpdatePromise();

      // Order parameters that differ from creation order; that collide; and that are not provided.
      const [beforeItems, beforeDecorations] = [30, 20, undefined, 20, 10, undefined]
        .map((order) => {
          return createBlockDecorationAtScreenRow(editor, 2, {
            height: 10,
            position: "before",
            order,
          });
        })
        .reduce(
          (lists, result) => {
            lists[0].push(result.item);
            lists[1].push(result.decoration);
            return lists;
          },
          [[], []],
        );

      const [afterItems] = [undefined, 1, 6, undefined, 6, 2]
        .map((order) => {
          return createBlockDecorationAtScreenRow(editor, 2, {
            height: 10,
            position: "after",
            order,
          });
        })
        .reduce(
          (lists, result) => {
            lists[0].push(result.item);
            lists[1].push(result.decoration);
            return lists;
          },
          [[], []],
        );

      await component.getNextUpdatePromise();

      assert.equal(beforeItems[4].previousSibling, lineNodeForScreenRow(component, 1));
      assert.equal(beforeItems[4].nextSibling, beforeItems[1]);
      assert.equal(beforeItems[1].nextSibling, beforeItems[3]);
      assert.equal(beforeItems[3].nextSibling, beforeItems[0]);
      assert.equal(beforeItems[0].nextSibling, beforeItems[2]);
      assert.equal(beforeItems[2].nextSibling, beforeItems[5]);
      assert.equal(beforeItems[5].nextSibling, lineNodeForScreenRow(component, 2));
      assert.equal(afterItems[1].previousSibling, lineNodeForScreenRow(component, 2));
      assert.equal(afterItems[1].nextSibling, afterItems[5]);
      assert.equal(afterItems[5].nextSibling, afterItems[2]);
      assert.equal(afterItems[2].nextSibling, afterItems[4]);
      assert.equal(afterItems[4].nextSibling, afterItems[0]);
      assert.equal(afterItems[0].nextSibling, afterItems[3]);

      // Create a decoration somewhere else and move it to the same screen row as the existing decorations
      const { item: later, decoration } = createBlockDecorationAtScreenRow(editor, 4, {
        height: 20,
        position: "after",
        order: 3,
      });
      await component.getNextUpdatePromise();
      assert.equal(later.previousSibling, lineNodeForScreenRow(component, 4));
      assert.equal(later.nextSibling, lineNodeForScreenRow(component, 5));

      decoration.getMarker().setHeadScreenPosition([2, 0]);
      await component.getNextUpdatePromise();
      assert.equal(later.previousSibling, afterItems[5]);
      assert.equal(later.nextSibling, afterItems[2]);

      // Move a decoration away from its screen row and ensure the rest maintain their order
      beforeDecorations[3].getMarker().setHeadScreenPosition([5, 0]);
      await component.getNextUpdatePromise();
      assert.equal(beforeItems[3].previousSibling, lineNodeForScreenRow(component, 4));
      assert.equal(beforeItems[3].nextSibling, lineNodeForScreenRow(component, 5));

      assert.equal(beforeItems[4].previousSibling, lineNodeForScreenRow(component, 1));
      assert.equal(beforeItems[4].nextSibling, beforeItems[1]);
      assert.equal(beforeItems[1].nextSibling, beforeItems[0]);
      assert.equal(beforeItems[0].nextSibling, beforeItems[2]);
      assert.equal(beforeItems[2].nextSibling, beforeItems[5]);
      assert.equal(beforeItems[5].nextSibling, lineNodeForScreenRow(component, 2));
    });

    it("does not throw when a block decoration is destroyed during an update cycle", async () => {
      const editor = buildEditor({ autoHeight: false });
      const { component } = buildComponent({ editor, rowsPerTile: 3 });
      const { decoration, marker } = createBlockDecorationAtScreenRow(editor, 2, {
        height: 20,
        position: "after",
      });
      await component.getNextUpdatePromise();

      decoration.destroy();
      marker.destroy();
      assert.doesNotThrow(() => {
        component.updateSync();
      });
    });

    function createBlockDecorationAtScreenRow(
      editor,
      screenRow,
      { height, margin, marginTop, marginBottom, position, order, invalidate },
    ) {
      const marker = editor.markScreenPosition([screenRow, 0], {
        invalidate: invalidate || "never",
      });
      const item = document.createElement("div");
      item.style.height = height + "px";
      if (margin != null) item.style.margin = margin + "px";
      if (marginTop != null) item.style.marginTop = marginTop + "px";
      if (marginBottom != null) item.style.marginBottom = marginBottom + "px";
      item.style.width = 30 + "px";
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        item,
        position,
        order,
      });
      return { item, decoration, marker };
    }

    function assertTilesAreSizedAndPositionedCorrectly(component, tiles) {
      let top = 0;
      for (let tile of tiles) {
        const linesTileElement = lineNodeForScreenRow(component, tile.tileStartRow).parentElement;
        const linesTileBoundingRect = linesTileElement.getBoundingClientRect();
        assertPixels(linesTileBoundingRect.height, tile.height);
        assertPixels(linesTileBoundingRect.top, top);

        const lineNumbersTileElement = lineNumberNodeForScreenRow(
          component,
          tile.tileStartRow,
        ).parentElement;
        const lineNumbersTileBoundingRect = lineNumbersTileElement.getBoundingClientRect();
        assertPixels(lineNumbersTileBoundingRect.height, tile.height);
        assertPixels(lineNumbersTileBoundingRect.top, top);

        top += tile.height;
      }
    }

    function assertLinesAreAlignedWithLineNumbers(component) {
      const startRow = component.getRenderedStartRow();
      const endRow = component.getRenderedEndRow();
      for (let row = startRow; row < endRow; row++) {
        const lineNode = lineNodeForScreenRow(component, row);
        const lineNumberNode = lineNumberNodeForScreenRow(component, row);
        assertPixels(
          lineNumberNode.getBoundingClientRect().top,
          lineNode.getBoundingClientRect().top,
        );
      }
    }
  });
});
