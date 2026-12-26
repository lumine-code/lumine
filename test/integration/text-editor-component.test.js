const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant, isEqual } = require("@lumine-code/underscore-plus");
const {
  conditionPromise,
  timeoutPromise: wait,
  waitForFrames,
} = require("../../spec/helpers/async-spec-helpers");

const createRandom = require("../../spec/helpers/seeded-random");
const { getRandomBufferRange, buildRandomLines } = require("../../spec/helpers/random");
const TextEditorComponent = require("../../src/text-editor-component");
const TextEditorElement = require("../../src/text-editor-element");
const TextEditor = require("../../src/text-editor");
const ViewRegistry = require("../../src/view-registry");
const TextBuffer = require("../../src/text-buffer");
const { Point } = TextBuffer;
const fs = require("fs");
const path = require("path");
const electron = require("electron");
const clipboardBridge = require("../../src/clipboard-bridge");
const { beginLayoutDrag } = require("../../src/layout-drag");
const { beginLayoutResize } = require("../../src/layout-resize");
const {
  roundToPhysicalPixelBoundary,
  UPDATE_MODE_NORMAL,
  UPDATE_MODE_SCROLL_TILES,
} = require("../../src/text-editor-component-helpers");

function createClipboardData(initialData = {}) {
  const data = new Map(Object.entries(initialData));
  return {
    getData(type) {
      return data.get(type) || "";
    },
    setData(type, value) {
      data.set(type, value);
    },
  };
}

const defaultScheduler = TextEditorComponent.getScheduler();
const alternativeScheduler = new ViewRegistry({
  document: {
    defaultView: {
      document: { visibilityState: "visible" },
      requestAnimationFrame: (callback) => setTimeout(callback, 0),
      cancelAnimationFrame: (timeout) => clearTimeout(timeout),
    },
  },
});
// Every `await component.getNextUpdatePromise()` in this file is an untimed
// wait on a single scheduler flush, so the scheduler has to be one that always
// runs. The default one is driven by `requestAnimationFrame`, which this
// Chromium suspends for a window it does not consider rendered (see
// src/initialize-test-window.js) — and macOS, whose WindowServer reports real
// occlusion, is exactly where that happens. Excluding darwin here left it the
// only platform waiting on the compositor, which is what timed out at 120s.
function useAlternativeScheduler() {
  TextEditorComponent.setScheduler(alternativeScheduler);
}

function restoreDefaultScheduler() {
  TextEditorComponent.setScheduler(defaultScheduler);
}

const SAMPLE_TEXT = fs.readFileSync(
  path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures", "sample.js"),
  "utf8",
);

const SAMPLE_WITH_RTL_TEXT = fs.readFileSync(
  path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "sample-with-rtl-text.js",
  ),
  "utf8",
);

class DummyElement extends HTMLElement {
  connectedCallback() {
    this.didAttach();
  }
}

const editors = [];
let verticalScrollbarWidth, horizontalScrollbarHeight;

