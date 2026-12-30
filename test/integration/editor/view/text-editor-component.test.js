const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  conditionPromise,
  timeoutPromise: wait,
} = require("../../../../spec/helpers/async-spec-helpers");
const createRandom = require("../../../../spec/helpers/seeded-random");
const { getRandomBufferRange, buildRandomLines } = require("../../../../spec/helpers/random");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");
const TextEditor = require("../../../../src/editor/text-editor");
const { Point } = require("../../../../src/buffer/text-buffer");
const {
  assertPixels,
  assertCssPixels,
  useEditorComponents,
  SAMPLE_TEXT,
  SCROLLBAR_SIZE,
  getEditorWidthInBaseCharacters,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  verifyCursorPosition,
  clientTopForLine,
  clientLeftForCharacter,
  lineNumberNodeForScreenRow,
  lineNodeForScreenRow,
  setScrollTop,
  setScrollLeft,
  queryOnScreenLineElements,
} = require("../../../helpers/editor-component");

function getHorizontalScrollbarHeight(component) {
  const element = component.refs.horizontalScrollbar.element;
  return element.classList.contains("is-scrollable") ? element.getBoundingClientRect().height : 0;
}

function getVerticalScrollbarWidth(component) {
  const element = component.refs.verticalScrollbar.element;
  return element.classList.contains("is-scrollable") ? element.getBoundingClientRect().width : 0;
}

