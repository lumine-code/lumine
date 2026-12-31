const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("../../../../src/buffer/text-buffer");
const fs = require("node:fs");
const path = require("node:path");
const {
  assertPixels,
  useEditorComponents,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  clientTopForLine,
  clientRectAroundRange,
  clientRectAroundCharacter,
  clientLeftForCharacter,
  lineNodeForScreenRow,
  setScrollTop,
  setScrollLeft,
} = require("../../../helpers/editor-component");

const SAMPLE_WITH_RTL_TEXT = fs.readFileSync(
  path.join(__dirname, "../../../../spec/fixtures/sample-with-rtl-text.js"),
  "utf8",
);

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  describe("pixelPositionForScreenPosition(point)", () => {
    it("retires a cached pixel position when an edit replaces glyphs before paint", (t) => {
      const { component, editor } = buildComponent({ text: "abcdefghijk" });
      component.updateSync();
      const point = { row: 0, column: 8 };
      component.pixelPositionForScreenPosition(point);
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 6],
        ],
        "漢字漢字漢字",
      );
      const update = t.mock.method(component, "updateSync");
      const pending = component.pixelPositionForScreenPosition(point);
      assert.deepEqual(component.pixelPositionForScreenPosition(point), pending);
      assert.equal(update.mock.callCount(), 1, "one measurement consumes the edit");
      component.updateSync();
      assert.deepEqual(pending, component.pixelPositionForScreenPosition(point));
    });

    it("does not read text nodes for cached columns and measures only missing positions", (t) => {
      const { component } = buildComponent({ text: "plain text" });
      component.updateSync();
      const line = component.lineComponentForRow(0);
      component.requestHorizontalMeasurement(0, 3);
      component.measureHorizontalPositions();
      const expected = component.pixelLeftForRowAndColumn(0, 3);
      assert.ok(Number.isFinite(expected));
      const nodes = t.mock.getter(line, "textNodes");
      const measure = t.mock.method(component, "measureHorizontalPositionsOnLine");
      component.requestHorizontalMeasurement(0, 3);
      component.measureHorizontalPositions();
      assert.equal(nodes.mock.callCount(), 0);
      assert.equal(measure.mock.callCount(), 0);
      for (const column of [7, 3, 5, 3]) component.requestHorizontalMeasurement(0, column);
      component.measureHorizontalPositions();
      assert.equal(nodes.mock.callCount(), 1);
      assert.deepEqual(measure.mock.calls[0].arguments[2], [5, 7]);
      assert.equal(component.pixelLeftForRowAndColumn(0, 3), expected);
      line.invalidateTextGeometry();
      component.requestHorizontalMeasurement(0, 3);
      component.measureHorizontalPositions();
      assert.equal(measure.mock.callCount(), 2);
      assert.equal(component.pixelLeftForRowAndColumn(0, 3), expected);
    });

    it("measures highlight rectangles without scheduling caret positions for their endpoints", () => {
      const { component, editor, element } = buildComponent({ text: "first\nsecond\nthird" });
      const marker = editor.markScreenRange([
        [1, 1],
        [1, 4],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "measured-highlight" });
      component.updateSync();
      assert.ok(
        element.querySelector(".highlight.measured-highlight .region").getBoundingClientRect()
          .width > 0,
      );
      assert.equal(component.pixelLeftForRowAndColumn(1, 1), undefined);
      assert.equal(component.pixelLeftForRowAndColumn(1, 4), undefined);
      assert.ok(component.pixelPositionForScreenPosition({ row: 1, column: 4 }).left > 0);
    });
    it("returns the pixel position for the given point, regardless of whether or not it is currently on screen", async () => {
      const { component, editor } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      await setScrollTop(component, 3 * component.getLineHeight());

      const { component: referenceComponent } = buildComponent();
      const referenceContentRect = referenceComponent.refs.content.getBoundingClientRect();

      {
        const { top, left } = component.pixelPositionForScreenPosition({
          row: 0,
          column: 0,
        });
        assert.equal(top, clientTopForLine(referenceComponent, 0) - referenceContentRect.top);
        assert.equal(
          left,
          clientLeftForCharacter(referenceComponent, 0, 0) - referenceContentRect.left,
        );
      }

      {
        const { top, left } = component.pixelPositionForScreenPosition({
          row: 0,
          column: 5,
        });
        assert.equal(top, clientTopForLine(referenceComponent, 0) - referenceContentRect.top);
        assertPixels(
          left,
          clientLeftForCharacter(referenceComponent, 0, 5) - referenceContentRect.left,
        );
      }

      {
        const { top, left } = component.pixelPositionForScreenPosition({
          row: 12,
          column: 1,
        });
        assertPixels(top, clientTopForLine(referenceComponent, 12) - referenceContentRect.top);
        assertPixels(
          left,
          clientLeftForCharacter(referenceComponent, 12, 1) - referenceContentRect.left,
        );
      }

      // Measuring a currently rendered line while an autoscroll that causes
      // that line to go off-screen is in progress.
      {
        editor.setCursorScreenPosition([10, 0]);
        const { top, left } = component.pixelPositionForScreenPosition({
          row: 3,
          column: 5,
        });
        assertPixels(top, clientTopForLine(referenceComponent, 3) - referenceContentRect.top);
        assertPixels(
          left,
          clientLeftForCharacter(referenceComponent, 3, 5) - referenceContentRect.left,
        );
      }
    });

    it("does not get the component into an inconsistent state when the model has unflushed changes (regression)", async () => {
      const { component, editor } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
        text: "",
      });
      await setEditorHeightInLines(component, 10);

      const updatePromise = editor.getBuffer().append("hi\n");
      component.screenPositionForPixelPosition({ top: 800, left: 1 });
      await updatePromise;
    });

    it("does not shift cursors downward or render off-screen content when measuring off-screen lines (regression)", async () => {
      const { component, element } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      component.pixelPositionForScreenPosition({
        row: 12,
        column: 1,
      });

      assert.equal(
        element.querySelector(".cursor").getBoundingClientRect().top,
        component.refs.lineTiles.getBoundingClientRect().top,
      );
      assert.equal(element.querySelector('.line[data-screen-row="12"]').style.visibility, "hidden");

      // Ensure previously measured off screen lines don't have any weird
      // styling when they come on screen in the next frame
      await setEditorHeightInLines(component, 13);
      const previouslyMeasuredLineElement = element.querySelector('.line[data-screen-row="12"]');
      assert.equal(previouslyMeasuredLineElement.style.display, "");
      assert.equal(previouslyMeasuredLineElement.style.visibility, "");
    });

    it("uses the visible line and text styles when measuring a distant row", async (t) => {
      const { component, editor, element } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
        text: Array(101).fill("ffi").join("\n"),
      });
      // Include a multi-row decoration to exercise clipping at both ends of
      // the measurement row rather than querying the intervening document.
      const surrounding = editor.markBufferRange([
        [0, 0],
        [100, 1],
      ]);
      editor.decorateMarker(surrounding, { type: "text", class: "measurement-surrounding" });
      const middle = editor.markBufferRange([
        [100, 1],
        [100, 2],
      ]);
      editor.decorateMarker(middle, {
        type: "text",
        class: "measurement-middle",
        style: { color: "red", letterSpacing: "4px" },
      });
      editor.decorateMarker(middle, { type: "line", class: "measurement-row" });

      await setEditorHeightInLines(component, 3);
      const queries = t.mock.method(
        editor.decorationManager,
        "decorationPropertiesByMarkerForScreenRowRange",
      );
      const position = { row: 100, column: 3 };
      const offScreenLeft = component.pixelPositionForScreenPosition(position).left;
      const measurement = element.querySelector('.line[data-screen-row="100"][data-off-screen]');
      assert.equal(measurement.classList.contains("measurement-row"), true);
      assert.equal(measurement.querySelector(".measurement-surrounding").textContent, "f");
      assert.equal(measurement.querySelector(".measurement-middle").textContent, "f");
      assert.deepEqual(
        globalThis.callArgs(queries).filter(([start, end]) => start <= 100 && end > 100),
        [[100, 101]],
      );

      await setEditorHeightInLines(component, 101);
      assert.equal(component.pixelPositionForScreenPosition(position).left, offScreenLeft);
    });

    it("does not throw when called with a row far beyond the rendered range", async () => {
      const { component } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);

      const outOfRangeRow = component.getRenderedEndRow() + 1000;
      assert.doesNotThrow(() => {
        component.pixelPositionForScreenPosition({ row: outOfRangeRow, column: 0 });
      });
    });

    it("does not throw when requestHorizontalMeasurement targets a non-rendered row", async () => {
      const { component } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);

      const outOfRangeRow = component.getRenderedEndRow() + 1000;
      component.requestHorizontalMeasurement(outOfRangeRow, 0);
      assert.doesNotThrow(() => {
        component.measureHorizontalPositions();
      });
    });
  });

  describe("screenPositionForPixelPosition", () => {
    for (const softWrapped of [true, false]) {
      it(`hit-tests the latest text after undo before the next paint (wrap ${softWrapped})`, (t) => {
        const { component, editor } = buildComponent({
          text: "0123456789abcdefghijk",
          softWrapped,
        });
        component.updateSync();
        const pixel = {
          left: component.pixelPositionForScreenPosition({ row: 0, column: 15 }).left,
          top: component.getLineHeight() / 2,
        };
        const target = () => component.screenPositionForPixelPosition(pixel).toArray();
        assert.deepEqual(target(), [0, 15]);
        editor.setTextInBufferRange(
          [
            [0, 2],
            [0, 20],
          ],
          "x",
        );
        component.updateSync();
        assert.deepEqual(target(), [0, 4]);
        const read = t.mock.method(editor.displayLayer, "screenColumnForPixelColumn");
        editor.undo();
        assert.ok(component.updateScheduled, "the longer line is waiting for its paint");
        assert.deepEqual(target(), [0, 15]);
        assert.equal(read.mock.callCount(), 0, "ordinary rows use the current text nodes");
        editor.redo();
        assert.deepEqual(target(), [0, 4]);
      });
    }

    it("uses changed glyph widths at unchanged length without repainting selection-only changes", (t) => {
      const { component, editor } = buildComponent({ text: "abcdefghijk", softWrapped: true });
      component.updateSync();
      const pixel = {
        left: component.pixelPositionForScreenPosition({ row: 0, column: 9 }).left,
        top: component.getLineHeight() / 2,
      };
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 6],
        ],
        "漢字漢字漢字",
      );
      const hit = component.screenPositionForPixelPosition(pixel);
      component.updateSync();
      assert.deepEqual(hit.toArray(), component.screenPositionForPixelPosition(pixel).toArray());
      const update = t.mock.method(component, "updateSync");
      editor.setSelectedBufferRange(
        [
          [0, 2],
          [0, 5],
        ],
        { autoscroll: false },
      );
      for (let i = 0; i < 10; i++) component.screenPositionForPixelPosition(pixel);
      assert.equal(update.mock.callCount(), 0);
    });

    it("returns the screen position for the given pixel position, regardless of whether or not it is currently on screen", async () => {
      const { component, editor } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      await setScrollTop(component, 3 * component.getLineHeight());
      const { component: referenceComponent } = buildComponent();

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 0,
          column: 0,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.deepEqual(
          component.screenPositionForPixelPosition(pixelPosition).serialize(),
          [0, 0],
        );
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 0,
          column: 5,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.deepEqual(
          component.screenPositionForPixelPosition(pixelPosition).serialize(),
          [0, 5],
        );
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 5,
          column: 7,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.deepEqual(
          component.screenPositionForPixelPosition(pixelPosition).serialize(),
          [5, 7],
        );
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 12,
          column: 1,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.deepEqual(
          component.screenPositionForPixelPosition(pixelPosition).serialize(),
          [12, 1],
        );
      }

      // Measuring a currently rendered line while an autoscroll that causes
      // that line to go off-screen is in progress.
      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 3,
          column: 4,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        editor.setCursorBufferPosition([10, 0]);
        assert.deepEqual(
          component.screenPositionForPixelPosition(pixelPosition).serialize(),
          [3, 4],
        );
      }
    });

    it("counts characters rather than character widths across a decoration that renders width of its own", async () => {
      // A text decoration can draw a label through a pseudo-element, which is
      // how an inlay hint renders: horizontal space inside the line that
      // belongs to no column at all. Columns past it are no longer where a
      // character count would put them, and the label itself covers pixels
      // that no character occupies. Packages that convert a pointer to a
      // column lean on both answers below.
      const style = document.createElement("style");
      style.textContent = '.spec-label::before { content: "LLLLLLLL"; }';
      document.head.appendChild(style);

      try {
        const { component, editor } = buildComponent({ text: "0123456789\n" });
        editor.decorateMarker(
          editor.markScreenRange([
            [0, 5],
            [0, 6],
          ]),
          { type: "text", class: "spec-label" },
        );
        await component.getNextUpdatePromise();

        const charWidth = component.getBaseCharacterWidth();
        const top = component.getLineHeight() / 2;
        const labelStart =
          component.pixelPositionForScreenPosition({ row: 0, column: 4 }).left + charWidth;
        const labelEnd = component.pixelPositionForScreenPosition({ row: 0, column: 5 }).left;
        assert.ok(labelEnd - labelStart > charWidth);

        // Every point on the label names the column it decorates, both of its
        // edges being the same boundary in column space.
        assert.deepEqual(
          component
            .screenPositionForPixelPosition({ top, left: (labelStart + labelEnd) / 2 })
            .serialize(),
          [0, 5],
        );
        assert.deepEqual(
          component.screenPositionForPixelPosition({ top, left: labelStart + 1 }).serialize(),
          [0, 5],
        );

        // And a column drawn past the label is still its own column, where
        // dividing by the character width would have named a later one.
        const seventh = component.pixelPositionForScreenPosition({ row: 0, column: 7 }).left;
        assert.ok(seventh > 8 * charWidth);
        assert.deepEqual(
          component
            .screenPositionForPixelPosition({ top, left: seventh + charWidth / 2 })
            .serialize(),
          [0, 7],
        );

        // Past the end of the line there is nothing left to measure against,
        // so the position clamps: extending a rectangle out here is the
        // caller's job.
        const end = component.pixelPositionForScreenPosition({ row: 0, column: 10 }).left;
        assert.deepEqual(
          component.screenPositionForPixelPosition({ top, left: end + 20 * charWidth }).serialize(),
          [0, 10],
        );
      } finally {
        style.remove();
      }
    });

    it("finds the nearest rendered caret in offscreen mixed-direction text", async () => {
      // The second row contains only ASCII and direction controls. Chromium
      // reorders it even though no letter has a right-to-left code point.
      const text =
        "\u05e9\u05dc\u05d5\u05dd abcdef\n\u202eabcdef\u202c ghijk\n" + "filler\n".repeat(8);
      const { component } = buildComponent({ text, rowsPerTile: 2, autoHeight: false });
      await setEditorHeightInLines(component, 3);
      await setScrollTop(component, 5 * component.getLineHeight());
      assert.ok(component.getFirstVisibleRow() > 1);
      const { component: referenceComponent, editor: referenceEditor } = buildComponent({ text });

      const charWidth = component.getBaseCharacterWidth();
      const pixel = 1 / window.devicePixelRatio;
      for (let row = 0; row <= 1; row++) {
        const lineLength = referenceEditor.lineLengthForScreenRow(row);
        const carets = Array.from({ length: lineLength + 1 }, (_, column) =>
          referenceComponent.pixelPositionForScreenPosition({ row, column }),
        );
        const caretLefts = carets.map((caret) => caret.left);
        const top = carets[0].top + component.getLineHeight() / 2;
        const leftEdge = Math.min(...caretLefts) - charWidth;
        const rightEdge = Math.max(...caretLefts) + charWidth;
        assert.ok(caretLefts[2] < caretLefts[1]);

        for (let left = leftEdge; left <= rightEdge; left += charWidth / 4) {
          const position = component.screenPositionForPixelPosition({ top, left });
          assert.equal(position.row, row);
          const nearest = Math.min(...caretLefts.map((caretLeft) => Math.abs(caretLeft - left)));
          assertPixels(caretLefts[position.column], left, { tolerance: nearest + pixel });
        }
      }
    });

    it("hits the nearest caret across a tab and an inline decoration on a mixed-direction line", async () => {
      const style = document.createElement("style");
      style.textContent = '.spec-bidi-label::before { content: "preview"; display: inline-block; }';
      globalThis.attachToDOM(style);

      const { component, editor } = buildComponent({
        text: "\u05e9\u05dc\u05d5\u05dd abc\tlabel0123",
      });
      editor.decorateMarker(
        editor.markBufferRange([
          [0, 10],
          [0, 11],
        ]),
        { type: "text", class: "spec-bidi-label" },
      );
      await component.getNextUpdatePromise();

      const beforeTab = editor.screenPositionForBufferPosition([0, 8]);
      const afterTab = editor.screenPositionForBufferPosition([0, 9]);
      assert.ok(afterTab.column - beforeTab.column > 1);
      const tabStart = component.pixelPositionForScreenPosition(beforeTab).left;
      const tabEnd = component.pixelPositionForScreenPosition(afterTab).left;
      const top = component.getLineHeight() / 2;
      assert.deepEqual(
        component.screenPositionForPixelPosition({
          top,
          left: tabStart + (tabEnd - tabStart) / 4,
        }),
        beforeTab,
      );
      assert.deepEqual(
        component.screenPositionForPixelPosition({ top, left: tabEnd - (tabEnd - tabStart) / 4 }),
        afterTab,
      );

      const labelColumn = editor.screenPositionForBufferPosition([0, 10]);
      const labelStart = clientRectAroundCharacter(component, 0, afterTab.column).right;
      const labelEnd = clientLeftForCharacter(component, 0, labelColumn.column);
      const linesLeft = component.refs.lineTiles.getBoundingClientRect().left;
      const charWidth = component.getBaseCharacterWidth();
      assert.ok(labelEnd - labelStart > 4 * charWidth);
      assert.deepEqual(
        component.screenPositionForPixelPosition({ top, left: labelEnd - linesLeft - charWidth }),
        labelColumn,
      );
    });

    it("keeps the existing caret boundaries of paired characters on a mixed-direction line", () => {
      const { component } = buildComponent({ text: "\u05e9\u05dc\u05d5\u05dd a\u0301😀 end" });
      const top = component.getLineHeight() / 2;
      for (const column of [5, 7]) {
        const start = component.pixelPositionForScreenPosition(Point(0, column)).left;
        const end = component.pixelPositionForScreenPosition(Point(0, column + 2)).left;
        const width = end - start;
        assert.ok(width > 0);
        assert.deepEqual(
          component.screenPositionForPixelPosition({ top, left: start + width / 4 }).serialize(),
          [0, column],
        );
        assert.deepEqual(
          component.screenPositionForPixelPosition({ top, left: end - width / 4 }).serialize(),
          [0, column + 2],
        );
      }
    });

    it("keeps bidi hits in screen coordinates in a shifted horizontal render window", async () => {
      const prefixLength = 200_000;
      const text = "a".repeat(prefixLength) + " \u202eabcdef\u202c xyz " + "z".repeat(200);
      const { component, editor } = buildComponent({
        text,
        softWrapped: false,
        unwrappedLineLengthLimit: Infinity,
      });
      editor.setCursorBufferPosition([0, prefixLength + 15]);
      await component.getNextUpdatePromise();
      assert.ok(component.renderOriginLeft > 0);
      const windowLine = component.renderedScreenLineForRow(0);
      assert.ok(windowLine.startScreenColumn > 0);
      assert.equal(windowLine.lineText.includes("\u202eabcdef\u202c"), true);

      const screen = editor.screenPositionForBufferPosition([0, prefixLength + 4]);
      const pixel = component.pixelPositionForScreenPosition(screen);
      const next = component.pixelPositionForScreenPosition(screen.translate([0, 1]));
      assert.ok(next.left < pixel.left);
      assert.deepEqual(
        component.screenPositionForPixelPosition({
          top: pixel.top + component.getLineHeight() / 2,
          left: pixel.left + (next.left - pixel.left) / 4,
        }),
        screen,
      );
    });
  });

  describe("model methods that delegate to the component / element", () => {
    it("delegates getFirstVisibleScreenRow, getLastVisibleScreenRow, and getVisibleRowRange to the component", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      element.style.height = 4 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      await setScrollTop(component, 5 * component.getLineHeight());

      assert.equal(editor.getFirstVisibleScreenRow(), component.getFirstVisibleRow());
      assert.equal(editor.getLastVisibleScreenRow(), component.getLastVisibleRow());
      assert.deepEqual(editor.getVisibleRowRange(), [
        component.getFirstVisibleRow(),
        component.getLastVisibleRow(),
      ]);
    });

    it("assigns scrollTop on the component when calling setFirstVisibleScreenRow", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      element.style.lineHeight = "20px";
      component.measureCharacterDimensions();
      element.style.height = 4 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();

      assertPixels(component.getMaxScrollTop() / component.getLineHeight(), 9);
      assert.equal(component.refs.verticalScrollbar.props.scrollTop, 0 * component.getLineHeight());

      editor.setFirstVisibleScreenRow(1);
      assert.equal(component.getFirstVisibleRow(), 1);
      await component.getNextUpdatePromise();
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, 1 * component.getLineHeight());

      editor.setFirstVisibleScreenRow(5);
      assert.equal(component.getFirstVisibleRow(), 5);
      await component.getNextUpdatePromise();
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, 5 * component.getLineHeight());

      editor.setFirstVisibleScreenRow(11);
      assert.equal(component.getFirstVisibleRow(), 9);
      await component.getNextUpdatePromise();
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, 9 * component.getLineHeight());
    });

    it("delegates setFirstVisibleScreenColumn and getFirstVisibleScreenColumn to the component", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      element.style.width = 30 * component.getBaseCharacterWidth() + "px";
      await component.getNextUpdatePromise();
      assert.equal(editor.getFirstVisibleScreenColumn(), 0);
      assert.equal(component.refs.horizontalScrollbar.props.scrollLeft, 0);

      setScrollLeft(component, 5.5 * component.getBaseCharacterWidth());
      assert.equal(editor.getFirstVisibleScreenColumn(), 5);
      await component.getNextUpdatePromise();
      assertPixels(
        component.refs.horizontalScrollbar.props.scrollLeft,
        5.5 * component.getBaseCharacterWidth(),
        { tolerance: 5, strict: true },
      );

      editor.setFirstVisibleScreenColumn(12);
      assertPixels(component.getScrollLeft(), 12 * component.getBaseCharacterWidth(), {
        tolerance: 5,
        strict: true,
      });
      await component.getNextUpdatePromise();
      assertPixels(
        component.refs.horizontalScrollbar.props.scrollLeft,
        12 * component.getBaseCharacterWidth(),
        { tolerance: 5, strict: true },
      );
    });
  });

  describe("RTL text handling", () => {
    it("places the pointer caret and drag selection on their nearest visual columns", async () => {
      const { component, element, editor } = buildComponent({
        text: "\u05e9\u05dc\u05d5\u05dd abcdef\noffset \u202eabcdef\u202c tail",
      });

      function dispatchMouse(target, type, row, clientX) {
        const clientY = clientTopForLine(component, row) + component.getLineHeight() / 2;
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, detail: 1, clientX, clientY }));
      }

      // Blink's own hit test can choose an affinity Lumine does not draw at
      // the visual left edge of an initial Hebrew run.
      const firstGlyph = clientRectAroundCharacter(component, 0, 3);
      const clientX = firstGlyph.left + firstGlyph.width / 6;
      const caretLefts = Array.from({ length: editor.lineLengthForScreenRow(0) + 1 }, (_, column) =>
        clientLeftForCharacter(component, 0, column),
      );
      try {
        dispatchMouse(lineNodeForScreenRow(component, 0), "mousedown", 0, clientX);
        component.updateSync();
        const caretLeft = element.querySelector(".cursor").getBoundingClientRect().left;
        const nearest = Math.min(...caretLefts.map((left) => Math.abs(left - clientX)));
        assertPixels(caretLeft, clientX, { tolerance: nearest + 1 / window.devicePixelRatio });
      } finally {
        window.dispatchEvent(new MouseEvent("mouseup"));
      }

      try {
        const line = lineNodeForScreenRow(component, 1);
        dispatchMouse(line, "mousedown", 1, clientLeftForCharacter(component, 1, 10));
        assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 10]);

        dispatchMouse(window, "mousemove", 1, clientLeftForCharacter(component, 1, 13));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [1, 10],
          [1, 13],
        ]);
        assert.equal(editor.getSelectedText(), "cde");
      } finally {
        window.dispatchEvent(new MouseEvent("mouseup"));
      }
    });

    it("renders multiple decorations for a contiguous selection if line contains bidirectional text", async () => {
      const { component, element, editor } = buildComponent({ text: SAMPLE_WITH_RTL_TEXT });
      editor.setSoftWrapped(true);
      await component.getNextUpdatePromise();
      await setEditorWidthInCharacters(component, 60);

      const marker = editor.markScreenRange([
        [1, 15],
        [1, 39],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });
      await component.getNextUpdatePromise();

      // Selection begins in an LTR text region and ends in an RTL text region;
      // therefore there will be two non-contiguous highlights on the line.
      {
        let regions = Array.from(element.querySelectorAll(".highlight.a .region.a"));
        assert.equal(regions.length, 2);
        const regionRects = regions.map((r) => r.getBoundingClientRect());
        assert.equal(
          regionRects[0].top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        assert.equal(
          regionRects[1].top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        assertPixels(Math.round(regionRects[0].left), clientLeftForCharacter(component, 1, 15));
        assertPixels(Math.round(regionRects[1].left), clientLeftForCharacter(component, 1, 39));
      }

      marker.setScreenRange([
        [1, 36],
        [1, 39],
      ]);
      await component.getNextUpdatePromise();

      // Selection begins and ends in an RTL text region; therefore there will
      // be one contiguous highlight on the line.

      {
        let regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 1);
        const regionRect = regions[0].getBoundingClientRect();
        assert.equal(
          regionRect.top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        assert.equal(
          regionRect.bottom,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().bottom,
        );
        // The text rendering is “backwards,” so the left side of the selection
        // will match the _later_ column index.
        assertPixels(Math.round(regionRect.left), clientLeftForCharacter(component, 1, 39));
        assertPixels(
          Math.round(regionRect.right),
          clientRectAroundCharacter(component, 1, 36).right,
        );
      }

      marker.setScreenRange([
        [1, 23],
        [1, 59],
      ]);
      await component.getNextUpdatePromise();

      // Selection starts in LTR, passes through RTL, then ends in LTR. DOM
      // methods on the actual text would report that it was drawn with three
      // different `DOMRects`, but since they touch one another, we consolidate
      // them into a single region.
      {
        let regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 1);
        const regionRect = regions[0].getBoundingClientRect();
        assert.equal(
          regionRect.top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        assert.equal(
          regionRect.bottom,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().bottom,
        );

        assertPixels(Math.round(regionRect.left), clientLeftForCharacter(component, 1, 23));
        assertPixels(
          Math.round(regionRect.right),
          clientRectAroundRange(component, 1, 58, 59).right,
        );
      }
    });

    it("handles multi-line selections", async () => {
      const { component, element, editor } = buildComponent({ text: SAMPLE_WITH_RTL_TEXT });
      editor.setSoftWrapped(true);
      await component.getNextUpdatePromise();
      await setEditorWidthInCharacters(component, 60);

      const marker = editor.markScreenRange([
        [1, 39],
        [2, 24],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });
      await component.getNextUpdatePromise();

      // Selection starts in RTL text and goes to the end of the line, passing
      // through LTR text along the way. It ends at the end of a line that
      // holds only LTR text.
      //
      // Thus the selection should have two regions on its initial line, the
      // rightmost of which should extend all the way to the edge of the
      // editor.
      {
        let regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 3);
        let regionRects = Array.from(regions).map((r) => r.getBoundingClientRect());
        // At least one of the first two regions should have a CSS `right` of
        // `0px` to signify that it goes all the way to the right edge of the
        // editor.
        assert.equal(
          [regions[0], regions[1]].some((rect) => rect.style.right === "0px"),
          true,
        );
        // First two `DOMRect`s should align with line 1…
        assert.equal(
          regionRects[0].top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        assert.equal(
          regionRects[1].top,
          lineNodeForScreenRow(component, 1).getBoundingClientRect().top,
        );
        // …and the third should align with line 2.
        assert.equal(
          regionRects[2].top,
          lineNodeForScreenRow(component, 2).getBoundingClientRect().top,
        );
      }

      marker.setScreenRange([
        [11, 27],
        [14, 33],
      ]);

      await component.getNextUpdatePromise();

      // Starts on an LTR line and ends on a line that contains RTL text. The
      // ending line should have two highlighted regions. Starting and ending
      // lines are nonconsecutive, so there'll be an extra selection
      // representing the middle rows.
      {
        let regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 4);
        let regionRects = Array.from(regions).map((r) => r.getBoundingClientRect());
        assert.equal(
          regionRects[0].top,
          lineNodeForScreenRow(component, 11).getBoundingClientRect().top,
        );
        // Second `DOMRect` should represent the middle rows.
        assert.equal(
          regionRects[1].top,
          lineNodeForScreenRow(component, 12).getBoundingClientRect().top,
        );
        assert.equal(
          regionRects[1].bottom,
          lineNodeForScreenRow(component, 14).getBoundingClientRect().top,
        );
        // Last two should represent the discontiguous selections on the last
        // row.
        assert.equal(
          regionRects[2].top,
          lineNodeForScreenRow(component, 14).getBoundingClientRect().top,
        );
        assert.equal(
          regionRects[3].top,
          lineNodeForScreenRow(component, 14).getBoundingClientRect().top,
        );
      }
    });

    it("extends a multi-line highlight to the left edge of a mixed-direction ending row", async () => {
      const { component, element, editor } = buildComponent({
        text: "start\nاین یک متن فارسی است English",
      });
      await component.getNextUpdatePromise();

      const marker = editor.markScreenRange([
        [0, 1],
        [1, 5],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });
      await component.getNextUpdatePromise();

      const regions = Array.from(element.querySelectorAll(".highlight.a .region.a"));
      assert.equal(regions.length, 2);
      assert.equal(regions[0].style.right, "0px");
      assert.equal(
        regions[1].getBoundingClientRect().left,
        lineNodeForScreenRow(component, 1).getBoundingClientRect().left,
      );
      assertPixels(
        regions[1].getBoundingClientRect().right,
        clientRectAroundRange(component, 1, 0, 5).right,
      );
    });

    it("measures each column of a bidirectional-text line at a different X-axis position", async () => {
      const { component, editor } = buildComponent({ text: SAMPLE_WITH_RTL_TEXT });
      editor.setSoftWrapped(true);
      await component.getNextUpdatePromise();
      await setEditorWidthInCharacters(component, 60);

      let width = editor.lineLengthForScreenRow(14);
      let positions = new Set();
      // Schedule measurement of each position on the line.
      for (let i = 0; i < width; i++) {
        component.requestHorizontalMeasurement(14, i);
      }
      await component.getNextUpdatePromise();
      for (let i = 0; i < width; i++) {
        positions.add(component.pixelLeftForRowAndColumn(14, i));
      }
      // Previous faulty logic for determining the pixel positions of RTL
      // characters meant that multiple RTL characters incorrectly shared an
      // X-axis pixel measurement. Here we're asserting that we get 46 distinct
      // values for 46 columns.
      assert.equal(positions.size, width);

      let original = [...positions];
      let sorted = [...original].sort((a, b) => a - b);

      // Here we're asserting that the pixel positions _do not_ monotonically
      // increase as we'd expect on a line with only LTR text. Sorting the list
      // by ascending pixel value should produce a different ordering than what
      // we already have.
      assert.notDeepEqual(original, sorted);
    });
  });
});
