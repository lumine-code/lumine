const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents, assertPixels } = require("../../../helpers/editor-component");

describe("grouped single-row highlights", () => {
  const { buildComponent } = useEditorComponents();

  it("keeps a group through a moving selection and repaints a moved or retired member", (t) => {
    const { editor, element, component } = buildComponent({
      text: "a😀 one שלום two\nsecond line\nmore",
      width: 450,
      height: 150,
    });
    const layer = editor.addMarkerLayer();
    const marker = layer.markBufferRange([
      [0, 1],
      [0, 10],
    ]);
    layer.markBufferRange([
      [0, 12],
      [0, 15],
    ]);
    editor.decorateMarkerLayer(layer, {
      type: "highlight",
      class: "matched",
      groupHighlights: true,
    });
    editor.setSelectedBufferRange([
      [1, 0],
      [1, 1],
    ]);
    component.updateSync();
    const path = element.querySelector("svg.matched path");
    const original = path.getAttribute("d");
    const groups = t.mock.method(component.highlightsComponent, "updateGroups");
    editor.setSelectedBufferRange([
      [1, 0],
      [1, 6],
    ]);
    component.updateSync();
    assert.equal(editor.getSelectedText(), "second");
    assert.equal(groups.mock.callCount(), 0);
    assert.equal(path.getAttribute("d"), original);
    marker.setBufferRange([
      [0, 3],
      [0, 6],
    ]);
    component.updateSync();
    const moved = path.getAttribute("d");
    assert.notEqual(moved, original);
    marker.destroy();
    component.updateSync();
    assert.notEqual(path.getAttribute("d"), moved);
    layer.destroy();
    component.updateSync();
    assert.equal(path.isConnected, false);
  });

  it("measures coincident ranges once per pass and refreshes after a style change", (t) => {
    const { editor, element, component } = buildComponent({
      text: "abc xyz אבג def ghi\nMore words on the next line.",
      width: 520,
      height: 160,
    });
    const marks = [];
    for (let i = 0; i < 48; i++) {
      const marker = editor.markBufferRange(
        [
          [0, 1],
          [0, 9],
        ],
        { reversed: i % 2 === 1 },
      );
      editor.decorateMarker(marker, {
        type: "highlight",
        class: "echo-" + i,
        groupHighlights: i % 3 === 0,
      });
      marks.push(marker);
    }
    component.updateSync();
    const line = component.lineComponentForRow(0).element;
    const regions = () =>
      component.decorationsToRender.highlights.filter((item) =>
        item.className?.startsWith("echo-"),
      );
    const rangePrototype = element.ownerDocument.defaultView.Range.prototype;
    const measure = t.mock.method(rangePrototype, "getClientRects");
    const read = () => {
      measure.mock.resetCalls();
      component.updateSync();
      const entries = regions();
      assert.equal(entries.length, 48);
      for (const entry of entries) assert.deepEqual(entry.startRects, entries[0].startRects);
      const calls = measure.mock.calls.filter((call) => line.contains(call.this.startContainer));
      assert.ok(
        calls.length > 0 && calls.length < 5,
        "one set of runs per line, got " + calls.length,
      );
      return entries[0].startRects;
    };
    const first = read();
    line.style.letterSpacing = "3px";
    const second = read();
    assert.notDeepEqual(first, second);
    marks[17].setBufferRange([
      [0, 2],
      [0, 4],
    ]);
    component.updateSync();
    const changed = regions().find((item) => item.className === "echo-17");
    assert.notDeepEqual(changed.startRects, second);
    assert.equal(element.querySelectorAll("div.echo-17.highlight").length, 1);
    editor.insertText("z");
    component.updateSync();
    assert.equal(regions().length, 48);
  });

  it("leaves stable horizontal runs alone without skipping class changes, movement or flashes", (t) => {
    const { editor, element, component } = buildComponent({
      text: "a😀 one שלום two\nsecond line\nmore",
      width: 450,
      height: 150,
    });
    const marker = editor.markBufferRange([
      [0, 1],
      [0, 10],
    ]);
    const mark = editor.decorateMarker(marker, { type: "highlight", class: "marked" });
    component.updateSync();
    const layer = component.highlightsComponent;
    const item = Array.from(layer.highlightComponentsByKey.values()).find(
      (candidate) => candidate.props.className === "marked",
    );
    assert.ok(item);
    const visits = t.mock.method(item, "update");
    const original = element.querySelector("div.marked.highlight");
    component.updateSync();
    component.updateSync();
    assert.equal(visits.mock.callCount(), 0, "stable measurements need no new region props");
    mark.flash("lit", 10000);
    component.updateSync();
    assert.ok(original.classList.contains("lit"));
    component.updateSync();
    assert.ok(original.classList.contains("lit"));
    marker.setBufferRange([
      [0, 1],
      [1, 2],
    ]);
    component.updateSync();
    assert.ok(!original.classList.contains("lit"));
    assert.ok(original.children.length >= 2);
    mark.setProperties({ type: "highlight", class: "new-mark" });
    component.updateSync();
    assert.ok(original.classList.contains("new-mark"));
    marker.destroy();
    component.updateSync();
    assert.equal(original.isConnected, false);
  });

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
