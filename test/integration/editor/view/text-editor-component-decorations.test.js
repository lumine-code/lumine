const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  conditionPromise,
  timeoutPromise: wait,
} = require("../../../../spec/helpers/async-spec-helpers");
const TextEditor = require("../../../../src/editor/text-editor");
const { Point } = require("../../../../src/buffer/text-buffer");
const {
  assertPixels,
  useEditorComponents,
  setEditorHeightInLines,
  setEditorWidthInCharacters,
  clientTopForLine,
  clientLeftForCharacter,
  lineNumberNodeForScreenRow,
  lineNodeForScreenRow,
  textNodesForScreenRow,
  setScrollTop,
} = require("../../../helpers/editor-component");

function expectHighlightRegionsToSpanRange(component, regions, row, startColumn, endColumn) {
  assert.ok(regions.length > 0);

  const lineRect = lineNodeForScreenRow(component, row).getBoundingClientRect();
  const regionRects = Array.from(regions).map((region) => region.getBoundingClientRect());

  for (const regionRect of regionRects) {
    assert.equal(regionRect.top, lineRect.top);
    assert.equal(regionRect.bottom, lineRect.bottom);
  }

  assertPixels(
    Math.round(Math.min(...regionRects.map((regionRect) => regionRect.left))),
    clientLeftForCharacter(component, row, startColumn),
  );
  assertPixels(
    Math.round(Math.max(...regionRects.map((regionRect) => regionRect.right))),
    clientLeftForCharacter(component, row, endColumn),
  );
}