function queryOnScreenLineNumberElements(element) {
  return Array.from(element.querySelectorAll(".line-number:not(.dummy)"));
}

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

  describe("rendering", () => {
    describe("scrollbar layout", () => {
      function primaryItem(element, content = element) {
        const itemViews = document.createElement("div");
        itemViews.className = "item-views";
        itemViews.appendChild(content);
        globalThis.attachToDOM(itemViews);
        return itemViews;
      }

      it("reserves custom rail space in standalone editors", () => {
        const { component } = buildComponent({ width: 100, height: 100 });
        assert.equal(component.getScrollbarLayout(), "gutter");
        assert.equal(component.refs.scrollContainer.classList.contains("is-gutter"), true);
        assert.equal(component.refs.scrollContainer.classList.contains("is-document"), false);
        assertPixels(
          component.getScrollContainerClientWidth(),
          component.getScrollContainerWidth() - component.getVerticalScrollbarWidth(),
        );
        assertPixels(
          component.getScrollContainerClientHeight(),
          100 - component.getHorizontalScrollbarHeight(),
        );
        assert.equal(
          component.getContentViewportWidth(),
          component.getScrollContainerClientWidth(),
        );
        assert.equal(
          component.getContentViewportHeight(),
          component.getScrollContainerClientHeight(),
        );
        assert.equal(component.getScrollWidth(), component.getContentWidth());
        assert.equal(component.getScrollHeight(), component.getContentHeight());
        assert.equal(
          component.refs.verticalScrollbar.props.viewportExtent,
          component.getScrollContainerClientHeight(),
        );
      });

      it("uses an overlay only for the primary workspace editor", () => {
        const { component, element } = buildComponent({ attach: false, width: 100, height: 100 });
        primaryItem(element);
        assert.equal(component.getScrollbarLayout(), "overlay");
        assert.equal(component.refs.scrollContainer.classList.contains("is-document"), true);
        assert.equal(component.getScrollContainerClientHeight(), 100);
        assertPixels(
          component.getScrollContainerClientWidth(),
          100 - component.getGutterContainerWidth(),
        );
        assert.equal(
          component.getContentViewportWidth(),
          component.getScrollContainerClientWidth() - component.getVerticalScrollbarWidth(),
        );
      });

      it("uses the semantic kind for center panel visibility and the document separator", () => {
        const { component, element } = buildComponent({ attach: false, width: 100, height: 100 });
        const itemViews = primaryItem(element);
        const classes = component.refs.scrollContainer.classList;
        assert.equal(classes.contains("is-document"), true);
        assert.equal(classes.contains("is-persistent"), true);
        element.dataset.scrollbarKind = "panel";
        assert.equal(component.getScrollbarLayout(), "overlay");
        assert.equal(classes.contains("is-document"), false);
        assert.equal(classes.contains("is-hover"), true);
        assert.equal(classes.contains("is-persistent"), false);
        element.dataset.scrollbarKind = "document";
        assert.equal(classes.contains("is-document"), true);
        assert.equal(classes.contains("is-persistent"), true);
        itemViews.dataset.scrollbarKind = "panel";
        delete element.dataset.scrollbarKind;
        assert.equal(classes.contains("is-document"), false);
        assert.equal(classes.contains("is-hover"), true);
        const port = document.createElement("div");
        port.style.overflow = "auto";
        itemViews.insertBefore(port, element);
        port.moveBefore(element, null);
        assert.equal(component.getScrollbarLayout(), "gutter");
        assert.equal(classes.contains("is-document"), false);
        assert.equal(classes.contains("is-persistent"), true);
      });

      it("keeps an embedded editor in a panel scrollport in its own reserved gutter", () => {
        const { component, element } = buildComponent({ attach: false, width: 100, height: 100 });
        const panel = document.createElement("div");
        const port = document.createElement("div");
        port.style.overflow = "auto";
        port.appendChild(element);
        panel.appendChild(port);
        primaryItem(element, panel);
        assert.equal(component.getScrollbarLayout(), "gutter");
        assert.equal(component.refs.scrollContainer.classList.contains("is-persistent"), true);
        assert.equal(component.refs.scrollContainer.classList.contains("is-document"), false);
        assertPixels(component.getScrollContainerClientHeight(), 90);
      });

      it("clips a long single line before an unused reserved vertical rail", () => {
        const { component, element } = buildComponent({
          text: "long line ".repeat(100),
          width: 200,
          height: 100,
        });
        assert.equal(component.canScrollVertically(), false);
        assert.equal(component.canScrollHorizontally(), true);
        const container = component.refs.scrollContainer.getBoundingClientRect();
        const viewport = component.refs.contentViewport.getBoundingClientRect();
        assertPixels(viewport.right, container.right - component.getVerticalScrollbarWidth());
        assertPixels(viewport.bottom, container.bottom - component.getHorizontalScrollbarHeight());
        const x = container.right - 2;
        const y = container.top + component.getLineHeight() / 2;
        const reservedHit = document.elementFromPoint(x, y);
        assert.equal(component.refs.content.contains(reservedHit), false);
        element.dataset.scrollbarLayout = "overlay";
        assertPixels(component.refs.contentViewport.getBoundingClientRect().right, container.right);
        assert.equal(component.refs.content.contains(document.elementFromPoint(x, y)), true);
        element.dataset.scrollbar = "hover";
        assert.equal(component.refs.scrollContainer.classList.contains("is-persistent"), false);
        assert.equal(component.refs.scrollContainer.classList.contains("is-hover"), true);
        element.classList.add("disable-animations");
        element.style.transform = "translateX(-10000px)";
        element.focus();
        assert.equal(element.contains(document.activeElement), true);
        const horizontalRail = component.refs.horizontalScrollbar.element;
        assert.equal(getComputedStyle(horizontalRail).opacity, "0");
        assert.equal(getComputedStyle(horizontalRail).pointerEvents, "none");
        assert.equal(lumine.scrollbars.reveal(element), true);
        assert.equal(getComputedStyle(horizontalRail).opacity, "1");
        assert.equal(getComputedStyle(horizontalRail).pointerEvents, "auto");
        element.dataset.scrollbar = "always";
        assert.equal(component.refs.scrollContainer.classList.contains("is-persistent"), true);
      });

      it("reclassifies placement changes without a size change and publishes the layout", () => {
        const { component, element } = buildComponent({ attach: false, width: 100, height: 100 });
        const itemViews = primaryItem(element);
        const geometries = [];
        const subscription = element.onDidChangeScrollGeometry((geometry) =>
          geometries.push(geometry),
        );
        const popup = document.createElement("div");
        popup.className = "popover";
        itemViews.insertBefore(popup, element);
        popup.moveBefore(element, null);
        assert.equal(component.getScrollbarLayout(), "gutter");
        assert.equal(geometries.at(-1).layout, "gutter");
        assert.equal(
          component.getContentViewportWidth(),
          component.getScrollContainerClientWidth(),
        );
        itemViews.moveBefore(element, popup);
        assert.equal(component.getScrollbarLayout(), "overlay");
        assert.equal(geometries.at(-1).layout, "overlay");
        subscription.dispose();
      });

      it("publishes an inherited layout change when the next update only blinks cursors", async () => {
        const { component, element } = buildComponent({ attach: false, width: 100, height: 100 });
        const itemViews = primaryItem(element);
        const geometries = [];
        const subscription = element.onDidChangeScrollGeometry((geometry) =>
          geometries.push(geometry),
        );
        assert.equal(component.getScrollbarLayout(), "overlay");
        itemViews.dataset.scrollbarLayout = "gutter";
        component.scheduleUpdate(true);
        await component.getNextUpdatePromise();
        assert.equal(component.getScrollbarLayout(), "gutter");
        assert.equal(component.refs.scrollContainer.classList.contains("is-gutter"), true);
        assert.equal(component.refs.contentViewport.style.right, "10px");
        assert.equal(geometries.at(-1).layout, "gutter");
        subscription.dispose();
      });

      it("preserves wrapping and end positions across gutter and overlay layouts", async () => {
        const { component, element, editor } = buildComponent({
          text: "long line ".repeat(30) + "\n" + "row\n".repeat(50),
          width: 200,
          height: 100,
        });
        await editor.update({ softWrapped: true });
        const wrapColumn = editor.getEditorWidthInChars();
        const rowCount = editor.getScreenLineCount();
        element.dataset.scrollbarLayout = "overlay";
        assert.equal(component.getScrollbarLayout(), "overlay");
        assert.equal(editor.getEditorWidthInChars(), wrapColumn);
        assert.equal(editor.getScreenLineCount(), rowCount);
        await editor.update({ softWrapped: false });
        const maximum = [component.getMaxScrollLeft(), component.getMaxScrollTop()];
        element.dataset.scrollbarLayout = "gutter";
        assert.deepEqual([component.getMaxScrollLeft(), component.getMaxScrollTop()], maximum);
        await setScrollLeft(component, maximum[0]);
        await setScrollTop(component, maximum[1]);
        assertPixels(component.getScrollRight(), component.getContentWidth());
        assertPixels(component.getScrollBottom(), component.getContentHeight());
      });
    });

    it("renders lines and line numbers for the visible region", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });

      assert.equal(queryOnScreenLineNumberElements(element).length, 13);
      assert.equal(queryOnScreenLineElements(element).length, 13);

      element.style.height = 4 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 9);
      assert.equal(queryOnScreenLineElements(element).length, 9);

      await setScrollTop(component, 5 * component.getLineHeight());

      // After scrolling down beyond > 3 rows, the order of line numbers and lines
      // in the DOM is a bit weird because the first tile is recycled to the bottom
      // when it is scrolled out of view
      assert.deepEqual(
        queryOnScreenLineNumberElements(element).map((element) => element.textContent.trim()),
        ["10", "11", "12", "4", "5", "6", "7", "8", "9"],
      );
      assert.deepEqual(
        queryOnScreenLineElements(element).map((element) => element.dataset.screenRow),
        ["9", "10", "11", "3", "4", "5", "6", "7", "8"],
      );
      assert.deepEqual(
        queryOnScreenLineElements(element).map((element) => element.textContent),
        [
          editor.lineTextForScreenRow(9),
          " ", // this line is blank in the model, but we render a space to prevent the line from collapsing vertically
          editor.lineTextForScreenRow(11),
          editor.lineTextForScreenRow(3),
          editor.lineTextForScreenRow(4),
          editor.lineTextForScreenRow(5),
          editor.lineTextForScreenRow(6),
          editor.lineTextForScreenRow(7),
          editor.lineTextForScreenRow(8),
        ],
      );

      await setScrollTop(component, 2.5 * component.getLineHeight());
      assert.deepEqual(
        queryOnScreenLineNumberElements(element).map((element) => element.textContent.trim()),
        ["1", "2", "3", "4", "5", "6", "7", "8", "9"],
      );
      assert.deepEqual(
        queryOnScreenLineElements(element).map((element) => element.dataset.screenRow),
        ["0", "1", "2", "3", "4", "5", "6", "7", "8"],
      );
      assert.deepEqual(
        queryOnScreenLineElements(element).map((element) => element.textContent),
        [
          editor.lineTextForScreenRow(0),
          editor.lineTextForScreenRow(1),
          editor.lineTextForScreenRow(2),
          editor.lineTextForScreenRow(3),
          editor.lineTextForScreenRow(4),
          editor.lineTextForScreenRow(5),
          editor.lineTextForScreenRow(6),
          editor.lineTextForScreenRow(7),
          editor.lineTextForScreenRow(8),
        ],
      );
    });

    it("bases the width of the lines div on the width of the longest initially-visible screen line", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 2,
        height: 20,
        width: 100,
      });

      {
        assert.equal(editor.getApproximateLongestScreenRow(), 3);
        const expectedWidth = Math.ceil(
          component.pixelPositionForScreenPosition(Point(3, Infinity)).left +
            component.getBaseCharacterWidth(),
        );
        assert.equal(element.querySelector(".lines").style.width, expectedWidth + "px");
      }

      {
        // Get the next update promise synchronously here to ensure we don't
        // miss the update while polling the condition.
        const nextUpdatePromise = component.getNextUpdatePromise();
        // Drive the requestIdleCallback-scheduled background work directly: a
        // loaded CI renderer can starve idle callbacks (or grant them sub-2ms
        // deadlines, below the display layer's minimum chunk) for longer than
        // any reasonable poll timeout.
        await conditionPromise(() => {
          editor.doBackgroundWork({ didTimeout: false, timeRemaining: () => 100 });
          return editor.getApproximateLongestScreenRow() === 6;
        });
        await nextUpdatePromise;

        // Capture the width of the lines before requesting the width of
        // longest line, because making that request forces a DOM update
        const actualWidth = element.querySelector(".lines").style.width;
        const expectedWidth = Math.ceil(
          component.pixelPositionForScreenPosition(Point(6, Infinity)).left +
            component.getBaseCharacterWidth(),
        );
        assert.equal(actualWidth, expectedWidth + "px");
      }

      {
        // Make sure we do not throw an error if a synchronous update is
        // triggered before measuring the longest line from a
        // previously-scheduled update.
        editor.getBuffer().insert(Point(12, Infinity), "x".repeat(100));
        assert.equal(editor.getLongestScreenRow(), 12);

        TextEditorComponent.getScheduler().readDocument(() => {
          // This will happen before the measurement phase of the update
          // triggered above.
          component.pixelPositionForScreenPosition(Point(11, Infinity));
        });

        await component.getNextUpdatePromise();
      }
    });

    it("sizes text independently of the widest row while keeping full-width line decorations", () => {
      const { component, editor } = buildComponent({
        text: "abcdefgh  \n\n" + "x".repeat(100),
        width: 280,
        height: 130,
        softWrapped: false,
      });
      const marker = editor.markBufferPosition([0, 0]);
      editor.decorateMarker(marker, { type: "line", class: "decorated-row" });
      component.updateSync();
      const row = lineNodeForScreenRow(component, 0);
      const text = row.firstElementChild;
      const node = text.firstChild;
      const width = text.getBoundingClientRect().width;
      const original = row.getBoundingClientRect().width;
      const end = component.pixelPositionForScreenPosition(Point(0, 10));
      assert.equal(getComputedStyle(text).display, "inline-block");
      assertPixels(width, end.left);
      assert.ok(width < original);
      const check = () => {
        assert.equal(lineNodeForScreenRow(component, 0), row);
        assert.ok(row.classList.contains("decorated-row"));
        assert.equal(text.firstChild, node);
        assert.equal(text.textContent, "abcdefgh  ");
        assert.equal(text.getBoundingClientRect().width, width);
        assertPixels(row.getBoundingClientRect().width, component.getScrollWidth());
        assertPixels(lineNodeForScreenRow(component, 1).offsetHeight, component.getLineHeight());
        assert.deepEqual(component.screenPositionForPixelPosition(end).serialize(), [0, 10]);
      };
      editor.getBuffer().insert(Point(2, 100), "x".repeat(40));
      component.updateSync();
      assert.ok(row.getBoundingClientRect().width > original);
      check();
      editor.undo();
      component.updateSync();
      assert.equal(row.getBoundingClientRect().width, original);
      check();
    });

    it("sizes only editor-owned text even when an embedded block has numbered lines", () => {
      const { component, editor } = buildComponent({ text: "one\ntwo\nthree", height: 240 });
      const block = document.createElement("section");
      const foreign = document.createElement("div");
      foreign.className = "line";
      foreign.dataset.screenRow = "19";
      const label = document.createElement("span");
      label.textContent = "widget line";
      foreign.append(label);
      block.append(foreign);
      editor.decorateMarker(editor.markBufferPosition([1, 0]), {
        type: "block",
        position: "after",
        item: block,
      });
      component.updateSync();
      assert.ok(label.isConnected);
      assert.equal(getComputedStyle(label).display, "inline");
      const content = component.lineComponentForRow(1).element.firstElementChild;
      assert.equal(getComputedStyle(content).display, "inline-block");
      editor.getBuffer().insert([0, 0], "inserted\n");
      component.updateSync();
      assert.equal(getComputedStyle(label).display, "inline");
      const moved = component.lineComponentForRow(2).element.firstElementChild;
      assert.equal(getComputedStyle(moved).display, "inline-block");
    });

    it("re-renders lines when their height changes", async () => {
      const { component, element } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      element.style.height = 4 * component.measurements.lineHeight + "px";
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 9);
      assert.equal(queryOnScreenLineElements(element).length, 9);

      element.style.lineHeight = "2.0";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 6);
      assert.equal(queryOnScreenLineElements(element).length, 6);

      element.style.lineHeight = "0.7";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 12);
      assert.equal(queryOnScreenLineElements(element).length, 12);

      element.style.lineHeight = "0.05";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 13);
      assert.equal(queryOnScreenLineElements(element).length, 13);

      element.style.lineHeight = "0";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 13);
      assert.equal(queryOnScreenLineElements(element).length, 13);

      element.style.lineHeight = "1";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineNumberElements(element).length, 9);
      assert.equal(queryOnScreenLineElements(element).length, 9);
    });

    it("makes the content at least as tall as the scroll container client height", async () => {
      const { component, editor } = buildComponent({
        text: "a".repeat(100),
        width: 50,
        height: 100,
      });
      assert.equal(component.refs.content.offsetHeight, component.getScrollContainerClientHeight());

      editor.setText("a\n".repeat(30));
      await component.getNextUpdatePromise();
      assert.ok(component.refs.content.offsetHeight > 100);
      assertPixels(component.refs.content.offsetHeight, component.getContentHeight());
    });

    it("honors the scrollPastEnd option by adding empty space equivalent to the clientHeight to the end of the content area", async () => {
      const { component, editor } = buildComponent({
        autoHeight: false,
        autoWidth: false,
      });

      await editor.update({ scrollPastEnd: true });
      await setEditorHeightInLines(component, 6);

      // scroll to end
      await setScrollTop(component, Infinity);
      assert.equal(component.getFirstVisibleRow(), editor.getScreenLineCount() - 3);

      editor.update({ scrollPastEnd: false });
      await component.getNextUpdatePromise(); // wait for scrollable content resize
      assert.equal(component.getFirstVisibleRow(), editor.getScreenLineCount() - 6);

      // Always allows at least 3 lines worth of overscroll if the editor is short
      await setEditorHeightInLines(component, 2);
      await editor.update({ scrollPastEnd: true });
      await setScrollTop(component, Infinity);
      assert.equal(component.getFirstVisibleRow(), editor.getScreenLineCount() + 1);
    });

    it("does not fire onDidChangeScrollTop listeners when assigning the same maximal value and the content height has fractional pixels (regression)", async () => {
      const { component, element, editor } = buildComponent({
        autoHeight: false,
        autoWidth: false,
      });
      await setEditorHeightInLines(component, 3);

      // Force a fractional content height with a block decoration
      const item = document.createElement("div");
      item.style.height = "10.6px";
      editor.decorateMarker(editor.markBufferPosition([0, 0]), {
        type: "block",
        item,
      });
      await component.getNextUpdatePromise();

      component.setScrollTop(Infinity);
      element.onDidChangeScrollTop((_newScrollTop) => {
        throw new Error("Scroll top should not have changed");
      });
      component.setScrollTop(component.getScrollTop());
    });

    it("gives the line number tiles an explicit width and height", async () => {
      const { component, editor } = buildComponent({ rowsPerTile: 3 });

      const lineNumberGutterElement = component.refs.gutterContainer.refs.lineNumberGutter.element;
      assertPixels(lineNumberGutterElement.offsetHeight, component.getScrollHeight());

      for (const child of lineNumberGutterElement.children) {
        assert.equal(child.offsetWidth, lineNumberGutterElement.offsetWidth);
        if (!child.classList.contains("line-number")) {
          for (const lineNumberElement of child.children) {
            assert.equal(lineNumberElement.offsetWidth, lineNumberGutterElement.offsetWidth);
          }
        }
      }

      editor.setText("x\n".repeat(99));
      await component.getNextUpdatePromise();
      assertPixels(lineNumberGutterElement.offsetHeight, component.getScrollHeight());
      for (const child of lineNumberGutterElement.children) {
        assert.equal(child.offsetWidth, lineNumberGutterElement.offsetWidth);
        if (!child.classList.contains("line-number")) {
          for (const lineNumberElement of child.children) {
            assert.equal(lineNumberElement.offsetWidth, lineNumberGutterElement.offsetWidth);
          }
        }
      }
    });

    it("keeps adjacent row tiles in one pixel-snapping space", () => {
      const { component } = buildComponent({ rowsPerTile: 3 });

      const linesTile = lineNodeForScreenRow(component, 0).parentElement;
      const lineNumbersTile = lineNumberNodeForScreenRow(component, 0).parentElement;

      // Layout or paint containment on an individual tile makes Chromium
      // rasterize a fractional shared edge twice. A translucent full-line
      // decoration then shows a one-pixel dark seam at every affected tile
      // boundary. The complete lines and gutter layers own containment; each
      // row tile must retain only style containment.
      for (const tile of [linesTile, lineNumbersTile]) {
        const containment = tile.style.contain.split(/\s+/);
        assert.ok(!containment.includes("layout"));
        assert.ok(!containment.includes("paint"));
      }
    });

    it("keeps the number of tiles stable when the visible line count changes during vertical scrolling", async () => {
      const { component } = buildComponent({
        rowsPerTile: 3,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 5.5);
      assert.equal(component.refs.lineTiles.children.length, 3 + 2); // account for cursors and highlights containers

      await setScrollTop(component, 0.5 * component.getLineHeight());
      assert.equal(component.refs.lineTiles.children.length, 3 + 2); // account for cursors and highlights containers

      await setScrollTop(component, 1 * component.getLineHeight());
      assert.equal(component.refs.lineTiles.children.length, 3 + 2); // account for cursors and highlights containers
    });

    it("recycles tiles on resize", async () => {
      const { component } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 7);
      await setScrollTop(component, 3.5 * component.getLineHeight());
      const lineNode = lineNodeForScreenRow(component, 7);
      await setEditorHeightInLines(component, 4);
      assert.equal(lineNodeForScreenRow(component, 7), lineNode);
    });

    it("updates lines numbers when a row's foldability changes (regression)", async () => {
      const { component, editor } = buildComponent({ text: "abc\n" });
      editor.setCursorBufferPosition([1, 0]);
      await component.getNextUpdatePromise();
      assert.equal(lineNumberNodeForScreenRow(component, 0).classList.contains("foldable"), false);

      editor.insertText("  def");
      await component.getNextUpdatePromise();
      assert.equal(lineNumberNodeForScreenRow(component, 0).classList.contains("foldable"), true);

      editor.undo();
      await component.getNextUpdatePromise();
      assert.equal(lineNumberNodeForScreenRow(component, 0).classList.contains("foldable"), false);
    });

    it("shows the foldable icon on the last screen row of a buffer row that can be folded", async () => {
      const { component } = buildComponent({
        text: "abc\n  de\nfghijklm\n  no",
        softWrapped: true,
      });
      await setEditorWidthInCharacters(component, 5);
      assert.equal(lineNumberNodeForScreenRow(component, 0).classList.contains("foldable"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("foldable"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("foldable"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 3).classList.contains("foldable"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 4).classList.contains("foldable"), false);
    });

    for (const scrollbarLayout of ["gutter", "overlay"]) {
      it(`scrolls fixed-column wrapped text horizontally in ${scrollbarLayout} layout`, async () => {
        const { component, editor } = buildComponent({
          text: "abcdefghij".repeat(24),
          softWrapped: true,
          softWrapMinColumn: 80,
          softWrapMaxColumn: 80,
          scrollbarLayout,
          height: 100,
        });
        await setEditorWidthInCharacters(component, 40);

        assert.equal(editor.getSoftWrapColumn(), 80);
        assert.equal(editor.getScreenLineCount(), 3);
        assert.equal(component.canScrollHorizontally(), true);
        assert.ok(component.getMaxScrollLeft() > 0);
        await setScrollLeft(component, component.getMaxScrollLeft());
        assert.ok(component.getScrollRight() >= component.getContentWidth());
        assert.equal(
          component.refs.horizontalScrollbar.element.classList.contains("is-scrollable"),
          true,
        );

        await setEditorWidthInCharacters(component, 100);
        assert.equal(editor.getScreenLineCount(), 3);
        assert.equal(component.canScrollHorizontally(), false);
        assert.equal(component.getMaxScrollLeft(), 0);
        assert.equal(component.getScrollLeft(), 0);

        await editor.update({ softWrapMinColumn: 0 });
        await setEditorWidthInCharacters(component, 40);
        assert.ok(editor.getSoftWrapColumn() <= 40);
        assert.equal(component.canScrollHorizontally(), false);
      });

      it(`does not scroll short text just because its wrap minimum exceeds the ${scrollbarLayout} viewport`, async () => {
        const { component, editor } = buildComponent({
          text: "short",
          softWrapped: true,
          softWrapMinColumn: 80,
          scrollbarLayout,
        });
        await setEditorWidthInCharacters(component, 20);
        assert.equal(editor.getSoftWrapColumn(), 80);
        assert.equal(component.canScrollHorizontally(), false);
        assert.equal(component.getMaxScrollLeft(), 0);
      });
    }

    it("keeps wrap geometry and its scroll anchor while resizing below the minimum", async (t) => {
      const { component, editor } = buildComponent({
        text: "abcdefghij".repeat(100),
        softWrapped: true,
        softWrapMinColumn: 20,
      });
      await setEditorWidthInCharacters(component, 10);
      const reset = t.mock.fn();
      editor.displayLayer.onDidReset(reset);
      const capture = t.mock.method(component, "captureScrollAnchor");
      const screenLine = editor.screenLineForScreenRow(0);

      for (const width of [15, 19, 12]) await setEditorWidthInCharacters(component, width);

      assert.equal(editor.getSoftWrapColumn(), 20);
      assert.equal(editor.screenLineForScreenRow(0), screenLine);
      assert.equal(reset.mock.callCount(), 0);
      assert.equal(capture.mock.callCount(), 0);
      assert.equal(component.canScrollHorizontally(), true);
    });

    it("waits for scheduled measurement and rendering when wrap limits leave the column unchanged", async (t) => {
      const { component, editor } = buildComponent({ softWrapped: true });
      const scheduler = TextEditorComponent.getScheduler();
      const readers = [];
      const writers = [];
      t.mock.method(scheduler, "readDocument", (callback) => readers.push(callback));
      t.mock.method(scheduler, "updateDocument", (callback) => writers.push(callback));

      component.updateSync({ useScheduler: true });
      const promise = editor.update({ softWrapMinColumn: 1 });
      let settled = false;
      promise.then(() => (settled = true));
      await Promise.resolve();
      assert.equal(settled, false);
      assert.equal(component.pendingScheduledUpdates, 1);

      readers.shift()();
      assert.equal(editor.update({ softWrapMinColumn: 2 }), promise);
      await Promise.resolve();
      assert.equal(settled, false);

      writers.shift()();
      await promise;
      assert.equal(settled, true);
      assert.equal(component.pendingScheduledUpdates, 0);
    });

    it("renders viewport-sized overlay rails without native scroll containers", async () => {
      const { component, editor } = buildComponent({
        scrollbarLayout: "overlay",
        height: 100,
        width: 100,
      });
      const verticalScrollbar = component.refs.verticalScrollbar.element;
      const horizontalScrollbar = component.refs.horizontalScrollbar.element;
      assert.ok(verticalScrollbar.scrollHeight <= 100);
      assert.ok(horizontalScrollbar.scrollWidth <= 100);
      assert.notEqual(verticalScrollbar.querySelector(".scrollbar-thumb"), null);
      assert.notEqual(horizontalScrollbar.querySelector(".scrollbar-thumb"), null);
      assertPixels(component.getScrollContainerClientHeight(), 100);
      assertPixels(
        component.getScrollContainerClientWidth(),
        100 - component.getGutterContainerWidth(),
      );
      assert.ok(getVerticalScrollbarWidth(component) > 0);
      assert.ok(getHorizontalScrollbarHeight(component) > 0);
      assert.equal(verticalScrollbar.style.bottom, "0px");
      assertPixels(
        verticalScrollbar.getBoundingClientRect().bottom,
        component.refs.scrollContainer.getBoundingClientRect().bottom,
      );
      assert.equal(verticalScrollbar.classList.contains("is-scrollable"), true);
      assert.equal(horizontalScrollbar.style.right, getHorizontalScrollbarHeight(component) + "px");
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), true);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);

      setScrollTop(component, 100);
      await setScrollLeft(component, 100);
      assert.equal(component.refs.verticalScrollbar.props.scrollTop, 100);
      assert.equal(component.refs.horizontalScrollbar.props.scrollLeft, 100);
      assert.equal(verticalScrollbar.scrollTop, 0);
      assert.equal(horizontalScrollbar.scrollLeft, 0);

      component.didScrollScrollbar({ orientation: "vertical", position: 120, jump: true });
      component.didScrollScrollbar({ orientation: "horizontal", position: 120, jump: true });
      assert.equal(component.getScrollTop(), 120);
      assert.equal(component.getScrollLeft(), 120);

      editor.setText("a\n".repeat(15));
      await component.getNextUpdatePromise();
      assert.ok(getVerticalScrollbarWidth(component) > 0);
      assert.equal(getHorizontalScrollbarHeight(component), 0);
      assert.equal(verticalScrollbar.classList.contains("is-scrollable"), true);
      assert.equal(verticalScrollbar.style.bottom, "0px");
      assertPixels(
        verticalScrollbar.getBoundingClientRect().bottom,
        component.refs.scrollContainer.getBoundingClientRect().bottom,
      );
      assertPixels(component.getScrollContainerClientHeight(), 100);
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), false);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);

      await setScrollTop(component, component.getMaxScrollTop());
      assertPixels(component.refs.verticalScrollbar.props.scrollTop, component.getMaxScrollTop());
      assertPixels(component.getScrollBottom(), component.getContentHeight());

      editor.setText(SAMPLE_TEXT);
      await component.getNextUpdatePromise();
      assert.equal(verticalScrollbar.style.bottom, "0px");
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), true);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);

      editor.setText("a".repeat(100));
      await component.getNextUpdatePromise();
      assert.equal(getVerticalScrollbarWidth(component), 0);
      assert.ok(getHorizontalScrollbarHeight(component) > 0);
      assert.equal(verticalScrollbar.classList.contains("is-scrollable"), false);
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), true);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);

      editor.setText("");
      await component.getNextUpdatePromise();
      assert.equal(getVerticalScrollbarWidth(component), 0);
      assert.equal(getHorizontalScrollbarHeight(component), 0);
      assert.equal(verticalScrollbar.classList.contains("is-scrollable"), false);
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), false);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);
    });

    it("shows the vertical scrollbar for a short file when scrollPastEnd makes it scrollable (regression)", async () => {
      const { component, editor } = buildComponent({
        autoHeight: false,
        autoWidth: false,
      });
      await editor.update({ scrollPastEnd: true });
      await setEditorHeightInLines(component, 20);

      // A file much shorter than the viewport: the real content does not
      // overflow, but the scroll-past-end padding still makes the editor
      // scrollable. The thumb must be visible whenever scrolling is possible.
      editor.setText("a\n".repeat(5));
      await component.getNextUpdatePromise();

      assert.ok(component.getContentHeight() < component.getScrollContainerClientHeight());
      assert.ok(component.getMaxScrollTop() > 0);
      assert.equal(component.canScrollVertically(), true);
      assert.equal(
        component.refs.verticalScrollbar.element.classList.contains("is-scrollable"),
        true,
      );
    });

    describe("when scrollbar styles change or the editor element is detached and then reattached", () => {
      it("updates the bottom/right of overlay scrollbars and client height/width measurements", async () => {
        const { component, element, editor } = buildComponent({
          scrollbarLayout: "overlay",
          height: 100,
          width: 100,
        });
        assert.ok(getHorizontalScrollbarHeight(component) > 0);
        assert.ok(getVerticalScrollbarWidth(component) > 0);
        setScrollTop(component, 20);
        setScrollLeft(component, 10);
        await component.getNextUpdatePromise();

        // Updating scrollbar styles.
        const style = document.createElement("style");
        style.textContent = "lumine-text-editor { --scrollbar-size-editor: 10px; }";
        globalThis.attachToDOM(style);
        TextEditor.didUpdateScrollbarStyles();
        await component.getNextUpdatePromise();

        assertPixels(getHorizontalScrollbarHeight(component), 10);
        assertPixels(getVerticalScrollbarWidth(component), 10);
        assertCssPixels(component.refs.horizontalScrollbar.element.style.right, 10);
        assertCssPixels(component.refs.verticalScrollbar.element.style.bottom, 0);
        assertPixels(component.refs.horizontalScrollbar.props.scrollLeft, 10);
        assertPixels(component.refs.verticalScrollbar.props.scrollTop, 20);
        assertPixels(component.getScrollContainerClientHeight(), 100);
        assertPixels(
          component.getScrollContainerClientWidth(),
          100 - component.getGutterContainerWidth(),
        );

        // Detaching and re-attaching the editor element.
        element.remove();
        globalThis.attachToDOM(element);

        assertPixels(getHorizontalScrollbarHeight(component), 10);
        assertPixels(getVerticalScrollbarWidth(component), 10);
        assertCssPixels(component.refs.horizontalScrollbar.element.style.right, 10);
        assertCssPixels(component.refs.verticalScrollbar.element.style.bottom, 0);
        assertPixels(component.refs.horizontalScrollbar.props.scrollLeft, 10);
        assertPixels(component.refs.verticalScrollbar.props.scrollTop, 20);
        assertPixels(component.getScrollContainerClientHeight(), 100);
        assertPixels(
          component.getScrollContainerClientWidth(),
          100 - component.getGutterContainerWidth(),
        );

        // Ensure we don't throw an error trying to remeasure non-existent scrollbars for mini editors.
        await editor.update({ mini: true });
        TextEditor.didUpdateScrollbarStyles();
        component.scheduleUpdate();
        await component.getNextUpdatePromise();
      });
    });

    it("renders cursors within the visible row range", async () => {
      const { component, element, editor } = buildComponent({
        height: 40,
        rowsPerTile: 2,
      });
      await setScrollTop(component, 100);

      assert.equal(component.getRenderedStartRow(), 4);
      assert.equal(component.getRenderedEndRow(), 10);

      editor.setCursorScreenPosition([0, 0], { autoscroll: false }); // out of view
      editor.addCursorAtScreenPosition([2, 2], { autoscroll: false }); // out of view
      editor.addCursorAtScreenPosition([4, 0], { autoscroll: false }); // line start
      editor.addCursorAtScreenPosition([4, 4], { autoscroll: false }); // at token boundary
      editor.addCursorAtScreenPosition([4, 6], { autoscroll: false }); // within token
      editor.addCursorAtScreenPosition([5, Infinity], { autoscroll: false }); // line end
      editor.addCursorAtScreenPosition([10, 2], { autoscroll: false }); // out of view
      await component.getNextUpdatePromise();

      let cursorNodes = Array.from(element.querySelectorAll(".cursor"));
      assert.equal(cursorNodes.length, 4);
      verifyCursorPosition(component, cursorNodes[0], 4, 0);
      verifyCursorPosition(component, cursorNodes[1], 4, 4);
      verifyCursorPosition(component, cursorNodes[2], 4, 6);
      verifyCursorPosition(component, cursorNodes[3], 5, 30);

      editor.setCursorScreenPosition([8, 11], { autoscroll: false });
      await component.getNextUpdatePromise();

      cursorNodes = Array.from(element.querySelectorAll(".cursor"));
      assert.equal(cursorNodes.length, 1);
      verifyCursorPosition(component, cursorNodes[0], 8, 11);

      editor.setCursorScreenPosition([0, 0], { autoscroll: false });
      await component.getNextUpdatePromise();

      cursorNodes = Array.from(element.querySelectorAll(".cursor"));
      assert.equal(cursorNodes.length, 0);

      editor.setSelectedScreenRange(
        [
          [8, 0],
          [12, 0],
        ],
        { autoscroll: false },
      );
      await component.getNextUpdatePromise();
      cursorNodes = Array.from(element.querySelectorAll(".cursor"));
      assert.equal(cursorNodes.length, 0);
    });

    it("does not publish unchanged editor classes while scrolling", () => {
      const { component, element } = buildComponent({ text: "line\n".repeat(200), height: 100 });
      component.updateSync();
      const observer = new MutationObserver(() => {});
      observer.observe(element, { attributes: true, attributeFilter: ["class"] });
      try {
        for (const row of [10, 30, 80, 20]) {
          component.setScrollTop(row * component.getLineHeight());
          component.updateSync();
        }
        assert.equal(observer.takeRecords().length, 0);

        element.className = "package-class";
        observer.takeRecords();
        component.updateSync();
        assert.equal(element.classList.contains("editor"), true);
        assert.equal(element.classList.contains("package-class"), true);
        assert.ok(observer.takeRecords().length > 0);
        component.updateSync();
        assert.equal(observer.takeRecords().length, 0);
      } finally {
        observer.disconnect();
      }
    });

    it("refreshes shaping when a package changes the editor's root classes", async (t) => {
      const { component, editor, element } = buildComponent({
        text: "first\n#{",
        updatedSynchronously: true,
      });
      const style = document.createElement("style");
      style.textContent = `
        lumine-text-editor.shaping-class-fixture .shaping-brace { color: red; }
      `;
      document.head.appendChild(style);
      try {
        editor.decorateMarker(
          editor.markBufferRange([
            [1, 1],
            [1, 2],
          ]),
          {
            type: "text",
            class: "shaping-brace",
          },
        );
        const boundary = () => element.querySelector('.shaping-brace > span[aria-hidden="true"]');
        assert.equal(boundary(), null);

        const scheduleUpdate = t.mock.method(component, "scheduleUpdate");
        element.classList.add("shaping-class-fixture");
        await Promise.resolve();
        assert.notEqual(boundary(), null);
        assert.equal(scheduleUpdate.mock.callCount(), 1);

        scheduleUpdate.mock.resetCalls();
        element.classList.remove("shaping-class-fixture");
        component.updateSync();
        assert.equal(boundary(), null);
        await Promise.resolve();
        assert.equal(scheduleUpdate.mock.callCount(), 0);
      } finally {
        style.remove();
      }
    });

    window.itWithDocumentFocus(
      "blinks cursors when the editor is focused and the cursors are not moving",
      async (t) => {
        let blink;
        const cursorBlinkPeriod = 40;
        // Match this editor's own blink interval by its period rather than
        // taking whichever callback was registered last: another editor left
        // over from an earlier spec can start blinking on a real timer while
        // this one runs, and driving that one blinks nothing here.
        t.mock.method(window, "setInterval", (callback, period) => {
          if (period === cursorBlinkPeriod / 2) blink = callback;
          return 1;
        });
        t.mock.method(window, "clearInterval", () => {});

        // Drive the first idle tick explicitly after verifying the solid caret.
        const { component, element, editor } = buildComponent({
          cursorBlinkPeriod,
          cursorBlinkResumeDelay: 10000,
        });
        editor.addCursorAtScreenPosition([1, 0]);

        element.focus();
        await component.getNextUpdatePromise();
        // Windows CI can momentarily drop OS window focus during the async
        // update, which blurs the hidden input and clears `is-focused` — the
        // only rule that gives a cursor `opacity: 1`, so every assertion below
        // reads 0 instead. Re-establish focus through the component's own entry
        // point, then render each blink synchronously rather than awaiting an
        // update: with no yield left between the blinks and the assertions that
        // read them, no blur can be delivered in between.
        component.didFocus();
        component.updateSync();
        const [cursor1, cursor2] = element.querySelectorAll(".cursor");
        const layer = cursor1.parentElement;

        assert.ok(!layer.classList.contains("is-blinking"));
        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");

        component.resumeCursorBlinking();
        component.updateSync();
        assert.ok(layer.matches(".is-blinking.blink-off"));
        assert.equal(getComputedStyle(cursor1).opacity, "0");
        assert.equal(getComputedStyle(cursor2).opacity, "0");

        blink();
        component.updateSync();
        assert.ok(layer.matches(".is-blinking:not(.blink-off)"));
        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");

        blink();
        component.updateSync();
        editor.moveRight();
        component.updateSync();

        assert.ok(!layer.matches(".is-blinking, .blink-off"));
        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");
        globalThis.assertCalledWith(window.clearInterval, 1);
      },
    );

    it('gives cursors at the end of lines the width of an "x" character', async () => {
      const { component, element, editor } = buildComponent();
      editor.setText("abcde");
      await setEditorWidthInCharacters(component, 5.5);

      editor.setCursorScreenPosition([0, Infinity]);
      await component.getNextUpdatePromise();
      assert.equal(
        element.querySelector(".cursor").offsetWidth,
        Math.round(component.getBaseCharacterWidth()),
      );

      // Clip cursor width when soft-wrap is on and the cursor is at the end of
      // the line. This prevents the parent tile from disabling sub-pixel
      // anti-aliasing. For some reason, adding overflow: hidden to the cursor
      // container doesn't solve this issue so we're adding this workaround instead.
      editor.setSoftWrapped(true);
      await component.getNextUpdatePromise();
      assert.ok(
        element.querySelector(".cursor").getBoundingClientRect().width <=
          component.getBaseCharacterWidth(),
      );
    });

    it("positions and sizes cursors correctly when they are located next to a fold marker", async () => {
      const { component, element, editor } = buildComponent();
      editor.foldBufferRange([
        [0, 3],
        [0, 6],
      ]);

      editor.setCursorScreenPosition([0, 3]);
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 0, 3);

      editor.setCursorScreenPosition([0, 4]);
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 0, 4);
    });

    it("positions cursors and placeholder text correctly when the lines container has a margin and/or is padded", async () => {
      const { component, element, editor } = buildComponent({
        placeholderText: "testing",
      });

      component.refs.lineTiles.style.marginLeft = "10px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();

      editor.setCursorBufferPosition([0, 3]);
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 0, 3);

      editor.setCursorScreenPosition([1, 0]);
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 1, 0);

      component.refs.lineTiles.style.paddingTop = "5px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 1, 0);

      editor.setCursorScreenPosition([2, 2]);
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, element.querySelector(".cursor"), 2, 2);

      editor.setText("");
      await component.getNextUpdatePromise();

      const placeholderText = element.querySelector(".placeholder-text");
      const placeholderTextLeft = placeholderText.getBoundingClientRect().left;
      const linesLeft = component.refs.lineTiles.getBoundingClientRect().left;
      assert.equal(placeholderTextLeft, linesLeft);
      assert.ok(parseFloat(getComputedStyle(placeholderText).paddingInlineStart) > 0);
    });

    function assertInputAtOrigin(component) {
      const { hiddenInput, cursors } = component.refs.cursorsAndInput.refs;
      const input = hiddenInput.getBoundingClientRect();
      const origin = cursors.getBoundingClientRect();
      assert.equal(input.top, origin.top);
      assert.equal(input.left, origin.left);
    }

    it("places the hidden input element at the location of the last cursor if it is visible", async () => {
      const { component, editor } = buildComponent({
        height: 60,
        width: 120,
        rowsPerTile: 2,
      });
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      setScrollTop(component, 100);
      await setScrollLeft(component, 40);

      assert.equal(component.getRenderedStartRow(), 4);
      assert.equal(component.getRenderedEndRow(), 10);

      // When out of view, the hidden input is positioned at 0, 0
      assert.deepEqual(editor.getCursorScreenPosition().serialize(), [0, 0]);
      assertInputAtOrigin(component);

      // Otherwise it is positioned at the last cursor position
      editor.addCursorAtScreenPosition([7, 4]);
      await component.getNextUpdatePromise();
      assert.equal(hiddenInput.getBoundingClientRect().top, clientTopForLine(component, 7));
      assertPixels(
        Math.round(hiddenInput.getBoundingClientRect().left),
        clientLeftForCharacter(component, 7, 4),
      );
    });

    it("keeps the input at the caret through typing, composition and undo without moving its layout box", async () => {
      const { component, element, editor } = buildComponent({
        text: "first line\nmore words\nlast line",
        width: 400,
        height: 100,
      });
      const input = element.getInputElement();
      element.focus();
      editor.setCursorBufferPosition([1, 2]);
      await component.getNextUpdatePromise();
      const original = [input.offsetLeft, input.offsetTop];
      const check = () => {
        component.updateSync();
        const caret = element.querySelector(".cursor").getBoundingClientRect();
        const rect = input.getBoundingClientRect();
        assert.ok(rect.height > 0);
        assertPixels(rect.top, caret.top, { tolerance: 0.1 });
        assertPixels(rect.left, caret.left, { tolerance: 0.1 });
        assert.deepEqual([input.offsetLeft, input.offsetTop], original);
        assert.ok(document.activeElement === input, "the native input keeps focus");
      };
      check();
      await editor.insertText("x");
      check();
      component.didCompositionStart();
      component.didCompositionUpdate({ data: "あ" });
      await editor.whenPendingTextInputSettled();
      check();
      component.didCompositionEnd({ data: "あ", target: input });
      await editor.whenPendingTextInputSettled();
      assert.equal(editor.lineTextForBufferRow(1), "moxあre words");
      check();
      editor.undo();
      check();
      editor.setCursorBufferPosition([2, 1]);
      check();
    });

    it("clears the previous hidden-input position when its cursor scrolls out of view", async () => {
      const { component, editor } = buildComponent({
        text: Array.from({ length: 100 }, (_, row) => `line ${row}: some text`).join("\n"),
        height: 60,
        width: 400,
        rowsPerTile: 2,
      });
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      editor.setCursorBufferPosition([20, 8]);
      await component.getNextUpdatePromise();
      verifyCursorPosition(component, hiddenInput, 20, 8);

      await setScrollTop(component, 0);

      assert.deepEqual(component.decorationsToRender.cursors, []);
      assertInputAtOrigin(component);
    });

    it("keeps text and gutter visible when the browser refocuses the hidden input after collapsing blank lines", () => {
      const { component, editor, element } = buildComponent({
        text: Array.from(
          { length: 150 },
          (_, row) => `line ${row}: some text\n${"\n".repeat((row % 12) + 1)}`,
        ).join("\n"),
        height: 300,
        width: 600,
        updatedSynchronously: true,
      });
      const input = component.getHiddenInput();
      element.focus();
      editor.setCursorBufferPosition([440, 4]);
      component.setScrollTop(
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
          2 * component.getLineHeight(),
      );
      component.updateSync();
      assert.ok(component.getScrollTop() > 0);

      editor.collapseBlankLines();
      const logicalScrollTop = component.getScrollTop();
      // Browser focus restoration does not carry the preventScroll option
      // passed by the editor's own focus handler. Use normal DOM focus here.
      input.blur();
      input.focus();

      assert.equal(document.activeElement, input);
      assert.equal(component.refs.clientContainer.scrollTop, 0);
      assert.equal(component.refs.clientContainer.scrollLeft, 0);
      assert.equal(component.getScrollTop(), logicalScrollTop);
      const visibleRow = component.getFirstVisibleRow() + 1;
      const viewport = component.refs.clientContainer.getBoundingClientRect();
      const line = element.querySelector(`.line[data-screen-row="${visibleRow}"]`);
      const number = element.querySelector(`.line-number[data-screen-row="${visibleRow}"]`);
      assert.notEqual(line, null);
      assert.notEqual(number, null);
      for (const node of [line, number]) {
        if (!node) continue;
        const rect = node.getBoundingClientRect();
        assert.ok(rect.bottom > viewport.top);
        assert.ok(rect.top < viewport.bottom);
      }
    });

    it("keeps native offsets at zero when the browser focuses a visible cursor far into the buffer", () => {
      const { component, editor, element } = buildComponent({
        text: Array.from({ length: 240 }, (_, row) => `line ${row}: some text`).join("\n"),
        height: 300,
        width: 600,
        updatedSynchronously: true,
      });
      const input = component.getHiddenInput();
      editor.setCursorBufferPosition([180, 12]);
      component.setScrollTop(
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
          2 * component.getLineHeight(),
      );
      component.updateSync();
      const logicalScrollTop = component.getScrollTop();
      assert.ok(logicalScrollTop > 0);

      input.blur();
      input.focus();

      assert.equal(document.activeElement, input);
      assert.equal(component.getScrollTop(), logicalScrollTop);
      for (const name of ["clientContainer", "scrollContainer", "content", "lineTiles"]) {
        assert.equal(component.refs[name].scrollTop, 0);
        assert.equal(component.refs[name].scrollLeft, 0);
      }
      const viewport = component.refs.clientContainer.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      assert.ok(inputRect.top >= viewport.top);
      assert.ok(inputRect.bottom <= viewport.bottom);
      assert.equal(element.contains(input), true);
    });

    it("keeps native offsets at zero when the browser focuses a cursor in the rendered overscan below the viewport", () => {
      const { component, editor } = buildComponent({
        text: Array.from({ length: 240 }, (_, row) => `line ${row}: some text`).join("\n"),
        height: 300,
        width: 600,
        updatedSynchronously: true,
      });
      component.setScrollTop(80 * component.getLineHeight());
      component.updateSync();
      const cursorRow = component.getLastVisibleRow() + 2;
      assert.ok(cursorRow < component.getRenderedEndRow());
      editor.setCursorScreenPosition([cursorRow, 12], { autoscroll: false });
      const input = component.getHiddenInput();
      const viewport = component.refs.clientContainer.getBoundingClientRect();
      assert.notEqual(component.hiddenInputPosition, null);
      assert.ok(input.getBoundingClientRect().top >= viewport.bottom);
      const logicalScrollTop = component.getScrollTop();

      input.blur();
      input.focus();

      assert.equal(document.activeElement, input);
      assert.equal(component.refs.clientContainer.scrollTop, 0);
      assert.equal(component.refs.clientContainer.scrollLeft, 0);
      assert.equal(component.getScrollTop(), logicalScrollTop);
    });

    it("soft wraps lines based on the content width when soft wrap is enabled", () => {
      let baseCharacterWidth, gutterContainerWidth;
      {
        const { component, editor } = buildComponent();
        baseCharacterWidth = component.getBaseCharacterWidth();
        gutterContainerWidth = component.getGutterContainerWidth();
        editor.destroy();
      }

      const { component, element, editor } = buildComponent({
        width: gutterContainerWidth + baseCharacterWidth * 55 + SCROLLBAR_SIZE,
        attach: false,
      });
      editor.setSoftWrapped(true);
      globalThis.attachToDOM(element);

      assert.equal(getEditorWidthInBaseCharacters(component), 55);
      assert.equal(
        lineNodeForScreenRow(component, 3).textContent,
        "    var pivot = items.shift(), current, left = [], ",
      );
      assert.equal(lineNodeForScreenRow(component, 4).textContent, "    right = [];");

      const { scrollContainer } = component.refs;
      assert.equal(scrollContainer.clientWidth, scrollContainer.scrollWidth);
    });

    it("correctly forces the display layer to index visible rows when resizing (regression)", async () => {
      const text = "a".repeat(30) + "\n" + "b".repeat(1000);
      const { component, element, editor } = buildComponent({
        height: 300,
        width: 800,
        attach: false,
        text,
      });
      editor.setSoftWrapped(true);
      globalThis.attachToDOM(element);

      element.style.width = 200 + "px";
      await component.getNextUpdatePromise();
      assert.equal(queryOnScreenLineElements(element).length, 24);
    });

    it("decorates the line numbers of folded lines", async () => {
      const { component, editor } = buildComponent();
      editor.foldBufferRow(1);
      await component.getNextUpdatePromise();
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("folded"), true);
    });

    it("makes lines at least as wide as the content viewport", async () => {
      const { component, element, editor } = buildComponent();
      const { contentViewport } = component.refs;
      editor.setText("a");
      await component.getNextUpdatePromise();

      assert.equal(element.querySelector(".line").offsetWidth, contentViewport.offsetWidth);
    });

    it("resizes based on the content when the autoHeight and/or autoWidth options are true", async () => {
      const { component, element, editor } = buildComponent({
        autoHeight: true,
        autoWidth: true,
      });
      const editorPadding = 3;
      element.style.padding = editorPadding + "px";
      const initialWidth = element.offsetWidth;
      const initialHeight = element.offsetHeight;
      // An auto-width editor can never scroll horizontally and an auto-height
      // one can never scroll vertically, so no scrollbar space is reserved:
      // the element hugs its content exactly.
      assert.equal(
        initialWidth,
        component.getGutterContainerWidth() + component.getContentWidth() + 2 * editorPadding,
      );
      assertPixels(initialHeight, component.getContentHeight() + 2 * editorPadding);

      // When autoWidth is enabled, width adjusts to content
      editor.setCursorScreenPosition([6, Infinity]);
      editor.insertText("x".repeat(50));
      await component.getNextUpdatePromise();
      assert.equal(
        element.offsetWidth,
        component.getGutterContainerWidth() + component.getContentWidth() + 2 * editorPadding,
      );
      assert.ok(element.offsetWidth > initialWidth);

      // When autoHeight is enabled, height adjusts to content
      editor.insertText("\n".repeat(5));
      await component.getNextUpdatePromise();
      assertPixels(element.offsetHeight, component.getContentHeight() + 2 * editorPadding);
      assert.ok(element.offsetHeight > initialHeight);
    });

    it("sizes a soft-wrapped auto-width editor without recursing", async () => {
      const { component, editor, element } = buildComponent({
        autoHeight: true,
        autoWidth: true,
        softWrapped: true,
        text: "alpha beta gamma delta epsilon",
      });
      await component.getNextUpdatePromise();

      assert.equal(editor.displayLayer.softWrapColumn, editor.unwrappedLineLengthLimit);
      assert.equal(editor.getScreenLineCount(), 1);
      assert.equal(component.getScrollWidth(), component.getContentWidth());
      assert.equal(component.getScrollContainerClientWidth(), component.getContentWidth());
      assert.equal(
        element.offsetWidth,
        component.getGutterContainerWidth() + component.getContentWidth(),
      );
    });

    it("does not render the line number gutter at all if the isLineNumberGutterVisible parameter is false", () => {
      const { element } = buildComponent({
        lineNumberGutterVisible: false,
      });
      assert.equal(element.querySelector(".line-number"), null);
    });

    it("does not duplicate gutter content when the line number gutter is hidden and shown again", async () => {
      const { component, element, editor } = buildComponent();
      const gutterElement = editor.getLineNumberGutter().getElement();
      const dummyCount = gutterElement.querySelectorAll(".line-number.dummy").length;
      const lineNumberCount = gutterElement.querySelectorAll(".line-number").length;
      assert.equal(dummyCount, 1);
      assert.ok(lineNumberCount > 1);

      editor.setLineNumberGutterVisible(false);
      await component.getNextUpdatePromise();
      assert.equal(element.contains(gutterElement), false);

      editor.setLineNumberGutterVisible(true);
      await component.getNextUpdatePromise();
      assert.equal(element.contains(gutterElement), true);
      assert.equal(gutterElement.querySelectorAll(".line-number.dummy").length, dummyCount);
      assert.equal(gutterElement.querySelectorAll(".line-number").length, lineNumberCount);
    });

    it("does not render the line numbers but still renders the line number gutter if showLineNumbers is false", async () => {
      function checkScrollContainerLeft(component) {
        const { scrollContainer, gutterContainer } = component.refs;
        assertPixels(
          scrollContainer.getBoundingClientRect().left,
          Math.round(gutterContainer.element.getBoundingClientRect().right),
        );
      }

      const { component, element, editor } = buildComponent({
        showLineNumbers: false,
      });
      assert.equal(
        Array.from(element.querySelectorAll(".line-number")).every((e) => e.textContent === ""),
        true,
      );
      checkScrollContainerLeft(component);

      await editor.update({ showLineNumbers: true });
      assert.deepEqual(
        Array.from(element.querySelectorAll(".line-number")).map((e) => e.textContent),
        ["00", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13"],
      );
      checkScrollContainerLeft(component);

      await editor.update({ showLineNumbers: false });
      assert.equal(
        Array.from(element.querySelectorAll(".line-number")).every((e) => e.textContent === ""),
        true,
      );
      checkScrollContainerLeft(component);
    });

    it("supports the placeholderText parameter", () => {
      const placeholderText = "Placeholder Test";
      const { element } = buildComponent({ placeholderText, text: "" });
      assert.ok(element.textContent.includes(placeholderText));
    });

    it("adds the data-grammar attribute and updates it when the grammar changes", async () => {
      await lumine.packages.activatePackage("language-javascript");

      const { editor, element, component } = buildComponent();
      assert.equal(element.dataset.grammar, "text plain null-grammar");

      lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.js");
      await component.getNextUpdatePromise();
      assert.equal(element.dataset.grammar, "source js");
    });

    it("adds the data-encoding attribute and updates it when the encoding changes", async () => {
      const { editor, element, component } = buildComponent();
      assert.equal(element.dataset.encoding, "utf8");

      editor.setEncoding("ascii");
      await component.getNextUpdatePromise();
      assert.equal(element.dataset.encoding, "ascii");
    });

    it("adds the has-selection class when the editor has a non-empty selection", async () => {
      const { editor, element, component } = buildComponent();
      assert.equal(element.classList.contains("has-selection"), false);

      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 0],
        ],
        [
          [1, 0],
          [1, 10],
        ],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(element.classList.contains("has-selection"), true);

      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 0],
        ],
        [
          [1, 0],
          [1, 0],
        ],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(element.classList.contains("has-selection"), false);
    });

    it("assigns buffer-row and screen-row to each line number as data fields", async () => {
      const { editor, element, component } = buildComponent();
      editor.setSoftWrapped(true);
      await component.getNextUpdatePromise();
      await setEditorWidthInCharacters(component, 40);
      {
        const bufferRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.bufferRow);
        const screenRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.screenRow);
        assert.deepEqual(bufferRows, [
          "0",
          "1",
          "2",
          "2",
          "3",
          "3",
          "4",
          "5",
          "6",
          "6",
          "6",
          "7",
          "8",
          "8",
          "8",
          "9",
          "10",
          "11",
          "11",
          "12",
        ]);
        assert.deepEqual(screenRows, [
          "0",
          "1",
          "2",
          "3",
          "4",
          "5",
          "6",
          "7",
          "8",
          "9",
          "10",
          "11",
          "12",
          "13",
          "14",
          "15",
          "16",
          "17",
          "18",
          "19",
        ]);
      }

      editor.getBuffer().insert([2, 0], "\n");
      await component.getNextUpdatePromise();
      {
        const bufferRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.bufferRow);
        const screenRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.screenRow);
        assert.deepEqual(bufferRows, [
          "0",
          "1",
          "2",
          "3",
          "3",
          "4",
          "4",
          "5",
          "6",
          "7",
          "7",
          "7",
          "8",
          "9",
          "9",
          "9",
          "10",
          "11",
          "12",
          "12",
          "13",
        ]);
        assert.deepEqual(screenRows, [
          "0",
          "1",
          "2",
          "3",
          "4",
          "5",
          "6",
          "7",
          "8",
          "9",
          "10",
          "11",
          "12",
          "13",
          "14",
          "15",
          "16",
          "17",
          "18",
          "19",
          "20",
        ]);
      }
    });

    window.itWithDocumentFocus(
      "does not blow away class names added to the element by packages when changing the class name",
      async () => {
        const { component, element } = buildComponent();
        element.classList.add("a", "b");
        assert.equal(element.className, "editor a b");
        element.focus();
        await component.getNextUpdatePromise();
        await wait(0);
        // Windows CI can momentarily drop OS window focus during the async
        // update, which blurs the hidden input and clears `is-focused` before
        // the assertion. Re-establish focus through the component's own entry
        // point and render synchronously, leaving no async gap.
        component.didFocus();
        component.updateSync();
        assert.equal(element.className, "editor a b is-focused");
        document.body.focus();
        // Mirror of the focus half above. Losing OS focus is delivered
        // asynchronously too, so a contended runner can process the blur after
        // the assertion and leave `is-focused` behind. Drive the component's
        // own blur entry point and render synchronously, leaving no async gap.
        component.didBlurHiddenInput({ type: "blur", relatedTarget: document.body });
        component.updateSync();
        assert.equal(element.className, "editor a b");
      },
    );

    window.itWithDocumentFocus(
      "does not blow away class names managed by the component when packages change the element class name",
      async () => {
        const { component, element } = buildComponent({ mini: true });
        element.classList.add("a", "b");
        element.focus();
        await component.getNextUpdatePromise();
        // Same spurious-blur hazard as below: re-establish focus synchronously
        // before asserting.
        component.didFocus();
        component.updateSync();
        assert.equal(element.className, "editor mini a b is-focused");
        element.className = "a c d";
        // Windows CI can momentarily drop OS window focus during an async update, which blurs
        // the hidden input and clears `focused`, dropping `is-focused` from the re-render.
        // Re-establish focus through the component's own entry point (which sets `focused`
        // directly rather than depending on OS focus) and render synchronously so no async gap
        // remains for a spurious blur to clear it before the assertion.
        component.didFocus();
        component.updateSync();
        assert.equal(element.className, "a c d editor is-focused mini");
      },
    );

    it("ignores resize events when the editor is hidden", async () => {
      const { component, element } = buildComponent({
        autoHeight: false,
      });
      element.style.height = 5 * component.getLineHeight() + "px";
      await component.getNextUpdatePromise();
      const originalClientContainerHeight = component.getClientContainerHeight();
      const originalGutterContainerWidth = component.getGutterContainerWidth();
      const originalLineNumberGutterWidth = component.getLineNumberGutterWidth();
      assert.ok(originalClientContainerHeight > 0);
      assert.ok(originalGutterContainerWidth > 0);
      assert.ok(originalLineNumberGutterWidth > 0);

      element.style.display = "none";
      // In production, resize events are triggered before the intersection
      // observer detects the editor's visibility has changed. In tests, we are
      // unable to reproduce this scenario and so we simulate them.
      assert.equal(component.visible, true);
      component.didResize();
      component.didResizeGutterContainer();
      assert.equal(component.getClientContainerHeight(), originalClientContainerHeight);
      assert.equal(component.getGutterContainerWidth(), originalGutterContainerWidth);
      assert.equal(component.getLineNumberGutterWidth(), originalLineNumberGutterWidth);

      // Ensure measurements stay the same after receiving the intersection
      // observer events.
      await conditionPromise(() => !component.visible);
      assert.equal(component.getClientContainerHeight(), originalClientContainerHeight);
      assert.equal(component.getGutterContainerWidth(), originalGutterContainerWidth);
      assert.equal(component.getLineNumberGutterWidth(), originalLineNumberGutterWidth);
    });

    it("re-measures when the client container is resized without the element", async () => {
      const { component, element } = buildComponent({ autoHeight: false });
      const initialWidth = component.getClientContainerWidth();
      assert.equal(initialWidth, element.offsetWidth);

      // This is how the minimap resizes an editor: it attaches itself as a flex
      // sibling of the client container, so the container gets narrower while
      // the element the component lives in keeps its size.
      element.style.display = "flex";
      component.refs.clientContainer.style.flex = "0 0 75%";
      const sibling = document.createElement("div");
      sibling.style.flex = "0 0 25%";
      element.appendChild(sibling);

      await conditionPromise(() => component.getClientContainerWidth() < initialWidth);
      assert.equal(component.getClientContainerWidth(), component.refs.clientContainer.offsetWidth);
      assert.equal(element.offsetWidth, initialWidth);

      sibling.remove();
      component.refs.clientContainer.style.flex = "";

      await conditionPromise(() => component.getClientContainerWidth() === initialWidth);
    });

    it("re-measures the final size after a pane layout changes again while resize observation is paused", async (t) => {
      const text = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
      const { component, element, editor } = buildComponent({
        autoHeight: false,
        rowsPerTile: 3,
        text,
      });

      setEditorHeightInLines(component, 6);
      const intermediateHeight = component.getClientContainerHeight();
      const intermediateLineCount = queryOnScreenLineElements(element).length;

      // didResize temporarily disconnects ResizeObserver. Simulate a pane tree
      // completing another layout step in that blind interval, and suppress
      // the observer's normal reconnection so this exercises the component's
      // post-layout verification rather than a browser notification.
      component.resizeObserver.disconnect();
      t.mock.method(component, "observeResizeTargets", () => {});
      element.style.height = 30 * component.getLineHeight() + "px";

      await conditionPromise(
        () => component.getClientContainerHeight() === component.refs.clientContainer.offsetHeight,
      );

      assert.ok(component.getClientContainerHeight() > intermediateHeight);
      assert.ok(queryOnScreenLineElements(element).length > intermediateLineCount);
      const lastVisibleRow = component.getLastVisibleRow();
      assert.equal(
        lineNodeForScreenRow(component, lastVisibleRow).textContent,
        editor.lineTextForScreenRow(lastVisibleRow),
      );
    });

    it("leaves the client container of auto-sized editors unobserved", async () => {
      // The component sizes that container itself on every update when the
      // editor is auto-sized, so observing it would measure back the size the
      // component just wrote.
      const { component, element, editor } = buildComponent({ autoHeight: true });
      await component.getNextUpdatePromise();
      assert.equal(component.observingClientContainer, false);

      editor.update({ autoHeight: false });
      element.style.height = "300px";
      component.updateSync();
      assert.equal(component.observingClientContainer, true);

      editor.update({ autoHeight: true });
      component.updateSync();
      assert.equal(component.observingClientContainer, false);
    });

    it("bails out of an in-flight scheduled update when the editor is destroyed before the flush (regression)", (t) => {
      const { component, editor } = buildComponent();

      // updateSync hands its measure and after-measure phases to the document
      // scheduler, which flushes on a later frame - an editor destroyed in
      // that gap must not be measured or rendered (see scheduleUpdate: a
      // destroyed editor must never render).
      component.updateSync({ useScheduler: true });
      t.mock.method(component, "measureContentDuringUpdateSync");
      t.mock.method(component, "renderSync");
      editor.destroy();
      TextEditorComponent.getScheduler().performDocumentUpdate();

      assert.equal(component.measureContentDuringUpdateSync.mock.callCount(), 0);
      assert.equal(component.renderSync.mock.callCount(), 0);
    });

    describe("randomized tests", () => {
      it(
        "renders the visible rows correctly after randomly mutating the editor",
        { timeout: 60000 },
        async () => {
          const initialSeed = createRandom.seed() >>> 0;
          for (let i = -1; i < 20; i++) {
            const seed = i === -1 ? 1520247533732 : initialSeed + i;
            const random = createRandom(seed);

            const rowsPerTile = random.intBetween(1, 6);
            const { component, element, editor } = buildComponent({
              rowsPerTile,
              autoHeight: false,
            });
            try {
              editor.setSoftWrapped(Boolean(random(2)));
              await setEditorWidthInCharacters(component, random(20));
              await setEditorHeightInLines(component, random(10));

              element.style.fontSize = random(20) + "px";
              element.style.lineHeight = random.floatBetween(0.1, 2.0);
              TextEditor.didUpdateStyles();
              await component.getNextUpdatePromise();

              element.focus();

              for (let j = 0; j < 5; j++) {
                const failureMessage = `LUMINE_TEST_SEED=${seed}, edit ${j + 1}`;
                const k = random(100);
                const range = getRandomBufferRange(random, editor.buffer);

                if (k < 10) {
                  editor.setSoftWrapped(!editor.isSoftWrapped());
                } else if (k < 15) {
                  if (random(2)) await setEditorWidthInCharacters(component, random(20));
                  if (random(2)) await setEditorHeightInLines(component, random(10));
                } else if (k < 40) {
                  editor.setSelectedBufferRange(range);
                  editor.backspace();
                } else if (k < 80) {
                  const linesToInsert = buildRandomLines(random, 5);
                  editor.setCursorBufferPosition(range.start);
                  editor.insertText(linesToInsert);
                } else if (k < 90) {
                  if (random(2)) {
                    editor.foldBufferRange(range);
                  } else {
                    editor.destroyFoldsIntersectingBufferRange(range);
                  }
                } else if (k < 95) {
                  editor.setSelectedBufferRange(range);
                } else {
                  if (random(2)) {
                    component.setScrollTop(random(component.getScrollHeight()));
                  }
                  if (random(2)) {
                    component.setScrollLeft(random(component.getScrollWidth()));
                  }
                }

                component.scheduleUpdate();
                await component.getNextUpdatePromise();

                const renderedLines = queryOnScreenLineElements(element).sort(
                  (a, b) => a.dataset.screenRow - b.dataset.screenRow,
                );
                const renderedLineNumbers = queryOnScreenLineNumberElements(element).sort(
                  (a, b) => a.dataset.screenRow - b.dataset.screenRow,
                );
                const renderedStartRow = component.getRenderedStartRow();
                const expectedLines = editor.displayLayer.getScreenLines(
                  renderedStartRow,
                  component.getRenderedEndRow(),
                );

                assert.equal(renderedLines.length, expectedLines.length, failureMessage);
                assert.equal(renderedLineNumbers.length, expectedLines.length, failureMessage);
                for (let k = 0; k < renderedLines.length; k++) {
                  const expectedLine = expectedLines[k];
                  const expectedText = expectedLine.lineText || " ";

                  const renderedLine = renderedLines[k];
                  const renderedLineNumber = renderedLineNumbers[k];
                  let renderedText = renderedLine.textContent;
                  // We append zero width NBSPs after folds at the end of the
                  // line in order to support measurement.
                  if (expectedText.endsWith(editor.displayLayer.foldCharacter)) {
                    renderedText = renderedText.substring(0, renderedText.length - 1);
                  }

                  assert.equal(renderedText, expectedText, failureMessage);
                  assert.equal(
                    parseInt(renderedLine.dataset.screenRow),
                    renderedStartRow + k,
                    failureMessage,
                  );
                  assert.equal(
                    parseInt(renderedLineNumber.dataset.screenRow),
                    renderedStartRow + k,
                    failureMessage,
                  );
                }
              }
            } catch (error) {
              console.log(`Reproduce with LUMINE_TEST_SEED=${seed}`);
              throw error;
            } finally {
              element.remove();
              editor.destroy();
            }
          }
        },
      );
    });
  });

  describe("mini editors", () => {
    it("adds the mini attribute and class even when the element is not attached", () => {
      {
        const { element } = buildComponent({ mini: true });
        assert.equal(element.hasAttribute("mini"), true);
        assert.equal(element.classList.contains("mini"), true);
      }

      {
        const { element } = buildComponent({
          mini: true,
          attach: false,
        });
        assert.equal(element.hasAttribute("mini"), true);
        assert.equal(element.classList.contains("mini"), true);
      }
    });

    it("does not render the gutter container", () => {
      const { component, element } = buildComponent({ mini: true });
      assert.equal(component.refs.gutterContainer, undefined);
      assert.equal(element.querySelector("gutter-container"), null);
    });

    it("does not render line decorations for the cursor line", async () => {
      const { component, element, editor } = buildComponent({ mini: true });
      assert.equal(element.querySelector(".line").classList.contains("cursor-line"), false);

      editor.update({ mini: false });
      await component.getNextUpdatePromise();
      assert.equal(element.querySelector(".line").classList.contains("cursor-line"), true);

      editor.update({ mini: true });
      await component.getNextUpdatePromise();
      assert.equal(element.querySelector(".line").classList.contains("cursor-line"), false);
    });

    it("does not render scrollbars", async () => {
      const { component, editor } = buildComponent({
        mini: true,
        autoHeight: false,
      });
      await setEditorWidthInCharacters(component, 10);

      editor.setText("x".repeat(20) + "y".repeat(20));
      await component.getNextUpdatePromise();

      assert.equal(component.canScrollVertically(), false);
      assert.equal(component.canScrollHorizontally(), false);
      assert.equal(component.refs.horizontalScrollbar, undefined);
      assert.equal(component.refs.verticalScrollbar, undefined);
    });
  });
});