describe("TextEditorComponent", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  beforeEach(() => {
    useAlternativeScheduler();
  });

  beforeEach(() => {
    if (!window.customElements.get("text-editor-component-test-element")) {
      window.customElements.define("text-editor-component-test-element", DummyElement);
    }
  });

  beforeEach(() => {
    // Fix custom rail thickness independently of native system scrollbar settings.
    const scrollbarStyle = document.createElement("style");
    scrollbarStyle.textContent = "lumine-text-editor { --scrollbar-size-editor: 10px; }";
    globalThis.attachToDOM(scrollbarStyle);

    if (verticalScrollbarWidth == null) {
      const { component, element } = buildComponent({
        text: "abcdefgh\n".repeat(10),
        width: 30,
        height: 30,
      });
      verticalScrollbarWidth = getVerticalScrollbarWidth(component);
      horizontalScrollbarHeight = getHorizontalScrollbarHeight(component);
      element.remove();
    }
  });

  afterEach(() => {
    for (const editor of editors) {
      editor.destroy();
    }
    editors.length = 0;
    // Drop anything still queued, so a spec that did time out cannot bleed a
    // pending writer into the next one.
    alternativeScheduler.clearDocumentRequests();
    restoreDefaultScheduler();
  });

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
        assert.ok(
          Math.abs(
            component.getScrollContainerClientWidth() -
              (component.getScrollContainerWidth() - component.getVerticalScrollbarWidth()),
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            component.getScrollContainerClientHeight() -
              (100 - component.getHorizontalScrollbarHeight()),
          ) <= 1,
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
        assert.ok(
          Math.abs(
            component.getScrollContainerClientWidth() - (100 - component.getGutterContainerWidth()),
          ) <= 1,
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
        assert.ok(Math.abs(component.getScrollContainerClientHeight() - 90) <= 1);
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
        assert.ok(
          Math.abs(viewport.right - (container.right - component.getVerticalScrollbarWidth())) <= 1,
        );
        assert.ok(
          Math.abs(
            viewport.bottom - (container.bottom - component.getHorizontalScrollbarHeight()),
          ) <= 1,
        );
        const x = container.right - 2;
        const y = container.top + component.getLineHeight() / 2;
        const reservedHit = document.elementFromPoint(x, y);
        assert.equal(component.refs.content.contains(reservedHit), false);
        element.dataset.scrollbarLayout = "overlay";
        assert.ok(
          Math.abs(
            component.refs.contentViewport.getBoundingClientRect().right - container.right,
          ) <= 1,
        );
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
        assert.ok(Math.abs(component.getScrollRight() - component.getContentWidth()) <= 1);
        assert.ok(Math.abs(component.getScrollBottom() - component.getContentHeight()) <= 1);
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
      assert.ok(
        isEqual(
          queryOnScreenLineNumberElements(element).map((element) => element.textContent.trim()),
          ["10", "11", "12", "4", "5", "6", "7", "8", "9"],
        ),
      );
      assert.ok(
        isEqual(
          queryOnScreenLineElements(element).map((element) => element.dataset.screenRow),
          ["9", "10", "11", "3", "4", "5", "6", "7", "8"],
        ),
      );
      assert.ok(
        isEqual(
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
        ),
      );

      await setScrollTop(component, 2.5 * component.getLineHeight());
      assert.ok(
        isEqual(
          queryOnScreenLineNumberElements(element).map((element) => element.textContent.trim()),
          ["1", "2", "3", "4", "5", "6", "7", "8", "9"],
        ),
      );
      assert.ok(
        isEqual(
          queryOnScreenLineElements(element).map((element) => element.dataset.screenRow),
          ["0", "1", "2", "3", "4", "5", "6", "7", "8"],
        ),
      );
      assert.ok(
        isEqual(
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
        ),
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
      assert.ok(Math.abs(component.refs.content.offsetHeight - component.getContentHeight()) <= 1);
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
      assert.ok(Math.abs(lineNumberGutterElement.offsetHeight - component.getScrollHeight()) <= 1);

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
      assert.ok(Math.abs(lineNumberGutterElement.offsetHeight - component.getScrollHeight()) <= 1);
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
      assert.ok(Math.abs(component.getScrollContainerClientHeight() - 100) <= 1);
      assert.ok(
        Math.abs(
          component.getScrollContainerClientWidth() - (100 - component.getGutterContainerWidth()),
        ) <= 1,
      );
      assert.ok(getVerticalScrollbarWidth(component) > 0);
      assert.ok(getHorizontalScrollbarHeight(component) > 0);
      assert.equal(verticalScrollbar.style.bottom, "0px");
      assert.ok(
        Math.abs(
          verticalScrollbar.getBoundingClientRect().bottom -
            component.refs.scrollContainer.getBoundingClientRect().bottom,
        ) <= 1,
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
      assert.ok(
        Math.abs(
          verticalScrollbar.getBoundingClientRect().bottom -
            component.refs.scrollContainer.getBoundingClientRect().bottom,
        ) <= 1,
      );
      assert.ok(Math.abs(component.getScrollContainerClientHeight() - 100) <= 1);
      assert.equal(horizontalScrollbar.classList.contains("is-scrollable"), false);
      assert.equal(component.refs.scrollContainer.querySelector(".scrollbar-corner"), null);

      await setScrollTop(component, component.getMaxScrollTop());
      assert.ok(
        Math.abs(component.refs.verticalScrollbar.props.scrollTop - component.getMaxScrollTop()) <=
          1,
      );
      assert.ok(Math.abs(component.getScrollBottom() - component.getContentHeight()) <= 1);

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

        assert.ok(Math.abs(getHorizontalScrollbarHeight(component) - 10) <= 1);
        assert.ok(Math.abs(getVerticalScrollbarWidth(component) - 10) <= 1);
        assert.ok(
          component.refs.horizontalScrollbar.element.style.right.indexOf("px") >= 1 &&
            Math.abs(
              parseFloat(component.refs.horizontalScrollbar.element.style.right) -
                parseFloat("10px"),
            ) <= 1,
        );
        assert.ok(
          component.refs.verticalScrollbar.element.style.bottom.indexOf("px") >= 1 &&
            Math.abs(
              parseFloat(component.refs.verticalScrollbar.element.style.bottom) - parseFloat("0px"),
            ) <= 1,
        );
        assert.ok(Math.abs(component.refs.horizontalScrollbar.props.scrollLeft - 10) <= 1);
        assert.ok(Math.abs(component.refs.verticalScrollbar.props.scrollTop - 20) <= 1);
        assert.ok(Math.abs(component.getScrollContainerClientHeight() - 100) <= 1);
        assert.ok(
          Math.abs(
            component.getScrollContainerClientWidth() - (100 - component.getGutterContainerWidth()),
          ) <= 1,
        );

        // Detaching and re-attaching the editor element.
        element.remove();
        globalThis.attachToDOM(element);

        assert.ok(Math.abs(getHorizontalScrollbarHeight(component) - 10) <= 1);
        assert.ok(Math.abs(getVerticalScrollbarWidth(component) - 10) <= 1);
        assert.ok(
          component.refs.horizontalScrollbar.element.style.right.indexOf("px") >= 1 &&
            Math.abs(
              parseFloat(component.refs.horizontalScrollbar.element.style.right) -
                parseFloat("10px"),
            ) <= 1,
        );
        assert.ok(
          component.refs.verticalScrollbar.element.style.bottom.indexOf("px") >= 1 &&
            Math.abs(
              parseFloat(component.refs.verticalScrollbar.element.style.bottom) - parseFloat("0px"),
            ) <= 1,
        );
        assert.ok(Math.abs(component.refs.horizontalScrollbar.props.scrollLeft - 10) <= 1);
        assert.ok(Math.abs(component.refs.verticalScrollbar.props.scrollTop - 20) <= 1);
        assert.ok(Math.abs(component.getScrollContainerClientHeight() - 100) <= 1);
        assert.ok(
          Math.abs(
            component.getScrollContainerClientWidth() - (100 - component.getGutterContainerWidth()),
          ) <= 1,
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

        // Every selection change here schedules a blink resume on a real timer,
        // and a resume blinks the cursors back off. At the default 300ms that is
        // a race the assertions below lose whenever a frame runs long under
        // full-suite load. No spec covers resumption, so push it out of reach
        // rather than depending on the wall clock.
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

        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");

        blink();
        component.updateSync();
        assert.equal(getComputedStyle(cursor1).opacity, "0");
        assert.equal(getComputedStyle(cursor2).opacity, "0");

        blink();
        component.updateSync();
        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");

        editor.moveRight();
        component.updateSync();

        assert.equal(getComputedStyle(cursor1).opacity, "1");
        assert.equal(getComputedStyle(cursor2).opacity, "1");
        assert.ok(
          window.clearInterval.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [1])),
        );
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
      assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
      assert.equal(hiddenInput.offsetTop, 0);
      assert.equal(hiddenInput.offsetLeft, 0);

      // Otherwise it is positioned at the last cursor position
      editor.addCursorAtScreenPosition([7, 4]);
      await component.getNextUpdatePromise();
      assert.equal(hiddenInput.getBoundingClientRect().top, clientTopForLine(component, 7));
      assert.ok(
        Math.abs(
          Math.round(hiddenInput.getBoundingClientRect().left) -
            clientLeftForCharacter(component, 7, 4),
        ) <= 1,
      );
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
      assert.ok(hiddenInput.offsetTop > 0);
      assert.ok(hiddenInput.offsetLeft > 0);

      await setScrollTop(component, 0);

      assert.ok(isEqual(component.decorationsToRender.cursors, []));
      assert.equal(hiddenInput.offsetTop, 0);
      assert.equal(hiddenInput.offsetLeft, 0);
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

    it("soft wraps lines based on the content width when soft wrap is enabled", async () => {
      let baseCharacterWidth, gutterContainerWidth;
      {
        const { component, editor } = buildComponent();
        baseCharacterWidth = component.getBaseCharacterWidth();
        gutterContainerWidth = component.getGutterContainerWidth();
        editor.destroy();
      }

      const { component, element, editor } = buildComponent({
        width: gutterContainerWidth + baseCharacterWidth * 55 + verticalScrollbarWidth,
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
      assert.ok(Math.abs(initialHeight - (component.getContentHeight() + 2 * editorPadding)) <= 1);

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
      assert.ok(
        Math.abs(element.offsetHeight - (component.getContentHeight() + 2 * editorPadding)) <= 1,
      );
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
        assert.ok(
          Math.abs(
            scrollContainer.getBoundingClientRect().left -
              Math.round(gutterContainer.element.getBoundingClientRect().right),
          ) <= 1,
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
      assert.ok(
        isEqual(
          Array.from(element.querySelectorAll(".line-number")).map((e) => e.textContent),
          ["00", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13"],
        ),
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
        assert.ok(
          isEqual(bufferRows, [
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
          ]),
        );
        assert.ok(
          isEqual(screenRows, [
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
          ]),
        );
      }

      editor.getBuffer().insert([2, 0], "\n");
      await component.getNextUpdatePromise();
      {
        const bufferRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.bufferRow);
        const screenRows = queryOnScreenLineNumberElements(element).map((e) => e.dataset.screenRow);
        assert.ok(
          isEqual(bufferRows, [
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
          ]),
        );
        assert.ok(
          isEqual(screenRows, [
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
          ]),
        );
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

    it("bails out of an in-flight scheduled update when the editor is destroyed before the flush (regression)", async (t) => {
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
      beforeEach(() => {
        useAlternativeScheduler();
      });

      afterEach(() => {
        restoreDefaultScheduler();
      });

      it(
        "renders the visible rows correctly after randomly mutating the editor",
        { timeout: 60000 },
        async () => {
          const initialSeed = Date.now();
          for (var i = 0; i < 20; i++) {
            let seed = initialSeed + i;
            // seed = 1520247533732
            const failureMessage = "Randomized test failed with seed: " + seed;
            const random = createRandom(seed);

            const rowsPerTile = random.intBetween(1, 6);
            const { component, element, editor } = buildComponent({
              rowsPerTile,
              autoHeight: false,
            });
            editor.setSoftWrapped(Boolean(random(2)));
            await setEditorWidthInCharacters(component, random(20));
            await setEditorHeightInLines(component, random(10));

            element.style.fontSize = random(20) + "px";
            element.style.lineHeight = random.floatBetween(0.1, 2.0);
            TextEditor.didUpdateStyles();
            await component.getNextUpdatePromise();

            element.focus();

            for (var j = 0; j < 5; j++) {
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

            element.remove();
            editor.destroy();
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

  window.describeWithDocumentFocus("focus", () => {
    it("focuses the hidden input element and adds the is-focused class when focused", async () => {
      const { component, element } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;

      assert.notEqual(document.activeElement, hiddenInput);
      element.focus();
      assert.equal(document.activeElement, hiddenInput);
      // element.focus() sets `focused` synchronously through the hidden input's
      // focus event, so render synchronously. An async wait here would let
      // Windows CI momentarily drop OS window focus and blur the input, clearing
      // `is-focused` before the assertion.
      component.updateSync();
      assert.equal(element.classList.contains("is-focused"), true);

      element.focus(); // focusing back to the element does not blur
      assert.equal(document.activeElement, hiddenInput);
      assert.equal(element.classList.contains("is-focused"), true);

      document.body.focus();
      assert.notEqual(document.activeElement, hiddenInput);
      await component.getNextUpdatePromise();
      assert.equal(element.classList.contains("is-focused"), false);
    });

    it("updates the component when the hidden input is focused directly", async () => {
      const { component, element } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      assert.equal(element.classList.contains("is-focused"), false);
      assert.notEqual(document.activeElement, hiddenInput);

      hiddenInput.focus();
      // Focusing the hidden input sets `focused` synchronously; render
      // synchronously so no async gap lets a spurious OS-window blur clear it.
      component.updateSync();
      assert.equal(element.classList.contains("is-focused"), true);
    });

    it("gracefully handles a focus event that occurs prior to the attachedCallback of the element", () => {
      const { component, element } = buildComponent({ attach: false });
      const parent = document.createElement("text-editor-component-test-element");
      parent.appendChild(element);
      parent.didAttach = () => element.focus();
      globalThis.attachToDOM(parent);
      assert.equal(document.activeElement, component.refs.cursorsAndInput.refs.hiddenInput);
    });

    it("gracefully handles a focus event that occurs prior to detecting the element has become visible", async () => {
      const { component, element } = buildComponent({ attach: false });
      element.style.display = "none";
      globalThis.attachToDOM(element);
      element.style.display = "block";
      element.focus();
      await component.getNextUpdatePromise();

      assert.equal(document.activeElement, component.refs.cursorsAndInput.refs.hiddenInput);
    });

    it("emits blur events only when focus shifts to something other than the editor itself or its hidden input", () => {
      const { element } = buildComponent();

      let blurEventCount = 0;
      element.addEventListener("blur", () => blurEventCount++);

      element.focus();
      assert.equal(blurEventCount, 0);
      element.focus();
      assert.equal(blurEventCount, 0);
      document.body.focus();
      assert.equal(blurEventCount, 1);
    });

    it("keeps focus when a render repositions the cursors container around a foreign element", () => {
      // A package may append its own overlay into `.lines` (color-inline does),
      // which leaves the cursors container with a trailing sibling, so the
      // next render repositions it to keep it last. Re-inserting the subtree
      // that holds the focused hidden input silently dropped focus on `body`;
      // the reposition has to move it atomically instead.
      const { component, element, editor } = buildComponent();
      const { hiddenInput } = component.refs.cursorsAndInput.refs;
      element.focus();
      assert.equal(document.activeElement, hiddenInput);

      const foreign = document.createElement("div");
      component.refs.lineTiles.appendChild(foreign);
      editor.setText("changed");
      component.updateSync();

      assert.equal(component.refs.cursorsAndInput.element.nextSibling, null);
      assert.equal(document.activeElement, hiddenInput);
    });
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
      assert.ok(
        Math.abs(
          component.getScrollBottom() -
            (6 + 1 + editor.verticalScrollMargin) * component.getLineHeight(),
        ) <= 1,
      );

      editor.scrollToScreenPosition([8, 0]);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.getScrollBottom() -
            (8 + 1 + editor.verticalScrollMargin) * component.measurements.lineHeight,
        ) <= 1,
      );

      editor.scrollToScreenPosition([3, 0]);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.getScrollTop() -
            (3 - editor.verticalScrollMargin) * component.measurements.lineHeight,
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollBottom() -
            (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
        ) <= 1,
      );

      editor.scrollToScreenPosition([6, 4]);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.getScrollBottom() -
            (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
        ) <= 1,
      );

      editor.scrollToScreenRange([
        [4, 4],
        [6, 4],
      ]);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.getScrollTop() - (4 - scrollMarginInLines) * component.measurements.lineHeight,
        ) <= 1,
      );

      editor.scrollToScreenRange(
        [
          [4, 4],
          [6, 4],
        ],
        { reversed: false },
      );
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.getScrollBottom() -
            (6 + 1 + scrollMarginInLines) * component.measurements.lineHeight,
        ) <= 1,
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
      assert.ok(Math.abs(actualScrollCenter - expectedScrollCenter) < 0.5 * 10 ** -0);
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
        assert.ok(
          Math.abs(
            component.getScrollTop() - (10 * lineHeight - offsetForPercentage(component, 25)),
          ) <= 1,
        );

        // Strict: it scrolls back for a row that is already comfortably on
        // screen, which the default behaviour never does.
        editor.scrollToScreenPosition([11, 0], { mode: 25 });
        await component.getNextUpdatePromise();
        assert.ok(
          Math.abs(
            component.getScrollTop() - (11 * lineHeight - offsetForPercentage(component, 25)),
          ) <= 1,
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
        assert.ok(
          Math.abs(
            component.getScrollTop() - (12 * lineHeight - offsetForPercentage(component, 60)),
          ) <= 1,
        );

        // Above the zone now, so the row lands on its upper edge instead.
        editor.scrollToScreenPosition([9, 0], { mode: [20, 60] });
        await component.getNextUpdatePromise();
        assert.ok(
          Math.abs(
            component.getScrollTop() - (9 * lineHeight - offsetForPercentage(component, 20)),
          ) <= 1,
        );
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

        assert.ok(
          Math.abs(byZone.component.getScrollTop() - byDefault.component.getScrollTop()) <= 1,
        );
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

          assert.ok(
            Math.abs(byZone.component.getScrollTop() - byDefault.component.getScrollTop()) <= 1,
          );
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

        assert.ok(
          Math.abs(byZone.component.getScrollTop() - byCenter.component.getScrollTop()) <= 1,
        );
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

          assert.ok(
            Math.abs(byZone.component.getScrollTop() - byCenter.component.getScrollTop()) <= 1,
          );
        });
      }

      it("lands on the opposite edge when the pair is inverted", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        // Same band as [0, 50], but leaving through the bottom throws the row
        // up to the top of it rather than resting it on the edge it crossed.
        editor.scrollToScreenPosition([12, 0], { mode: [50, 0] });
        await component.getNextUpdatePromise();
        assert.ok(
          Math.abs(
            component.getScrollTop() - (12 * lineHeight - offsetForPercentage(component, 0)),
          ) <= 1,
        );

        // And leaving through the top throws it down to the bottom of the band.
        editor.scrollToScreenPosition([11, 0], { mode: [50, 0] });
        await component.getNextUpdatePromise();
        assert.ok(
          Math.abs(
            component.getScrollTop() - (11 * lineHeight - offsetForPercentage(component, 50)),
          ) <= 1,
        );
      });

      it("clamps percentages to 0-100", async () => {
        const { component, editor } = await buildZoneComponent();
        const lineHeight = component.getLineHeight();

        editor.scrollToScreenPosition([12, 0], { mode: [-40, 900] });
        await component.getNextUpdatePromise();
        assert.ok(
          Math.abs(
            component.getScrollTop() - (12 * lineHeight - offsetForPercentage(component, 100)),
          ) <= 1,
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
        assert.ok(
          Math.abs(
            component.getScrollBottom() -
              ((30 + 1) * lineHeight + component.getVerticalAutoscrollMargin()),
          ) <= 1,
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
      assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);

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
      assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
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
      assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
    });

    it("correctly autoscrolls after inserting a line that exceeds the current content width", async () => {
      const { component, element, editor } = buildComponent();
      element.style.width =
        component.getGutterContainerWidth() + component.getContentWidth() + "px";
      await component.getNextUpdatePromise();

      editor.setCursorScreenPosition([0, Infinity]);
      editor.insertText("x".repeat(100));
      await component.getNextUpdatePromise();

      assert.ok(
        Math.abs(
          component.getScrollLeft() -
            (component.getScrollWidth() - component.getScrollContainerClientWidth()),
        ) <= 1,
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
      assert.ok(
        Math.abs(component.getScrollBottom() - (10 + 1) * component.measurements.lineHeight) <= 1,
      );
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

      assert.ok(
        Math.abs(
          component.getScrollTop() -
            (component.getScrollHeight() - component.getScrollContainerClientHeight()),
        ) <= 1,
      );
      assert.ok(
        Math.abs(
          component.getScrollLeft() -
            (component.getScrollWidth() - component.getScrollContainerClientWidth()),
        ) <= 1,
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
      assert.ok(Math.abs(component.getScrollTopRow() - 6) <= 1);
      assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
      // The stored position is exact; the rendered transform quantizes it to
      // the physical grid (one CSS pixel in the spec environment).
      assert.equal(
        component.refs.content.style.transform,
        `translate(0px, -${Math.round(component.getScrollTop())}px)`,
      );

      // Allows the scrollTopRow to be updated while attached
      component.setScrollTopRow(4);
      assert.ok(Math.abs(component.getScrollTopRow() - 4) <= 1);
      assert.ok(
        Math.abs(component.getScrollTop() - Math.round(4 * component.getLineHeight())) <= 1,
      );

      // Preserves the scrollTopRow when detached
      element.remove();
      assert.ok(Math.abs(component.getScrollTopRow() - 4) <= 1);
      assert.ok(
        Math.abs(component.getScrollTop() - Math.round(4 * component.getLineHeight())) <= 1,
      );

      component.setScrollTopRow(6);
      assert.ok(Math.abs(component.getScrollTopRow() - 6) <= 1);
      assert.ok(
        Math.abs(component.getScrollTop() - Math.round(6 * component.getLineHeight())) <= 1,
      );

      globalThis.attachToDOM(element);
      element.style.height = "60px";
      assert.ok(Math.abs(component.getScrollTopRow() - 6) <= 1);
      assert.ok(
        Math.abs(component.getScrollTop() - Math.round(6 * component.getLineHeight())) <= 1,
      );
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
      assert.ok(
        Math.abs(component.getScrollLeft() - 2 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -0,
      );

      // Allows the scrollTopRow to be updated while attached
      component.setScrollLeftColumn(4);
      assert.ok(
        Math.abs(component.getScrollLeft() - 4 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -0,
      );

      // Preserves the scrollTopRow when detached
      element.remove();
      assert.ok(
        Math.abs(component.getScrollLeft() - 4 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -0,
      );

      component.setScrollLeftColumn(6);
      assert.ok(
        Math.abs(component.getScrollLeft() - 6 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -0,
      );

      globalThis.attachToDOM(element);
      element.style.width = "60px";
      assert.ok(
        Math.abs(component.getScrollLeft() - 6 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -0,
      );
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
        assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
        assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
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
        assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
        assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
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
        assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
        assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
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
        assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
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
        assert.ok(Math.abs(component.getScrollLeft() - expectedScrollLeft) <= 1);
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
      assert.ok(Math.abs(component.getScrollTop() - expectedScrollTop) <= 1);
      assert.equal(started, 1);
      assert.equal(ended, 1);
    });

    it("keeps native disposal out of the wheel event and subsequent animation frames", (t) => {
      const { idleDisposals } = require("../../src/idle-disposal-queue");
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
      assert.ok(Math.abs(component.getScrollTop() - 20 * wheelScrollMultiplier) <= 1);
    });

    it("accepts synthetic wheel input without a timestamp", (t) => {
      const { component } = buildSmoothComponent();
      const preventDefault = t.mock.fn();

      component.didMouseWheel({ deltaY: 20, preventDefault });

      assert.notEqual(preventDefault.mock.callCount(), 0);
      driveAnimationToCompletion(component);
      assert.ok(Math.abs(component.getScrollTop() - 20 * wheelScrollMultiplier) <= 1);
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
      assert.ok(Math.abs(component.getScrollLeft() - 14 * wheelScrollMultiplier) <= 1);
      assert.ok(Math.abs(component.getScrollTop() - 33 * wheelScrollMultiplier) <= 1);
      assert.equal(component.scrollAnimator.isAnimating(), false);
    });

    it("respects reduced motion for ordinary wheel steps", () => {
      const { component } = buildSmoothComponent();
      motionPreference.matches = true;
      component.didMouseWheel({ deltaY: 100, preventDefault() {} });
      component.scrollAnimator.advance(FRAME);
      assert.ok(Math.abs(component.getScrollTop() - 100 * wheelScrollMultiplier) <= 1);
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
      assert.ok(Math.abs(component.getScrollLeft() - (10.25 + 3.5) * wheelScrollMultiplier) <= 1);
      assert.equal(animator.isAnimating(), true);
      assert.equal(preventDefault.mock.callCount(), 3);
      driveAnimationToCompletion(component);
      assert.ok(Math.abs(component.getScrollTop() - target) <= 1);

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
      assert.ok(Math.abs(component.getScrollTop() - 20 * wheelScrollMultiplier) <= 1);

      lumine.config.set("editor.smoothScrolling", false);
      const scrollTop = component.getScrollTop();
      component.didMouseWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, preventDefault });
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.ok(Math.abs(component.getScrollTop() - (scrollTop + 20 * wheelScrollMultiplier)) <= 1);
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
      assert.ok(Math.abs(component.getScrollTop() - 20 * wheelScrollMultiplier * 5) <= 1);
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
          assert.ok(
            Math.abs(alt.getScrollTop() / multiplier - ordinary.getScrollTop()) < 0.5 * 10 ** -7,
          );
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
      assert.ok(
        Math.abs(
          component.getScrollTop() - 2 * component.getLineHeight() * wheelScrollMultiplier,
        ) <= 1,
      );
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
      assert.ok(Math.abs(component.getScrollTop() - 2 * 20 * wheelScrollMultiplier) <= 1);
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
      assert.ok(
        Math.abs(component.refs.verticalScrollbar.props.scrollTop - component.getScrollTop()) <= 1,
      );
      assert.ok(
        Math.abs(component.refs.horizontalScrollbar.props.scrollLeft - component.getScrollLeft()) <=
          1,
      );
      assert.equal(component.scrollTopPending, false);
      assert.equal(component.scrollLeftPending, false);

      // Direct thumb input takes over without waiting for a native scroll event.
      const userScrollTop = component.getScrollTop() + 1;
      component.didScrollScrollbar({ orientation: "vertical", position: userScrollTop });
      assert.equal(updateSync.mock.callCount(), 1);
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.equal(component.getScrollTop(), userScrollTop);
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
      assert.ok(Math.abs(component.getScrollTop() - targetScrollTop) <= 1);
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
      assert.ok(
        updateSync.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ updateMode: UPDATE_MODE_SCROLL_TILES }]),
        ),
      );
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
          labelFn.mock.calls
            .map((call) => call.arguments)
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
          assert.ok(
            Math.abs(
              lineNumber.getBoundingClientRect().top -
                lineNodeForScreenRow(component, screenRow).getBoundingClientRect().top,
            ) <= 1,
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
      assert.ok(
        updateSync.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ updateMode: UPDATE_MODE_NORMAL }]),
        ),
      );
      updateSync.mock.resetCalls();
      component.blockDecorationsToMeasure.clear();

      component.decorationsToRender.overlays.push({});
      assert.equal(
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true }),
        false,
      );
      assert.equal(updateSync.mock.callCount(), 1);
      assert.ok(
        updateSync.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ updateMode: UPDATE_MODE_NORMAL }]),
        ),
      );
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
      assert.ok(
        update.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ updateMode: UPDATE_MODE_NORMAL }]),
        ),
      );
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
      assert.ok(
        update.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ updateMode: UPDATE_MODE_NORMAL }]),
        ),
      );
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
      assert.ok(Math.abs(component.getScrollTop() - initialScrollTop) <= 1);
      assert.ok(Math.abs(component.getScrollLeft() - initialScrollLeft) <= 1);

      setScrollTop(component, null);
      setScrollLeft(component, null);
      await component.getNextUpdatePromise();
      assert.ok(Math.abs(component.getScrollTop() - initialScrollTop) <= 1);
      assert.ok(Math.abs(component.getScrollLeft() - initialScrollLeft) <= 1);

      setScrollTop(component, undefined);
      setScrollLeft(component, undefined);
      await component.getNextUpdatePromise();
      assert.ok(Math.abs(component.getScrollTop() - initialScrollTop) <= 1);
      assert.ok(Math.abs(component.getScrollLeft() - initialScrollLeft) <= 1);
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

      assert.ok(Math.abs(anchorOffset() - initialOffset) < 0.001);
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
      assert.ok(Math.abs(decorationTop() - (beforeGrowth - 100)) < 0.5 * 10 ** -0);

      // Pinned: the decoration's own top is what holds, however many passes the
      // gesture takes.
      const pin = component.pinScrollAnchorToBlockDecoration(decoration);
      const pinnedTop = decorationTop();
      await grow(240);
      assert.ok(Math.abs(decorationTop() - pinnedTop) < 0.5 * 10 ** -0);
      await grow(340);
      assert.ok(Math.abs(decorationTop() - pinnedTop) < 0.5 * 10 ** -0);

      // Released, and the viewport top is in charge again.
      pin.dispose();
      const afterRelease = decorationTop();
      await grow(440);
      assert.ok(Math.abs(decorationTop() - (afterRelease - 100)) < 0.5 * 10 ** -0);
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
      assert.ok(Math.abs(itemBottom() - (bottomBefore + 100)) < 0.5 * 10 ** -0);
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

  describe("active line numbers", () => {
    function activeRows(element) {
      return Array.from(
        element.querySelectorAll('.gutter[gutter-name="line-number"] .active-line-number'),
        (node) => Number(node.dataset.bufferRow),
      );
    }

    it("moves the primary cursor state without discarding line number decorations", async () => {
      const { component, element, editor } = buildComponent({ text: "zero\none\ntwo" });
      const marker = editor.markBufferRange([
        [0, 0],
        [0, 2],
      ]);
      editor.decorateMarker(marker, { type: "line-number", class: "package-decoration" });
      await component.getNextUpdatePromise();
      const firstRow = lineNumberNodeForScreenRow(component, 0);
      assert.ok(isEqual(activeRows(element), [0]));
      assert.ok(firstRow.classList.contains("package-decoration"));

      editor.setCursorBufferPosition([1, 1]);
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [1]));
      assert.equal(lineNumberNodeForScreenRow(component, 0), firstRow);
      assert.ok(!firstRow.classList.contains("active-line-number"));
      assert.ok(firstRow.classList.contains("package-decoration"));
    });

    it("follows forward and reversed selection heads including a head at column zero", async () => {
      const { component, element, editor } = buildComponent({ text: "zero\none\ntwo" });
      const range = [
        [0, 1],
        [2, 0],
      ];
      editor.setSelectedBufferRange(range);
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [2]));

      editor.setSelectedBufferRange(range, { reversed: true });
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [0]));
    });

    it("marks only the primary cursor and promotes the previous one on removal", async () => {
      const { component, element, editor } = buildComponent({ text: "zero\none\ntwo" });
      const primaryCursor = editor.addCursorAtBufferPosition([2, 1]);
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [2]));

      primaryCursor.destroy();
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [0]));
    });

    it("keeps the numbered buffer row active on a soft wrap continuation", async () => {
      const { component, element, editor } = buildComponent({
        text: "abcdefghijklmno\nnext",
        softWrapped: true,
      });
      await setEditorWidthInCharacters(component, 5);
      editor.setCursorBufferPosition([0, 12]);
      await component.getNextUpdatePromise();
      assert.ok(editor.getCursorScreenPosition().row > 0);
      assert.ok(lineNumberNodeForScreenRow(component, 0).classList.contains("active-line-number"));
      assert.equal(
        activeRows(element).every((row) => row === 0),
        true,
      );
    });

    it("refreshes recycled and remounted rows while leaving custom gutters and mini editors alone", async () => {
      const { component, element, editor } = buildComponent({
        text: Array.from({ length: 40 }, (_, row) => `row ${row}`).join("\n"),
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 3);
      const customGutter = editor.addGutter({ name: "custom-numbers", type: "line-number" });
      editor.setCursorBufferPosition([20, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      await setScrollTop(component, 20 * component.getLineHeight());
      assert.ok(isEqual(activeRows(element), [20]));
      assert.equal(customGutter.getElement().querySelector(".active-line-number"), null);

      editor.setCursorBufferPosition([21, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [21]));
      await setScrollTop(component, 0);
      assert.ok(isEqual(activeRows(element), []));
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [0]));

      const gutter = editor.getLineNumberGutter();
      gutter.hide();
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), []));
      editor.setCursorBufferPosition([1, 0], { autoscroll: false });
      gutter.show();
      await component.getNextUpdatePromise();
      assert.ok(isEqual(activeRows(element), [1]));

      editor.update({ mini: true });
      await component.getNextUpdatePromise();
      assert.equal(element.querySelector(".active-line-number"), null);
    });
  });

  describe("line and line number decorations", () => {
    it("adds decoration classes on screen lines spanned by decorated markers", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
      });
      await setEditorWidthInCharacters(component, 55);
      assert.equal(
        lineNodeForScreenRow(component, 3).textContent,
        "    var pivot = items.shift(), current, left = [], ",
      );
      assert.equal(lineNodeForScreenRow(component, 4).textContent, "    right = [];");

      const marker1 = editor.markScreenRange([
        [1, 10],
        [3, 10],
      ]);
      const layer = editor.addMarkerLayer();
      layer.markScreenPosition([5, 0]);
      layer.markScreenPosition([8, 0]);
      const marker4 = layer.markScreenPosition([10, 0]);
      editor.decorateMarker(marker1, {
        type: ["line", "line-number"],
        class: "a",
      });
      const layerDecoration = editor.decorateMarkerLayer(layer, {
        type: ["line", "line-number"],
        class: "b",
      });
      layerDecoration.setPropertiesForMarker(marker4, {
        type: "line",
        class: "c",
      });
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 4).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 8).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 10).classList.contains("b"), false);
      assert.equal(lineNodeForScreenRow(component, 10).classList.contains("c"), true);

      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 3).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 4).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 8).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 10).classList.contains("b"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 10).classList.contains("c"), false);

      marker1.setScreenRange([
        [5, 0],
        [8, 0],
      ]);
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 4).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 5).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 6).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 7).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 8).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 8).classList.contains("b"), true);

      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 3).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 4).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 5).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 6).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 7).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 8).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 8).classList.contains("b"), true);
    });

    it("honors the onlyEmpty and onlyNonEmpty decoration options", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markScreenPosition([1, 0]);
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "a",
        onlyEmpty: true,
      });
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "b",
        onlyNonEmpty: true,
      });
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "c",
      });
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("b"), false);
      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("c"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("b"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("c"), true);

      marker.setScreenRange([
        [1, 0],
        [2, 4],
      ]);
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("c"), true);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("c"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("c"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("c"), true);
    });

    it("honors the onlyHead option", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markScreenRange([
        [1, 4],
        [3, 4],
      ]);
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "a",
        onlyHead: true,
      });
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 1).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 3).classList.contains("a"), true);
    });

    it("decorates the head row of onlyHead decorations whose range ends at column 0", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markScreenRange([
        [1, 4],
        [3, 0],
      ]);
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "a",
        onlyHead: true,
      });
      const reversedMarker = editor.markScreenRange(
        [
          [5, 0],
          [7, 2],
        ],
        { reversed: true },
      );
      editor.decorateMarker(reversedMarker, {
        type: ["line", "line-number"],
        class: "b",
        onlyHead: true,
      });
      await component.getNextUpdatePromise();

      // The head sits at the start of row 3; it is still on row 3.
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), false);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("a"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 2).classList.contains("a"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 3).classList.contains("a"), true);

      assert.equal(lineNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 7).classList.contains("b"), false);
      assert.equal(lineNumberNodeForScreenRow(component, 5).classList.contains("b"), true);
      assert.equal(lineNumberNodeForScreenRow(component, 7).classList.contains("b"), false);
    });

    it("only decorates the last row of non-empty ranges that end at column 0 if omitEmptyLastRow is false", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markScreenRange([
        [1, 0],
        [3, 0],
      ]);
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "a",
      });
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "b",
        omitEmptyLastRow: false,
      });
      await component.getNextUpdatePromise();

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), true);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("a"), false);

      assert.equal(lineNodeForScreenRow(component, 1).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("b"), true);
      assert.equal(lineNodeForScreenRow(component, 3).classList.contains("b"), true);
    });

    it("does not decorate invalidated markers", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markScreenRange(
        [
          [1, 0],
          [3, 0],
        ],
        {
          invalidate: "touch",
        },
      );
      editor.decorateMarker(marker, {
        type: ["line", "line-number"],
        class: "a",
      });
      await component.getNextUpdatePromise();
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), true);

      editor.getBuffer().insert([2, 0], "x");
      assert.equal(marker.isValid(), false);
      await component.getNextUpdatePromise();
      assert.equal(lineNodeForScreenRow(component, 2).classList.contains("a"), false);
    });
  });

  describe("highlight decorations", () => {
    beforeEach(() => {
      useAlternativeScheduler();
    });

    afterEach(() => {
      restoreDefaultScheduler();
    });

    it("keeps unchanged highlight regions attached as the selection moves", async () => {
      const { component, element, editor } = buildComponent();
      const marker = editor.markScreenRange([
        [1, 2],
        [1, 10],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "word-diff" });
      await component.getNextUpdatePromise();
      const region = element.querySelector(".highlight.word-diff .region");
      assert.notEqual(region, null);
      editor.setSelectedScreenRange([
        [1, 1],
        [1, 6],
      ]);
      await component.getNextUpdatePromise();
      assert.equal(element.querySelector(".highlight.word-diff .region"), region);
      assert.notEqual(element.querySelector(".highlight.selection .region"), null);
      marker.setScreenRange([
        [1, 3],
        [1, 8],
      ]);
      await component.getNextUpdatePromise();
      expectHighlightRegionsToSpanRange(
        component,
        element.querySelectorAll(".highlight.word-diff .region"),
        1,
        3,
        8,
      );
    });

    it("renders single-line highlights", async () => {
      const { component, element, editor } = buildComponent();
      const marker = editor.markScreenRange([
        [1, 2],
        [1, 10],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });
      await component.getNextUpdatePromise();

      {
        const regions = element.querySelectorAll(".highlight.a .region.a");
        expectHighlightRegionsToSpanRange(component, regions, 1, 2, 10);
      }

      marker.setScreenRange([
        [1, 4],
        [1, 8],
      ]);
      await component.getNextUpdatePromise();

      {
        const regions = element.querySelectorAll(".highlight.a .region.a");
        expectHighlightRegionsToSpanRange(component, regions, 1, 4, 8);
      }
    });

    it("renders multi-line highlights", async () => {
      const { component, element, editor } = buildComponent({ rowsPerTile: 3 });
      const marker = editor.markScreenRange([
        [2, 4],
        [3, 4],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });

      await component.getNextUpdatePromise();

      {
        assert.equal(element.querySelectorAll(".highlight.a").length, 1);

        const regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 2);
        const region0Rect = regions[0].getBoundingClientRect();
        assert.equal(
          region0Rect.top,
          lineNodeForScreenRow(component, 2).getBoundingClientRect().top,
        );
        assert.equal(
          region0Rect.bottom,
          lineNodeForScreenRow(component, 2).getBoundingClientRect().bottom,
        );
        assert.ok(
          Math.abs(Math.round(region0Rect.left) - clientLeftForCharacter(component, 2, 4)) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(region0Rect.right) - component.refs.content.getBoundingClientRect().right,
          ) <= 1,
        );

        const region1Rect = regions[1].getBoundingClientRect();
        assert.ok(
          Math.abs(
            region1Rect.top - lineNodeForScreenRow(component, 3).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            region1Rect.bottom - lineNodeForScreenRow(component, 3).getBoundingClientRect().bottom,
          ) <= 1,
        );
        assert.ok(
          Math.abs(Math.round(region1Rect.left) - clientLeftForCharacter(component, 3, 0)) <= 1,
        );
        assert.ok(
          Math.abs(Math.round(region1Rect.right) - clientLeftForCharacter(component, 3, 4)) <= 1,
        );
      }

      marker.setScreenRange([
        [2, 4],
        [5, 4],
      ]);
      await component.getNextUpdatePromise();

      {
        assert.equal(element.querySelectorAll(".highlight.a").length, 1);

        const regions = element.querySelectorAll(".highlight.a .region.a");
        assert.equal(regions.length, 3);

        const region0Rect = regions[0].getBoundingClientRect();
        assert.ok(
          Math.abs(
            region0Rect.top - lineNodeForScreenRow(component, 2).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            region0Rect.bottom - lineNodeForScreenRow(component, 2).getBoundingClientRect().bottom,
          ) <= 1,
        );
        assert.ok(
          Math.abs(Math.round(region0Rect.left) - clientLeftForCharacter(component, 2, 4)) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(region0Rect.right) - component.refs.content.getBoundingClientRect().right,
          ) <= 1,
        );

        const region1Rect = regions[1].getBoundingClientRect();
        assert.ok(
          Math.abs(
            region1Rect.top - lineNodeForScreenRow(component, 3).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            region1Rect.bottom - lineNodeForScreenRow(component, 5).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(region1Rect.left) - component.refs.content.getBoundingClientRect().left,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(region1Rect.right) - component.refs.content.getBoundingClientRect().right,
          ) <= 1,
        );

        const region2Rect = regions[2].getBoundingClientRect();
        assert.ok(
          Math.abs(
            region2Rect.top - lineNodeForScreenRow(component, 5).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            region2Rect.bottom - lineNodeForScreenRow(component, 6).getBoundingClientRect().top,
          ) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(region2Rect.left) - component.refs.content.getBoundingClientRect().left,
          ) <= 1,
        );
        assert.ok(
          Math.abs(Math.round(region2Rect.right) - clientLeftForCharacter(component, 5, 4)) <= 1,
        );
      }
    });

    it("can flash highlight decorations", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });
      const marker = editor.markScreenRange([
        [2, 4],
        [3, 4],
      ]);
      const decoration = editor.decorateMarker(marker, {
        type: "highlight",
        class: "a",
      });
      decoration.flash("b", 10);

      // Flash on initial appearance of highlight
      await component.getNextUpdatePromise();
      const highlights = element.querySelectorAll(".highlight.a");
      assert.equal(highlights.length, 1);

      assert.equal(highlights[0].classList.contains("b"), true);

      await conditionPromise(() => !highlights[0].classList.contains("b"));

      // Don't flash on next update if another flash wasn't requested
      await setScrollTop(component, 100);
      assert.equal(highlights[0].classList.contains("b"), false);

      // Flashing the same class again before the first flash completes
      // removes the flash class and adds it back on the next frame to ensure
      // CSS transitions apply to the second flash.
      decoration.flash("e", 100);
      await component.getNextUpdatePromise();
      assert.equal(highlights[0].classList.contains("e"), true);

      decoration.flash("e", 100);
      await component.getNextUpdatePromise();
      assert.equal(highlights[0].classList.contains("e"), false);

      await conditionPromise(() => highlights[0].classList.contains("e"));
      await conditionPromise(() => !highlights[0].classList.contains("e"));
    });

    it("does not carry a pending selection flash to a manually selected range", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });

      editor.setSelectedBufferRange(
        [
          [2, 0],
          [2, 4],
        ],
        { flash: true, autoscroll: false },
      );

      // Equivalent to a click and drag arriving before the next render.
      editor.setCursorScreenPosition([3, 0], { autoscroll: false });
      editor.selectToScreenPosition([3, 4], { autoscroll: false });

      await component.getNextUpdatePromise();

      assert.ok(
        isEqual(editor.getSelectedScreenRange(), [
          [3, 0],
          [3, 4],
        ]),
      );
      const selection = element.querySelector(".highlight.selection");
      assert.notEqual(selection, null);
      assert.equal(selection.classList.contains("flash"), false);
    });

    it("keeps a pending selection flash when an edit moves the selected text", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });

      editor.setSelectedBufferRange(
        [
          [2, 0],
          [2, 4],
        ],
        { flash: true, autoscroll: false },
      );
      editor.getBuffer().insert([0, 0], "new row\n");

      await component.getNextUpdatePromise();

      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [3, 0],
          [3, 4],
        ]),
      );
      assert.equal(element.querySelector(".highlight.selection").classList.contains("flash"), true);
    });

    it("stops an active selection flash when the range changes", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });

      editor.setSelectedBufferRange(
        [
          [2, 0],
          [2, 4],
        ],
        { flash: true, autoscroll: false },
      );
      await component.getNextUpdatePromise();

      const selection = element.querySelector(".highlight.selection");
      assert.equal(selection.classList.contains("flash"), true);

      editor.selectToScreenPosition([3, 4], { autoscroll: false });
      await component.getNextUpdatePromise();

      assert.equal(selection.classList.contains("flash"), false);
    });

    it("does not resume a selection flash after its range changes", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });
      const range = [
        [2, 0],
        [2, 4],
      ];

      editor.setSelectedBufferRange(range, { flash: true, autoscroll: false });
      await component.getNextUpdatePromise();
      const selection = element.querySelector(".highlight.selection");
      assert.equal(selection.classList.contains("flash"), true);

      // Repeating the same flash removes the class until the next animation
      // frame so that its CSS animation restarts.
      editor.setSelectedBufferRange(range, { flash: true, autoscroll: false });
      await component.getNextUpdatePromise();
      assert.equal(selection.classList.contains("flash"), false);

      // A synchronous drag update must also cancel that queued restart.
      editor.selectToScreenPosition([3, 4], { autoscroll: false });
      component.updateSync();
      await wait(50);

      assert.equal(selection.classList.contains("flash"), false);
    });

    it("flashing a highlight decoration doesn't unflash other highlight decorations", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 3,
        height: 200,
      });
      const marker = editor.markScreenRange([
        [2, 4],
        [3, 4],
      ]);
      const decoration = editor.decorateMarker(marker, {
        type: "highlight",
        class: "a",
      });

      // Flash one class
      decoration.flash("c", 1000);
      await component.getNextUpdatePromise();
      const highlights = element.querySelectorAll(".highlight.a");
      assert.equal(highlights.length, 1);
      assert.equal(highlights[0].classList.contains("c"), true);

      // Flash another class while the previously-flashed class is still highlighted
      decoration.flash("d", process.env.CI ? 1500 : 100);
      await component.getNextUpdatePromise();
      assert.equal(highlights[0].classList.contains("c"), true);
      assert.equal(highlights[0].classList.contains("d"), true);
    });

    it("supports layer decorations", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 12,
      });
      const markerLayer = editor.addMarkerLayer();
      const marker1 = markerLayer.markScreenRange([
        [2, 4],
        [3, 4],
      ]);
      const marker2 = markerLayer.markScreenRange([
        [5, 6],
        [7, 8],
      ]);
      const decoration = editor.decorateMarkerLayer(markerLayer, {
        type: "highlight",
        class: "a",
      });
      await component.getNextUpdatePromise();

      const highlights = element.querySelectorAll(".highlight");
      assert.equal(highlights[0].classList.contains("a"), true);
      assert.equal(highlights[1].classList.contains("a"), true);

      decoration.setPropertiesForMarker(marker1, {
        type: "highlight",
        class: "b",
      });
      await component.getNextUpdatePromise();
      assert.equal(highlights[0].classList.contains("b"), true);
      assert.equal(highlights[1].classList.contains("a"), true);

      decoration.setPropertiesForMarker(marker1, null);
      decoration.setPropertiesForMarker(marker2, {
        type: "highlight",
        class: "c",
      });
      await component.getNextUpdatePromise();
      assert.equal(highlights[0].classList.contains("a"), true);
      assert.equal(highlights[1].classList.contains("c"), true);
    });

    it("clears highlights when recycling a tile that previously contained highlights and now does not", async () => {
      const { component, element, editor } = buildComponent({
        rowsPerTile: 2,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 2);
      const marker = editor.markScreenRange([
        [1, 2],
        [1, 10],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "a" });

      await component.getNextUpdatePromise();
      assert.equal(element.querySelectorAll(".highlight.a").length, 1);

      await setScrollTop(component, component.getLineHeight() * 3);
      assert.equal(element.querySelectorAll(".highlight.a").length, 0);
    });

    it("does not move existing highlights when adding or removing other highlight decorations (regression)", async () => {
      const { component, element, editor } = buildComponent();

      const marker1 = editor.markScreenRange([
        [1, 6],
        [1, 10],
      ]);
      editor.decorateMarker(marker1, { type: "highlight", class: "a" });
      await component.getNextUpdatePromise();
      const marker1Region = element.querySelector(".highlight.a");
      assert.equal(Array.from(marker1Region.parentElement.children).indexOf(marker1Region), 0);

      const marker2 = editor.markScreenRange([
        [1, 2],
        [1, 4],
      ]);
      editor.decorateMarker(marker2, { type: "highlight", class: "b" });
      await component.getNextUpdatePromise();
      const marker2Region = element.querySelector(".highlight.b");
      assert.equal(Array.from(marker1Region.parentElement.children).indexOf(marker1Region), 0);
      assert.equal(Array.from(marker2Region.parentElement.children).indexOf(marker2Region), 1);

      marker2.destroy();
      await component.getNextUpdatePromise();
      assert.equal(Array.from(marker1Region.parentElement.children).indexOf(marker1Region), 0);
    });

    it("correctly positions highlights that end on rows preceding or following block decorations", async () => {
      const { editor, element, component } = buildComponent();

      const item1 = document.createElement("div");
      item1.style.height = "30px";
      item1.style.backgroundColor = "blue";
      editor.decorateMarker(editor.markBufferPosition([4, 0]), {
        type: "block",
        position: "after",
        item: item1,
      });
      const item2 = document.createElement("div");
      item2.style.height = "30px";
      item2.style.backgroundColor = "yellow";
      editor.decorateMarker(editor.markBufferPosition([4, 0]), {
        type: "block",
        position: "before",
        item: item2,
      });
      editor.decorateMarker(
        editor.markBufferRange([
          [3, 0],
          [4, Infinity],
        ]),
        {
          type: "highlight",
          class: "highlight",
        },
      );

      await component.getNextUpdatePromise();
      const regions = element.querySelectorAll(".highlight .region");
      assert.ok(Math.abs(regions[0].offsetTop - 3 * component.getLineHeight()) <= 1);
      assert.ok(Math.abs(regions[0].offsetHeight - component.getLineHeight()) <= 1);
      assert.ok(Math.abs(regions[1].offsetTop - (4 * component.getLineHeight() + 30)) <= 1);
    });
  });

  describe("overlay decorations", () => {
    function attachFakeWindow(component) {
      const fakeWindow = document.createElement("div");
      fakeWindow.style.position = "absolute";
      fakeWindow.style.padding = 20 + "px";
      fakeWindow.style.backgroundColor = "blue";
      fakeWindow.appendChild(component.element);
      globalThis.attachToDOM(fakeWindow);
      testMocks.method(
        component,
        "getWindowInnerWidth",
        () => fakeWindow.getBoundingClientRect().width,
      );
      testMocks.method(
        component,
        "getWindowInnerHeight",
        () => fakeWindow.getBoundingClientRect().height,
      );
      return fakeWindow;
    }

    it("renders overlay elements at the specified screen position unless it would overflow the window", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 100,
        attach: false,
      });
      // Use a whole-pixel line height so the overflow-flip decisions below do
      // not depend on the platform's font metrics.
      element.style.lineHeight = "16px";
      const fakeWindow = attachFakeWindow(component);

      await setScrollTop(component, 50);
      await setScrollLeft(component, 100);

      const marker = editor.markScreenPosition([4, 25]);

      const overlayElement = document.createElement("div");
      overlayElement.style.width = "50px";
      overlayElement.style.height = "50px";
      overlayElement.style.margin = "3px";
      overlayElement.style.backgroundColor = "red";

      const decoration = editor.decorateMarker(marker, {
        type: "overlay",
        item: overlayElement,
        class: "a",
      });
      await component.getNextUpdatePromise();

      const overlayComponent = component.overlayComponents.values().next().value;

      const overlayWrapper = overlayElement.parentElement;
      assert.equal(overlayWrapper.classList.contains("a"), true);
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().top - clientTopForLine(component, 5)) <= 1,
      );
      assert.ok(
        Math.abs(
          overlayWrapper.getBoundingClientRect().left - clientLeftForCharacter(component, 4, 25),
        ) <= 1,
      );

      // Updates the horizontal position on scroll
      await setScrollLeft(component, 150);
      assert.ok(
        Math.abs(
          overlayWrapper.getBoundingClientRect().left - clientLeftForCharacter(component, 4, 25),
        ) <= 1,
      );

      // Shifts the overlay horizontally to ensure the overlay element does not
      // overflow the window
      await setScrollLeft(component, 30);
      assert.ok(
        Math.abs(
          overlayElement.getBoundingClientRect().right - fakeWindow.getBoundingClientRect().right,
        ) <= 1,
      );
      await setScrollLeft(component, 280);
      assert.ok(
        Math.abs(
          overlayElement.getBoundingClientRect().left - fakeWindow.getBoundingClientRect().left,
        ) <= 1,
      );

      // Updates the vertical position on scroll
      await setScrollTop(component, 60);
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().top - clientTopForLine(component, 5)) <= 1,
      );

      // Flips the overlay vertically to ensure the overlay element does not
      // overflow the bottom of the window
      setScrollLeft(component, 100);
      await setScrollTop(component, 0);
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().bottom - clientTopForLine(component, 4)) <=
          1,
      );

      // Flips the overlay vertically on overlay resize if necessary
      await setScrollTop(component, 20);
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().top - clientTopForLine(component, 5)) <= 1,
      );
      overlayElement.style.height = 60 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().bottom - clientTopForLine(component, 4)) <=
          1,
      );

      // Does not flip the overlay vertically if it would overflow the top of the window
      overlayElement.style.height = 80 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assert.ok(
        Math.abs(overlayWrapper.getBoundingClientRect().top - clientTopForLine(component, 5)) <= 1,
      );

      // Reports where the annotated position ended up, for an overlay that
      // draws a pointer at it: which side of the line it was placed on, and
      // how far into its own box the position now falls once its margin and
      // the window edges have had their say.
      setScrollLeft(component, 100);
      await setScrollTop(component, 20);
      overlayElement.style.height = 50 + "px";
      {
        const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextOverlayUpdate;
      }
      assert.equal(overlayWrapper.dataset.overlayPosition, "below");
      // The margin is all that moved it, so the position sits that far in —
      // and the margin itself is reported, for a pointer drawn on the wrapper
      // rather than on an item that clips its overflow.
      assert.equal(overlayWrapper.style.getPropertyValue("--overlay-anchor-offset"), "-3px");
      assert.equal(overlayWrapper.style.getPropertyValue("--overlay-margin-left"), "3px");

      await setScrollTop(component, 0);
      assert.equal(overlayWrapper.dataset.overlayPosition, "above");

      // Pushed off the right edge, the position stays where it was and the
      // box slides out from under it.
      await setScrollLeft(component, 30);
      assert.ok(parseInt(overlayWrapper.style.getPropertyValue("--overlay-anchor-offset"), 10) > 0);

      // Can update overlay wrapper class
      decoration.setProperties({
        type: "overlay",
        item: overlayElement,
        class: "b",
      });
      await component.getNextUpdatePromise();
      assert.equal(overlayWrapper.classList.contains("a"), false);
      assert.equal(overlayWrapper.classList.contains("b"), true);

      decoration.setProperties({ type: "overlay", item: overlayElement });
      await component.getNextUpdatePromise();
      assert.equal(overlayWrapper.classList.contains("b"), false);
    });

    it("does not attempt to avoid overflowing the window if `avoidOverflow` is false on the decoration", async () => {
      const { component, editor } = buildComponent({
        width: 200,
        height: 100,
        attach: false,
      });
      const fakeWindow = attachFakeWindow(component);
      const overlayElement = document.createElement("div");
      overlayElement.style.width = "50px";
      overlayElement.style.height = "50px";
      overlayElement.style.margin = "3px";
      overlayElement.style.backgroundColor = "red";
      const marker = editor.markScreenPosition([4, 25]);
      editor.decorateMarker(marker, {
        type: "overlay",
        item: overlayElement,
        avoidOverflow: false,
      });
      await component.getNextUpdatePromise();

      await setScrollLeft(component, 30);
      assert.ok(
        overlayElement.getBoundingClientRect().right > fakeWindow.getBoundingClientRect().right,
      );
      await setScrollLeft(component, 280);
      assert.ok(
        overlayElement.getBoundingClientRect().left < fakeWindow.getBoundingClientRect().left,
      );
    });

    // The specs above are about the window edges deciding where an overlay
    // goes. These are about overlays deciding it between themselves, so the
    // window is pinned out of the way instead: a height the caller chooses, and
    // a width nothing can reach. The top edge is always the viewport's, so an
    // overlay that must not fit above is made tall rather than moved.
    function attachWithWindowHeight(component, getWindowInnerHeight) {
      globalThis.attachToDOM(component.element);
      testMocks.method(component, "getWindowInnerWidth", () => 100000);
      testMocks.method(component, "getWindowInnerHeight", getWindowInnerHeight);
      return () => component.refs.content.getBoundingClientRect().top;
    }

    function buildOverlayItem(height = 20) {
      const item = document.createElement("div");
      item.style.width = "20px";
      item.style.height = `${height}px`;
      item.style.margin = "3px";
      item.style.backgroundColor = "red";
      return item;
    }

    function rectsIntersect(a, b) {
      return a.top < b.bottom && b.top < a.bottom && a.left < b.right && b.left < a.right;
    }

    it("places an overlay above the line when the decoration asks for that side", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
      });
      await component.getNextUpdatePromise();

      const wrapper = item.parentElement;
      assert.equal(wrapper.dataset.overlayPosition, "above");
      assert.ok(
        Math.abs(wrapper.getBoundingClientRect().bottom - clientTopForLine(component, 4)) <= 1,
      );
    });

    it("uses the other side when the requested one would overflow the window", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      // Too tall to stand above the first row, whatever the window offers below.
      const item = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item,
        side: "above",
      });
      await component.getNextUpdatePromise();

      const wrapper = item.parentElement;
      assert.equal(wrapper.dataset.overlayPosition, "below");
      assert.ok(
        Math.abs(wrapper.getBoundingClientRect().top - clientTopForLine(component, 1)) <= 1,
      );
    });

    for (const lockSide of [false, true]) {
      it(`${lockSide ? "retains" : "reconsiders"} the selected overlay side when scrolling opens space above`, async () => {
        const { component, element, editor } = buildComponent({
          text: "abcdefghijklmnopqrstuvwxyz\n".repeat(40),
          width: 200,
          height: 300,
          attach: false,
        });
        element.style.lineHeight = "16px";
        attachWithWindowHeight(component, () => 100000);
        await setScrollTop(component, 50);
        assert.equal(component.getScrollTop(), 50);

        const item = buildOverlayItem(40);
        editor.decorateMarker(editor.markScreenPosition([4, 5]), {
          type: "overlay",
          item,
          side: "above",
          lockSide,
        });
        await component.getNextUpdatePromise();
        const wrapper = item.parentElement;
        assert.equal(wrapper.dataset.overlayPosition, "below");
        const initialTop = wrapper.getBoundingClientRect().top;

        await setScrollTop(component, 0);

        assert.equal(wrapper.dataset.overlayPosition, lockSide ? "below" : "above");
        if (lockSide) {
          assert.ok(
            Math.abs(wrapper.getBoundingClientRect().top - clientTopForLine(component, 5)) <= 1,
          );
          assert.ok(Math.abs(wrapper.getBoundingClientRect().top - (initialTop + 50)) <= 1);
        } else {
          assert.ok(
            Math.abs(wrapper.getBoundingClientRect().bottom - clientTopForLine(component, 4)) <= 1,
          );
        }
      });
    }

    it("retains the actual selected side when locked overlay content shrinks", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);
      const item = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
        lockSide: true,
      });
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "below");

      const overlayComponent = component.overlayComponentsByElement.get(item);
      item.style.height = "20px";
      const nextUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "below");
      assert.ok(
        Math.abs(item.parentElement.getBoundingClientRect().top - clientTopForLine(component, 5)) <=
          1,
      );
    });

    it("retains a locked side when growing content overflows that window edge", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);
      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item,
        side: "above",
        lockSide: true,
      });
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "above");

      const overlayComponent = component.overlayComponentsByElement.get(item);
      item.style.height = "2000px";
      const nextUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "above");
      assert.ok(item.getBoundingClientRect().top < 0);
      assert.ok(
        Math.abs(
          item.parentElement.getBoundingClientRect().bottom - clientTopForLine(component, 4),
        ) <= 1,
      );
    });

    it("chooses a fresh side when a new decoration reuses a mounted overlay element", async () => {
      const { component, element, editor } = buildComponent({
        text: "abcdefghijklmnopqrstuvwxyz\n".repeat(40),
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);
      await setScrollTop(component, 50);
      assert.equal(component.getScrollTop(), 50);
      const item = buildOverlayItem(40);
      const marker = editor.markScreenPosition([4, 5]);
      const properties = { type: "overlay", item, side: "above", lockSide: true };
      const decoration = editor.decorateMarker(marker, properties);
      await component.getNextUpdatePromise();
      assert.equal(item.parentElement.dataset.overlayPosition, "below");
      await setScrollTop(component, 0);
      assert.equal(item.parentElement.dataset.overlayPosition, "below");

      // Replace it before a render removes the old wrapper. Content element
      // identity alone must not retain the previous decoration's choice.
      decoration.destroy();
      editor.decorateMarker(marker, properties);
      await component.getNextUpdatePromise();

      assert.equal(item.parentElement.dataset.overlayPosition, "above");
      assert.ok(
        Math.abs(
          item.parentElement.getBoundingClientRect().bottom - clientTopForLine(component, 4),
        ) <= 1,
      );
    });

    for (const emptyDimension of ["width", "height"]) {
      it(`waits for a nonzero ${emptyDimension} before locking an overlay side`, async () => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        let windowInnerHeight = 100000;
        const contentTop = attachWithWindowHeight(component, () => windowInnerHeight);
        windowInnerHeight = contentTop() + 200;
        const item = buildOverlayItem();
        item.style[emptyDimension] = "0px";
        editor.decorateMarker(editor.markScreenPosition([10, 0]), {
          type: "overlay",
          item,
          lockSide: true,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        assert.equal(item.parentElement.dataset.overlayPosition, "below");

        item.style.width = "20px";
        item.style.height = "40px";
        const nextUpdate = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextUpdate;
        assert.equal(item.parentElement.dataset.overlayPosition, "above");

        item.style.height = "20px";
        const nextResize = overlayComponent.getNextUpdatePromise();
        overlayComponent.props.didResize(overlayComponent);
        await nextResize;
        assert.equal(item.parentElement.dataset.overlayPosition, "above");
      });
    }

    it("keeps overlays on the same row off each other, highest priority first", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const high = buildOverlayItem();
      const low = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");
      assert.equal(
        rectsIntersect(
          high.parentElement.getBoundingClientRect(),
          low.parentElement.getBoundingClientRect(),
        ),
        false,
      );
    });

    it("gives the contested side to the higher priority overlay regardless of creation order", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      // The low-priority overlay is created first this time; the markers also
      // arrive in spatial order rather than creation order, so nothing about
      // the outcome may depend on either.
      const low = buildOverlayItem();
      const high = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");
    });

    it("orders overlay elements by priority so the higher one paints last", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const low = buildOverlayItem();
      const high = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      await component.getNextUpdatePromise();

      const wrappers = Array.from(component.element.querySelectorAll("lumine-overlay"));
      assert.ok(isEqual(wrappers, [low.parentElement, high.parentElement]));
    });

    it("pushes an overlay past the one blocking its side when the other side will not fit", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const high = buildOverlayItem();
      // On the first row and far too tall to stand above it, so the side it
      // asked for is taken and the other one is not available.
      const low = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      const highRect = high.parentElement.getBoundingClientRect();
      const lowRect = low.parentElement.getBoundingClientRect();
      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "below");
      assert.ok(Math.abs(lowRect.top - highRect.bottom) <= 1);
      assert.equal(rectsIntersect(highRect, lowRect), false);
    });

    it("marks a displaced overlay, and only a displaced one", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const high = buildOverlayItem();
      const pushed = buildOverlayItem(2000);
      // This one is contended with too, but has a free side to go to, so it
      // yields rather than being pushed.
      const yielded = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: pushed,
        priority: 0,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: yielded,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([6, 5]), {
        type: "overlay",
        item: buildOverlayItem(),
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(pushed.parentElement.hasAttribute("data-overlay-displaced"), true);
      assert.equal(high.parentElement.hasAttribute("data-overlay-displaced"), false);
      assert.equal(yielded.parentElement.hasAttribute("data-overlay-displaced"), false);
    });

    it("overlaps rather than leaving the window when displacement will not fit either", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      let windowInnerHeight = 100000;
      const contentTop = attachWithWindowHeight(component, () => windowInnerHeight);

      // Room below for the tall overlay where it belongs, but not for it pushed
      // past the one already there. Half an overlay can be read; one past the
      // window edge cannot, so it takes the overlap.
      windowInnerHeight = contentTop() + 2030;

      const high = buildOverlayItem();
      // Asks for the side it cannot have — too tall to stand above the first
      // row — so the side it settles for is the one it did not ask for. That is
      // what separates taking the overlap from staying where it asked to be:
      // for an overlay whose own side still fits, the two are the same place.
      const low = buildOverlayItem(2000);
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([0, 0]), {
        type: "overlay",
        item: low,
        side: "above",
        priority: 0,
      });
      await component.getNextUpdatePromise();

      const lowWrapper = low.parentElement;
      assert.equal(lowWrapper.dataset.overlayPosition, "below");
      assert.equal(lowWrapper.hasAttribute("data-overlay-displaced"), false);
      assert.ok(
        Math.abs(lowWrapper.getBoundingClientRect().top - clientTopForLine(component, 1)) <= 1,
      );
      assert.equal(
        rectsIntersect(
          high.parentElement.getBoundingClientRect(),
          lowWrapper.getBoundingClientRect(),
        ),
        true,
      );
    });

    it("does not let an overlay that opted out of overflow avoidance claim or block a side", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const optedOut = buildOverlayItem();
      const normal = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: optedOut,
        avoidOverflow: false,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: normal,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(normal.parentElement.dataset.overlayPosition, "below");
      assert.ok(
        Math.abs(
          normal.parentElement.getBoundingClientRect().top - clientTopForLine(component, 5),
        ) <= 1,
      );
      assert.ok(
        Math.abs(
          optedOut.parentElement.getBoundingClientRect().top - clientTopForLine(component, 5),
        ) <= 1,
      );
    });

    it("does not treat an overlay with no size as an obstacle", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      // Nothing drawn, but margins of its own — which must claim nothing.
      const empty = buildOverlayItem(0);
      empty.style.width = "0px";
      const normal = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: empty,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([4, 5]), {
        type: "overlay",
        item: normal,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(normal.parentElement.dataset.overlayPosition, "below");
      assert.ok(
        Math.abs(
          normal.parentElement.getBoundingClientRect().top - clientTopForLine(component, 5),
        ) <= 1,
      );
    });

    for (const initialHeight of [0, 20]) {
      it(`fits an initially ${initialHeight}px overlay after its first real size notification`, async () => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        let windowInnerHeight = 100000;
        const contentTop = attachWithWindowHeight(component, () => windowInnerHeight);
        windowInnerHeight = contentTop() + 200;

        const item = buildOverlayItem(initialHeight);
        editor.decorateMarker(editor.markScreenPosition([10, 0]), {
          type: "overlay",
          item,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        assert.equal(item.parentElement.dataset.overlayPosition, "below");
        assert.equal(overlayComponent.currentContentRect, null);

        // A synchronous caret measurement can mount the popup before its
        // queued content is written. Grow it in this same task, so the first
        // observer delivery already carries the final size, not a resize
        // relative to an earlier notification. No wheel or editor update is
        // allowed to repair the placement on the observer's behalf.
        item.style.height = "40px";
        await waitForFrames(() => overlayComponent.currentContentRect?.height === 40, {
          frames: 60,
          description: "the overlay's first real size notification",
        });

        assert.equal(item.parentElement.dataset.overlayPosition, "above");
        assert.ok(item.getBoundingClientRect().top >= 0);
        assert.ok(item.getBoundingClientRect().bottom <= windowInnerHeight);
      });
    }

    for (const lifecycle of ["destruction", "detachment"]) {
      it(`does not reobserve overlay content after ${lifecycle} during resize delivery`, async (t) => {
        const { component, element, editor } = buildComponent({
          width: 200,
          height: 300,
          attach: false,
          updatedSynchronously: true,
        });
        element.style.lineHeight = "16px";
        attachWithWindowHeight(component, () => 100000);

        const item = buildOverlayItem();
        const decoration = editor.decorateMarker(editor.markScreenPosition([4, 5]), {
          type: "overlay",
          item,
        });
        const overlayComponent = component.overlayComponentsByElement.get(item);
        await waitForFrames(() => overlayComponent.currentContentRect?.height === 20, {
          frames: 60,
          description: "the overlay's initial size notification",
        });

        // The rectangle is published before the initial observer reconnects on
        // nextTick. Finish that delivery before observing the later teardown.
        await new Promise((resolve) => process.nextTick(resolve));
        const observe = t.mock.method(overlayComponent.resizeObserver, "observe");
        const originalDidResize = overlayComponent.props.didResize;
        const resize = t.mock.method(overlayComponent.props, "didResize", (resized) => {
          originalDidResize(resized);
          if (lifecycle === "destruction") decoration.destroy();
          else overlayComponent.didDetach();
        });
        item.style.height = "40px";
        await waitForFrames(() => resize.mock.callCount() > 0, {
          frames: 60,
          description: `overlay ${lifecycle} during real resize delivery`,
        });
        await new Promise((resolve) => process.nextTick(resolve));

        assert.equal(observe.mock.callCount(), 0);
        if (lifecycle === "destruction") {
          assert.equal(component.overlayComponentsByElement.has(item), false);
          assert.equal(item.isConnected, false);
        }
      });
    }

    it("re-places every overlay when one of them resizes", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      let windowInnerHeight = 100000;
      const contentTop = attachWithWindowHeight(component, () => windowInnerHeight);

      // Room below row 10 for a 20px overlay, but not for a 40px one.
      windowInnerHeight = contentTop() + 200;

      const high = buildOverlayItem();
      const low = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([10, 0]), {
        type: "overlay",
        item: high,
        priority: 1,
      });
      editor.decorateMarker(editor.markScreenPosition([10, 0]), {
        type: "overlay",
        item: low,
        priority: 0,
      });
      await component.getNextUpdatePromise();

      assert.equal(high.parentElement.dataset.overlayPosition, "below");
      assert.equal(low.parentElement.dataset.overlayPosition, "above");

      // The high-priority overlay grows out of the space below the line and
      // flips over it, which frees that space for the one that had yielded.
      const highComponent = component.overlayComponentsByElement.get(high);
      high.style.height = "40px";
      {
        const nextOverlayUpdate = highComponent.getNextUpdatePromise();
        highComponent.props.didResize(highComponent);
        await nextOverlayUpdate;
      }

      assert.equal(high.parentElement.dataset.overlayPosition, "above");
      assert.equal(low.parentElement.dataset.overlayPosition, "below");
    });

    it("resolves the resized overlay's update promise when its placement is unchanged", async () => {
      const { component, element, editor } = buildComponent({
        width: 200,
        height: 300,
        attach: false,
      });
      element.style.lineHeight = "16px";
      attachWithWindowHeight(component, () => 100000);

      const item = buildOverlayItem();
      editor.decorateMarker(editor.markScreenPosition([4, 5]), { type: "overlay", item });
      await component.getNextUpdatePromise();

      // Nothing about the placement changes here. The overlay that reported the
      // resize is waiting on this promise all the same, so it is always updated
      // — skipping it because it did not move would hang rather than fail.
      const overlayComponent = component.overlayComponentsByElement.get(item);
      const nextOverlayUpdate = overlayComponent.getNextUpdatePromise();
      overlayComponent.props.didResize(overlayComponent);
      await nextOverlayUpdate;

      assert.equal(item.parentElement.dataset.overlayPosition, "below");
    });
  });

  describe("custom gutter decorations", () => {
    it("arranges custom gutters based on their priority", async () => {
      const { component, editor } = buildComponent();
      editor.addGutter({ name: "e", priority: 2 });
      editor.addGutter({ name: "a", priority: -2 });
      editor.addGutter({ name: "d", priority: 1 });
      editor.addGutter({ name: "b", priority: -1 });
      editor.addGutter({ name: "c", priority: 0 });

      await component.getNextUpdatePromise();
      const gutters = component.refs.gutterContainer.element.querySelectorAll(".gutter");
      assert.ok(
        isEqual(
          Array.from(gutters).map((g) => g.getAttribute("gutter-name")),
          ["a", "b", "c", "line-number", "d", "e"],
        ),
      );
    });

    it("adjusts the left edge of the scroll container based on changes to the gutter container width", async () => {
      const { component, editor } = buildComponent();
      const { scrollContainer, gutterContainer } = component.refs;

      function checkScrollContainerLeft() {
        assert.ok(
          Math.abs(
            scrollContainer.getBoundingClientRect().left -
              Math.round(gutterContainer.element.getBoundingClientRect().right),
          ) <= 1,
        );
      }

      checkScrollContainerLeft();
      const gutterA = editor.addGutter({ name: "a" });
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();

      const gutterB = editor.addGutter({ name: "b" });
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();

      gutterA.getElement().style.width = 100 + "px";
      // Drive the resize directly instead of racing ResizeObserver delivery.
      component.didResizeGutterContainer();
      checkScrollContainerLeft();

      gutterA.hide();
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();

      gutterA.show();
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();

      gutterA.destroy();
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();

      gutterB.destroy();
      await component.getNextUpdatePromise();
      checkScrollContainerLeft();
    });

    it("allows the element of custom gutters to be retrieved before being rendered in the editor component", async () => {
      const { component, element, editor } = buildComponent();
      const [lineNumberGutter] = editor.getGutters();
      const gutterA = editor.addGutter({ name: "a", priority: -1 });
      const gutterB = editor.addGutter({ name: "b", priority: 1 });

      const lineNumberGutterElement = lineNumberGutter.getElement();
      const gutterAElement = gutterA.getElement();
      const gutterBElement = gutterB.getElement();

      await component.getNextUpdatePromise();

      assert.equal(element.contains(lineNumberGutterElement), true);
      assert.equal(element.contains(gutterAElement), true);
      assert.equal(element.contains(gutterBElement), true);
    });

    it("can show and hide custom gutters", async () => {
      const { component, editor } = buildComponent();
      const gutterA = editor.addGutter({ name: "a", priority: -1 });
      const gutterB = editor.addGutter({ name: "b", priority: 1 });
      const gutterAElement = gutterA.getElement();
      const gutterBElement = gutterB.getElement();

      await component.getNextUpdatePromise();
      assert.equal(gutterAElement.style.display, "");
      assert.equal(gutterBElement.style.display, "");

      gutterA.hide();
      await component.getNextUpdatePromise();
      assert.equal(gutterAElement.style.display, "none");
      assert.equal(gutterBElement.style.display, "");

      gutterB.hide();
      await component.getNextUpdatePromise();
      assert.equal(gutterAElement.style.display, "none");
      assert.equal(gutterBElement.style.display, "none");

      gutterA.show();
      await component.getNextUpdatePromise();
      assert.equal(gutterAElement.style.display, "");
      assert.equal(gutterBElement.style.display, "none");
    });

    it("renders decorations in custom gutters", async () => {
      const { component, element, editor } = buildComponent();
      const gutterA = editor.addGutter({ name: "a", priority: -1 });
      const gutterB = editor.addGutter({ name: "b", priority: 1 });
      const marker1 = editor.markScreenRange([
        [2, 0],
        [4, 0],
      ]);
      const marker2 = editor.markScreenRange([
        [6, 0],
        [7, 0],
      ]);
      const marker3 = editor.markScreenRange([
        [9, 0],
        [12, 0],
      ]);
      const decorationElement1 = document.createElement("div");
      const decorationElement2 = document.createElement("div");
      // Packages may adopt this class name for decorations to be styled the same as line numbers
      decorationElement2.className = "line-number";

      const decoration1 = gutterA.decorateMarker(marker1, { class: "a" });
      const decoration2 = gutterA.decorateMarker(marker2, {
        class: "b",
        item: decorationElement1,
      });
      const decoration3 = gutterB.decorateMarker(marker3, {
        item: decorationElement2,
      });
      await component.getNextUpdatePromise();

      let [decorationNode1, decorationNode2] = gutterA.getElement().firstChild.children;
      const [decorationNode3] = gutterB.getElement().firstChild.children;

      assert.equal(decorationNode1.className, "decoration a");
      assert.ok(
        Math.abs(decorationNode1.getBoundingClientRect().top - clientTopForLine(component, 2)) <= 1,
      );
      assert.ok(
        Math.abs(decorationNode1.getBoundingClientRect().bottom - clientTopForLine(component, 5)) <=
          1,
      );
      assert.equal(decorationNode1.firstChild, null);

      assert.equal(decorationNode2.className, "decoration b");
      assert.ok(
        Math.abs(decorationNode2.getBoundingClientRect().top - clientTopForLine(component, 6)) <= 1,
      );
      assert.ok(
        Math.abs(decorationNode2.getBoundingClientRect().bottom - clientTopForLine(component, 8)) <=
          1,
      );
      assert.equal(decorationNode2.firstChild, decorationElement1);
      assert.equal(decorationElement1.offsetHeight, decorationNode2.offsetHeight);
      assert.equal(decorationElement1.offsetWidth, decorationNode2.offsetWidth);

      assert.equal(decorationNode3.className, "decoration");
      assert.ok(
        Math.abs(decorationNode3.getBoundingClientRect().top - clientTopForLine(component, 9)) <= 1,
      );
      assert.ok(
        Math.abs(
          decorationNode3.getBoundingClientRect().bottom -
            (clientTopForLine(component, 12) + component.getLineHeight()),
        ) <= 1,
      );
      assert.equal(decorationNode3.firstChild, decorationElement2);
      assert.equal(decorationElement2.offsetHeight, decorationNode3.offsetHeight);
      assert.equal(decorationElement2.offsetWidth, decorationNode3.offsetWidth);

      // Inline styled height is updated when line height changes
      element.style.fontSize = parseInt(getComputedStyle(element).fontSize) + 10 + "px";
      TextEditor.didUpdateStyles();
      await component.getNextUpdatePromise();
      assert.equal(decorationElement1.offsetHeight, decorationNode2.offsetHeight);
      assert.equal(decorationElement2.offsetHeight, decorationNode3.offsetHeight);

      decoration1.setProperties({
        type: "gutter",
        gutterName: "a",
        class: "c",
        item: decorationElement1,
      });
      decoration2.setProperties({ type: "gutter", gutterName: "a" });
      decoration3.destroy();
      await component.getNextUpdatePromise();
      assert.equal(decorationNode1.className, "decoration c");
      assert.equal(decorationNode1.firstChild, decorationElement1);
      assert.equal(decorationElement1.offsetHeight, decorationNode1.offsetHeight);
      assert.equal(decorationNode2.className, "decoration");
      assert.equal(decorationNode2.firstChild, null);
      assert.equal(gutterB.getElement().firstChild.children.length, 0);
    });

    it("renders custom line number gutters", async () => {
      const { component, editor } = buildComponent();
      const gutterA = editor.addGutter({
        name: "a",
        priority: 1,
        type: "line-number",
        class: "a-number",
        labelFn: ({ bufferRow }) => `a - ${bufferRow}`,
      });
      const gutterB = editor.addGutter({
        name: "b",
        priority: 1,
        type: "line-number",
        class: "b-number",
        labelFn: ({ bufferRow }) => `b - ${bufferRow}`,
      });
      editor.setText("0000\n0001\n0002\n0003\n0004\n");

      await component.getNextUpdatePromise();

      const gutterAElement = gutterA.getElement();
      const aNumbers = gutterAElement.querySelectorAll("div.line-number[data-buffer-row]");
      const aLabels = Array.from(aNumbers, (e) => e.textContent);
      assert.ok(isEqual(aLabels, ["a - 0", "a - 1", "a - 2", "a - 3", "a - 4", "a - 5"]));

      const gutterBElement = gutterB.getElement();
      const bNumbers = gutterBElement.querySelectorAll("div.line-number[data-buffer-row]");
      const bLabels = Array.from(bNumbers, (e) => e.textContent);
      assert.ok(isEqual(bLabels, ["b - 0", "b - 1", "b - 2", "b - 3", "b - 4", "b - 5"]));
    });

    it("only renders fold controls in the default line number gutter", async () => {
      const { component, editor } = buildComponent({ text: "parent\nchild\nsibling" });
      const foldability = [];
      const gutter = editor.addGutter({
        name: "custom-line-numbers",
        type: "line-number",
        labelFn({ bufferRow, foldable }) {
          foldability[bufferRow] = foldable;
          return foldable ? "fold" : "";
        },
      });

      await component.getNextUpdatePromise();

      const defaultGutter = editor.getLineNumberGutter().getElement();
      const customGutter = gutter.getElement();
      assert.ok(
        !defaultGutter.querySelector('[data-buffer-row="0"]').classList.contains("foldable"),
      );
      assert.ok(defaultGutter.querySelectorAll(".icon-right").length > 0);
      assert.equal(customGutter.querySelector(".foldable"), null);
      assert.equal(customGutter.querySelector(".icon-right"), null);
      assert.equal(customGutter.querySelector('[data-buffer-row="0"]').textContent, "");
      assert.equal(foldability[0], false);

      editor.setCursorBufferPosition([1, 0]);
      editor.insertText("  ");
      await component.getNextUpdatePromise();

      assert.ok(
        defaultGutter.querySelector('[data-buffer-row="0"]').classList.contains("foldable"),
      );
      assert.equal(customGutter.querySelector(".foldable"), null);
      assert.equal(customGutter.querySelector(".icon-right"), null);
      assert.equal(customGutter.querySelector('[data-buffer-row="0"]').textContent, "fold");
      assert.equal(foldability[0], true);
    });

    it("reports custom line number gutter events for child targets and ignores non-row targets", async () => {
      const mouseDownEvents = [];
      const mouseMoveEvents = [];
      const { component, editor } = buildComponent();
      const gutter = editor.addGutter({
        name: "custom-line-numbers",
        type: "line-number",
        onMouseDown(event) {
          mouseDownEvents.push(event);
        },
        onMouseMove(event) {
          mouseMoveEvents.push(event);
        },
      });

      await component.getNextUpdatePromise();

      const gutterElement = gutter.getElement();
      const lineNumber = gutterElement.querySelector('[data-buffer-row="2"]');
      const child = document.createElement("span");
      lineNumber.appendChild(child);

      const mouseDown = new MouseEvent("mousedown", { bubbles: true });
      const mouseMove = new MouseEvent("mousemove", { bubbles: true });
      child.dispatchEvent(mouseDown);
      child.dispatchEvent(mouseMove);

      assert.ok(isEqual(mouseDownEvents, [{ bufferRow: 2, screenRow: 2, domEvent: mouseDown }]));
      assert.ok(isEqual(mouseMoveEvents, [{ bufferRow: 2, screenRow: 2, domEvent: mouseMove }]));

      const dummy = gutterElement.querySelector(".line-number.dummy");
      dummy.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      dummy.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      gutterElement.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      gutterElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      assert.equal(mouseDownEvents.length, 1);
      assert.equal(mouseMoveEvents.length, 1);
    });

    it("updates the editor's soft wrap width when a custom gutter's measurement is available", () => {
      const { component, element, editor } = buildComponent({
        lineNumberGutterVisible: false,
        width: 400,
        softWrapped: true,
        attach: false,
      });
      const gutter = editor.addGutter({ name: "a", priority: 10 });
      gutter.getElement().style.width = "100px";

      globalThis.attachToDOM(element);

      assert.equal(component.getGutterContainerWidth(), 100);

      // Component client width - gutter container width - vertical scrollbar width
      const softWrapColumn = Math.floor(
        (400 - 100 - component.getVerticalScrollbarWidth()) / component.getBaseCharacterWidth(),
      );
      assert.equal(editor.getSoftWrapColumn(), softWrapColumn);
    });
  });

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
      element.style.height = 4 * component.getLineHeight() + horizontalScrollbarHeight + "px";
      // Drive the resize directly instead of racing ResizeObserver delivery.
      component.didResize();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item1) +
              getElementHeight(item2)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item1) +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
        verticalScrollbarWidth +
        "px";
      // Drive the resize directly instead of waiting on ResizeObserver
      // delivery; didResize performs the update synchronously, so awaiting
      // getNextUpdatePromise() here would hang.
      component.didResize();
      assert.equal(component.getRenderedStartRow(), 0);
      assert.equal(component.getRenderedEndRow(), 9);
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(
        Math.abs(
          component.getScrollHeight() -
            (editor.getScreenLineCount() * component.getLineHeight() +
              getElementHeight(item2) +
              getElementHeight(item3) +
              getElementHeight(item4) +
              getElementHeight(item5) +
              getElementHeight(item6)),
        ) <= 1,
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
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);
      // The block sits between the viewport top and the cursor, so the cursor
      // is what moves — by exactly the block's height.
      assert.ok(Math.abs(cursorOffset() - (cursorOffsetBefore + 30)) <= 1);

      item.style.height = "70px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 70 } }]);
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);

      item.style.height = "15px";
      component.didResizeBlockDecorations([{ target: item, contentRect: { height: 15 } }]);
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);

      marker.setHeadScreenPosition([14, 0]);
      await component.getNextUpdatePromise();
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);

      marker.setHeadScreenPosition([10, 0]);
      await component.getNextUpdatePromise();
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);

      decoration.destroy();
      marker.destroy();
      await component.getNextUpdatePromise();
      assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);

      // The original regression accumulated one displacement per run/clear
      // cycle, so exercise the lifecycle repeatedly rather than only once.
      for (let i = 0; i < 3; i++) {
        const result = createBlockDecorationAtScreenRow(editor, 10, {
          height: 20 + i * 5,
          position: "before",
        });
        await component.getNextUpdatePromise();
        assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);
        result.decoration.destroy();
        result.marker.destroy();
        await component.getNextUpdatePromise();
        assert.ok(Math.abs(topOffset() - expectedOffset) <= 1);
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
      assert.ok(
        Math.abs(
          component.pixelPositionBeforeBlocksForRow(topRow) -
            component.getScrollTop() -
            offsetBefore,
        ) <= 1,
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

    it("measures block decorations correctly when they are added before the component width has been updated", async () => {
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
      const measured = resize.mock.calls
        .map((call) => call.arguments)
        .map(([decoration]) => decoration);
      assert.ok(measured.includes(flexible));
      assert.ok(!measured.includes(fixed));

      spacer.style.height = "32px";
      component.invalidateBlockDecorationDimensions(fixed);
      await component.getNextUpdatePromise();
      assert.equal(component.heightsByBlockDecoration.get(fixed), 32);
    });

    it("bases the width of the block decoration measurement area on the editor scroll width", async () => {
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
      element.style.height = 10 * component.getLineHeight() + horizontalScrollbarHeight + "px";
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
        assert.ok(Math.abs(linesTileBoundingRect.height - tile.height) <= 1);
        assert.ok(Math.abs(linesTileBoundingRect.top - top) <= 1);

        const lineNumbersTileElement = lineNumberNodeForScreenRow(
          component,
          tile.tileStartRow,
        ).parentElement;
        const lineNumbersTileBoundingRect = lineNumbersTileElement.getBoundingClientRect();
        assert.ok(Math.abs(lineNumbersTileBoundingRect.height - tile.height) <= 1);
        assert.ok(Math.abs(lineNumbersTileBoundingRect.top - top) <= 1);

        top += tile.height;
      }
    }

    function assertLinesAreAlignedWithLineNumbers(component) {
      const startRow = component.getRenderedStartRow();
      const endRow = component.getRenderedEndRow();
      for (let row = startRow; row < endRow; row++) {
        const lineNode = lineNodeForScreenRow(component, row);
        const lineNumberNode = lineNumberNodeForScreenRow(component, row);
        assert.ok(
          Math.abs(
            lineNumberNode.getBoundingClientRect().top - lineNode.getBoundingClientRect().top,
          ) <= 1,
        );
      }
    }
  });

  describe("cursor decorations", () => {
    it("allows default cursors to be customized", async () => {
      const { component, element, editor } = buildComponent();

      editor.addCursorAtScreenPosition([1, 0]);
      const [cursorMarker1, cursorMarker2] = editor.getCursors().map((c) => c.getMarker());

      editor.decorateMarker(cursorMarker1, { type: "cursor", class: "a" });
      editor.decorateMarker(cursorMarker2, {
        type: "cursor",
        class: "b",
        style: { visibility: "hidden" },
      });
      editor.decorateMarker(cursorMarker2, {
        type: "cursor",
        style: { backgroundColor: "red" },
      });
      await component.getNextUpdatePromise();

      const cursorNodes = element.querySelectorAll(".cursor");
      assert.equal(cursorNodes.length, 2);

      assert.equal(cursorNodes[0].className, "cursor a");
      assert.equal(cursorNodes[1].className, "cursor b");
      assert.equal(cursorNodes[1].style.visibility, "hidden");
      assert.equal(cursorNodes[1].style.backgroundColor, "red");
    });

    it("allows markers that are not actually associated with cursors to be decorated as if they were cursors", async () => {
      const { component, element, editor } = buildComponent();
      const marker = editor.markScreenPosition([1, 0]);
      editor.decorateMarker(marker, { type: "cursor", class: "a" });
      await component.getNextUpdatePromise();

      const cursorNodes = element.querySelectorAll(".cursor");
      assert.equal(cursorNodes.length, 2);
      assert.equal(cursorNodes[0].className, "cursor");
      assert.equal(cursorNodes[1].className, "cursor a");
    });
  });

  describe("text decorations", () => {
    it("injects spans with custom class names and inline styles based on text decorations", async () => {
      const { component, element, editor } = buildComponent({ rowsPerTile: 2 });

      const markerLayer = editor.addMarkerLayer();
      const marker1 = markerLayer.markBufferRange([
        [0, 2],
        [2, 7],
      ]);
      const marker2 = markerLayer.markBufferRange([
        [0, 2],
        [3, 8],
      ]);
      const marker3 = markerLayer.markBufferRange([
        [1, 13],
        [2, 7],
      ]);
      editor.decorateMarker(marker1, {
        type: "text",
        class: "a",
        style: { color: "red" },
      });
      editor.decorateMarker(marker2, {
        type: "text",
        class: "b",
        style: { color: "blue" },
      });
      editor.decorateMarker(marker3, {
        type: "text",
        class: "c",
        style: { color: "green" },
      });
      await component.getNextUpdatePromise();

      assert.equal(
        textContentOnRowMatchingSelector(component, 0, ".a"),
        editor.lineTextForScreenRow(0).slice(2),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 1, ".a"),
        editor.lineTextForScreenRow(1),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 2, ".a"),
        editor.lineTextForScreenRow(2).slice(0, 7),
      );
      assert.equal(textContentOnRowMatchingSelector(component, 3, ".a"), "");

      assert.equal(
        textContentOnRowMatchingSelector(component, 0, ".b"),
        editor.lineTextForScreenRow(0).slice(2),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 1, ".b"),
        editor.lineTextForScreenRow(1),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 2, ".b"),
        editor.lineTextForScreenRow(2),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 3, ".b"),
        editor.lineTextForScreenRow(3).slice(0, 8),
      );

      assert.equal(textContentOnRowMatchingSelector(component, 0, ".c"), "");
      assert.equal(
        textContentOnRowMatchingSelector(component, 1, ".c"),
        editor.lineTextForScreenRow(1).slice(13),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 2, ".c"),
        editor.lineTextForScreenRow(2).slice(0, 7),
      );
      assert.equal(textContentOnRowMatchingSelector(component, 3, ".c"), "");

      for (const span of element.querySelectorAll(".a:not(.c)")) {
        assert.equal(span.style.color, "red");
      }
      for (const span of element.querySelectorAll(".b:not(.c):not(.a)")) {
        assert.equal(span.style.color, "blue");
      }
      for (const span of element.querySelectorAll(".c")) {
        assert.equal(span.style.color, "green");
      }

      marker2.setHeadScreenPosition([3, 10]);
      await component.getNextUpdatePromise();
      assert.equal(
        textContentOnRowMatchingSelector(component, 3, ".b"),
        editor.lineTextForScreenRow(3).slice(0, 10),
      );
    });

    it("correctly handles text decorations starting before the first rendered row and/or ending after the last rendered row", async () => {
      const { component, element, editor } = buildComponent({
        autoHeight: false,
        rowsPerTile: 1,
      });
      element.style.height = 4 * component.getLineHeight() + "px";
      await component.getNextUpdatePromise();
      // Fully past row 4: the fractional row position snaps to the nearest
      // physical pixel, and half a pixel short of it row 3 is rightly still
      // rendered.
      await setScrollTop(component, Math.ceil(4 * component.getLineHeight()));
      assert.ok(Math.abs(component.getRenderedStartRow() - 4) <= 1);
      assert.ok(Math.abs(component.getRenderedEndRow() - 9) <= 1);

      const markerLayer = editor.addMarkerLayer();
      const marker1 = markerLayer.markBufferRange([
        [0, 0],
        [4, 5],
      ]);
      const marker2 = markerLayer.markBufferRange([
        [7, 2],
        [10, 8],
      ]);
      editor.decorateMarker(marker1, { type: "text", class: "a" });
      editor.decorateMarker(marker2, { type: "text", class: "b" });
      await component.getNextUpdatePromise();

      assert.equal(
        textContentOnRowMatchingSelector(component, 4, ".a"),
        editor.lineTextForScreenRow(4).slice(0, 5),
      );
      assert.equal(textContentOnRowMatchingSelector(component, 5, ".a"), "");
      assert.equal(textContentOnRowMatchingSelector(component, 6, ".a"), "");
      assert.equal(textContentOnRowMatchingSelector(component, 7, ".a"), "");
      assert.equal(textContentOnRowMatchingSelector(component, 8, ".a"), "");

      assert.equal(textContentOnRowMatchingSelector(component, 4, ".b"), "");
      assert.equal(textContentOnRowMatchingSelector(component, 5, ".b"), "");
      assert.equal(textContentOnRowMatchingSelector(component, 6, ".b"), "");
      assert.equal(
        textContentOnRowMatchingSelector(component, 7, ".b"),
        editor.lineTextForScreenRow(7).slice(2),
      );
      assert.equal(
        textContentOnRowMatchingSelector(component, 8, ".b"),
        editor.lineTextForScreenRow(8),
      );
    });

    it("does not create empty spans when a text decoration contains a row but another text decoration starts or ends at the beginning of it", async () => {
      const { component, element, editor } = buildComponent();
      const markerLayer = editor.addMarkerLayer();
      const marker1 = markerLayer.markBufferRange([
        [0, 2],
        [4, 0],
      ]);
      const marker2 = markerLayer.markBufferRange([
        [2, 0],
        [5, 8],
      ]);
      editor.decorateMarker(marker1, { type: "text", class: "a" });
      editor.decorateMarker(marker2, { type: "text", class: "b" });
      await component.getNextUpdatePromise();
      for (const decorationSpan of element.querySelectorAll(".a, .b")) {
        assert.notEqual(decorationSpan.textContent, "");
      }
    });

    it("does not create empty text nodes when a text decoration ends right after a text tag", async () => {
      const { component, editor } = buildComponent();
      const marker = editor.markBufferRange([
        [0, 8],
        [0, 29],
      ]);
      editor.decorateMarker(marker, { type: "text", class: "a" });
      await component.getNextUpdatePromise();
      for (const textNode of textNodesForScreenRow(component, 0)) {
        assert.notEqual(textNode.textContent, "");
      }
    });

    it("does not leak placeholder text nodes when text decorations change on an empty line", async () => {
      const { component, editor } = buildComponent({ text: "a\n\nb" });
      const markerLayer = editor.addMarkerLayer();
      editor.decorateMarkerLayer(markerLayer, { type: "text", class: "a" });

      // Toggle a layer-level text decoration across the empty line without
      // ever editing it, so the screen line id — and therefore the line
      // component — is reused (an async linter republishing diagnostics).
      for (let i = 0; i < 3; i++) {
        const marker = markerLayer.markBufferRange([
          [0, 0],
          [2, 1],
        ]);
        await component.getNextUpdatePromise();
        marker.destroy();
        await component.getNextUpdatePromise();
      }

      const lineNode = lineNodeForScreenRow(component, 1);
      assert.equal(lineNode.textContent, " ");
      assert.equal(lineNode.childNodes.length, 2);
      assert.equal(clientLeftForCharacter(component, 1, 0), lineNode.getBoundingClientRect().left);
    });

    it("applies and clears CSS custom properties in text decoration styles", async () => {
      const { component, element, editor } = buildComponent();
      const markerLayer = editor.addMarkerLayer();
      const marker = markerLayer.markBufferRange([
        [0, 2],
        [0, 6],
      ]);
      const decoration = editor.decorateMarker(marker, {
        type: "text",
        class: "hint",
        style: { "--hint-text": '"label"', color: "red" },
      });
      await component.getNextUpdatePromise();
      let span = element.querySelector(".hint");
      assert.equal(span.style.getPropertyValue("--hint-text"), '"label"');
      assert.equal(span.style.color, "red");

      // The value must change on the reused span, and dropped plain
      // properties must clear.
      decoration.destroy();
      const replacement = editor.decorateMarker(marker, {
        type: "text",
        class: "hint",
        style: { "--hint-text": '"other"' },
      });
      await component.getNextUpdatePromise();
      span = element.querySelector(".hint");
      assert.equal(span.style.getPropertyValue("--hint-text"), '"other"');
      assert.equal(span.style.color, "");

      // A style-less decoration must not inherit the pooled span's
      // custom property.
      replacement.destroy();
      editor.decorateMarker(marker, { type: "text", class: "hint" });
      await component.getNextUpdatePromise();
      span = element.querySelector(".hint");
      assert.equal(span.style.getPropertyValue("--hint-text"), "");
    });

    it("re-measures horizontal pixel positions when text decorations change rendered widths", async () => {
      const { component, editor } = buildComponent();
      const before = component.pixelPositionForScreenPosition(Point(0, 6));
      const screenLineId = editor.screenLineForScreenRow(0).id;
      assert.equal(component.horizontalPixelPositionsByScreenLineId.has(screenLineId), true);

      // letter-spacing widens every glyph deterministically, independent of
      // font rasterization: 10px after each of the 6 decorated characters.
      const marker = editor.addMarkerLayer().markBufferRange([
        [0, 0],
        [0, 6],
      ]);
      editor.decorateMarker(marker, {
        type: "text",
        class: "wide",
        style: { letterSpacing: "10px" },
      });
      await component.getNextUpdatePromise();

      const after = component.pixelPositionForScreenPosition(Point(0, 6));
      assert.ok(Math.abs(after.left - (before.left + 60)) < 0.5 * 10 ** -0);
    });

    function textContentOnRowMatchingSelector(component, row, selector) {
      return Array.from(lineNodeForScreenRow(component, row).querySelectorAll(selector))
        .map((span) => span.textContent)
        .join("");
    }
  });

  describe("mouse input", () => {
    describe("on the lines", () => {
      describe("when there is only one cursor", () => {
        it("positions the cursor on single-click or when middle-clicking", async () => {
          lumine.config.set("editor.selectionClipboard", false);
          for (const button of [0, 1]) {
            const { component, editor } = buildComponent();
            const { lineHeight } = component.measurements;

            editor.setCursorScreenPosition([Infinity, Infinity], {
              autoscroll: false,
            });
            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX: clientLeftForCharacter(component, 0, 0) - 1,
              clientY: clientTopForLine(component, 0) - 1,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));

            const maxRow = editor.getLastScreenRow();
            editor.setCursorScreenPosition([Infinity, Infinity], {
              autoscroll: false,
            });
            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                clientLeftForCharacter(component, maxRow, editor.lineLengthForScreenRow(maxRow)) +
                1,
              clientY: clientTopForLine(component, maxRow) + 1,
            });
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), [
                maxRow,
                editor.lineLengthForScreenRow(maxRow),
              ]),
            );

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX: clientLeftForCharacter(component, 0, editor.lineLengthForScreenRow(0)) + 1,
              clientY: clientTopForLine(component, 0) + lineHeight / 2,
            });
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), [0, editor.lineLengthForScreenRow(0)]),
            );

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                (clientLeftForCharacter(component, 3, 0) +
                  clientLeftForCharacter(component, 3, 1)) /
                2,
              clientY: clientTopForLine(component, 1) + lineHeight / 2,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 0]));

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                (clientLeftForCharacter(component, 3, 14) +
                  clientLeftForCharacter(component, 3, 15)) /
                2,
              clientY: clientTopForLine(component, 3) + lineHeight / 2,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 14]));

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                (clientLeftForCharacter(component, 3, 14) +
                  clientLeftForCharacter(component, 3, 15)) /
                  2 +
                1,
              clientY: clientTopForLine(component, 3) + lineHeight / 2,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 15]));

            editor.getBuffer().setTextInRange(
              [
                [3, 14],
                [3, 15],
              ],
              "🐣",
            );
            await component.getNextUpdatePromise();

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                (clientLeftForCharacter(component, 3, 14) +
                  clientLeftForCharacter(component, 3, 16)) /
                2,
              clientY: clientTopForLine(component, 3) + lineHeight / 2,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 14]));

            component.didMouseDownOnContent({
              detail: 1,
              button,
              clientX:
                (clientLeftForCharacter(component, 3, 14) +
                  clientLeftForCharacter(component, 3, 16)) /
                  2 +
                1,
              clientY: clientTopForLine(component, 3) + lineHeight / 2,
            });
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 16]));

            assert.ok(isEqual(editor.testAutoscrollRequests, []));
          }
        });
      });

      describe("when the input is for the primary mouse button", () => {
        it("selects words on double-click", () => {
          const { component, editor } = buildComponent();
          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            clientX,
            clientY,
          });
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 13],
              [1, 21],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("selects lines on triple-click", () => {
          const { component, editor } = buildComponent();
          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            clientX,
            clientY,
          });
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 0],
              [2, 0],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("adds or removes cursors when holding cmd or ctrl when single-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent({ platform: "darwin" });
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[0, 0]]));

          // add cursor at 1, 16
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getCursorScreenPositions(), [
              [0, 0],
              [1, 16],
            ]),
          );

          // remove cursor at 0, 0
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 0, 0), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[1, 16]]));

          // cmd-click cursor at 1, 16 but don't remove it because it's the last one
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[1, 16]]));

          // cmd-clicking within a selection destroys it
          editor.addSelectionForScreenRange(
            [
              [2, 10],
              [2, 15],
            ],
            {
              autoscroll: false,
            },
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 16],
                [1, 16],
              ],
              [
                [2, 10],
                [2, 15],
              ],
            ]),
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 2, 13), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 16],
                [1, 16],
              ],
            ]),
          );

          // ctrl-click does not add cursors on macOS, nor does it move the cursor
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 4), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 16],
                [1, 16],
              ],
            ]),
          );

          // ctrl-click adds cursors on platforms *other* than macOS
          component.props.platform = "win32";
          editor.setCursorScreenPosition([1, 4], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getCursorScreenPositions(), [
              [1, 4],
              [1, 16],
            ]),
          );

          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("adds word selections when holding cmd or ctrl when double-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent();
          editor.addCursorAtScreenPosition([1, 16], { autoscroll: false });
          assert.ok(
            isEqual(editor.getCursorScreenPositions(), [
              [0, 0],
              [1, 16],
            ]),
          );

          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 2,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [0, 0],
                [0, 0],
              ],
              [
                [1, 13],
                [1, 21],
              ],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("adds line selections when holding cmd or ctrl when triple-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent();
          editor.addCursorAtScreenPosition([1, 16], { autoscroll: false });
          assert.ok(
            isEqual(editor.getCursorScreenPositions(), [
              [0, 0],
              [1, 16],
            ]),
          );

          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });

          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [0, 0],
                [0, 0],
              ],
              [
                [1, 0],
                [2, 0],
              ],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("does not add cursors when holding cmd or ctrl when single-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent({ platform: "darwin" });
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[0, 0]]));

          // moves cursor to 1, 16
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[1, 16]]));

          // ctrl-click does not add cursors on macOS, nor does it move the cursor
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 4), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 16],
                [1, 16],
              ],
            ]),
          );

          // ctrl-click does not add cursors on platforms *other* than macOS
          component.props.platform = "win32";
          editor.setCursorScreenPosition([1, 4], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              ctrlKey: true,
            }),
          );
          assert.ok(isEqual(editor.getCursorScreenPositions(), [[1, 16]]));

          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("does not add word selections when holding cmd or ctrl when double-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent();

          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 1,
              button: 0,
              metaKey: true,
            }),
          );
          component.didMouseDownOnContent(
            Object.assign(clientPositionForCharacter(component, 1, 16), {
              detail: 2,
              button: 0,
              metaKey: true,
            }),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 13],
                [1, 21],
              ],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("does not add line selections when holding cmd or ctrl when triple-clicking", () => {
          lumine.config.set("editor.multiCursorOnClick", false);
          const { component, editor } = buildComponent();

          const { clientX, clientY } = clientPositionForCharacter(component, 1, 16);
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 2,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });
          component.didMouseDownOnContent({
            detail: 3,
            button: 0,
            metaKey: true,
            clientX,
            clientY,
          });

          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [1, 0],
                [2, 0],
              ],
            ]),
          );
          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("expands the last selection on shift-click", () => {
          const { component, editor } = buildComponent();

          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 4],
              [2, 18],
            ]),
          );

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 4, 4),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [2, 18],
              [4, 4],
            ]),
          );

          // reorients word-wise selections to keep the word selected regardless of
          // where the subsequent shift-click occurs
          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          editor.getLastSelection().selectWord({ autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 2],
              [2, 20],
            ]),
          );

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 3, 11),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [2, 14],
              [3, 13],
            ]),
          );

          // reorients line-wise selections to keep the line selected regardless of
          // where the subsequent shift-click occurs
          editor.setCursorScreenPosition([2, 18], { autoscroll: false });
          editor.getLastSelection().selectLine(null, { autoscroll: false });
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 0],
              [3, 0],
            ]),
          );

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                shiftKey: true,
              },
              clientPositionForCharacter(component, 3, 11),
            ),
          );
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [2, 0],
              [4, 0],
            ]),
          );

          assert.ok(isEqual(editor.testAutoscrollRequests, []));
        });

        it("expands the last selection on drag", (t) => {
          lumine.config.set("editor.multiCursorOnClick", true);
          const { component, editor } = buildComponent({ updatedSynchronously: true });
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );

          {
            const { didDrag, didStopDragging } =
              component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
            didDrag(clientPositionForCharacter(component, 8, 8));
            assert.ok(
              isEqual(editor.getSelectedScreenRange(), [
                [1, 4],
                [8, 8],
              ]),
            );
            didDrag(clientPositionForCharacter(component, 4, 8));
            assert.ok(
              isEqual(editor.getSelectedScreenRange(), [
                [1, 4],
                [4, 8],
              ]),
            );
            didStopDragging();
            assert.ok(
              isEqual(editor.getSelectedScreenRange(), [
                [1, 4],
                [4, 8],
              ]),
            );
          }

          // Click-drag a second selection... selections are not merged until the
          // drag stops.
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
                metaKey: 1,
              },
              clientPositionForCharacter(component, 8, 8),
            ),
          );
          {
            const { didDrag, didStopDragging } =
              component.handleMouseDragUntilMouseUp.mock.calls[1].arguments[0];
            didDrag(clientPositionForCharacter(component, 2, 8));
            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [2, 8],
                  [8, 8],
                ],
              ]),
            );
            assert.notDeepEqual(
              clientLeftForCharacter(component, 6, 8),
              clientLeftForCharacter(component, 6, 0),
            );
            didDrag(clientPositionForCharacter(component, 6, 8));
            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [6, 8],
                  [8, 8],
                ],
              ]),
            );
            didDrag(clientPositionForCharacter(component, 2, 8));
            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [1, 4],
                  [4, 8],
                ],
                [
                  [2, 8],
                  [8, 8],
                ],
              ]),
            );
            didStopDragging();
            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [1, 4],
                  [8, 8],
                ],
              ]),
            );
          }
        });

        it("expands the selection word-wise on double-click-drag", (t) => {
          const { component, editor } = buildComponent();
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 1,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );
          component.didMouseDownOnContent(
            Object.assign(
              {
                detail: 2,
                button: 0,
              },
              clientPositionForCharacter(component, 1, 4),
            ),
          );

          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[1].arguments[0];
          didDrag(clientPositionForCharacter(component, 0, 8));
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [0, 4],
              [1, 5],
            ]),
          );
          didDrag(clientPositionForCharacter(component, 2, 10));
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 2],
              [2, 13],
            ]),
          );
        });

        it("expands the selection line-wise on triple-click-drag", (t) => {
          const { component, editor } = buildComponent();
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          const tripleClickPosition = clientPositionForCharacter(component, 2, 8);
          component.didMouseDownOnContent(
            Object.assign({ detail: 1, button: 0 }, tripleClickPosition),
          );
          component.didMouseDownOnContent(
            Object.assign({ detail: 2, button: 0 }, tripleClickPosition),
          );
          component.didMouseDownOnContent(
            Object.assign({ detail: 3, button: 0 }, tripleClickPosition),
          );

          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[2].arguments[0];
          didDrag(clientPositionForCharacter(component, 1, 8));
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [1, 0],
              [3, 0],
            ]),
          );
          didDrag(clientPositionForCharacter(component, 4, 10));
          assert.ok(
            isEqual(editor.getSelectedScreenRange(), [
              [2, 0],
              [5, 0],
            ]),
          );
        });

        it("destroys folds when clicking on their fold markers", async () => {
          const { component, element, editor } = buildComponent();
          editor.foldBufferRow(1);
          await component.getNextUpdatePromise();

          const target = element.querySelector(".fold-marker");
          const { clientX, clientY } = clientPositionForCharacter(
            component,
            1,
            editor.lineLengthForScreenRow(1),
          );
          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            target,
            clientX,
            clientY,
          });
          assert.equal(editor.isFoldedAtBufferRow(1), false);
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
        });

        it("autoscrolls the content when dragging near the edge of the scroll container", async (t) => {
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

          let previousScrollTop = 0;
          let previousScrollLeft = 0;
          function assertScrolledDownAndRight() {
            assert.ok(component.getScrollTop() > previousScrollTop);
            previousScrollTop = component.getScrollTop();
            assert.ok(component.getScrollLeft() > previousScrollLeft);
            previousScrollLeft = component.getScrollLeft();
          }

          function assertScrolledUpAndLeft() {
            assert.ok(component.getScrollTop() < previousScrollTop);
            previousScrollTop = component.getScrollTop();
            assert.ok(component.getScrollLeft() < previousScrollLeft);
            previousScrollLeft = component.getScrollLeft();
          }

          component.didMouseDownOnContent({
            detail: 1,
            button: 0,
            clientX: 100,
            clientY: 100,
          });
          const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];

          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({ clientX: 199, clientY: 199 });
          assertScrolledDownAndRight();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assertScrolledUpAndLeft();

          // Don't artificially update scroll position beyond possible values
          assert.equal(component.getScrollTop(), 0);
          assert.equal(component.getScrollLeft(), 0);
          didDrag({
            clientX: component.getGutterContainerWidth() + 1,
            clientY: 1,
          });
          assert.equal(component.getScrollTop(), 0);
          assert.equal(component.getScrollLeft(), 0);

          const maxScrollTop = component.getMaxScrollTop();
          const maxScrollLeft = component.getMaxScrollLeft();
          setScrollTop(component, maxScrollTop);
          await setScrollLeft(component, maxScrollLeft);

          didDrag({ clientX: 199, clientY: 199 });
          didDrag({ clientX: 199, clientY: 199 });
          didDrag({ clientX: 199, clientY: 199 });
          assert.ok(Math.abs(component.getScrollTop() - maxScrollTop) <= 1);
          assert.ok(Math.abs(component.getScrollLeft() - maxScrollLeft) <= 1);
        });

        it("reports a diagonal autoscroll when only one axis can move", async (t) => {
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          const maxScrollLeft = component.getMaxScrollLeft();
          await setScrollLeft(component, maxScrollLeft);
          const initialScrollTop = component.getScrollTop();
          const updateSync = t.mock.method(component, "updateSync");
          const { bottom, right } = component.refs.scrollContainer.getBoundingClientRect();
          const dragEvent = { clientX: right + 1, clientY: bottom + 1 };

          assert.equal(component.autoscrollOnMouseDrag(dragEvent), true);
          assert.ok(component.getScrollTop() > initialScrollTop);
          assert.equal(component.getScrollLeft(), maxScrollLeft);
          assert.equal(updateSync.mock.callCount(), 0);

          component.setScrollTop(component.getMaxScrollTop());
          assert.equal(component.autoscrollOnMouseDrag(dragEvent), false);
          assert.equal(updateSync.mock.callCount(), 0);
        });

        it("maps mouse positions through pending scroll on the physical-pixel grid", () => {
          testMocks.getter(window, "devicePixelRatio", () => 2);
          const { component } = buildComponent({
            width: 200,
            height: 200,
          });
          const { scrollContainer } = component.refs;
          const { top, left, width, height } = scrollContainer.getBoundingClientRect();
          const mousePosition = {
            clientX: left + width / 2,
            clientY: top + height / 2,
          };
          const initialPosition = component.pixelPositionForMouseEvent(mousePosition);

          component.setScrollTop(0.26);
          component.setScrollLeft(0.26);
          const pendingPosition = component.pixelPositionForMouseEvent(mousePosition);

          assert.equal(pendingPosition.top - initialPosition.top, 0.5);
          assert.equal(pendingPosition.left - initialPosition.left, 0.5);

          component.updateContentScrollTransform();
          const renderedPosition = component.pixelPositionForMouseEvent(mousePosition);
          assert.ok(Math.abs(renderedPosition.top - pendingPosition.top) < 0.5 * 10 ** -10);
          assert.ok(Math.abs(renderedPosition.left - pendingPosition.left) < 0.5 * 10 ** -10);
        });

        for (const [description, dragOffset, forcesTileMeasurement] of [
          ["within the rendered tiles", 30, false],
          ["after measuring a new tile", 200, true],
        ]) {
          it(`selects against the new viewport ${description} and updates once`, (t) => {
            const { component, editor } = buildComponent({
              text: `${"0123456789".repeat(30)}\n`.repeat(120),
              rowsPerTile: 2,
              width: 200,
              height: 200,
            });
            const scrollContainerRect = component.refs.scrollContainer.getBoundingClientRect();
            t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
            component.didMouseDownOnContent({
              detail: 1,
              button: 0,
              clientX: scrollContainerRect.left + 1,
              clientY: scrollContainerRect.top + 1,
            });
            const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
            const dragEvent = {
              clientX: scrollContainerRect.right + dragOffset,
              clientY: scrollContainerRect.bottom + dragOffset,
            };
            const positionBeforeAutoscroll = component.screenPositionForMouseEvent(dragEvent);
            const initialRenderedStartRow = component.getRenderedStartRow();
            const initialRenderedEndRow = component.getRenderedEndRow();
            const renderedScreenLineForRow = t.mock.method(component, "renderedScreenLineForRow");
            const requestLineToMeasure = t.mock.method(component, "requestLineToMeasure");
            const updateSync = t.mock.method(component, "updateSync");

            didDrag(dragEvent);

            const headPosition = editor.getLastSelection().getHeadScreenPosition();
            assert.ok(!isEqual(headPosition, positionBeforeAutoscroll));
            assert.equal(
              headPosition.row >= initialRenderedStartRow &&
                headPosition.row < initialRenderedEndRow,
              !forcesTileMeasurement,
            );
            const firstHeadRowLookup = renderedScreenLineForRow.mock.calls.find(
              ({ arguments: args }) => args[0] === headPosition.row,
            );
            assert.equal(firstHeadRowLookup.result == null, forcesTileMeasurement);
            if (forcesTileMeasurement) {
              assert.equal(
                requestLineToMeasure.mock.calls
                  .map((call) => call.arguments)
                  .some(([screenRow]) => screenRow === headPosition.row),
                true,
              );
            }
            assert.equal(updateSync.mock.callCount(), 1);
            assert.ok(isEqual(headPosition, component.screenPositionForMouseEvent(dragEvent)));
          });
        }
      });

      it("bounds automatic Linux PRIMARY reads and cancels an older pending gesture", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        const write = t.mock.method(
          TextEditor.clipboard,
          "writeSelectionText",
          constant(Promise.resolve()),
        );
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        assert.notEqual(component.selectionClipboardImmediateId, null);
        t.mock.method(editor.getBuffer(), "characterIndexForPosition", (point) =>
          point.column === 0 ? 0 : 512 * 1024 * 1024,
        );
        const read = t.mock.method(editor, "getSelectedText", () => {
          throw new Error("unexpected text read");
        });

        component.didChangeSelectionRange({});
        await new Promise(setImmediate);

        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
        assert.equal(component.selectionClipboardImmediateId, null);
      });

      it("keeps the automatic Linux PRIMARY limit inclusive without constructing large fixtures", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        const write = t.mock.method(
          TextEditor.clipboard,
          "writeSelectionText",
          constant(Promise.resolve()),
        );
        const offset = t.mock.method(editor.getBuffer(), "characterIndexForPosition", (point) =>
          point.column === 0 ? 0 : 1024 * 1024,
        );
        const read = t.mock.method(editor, "getSelectedText");
        component.didChangeSelectionRange({});
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 1);
        assert.deepEqual(
          write.mock.calls.map((call) => call.arguments),
          [["short"]],
        );

        read.mock.resetCalls();
        write.mock.resetCalls();
        offset.mock.mockImplementation((point) => (point.column === 0 ? 0 : 1024 * 1024 + 1));
        component.didChangeSelectionRange({});
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
      });

      it("captures exact Unicode and CRLF text from only the last Linux PRIMARY selection", async (t) => {
        const { editor } = buildComponent({
          platform: "linux",
          text: "ignored\r\nZażółć😀\r\ne\u0301nd",
        });
        const write = t.mock.method(
          TextEditor.clipboard,
          "writeSelectionText",
          constant(Promise.resolve()),
        );
        editor.setSelectedBufferRanges([
          [
            [0, 0],
            [0, 7],
          ],
          [
            [1, 0],
            [2, 3],
          ],
        ]);
        editor.setSelectedBufferRange([
          [1, 0],
          [2, 4],
        ]);
        await new Promise(setImmediate);
        assert.deepEqual(
          write.mock.calls.map((call) => call.arguments),
          [["Zażółć😀\r\ne\u0301nd"]],
        );
      });

      it("cancels a pending Linux PRIMARY gesture when the selection becomes empty", async (t) => {
        const { component, editor } = buildComponent({ platform: "linux", text: "short text" });
        const write = t.mock.method(
          TextEditor.clipboard,
          "writeSelectionText",
          constant(Promise.resolve()),
        );
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 5],
        ]);
        const read = t.mock.method(editor, "getSelectedText", () => {
          throw new Error("unexpected text read");
        });
        editor.setCursorBufferPosition([0, 5]);
        await new Promise(setImmediate);
        assert.equal(read.mock.callCount(), 0);
        assert.equal(write.mock.callCount(), 0);
        assert.equal(component.selectionClipboardImmediateId, null);
      });

      it("pastes the previously selected text when clicking the middle mouse button on Linux", async (t) => {
        t.mock.method(electron.ipcRenderer, "send", function (eventName, selectedText) {
          if (eventName === "write-text-to-selection-clipboard") {
            clipboardBridge.writeText(selectedText, "selection");
          }
        });

        const { component, editor } = buildComponent({ platform: "linux" });

        // Middle mouse pasting.
        lumine.config.set("editor.selectionClipboard", true);
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "sort");
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "sort");
        editor.undo();

        // Doesn't paste when middle mouse button is clicked
        lumine.config.set("editor.selectionClipboard", false);
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "");

        // Ensure left clicks don't interfere.
        lumine.config.set("editor.selectionClipboard", true);
        editor.setSelectedBufferRange([
          [1, 2],
          [1, 5],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "var");
        component.didMouseDownOnContent({
          button: 0,
          detail: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });
        assert.equal(editor.lineTextForBufferRow(10), "var");
      });

      it("does not paste into a read only editor when clicking the middle mouse button on Linux", async (t) => {
        t.mock.method(electron.ipcRenderer, "send", function (eventName, selectedText) {
          if (eventName === "write-text-to-selection-clipboard") {
            clipboardBridge.writeText(selectedText, "selection");
          }
        });

        const { component, editor } = buildComponent({
          platform: "linux",
          readOnly: true,
        });

        // Select the word 'sort' on line 2 and copy to clipboard
        editor.setSelectedBufferRange([
          [1, 6],
          [1, 10],
        ]);
        await conditionPromise(() => TextEditor.clipboard.read() === "sort");

        // Middle-click in the buffer at line 11, column 1
        component.didMouseDownOnContent({
          button: 1,
          clientX: clientLeftForCharacter(component, 10, 0),
          clientY: clientTopForLine(component, 10),
        });

        // Ensure that the correct text was copied but not pasted
        assert.equal(TextEditor.clipboard.read(), "sort");
        assert.equal(editor.lineTextForBufferRow(10), "");
      });
    });

    describe("on the line number gutter", () => {
      it("selects all buffer rows intersecting the clicked screen row when a line number is clicked", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        // Selects entire buffer line when clicked screen line is soft-wrapped
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRange(), [
            [3, 0],
            [5, 0],
          ]),
        );
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [3, 0],
            [4, 0],
          ]),
        );

        // Selects entire screen line, even if folds cause that selection to
        // span multiple buffer lines
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRange(), [
            [5, 0],
            [6, 0],
          ]),
        );
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [4, 0],
            [8, 0],
          ]),
        );
      });

      it("adds new selections when a line number is meta-clicked", async () => {
        const { component, editor } = buildComponent();
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        // Selects entire buffer line when clicked screen line is soft-wrapped
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [5, 0],
            ],
          ]),
        );
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [4, 0],
            ],
          ]),
        );

        // Selects entire screen line, even if folds cause that selection to
        // span multiple buffer lines
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [5, 0],
            ],
            [
              [5, 0],
              [6, 0],
            ],
          ]),
        );
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 0],
              [4, 0],
            ],
            [
              [4, 0],
              [8, 0],
            ],
          ]),
        );
      });

      it("expands the last selection when a line number is shift-clicked", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        editor.setSelectedScreenRange([
          [3, 4],
          [3, 8],
        ]);
        editor.addCursorAtScreenPosition([2, 10]);
        component.didMouseDownOnLineNumberGutter({
          button: 0,
          shiftKey: true,
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [3, 4],
              [3, 8],
            ],
            [
              [2, 10],
              [8, 0],
            ],
          ]),
        );

        // Original selection is preserved when shift-click-dragging
        const { didDrag, didStopDragging } =
          component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
        didDrag({
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [3, 4],
              [3, 8],
            ],
            [
              [1, 0],
              [2, 10],
            ],
          ]),
        );

        didDrag({
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });

        didStopDragging();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 10],
              [8, 0],
            ],
          ]),
        );
      });

      it("expands the selection when dragging", async (t) => {
        const { component, editor } = buildComponent();
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});
        editor.setSoftWrapped(true);
        await component.getNextUpdatePromise();

        await setEditorWidthInCharacters(component, 50);
        editor.foldBufferRange([
          [4, Infinity],
          [7, Infinity],
        ]);
        await component.getNextUpdatePromise();

        editor.setSelectedScreenRange([
          [3, 4],
          [3, 6],
        ]);

        component.didMouseDownOnLineNumberGutter({
          button: 0,
          metaKey: true,
          clientX: clientLeftForCharacter(component, 2, 0) - 15,
          clientY: clientTopForLine(component, 2),
        });

        const { didDrag, didStopDragging } =
          component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];

        didDrag({
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [1, 0],
              [3, 0],
            ],
          ]),
        );

        didDrag({
          clientX: clientLeftForCharacter(component, 5, 0) - 15,
          clientY: clientTopForLine(component, 5),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [2, 0],
              [6, 0],
            ],
          ]),
        );
        assert.equal(editor.isFoldedAtBufferRow(4), true);

        didDrag({
          clientX: clientLeftForCharacter(component, 3, 0) - 15,
          clientY: clientTopForLine(component, 3),
        });
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [3, 4],
              [3, 6],
            ],
            [
              [2, 0],
              [4, 4],
            ],
          ]),
        );

        didStopDragging();
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [2, 0],
              [4, 4],
            ],
          ]),
        );
      });

      it("toggles folding when clicking on the right icon of a foldable line number", async () => {
        const { component, element, editor } = buildComponent();
        let target = element.querySelectorAll(".line-number")[1].querySelector(".icon-right");
        assert.equal(editor.isFoldedAtScreenRow(1), false);

        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        assert.equal(editor.isFoldedAtScreenRow(1), true);
        await component.getNextUpdatePromise();

        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 1, 0) - 15,
          clientY: clientTopForLine(component, 1),
        });
        await component.getNextUpdatePromise();
        assert.equal(editor.isFoldedAtScreenRow(1), false);

        editor.foldBufferRange([
          [5, 12],
          [5, 17],
        ]);
        await component.getNextUpdatePromise();
        assert.equal(editor.isFoldedAtScreenRow(5), true);

        target = element.querySelectorAll(".line-number")[4].querySelector(".icon-right");
        component.didMouseDownOnLineNumberGutter({
          target,
          button: 0,
          clientX: clientLeftForCharacter(component, 4, 0) - 15,
          clientY: clientTopForLine(component, 4),
        });
        assert.equal(editor.isFoldedAtScreenRow(4), false);
      });

      it("autoscrolls when dragging near the top or bottom of the gutter", async (t) => {
        const { component } = buildComponent({
          width: 200,
          height: 200,
        });
        t.mock.method(component, "handleMouseDragUntilMouseUp", () => {});

        let previousScrollTop = 0;
        let previousScrollLeft = 0;
        function assertScrolledDown() {
          assert.ok(component.getScrollTop() > previousScrollTop);
          previousScrollTop = component.getScrollTop();
          assert.equal(component.getScrollLeft(), previousScrollLeft);
          previousScrollLeft = component.getScrollLeft();
        }

        function assertScrolledUp() {
          assert.ok(component.getScrollTop() < previousScrollTop);
          previousScrollTop = component.getScrollTop();
          assert.equal(component.getScrollLeft(), previousScrollLeft);
          previousScrollLeft = component.getScrollLeft();
        }

        component.didMouseDownOnLineNumberGutter({
          detail: 1,
          button: 0,
          clientX: 0,
          clientY: 100,
        });
        const { didDrag } = component.handleMouseDragUntilMouseUp.mock.calls[0].arguments[0];
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({ clientX: 199, clientY: 199 });
        assertScrolledDown();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assertScrolledUp();

        // Don't artificially update scroll measurements beyond the minimum or
        // maximum possible scroll positions
        assert.equal(component.getScrollTop(), 0);
        assert.equal(component.getScrollLeft(), 0);
        didDrag({
          clientX: component.getGutterContainerWidth() + 1,
          clientY: 1,
        });
        assert.equal(component.getScrollTop(), 0);
        assert.equal(component.getScrollLeft(), 0);

        const maxScrollTop = component.getMaxScrollTop();
        const maxScrollLeft = component.getMaxScrollLeft();
        setScrollTop(component, maxScrollTop);
        await setScrollLeft(component, maxScrollLeft);

        didDrag({ clientX: 199, clientY: 199 });
        didDrag({ clientX: 199, clientY: 199 });
        didDrag({ clientX: 199, clientY: 199 });
        assert.ok(Math.abs(component.getScrollTop() - maxScrollTop) <= 1);
        assert.ok(Math.abs(component.getScrollLeft() - maxScrollLeft) <= 1);
      });
    });

    describe("on the scrollbars", () => {
      it("preserves the selection and focus when either overlay rail receives a pointer", async () => {
        const { component, editor } = buildComponent({ height: 100 });
        await setEditorWidthInCharacters(component, 6);

        const verticalScrollbar = component.refs.verticalScrollbar;
        const horizontalScrollbar = component.refs.horizontalScrollbar;
        editor.setSelectedBufferRange([
          [1, 0],
          [2, 3],
        ]);
        component.element.focus();
        const selection = editor.getSelectedBufferRange();
        const focused = document.activeElement;
        for (const rail of [verticalScrollbar, horizontalScrollbar]) {
          const rect = rail.element.getBoundingClientRect();
          rail.element.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 1,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
            }),
          );
          rail.element.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
          assert.ok(isEqual(editor.getSelectedBufferRange(), selection));
          assert.equal(document.activeElement, focused);
        }
      });
    });
  });

  describe("clipboard events", () => {
    it("writes linewise copy metadata to the current VS Code clipboard format", (t) => {
      const { component, editor } = buildComponent({ text: "first\nsecond" });
      editor.setCursorBufferPosition([0, 2]);
      const clipboardData = createClipboardData();
      const event = { clipboardData, preventDefault: t.mock.fn() };

      component.didCopy(event);

      assert.equal(clipboardData.getData("text/plain").replace(/\r\n/g, "\n"), "first\n");
      assert.equal(
        JSON.parse(clipboardData.getData("application/vnd.code.copymetadata")).defaultPastePayload
          .pasteOnNewLine,
        true,
      );
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("pastes a linewise copy from another renderer at the start of the line", (t) => {
      const clipboardData = createClipboardData();
      TextEditor.clipboard
        .createDataTransferClipboard(clipboardData)
        .write("first\n", { indentBasis: 0, fullLine: true });
      TextEditor.clipboard.reset();

      const { component, editor } = buildComponent({ text: "target" });
      editor.setCursorBufferPosition([0, 3]);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      // A real Ctrl+V aborts the key binding and records a pending native
      // paste operation before the browser fires the paste event. Without it,
      // Linux suppresses the event (middle-click protection), so simulate it
      // here to exercise the same cross-platform path the keystroke uses.
      component.pendingNativePasteOperation = { options: {} };
      component.didPaste(event);

      assert.equal(editor.getText().replace(/\r\n/g, "\n"), "first\ntarget");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("offers clipboard event data to paste providers before inserting text", (t) => {
      const { component, editor } = buildComponent({ text: "target" });
      const clipboardData = createClipboardData({ "text/plain": "replacement" });
      const provider = {
        handlePaste: t.mock.fn((context) => {
          assert.ok(isEqual(context.target, { type: "text-editor", editor }));
          assert.equal(context.clipboardData, clipboardData);
          assert.ok(isEqual(context.clipboard.readWithMetadata(), { text: "replacement" }));
          return true;
        }),
      };
      const registration = TextEditor.pasteProviderRegistry.add(provider);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      // Simulate the pending operation a real Ctrl+V establishes so the paste
      // event is honored on Linux as well (see the linewise paste spec above).
      component.pendingNativePasteOperation = { options: {} };
      component.didPaste(event);

      assert.notEqual(provider.handlePaste.mock.callCount(), 0);
      assert.equal(editor.getText(), "target");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
      registration.dispose();
    });

    it("bypasses paste providers when pasting without reformatting", (t) => {
      const { component, editor } = buildComponent({ text: "target" });
      editor.setCursorBufferPosition([0, 0]);
      const clipboardData = createClipboardData({ "text/plain": "one\ttwo" });
      const provider = {
        handlePaste: t.mock.fn(() => true),
      };
      const registration = TextEditor.pasteProviderRegistry.add(provider);
      const event = { clipboardData, preventDefault: t.mock.fn() };

      component.pendingNativePasteOperation = {
        options: {
          normalizeLineEndings: false,
          autoIndent: false,
          preserveTrailingLineIndentation: true,
          skipPasteProviders: true,
        },
      };
      component.didPaste(event);

      assert.equal(provider.handlePaste.mock.callCount(), 0);
      assert.equal(editor.getText(), "one\ttwotarget");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
      registration.dispose();
    });

    it("keeps this window's copy metadata when Chromium strips the custom formats", (t) => {
      // Ctrl+Shift+V natively means "paste and match style", so Chromium
      // delivers the paste event with only text/plain. Multi-selection
      // metadata from the window's own copy must still distribute one copied
      // selection per cursor.
      const { component, editor } = buildComponent({ text: "alpha beta\ngamma delta" });
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 5],
        ],
        [
          [1, 0],
          [1, 5],
        ],
      ]);
      const copyData = createClipboardData();
      component.didCopy({ clipboardData: copyData, preventDefault: () => {} });

      editor.setSelectedBufferRanges([
        [
          [0, 10],
          [0, 10],
        ],
        [
          [1, 11],
          [1, 11],
        ],
      ]);
      const strippedData = createClipboardData({
        "text/plain": copyData.getData("text/plain"),
      });
      const event = {
        clipboardData: strippedData,
        preventDefault: t.mock.fn(),
      };
      component.pendingNativePasteOperation = {
        options: {
          normalizeLineEndings: false,
          autoIndent: false,
          preserveTrailingLineIndentation: true,
          skipPasteProviders: true,
        },
      };
      component.didPaste(event);

      assert.equal(editor.getText(), "alpha betaalpha\ngamma deltagamma");
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });

    it("prevents the browser's default processing for the event on Linux", (t) => {
      const { component } = buildComponent({ platform: "linux" });
      const event = { preventDefault: () => {} };
      t.mock.method(event, "preventDefault", () => {});

      component.didPaste(event);
      assert.notEqual(event.preventDefault.mock.callCount(), 0);
    });
  });

  describe("keyboard input", () => {
    it("handles inserted accented characters via the press-and-hold menu on macOS correctly", () => {
      const { editor, component } = buildComponent({
        text: "",
        chromeVersion: 57,
      });
      editor.insertText("x");
      editor.setCursorBufferPosition([0, 1]);

      // Simulate holding the A key to open the press-and-hold menu,
      // then closing it via ESC.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "Escape" });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xaa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // then selecting an alternative by typing a number.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "Digit2" });
      component.didKeyup({ code: "Digit2" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // then selecting an alternative by clicking on it.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then selecting one of them with Enter.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didKeydown({ code: "Enter" });
      component.didCompositionUpdate({ data: "á" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "á",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Enter" });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then closing it via ESC.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didKeydown({ code: "Escape" });
      component.didCompositionUpdate({ data: "a" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "a",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xaa");
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate pressing the O key and holding the A key to open the press-and-hold menu right before releasing the O key,
      // cycling through the alternatives with the arrows, then closing it via ESC.
      component.didKeydown({ code: "KeyO" });
      component.didKeypress({ code: "KeyO" });
      component.didTextInput({
        data: "o",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyO" });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xoà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xoá");
      component.didKeydown({ code: "Escape" });
      component.didCompositionUpdate({ data: "a" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "a",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      component.didKeyup({ code: "Escape" });
      assert.equal(editor.getText(), "xoa");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      editor.undo();
      assert.equal(editor.getText(), "x");

      // Simulate holding the A key to open the press-and-hold menu,
      // cycling through the alternatives with the arrows, then closing it by changing focus.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeydown({ code: "KeyA" });
      component.didKeydown({ code: "KeyA" });
      component.didKeyup({ code: "KeyA" });
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionStart({ data: "" });
      component.didCompositionUpdate({ data: "à" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xà");
      component.didKeydown({ code: "ArrowRight" });
      component.didCompositionUpdate({ data: "á" });
      component.didKeyup({ code: "ArrowRight" });
      assert.equal(editor.getText(), "xá");
      component.didCompositionUpdate({ data: "á" });
      component.didTextInput({
        data: "á",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didCompositionEnd({
        data: "á",
        target: component.refs.cursorsAndInput.refs.hiddenInput,
      });
      assert.equal(editor.getText(), "xá");
      // Ensure another "a" can be typed correctly.
      component.didKeydown({ code: "KeyA" });
      component.didKeypress({ code: "KeyA" });
      component.didTextInput({
        data: "a",
        stopPropagation: () => {},
        preventDefault: () => {},
      });
      component.didKeyup({ code: "KeyA" });
      assert.equal(editor.getText(), "xáa");
      editor.undo();
      assert.equal(editor.getText(), "x");
    });
  });

  describe("styling changes", () => {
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
      assert.ok(Math.abs(offsetAfter - offsetBefore) < component.getLineHeight());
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
      assert.ok(Math.abs(offsetAfter - offsetBefore) < component.getLineHeight());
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

      assert.ok(Math.abs(component.getScrollTop() - (scrollTopBefore + 3 * lineHeight)) <= 1);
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
      assert.ok(Math.abs(offsetAfter - offsetBefore) < component.getLineHeight());
    });

    it("re-wraps immediately when the width changes outside a drag, even when softWrapDebounceInterval is set", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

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
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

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
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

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
      const { component, editor } = buildComponent({ softWrapped: true, autoHeight: false });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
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
        element.style.width =
          component.getGutterContainerWidth() +
          20 * component.measurements.baseCharacterWidth +
          verticalScrollbarWidth +
          "px";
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
      element.style.width =
        component.getGutterContainerWidth() +
        20 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
      resize.dispose();
      assert.ok(editor.getEditorWidthInChars() < originalWidth);
      assert.equal(
        editor.getEditorWidthInChars(),
        component.getScrollContainerClientWidthInBaseCharacters(),
      );
      assert.equal(component.softWrapDebounceTimer, null);
    });

    it("honors a zero wrap interval during animation resizing", async () => {
      const { component, editor } = buildComponent({ softWrapped: true, autoHeight: false });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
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

    it("wraps a copied editor at its new pane's width immediately when softWrapDebounceInterval is set", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);
      const sourceWidth = editor.getEditorWidthInChars();

      // Copy the editor into a narrower pane, as splitting a pane with
      // copyActiveItem does.
      const copy = editor.copy();
      editors.push(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copy.update({ softWrapDebounceInterval: 50 });
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width =
        component.getGutterContainerWidth() +
        25 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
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
      element.style.width =
        component.getGutterContainerWidth() +
        20 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";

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
      element.style.width =
        component.getGutterContainerWidth() +
        20 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
      globalThis.attachToDOM(element);

      // The re-attached editor must wrap at the new pane's width on its first
      // paint, before the ResizeObserver has even fired.
      assert.equal(component.softWrapDebounceTimer, null);
      assert.ok(editor.getEditorWidthInChars() < widthBefore);
    });

    it("preserves the visual scroll position when copied into a pane with a different width", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

      // Put the cursor mid-document and scroll it into view.
      editor.setCursorBufferPosition([12, 0]);
      await component.getNextUpdatePromise();
      const anchorBufferPosition = editor.getCursorBufferPosition();
      const offsetBefore =
        component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        component.getScrollTop();

      // Copy the editor and display it in a narrower pane (different soft wrap).
      const copy = editor.copy();
      editors.push(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width =
        component.getGutterContainerWidth() +
        25 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
      globalThis.attachToDOM(copyElement);
      await conditionPromise(() => copyComponent.hasInitialMeasurements);

      // The anchored buffer position should keep the same offset from the top
      // of the viewport, even though the narrower width wraps lines differently.
      const copyScreenRow = copy.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        copyComponent.pixelPositionBeforeBlocksForRow(copyScreenRow) - copyComponent.getScrollTop();
      assert.ok(Math.abs(offsetAfter - offsetBefore) < 2 * copyComponent.getLineHeight());
    });

    it("restores a portable view state in a pane with a different width", async () => {
      const { component, editor } = buildComponent({
        softWrapped: true,
        autoHeight: false,
      });
      await setEditorHeightInLines(component, 10);
      await setEditorWidthInCharacters(component, 40);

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
      restoredElement.style.width =
        component.getGutterContainerWidth() +
        25 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
      globalThis.attachToDOM(restoredElement);
      await conditionPromise(() => restoredComponent.hasInitialMeasurements);

      const restoredScreenRow =
        restoredEditor.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        restoredComponent.pixelPositionBeforeBlocksForRow(restoredScreenRow) -
        restoredComponent.getScrollTop();
      assert.ok(isEqual(restoredEditor.getCursorBufferPosition(), anchorBufferPosition));
      assert.ok(Math.abs(offsetAfter - offsetBefore) < 2 * restoredComponent.getLineHeight());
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
        editors.push(restoredEditor);
        if (legacyState) {
          assert.deepEqual(
            getConfig.mock.calls.map((call) => call.arguments),
            [
              [
                "editor.scrollPastEnd",
                {
                  scope: restoredBuffer.getLanguageMode().rootScopeDescriptor,
                },
              ],
            ],
          );
        } else {
          assert.equal(getConfig.mock.callCount(), 0);
        }
        const restoredElement = restoredEditor.getElement();
        const restoredComponent = restoredEditor.component;
        restoredElement.style.height = component.getLineHeight() * 10 + "px";
        restoredElement.style.width =
          component.getGutterContainerWidth() +
          25 * component.measurements.baseCharacterWidth +
          verticalScrollbarWidth +
          "px";
        globalThis.attachToDOM(restoredElement);
        await conditionPromise(() => restoredComponent.hasInitialMeasurements);

        assert.equal(restoredEditor.getScrollPastEnd(), true);
        if (anchor.type === "bottom") {
          assert.ok(
            Math.abs(
              restoredComponent.getMaxScrollTop() -
                restoredComponent.getScrollTop() -
                anchor.bottomOffset,
            ) <= 1,
          );
        } else {
          const row = restoredEditor.screenPositionForBufferPosition(anchor.bufferPosition).row;
          assert.ok(
            Math.abs(
              restoredComponent.pixelPositionBeforeBlocksForRow(row) -
                restoredComponent.getScrollTop() -
                anchor.offset,
            ) <= 1,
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
      editors.push(copy);
      const copyElement = copy.getElement();
      const copyComponent = copy.component;
      copyElement.style.height = component.getLineHeight() * 10 + "px";
      copyElement.style.width =
        component.getGutterContainerWidth() +
        25 * component.measurements.baseCharacterWidth +
        verticalScrollbarWidth +
        "px";
      globalThis.attachToDOM(copyElement);
      await conditionPromise(() => copyComponent.hasInitialMeasurements);

      // The last line should keep the same offset from the viewport top, with
      // the past-end zone reproduced below it.
      const copyLastRow = copy.screenPositionForBufferPosition(anchorBufferPosition).row;
      const offsetAfter =
        copyComponent.pixelPositionBeforeBlocksForRow(copyLastRow) - copyComponent.getScrollTop();
      assert.ok(Math.abs(offsetAfter - offsetBefore) < 2 * copyComponent.getLineHeight());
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

  describe("pixelPositionForScreenPosition(point)", () => {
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
        assert.ok(
          Math.abs(
            left - (clientLeftForCharacter(referenceComponent, 0, 5) - referenceContentRect.left),
          ) <= 1,
        );
      }

      {
        const { top, left } = component.pixelPositionForScreenPosition({
          row: 12,
          column: 1,
        });
        assert.ok(
          Math.abs(top - (clientTopForLine(referenceComponent, 12) - referenceContentRect.top)) <=
            1,
        );
        assert.ok(
          Math.abs(
            left - (clientLeftForCharacter(referenceComponent, 12, 1) - referenceContentRect.left),
          ) <= 1,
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
        assert.ok(
          Math.abs(top - (clientTopForLine(referenceComponent, 3) - referenceContentRect.top)) <= 1,
        );
        assert.ok(
          Math.abs(
            left - (clientLeftForCharacter(referenceComponent, 3, 5) - referenceContentRect.left),
          ) <= 1,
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
      assert.ok(
        isEqual(
          queries.mock.calls
            .map((call) => call.arguments)
            .filter(([start, end]) => start <= 100 && end > 100),
          [[100, 101]],
        ),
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
        assert.ok(isEqual(component.screenPositionForPixelPosition(pixelPosition), [0, 0]));
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 0,
          column: 5,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.ok(isEqual(component.screenPositionForPixelPosition(pixelPosition), [0, 5]));
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 5,
          column: 7,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.ok(isEqual(component.screenPositionForPixelPosition(pixelPosition), [5, 7]));
      }

      {
        const pixelPosition = referenceComponent.pixelPositionForScreenPosition({
          row: 12,
          column: 1,
        });
        pixelPosition.top += component.getLineHeight() / 3;
        pixelPosition.left += component.getBaseCharacterWidth() / 3;
        assert.ok(isEqual(component.screenPositionForPixelPosition(pixelPosition), [12, 1]));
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
        assert.ok(isEqual(component.screenPositionForPixelPosition(pixelPosition), [3, 4]));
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
        assert.ok(
          isEqual(
            component.screenPositionForPixelPosition({ top, left: (labelStart + labelEnd) / 2 }),
            [0, 5],
          ),
        );
        assert.ok(
          isEqual(component.screenPositionForPixelPosition({ top, left: labelStart + 1 }), [0, 5]),
        );

        // And a column drawn past the label is still its own column, where
        // dividing by the character width would have named a later one.
        const seventh = component.pixelPositionForScreenPosition({ row: 0, column: 7 }).left;
        assert.ok(seventh > 8 * charWidth);
        assert.ok(
          isEqual(
            component.screenPositionForPixelPosition({ top, left: seventh + charWidth / 2 }),
            [0, 7],
          ),
        );

        // Past the end of the line there is nothing left to measure against,
        // so the position clamps: extending a rectangle out here is the
        // caller's job.
        const end = component.pixelPositionForScreenPosition({ row: 0, column: 10 }).left;
        assert.ok(
          isEqual(
            component.screenPositionForPixelPosition({ top, left: end + 20 * charWidth }),
            [0, 10],
          ),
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
          assert.ok(Math.abs(caretLefts[position.column] - left) <= nearest + pixel);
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
      assert.ok(
        isEqual(
          component.screenPositionForPixelPosition({
            top,
            left: tabStart + (tabEnd - tabStart) / 4,
          }),
          beforeTab,
        ),
      );
      assert.ok(
        isEqual(
          component.screenPositionForPixelPosition({ top, left: tabEnd - (tabEnd - tabStart) / 4 }),
          afterTab,
        ),
      );

      const labelColumn = editor.screenPositionForBufferPosition([0, 10]);
      const labelStart = clientRectAroundCharacter(component, 0, afterTab.column).right;
      const labelEnd = clientLeftForCharacter(component, 0, labelColumn.column);
      const linesLeft = component.refs.lineTiles.getBoundingClientRect().left;
      const charWidth = component.getBaseCharacterWidth();
      assert.ok(labelEnd - labelStart > 4 * charWidth);
      assert.ok(
        isEqual(
          component.screenPositionForPixelPosition({ top, left: labelEnd - linesLeft - charWidth }),
          labelColumn,
        ),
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
        assert.ok(
          isEqual(component.screenPositionForPixelPosition({ top, left: start + width / 4 }), [
            0,
            column,
          ]),
        );
        assert.ok(
          isEqual(component.screenPositionForPixelPosition({ top, left: end - width / 4 }), [
            0,
            column + 2,
          ]),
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
      assert.ok(
        isEqual(
          component.screenPositionForPixelPosition({
            top: pixel.top + component.getLineHeight() / 2,
            left: pixel.left + (next.left - pixel.left) / 4,
          }),
          screen,
        ),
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
      assert.ok(
        isEqual(editor.getVisibleRowRange(), [
          component.getFirstVisibleRow(),
          component.getLastVisibleRow(),
        ]),
      );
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

      assert.ok(Math.abs(component.getMaxScrollTop() / component.getLineHeight() - 9) <= 1);
      assert.equal(component.refs.verticalScrollbar.props.scrollTop, 0 * component.getLineHeight());

      editor.setFirstVisibleScreenRow(1);
      assert.equal(component.getFirstVisibleRow(), 1);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.refs.verticalScrollbar.props.scrollTop - 1 * component.getLineHeight(),
        ) <= 1,
      );

      editor.setFirstVisibleScreenRow(5);
      assert.equal(component.getFirstVisibleRow(), 5);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.refs.verticalScrollbar.props.scrollTop - 5 * component.getLineHeight(),
        ) <= 1,
      );

      editor.setFirstVisibleScreenRow(11);
      assert.equal(component.getFirstVisibleRow(), 9);
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.refs.verticalScrollbar.props.scrollTop - 9 * component.getLineHeight(),
        ) <= 1,
      );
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
      assert.ok(
        Math.abs(
          component.refs.horizontalScrollbar.props.scrollLeft -
            5.5 * component.getBaseCharacterWidth(),
        ) <
          0.5 * 10 ** -(-1),
      );

      editor.setFirstVisibleScreenColumn(12);
      assert.ok(
        Math.abs(component.getScrollLeft() - 12 * component.getBaseCharacterWidth()) <
          0.5 * 10 ** -(-1),
      );
      await component.getNextUpdatePromise();
      assert.ok(
        Math.abs(
          component.refs.horizontalScrollbar.props.scrollLeft -
            12 * component.getBaseCharacterWidth(),
        ) <
          0.5 * 10 ** -(-1),
      );
    });
  });

  describe("handleMouseDragUntilMouseUp", () => {
    it("does not process drag frames while the editor has no visible layout", async (t) => {
      const { component, element } = buildComponent();
      t.mock.method(console, "error", () => {});
      const didDrag = t.mock.fn((event) => component.screenPositionForMouseEvent(event));
      component.handleMouseDragUntilMouseUp({
        didDrag,
        didStopDragging: () => {},
      });

      element.style.display = "none";
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 0, clientY: 0 }));
      await getNextAnimationFramePromise();

      assert.equal(didDrag.mock.callCount(), 0);
      assert.equal(console.error.mock.callCount(), 0);
      window.dispatchEvent(new MouseEvent("mouseup"));
    });

    it("repeatedly schedules `didDrag` calls on new animation frames after moving the mouse, and calls `didStopDragging` on mouseup", async () => {
      const { component } = buildComponent();

      let dragEvents;
      let dragging = false;
      component.handleMouseDragUntilMouseUp({
        didDrag: (event) => {
          dragging = true;
          dragEvents.push(event);
        },
        didStopDragging: () => {
          dragging = false;
        },
      });
      assert.equal(dragging, false);

      dragEvents = [];
      const moveEvent1 = new MouseEvent("mousemove");
      window.dispatchEvent(moveEvent1);
      assert.equal(dragging, false);
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.ok(isEqual(dragEvents, [moveEvent1]));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.ok(isEqual(dragEvents, [moveEvent1, moveEvent1]));

      dragEvents = [];
      const moveEvent2 = new MouseEvent("mousemove");
      window.dispatchEvent(moveEvent2);
      assert.equal(dragging, true);
      assert.ok(isEqual(dragEvents, []));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.ok(isEqual(dragEvents, [moveEvent2]));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      assert.ok(isEqual(dragEvents, [moveEvent2, moveEvent2]));

      dragEvents = [];
      window.dispatchEvent(new MouseEvent("mouseup"));
      assert.equal(dragging, false);
      assert.ok(isEqual(dragEvents, []));
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, false);
      assert.ok(isEqual(dragEvents, []));
    });

    it("calls `didStopDragging` if the user interacts with the keyboard while dragging", async () => {
      const { component, editor } = buildComponent();

      let dragging = false;
      function startDragging() {
        component.handleMouseDragUntilMouseUp({
          didDrag: (_event) => {
            dragging = true;
          },
          didStopDragging: () => {
            dragging = false;
          },
        });
      }

      startDragging();
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);

      // Buffer changes don't cause dragging to be stopped.
      editor.insertText("X");
      assert.equal(dragging, true);

      // Keyboard interaction prevents users from dragging further.
      component.didKeydown({ code: "KeyX" });
      assert.equal(dragging, false);

      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, false);

      // Pressing a modifier key does not terminate dragging, (to ensure we can add new selections with the mouse)
      startDragging();
      window.dispatchEvent(new MouseEvent("mousemove"));
      await getNextAnimationFramePromise();
      assert.equal(dragging, true);
      component.didKeydown({ key: "Control" });
      component.didKeydown({ key: "Alt" });
      component.didKeydown({ key: "Shift" });
      component.didKeydown({ key: "Meta" });
      assert.equal(dragging, true);
    });

    function getNextAnimationFramePromise() {
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }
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
        assert.ok(Math.abs(caretLeft - clientX) <= nearest + 1 / window.devicePixelRatio);
      } finally {
        window.dispatchEvent(new MouseEvent("mouseup"));
      }

      try {
        const line = lineNodeForScreenRow(component, 1);
        dispatchMouse(line, "mousedown", 1, clientLeftForCharacter(component, 1, 10));
        assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 10]));

        dispatchMouse(window, "mousemove", 1, clientLeftForCharacter(component, 1, 13));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [1, 10],
            [1, 13],
          ]),
        );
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
        assert.ok(
          Math.abs(Math.round(regionRects[0].left) - clientLeftForCharacter(component, 1, 15)) <= 1,
        );
        assert.ok(
          Math.abs(Math.round(regionRects[1].left) - clientLeftForCharacter(component, 1, 39)) <= 1,
        );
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
        assert.ok(
          Math.abs(Math.round(regionRect.left) - clientLeftForCharacter(component, 1, 39)) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(regionRect.right) - clientRectAroundCharacter(component, 1, 36).right,
          ) <= 1,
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

        assert.ok(
          Math.abs(Math.round(regionRect.left) - clientLeftForCharacter(component, 1, 23)) <= 1,
        );
        assert.ok(
          Math.abs(
            Math.round(regionRect.right) - clientRectAroundRange(component, 1, 58, 59).right,
          ) <= 1,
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
      assert.ok(
        Math.abs(
          regions[1].getBoundingClientRect().right -
            clientRectAroundRange(component, 1, 0, 5).right,
        ) <= 1,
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

function buildEditor(params = {}) {
  const text = params.text != null ? params.text : SAMPLE_TEXT;
  const buffer = new TextBuffer({ text });
  const editorParams = { buffer, readOnly: params.readOnly };
  if (params.height != null) params.autoHeight = false;
  for (const paramName of [
    "mini",
    "autoHeight",
    "autoWidth",
    "lineNumberGutterVisible",
    "showLineNumbers",
    "placeholderText",
    "softWrapped",
    "softWrapMinColumn",
    "softWrapMaxColumn",
    "unwrappedLineLengthLimit",
    "wheelScrollMultiplier",
    "smoothScrolling",
    "wheelScrollDuration",
    "commandScrollDuration",
    "altWheelScrollMultiplier",
    "commandScrollDistance",
  ]) {
    if (params[paramName] != null) editorParams[paramName] = params[paramName];
  }
  lumine.grammars.autoAssignLanguageMode(buffer);
  const editor = new TextEditor(editorParams);
  editor.testAutoscrollRequests = [];
  editor.onDidRequestAutoscroll((request) => {
    editor.testAutoscrollRequests.push(request);
  });
  editors.push(editor);
  return editor;
}

function buildComponent(params = {}) {
  const editor = params.editor || buildEditor(params);
  const component = new TextEditorComponent({
    model: editor,
    rowsPerTile: params.rowsPerTile,
    cursorBlinkPeriod: params.cursorBlinkPeriod,
    cursorBlinkResumeDelay: params.cursorBlinkResumeDelay,
    updatedSynchronously: params.updatedSynchronously || false,
    platform: params.platform,
    chromeVersion: params.chromeVersion,
  });
  const { element } = component;
  if (params.scrollbarLayout) element.dataset.scrollbarLayout = params.scrollbarLayout;
  if (!editor.getAutoHeight()) {
    element.style.height = params.height ? params.height + "px" : "600px";
  }
  if (!editor.getAutoWidth()) {
    element.style.width = params.width ? params.width + "px" : "800px";
  }
  if (params.attach !== false) globalThis.attachToDOM(element);
  return { component, element, editor };
}

function getEditorWidthInBaseCharacters(component) {
  return Math.round(component.getContentViewportWidth() / component.getBaseCharacterWidth());
}

// Drive the resize directly instead of waiting on ResizeObserver delivery:
// an occluded CI host window can stop rendering, so the observer never fires
// and the awaited update never lands - and a size the caller happens to set
// to its current value never fires it at all. didResize measures the new
// size and performs the update synchronously; when the size is unchanged it
// is a no-op, which needs no update either way.
function setEditorHeightInLines(component, heightInLines) {
  component.element.style.height = component.getLineHeight() * heightInLines + "px";
  component.didResize();
}

function setEditorWidthInCharacters(component, widthInCharacters) {
  component.element.style.width =
    component.getGutterContainerWidth() +
    widthInCharacters * component.measurements.baseCharacterWidth +
    verticalScrollbarWidth +
    "px";
  component.didResize();
}

function verifyCursorPosition(component, cursorNode, row, column) {
  const rect = cursorNode.getBoundingClientRect();
  assert.ok(Math.abs(Math.round(rect.top) - clientTopForLine(component, row)) <= 1);
  assert.equal(Math.round(rect.left), Math.round(clientLeftForCharacter(component, row, column)));
}

function expectHighlightRegionsToSpanRange(component, regions, row, startColumn, endColumn) {
  assert.ok(regions.length > 0);

  const lineRect = lineNodeForScreenRow(component, row).getBoundingClientRect();
  const regionRects = Array.from(regions).map((region) => region.getBoundingClientRect());

  for (const regionRect of regionRects) {
    assert.equal(regionRect.top, lineRect.top);
    assert.equal(regionRect.bottom, lineRect.bottom);
  }

  assert.ok(
    Math.abs(
      Math.round(Math.min(...regionRects.map((regionRect) => regionRect.left))) -
        clientLeftForCharacter(component, row, startColumn),
    ) <= 1,
  );
  assert.ok(
    Math.abs(
      Math.round(Math.max(...regionRects.map((regionRect) => regionRect.right))) -
        clientLeftForCharacter(component, row, endColumn),
    ) <= 1,
  );
}

function clientTopForLine(component, row) {
  return lineNodeForScreenRow(component, row).getBoundingClientRect().top;
}

function clientRectAroundRange(component, row, startColumn, endColumn, index = 0) {
  const textNodes = textNodesForScreenRow(component, row);
  let textNodeStartColumn = 0;
  const range = document.createRange();
  let didSetStart = false;
  let didSetEnd = false;
  for (const textNode of textNodes) {
    const textNodeEndColumn = textNodeStartColumn + textNode.textContent.length;
    if (startColumn < textNodeEndColumn && !didSetStart) {
      range.setStart(textNode, startColumn - textNodeStartColumn);
      didSetStart = true;
    }
    if (endColumn <= textNodeEndColumn && !didSetEnd) {
      range.setEnd(textNode, endColumn - textNodeStartColumn);
      didSetEnd = true;
    }

    if (didSetStart && didSetEnd) {
      let rects = range.getClientRects();
      return rects[index];
    }
    textNodeStartColumn = textNodeEndColumn;
  }
  throw new Error(`Invalid screen range: (${row}, ${startColumn}) — (${row}, ${endColumn})`);
}

// Given a row and column, attempts to extract a `ClientRect` for a single
// character.
function clientRectAroundCharacter(component, row, column, index = 0) {
  return clientRectAroundRange(component, row, column, column + 1, index);
}

function clientLeftForCharacter(component, row, column) {
  const textNodes = textNodesForScreenRow(component, row);
  let textNodeStartColumn = 0;
  for (const textNode of textNodes) {
    const textNodeEndColumn = textNodeStartColumn + textNode.textContent.length;
    if (column < textNodeEndColumn) {
      const range = document.createRange();
      range.setStart(textNode, column - textNodeStartColumn);
      range.setEnd(textNode, column - textNodeStartColumn);
      return range.getBoundingClientRect().left;
    }
    textNodeStartColumn = textNodeEndColumn;
  }

  const lastTextNode = textNodes[textNodes.length - 1];
  const range = document.createRange();
  range.setStart(lastTextNode, 0);
  range.setEnd(lastTextNode, lastTextNode.textContent.length);
  return range.getBoundingClientRect().right;
}

function clientPositionForCharacter(component, row, column) {
  return {
    clientX: clientLeftForCharacter(component, row, column),
    clientY: clientTopForLine(component, row),
  };
}

function lineNumberNodeForScreenRow(component, row) {
  const gutterElement = component.refs.gutterContainer.refs.lineNumberGutter.element;
  const tileStartRow = component.tileStartRowForRow(row);
  const tileIndex = component.renderedTileStartRows.indexOf(tileStartRow);
  return gutterElement.children[tileIndex + 1].children[row - tileStartRow];
}

function lineNodeForScreenRow(component, row) {
  const renderedScreenLine = component.renderedScreenLineForRow(row);
  return component.lineComponentsByScreenLineId.get(renderedScreenLine.id).element;
}

function textNodesForScreenRow(component, row) {
  const screenLine = component.renderedScreenLineForRow(row);
  return component.lineComponentsByScreenLineId.get(screenLine.id).textNodes;
}

function setScrollTop(component, scrollTop) {
  component.setScrollTop(scrollTop);
  component.scheduleUpdate();
  return component.getNextUpdatePromise();
}

function setScrollLeft(component, scrollLeft) {
  component.setScrollLeft(scrollLeft);
  component.scheduleUpdate();
  return component.getNextUpdatePromise();
}

function getHorizontalScrollbarHeight(component) {
  const element = component.refs.horizontalScrollbar.element;
  return element.classList.contains("is-scrollable") ? element.getBoundingClientRect().height : 0;
}

function getVerticalScrollbarWidth(component) {
  const element = component.refs.verticalScrollbar.element;
  return element.classList.contains("is-scrollable") ? element.getBoundingClientRect().width : 0;
}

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

function queryOnScreenLineNumberElements(element) {
  return Array.from(element.querySelectorAll(".line-number:not(.dummy)"));
}

function queryOnScreenLineElements(element) {
  return Array.from(element.querySelectorAll(".line:not(.dummy):not([data-off-screen])"));
}
