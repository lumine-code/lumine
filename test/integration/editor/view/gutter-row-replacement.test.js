const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const GutterContainerComponent = require("../../../../src/editor/view/rendering/gutter-container-component");

describe("Gutter row replacement", () => {
  let container, gutter, tile, model;
  const rootComponent = {
    renderedTileStartRows: [0],
    idsByTileStartRow: new Map([[0, 1]]),
    pixelPositionBeforeBlocksForRow: (row) => row * 20,
    heightForBlockDecorationsBeforeRow: () => 0,
    heightForBlockDecorationsAfterRow: () => 0,
  };
  function props(rows) {
    return {
      rootComponent,
      showLineNumbers: true,
      hasInitialMeasurements: true,
      guttersToRender: [model],
      renderedStartRow: 0,
      renderedEndRow: rows.length,
      rowsPerTile: 6,
      scrollTop: 0,
      scrollHeight: 600,
      lineHeight: 20,
      lineNumberGutterWidth: 40,
      activeBufferRow: rows[0],
      lineNumbersToRender: {
        maxDigits: 2,
        keys: rows,
        bufferRows: rows,
        screenRows: rows.map((_, index) => index),
        softWrappedFlags: rows.map(() => false),
        foldableFlags: rows.map(() => true),
      },
      decorationsToRender: {
        lineNumbers: new Map([["line-number", ["marked"]]]),
        blocks: new Map(),
      },
    };
  }
  beforeEach(() => {
    const element = document.createElement("div");
    model = {
      name: "line-number",
      type: "line-number",
      isVisible: () => true,
      getElement: () => element,
    };
    container = new GutterContainerComponent(props([0, 1, 2]));
    attachToDOM(container.element);
    gutter = container.refs.lineNumberGutter;
    tile = gutter.tilesById.get(1);
  });
  afterEach(() => {
    gutter.destroy();
    container.element.remove();
  });

  it("publishes the dragged line number in the final write before paint", () => {
    const next = props([0, 1, 2]);
    next.rootComponent = { ...rootComponent, extendSelectionOnScroll() {} };
    next.activeBufferRow = 2;
    const active = () => tile.element.querySelector(".active-line-number").textContent.trim();
    assert.equal(active(), "1");
    container.update(next);
    assert.equal(active(), "1");
    container.update({ ...next, measuredContent: true });
    assert.equal(active(), "3");
    next.activeBufferRow = 1;
    next.rootComponent.remeasureGutterDimensions = true;
    container.update(next);
    assert.equal(active(), "2");
  });

  it("keeps measuring a changed gutter window on the first pass of a drag", () => {
    const next = props([2, 3, 4, 5]);
    next.rootComponent = { ...rootComponent, extendSelectionOnScroll() {} };
    container.update(next);
    assert.equal(tile.element.childElementCount, 4);
    assert.equal(tile.element.firstChild.textContent.trim(), "3");
  });

  it("reuses disjoint row slots while preserving labels, folding icons, classes and row maps", () => {
    const originalRows = [...tile.element.children];
    const originalText = originalRows.map((row) => row.firstChild);
    const observer = new MutationObserver(() => {});
    observer.observe(tile.element, { childList: true });
    try {
      container.update(props([10, 11, 12]));
      const records = observer.takeRecords();
      assert.equal(records.length, 0);
      assert.deepEqual([...tile.element.children], originalRows);
      assert.deepEqual(
        [...tile.element.children].map((row) => row.firstChild),
        originalText,
      );
      assert.deepEqual(
        [...tile.element.children].map((row) => row.textContent.trim()),
        ["11", "12", "13"],
      );
      assert.deepEqual(
        [...tile.element.children].map((row) => row.dataset.bufferRow),
        ["10", "11", "12"],
      );
      assert.deepEqual(
        [...tile.element.children].map((row) => row.dataset.screenRow),
        ["0", "1", "2"],
      );
      assert.equal(tile.element.querySelectorAll(".foldable > .icon-right").length, 3);
      assert.equal(tile.element.firstChild.classList.contains("marked"), true);
      assert.equal(tile.element.firstChild.classList.contains("active-line-number"), true);
      assert.deepEqual(
        [...tile.lineNumbersByKey.keys()].sort((a, b) => a - b),
        [10, 11, 12],
      );
    } finally {
      observer.disconnect();
    }
  });

  it("keeps retained row elements on overlapping updates", (t) => {
    const retained = tile.lineNumbersByKey.get(1).element;
    const replace = t.mock.method(tile.element, "replaceChildren");
    container.update(props([1, 2, 3]));
    assert.equal(replace.mock.callCount(), 0);
    assert.equal(tile.lineNumbersByKey.get(1).element, retained);
  });

  for (const text of [false, true]) {
    it(`preserves an extra package-owned ${text ? "text" : "element"} child`, (t) => {
      const extra = text ? document.createTextNode("package") : document.createElement("span");
      tile.element.appendChild(extra);
      const replace = t.mock.method(tile.element, "replaceChildren");
      container.update(props([10, 11, 12]));
      assert.equal(replace.mock.callCount(), 0);
      assert.equal(extra.parentNode, tile.element);
    });
  }

  it("uses incremental removal when a package control in an outgoing row has focus", (t) => {
    const input = document.createElement("input");
    tile.element.firstChild.appendChild(input);
    input.focus();
    assert.equal(document.activeElement, input);
    const replace = t.mock.method(tile.element, "replaceChildren");
    container.update(props([10, 11, 12]));
    assert.equal(replace.mock.callCount(), 0);
  });
});
