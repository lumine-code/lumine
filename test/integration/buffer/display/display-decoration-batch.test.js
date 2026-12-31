const { describe, afterEach, mock, it } = require("node:test");
afterEach(() => mock.restoreAll());
const assert = require("node:assert/strict");
const mockResults = require("../../../../spec/helpers/mock-results");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");

describe("Decoration screen-range batches", () => {
  let editor;
  let component;
  let buffer;

  afterEach(() => {
    component?.element.remove();
    editor?.destroy();
    if (buffer && !buffer.isDestroyed()) buffer.destroy();
  });

  function build(markers = 80, text = "alpha beta/gamma delta ".repeat(100)) {
    buffer = new TextBuffer({ text });
    editor = new TextEditor({ buffer, unwrappedLineLengthLimit: 50 });
    const layer = editor.addMarkerLayer();
    const result = [];
    for (let index = 0; index < markers; index++) {
      const start = index * 3 + 1;
      const marker = layer.markBufferRange([
        [0, start],
        [0, start + 2],
      ]);
      editor.decorateMarker(marker, { type: "highlight", class: "batch-spec" });
      result.push(marker);
    }
    component = new TextEditorComponent({ model: editor, updatedSynchronously: false });
    component.element.style.width = "800px";
    component.element.style.height = "600px";
    attachToDOM(component.element);
    component.updateSync();
    mock.method(component, "getRenderedStartRow", () => 0);
    mock.method(component, "getRenderedEndRow", () => editor.getScreenLineCount());
    return result;
  }

  function captureRanges(callback) {
    const ranges = new Map();
    mock.method(component, "addDecorationToRender", (_type, _decoration, marker, range) => {
      ranges.set(marker, range);
      callback?.(marker, range);
    });
    component.queryDecorationsToRender();
    return ranges;
  }

  function textMarkers(setup) {
    build(0, "abcdefghij\n".repeat(90));
    setup?.();
    const layer = editor.addMarkerLayer();
    const style = { type: "text", class: "word" };
    const decoration = editor.decorateMarkerLayer(layer, style);
    const markers = Array.from({ length: 60 }, (_, row) =>
      layer.markBufferRange([
        [row, 1],
        [row, 4],
      ]),
    );
    const project = () => {
      component.queryDecorationsToRender();
      return component.decorationsToRender.text;
    };
    return { markers, decoration, style, layer, project };
  }

  it("projects touching tokens, gaps and anchors exactly like unordered layers", () => {
    build(0, "abcdefghij\nabcdefghij");
    const style = { color: "red" };
    const tokens = [
      [0, 0, 2, { class: "a", cursorAnchor: "end" }],
      [0, 2, 4, { class: "b", cursorAnchor: "start", style }],
      [0, 6, 8, { class: "c" }],
      [1, 0, 3, { class: "d" }],
    ];
    function project(entries) {
      const layers = entries.map(([row, start, end, properties]) => {
        const layer = editor.addMarkerLayer();
        const marker = layer.markBufferRange([
          [row, start],
          [row, end],
        ]);
        editor.decorateMarker(marker, { type: "text", ...properties });
        return layer;
      });
      component.queryDecorationsToRender();
      const result = component.decorationsToRender.text;
      for (const layer of layers) layer.destroy();
      return result;
    }
    const ordered = project(tokens);
    assert.deepEqual(
      ordered[0].map((item) => item.column),
      [0, 2, 4, 6, 8],
    );
    assert.equal(ordered[0][1].cursorAnchor, "end");
    assert.deepEqual(ordered, project(tokens.toReversed()));
    style.color = "blue";
    assert.equal(ordered[0][1].style.color, "red");
    const overlap = project([...tokens, [0, 1, 3, { class: "warning" }]]);
    assert.equal(overlap[0][1].className, "a warning");
    assert.equal(overlap[0][2].className, "warning b");
  });

  it("reuses fixed hints while still projecting mixed diagnostic and gutter markers", (t) => {
    let diagnostic;
    const text = { type: "text", class: "warning" };
    const number = { type: "line-number", class: "dot" };
    const { markers, decoration, project } = textMarkers(() => {
      const layer = editor.addMarkerLayer();
      editor.decorateMarkerLayer(layer, text);
      editor.decorateMarkerLayer(layer, number);
      diagnostic = layer.markBufferRange([
        [65, 1],
        [65, 3],
      ]);
    });
    const hint = { type: "text", class: "hint", style: Object.freeze({ color: "red" }) };
    decoration.setPropertiesForMarker(markers[4], hint);
    const first = project();
    assert.equal(first[65][0].className, "warning");
    assert.equal(first[4][0].style.color, "red");
    const read = t.mock.method(markers[5], "getScreenRange");
    number.class = "changed";
    assert.ok(project() === first);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(component.decorationsToRender.lineNumbers.get("line-number")[65], "changed");
    text.class = "error";
    const second = project();
    assert.equal(second[65][0].className, "error");
    assert.ok(project() === second);
    diagnostic.setBufferRange([
      [66, 2],
      [66, 4],
    ]);
    const moved = project();
    assert.equal(moved[65], undefined);
    assert.equal(moved[66][0].column, 2);
    assert.equal(moved[66][0].className, "error");
    diagnostic.destroy();
    assert.equal(project()[66], undefined);
  });

  it("rechecks a changed style object, mutable values and frozen getters", () => {
    const { markers, decoration, project } = textMarkers();
    const set = (style) =>
      decoration.setPropertiesForMarker(markers[8], { type: "text", class: "hint", style });
    set(Object.freeze({ color: "red" }));
    const fixed = project();
    assert.ok(project() === fixed);
    set(Object.freeze({ color: "blue" }));
    assert.equal(project()[8][0].style.color, "blue");
    const style = { color: "lime" };
    set(style);
    assert.equal(project()[8][0].style.color, "lime");
    style.color = "purple";
    assert.equal(project()[8][0].style.color, "purple");
    set(
      Object.freeze({
        get color() {
          return style.color;
        },
      }),
    );
    assert.equal(project()[8][0].style.color, "purple");
    style.color = "olive";
    assert.equal(project()[8][0].style.color, "olive");
  });

  it("reuses stable text classes during selection and reprojects moved or restyled words", (t) => {
    const { markers, decoration, style, layer, project } = textMarkers();
    const initial = project();
    const read = t.mock.method(markers[1], "getScreenRange");
    editor.setSelectedBufferRange(
      [
        [0, 3],
        [42, 4],
      ],
      { reversed: true, autoscroll: false },
    );
    const drag = project();
    assert.ok(drag === initial);
    assert.equal(read.mock.callCount(), 0);
    assert.ok(component.decorationsToMeasure.highlights.some((d) => d.className === "selection"));
    markers[1].setBufferRange([
      [1, 2],
      [1, 5],
    ]);
    assert.equal(project()[1][0].column, 2);
    style.class = "renamed";
    assert.equal(project()[1][0].className, "renamed");
    decoration.setPropertiesForMarker(markers[2], { type: "text", class: "special" });
    assert.equal(project()[2][0].className, "special");
    markers[1].destroy();
    layer.markBufferRange([
      [1, 4],
      [1, 6],
    ]);
    assert.equal(project()[1][0].column, 4);
    layer.clear();
    assert.deepEqual(project(), []);
  });

  it("checks fresh geometry, styles, anchors and observation before reusing text classes", (t) => {
    const { markers, decoration, project } = textMarkers();
    const original = project();
    editor.displayLayer.reset({ softWrapColumn: 5 });
    const wrapped = project();
    assert.ok(wrapped !== original);
    assert.equal(wrapped[2][0].className, "word");
    const rows = component.getRenderedEndRow();
    component.getRenderedEndRow.mock.mockImplementation(() => rows - 10);
    assert.ok(project() !== wrapped);
    const sub = markers[1].onDidChange(() => {});
    const read = t.mock.method(markers[1], "getScreenRange");
    project();
    project();
    assert.ok(read.mock.callCount() >= 2);
    sub.dispose();
    decoration.setPropertiesForMarker(markers[0], {
      type: "text",
      class: "anchored",
      style: { color: "red" },
      cursorAnchor: "end",
    });
    const first = project();
    assert.equal(first[0][0].style.color, "red");
    assert.equal(first[0][1].cursorAnchor, "end");
    assert.ok(project() !== first);
  });

  it("does not reindex the first frame of each edit or reuse a previous buffer revision", () => {
    const { project } = textMarkers();
    const first = project();
    assert.ok(project() === first);
    buffer.insert([0, 0], "xy");
    const changed = project();
    assert.ok(changed !== first);
    assert.equal(changed[0][0].column, 3);
    const warm = project();
    assert.deepEqual(warm, changed);
    assert.ok(warm !== changed);
    assert.ok(project() === warm);
    buffer.undo();
    assert.deepEqual(project(), first);
  });

  it("keeps unchanged token rows while typing through an overlay and changing split hints", () => {
    const { markers, project } = textMarkers();
    const hints = editor.addMarkerLayer();
    const style = { "--hint": "first" };
    const hint = hints.markBufferRange([
      [4, 4],
      [4, 5],
    ]);
    editor.decorateMarker(hint, { type: "text", class: "hint", style });
    const popup = editor.addMarkerLayer().markBufferPosition([0, 3]);
    editor.decorateMarker(popup, { type: "overlay", item: document.createElement("div") });
    const before = project();
    buffer.insert([0, 0], "xy");
    const typed = project();
    assert.ok(typed !== before && typed[0] !== before[0], "reproject the edited word");
    assert.equal(typed[0][0].column, 3);
    assert.ok(typed[4] === before[4], "retain the adjacent hint");
    assert.ok(typed[20] === before[20], "retain distant tokens");
    assert.deepEqual(
      typed[4].map((entry) => entry.column),
      [1, 4, 5],
    );
    assert.equal(component.decorationsToRender.overlays[0].screenPosition.column, 5);
    style["--hint"] = "second";
    const changed = project();
    assert.equal(changed[4][1].style["--hint"], "second");
    assert.equal(before[4][1].style["--hint"], "first");
    hint.setBufferRange([
      [4, 6],
      [4, 8],
    ]);
    const moved = project();
    assert.deepEqual(
      moved[4].map((entry) => entry.column),
      [1, 4, 6, 8],
    );
    hint.destroy();
    const removed = project();
    assert.deepEqual(
      removed[4].map((entry) => entry.column),
      [1, 4],
    );
    assert.equal(moved[4].length, 4);
    markers[4].destroy();
    assert.equal(project()[4], undefined);
    buffer.undo();
    assert.deepEqual(project()[0], before[0]);
  });

  it("uses a move from an earlier cursor callback in the same selection frame", (t) => {
    const { markers, project } = textMarkers();
    const initial = project();
    assert.ok(project() === initial);
    const original = component.addDecorationToRender.bind(component);
    let updated = false;
    t.mock.method(component, "addDecorationToRender", (type, ...args) => {
      if (!updated && type === "cursor") {
        updated = true;
        markers[7].setBufferRange([
          [7, 3],
          [7, 6],
        ]);
      }
      return original(type, ...args);
    });
    const fresh = project();
    assert.ok(updated);
    assert.equal(fresh[7][0].column, 3);
    assert.equal(fresh[7][1].column, 6);
  });

  it("uses the current line numbers for simple tokens and fully maps exceptional endpoints", (t) => {
    const source = ["alpha beta", "    indent", "a\tb", "x😀 e\u0301", "abcde ".repeat(20)];
    build(0, [...source, ...Array(48).fill("value = 1")].join("\n"));
    const layer = editor.addMarkerLayer();
    const decorations = new Map();
    const mark = (row, left, right) => {
      const marker = layer.markBufferRange([
        [row, left],
        [row, right],
      ]);
      decorations.set(marker, [{ type: "text", class: "token" }]);
      return marker;
    };
    for (let i = 5; i < 53; i++) mark(i, 0, 5);
    mark(1, 1, 2);
    mark(2, 0, 2);
    mark(3, 2, 5);
    mark(4, 66, 72);
    const display = editor.displayLayer;
    const translate = t.mock.method(display, "translateBufferPositions");
    const verify = () => {
      const ranges = component.getUnobservedDecorationScreenRanges(decorations).ranges;
      for (const [marker, entry] of ranges) assert.deepEqual(entry.range, marker.getScreenRange());
    };
    component.queryLineNumbersToRender();
    verify();
    assert.equal(translate.mock.callCount(), 1);
    assert.equal(translate.mock.calls[0].arguments[0].length, 8);
    // A previous line-number pass must not supply offsets after a reflow.
    display.reset({ softWrapColumn: 14 });
    display.populateSpatialIndexIfNeeded(Infinity, Infinity);
    verify();
    assert.equal(translate.mock.calls.at(-1).arguments[0].length, decorations.size * 2);
    // The full mapper is still required until the new screen lines exist.
    component.derivedDimensionsCache = {};
    component.queryScreenLinesToRender();
    component.queryLineNumbersToRender();
    verify();
    assert.equal(translate.mock.calls.at(-1).arguments[0].length, 8);
    const first = editor.screenPositionForBufferPosition([4, 0]).row;
    const boundary = display.lineLengthForScreenRow(first);
    mark(4, boundary - 1, boundary);
    mark(4, 0, 3);
    verify();
    assert.equal(translate.mock.calls.at(-1).arguments[0].length, 10);
    editor.foldBufferRange([
      [4, 2],
      [8, 1],
    ]);
    component.queryLineNumbersToRender();
    verify();
    assert.equal(translate.mock.calls.at(-1).arguments[0].length, decorations.size * 2);
  });

  it("invalidates the row mapping when a decoration callback edits above the viewport", (t) => {
    build(0, ["abcde ".repeat(17), ...Array(55).fill("word = 42")].join("\n"));
    const layer = editor.addMarkerLayer();
    const markers = Array.from({ length: 50 }, (_, index) =>
      layer.markBufferRange([
        [index + 1, 0],
        [index + 1, 4],
      ]),
    );
    editor.decorateMarkerLayer(layer, { type: "text", class: "variable" });
    component.queryLineNumbersToRender();
    const translate = t.mock.method(editor.displayLayer, "translateBufferPositions");
    let changed = false;
    const actual = captureRanges((marker) => {
      if (marker === markers[0] && !changed) {
        changed = true;
        buffer.insert([0, 0], "prefix\n");
      }
    });
    assert.ok(changed);
    for (const marker of markers.slice(1))
      assert.deepEqual(actual.get(marker), marker.getScreenRange());
    assert.equal(translate.mock.callCount(), 0);
  });

  it("paints the same word and caret on the first layout after wrapping above it and undo", () => {
    build(0, ["abcde ".repeat(17), ...Array(40).fill("    value = 42")].join("\n"));
    const layer = editor.addMarkerLayer();
    editor.decorateMarkerLayer(layer, { type: "text", class: "projected-word" });
    for (let row = 1; row <= 40; row++) {
      layer.markBufferRange([
        [row, 4],
        [row, 9],
      ]);
    }
    editor.setCursorBufferPosition([3, 9]);
    buffer.clearUndoStack();
    const check = () => {
      component.updateSync();
      const { row } = editor.getCursorScreenPosition();
      const line = component.lineComponentForRow(row).element;
      assert.equal(line.querySelector(".projected-word")?.textContent, "value");
      const caret = component.element.querySelector(".cursor").getBoundingClientRect();
      const gutter = component.element.querySelector(`.line-number[data-screen-row="${row}"]`);
      const top = line.getBoundingClientRect().top;
      assert.ok(caret.height > 0 && Math.abs(caret.top - top) <= 1, "caret follows text");
      assert.ok(Math.abs(gutter.getBoundingClientRect().top - top) <= 1, "gutter follows text");
      return row;
    };
    const original = check();
    buffer.insert([0, 0], "prefix ".repeat(10));
    assert.ok(check() > original);
    editor.undo();
    assert.equal(check(), original);
  });

  it("batches uncached decorations while retaining observed marker getters", (t) => {
    const markers = build();
    const observed = markers.slice(0, 4);
    for (const marker of observed) marker.onDidChange(() => {});
    const expected = new Map(markers.map((marker) => [marker, marker.getScreenRange()]));
    const observedReads = observed.map((marker) => t.mock.method(marker, "getScreenRange"));
    const batch = t.mock.method(editor.displayLayer, "translateBufferPositions");
    const ranges = captureRanges();
    assert.equal(batch.mock.callCount(), 1);
    assert.equal(
      batch.mock.calls.at(-1).arguments[0].length,
      (markers.length - observed.length) * 2,
    );
    for (const read of observedReads) assert.notEqual(read.mock.callCount(), 0);
    for (const marker of markers) assert.deepEqual(ranges.get(marker), expected.get(marker));
  });

  it("keeps small decoration sets on their existing getters", (t) => {
    const markers = build(16);
    const reads = t.mock.method(markers[0], "getScreenRange");
    const batch = t.mock.method(editor.displayLayer, "translateBufferPositions");
    captureRanges();
    assert.equal(batch.mock.callCount(), 0);
    assert.notEqual(reads.mock.callCount(), 0);
  });

  it("retains cached-only reads without building a position batch", (t) => {
    const markers = build();
    for (const marker of markers) marker.onDidChange(() => {});
    const batch = t.mock.method(editor.displayLayer, "translateBufferPositions");
    const rangeReads = t.mock.method(markers[0].bufferMarker, "getRange");
    const ranges = captureRanges();
    assert.equal(batch.mock.callCount(), 0);
    assert.equal(rangeReads.mock.callCount(), 0);
    for (const marker of markers) assert.deepEqual(ranges.get(marker), marker.getScreenRange());
  });

  it("does not batch identity geometry or custom width callbacks", (t) => {
    build();
    const batch = t.mock.method(editor.displayLayer, "translateBufferPositions");
    editor.displayLayer.reset({ softWrapColumn: Infinity });
    captureRanges();
    assert.equal(batch.mock.callCount(), 0);
    editor.displayLayer.reset({ softWrapColumn: 50, ratioForCharacter: () => 1 });
    component.queryDecorationsToRender();
    assert.equal(batch.mock.callCount(), 0);
  });

  it("re-reads a marker moved reentrantly after the batch was prepared", (t) => {
    const markers = build();
    const first = markers[0];
    const changed = markers[1];
    let moved = false;
    const batch = t.mock.method(editor.displayLayer, "translateBufferPositions");
    const ranges = captureRanges((marker) => {
      if (marker === first && !moved) {
        moved = true;
        changed.setBufferRange([
          [0, 1000],
          [0, 1002],
        ]);
      }
    });
    assert.equal(batch.mock.callCount(), 1);
    assert.equal(moved, true);
    assert.deepEqual(ranges.get(changed), changed.getScreenRange());
  });

  it("re-reads later ranges after a reentrant layout change", () => {
    const markers = build();
    let changed = false;
    const ranges = captureRanges((marker) => {
      if (marker === markers[0] && !changed) {
        changed = true;
        editor.displayLayer.reset({ softWrapColumn: 25 });
      }
    });
    assert.equal(changed, true);
    for (const marker of markers.slice(1)) {
      assert.deepEqual(ranges.get(marker), marker.getScreenRange());
    }
  });

  it("does not bless stale marker points when cold CJK layout reenters a marker move", (t) => {
    buffer = new TextBuffer({ text: "a".repeat(100) + "\n我" + "a".repeat(100) });
    editor = new TextEditor({ buffer, unwrappedLineLengthLimit: 5 });
    component = new TextEditorComponent({ model: editor, updatedSynchronously: false });
    const markers = [];
    const decorations = new Map();
    for (let index = 0; index < 40; index++) {
      const marker = editor.markBufferRange([
        [1, index + 1],
        [1, index + 2],
      ]);
      markers.push(marker);
      decorations.set(marker, [{ type: "highlight", class: "cold-cjk-spec" }]);
    }
    editor.displayLayer.reset({ softWrapColumn: 5 });
    editor.displayLayer.populateSpatialIndexIfNeeded(1, Infinity);
    const changed = markers[1];
    const originalWidth = editor.getDoubleWidthCharWidth.bind(editor);
    let moved = false;
    t.mock.method(editor, "getDoubleWidthCharWidth", () => {
      if (!moved) {
        moved = true;
        changed.setBufferRange([
          [1, 70],
          [1, 72],
        ]);
      }
      return originalWidth();
    });
    t.mock.method(
      editor.decorationManager,
      "decorationPropertiesByMarkerForScreenRowRange",
      mockResults.returns(decorations),
    );
    const ranges = captureRanges();
    assert.equal(moved, true);
    assert.deepEqual(ranges.get(changed), changed.getScreenRange());
  });

  it("respects direct atomic-soft-tab toggles used by column selection", (t) => {
    const markers = build(80, "    " + "alpha beta/gamma delta ".repeat(100));
    const changed = markers[1];
    changed.setBufferRange([
      [0, 1],
      [0, 2],
    ]);
    const decorations = new Map(
      markers.map((marker) => [marker, [{ type: "highlight", class: "atomic-spec" }]]),
    );
    t.mock.method(
      editor.decorationManager,
      "decorationPropertiesByMarkerForScreenRowRange",
      mockResults.returns(decorations),
    );
    let toggled = false;
    const ranges = captureRanges((marker) => {
      if (marker === markers[0] && !toggled) {
        toggled = true;
        editor.displayLayer.atomicSoftTabs = false;
      }
    });
    assert.equal(toggled, true);
    assert.deepEqual(ranges.get(changed).serialize(), [
      [0, 1],
      [0, 2],
    ]);
    assert.deepEqual(ranges.get(changed), changed.getScreenRange());
  });
});
