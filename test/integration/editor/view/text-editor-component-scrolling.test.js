const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  roundToPhysicalPixelBoundary,
  UPDATE_MODE_NORMAL,
  UPDATE_MODE_SCROLL_TILES,
} = require("../../../../src/editor/view/component-helpers");
const {
  assertPixels,
  useEditorComponents,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  clientLeftForCharacter,
  lineNodeForScreenRow,
  setScrollTop,
  setScrollLeft,
} = require("../../../helpers/editor-component");

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  it("reuses unchanged line tiles and refreshes a decorated row at a tile edge", (t) => {
    const { component, editor } = buildComponent({
      text: "example\n".repeat(200),
      width: 400,
      height: 300,
      autoHeight: false,
    });
    component.updateSync();
    const tiles = [...component.lineTileComponentsById.values()];
    assert.ok(tiles.length > 1);
    for (const tile of tiles) t.mock.method(tile, "update");
    component.syncLineTiles();
    for (const tile of tiles) assert.equal(tile.update.mock.callCount(), 0);

    const first = tiles[0];
    const row = first.props.tileEndRow - 1;
    const marker = editor.markScreenPosition([row, 0]);
    const decoration = editor.decorateMarker(marker, { type: "line", class: "tile-edge" });
    component.updateSync();
    assert.ok(first.update.mock.callCount() > 0);
    assert.ok(first.element.querySelector(".tile-edge"));
    decoration.destroy();
    marker.destroy();
    component.updateSync();
    assert.equal(first.element.querySelector(".tile-edge"), null);

    editor.setTextInBufferRange(
      [
        [row, 0],
        [row, 7],
      ],
      "changed",
    );
    component.updateSync();
    assert.ok(first.element.textContent.includes("changed"));
  });

  describe("autoscroll", () => {
    it("automatically scrolls vertically when the requested range is within the vertical scroll margin of the top or bottom", async () => {
      // Size the editor in line-height units so the visible row count does not
      // depend on the platform's font metrics.
      const { component, element, editor } = buildComponent({ autoHeight: false });
      element.style.height = 7.5 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      assert.equal(component.getLastVisibleRow(), 7);

      editor.scrollToScreenRange([
        [4, 0],
        [6, 0],
      ]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollBottom(),
        (6 + 1 + editor.verticalScrollMargin) * component.getLineHeight(),
      );

      editor.scrollToScreenPosition([8, 0]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollBottom(),
        (8 + 1 + editor.verticalScrollMargin) * component.measurements.lineHeight,
      );

      editor.scrollToScreenPosition([3, 0]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollTop(),
        (3 - editor.verticalScrollMargin) * component.measurements.lineHeight,
      );

      editor.scrollToScreenPosition([2, 0]);
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTop(), 0);
    });

    it("does not vertically autoscroll by more than half of the visible lines if the editor is shorter than twice the scroll margin", async () => {
      const { component, element, editor } = buildComponent({
        autoHeight: false,
      });
      element.style.height = 5.5 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      assert.equal(component.getLastVisibleRow(), 5);
      const scrollMarginInLines = 2;

      editor.scrollToScreenPosition([6, 0]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollBottom(),
        (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
      );

      editor.scrollToScreenPosition([6, 4]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollBottom(),
        (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
      );

      editor.scrollToScreenRange([
        [4, 4],
        [6, 4],
      ]);
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollTop(),
        (4 - scrollMarginInLines) * component.measurements.lineHeight,
      );

      editor.scrollToScreenRange(
        [
          [4, 4],
          [6, 4],
        ],
        { reversed: false },
      );
      await component.getNextUpdatePromise();
      assertPixels(
        component.getScrollBottom(),
        (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
      );
    });

    it("autoscrolls the given range to the center of the screen if center mode is true", async () => {
      // Size the editor in line-height units so the visible row count does not
      // depend on the platform's font metrics.
      const { component, element, editor } = buildComponent({ autoHeight: false });
      element.style.height = 3.125 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      assert.equal(component.getLastVisibleRow(), 3);

      editor.scrollToScreenRange(
        [
          [4, 0],
          [6, 0],
        ],
        { mode: "center" },
      );
      await component.getNextUpdatePromise();

      const actualScrollCenter = (component.getScrollTop() + component.getScrollBottom()) / 2;
      const expectedScrollCenter = ((4 + 7) / 2) * component.getLineHeight();
      assertPixels(actualScrollCenter, expectedScrollCenter, { tolerance: 0.5, strict: true });
    });

    describe("the `mode` option", () => {
      // A tall buffer of short lines: no soft wrap and no horizontal scrollbar,
      // so the only geometry these specs depend on is the line height.
      async function buildZoneComponent() {
        const { component, element, editor } = buildComponent({
          autoHeight: false,
          text: "abcdefgh\n".repeat(50),
        });
        element.style.height = 9.5 * component.measurements.lineHeight + "px";
        await component.getNextUpdatePromise();
        return { component, element, editor };
      }

      // The band measures the travel the range has between the two autoscroll
      // margins, so the expectations are derived the same way rather than
      // hard-coded against the platform's font metrics.
      function offsetForPercentage(component, percentage, rangeHeightInLines = 1) {
        const margin = component.getVerticalAutoscrollMargin();
        const travel =
          component.getScrollContainerClientHeight() -
          2 * margin -
          rangeHeightInLines * component.getLineHeight();
        return margin + travel * (percentage / 100);
      }

      it("pins the range to a single percentage of the viewport", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        editor.scrollToScreenPosition([10, 0], { mode: 25 });
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollTop(),
          10 * lineHeight - offsetForPercentage(component, 25),
        );

        // Strict: it scrolls back for a row that is already comfortably on
        // screen, which the default behaviour never does.
        editor.scrollToScreenPosition([11, 0], { mode: 25 });
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollTop(),
          11 * lineHeight - offsetForPercentage(component, 25),
        );
      });

      it("leaves the viewport alone while the range is inside a two-ended zone", async () => {
        const { component, editor } = await buildZoneComponent();

        editor.scrollToScreenPosition([12, 0], { mode: [0, 100] });
        await component.getNextUpdatePromise();
        const scrollTop = component.getScrollTop();
        assert.ok(scrollTop > 0);

        editor.scrollToScreenPosition([11, 0], { mode: [0, 100] });
        await component.getNextUpdatePromise();
        assert.equal(component.getScrollTop(), scrollTop);
      });

      it("scrolls to the nearer edge of the zone once the range leaves it", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        editor.scrollToScreenPosition([12, 0], { mode: [20, 60] });
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollTop(),
          12 * lineHeight - offsetForPercentage(component, 60),
        );

        // Above the zone now, so the row lands on its upper edge instead.
        editor.scrollToScreenPosition([9, 0], { mode: [20, 60] });
        await component.getNextUpdatePromise();
        assertPixels(component.getScrollTop(), 9 * lineHeight - offsetForPercentage(component, 20));
      });

      it("reproduces the default vertical autoscroll with `[0, 100]`", async () => {
        const range = [
          [12, 0],
          [14, 0],
        ];

        const byDefault = await buildZoneComponent();
        byDefault.editor.scrollToScreenRange(range);
        await byDefault.component.getNextUpdatePromise();

        const byZone = await buildZoneComponent();
        byZone.editor.scrollToScreenRange(range, { mode: [0, 100] });
        await byZone.component.getNextUpdatePromise();

        assertPixels(byZone.component.getScrollTop(), byDefault.component.getScrollTop());
      });

      for (const [reversed, activeEnd] of [
        [true, "start"],
        [false, "end"],
      ]) {
        it(`reproduces the default vertical autoscroll for a range taller than the viewport with its ${activeEnd} active`, async () => {
          const range = [
            [8, 0],
            [30, 0],
          ];

          const byDefault = await buildZoneComponent();
          byDefault.editor.scrollToScreenRange(range, { reversed });
          await byDefault.component.getNextUpdatePromise();

          const byZone = await buildZoneComponent();
          byZone.editor.scrollToScreenRange(range, { reversed, mode: [0, 100] });
          await byZone.component.getNextUpdatePromise();

          assertPixels(byZone.component.getScrollTop(), byDefault.component.getScrollTop());
        });
      }

      it("reproduces center mode with `50`", async () => {
        const range = [
          [12, 0],
          [14, 0],
        ];

        const byCenter = await buildZoneComponent();
        byCenter.editor.scrollToScreenRange(range, { mode: "center" });
        await byCenter.component.getNextUpdatePromise();

        const byZone = await buildZoneComponent();
        byZone.editor.scrollToScreenRange(range, { mode: 50 });
        await byZone.component.getNextUpdatePromise();

        assertPixels(byZone.component.getScrollTop(), byCenter.component.getScrollTop());
      });

      for (const [reversed, activeEnd] of [
        [true, "start"],
        [false, "end"],
      ]) {
        it(`reproduces center mode for a range taller than the viewport with its ${activeEnd} active`, async () => {
          const range = [
            [8, 0],
            [30, 0],
          ];

          const byCenter = await buildZoneComponent();
          byCenter.editor.scrollToScreenRange(range, { mode: "center", reversed });
          await byCenter.component.getNextUpdatePromise();

          const byZone = await buildZoneComponent();
          byZone.editor.scrollToScreenRange(range, { reversed, mode: 50 });
          await byZone.component.getNextUpdatePromise();

          assertPixels(byZone.component.getScrollTop(), byCenter.component.getScrollTop());
        });
      }

      it("lands on the opposite edge when the pair is inverted", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        // Same band as [0, 50], but leaving through the bottom throws the row
        // up to the top of it rather than resting it on the edge it crossed.
        editor.scrollToScreenPosition([12, 0], { mode: [50, 0] });
        await component.getNextUpdatePromise();
        assertPixels(component.getScrollTop(), 12 * lineHeight - offsetForPercentage(component, 0));

        // And leaving through the top throws it down to the bottom of the band.
        editor.scrollToScreenPosition([11, 0], { mode: [50, 0] });
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollTop(),
          11 * lineHeight - offsetForPercentage(component, 50),
        );
      });

      it("clamps percentages to 0-100", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        editor.scrollToScreenPosition([12, 0], { mode: [-40, 900] });
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollTop(),
          12 * lineHeight - offsetForPercentage(component, 100),
        );
      });

      it("rests the active end of a range too tall to fit against the bottom margin with `100`", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        editor.scrollToScreenRange(
          [
            [8, 0],
            [30, 0],
          ],
          { reversed: false, mode: 100 },
        );
        await component.getNextUpdatePromise();
        assertPixels(
          component.getScrollBottom(),
          (30 + 1) * lineHeight + component.getVerticalAutoscrollMargin(),
        );
      });

      it("rejects a zone that is not a percentage or a pair of them", () => {
        const { editor } = buildComponent({ autoHeight: false });
        assert.throws(() => editor.scrollToScreenPosition([2, 0], { mode: "0-50" }));
        assert.throws(() => editor.scrollToScreenPosition([2, 0], { mode: [] }));
        assert.throws(() => editor.scrollToScreenPosition([2, 0], { mode: [0, 50, 100] }));
        assert.throws(() => editor.scrollToScreenPosition([2, 0], { mode: [0, NaN] }));
      });
    });

    it("automatically scrolls horizontally when the requested range is within the horizontal scroll margin of the right edge of the gutter or right edge of the scroll container", async () => {
      const { component, element, editor } = buildComponent();
      element.style.width =
        component.getGutterContainerWidth() +
        3 * editor.horizontalScrollMargin * component.measurements.baseCharacterWidth +
        "px";
      await component.getNextUpdatePromise();

      editor.scrollToScreenRange([
        [1, 12],
        [2, 28],
      ]);
      await component.getNextUpdatePromise();
      let expectedScrollLeft =
        clientLeftForCharacter(component, 1, 12) -
        lineNodeForScreenRow(component, 1).getBoundingClientRect().left -
        editor.horizontalScrollMargin * component.measurements.baseCharacterWidth;
      assertPixels(component.getScrollLeft(), expectedScrollLeft);

      editor.scrollToScreenRange(
        [
          [1, 12],
          [2, 28],
        ],
        { reversed: false },
      );
      await component.getNextUpdatePromise();
      expectedScrollLeft =
        component.getGutterContainerWidth() +
        clientLeftForCharacter(component, 2, 28) -
        lineNodeForScreenRow(component, 2).getBoundingClientRect().left +
        editor.horizontalScrollMargin * component.measurements.baseCharacterWidth -
        component.getContentViewportWidth();
      assertPixels(component.getScrollLeft(), expectedScrollLeft);
    });

    it('does not horizontally autoscroll by more than half of the visible "base-width" characters if the editor is narrower than twice the scroll margin', async () => {
      const { component, editor } = buildComponent({ autoHeight: false });
      await setEditorWidthInCharacters(component, 1.5 * editor.horizontalScrollMargin);
      const editorWidthInChars =
        component.getContentViewportWidth() / component.getBaseCharacterWidth();
      assert.equal(Math.round(editorWidthInChars), 9);

      editor.scrollToScreenRange([
        [6, 10],
        [6, 15],
      ]);
      await component.getNextUpdatePromise();
      let expectedScrollLeft = Math.floor(
        clientLeftForCharacter(component, 6, 10) -
          lineNodeForScreenRow(component, 1).getBoundingClientRect().left -
          Math.floor((editorWidthInChars - 1) / 2) * component.getBaseCharacterWidth(),
      );
      assertPixels(component.getScrollLeft(), expectedScrollLeft);
    });

    it("correctly autoscrolls after inserting a line that exceeds the current content width", async () => {
      const { component, element, editor } = buildComponent();
      element.style.width =
        component.getGutterContainerWidth() + component.getContentWidth() + "px";
      await component.getNextUpdatePromise();

      editor.setCursorScreenPosition([0, Infinity]);
      editor.insertText("x".repeat(100));
      await component.getNextUpdatePromise();

      assertPixels(
        component.getScrollLeft(),
        component.getScrollWidth() - component.getScrollContainerClientWidth(),
      );
    });

    it("does not try to measure lines that do not exist when the animation frame is delivered", async () => {
      const { component, editor } = buildComponent({
        autoHeight: false,
        height: 30,
        rowsPerTile: 2,
      });
      editor.scrollToBufferPosition([11, 5]);
      editor.getBuffer().deleteRows(11, 12);
      await component.getNextUpdatePromise();
      assertPixels(component.getScrollBottom(), (10 + 1) * component.measurements.lineHeight);
    });

    it("drains measurements for a line without text nodes and measures its rebuilt DOM", () => {
      const { component } = buildComponent({ autoHeight: false, height: 80 });
      const row = component.getRenderedStartRow();
      const screenLine = component.renderedScreenLineForRow(row);
      const line = component.lineComponentsByScreenLineId.get(screenLine.id);
      line.element.replaceChildren();
      line.cachedTextNodes = null;
      component.horizontalPixelPositionsByScreenLineId.delete(screenLine.id);
      component.requestHorizontalMeasurement(row, 2);
      assert.doesNotThrow(() => component.measureHorizontalPositions());
      assert.equal(component.horizontalPositionsToMeasure.size, 0);
      assert.notEqual(
        component.horizontalPixelPositionsByScreenLineId.get(screenLine.id)?.has(2),
        true,
      );
      line.appendContents();
      component.requestHorizontalMeasurement(row, 2);
      component.measureHorizontalPositions();
      assert.equal(
        Number.isFinite(component.horizontalPixelPositionsByScreenLineId.get(screenLine.id).get(2)),
        true,
      );
    });

    it("does not retain a failed horizontal measurement for every later frame", (t) => {
      const { component } = buildComponent({ autoHeight: false, height: 80 });
      component.requestHorizontalMeasurement(component.getRenderedStartRow(), 2);
      t.mock.method(component, "measureHorizontalPositionsOnLine", () => {
        throw new Error("failed measurement");
      });
      assert.throws(() => component.measureHorizontalPositions(), {
        message: "failed measurement",
      });
      assert.equal(component.horizontalPositionsToMeasure.size, 0);
      assert.doesNotThrow(() => component.measureHorizontalPositions());
    });

    it("accounts for the presence of horizontal scrollbars that appear during the same frame as the autoscroll", async (t) => {
      const { component, element, editor } = buildComponent({
        autoHeight: false,
      });
      element.style.height = component.getContentHeight() / 2 + "px";
      element.style.width = component.getScrollWidth() + "px";
      await component.getNextUpdatePromise();

      editor.setCursorScreenPosition([10, Infinity]);
      editor.insertText("\n\n" + "x".repeat(100));
      await component.getNextUpdatePromise();

      assertPixels(
        component.getScrollTop(),
        component.getScrollHeight() - component.getScrollContainerClientHeight(),
      );
      assertPixels(
        component.getScrollLeft(),
        component.getScrollWidth() - component.getScrollContainerClientWidth(),
      );

      // Scrolling to the top should not throw an error. This failed
      // previously due to horizontalPositionsToMeasure not being empty after
      // autoscrolling vertically to account for the horizontal scrollbar.
      const onError = t.mock.fn();
      window.addEventListener("error", onError);
      t.after(() => window.removeEventListener("error", onError));
      await setScrollTop(component, 0);
      assert.equal(onError.mock.callCount(), 0);
    });
  });

  describe("logical scroll positions", () => {
    it("allows the scrollTop to be changed and queried in terms of rows via setScrollTopRow and getScrollTopRow", () => {
      const { component, element } = buildComponent({
        attach: false,
        height: 80,
      });

      // Caches the scrollTopRow if we don't have measurements
      component.setScrollTopRow(6);
      assert.equal(component.getScrollTopRow(), 6);

      // Assigns the scrollTop based on the logical position when attached
      globalThis.attachToDOM(element);
      const expectedScrollTop = Math.round(6 * component.getLineHeight());
      assertPixels(component.getScrollTopRow(), 6);
      assertPixels(component.getScrollTop(), expectedScrollTop);
      // The stored position is exact; the rendered transform quantizes it to
      // the physical grid (one CSS pixel in the spec environment).
      assert.equal(
        component.refs.content.style.transform,
        `translate(0px, -${Math.round(component.getScrollTop())}px)`,
      );

      // Allows the scrollTopRow to be updated while attached
      component.setScrollTopRow(4);
      assertPixels(component.getScrollTopRow(), 4);
      assertPixels(component.getScrollTop(), Math.round(4 * component.getLineHeight()));

      // Preserves the scrollTopRow when detached
      element.remove();
      assertPixels(component.getScrollTopRow(), 4);
      assertPixels(component.getScrollTop(), Math.round(4 * component.getLineHeight()));

      component.setScrollTopRow(6);
      assertPixels(component.getScrollTopRow(), 6);
      assertPixels(component.getScrollTop(), Math.round(6 * component.getLineHeight()));

      globalThis.attachToDOM(element);
      element.style.height = "60px";
      assertPixels(component.getScrollTopRow(), 6);
      assertPixels(component.getScrollTop(), Math.round(6 * component.getLineHeight()));
    });

    it("allows the scrollLeft to be changed and queried in terms of base character columns via setScrollLeftColumn and getScrollLeftColumn", () => {
      const { component, element } = buildComponent({
        attach: false,
        width: 80,
      });

      // Caches the scrollTopRow if we don't have measurements
      component.setScrollLeftColumn(2);
      assert.equal(component.getScrollLeftColumn(), 2);

      // Assigns the scrollTop based on the logical position when attached
      globalThis.attachToDOM(element);
      assertPixels(component.getScrollLeft(), 2 * component.getBaseCharacterWidth(), {
        tolerance: 0.5,
        strict: true,
      });

      // Allows the scrollTopRow to be updated while attached
      component.setScrollLeftColumn(4);
      assertPixels(component.getScrollLeft(), 4 * component.getBaseCharacterWidth(), {
        tolerance: 0.5,
        strict: true,
      });

      // Preserves the scrollTopRow when detached
      element.remove();
      assertPixels(component.getScrollLeft(), 4 * component.getBaseCharacterWidth(), {
        tolerance: 0.5,
        strict: true,
      });

      component.setScrollLeftColumn(6);
      assertPixels(component.getScrollLeft(), 6 * component.getBaseCharacterWidth(), {
        tolerance: 0.5,
        strict: true,
      });

      globalThis.attachToDOM(element);
      element.style.width = "60px";
      assertPixels(component.getScrollLeft(), 6 * component.getBaseCharacterWidth(), {
        tolerance: 0.5,
        strict: true,
      });
    });
  });

  describe("scrolling via the mouse wheel", () => {
    it("scrolls both axes by their respective deltas", () => {
      const wheelScrollMultiplier = 0.3;
      const { component } = buildComponent({
        height: 50,
        width: 50,
        wheelScrollMultiplier,
        // Pin the instant path: an unset param follows the global setting.
        smoothScrolling: false,
      });
      // stub in place for Event.preventDefault()
      const eventPreventDefaultStub = function () {};

      const factor = wheelScrollMultiplier;

      {
        // A diagonal gesture moves both axes at once.
        const expectedScrollTop = 20 * factor;
        const expectedScrollLeft = 10 * factor;
        component.didMouseWheel({
          deltaX: 10,
          deltaY: 20,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assertPixels(component.getScrollTop(), expectedScrollTop);
        assertPixels(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(${-expectedScrollLeft}px, ${-expectedScrollTop}px)`,
        );
      }

      {
        const expectedScrollTop = component.getScrollTop() - 10 * factor;
        const expectedScrollLeft = component.getScrollLeft() + 10 * factor;
        component.didMouseWheel({
          deltaX: 10,
          deltaY: -10,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assertPixels(component.getScrollTop(), expectedScrollTop);
        assertPixels(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(${-expectedScrollLeft}px, ${-expectedScrollTop}px)`,
        );
      }

      {
        const expectedScrollTop = component.getScrollTop() + 10 * factor;
        const expectedScrollLeft = component.getScrollLeft() - 10 * factor;
        component.didMouseWheel({
          deltaX: -10,
          deltaY: 10,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assertPixels(component.getScrollTop(), expectedScrollTop);
        assertPixels(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(${-expectedScrollLeft}px, ${-expectedScrollTop}px)`,
        );
      }
    });

    it("inverts deltaX and deltaY when holding shift on Windows and Linux", async () => {
      const wheelScrollMultiplier = 0.6;
      const { component } = buildComponent({
        height: 50,
        width: 50,
        wheelScrollMultiplier,
        // Pin the instant path: an unset param follows the global setting.
        smoothScrolling: false,
      });
      // stub in place for Event.preventDefault()
      const eventPreventDefaultStub = function () {};

      component.props.platform = "linux";
      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assertPixels(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      {
        const expectedScrollLeft = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assertPixels(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(-${expectedScrollLeft}px, 0px)`,
        );
        await setScrollLeft(component, 0);
      }

      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 20,
          deltaY: 0,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      component.props.platform = "win32";
      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      {
        const expectedScrollLeft = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(-${expectedScrollLeft}px, 0px)`,
        );
        await setScrollLeft(component, 0);
      }

      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 20,
          deltaY: 0,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      component.props.platform = "darwin";
      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      {
        const expectedScrollTop = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 0,
          deltaY: 20,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollTop(), expectedScrollTop);
        assert.equal(
          component.refs.content.style.transform,
          `translate(0px, -${expectedScrollTop}px)`,
        );
        await setScrollTop(component, 0);
      }

      {
        const expectedScrollLeft = 20 * wheelScrollMultiplier;
        component.didMouseWheel({
          deltaX: 20,
          deltaY: 0,
          deltaMode: 0,
          shiftKey: true,
          preventDefault: eventPreventDefaultStub,
        });
        assert.equal(component.getScrollLeft(), expectedScrollLeft);
        assert.equal(
          component.refs.content.style.transform,
          `translate(-${expectedScrollLeft}px, 0px)`,
        );
        await setScrollLeft(component, 0);
      }
    });
  });

  describe("smooth scrolling", () => {
    const FRAME = 1000 / 60;
    const wheelScrollMultiplier = 0.3;
    let motionPreference;

    beforeEach((t) => {
      // The host can request reduced motion, including in remote desktop
      // sessions. Exercise both settings explicitly on every platform.
      motionPreference = { matches: false };
      const matchMedia = window.matchMedia.bind(window);
      t.mock.method(window, "matchMedia", (query) =>
        query === "(prefers-reduced-motion: reduce)" ? motionPreference : matchMedia(query),
      );
    });

    function buildSmoothComponent(params = {}) {
      const result = buildComponent({
        height: 50,
        width: 50,
        wheelScrollMultiplier,
        smoothScrolling: true,
        wheelScrollDuration: 120,
        ...params,
      });
      // Detach the animator from real animation frames so specs can drive it
      // deterministically via advance().
      result.component.scrollAnimator.raf = () => 0;
      result.component.scrollAnimator.caf = () => {};
      return result;
    }

    function driveAnimationToCompletion(component, maxFrames = 1000) {
      let frames = 0;
      while (component.scrollAnimator.isAnimating() && frames < maxFrames) {
        component.scrollAnimator.advance(FRAME);
        frames++;
      }
      assert.equal(component.scrollAnimator.isAnimating(), false);
      return frames;
    }

    it("glides toward the wheel target instead of jumping instantly", (t) => {
      const { component, element } = buildSmoothComponent();
      let started = 0;
      let ended = 0;
      element.onDidStartScrollAnimation(() => started++);
      element.onDidEndScrollAnimation(() => ended++);

      const preventDefault = t.mock.fn();
      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      const expectedScrollTop = 20 * wheelScrollMultiplier;

      assert.notEqual(preventDefault.mock.callCount(), 0);
      assert.equal(started, 1);
      assert.equal(component.getScrollTop(), 0);

      component.scrollAnimator.advance(FRAME);
      assert.ok(component.getScrollTop() > 0);
      assert.ok(component.getScrollTop() < expectedScrollTop);

      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), expectedScrollTop);
      assert.equal(started, 1);
      assert.equal(ended, 1);
    });

    it("keeps native disposal out of the wheel event and subsequent animation frames", (t) => {
      const { idleDisposals } = require("../../../../src/base/idle-disposal-queue");
      const { component } = buildSmoothComponent();
      const activity = t.mock.method(idleDisposals, "didInteract");
      component.didMouseWheel({ deltaY: 80, preventDefault() {} });
      assert.notEqual(activity.mock.callCount(), 0);
      activity.mock.resetCalls();
      component.scrollAnimator.advance(FRAME);
      assert.notEqual(activity.mock.callCount(), 0);
      activity.mock.resetCalls();
      component.scrollAnimator.advance(FRAME);
      assert.notEqual(activity.mock.callCount(), 0);
      driveAnimationToCompletion(component);
    });

    it("does not prevent default when the editor cannot scroll in the requested direction", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();
      component.didMouseWheel({ deltaX: 0, deltaY: -20, deltaMode: 0, preventDefault });
      assert.equal(preventDefault.mock.callCount(), 0);
      assert.equal(component.scrollAnimator.isAnimating(), false);
    });

    it("preserves the wheel event timestamp for animation integration", (t) => {
      const { component } = buildSmoothComponent();
      const scrollBy = t.mock.method(component.scrollAnimator, "scrollBy");
      const event = new WheelEvent("wheel", { deltaY: 20, cancelable: true });

      component.didMouseWheel(event);

      assert.equal(scrollBy.mock.calls.at(-1).arguments[0].timestamp, event.timeStamp);
      assert.equal(scrollBy.mock.calls.at(-1).arguments[0].distanceScale, 1);
      assert.equal(event.defaultPrevented, true);
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 20 * wheelScrollMultiplier);
    });

    it("accepts synthetic wheel input without a timestamp", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();

      component.didMouseWheel({ deltaY: 20, preventDefault });

      assert.notEqual(preventDefault.mock.callCount(), 0);
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 20 * wheelScrollMultiplier);
    });

    it("publishes diagonal precision input once per frame without a glide", (t) => {
      const { component } = buildSmoothComponent({ text: ("x".repeat(200) + "\n").repeat(300) });
      const update = t.mock.method(component, "updateScrollAnimationFrame");
      const preventDefault = t.mock.fn();
      for (let i = 0; i < 4; i++)
        component.didMouseWheel({ deltaX: 3.5, deltaY: 8.25, preventDefault });
      assert.equal(update.mock.callCount(), 0);
      component.scrollAnimator.advance(FRAME);
      assert.equal(update.mock.callCount(), 1);
      assert.equal(preventDefault.mock.callCount(), 4);
      assertPixels(component.getScrollLeft(), 14 * wheelScrollMultiplier);
      assertPixels(component.getScrollTop(), 33 * wheelScrollMultiplier);
      assert.equal(component.scrollAnimator.isAnimating(), false);
    });

    it("respects reduced motion for ordinary wheel steps", () => {
      const { component } = buildSmoothComponent();
      motionPreference.matches = true;
      component.didMouseWheel({ deltaY: 100, preventDefault() {} });
      component.scrollAnimator.advance(FRAME);
      assertPixels(component.getScrollTop(), 100 * wheelScrollMultiplier);
      assert.equal(component.scrollAnimator.isAnimating(), false);
    });

    it("batches system momentum without adding a glide or losing the unfinished wheel target", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();
      const animator = component.scrollAnimator;
      component.didMouseWheel({ deltaY: 40, preventDefault });
      animator.advance(FRAME);
      const position = component.getScrollTop();
      const curve = animator.curveY;
      const deadline = animator.lastUpdateTime + curve.duration - curve.elapsed;
      const update = t.mock.method(component, "updateScrollAnimationFrame");

      component.didMouseWheel({ deltaX: 10.25, deltaY: 8.125, momentum: true, preventDefault });
      component.didMouseWheel({ deltaX: 3.5, deltaY: 2.25, momentum: true, preventDefault });

      assert.equal(component.getScrollTop(), position);
      assert.equal(update.mock.callCount(), 0);
      assert.equal(animator.curveY, curve);
      assert.equal(animator.lastUpdateTime + curve.duration - curve.elapsed, deadline);
      animator.advance(FRAME);
      assert.equal(update.mock.callCount(), 1);
      const target = (40 + 8.125 + 2.25) * wheelScrollMultiplier;
      assert.ok(component.getScrollTop() < target);
      assertPixels(component.getScrollLeft(), (10.25 + 3.5) * wheelScrollMultiplier);
      assert.equal(animator.isAnimating(), true);
      assert.equal(preventDefault.mock.callCount(), 3);
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), target);

      component.didMouseWheel({ deltaY: 20, momentum: false, preventDefault });
      const nextTarget = animator.targetScrollTop;
      animator.advance(FRAME);
      assert.ok(component.getScrollTop() < nextTarget);
      assert.equal(animator.isAnimating(), true);
      driveAnimationToCompletion(component);
    });

    it("lets momentum chain at an edge without starting an animation", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();
      component.didMouseWheel({ deltaY: -20, momentum: true, preventDefault });
      assert.equal(preventDefault.mock.callCount(), 0);
      assert.equal(component.scrollAnimator.isAnimating(), false);
    });

    it("finishes an active glide without rendering while the editor is hidden", (t) => {
      const { component, element } = buildSmoothComponent();
      component.didMouseWheel({ deltaY: 40, preventDefault() {} });
      component.scrollAnimator.advance(FRAME);
      const target = component.scrollAnimator.targetScrollTop;
      const render = t.mock.method(component, "renderSync");
      const end = t.mock.fn();
      element.onDidEndScrollAnimation(end);

      component.didHide();

      assert.equal(component.getScrollTop(), target);
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.equal(component.scrollAnimator.frameHandle, null);
      assert.equal(end.mock.callCount(), 1);
      assert.equal(render.mock.callCount(), 0);
      component.didShow();
      assert.equal(component.getScrollTop(), target);
      assert.equal(component.visible, true);
      assert.notEqual(render.mock.callCount(), 0);
    });

    it("follows the global setting for editors no TextEditorFactory configures", (t) => {
      // Directly constructed editors bypass Workspace#buildTextEditor, so
      // their scoped configuration parameters stay unset.
      const { component } = buildSmoothComponent({ smoothScrolling: undefined });

      lumine.config.set("editor.smoothScrolling", true);
      const preventDefault = t.mock.fn();
      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      assert.equal(component.scrollAnimator.isAnimating(), true);
      assert.equal(component.getScrollTop(), 0);
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 20 * wheelScrollMultiplier);

      lumine.config.set("editor.smoothScrolling", false);
      const scrollTop = component.getScrollTop();
      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assertPixels(component.getScrollTop(), scrollTop + 20 * wheelScrollMultiplier);
    });

    it("applies the same Alt-wheel distance with smooth scrolling on and off", (t) => {
      const { component } = buildSmoothComponent({ altWheelScrollMultiplier: 5 });
      const { component: direct } = buildSmoothComponent({
        altWheelScrollMultiplier: 5,
        smoothScrolling: false,
      });
      const preventDefault = t.mock.fn();
      const event = {
        deltaX: 0,
        deltaY: 20,
        deltaMode: 0,
        altKey: true,
        preventDefault,
      };
      component.didMouseWheel(event);
      direct.didMouseWheel(event);
      assert.equal(component.getScrollTop(), 0);
      assert.equal(direct.scrollAnimator.isAnimating(), false);
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 20 * wheelScrollMultiplier * 5);
      assert.equal(component.getScrollTop(), direct.getScrollTop());
    });

    for (const multiplier of [7.5, 1]) {
      it(`keeps Alt-wheel timing with multiplier ${multiplier} aligned with ordinary wheel input`, async (t) => {
        const params = {
          text: "line\n".repeat(1000),
          height: 80,
          width: 100,
          altWheelScrollMultiplier: multiplier,
        };
        const { component: ordinary } = buildSmoothComponent(params);
        const { component: alt } = buildSmoothComponent(params);
        for (const component of [ordinary, alt]) {
          if (component.updateScheduled) await component.getNextUpdatePromise();
        }
        let now = 0;
        ordinary.scrollAnimator.now = alt.scrollAnimator.now = () => now;
        const altScroll = t.mock.method(alt.scrollAnimator, "scrollBy");
        const compareMotion = () => {
          assertPixels(alt.getScrollTop() / multiplier, ordinary.getScrollTop(), {
            tolerance: 5e-8,
            strict: true,
          });
          assert.equal(alt.scrollAnimator.isAnimating(), ordinary.scrollAnimator.isAnimating());
        };
        let nextFrameTime = FRAME;
        const renderFrame = () => {
          now = nextFrameTime;
          ordinary.scrollAnimator.step(now);
          alt.scrollAnimator.step(now);
          compareMotion();
          nextFrameTime += FRAME;
        };

        for (const [timeStamp, deltaY] of [
          [0, 300],
          [24, 240],
          [67, 160],
        ]) {
          while (nextFrameTime <= timeStamp) renderFrame();
          now = timeStamp;
          const event = { deltaY, timeStamp, preventDefault() {} };
          ordinary.didMouseWheel(event);
          alt.didMouseWheel({ ...event, altKey: true });
          assert.equal(altScroll.mock.calls.at(-1).arguments[0].distanceScale, multiplier);
          compareMotion();
        }

        for (let frames = 0; ordinary.scrollAnimator.isAnimating() && frames < 1000; frames++) {
          renderFrame();
        }
        assert.equal(ordinary.scrollAnimator.isAnimating(), false);
        assert.equal(alt.scrollAnimator.isAnimating(), false);
        assert.ok(ordinary.getScrollTop() > 0);
        assert.ok(alt.getScrollTop() < alt.getMaxScrollTop());
        compareMotion();
      });
    }

    it("normalizes line-based wheel deltas against the line height", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();
      component.didMouseWheel({ deltaX: 0, deltaY: 2, deltaMode: 1, preventDefault });
      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 2 * component.getLineHeight() * wheelScrollMultiplier);
    });

    it("accumulates repeated wheel events into the running glide", (t) => {
      const { component, element } = buildSmoothComponent();
      let started = 0;
      element.onDidStartScrollAnimation(() => started++);
      const preventDefault = t.mock.fn();

      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      component.scrollAnimator.advance(FRAME);
      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      assert.equal(started, 1);

      driveAnimationToCompletion(component);
      assertPixels(component.getScrollTop(), 2 * 20 * wheelScrollMultiplier);
    });

    it("preserves direct-scroll distance for a slowing fractional wheel series", async (t) => {
      const params = { text: "line\n".repeat(1000), height: 80, width: 100 };
      const { component: smooth } = buildSmoothComponent(params);
      const { component: direct } = buildSmoothComponent({ ...params, smoothScrolling: false });
      for (const component of [smooth, direct]) {
        if (component.updateScheduled) await component.getNextUpdatePromise();
      }
      let now = 0;
      smooth.scrollAnimator.now = () => now;
      const deltas = [
        160.25, 140.5, 120.75, 101.125, 84.625, 63.375, 42.875, 21.125, 11.75, 5.5, 2.25, 0.75,
      ];
      const gaps = [4, 7, 11, 17, 25, 36, 50, 65, 83, 102, 125, 145];
      const directPreventDefault = t.mock.fn();
      const smoothPreventDefault = t.mock.fn();
      let eventTime = 0;
      let nextFrameTime = FRAME;

      for (let index = 0; index < deltas.length; index++) {
        eventTime += gaps[index];
        while (nextFrameTime <= eventTime) {
          now = nextFrameTime;
          smooth.scrollAnimator.step(now);
          assert.ok(direct.getScrollTop() >= smooth.getScrollTop());
          nextFrameTime += FRAME;
        }
        now = eventTime;
        const event = { deltaX: 0, deltaY: deltas[index], deltaMode: 0, timeStamp: now };
        direct.didMouseWheel({ ...event, preventDefault: directPreventDefault });
        smooth.didMouseWheel({ ...event, preventDefault: smoothPreventDefault });
        assert.ok(direct.getScrollTop() >= smooth.getScrollTop());
      }

      assert.equal(directPreventDefault.mock.callCount(), deltas.length);
      assert.equal(smoothPreventDefault.mock.callCount(), deltas.length);
      assert.ok(direct.getScrollTop() < smooth.getMaxScrollTop());
      assert.ok(direct.getScrollTop() > smooth.getScrollTop());
      driveAnimationToCompletion(smooth);
      assert.equal(smooth.getScrollTop(), direct.getScrollTop());
    });

    it("updates only scroll-position DOM while the viewport stays in the mounted tile", async (t) => {
      const { component, element } = buildSmoothComponent({
        text: `${"x".repeat(200)}\n`.repeat(30),
      });
      if (component.updateScheduled) await component.getNextUpdatePromise();
      const updateSync = t.mock.method(component, "updateSync");
      let notifyingTop = false;
      let notifyingLeft = false;
      element.onDidChangeScrollTop(() => {
        notifyingTop = true;
      });
      element.onDidChangeScrollLeft(() => {
        notifyingLeft = true;
      });

      component.scrollAnimator.scrollBy({ x: 20, y: 20, duration: 120 });
      component.scrollAnimator.advance(FRAME);

      assert.equal(notifyingTop, true);
      assert.equal(notifyingLeft, true);
      assert.equal(updateSync.mock.callCount(), 0);
      assert.equal(
        component.refs.content.style.transform,
        `translate(${-roundToPhysicalPixelBoundary(component.getScrollLeft())}px, ${-roundToPhysicalPixelBoundary(component.getScrollTop())}px)`,
      );
      assert.equal(
        component.refs.gutterContainer.innerElement.style.transform,
        `translateY(${-roundToPhysicalPixelBoundary(component.getScrollTop())}px)`,
      );
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, component.getScrollTop());
      assertPixels(component.refs.horizontalScrollbar.props.scrollLeft, component.getScrollLeft());
      assert.equal(component.scrollTopPending, false);
      assert.equal(component.scrollLeftPending, false);

      // Direct thumb input takes over without waiting for a native scroll event.
      const userScrollTop = component.getScrollTop() + 1;
      component.didScrollScrollbar({ orientation: "vertical", position: userScrollTop });
      assert.equal(updateSync.mock.callCount(), 0);
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.equal(component.getScrollTop(), userScrollTop);
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, userScrollTop);
      assert.equal(component.scrollTopPending, false);
    });

    it("keeps fractional precision through custom thumb updates at a very large offset", async (t) => {
      const { component, editor } = buildSmoothComponent({ text: "first\nsecond\nthird\n" });
      const marker = editor.markScreenPosition([0, 0], { invalidate: "never" });
      const item = document.createElement("div");
      item.style.height = "11000000px";
      editor.decorateMarker(marker, { type: "block", item, position: "after" });
      await component.getNextUpdatePromise();

      const initialScrollTop = 10_498_232.805;
      assert.ok(component.getMaxScrollTop() > initialScrollTop + 48);
      await setScrollTop(component, initialScrollTop);
      const scrollbar = component.refs.verticalScrollbar;
      const preventDefault = t.mock.fn();

      component.didMouseWheel({
        deltaX: 0,
        deltaY: 160,
        deltaMode: 0,
        preventDefault,
      });
      const targetScrollTop = initialScrollTop + 160 * wheelScrollMultiplier;
      assert.notEqual(preventDefault.mock.callCount(), 0);

      component.scrollAnimator.advance(FRAME);
      assert.ok(component.getScrollTop() > initialScrollTop);
      assert.ok(component.getScrollTop() < targetScrollTop);
      assert.equal(scrollbar.props.scrollTop, component.getScrollTop());
      assert.equal(component.scrollAnimator.isAnimating(), true);

      let frames = 1;
      while (component.scrollAnimator.isAnimating() && frames < 1000) {
        component.scrollAnimator.advance(FRAME);
        assert.equal(scrollbar.props.scrollTop, component.getScrollTop());
        frames++;
      }
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.ok(frames > 2);
      assertPixels(component.getScrollTop(), targetScrollTop);
    });

    it("keeps a covered tile through a reversal and replaces it before exposing a missing line", async (t) => {
      const { component } = buildSmoothComponent({
        text: "line\n".repeat(500),
        height: 510,
        width: 400,
      });
      if (component.updateScheduled) await component.getNextUpdatePromise();
      const rows = component.getRowsPerTile();
      const height = component.getLineHeight();
      component.element.style.height = (rows * 5 + 1) * height + "px";
      component.didResize();
      if (component.updateScheduled) await component.getNextUpdatePromise();
      component.updateSync();
      const update = t.mock.method(component, "updateSync");
      for (const row of [rows, rows - 1, rows, rows - 1, rows * 3, rows * 2, 0]) {
        component.scrollAnimator.scrollTo({ top: Math.ceil(row * height), duration: 0 });
        component.scrollAnimator.advance(FRAME);
        assert.equal(component.mountedTileStartRow, component.getRenderedStartRow());
        assert.equal(component.mountedTileEndRow, component.getRenderedEndRow());
        assert.ok(component.mountedTileStartRow <= component.getFirstVisibleRow());
        assert.ok(component.mountedTileEndRow > component.getLastVisibleRow());
        if (row === rows) assert.equal(update.mock.callCount(), 0);
      }
      assert.notEqual(update.mock.callCount(), 0);
    });

    it("falls back to a complete update when scrolling crosses a tile boundary", (t) => {
      const { component } = buildSmoothComponent({
        text: "line\n".repeat(100),
      });
      const updateSync = t.mock.method(component, "updateSync");
      const boundaryRow = component.mountedTileStartRow + component.getRowsPerTile();
      // Fully past the boundary: a fractional boundary position snaps to the
      // nearest physical pixel, and half a pixel short of it the outgoing
      // tile is rightly still mounted.
      const boundaryTop = Math.ceil(component.pixelPositionBeforeBlocksForRow(boundaryRow));

      component.scrollAnimator.scrollTo({ top: boundaryTop, duration: 0 });
      component.scrollAnimator.advance(FRAME);

      assert.equal(updateSync.mock.callCount(), 1);
      globalThis.assertCalledWith(updateSync, { updateMode: UPDATE_MODE_SCROLL_TILES });
      assert.equal(component.mountedTileStartRow, boundaryRow);
    });

    it("updates only entering line-number gutter tiles when scrolling crosses a tile boundary", async (t) => {
      const { component, editor } = buildSmoothComponent({
        text: `${"x".repeat(80)}\n`.repeat(100),
        softWrapped: true,
        rowsPerTile: 3,
        width: 180,
      });
      const labelFns = ["old", "new"].map((prefix) =>
        t.mock.fn(({ bufferRow, screenRow }) => `${prefix}:${bufferRow}:${screenRow}`),
      );
      const gutters = labelFns.map((labelFn, index) =>
        editor.addGutter({
          name: `diff-${index}`,
          priority: index,
          type: "line-number",
          labelFn,
        }),
      );
      const marker = editor.markBufferRange(editor.getBuffer().getRange(), {
        invalidate: "never",
      });
      gutters.forEach((gutter) => gutter.decorateMarker(marker, { class: "changed" }));
      await component.getNextUpdatePromise();
      component.updateSync();

      const previousEndRow = component.mountedTileEndRow;
      const boundaryRow = component.mountedTileStartRow + component.getRowsPerTile();
      const boundaryTop = Math.ceil(component.pixelPositionBeforeBlocksForRow(boundaryRow));
      labelFns.forEach((labelFn) => labelFn.mock.resetCalls());
      assert.equal(component.canUpdateForScrollOnly(false, true), true);

      component.scrollAnimator.scrollTo({ top: boundaryTop, duration: 0 });
      component.scrollAnimator.advance(FRAME);

      const enteringRows = Array.from(
        { length: component.mountedTileEndRow - previousEndRow },
        (_, index) => previousEndRow + index,
      );
      for (const labelFn of labelFns) {
        assert.deepEqual(
          globalThis
            .callArgs(labelFn)
            .map(([{ screenRow }]) => screenRow)
            .sort((a, b) => a - b),
          enteringRows,
        );
      }

      for (let index = 0; index < gutters.length; index++) {
        const prefix = index === 0 ? "old" : "new";
        const lineNumbers = Array.from(
          gutters[index].getElement().querySelectorAll(".line-number:not(.dummy)"),
        ).sort((a, b) => Number(a.dataset.screenRow) - Number(b.dataset.screenRow));
        assert.equal(
          lineNumbers.length,
          component.getRenderedEndRow() - component.getRenderedStartRow(),
        );
        for (const lineNumber of lineNumbers) {
          const screenRow = Number(lineNumber.dataset.screenRow);
          const bufferRow = editor.bufferRowForScreenRow(screenRow);
          assert.equal(Number(lineNumber.dataset.bufferRow), bufferRow);
          assert.equal(lineNumber.textContent, `${prefix}:${bufferRow}:${screenRow}`);
          assert.ok(lineNumber.classList.contains("changed"));
          assertPixels(
            lineNumber.getBoundingClientRect().top,
            lineNodeForScreenRow(component, screenRow).getBoundingClientRect().top,
          );
        }
      }
    });

    it("refreshes retained line-number gutter tiles when other work is pending", async (t) => {
      const { component, editor } = buildSmoothComponent({
        text: "line\n".repeat(100),
        rowsPerTile: 3,
      });
      let prefix = "old";
      const labelFn = t.mock.fn(({ screenRow }) => `${prefix}:${screenRow}`);
      const gutter = editor.addGutter({ name: "diff", type: "line-number", labelFn });
      await component.getNextUpdatePromise();

      const boundaryRow = component.mountedTileStartRow + component.getRowsPerTile();
      const retainedLineNumber = () =>
        gutter.getElement().querySelector(`[data-screen-row="${boundaryRow}"]`);
      assert.equal(retainedLineNumber().textContent, `old:${boundaryRow}`);

      prefix = "new";
      labelFn.mock.resetCalls();
      const marker = editor.markScreenRange(
        [
          [boundaryRow, 0],
          [boundaryRow, 1],
        ],
        { invalidate: "never" },
      );
      gutter.decorateMarker(marker, { class: "pending-change" });
      assert.equal(component.updateScheduled, true);

      const boundaryTop = Math.ceil(component.pixelPositionBeforeBlocksForRow(boundaryRow));
      component.scrollAnimator.scrollTo({ top: boundaryTop, duration: 0 });
      component.scrollAnimator.advance(FRAME);

      assert.equal(
        labelFn.mock.callCount(),
        component.getRenderedEndRow() - component.getRenderedStartRow(),
      );
      assert.equal(retainedLineNumber().textContent, `new:${boundaryRow}`);
      assert.ok(retainedLineNumber().classList.contains("pending-change"));
    });

    it("rejects scroll-only updates whenever other editor work is pending", async (t) => {
      const { component } = buildSmoothComponent();
      if (component.updateScheduled) await component.getNextUpdatePromise();
      assert.equal(component.canUpdateScrollPositionOnly(false, true), true);
      assert.equal(component.canUpdateForScrollOnly(false, true), true);

      const unsafeStates = [
        ["updateScheduled", true],
        ["pendingAutoscroll", {}],
        ["pendingScrollAnchor", {}],
        ["pendingReflowScrollAnchor", {}],
        ["remeasureCharacterDimensions", true],
        ["remeasureAllBlockDecorations", true],
        ["remeasureGutterDimensions", true],
        ["remeasureScrollbars", true],
      ];
      for (const [property, value] of unsafeStates) {
        const original = component[property];
        component[property] = value;
        assert.equal(component.canUpdateScrollPositionOnly(false, true), false);
        assert.equal(component.canUpdateForScrollOnly(false, true), false);
        component[property] = original;
      }

      component.linesToMeasure.set(0, {});
      assert.equal(component.canUpdateScrollPositionOnly(false, true), false);
      assert.equal(component.canUpdateForScrollOnly(false, true), false);
      component.linesToMeasure.clear();
      component.horizontalPositionsToMeasure.set(0, []);
      assert.equal(component.canUpdateScrollPositionOnly(false, true), false);
      assert.equal(component.canUpdateForScrollOnly(false, true), false);
      component.horizontalPositionsToMeasure.clear();

      const updateSync = t.mock.method(component, "updateSync", () => {});
      component.blockDecorationsToMeasure.add({});
      assert.equal(component.canUpdateScrollPositionOnly(false, true), false);
      assert.equal(component.canUpdateForScrollOnly(false, true), false);
      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        false,
      );
      globalThis.assertCalledWith(updateSync, { updateMode: UPDATE_MODE_NORMAL });
      updateSync.mock.resetCalls();
      component.blockDecorationsToMeasure.clear();

      component.decorationsToRender.overlays.push({});
      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        false,
      );
      assert.equal(updateSync.mock.callCount(), 1);
      globalThis.assertCalledWith(updateSync, { updateMode: UPDATE_MODE_NORMAL });
    });

    it("refits competing overlays during scroll without rendering the retained lines", async (t) => {
      const { component, editor } = buildSmoothComponent({
        text: "abcdefghijklmnopqrstuvwxyz".repeat(3).concat("\n").repeat(40),
        width: 120,
        height: 100,
        rowsPerTile: 20,
      });
      const contentRect = component.refs.content.getBoundingClientRect();
      t.mock.method(component, "getWindowInnerHeight", () => contentRect.top + 100);
      t.mock.method(component, "getWindowInnerWidth", () => contentRect.left + 120);
      for (const [column, side, priority] of [
        [12, "below", 0],
        [13, "above", 1],
      ]) {
        const item = document.createElement("div");
        item.style.cssText = "width: 60px; height: 24px; margin: 3px";
        editor.decorateMarker(editor.markScreenPosition([2, column]), {
          type: "overlay",
          item,
          side,
          priority,
        });
      }
      const block = document.createElement("div");
      block.style.height = "7px";
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "block",
        item: block,
        position: "after",
      });
      await component.getNextUpdatePromise();
      component.updateSync();
      const placement = () =>
        component.decorationsToRender.overlays.map((overlay) => [
          overlay.pixelTop,
          overlay.pixelLeft,
          overlay.flipped,
          overlay.displaced,
          overlay.anchorOffset,
          overlay.marginLeft,
        ]);
      const initialPlacement = placement();
      const render = t.mock.method(component, "renderSync");
      const update = t.mock.method(component, "updateSync");
      component.setScrollTop(10.25);
      component.setScrollLeft(20.5);

      assert.equal(component.canUpdateScrollPositionOnly(true, true), true);
      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: true, vertical: true }),
        true,
      );
      assert.equal(update.mock.callCount(), 0);
      assert.equal(render.mock.callCount(), 0);
      const fastPlacement = placement();
      assert.notDeepEqual(fastPlacement, initialPlacement);
      for (const overlay of component.decorationsToRender.overlays) {
        const wrapper = component.overlayComponentsByElement.get(overlay.element).element;
        assert.equal(parseFloat(wrapper.style.top), overlay.pixelTop);
        assert.equal(parseFloat(wrapper.style.left), overlay.pixelLeft);
        assert.equal(wrapper.dataset.overlayPosition, overlay.flipped ? "above" : "below");
      }

      component.updateSync();
      assert.deepEqual(placement(), fastPlacement);
    });

    it("falls back to measurement when an overlay anchor has no cached horizontal position", async (t) => {
      const { component, editor } = buildSmoothComponent();
      const item = document.createElement("div");
      item.style.cssText = "width: 20px; height: 10px";
      editor.decorateMarker(editor.markScreenPosition([1, 2]), { type: "overlay", item });
      await component.getNextUpdatePromise();
      component.updateSync();
      assert.equal(component.canUpdateScrollPositionOnly(false, true), true);
      component.horizontalPixelPositionsByScreenLineId.clear();
      const update = t.mock.method(component, "updateSync");
      component.setScrollTop(1);

      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        false,
      );
      globalThis.assertCalledWith(update, { updateMode: UPDATE_MODE_NORMAL });
    });

    it("resolves an overlay update wait when fractional scrolling leaves its placement unchanged", async (t) => {
      const { component, editor } = buildSmoothComponent();
      const item = document.createElement("div");
      item.style.cssText = "width: 20px; height: 10px";
      editor.decorateMarker(editor.markScreenPosition([1, 2]), {
        type: "overlay",
        item,
        avoidOverflow: false,
      });
      await component.getNextUpdatePromise();
      component.updateSync();
      const overlay = component.overlayComponentsByElement.get(item);
      const placement = [overlay.props.pixelTop, overlay.props.pixelLeft];
      let updated = false;
      overlay.getNextUpdatePromise().then(() => (updated = true));
      const render = t.mock.method(component, "renderSync");
      component.setScrollTop(0.01);

      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        true,
      );
      await Promise.resolve();
      assert.deepEqual([overlay.props.pixelTop, overlay.props.pixelLeft], placement);
      assert.equal(updated, true);
      assert.equal(render.mock.callCount(), 0);
    });

    it("refreshes overlay lifecycle changes through the normal path during a glide", async (t) => {
      const { component, editor } = buildSmoothComponent();
      const item = document.createElement("div");
      item.style.cssText = "width: 20px; height: 10px";
      const decoration = editor.decorateMarker(editor.markScreenPosition([1, 2]), {
        type: "overlay",
        item,
      });
      await component.getNextUpdatePromise();
      component.updateSync();
      const update = t.mock.method(component, "updateSync");
      decoration.destroy();
      component.setScrollTop(1);

      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        false,
      );
      globalThis.assertCalledWith(update, { updateMode: UPDATE_MODE_NORMAL });
      assert.equal(component.overlayComponents.size, 0);
      assert.equal(component.decorationsToRender.overlays.length, 0);
    });

    it("cancels the glide when the scroll position is set directly", (t) => {
      const { component, element } = buildSmoothComponent();
      let ended = 0;
      element.onDidEndScrollAnimation(() => ended++);
      const preventDefault = t.mock.fn();

      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      component.scrollAnimator.advance(FRAME);

      component.setScrollTop(30);
      component.updateSync();
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.equal(ended, 1);
      assert.equal(component.getScrollTop(), 30);

      component.scrollAnimator.advance(FRAME);
      assert.equal(component.getScrollTop(), 30);
    });

    it("cancels the glide when an autoscroll takes over the viewport", (t) => {
      const { component, editor } = buildSmoothComponent();
      const preventDefault = t.mock.fn();

      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      component.scrollAnimator.advance(FRAME);
      assert.equal(component.scrollAnimator.isAnimating(), true);

      editor.setCursorScreenPosition([12, 0]);
      component.updateSync();
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.ok(component.getScrollTop() > 0);
    });
  });

  describe("scrolling via the API", () => {
    it("ignores scroll requests to NaN, null or undefined positions", async () => {
      const { component } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      await setEditorWidthInCharacters(component, 10);

      const initialScrollTop = Math.round(2 * component.getLineHeight());
      const initialScrollLeft = Math.round(5 * component.getBaseCharacterWidth());
      setScrollTop(component, initialScrollTop);
      setScrollLeft(component, initialScrollLeft);
      await component.getNextUpdatePromise();

      setScrollTop(component, NaN);
      setScrollLeft(component, NaN);
      await component.getNextUpdatePromise();
      assertPixels(component.getScrollTop(), initialScrollTop);
      assertPixels(component.getScrollLeft(), initialScrollLeft);

      setScrollTop(component, null);
      setScrollLeft(component, null);
      await component.getNextUpdatePromise();
      assertPixels(component.getScrollTop(), initialScrollTop);
      assertPixels(component.getScrollLeft(), initialScrollLeft);

      setScrollTop(component, undefined);
      setScrollLeft(component, undefined);
      await component.getNextUpdatePromise();
      assertPixels(component.getScrollTop(), initialScrollTop);
      assertPixels(component.getScrollLeft(), initialScrollLeft);
    });

    it("keeps the exact scroll position and quantizes only the rendered transform", async () => {
      // The stored position never rounds — only outputs snap to the physical
      // grid. Rounding the state was a feedback loop: the scroll anchor
      // restores an exact fractional target, the store quantized it, and the
      // next capture adopted the moved position as its baseline; repeated
      // block heights hit the same rounding tie every pass, so the viewport
      // walked in one direction through a long measurement run.
      const { component } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);

      await setScrollTop(component, 10.4);
      assert.equal(component.getScrollTop(), 10.4);
      assert.equal(component.refs.content.style.transform, "translate(0px, -10px)");

      await setScrollTop(component, 10.6);
      assert.equal(component.getScrollTop(), 10.6);
      assert.equal(component.refs.content.style.transform, "translate(0px, -11px)");
    });

    it("holds the scroll anchor through repeated half-pixel block growth", async () => {
      // The reported failure shape: a block decoration above the viewport
      // grows by a half-pixel-fractional height on every measurement pass —
      // exact-state restore must compensate each pass to the pixel, where any
      // rounding of the stored position leaked half a pixel per pass in a
      // constant direction.
      const { component, editor } = buildComponent({
        text: "line\n".repeat(200),
        rowsPerTile: 3,
        autoHeight: false,
        attach: true,
      });
      await setEditorHeightInLines(component, 6);

      const marker = editor.markScreenPosition([0, 0], { invalidate: "never" });
      const item = document.createElement("div");
      item.style.width = "30px";
      item.style.height = "90.5px";
      editor.decorateMarker(marker, { type: "block", item, position: "after" });
      await component.getNextUpdatePromise();

      await setScrollTop(component, 60 * component.getLineHeight());

      const referenceRow = 100;
      const anchorOffset = () =>
        component.pixelPositionBeforeBlocksForRow(referenceRow) - component.getScrollTop();
      const initialOffset = anchorOffset();

      for (let i = 2; i <= 20; i++) {
        item.style.height = i * 90.5 + "px";
        component.invalidateBlockDecorationDimensions(editor.getDecorations({ type: "block" })[0]);
        await component.getNextUpdatePromise();
      }

      assertPixels(anchorOffset(), initialOffset, { tolerance: 0.001, strict: true });
    });

    it("pins the scroll anchor to a block decoration while its size is dragged", async () => {
      // Growing a block decoration whose top sits above the viewport displaces
      // everything below it, and the measure pass answers by holding the first
      // visible row still — which slides the decoration itself by exactly what
      // the growth added. Right for content that resized itself; wrong for a
      // hand on a resize handle, where the decoration is the one thing that
      // must not move. The pin makes the decoration the anchor instead, for
      // the length of the gesture.
      const { component, editor, element } = buildComponent({
        text: "line\n".repeat(200),
        rowsPerTile: 30,
        autoHeight: false,
        attach: true,
      });
      await setEditorHeightInLines(component, 20);

      // Above the viewport top (rows ~85+ are on screen below) but inside the
      // first rendered tile, so the item stays in the DOM and measurable.
      const marker = editor.markScreenPosition([60, 0], { invalidate: "never" });
      const item = document.createElement("div");
      item.style.width = "30px";
      item.style.height = "40px";
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        item,
        position: "after",
      });
      await component.getNextUpdatePromise();

      await setScrollTop(
        component,
        component.pixelPositionBeforeBlocksForRow(85) + component.getLineHeight() / 4,
      );

      const decorationTop = () =>
        item.getBoundingClientRect().top - element.getBoundingClientRect().top;
      const grow = async (height) => {
        item.style.height = `${height}px`;
        component.invalidateBlockDecorationDimensions(decoration);
        await component.getNextUpdatePromise();
      };

      // Unpinned: the first visible row holds its place, so the decoration
      // climbs out from under the pointer by everything the drag just added.
      const beforeGrowth = decorationTop();
      await grow(140);
      assertPixels(decorationTop(), beforeGrowth - 100, { tolerance: 0.5, strict: true });

      // Pinned: the decoration's own top is what holds, however many passes the
      // gesture takes.
      const pin = component.pinScrollAnchorToBlockDecoration(decoration);
      const pinnedTop = decorationTop();
      await grow(240);
      assertPixels(decorationTop(), pinnedTop, { tolerance: 0.5, strict: true });
      await grow(340);
      assertPixels(decorationTop(), pinnedTop, { tolerance: 0.5, strict: true });

      // Released, and the viewport top is in charge again.
      pin.dispose();
      const afterRelease = decorationTop();
      await grow(440);
      assertPixels(decorationTop(), afterRelease - 100, { tolerance: 0.5, strict: true });
    });

    it("does not scroll while a block containing the viewport top edge grows", async () => {
      // A tall block whose top is scrolled off while its bottom edge — the
      // resize handle — is still on screen. The top edge of the viewport is
      // inside the block, so growth extends the block entirely below that
      // edge: nothing above it moved, nothing scrolls, and the handle follows
      // the pointer without needing the pin.
      const { component, editor, element } = buildComponent({
        text: "line\n".repeat(200),
        rowsPerTile: 30,
        autoHeight: false,
        attach: true,
      });
      await setEditorHeightInLines(component, 20);

      const marker = editor.markScreenPosition([60, 0], { invalidate: "never" });
      const item = document.createElement("div");
      item.style.width = "30px";
      item.style.height = "400px";
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        item,
        position: "after",
      });
      await component.getNextUpdatePromise();

      // The block spans [61 lines, 61 lines + 400px); land the scroll position
      // inside it.
      await setScrollTop(component, 61 * component.getLineHeight() + 200);

      const scrollTopBefore = component.getScrollTop();
      const itemBottom = () =>
        item.getBoundingClientRect().bottom - element.getBoundingClientRect().top;
      const bottomBefore = itemBottom();

      item.style.height = "500px";
      component.invalidateBlockDecorationDimensions(decoration);
      await component.getNextUpdatePromise();

      assert.equal(component.getScrollTop(), scrollTopBefore);
      assertPixels(itemBottom(), bottomBefore + 100, { tolerance: 0.5, strict: true });
    });

    it("announces measured block decoration heights as a decoration update", async () => {
      // A consumer projecting rows to pixels — a scrollbar map — reads block
      // heights but cannot observe an off-screen element growing; the measure
      // pass is the only party that knows.
      const { component, editor } = buildComponent({
        text: "line\n".repeat(50),
        rowsPerTile: 3,
        autoHeight: false,
        attach: true,
      });
      await setEditorHeightInLines(component, 6);

      const marker = editor.markScreenPosition([0, 0], { invalidate: "never" });
      const item = document.createElement("div");
      item.style.width = "30px";
      item.style.height = "40px";
      editor.decorateMarker(marker, { type: "block", item, position: "after" });
      await component.getNextUpdatePromise();

      let updates = 0;
      const subscription = editor.onDidUpdateDecorations(() => updates++);

      // A growth measured by the pass announces itself.
      item.style.height = "80px";
      component.invalidateBlockDecorationDimensions(editor.getDecorations({ type: "block" })[0]);
      await component.getNextUpdatePromise();
      assert.equal(updates, 1);

      // A pass that measures the same height again stays silent.
      component.invalidateBlockDecorationDimensions(editor.getDecorations({ type: "block" })[0]);
      await component.getNextUpdatePromise();
      assert.equal(updates, 1);

      subscription.dispose();
    });
  });
});
