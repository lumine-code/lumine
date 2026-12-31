const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents, assertPixels } = require("../../../helpers/editor-component");

describe("grouped single-row highlights", () => {
  const { buildComponent } = useEditorComponents();

  it("uses the same measured rectangles as individual regions and retires obsolete classes", () => {
    const { editor, element, component } = buildComponent({
      text: "a😀 one שלום two\nsecond line\nmore",
      width: 450,
      height: 150,
    });
    const layer = editor.addMarkerLayer();
    layer.markBufferRange([
      [0, 1],
      [0, 10],
    ]);
    layer.markBufferRange([
      [0, 12],
      [0, 15],
    ]);
    layer.markBufferRange([
      [1, 0],
      [1, 6],
    ]);
    layer.markBufferRange([
      [1, 7],
      [2, 2],
    ]);
    const decoration = editor.decorateMarkerLayer(layer, { type: "highlight", class: "pair" });
    component.updateSync();
    const expected = Array.from(element.querySelectorAll("div.pair .region"), (node) =>
      node.getBoundingClientRect(),
    );
    assert.ok(expected.length >= 5);
    decoration.setProperties({ type: "highlight", class: "pair", groupHighlights: true });
    component.updateSync();
    const path = element.querySelector("svg.pair path.region");
    assert.ok(path, "single-row runs share a path");
    assert.equal(element.querySelectorAll("div.highlight.pair").length, 1, "multiline fallback");
    const inverse = path.getScreenCTM().inverse();
    const fallback = Array.from(element.querySelectorAll("div.pair .region"), (node) =>
      node.getBoundingClientRect(),
    );
    for (const rect of expected) {
      const point = new DOMPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      assert.ok(
        path.isPointInFill(point.matrixTransform(inverse)) ||
          fallback.some(
            (other) =>
              other.left === rect.left && other.top === rect.top && other.width === rect.width,
          ),
        "painted each measured run",
      );
    }
    const bounds = path.getBoundingClientRect();
    assertPixels(bounds.top, expected[0].top);
    assertPixels(bounds.height, editor.getLineHeightInPixels() * 2);
    decoration.setProperties({ type: "highlight", class: "changed", groupHighlights: true });
    component.updateSync();
    assert.ok(!path.isConnected);
    assert.ok(element.querySelector("svg.changed"));
    layer.destroy();
    component.updateSync();
    assert.equal(element.querySelectorAll("svg.changed,div.changed").length, 0);
  });

  it("reuses short word runs on reversal and discards measurements on a normal render", () => {
    const { editor, component, element } = buildComponent({
      text: "one שלום two\n".repeat(300),
      height: 240,
      width: 340,
      rowsPerTile: 3,
    });
    const layer = editor.addMarkerLayer();
    const marker = layer.markBufferRange([
      [4, 2],
      [4, 6],
    ]);
    editor.decorateMarkerLayer(layer, { type: "highlight", class: "word", groupHighlights: true });
    component.updateSync();
    const current = () =>
      component.decorationsToRender.highlights.find((item) => item.key === marker.id);
    const scroll = (row) => {
      component.setScrollTop(row * editor.getLineHeightInPixels());
      component.updateScrollAnimationFrame({ vertical: true, horizontal: false });
    };
    const original = current().startRects;
    const path = () => element.querySelector("svg.word path")?.getAttribute("d");
    const expected = path();
    assert.ok(expected);
    scroll(40);
    assert.ok(!current() && !path(), "retired the offscreen mark");
    scroll(0);
    assert.ok(current().startRects === original, "reused horizontal runs after the turn");
    assert.equal(path(), expected);
    scroll(40);
    marker.setBufferRange([
      [4, 0],
      [4, 2],
    ]);
    component.updateSync();
    assert.ok(!component.recentHighlightRects);
    scroll(0);
    assert.ok(current().startRects !== original, "remeasured after a marker edit");
    assert.notEqual(path(), expected);
    const updated = path();
    component.updateSync();
    assert.equal(path(), updated);
  });

  it("bounds retired word runs during a long scan", () => {
    const { editor, component } = buildComponent({
      text: "one two three\n".repeat(1400),
      height: 240,
      width: 340,
      rowsPerTile: 3,
    });
    const layer = editor.addMarkerLayer();
    for (let i = 0; i < 1400; i++)
      layer.markBufferRange([
        [i, 4],
        [i, 7],
      ]);
    editor.decorateMarkerLayer(layer, { type: "highlight", class: "word", groupHighlights: true });
    component.updateSync();
    for (let row = 10; row < 700; row += 10) {
      component.setScrollTop(row * editor.getLineHeightInPixels());
      component.updateScrollAnimationFrame({ vertical: true, horizontal: false });
    }
    assert.equal(component.recentHighlightRects.size, 512);
    component.updateSync();
    assert.ok(!component.recentHighlightRects);
  });

  it("reuses retained rows in scroll passes and remeasures on a normal update", () => {
    const { editor, component, element } = buildComponent({
      text: "one two three\n".repeat(300),
      height: 240,
      width: 340,
      rowsPerTile: 3,
    });
    const layer = editor.addMarkerLayer();
    const markers = Array.from({ length: 300 }, (_, i) =>
      layer.markBufferRange([
        [i, 4],
        [i, 7],
      ]),
    );
    editor.decorateMarkerLayer(layer, { type: "highlight", class: "word", groupHighlights: true });
    component.updateSync();
    const byRow = () =>
      new Map(
        component.decorationsToRender.highlights.map((item) => [item.screenRange.start.row, item]),
      );
    const before = byRow();
    const path = element.querySelector("svg.word path");
    assert.ok(path);
    component.setScrollTop(editor.getLineHeightInPixels() * 6);
    component.updateScrollAnimationFrame({ vertical: true, horizontal: false });
    const after = byRow();
    assert.ok(after.size > 5);
    let retained = 0,
      entered = 0;
    for (const [row, item] of after) {
      if (before.has(row)) {
        retained++;
        assert.ok(item.startRects === before.get(row).startRects, "kept geometry on row " + row);
      } else entered++;
    }
    assert.ok(retained > 0 && entered > 0, "crossed a tile boundary");
    assert.ok(element.querySelector("svg.word path") === path, "retained the path");
    const scrolled = path.getAttribute("d");
    component.updateSync();
    assert.equal(path.getAttribute("d"), scrolled);
    const row = after.keys().next().value;
    assert.ok(byRow().get(row).startRects !== after.get(row).startRects, "fresh geometry");
    markers[row].setBufferRange([
      [row, 0],
      [row, 2],
    ]);
    component.updateSync();
    assert.notEqual(path.getAttribute("d"), scrolled);
  });
});