describe("TextEditorComponent", () => {
  const { buildComponent } = useEditorComponents();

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
      assert.deepEqual(activeRows(element), [0]);
      assert.ok(firstRow.classList.contains("package-decoration"));

      editor.setCursorBufferPosition([1, 1]);
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [1]);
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
      assert.deepEqual(activeRows(element), [2]);

      editor.setSelectedBufferRange(range, { reversed: true });
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [0]);
    });

    it("marks only the primary cursor and promotes the previous one on removal", async () => {
      const { component, element, editor } = buildComponent({ text: "zero\none\ntwo" });
      const primaryCursor = editor.addCursorAtBufferPosition([2, 1]);
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [2]);

      primaryCursor.destroy();
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [0]);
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
      assert.deepEqual(activeRows(element), [20]);
      assert.equal(customGutter.getElement().querySelector(".active-line-number"), null);

      editor.setCursorBufferPosition([21, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [21]);
      await setScrollTop(component, 0);
      assert.deepEqual(activeRows(element), []);
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [0]);

      const gutter = editor.getLineNumberGutter();
      gutter.hide();
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), []);
      editor.setCursorBufferPosition([1, 0], { autoscroll: false });
      gutter.show();
      await component.getNextUpdatePromise();
      assert.deepEqual(activeRows(element), [1]);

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

    it("keeps selection regions through a reversal and clears obsolete width constraints", async () => {
      const { component, element, editor } = buildComponent({
        text: "abcdefghijk\nsecond line\nthird line\nfourth line",
      });
      const select = async (row, column, reversed = false) => {
        editor.setSelectedScreenRange(
          [
            [0, 1],
            [row, column],
          ],
          { reversed },
        );
        await component.getNextUpdatePromise();
        return [...element.querySelectorAll(".highlight.selection .region")];
      };
      const [first] = await select(0, 6);
      assert.ok(parseFloat(first.style.width) > 0);
      assert.equal(first.style.right, "");
      const full = await select(2, 4);
      assert.equal(full.length, 3);
      assert.ok(full[0] === first);
      assert.equal(first.style.width, "");
      assert.equal(first.style.right, "0px");
      const reversed = await select(3, 5, true);
      assert.equal(reversed.length, 3);
      assert.ok(reversed.every((node, i) => node === full[i]));
      assert.equal(editor.getLastSelection().isReversed(), true);
      const short = await select(0, 4);
      assert.equal(short.length, 1);
      assert.ok(short[0] === first);
      assert.equal(first.style.right, "");
      assert.ok(parseFloat(first.style.width) > 0);
      assert.equal(full[1].isConnected || full[2].isConnected, false);
      expectHighlightRegionsToSpanRange(component, short, 0, 1, 4);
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
        assertPixels(Math.round(region0Rect.left), clientLeftForCharacter(component, 2, 4));
        assertPixels(
          Math.round(region0Rect.right),
          component.refs.content.getBoundingClientRect().right,
        );

        const region1Rect = regions[1].getBoundingClientRect();
        assertPixels(
          region1Rect.top,
          lineNodeForScreenRow(component, 3).getBoundingClientRect().top,
        );
        assertPixels(
          region1Rect.bottom,
          lineNodeForScreenRow(component, 3).getBoundingClientRect().bottom,
        );
        assertPixels(Math.round(region1Rect.left), clientLeftForCharacter(component, 3, 0));
        assertPixels(Math.round(region1Rect.right), clientLeftForCharacter(component, 3, 4));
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
        assertPixels(
          region0Rect.top,
          lineNodeForScreenRow(component, 2).getBoundingClientRect().top,
        );
        assertPixels(
          region0Rect.bottom,
          lineNodeForScreenRow(component, 2).getBoundingClientRect().bottom,
        );
        assertPixels(Math.round(region0Rect.left), clientLeftForCharacter(component, 2, 4));
        assertPixels(
          Math.round(region0Rect.right),
          component.refs.content.getBoundingClientRect().right,
        );

        const region1Rect = regions[1].getBoundingClientRect();
        assertPixels(
          region1Rect.top,
          lineNodeForScreenRow(component, 3).getBoundingClientRect().top,
        );
        assertPixels(
          region1Rect.bottom,
          lineNodeForScreenRow(component, 5).getBoundingClientRect().top,
        );
        assertPixels(
          Math.round(region1Rect.left),
          component.refs.content.getBoundingClientRect().left,
        );
        assertPixels(
          Math.round(region1Rect.right),
          component.refs.content.getBoundingClientRect().right,
        );

        const region2Rect = regions[2].getBoundingClientRect();
        assertPixels(
          region2Rect.top,
          lineNodeForScreenRow(component, 5).getBoundingClientRect().top,
        );
        assertPixels(
          region2Rect.bottom,
          lineNodeForScreenRow(component, 6).getBoundingClientRect().top,
        );
        assertPixels(
          Math.round(region2Rect.left),
          component.refs.content.getBoundingClientRect().left,
        );
        assertPixels(Math.round(region2Rect.right), clientLeftForCharacter(component, 5, 4));
      }
    });

    it("flashes multiple classes only once per token and clears them together", async () => {
      const { component, element, editor } = buildComponent({
        height: 200,
        updatedSynchronously: true,
      });
      const marker = editor.markScreenRange([
        [2, 4],
        [3, 4],
      ]);
      const decoration = editor.decorateMarker(marker, { type: "highlight", class: "kept" });
      decoration.flash("  first\tsecond\nfirst ", 40);
      component.updateSync();
      const highlight = element.querySelector(".highlight.kept");
      assert.ok(highlight?.matches(".first.second"));
      await conditionPromise(() => !highlight.matches(".first,.second"));
      assert.ok(highlight.matches(".highlight.kept"));
      decoration.flash("  ", 40);
      component.updateSync();
      assert.ok(highlight.matches(".highlight.kept"));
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

      assert.deepEqual(editor.getSelectedScreenRange().serialize(), [
        [3, 0],
        [3, 4],
      ]);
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

      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [3, 0],
        [3, 4],
      ]);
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
      assertPixels(regions[0].offsetTop, 3 * component.getLineHeight());
      assertPixels(regions[0].offsetHeight, component.getLineHeight());
      assertPixels(regions[1].offsetTop, 4 * component.getLineHeight() + 30);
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
      assert.deepEqual(
        Array.from(gutters).map((g) => g.getAttribute("gutter-name")),
        ["a", "b", "c", "line-number", "d", "e"],
      );
    });

    it("adjusts the left edge of the scroll container based on changes to the gutter container width", async () => {
      const { component, editor } = buildComponent();
      const { scrollContainer, gutterContainer } = component.refs;

      function checkScrollContainerLeft() {
        assertPixels(
          scrollContainer.getBoundingClientRect().left,
          Math.round(gutterContainer.element.getBoundingClientRect().right),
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
      assertPixels(decorationNode1.getBoundingClientRect().top, clientTopForLine(component, 2));
      assertPixels(decorationNode1.getBoundingClientRect().bottom, clientTopForLine(component, 5));
      assert.equal(decorationNode1.firstChild, null);

      assert.equal(decorationNode2.className, "decoration b");
      assertPixels(decorationNode2.getBoundingClientRect().top, clientTopForLine(component, 6));
      assertPixels(decorationNode2.getBoundingClientRect().bottom, clientTopForLine(component, 8));
      assert.equal(decorationNode2.firstChild, decorationElement1);
      assert.equal(decorationElement1.offsetHeight, decorationNode2.offsetHeight);
      assert.equal(decorationElement1.offsetWidth, decorationNode2.offsetWidth);

      assert.equal(decorationNode3.className, "decoration");
      assertPixels(decorationNode3.getBoundingClientRect().top, clientTopForLine(component, 9));
      assertPixels(
        decorationNode3.getBoundingClientRect().bottom,
        clientTopForLine(component, 12) + component.getLineHeight(),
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
      assert.deepEqual(aLabels, ["a - 0", "a - 1", "a - 2", "a - 3", "a - 4", "a - 5"]);

      const gutterBElement = gutterB.getElement();
      const bNumbers = gutterBElement.querySelectorAll("div.line-number[data-buffer-row]");
      const bLabels = Array.from(bNumbers, (e) => e.textContent);
      assert.deepEqual(bLabels, ["b - 0", "b - 1", "b - 2", "b - 3", "b - 4", "b - 5"]);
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

      assert.deepEqual(mouseDownEvents, [{ bufferRow: 2, screenRow: 2, domEvent: mouseDown }]);
      assert.equal(mouseDownEvents[0].domEvent, mouseDown);
      assert.deepEqual(mouseMoveEvents, [{ bufferRow: 2, screenRow: 2, domEvent: mouseMove }]);
      assert.equal(mouseMoveEvents[0].domEvent, mouseMove);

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
    it("keeps the token nodes between distant decorations when one enters or leaves the view", async () => {
      const { component, editor } = buildComponent({ text: "example\n".repeat(12) });
      const decorate = (range, name) =>
        editor.decorateMarker(editor.markBufferRange(range), { type: "text", class: name });
      decorate(
        [
          [1, 2],
          [2, 0],
        ],
        "first",
      );
      await component.getNextUpdatePromise();
      const rows = [2, 3, 4, 5];
      const spans = rows.map((row) => lineNodeForScreenRow(component, row).firstChild);
      const checkGap = () => {
        for (const [i, row] of rows.entries()) {
          assert.ok(lineNodeForScreenRow(component, row).firstChild === spans[i], "row " + row);
          assert.equal(component.lineComponentForRow(row).props.textDecorations, undefined);
        }
      };
      const distant = decorate(
        [
          [6, 2],
          [6, 5],
        ],
        "second",
      );
      await component.getNextUpdatePromise();
      assert.equal(textContentOnRowMatchingSelector(component, 1, ".first"), "ample");
      assert.equal(textContentOnRowMatchingSelector(component, 6, ".second"), "amp");
      checkGap();
      distant.destroy();
      await component.getNextUpdatePromise();
      checkGap();
    });

    it("keeps adjacent and nested spans in order when they share boundaries", async () => {
      const { component, editor } = buildComponent({ text: "abcdefghij" });
      for (const [from, to, name] of [
        [0, 4, "left"],
        [1, 4, "inner-left"],
        [4, 9, "right"],
        [4, 6, "inner-right"],
        [2, 6, "across"],
        [6, 9, "last"],
      ]) {
        const marker = editor.markBufferRange([
          [0, from],
          [0, to],
        ]);
        editor.decorateMarker(marker, { type: "text", class: name });
      }
      await component.getNextUpdatePromise();
      const spans = Array.from(
        lineNodeForScreenRow(component, 0).querySelectorAll(".left, .right"),
      );
      assert.deepEqual(
        spans.map((span) => [span.textContent, span.className]),
        [
          ["a", "left"],
          ["b", "left inner-left"],
          ["cd", "left inner-left across"],
          ["ef", "across right inner-right"],
          ["ghi", "right last"],
        ],
      );
    });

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
      assertPixels(component.getRenderedStartRow(), 4);
      assertPixels(component.getRenderedEndRow(), 9);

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
      assertPixels(after.left, before.left + 60, { tolerance: 0.5, strict: true });
    });

    function textContentOnRowMatchingSelector(component, row, selector) {
      return Array.from(lineNodeForScreenRow(component, row).querySelectorAll(selector))
        .map((span) => span.textContent)
        .join("");
    }
  });
});
