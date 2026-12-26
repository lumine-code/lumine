const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { conditionPromise, timeoutPromise: wait } = require("../../spec/helpers/async-spec-helpers");
const TextEditorComponent = require("../../src/editor/view/text-editor-component");
const TextEditorElement = require("../../src/editor/view/text-editor-element");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");
const { Point } = TextBuffer;
const { beginLayoutDrag } = require("../../src/workspace/layout/layout-drag");
const { beginLayoutResize } = require("../../src/ui/layout-resize");
const {
  assertPixels,
  widthForColumns,
  useEditorComponents,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  verifyCursorPosition,
  setScrollTop,
  queryOnScreenLineElements,
} = require("../helpers/editor-component");

describe("TextEditorComponent", () => {
  const { buildEditor, buildComponent, trackEditor } = useEditorComponents();

  describe("styling changes", () => {
    function buildWrappedEditor() {
      const view = buildComponent({ softWrapped: true, autoHeight: false });
      setEditorHeightInLines(view.component, 10);
      setEditorWidthInCharacters(view.component, 40);
      return view;
    }

    // The double/half/Korean width preconditions need a CJK-capable font;
    // the Linux CI job installs fonts-noto-cjk for this spec.
    it("updates the rendered content based on new measurements when the font dimensions change", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 1,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      editor.setCursorScreenPosition([1, 29], { autoscroll: false });
      await component.getNextUpdatePromise();

      let cursorNode = element.querySelector(".cursor");
      const initialBaseCharacterWidth = editor.getDefaultCharWidth();
      const initialDoubleCharacterWidth = editor.getDoubleWidthCharWidth();
      const initialHalfCharacterWidth = editor.getHalfWidthCharWidth();
      const initialKoreanCharacterWidth = editor.getKoreanCharWidth();
      const initialRenderedLineCount = queryOnScreenLineElements(element).length;
      const initialFontSize = parseInt(getComputedStyle(element).fontSize);

      assert.notEqual(initialKoreanCharacterWidth, undefined);
      assert.notEqual(initialDoubleCharacterWidth, undefined);
      assert.notEqual(initialHalfCharacterWidth, undefined);
      assert.notEqual(initialBaseCharacterWidth, undefined);
      assert.notEqual(initialDoubleCharacterWidth, initialBaseCharacterWidth);
      assert.notEqual(initialHalfCharacterWidth, initialBaseCharacterWidth);
      assert.notEqual(initialKoreanCharacterWidth, initialBaseCharacterWidth);
      verifyCursorPosition(component, cursorNode, 1, 29);

      element.style.fontSize = initialFontSize - 5 + "px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.ok(editor.getDefaultCharWidth() < initialBaseCharacterWidth);
      assert.ok(editor.getDoubleWidthCharWidth() < initialDoubleCharacterWidth);
      assert.ok(editor.getHalfWidthCharWidth() < initialHalfCharacterWidth);
      assert.ok(editor.getKoreanCharWidth() < initialKoreanCharacterWidth);
      assert.ok(queryOnScreenLineElements(element).length > initialRenderedLineCount);
      verifyCursorPosition(component, cursorNode, 1, 29);

      element.style.fontSize = initialFontSize + 10 + "px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.ok(editor.getDefaultCharWidth() > initialBaseCharacterWidth);
      assert.ok(editor.getDoubleWidthCharWidth() > initialDoubleCharacterWidth);
      assert.ok(editor.getHalfWidthCharWidth() > initialHalfCharacterWidth);
      assert.ok(editor.getKoreanCharWidth() > initialKoreanCharacterWidth);
      assert.ok(queryOnScreenLineElements(element).length < initialRenderedLineCount);
      verifyCursorPosition(component, cursorNode, 1, 29);
    });

    it("maintains the scrollTopRow and scrollLeftColumn when the font size changes", async () => {
      const { component, element } = buildComponent({
        rowsPerTile: 1,
        autoHeight: false,
      });
      // Set the initial line height to match that of the editor font size.
      element.style.lineHeight = Math.ceil(parseFloat(getComputedStyle(element).fontSize)) + "px";
      component.measureCharacterDimensions();
      await setEditorHeightInLines(component, 3);
      await setEditorWidthInCharacters(component, 20);
      component.setScrollTopRow(4);
      component.setScrollLeftColumn(10);
      await component.getNextUpdatePromise();

      const initialFontSize = parseInt(getComputedStyle(element).fontSize);
      element.style.fontSize = initialFontSize - 5 + "px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTopRow(), 4);

      element.style.fontSize = initialFontSize + 5 + "px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(component.getScrollTopRow(), 4);
    });

    it("keeps the viewport midpoint stable across a soft-wrap reflow when the cursor is not visible", async () => {
      const { component } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

      // Scroll into the middle of the document, leaving the cursor at the top
      // of the buffer and outside the viewport.
      await setScrollTop(component, Math.round(component.getMaxScrollTop() / 2));
      assert.ok(
        component.props.model.getCursorScreenPosition().row < component.getFirstVisibleRow(),
      );

      // Distance from the viewport top to the top of the row at the midpoint.
      const midPixel = component.getScrollTop() + component.getScrollContainerClientHeight() / 2;
      const midScreenRow = component.rowForPixelPosition(midPixel);
      const midBufferPosition = component.props.model.bufferPositionForScreenPosition([
        midScreenRow,
        0,
      ]);
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(midScreenRow) - component.getScrollTop();

      // Narrow the editor to force a soft-wrap reflow.
      await setEditorWidthInCharacters(component, 20);

      const newScreenRow =
        component.props.model.screenPositionForBufferPosition(midBufferPosition).row;
      const offsetAfter =
        component.pixelPositionBeforeBlocksForRow(newScreenRow) - component.getScrollTop();
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: component.getLineHeight(),
        strict: true,
      });
    });

    it("keeps a visible cursor stable across a soft-wrap reflow after a manual scroll", async () => {
      const { component, editor } = buildComponent({
        text: ("x".repeat(70) + "\n").repeat(30),
        softWrapped: true,
        autoHeight: false,
        smoothScrolling: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

      editor.setCursorBufferPosition([10, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      const cursorRow = editor.getCursorScreenPosition().row;
      await setScrollTop(
        component,
        component.pixelPositionBeforeBlocksForRow(cursorRow) - 2 * component.getLineHeight(),
      );

      // Manually scroll one row while leaving the cursor visible. Cursor
      // visibility, not this last action, determines the reflow anchor.
      assert.equal(component.applyWheelScroll(0, component.getLineHeight()), true);
      assert.ok(cursorRow >= component.getFirstVisibleRow());
      assert.ok(cursorRow <= component.getLastVisibleRow());
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();

      await setEditorWidthInCharacters(component, 20);

      const offsetAfter =
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: component.getLineHeight(),
        strict: true,
      });
    });

    it("keeps an unfocused editor stable when another editor on the same buffer edits above its viewport", async () => {
      const editor = buildEditor({ autoHeight: false });
      const { component } = buildComponent({ editor: editor.copy(), autoHeight: false });
      await setEditorHeightInLines(component, 6);
      await setEditorWidthInCharacters(component, 40);

      await setScrollTop(component, Math.round(component.getMaxScrollTop() / 2));

      const scrollTopBefore = component.getScrollTop();
      const lineHeight = component.getLineHeight();

      // Insert three lines at the very top of the shared buffer.
      editor.getBuffer().insert([0, 0], "one\ntwo\nthree\n");
      await component.getNextUpdatePromise();

      assertPixels(component.getScrollTop(), scrollTopBefore + 3 * lineHeight);
    });

    it("keeps the last line stable across a soft-wrap reflow when scrolled past the end", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      editor.update({ scrollPastEnd: true });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

      // Scroll to the very bottom so the last line sits in the top half of the
      // viewport (more than half a screen past the end).
      await setScrollTop(component, component.getMaxScrollTop());

      const lastRow = editor.getLastScreenRow();
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(lastRow) - component.getScrollTop();

      await setEditorWidthInCharacters(component, 20);

      const newLastRow = editor.getLastScreenRow();
      const offsetAfter =
        component.pixelPositionBeforeBlocksForRow(newLastRow) - component.getScrollTop();
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: component.getLineHeight(),
        strict: true,
      });
    });

    it("re-wraps immediately when the width changes outside a drag, even when softWrapDebounceInterval is set", async () => {
      const { component, editor } = buildWrappedEditor();

      editor.update({ softWrapDebounceInterval: 250 });
      const widthBefore = editor.getEditorWidthInChars();

      // A one-shot layout change — a dock toggle, a pane split, a package
      // resizing the client container — is already the final width, so the
      // interval never applies to it.
      await setEditorWidthInCharacters(component, 30);
      assert.ok(editor.getEditorWidthInChars() < widthBefore);
      assert.equal(component.softWrapDebounceTimer, null);
    });

    it("defers the soft-wrap reflow for the duration of a pane or dock resize drag", async () => {
      const { component, editor } = buildWrappedEditor();

      // Enable debouncing only after the initial layout has settled, so the
      // baseline width reflects the 40-character width.
      editor.update({ softWrapDebounceInterval: 250 });
      const widthBefore = editor.getEditorWidthInChars();

      // Stands for the resize handle running the gesture.
      const divider = beginLayoutDrag();
      try {
        // Every change while the button is held is abandoned by the next frame,
        // so none of them re-wraps.
        await setEditorWidthInCharacters(component, 30);
        assert.equal(editor.getEditorWidthInChars(), widthBefore);
        await setEditorWidthInCharacters(component, 20);
        assert.equal(editor.getEditorWidthInChars(), widthBefore);
        assert.notEqual(component.softWrapDebounceTimer, null);
      } finally {
        divider.dispose();
      }

      // Releasing the divider flushes synchronously rather than waiting out the
      // rest of the interval.
      assert.equal(component.softWrapDebounceTimer, null);
      assert.ok(editor.getEditorWidthInChars() < widthBefore);
    });

    it("re-wraps mid-drag once the width has held still for the debounce interval", async () => {
      const { component, editor } = buildWrappedEditor();

      editor.update({ softWrapDebounceInterval: 50 });
      const widthBefore = editor.getEditorWidthInChars();

      const divider = beginLayoutDrag();
      try {
        await setEditorWidthInCharacters(component, 20);
        assert.equal(editor.getEditorWidthInChars(), widthBefore);

        // Pausing the drag without releasing it still settles: the width has
        // stopped moving, so there is nothing left to coalesce.
        await conditionPromise(() => editor.getEditorWidthInChars() !== widthBefore);
        assert.ok(editor.getEditorWidthInChars() < widthBefore);
      } finally {
        divider.dispose();
      }
    });

    it("uses the configured wrap interval throughout continuous animation resizing", async () => {
      const { component, editor } = buildWrappedEditor();
      editor.update({ softWrapDebounceInterval: 1000 });
      const originalWidth = editor.getEditorWidthInChars();
      const resize = beginLayoutResize();
      try {
        await setEditorWidthInCharacters(component, 30);
        await setEditorWidthInCharacters(component, 20);
        assert.equal(editor.getEditorWidthInChars(), originalWidth);
        assert.notEqual(component.softWrapDebounceTimer, null);
      } finally {
        resize.dispose();
      }
      assert.equal(component.softWrapDebounceTimer, null);
      assert.ok(editor.getEditorWidthInChars() < originalWidth);
      assert.equal(
        editor.getEditorWidthInChars(),
        component.getScrollContainerClientWidthInBaseCharacters(),
      );
    });

    it("samples the final animation viewport before flushing pending wrap", async () => {
      const { component, editor, element } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
      editor.update({ softWrapDebounceInterval: 1000 });
      const resize = beginLayoutResize();
      try {
        await setEditorWidthInCharacters(component, 30);
        const intermediateWidth = component.getScrollContainerClientWidthInBaseCharacters();
        assert.notEqual(component.softWrapDebounceTimer, null);
        // Animation completion may run before the final ResizeObserver delivery.
        element.style.width = widthForColumns(component, 20);
        resize.dispose();
        assert.ok(editor.getEditorWidthInChars() < intermediateWidth);
        assert.equal(
          editor.getEditorWidthInChars(),
          component.getScrollContainerClientWidthInBaseCharacters(),
        );
        assert.equal(component.softWrapDebounceTimer, null);
      } finally {
        resize.dispose();
      }
    });

    it("settles a resize that ends before its first observer delivery", async () => {
      const { component, editor, element } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
      editor.update({ softWrapDebounceInterval: 1000 });
      const originalWidth = editor.getEditorWidthInChars();
      const resize = beginLayoutResize();
      element.style.width = widthForColumns(component, 20);
      resize.dispose();
      assert.ok(editor.getEditorWidthInChars() < originalWidth);
      assert.equal(
        editor.getEditorWidthInChars(),
        component.getScrollContainerClientWidthInBaseCharacters(),
      );
      assert.equal(component.softWrapDebounceTimer, null);
    });

    it("honors a zero wrap interval during animation resizing", async () => {
      const { component, editor } = buildWrappedEditor();
      editor.update({ softWrapDebounceInterval: 0 });
      const originalWidth = editor.getEditorWidthInChars();
      const resize = beginLayoutResize();
      try {
        await setEditorWidthInCharacters(component, 20);
        assert.ok(editor.getEditorWidthInChars() < originalWidth);
        assert.equal(component.softWrapDebounceTimer, null);
      } finally {
        resize.dispose();
      }
    });

    it("wraps a copied editor at its new pane's width immediately when softWrapDebounceInterval is set", () => {
      const { component, editor } = buildWrappedEditor();
      const sourceWidth = editor.getEditorWidthInChars();

      // Copy the editor into a narrower pane, as splitting a pane with
      // copyActiveItem does.
      const copy = editor.copy();
      trackEditor(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copy.update({ softWrapDebounceInterval: 50 });
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width = widthForColumns(component, 25);
      globalThis.attachToDOM(copyElement);

      // The copy must wrap at the narrower width on its first paint instead
      // of waiting out the debounce interval.
      assert.equal(copyComponent.softWrapDebounceTimer, null);
      assert.ok(copy.getEditorWidthInChars() < sourceWidth);
    });

    it("applies the initial soft-wrap synchronously even when softWrapDebounceInterval is set", () => {
      const { component, editor, element } = buildComponent({
        softWrapped: true,
        autoHeight: false,
        attach: false,
      });
      editor.update({ softWrapDebounceInterval: 50 });
      globalThis.attachToDOM(element);

      // Opening a file must wrap at the real width on the first paint; the
      // debounce only coalesces width changes while the editor stays visible.
      assert.equal(component.softWrapDebounceTimer, null);
      assert.equal(
        editor.getEditorWidthInChars(),
        component.getScrollContainerClientWidthInBaseCharacters(),
      );
    });

    it("re-wraps synchronously when the editor returns from the background with a new width", async () => {
      const { component, editor, element } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
      editor.update({ softWrapDebounceInterval: 50 });
      const widthBefore = editor.getEditorWidthInChars();

      // Hide the editor (background pane item) and narrow it while hidden.
      element.style.display = "none";
      component.didHide();
      element.style.width = widthForColumns(component, 20);

      // On reveal, the ResizeObserver measures the new size before the
      // IntersectionObserver delivers didShow; the reflow must land on the
      // reveal paint instead of waiting out the debounce interval.
      element.style.display = "";
      component.didResize();
      component.didShow();

      assert.equal(component.softWrapDebounceTimer, null);
      assert.ok(editor.getEditorWidthInChars() < widthBefore);
    });

    it("re-wraps synchronously when a moved editor re-attaches in a differently sized pane", async () => {
      const { component, editor, element } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
      editor.update({ softWrapDebounceInterval: 50 });
      const widthBefore = editor.getEditorWidthInChars();

      // Dragging a tab into a split detaches the element and re-attaches it
      // in a pane with a different width.
      element.remove();
      element.style.width = widthForColumns(component, 20);
      globalThis.attachToDOM(element);

      // The re-attached editor must wrap at the new pane's width on its first
      // paint, before the ResizeObserver has even fired.
      assert.equal(component.softWrapDebounceTimer, null);
      assert.ok(editor.getEditorWidthInChars() < widthBefore);
    });

    it("preserves the visual scroll position when copied into a pane with a different width", async () => {
      const { component, editor } = buildWrappedEditor();

      // Put the cursor mid-document and scroll it into view.
      editor.setCursorBufferPosition([12, 0]);
      await component.getNextUpdatePromise();
      const anchorBufferPosition = editor.getCursorBufferPosition();
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();

      // Copy the editor and display it in a narrower pane (different soft wrap).
      const copy = editor.copy();
      trackEditor(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width = widthForColumns(component, 25);
      globalThis.attachToDOM(copyElement);
      await conditionPromise(() => copyComponent.hasInitialMeasurements);

      // The anchored buffer position should keep the same offset from the top
      // of the viewport, even though the narrower width wraps lines differently.
      const copyScreenRow = copy.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        copyComponent.pixelPositionBeforeBlocksForRow(copyScreenRow) - copyComponent.getScrollTop();
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: 2 * copyComponent.getLineHeight(),
        strict: true,
      });
    });

    it("restores a portable view state in a pane with a different width", async () => {
      const { component, editor } = buildWrappedEditor();

      editor.setCursorBufferPosition([12, 0]);
      await component.getNextUpdatePromise();
      const anchorBufferPosition = editor.getCursorBufferPosition();
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();
      const state = JSON.parse(JSON.stringify(editor.serializeViewState()));
      assert.equal(state.scrollAnchor.type, "row");
      component.element.remove();

      const restoredEditor = buildEditor({
        text: editor.getText(),
        softWrapped: true,
        autoHeight: false,
      });
      const restoredElement = restoredEditor.getElement();
      const restoredComponent = restoredEditor.component;
      restoredEditor.restoreViewState(state);
      restoredElement.style.height = component.getLineHeight() * 10 + "px";
      restoredElement.style.width = widthForColumns(component, 25);
      globalThis.attachToDOM(restoredElement);
      await conditionPromise(() => restoredComponent.hasInitialMeasurements);

      const restoredScreenRow =
        restoredEditor.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        restoredComponent.pixelPositionBeforeBlocksForRow(restoredScreenRow) -
        restoredComponent.getScrollTop();
      assert.ok(isEqual(restoredEditor.getCursorBufferPosition(), anchorBufferPosition));
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: 2 * restoredComponent.getLineHeight(),
        strict: true,
      });
    });

    for (const [cursorAtEnd, legacyState] of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      it(`restores past-end scrolling from ${legacyState ? "legacy" : "current"} state with a ${cursorAtEnd ? "row" : "bottom"} anchor`, async (t) => {
        const { component, editor } = buildComponent({
          text: "abcdefghij ".repeat(8).trim().concat("\n").repeat(30),
          softWrapped: true,
          autoHeight: false,
        });
        editor.update({ scrollPastEnd: true });
        await setEditorHeightInLines(component, 10);
        await setEditorWidthInCharacters(component, 40);
        if (cursorAtEnd) editor.setCursorBufferPosition(editor.getEofBufferPosition());
        await setScrollTop(component, component.getMaxScrollTop() - component.getLineHeight() / 4);

        const state = JSON.parse(JSON.stringify(editor.serialize()));
        if (legacyState) delete state.scrollPastEnd;
        const anchor = state.viewState.scrollAnchor;
        assert.equal(anchor.type, cursorAtEnd ? "row" : "bottom");
        component.element.remove();
        const restoredBuffer = await TextBuffer.deserialize(editor.buffer.serialize());
        const getConfig = t.mock.fn(() => true);
        const restoredEditor = TextEditor.deserialize(state, {
          assert: lumine.assert,
          project: { bufferForIdSync: () => restoredBuffer },
          config: { get: getConfig },
        });
        trackEditor(restoredEditor);
        if (legacyState) {
          assert.deepEqual(globalThis.callArgs(getConfig), [
            [
              "editor.scrollPastEnd",
              {
                scope: restoredBuffer.getLanguageMode().rootScopeDescriptor,
              },
            ],
          ]);
        } else {
          assert.equal(getConfig.mock.callCount(), 0);
        }
        const restoredElement = restoredEditor.getElement();
        const restoredComponent = restoredEditor.component;
        restoredElement.style.height = component.getLineHeight() * 10 + "px";
        restoredElement.style.width = widthForColumns(component, 25);
        globalThis.attachToDOM(restoredElement);
        await conditionPromise(() => restoredComponent.hasInitialMeasurements);

        assert.equal(restoredEditor.getScrollPastEnd(), true);
        if (anchor.type === "bottom") {
          assertPixels(
            restoredComponent.getMaxScrollTop() - restoredComponent.getScrollTop(),
            anchor.bottomOffset,
          );
        } else {
          const row = restoredEditor.screenPositionForBufferPosition(anchor.bufferPosition).row;
          assertPixels(
            restoredComponent.pixelPositionBeforeBlocksForRow(row) -
              restoredComponent.getScrollTop(),
            anchor.offset,
          );
        }
        assert.ok(
          restoredComponent.getScrollTop() >
            restoredComponent.getContentHeight() -
              restoredComponent.getScrollContainerClientHeight(),
        );
      });
    }

    it("preserves the past-end scroll position when copied into a pane with a different width", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      editor.update({ scrollPastEnd: true });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

      // Put the cursor on the last line (so a copy doesn't autoscroll away from
      // it) and scroll into the past-end zone.
      editor.setCursorBufferPosition(editor.getEofBufferPosition());
      await setScrollTop(component, component.getMaxScrollTop());

      const lastRow = editor.getLastScreenRow();
      const anchorBufferPosition = editor.bufferPositionForScreenPosition([lastRow, 0]);
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(lastRow) - component.getScrollTop();

      const copy = editor.copy();
      trackEditor(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width = widthForColumns(component, 25);
      globalThis.attachToDOM(copyElement);
      await conditionPromise(() => copyComponent.hasInitialMeasurements);

      // The last line should keep the same offset from the viewport top, with
      // the past-end zone reproduced below it.
      const copyLastRow = copy.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        copyComponent.pixelPositionBeforeBlocksForRow(copyLastRow) - copyComponent.getScrollTop();
      assertPixels(offsetAfter, offsetBefore, {
        tolerance: 2 * copyComponent.getLineHeight(),
        strict: true,
      });
    });

    it("gracefully handles the editor being hidden after a styling change", async () => {
      // Seems to make this test less flaky.
      await wait(0);

      const { component, element } = buildComponent({
        autoHeight: false,
      });
      element.style.fontSize = parseInt(getComputedStyle(element).fontSize) + 5 + "px";
      TextEditor.didUpdateStyles();
      element.style.display = "none";
      await component.getNextUpdatePromise();
    });

    it("resolves getNextUpdatePromise when the component is hidden before a scheduled update flushes", async () => {
      const { component, element } = buildComponent({ autoHeight: false });

      element.style.width = "50px";
      component.scheduleUpdate(); // schedules an update while the component is visible
      // Actually hide the element: the width change also queues an
      // IntersectionObserver recomputation, and a still-intersecting element
      // would race a didShow() against the assertion below.
      element.style.display = "none";
      component.didHide(); // hidden before the scheduled update flushes

      // The bailed-out update must resolve the promise rather than leak it;
      // a component that is never shown again would otherwise hang callers
      // forever.
      await component.getNextUpdatePromise();
      assert.equal(component.visible, false);

      // Showing the component again performs the deferred update normally.
      element.style.display = "";
      component.didShow();
      assert.equal(component.visible, true);
    });

    it("does not throw an exception when the editor is soft-wrapped and changing the font size changes also the longest screen line", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      editor.setText(
        "Lorem ipsum dolor sit amet, consectetur adipisicing elit, sed do\n" +
          "eiusmod tempor incididunt ut labore et dolore magna" +
          "aliqua. Ut enim ad minim veniam, quis nostrud exercitation",
      );
      editor.setSoftWrapped(true);
      await setEditorHeightInLines(component, 2);
      await setEditorWidthInCharacters(component, 56);
      await setScrollTop(component, 3 * component.getLineHeight());

      element.style.fontSize = "20px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
    });

    it("updates the width of the lines div based on the longest screen line", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 1,
        autoHeight: false,
      });
      editor.setText(
        "Lorem ipsum dolor sit\n" +
          "amet, consectetur adipisicing\n" +
          "elit, sed do\n" +
          "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation",
      );
      await setEditorHeightInLines(component, 2);

      element.style.fontSize = "20px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();

      // Capture the width of the lines before requesting the width of
      // longest line, because making that request forces a DOM update
      const actualWidth = element.querySelector(".lines").style.width;
      const expectedWidth = Math.ceil(
        component.pixelPositionForScreenPosition(Point(3, Infinity)).left +
          component.getBaseCharacterWidth(),
      );
      assert.equal(actualWidth, expectedWidth + "px");
    });
  });

  describe("synchronous updates", () => {
    let editorElementWasUpdatedSynchronously;

    beforeEach(() => {
      editorElementWasUpdatedSynchronously = TextEditorElement.prototype.updatedSynchronously;
    });

    afterEach(() => {
      TextEditorElement.prototype.setUpdatedSynchronously(editorElementWasUpdatedSynchronously);
    });

    it("updates synchronously when updatedSynchronously is true", () => {
      const editor = buildEditor();
      const { element } = new TextEditorComponent({
        model: editor,
        updatedSynchronously: true,
      });
      globalThis.attachToDOM(element);

      editor.setText("Lorem ipsum dolor");
      assert.ok(
        isEqual(
          queryOnScreenLineElements(element).map((l) => l.textContent),
          [editor.lineTextForScreenRow(0)],
        ),
      );
    });

    it("does not throw an exception on attachment when setting the soft-wrap column", (t) => {
      const { element, editor } = buildComponent({
        width: 435,
        attach: false,
        updatedSynchronously: true,
      });
      editor.setSoftWrapped(true);
      const onError = t.mock.fn();
      window.addEventListener("error", onError);
      t.after(() => window.removeEventListener("error", onError));
      globalThis.attachToDOM(element); // should not throw an exception
      assert.equal(onError.mock.callCount(), 0);
    });

    it("updates synchronously when creating a component via TextEditor and TextEditorElement.prototype.updatedSynchronously is true", () => {
      TextEditorElement.prototype.setUpdatedSynchronously(true);
      const editor = buildEditor();
      const element = editor.element;
      globalThis.attachToDOM(element);

      editor.setText("Lorem ipsum dolor");
      assert.ok(
        isEqual(
          queryOnScreenLineElements(element).map((l) => l.textContent),
          [editor.lineTextForScreenRow(0)],
        ),
      );
    });

    it("measures dimensions synchronously when measureDimensions is called on the component", () => {
      TextEditorElement.prototype.setUpdatedSynchronously(true);
      const editor = buildEditor({ autoHeight: false });
      const element = editor.element;
      globalThis.attachToDOM(element);

      element.style.height = "100px";
      assert.notEqual(element.component.getClientContainerHeight(), 100);
      element.component.measureDimensions();
      assert.equal(element.component.getClientContainerHeight(), 100);
    });
  });
});
