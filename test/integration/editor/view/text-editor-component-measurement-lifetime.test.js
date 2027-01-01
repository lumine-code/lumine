const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");

describe("longest-line measurement lifetime", () => {
  it("keeps only an unchanged offscreen width probe while typing in one viewport", (t) => {
    const line = { id: 1, tags: Array(80).fill(1), lineText: "x".repeat(80) };
    const layer = { cachedScreenLines: new Map([[20, line]]) };
    const view = Object.assign(Object.create(TextEditorComponent.prototype), {
      focused: true,
      cursorsBlinking: false,
      props: { model: { displayLayer: layer } },
      extraRenderedScreenLines: new Map(),
      extraLineDecorations: new Map(),
      linesToMeasure: new Map([[20, line]]),
      longestLineToMeasure: line,
      getRenderedStartRow: () => 500,
      getRenderedEndRow: () => 620,
      queryExtraLineDecorations: t.mock.fn(() => ({ lineDecoration: "first" })),
    });
    const mount = () => {
      view.linesToMeasure.set(20, line);
      view.longestLineToMeasure = line;
      view.queryExtraScreenLinesToRender();
      assert.ok(view.extraRenderedScreenLines.get(20) === line);
      view.linesToMeasure.clear();
      view.longestLineToMeasure = null;
    };
    mount();
    view.queryExtraLineDecorations.mock.mockImplementation(() => ({ lineDecoration: "later" }));
    view.queryExtraScreenLinesToRender();
    assert.ok(view.extraRenderedScreenLines.get(20) === line, "lost reusable width probe");
    assert.equal(view.extraLineDecorations.get(20)?.lineDecoration, "later");
    for (const option of ["blur", "blink", "wheel", "visible", "move", "reset", "replacement"]) {
      mount();
      if (option === "blur") view.focused = false;
      if (option === "blink") view.cursorsBlinking = true;
      if (option === "wheel") view.nativeScroll = { active: true };
      if (option === "move") view.getRenderedStartRow = () => 512;
      if (option === "visible") view.getRenderedStartRow = () => 15;
      if (option === "reset") layer.cachedScreenLines.clear();
      if (option === "replacement") layer.cachedScreenLines.set(20, { ...line, id: 9 });
      view.queryExtraScreenLinesToRender();
      assert.equal(view.extraRenderedScreenLines.size, 0, option);
      assert.equal(view.extraLineDecorations.size, 0, option);
      view.focused = true;
      view.nativeScroll = null;
      view.cursorsBlinking = false;
      view.getRenderedStartRow = () => 500;
      layer.cachedScreenLines.set(20, line);
    }
    mount();
    const other = { ...line, id: 2 };
    layer.cachedScreenLines.set(30, other);
    view.linesToMeasure.set(30, other);
    view.longestLineToMeasure = other;
    view.queryExtraScreenLinesToRender();
    assert.deepEqual([...view.extraRenderedScreenLines.keys()], [30]);
    view.linesToMeasure.clear();
    view.longestLineToMeasure = null;
    view.queryExtraScreenLinesToRender();
    assert.deepEqual([...view.extraRenderedScreenLines.keys()], [30]);
  });

  function componentFor(line) {
    const component = Object.create(TextEditorComponent.prototype);
    component.longestLineToMeasure = line;
    component.previousLongestLine = line;
    component.lineComponentsByScreenLineId = new Map();
    component.measurements = { longestLineWidth: 120 };
    component.window = { devicePixelRatio: 1 };
    component.getBaseCharacterWidth = () => 8;
    component.requestLineToMeasure = mock.fn();
    component.props = {
      model: {
        getApproximateLongestScreenRow: () => 0,
        lineLengthForScreenRow: () => 10,
        displayLayer: { requiresScreenLineWindow: () => false },
        screenLineForScreenRow: () => line,
      },
    };
    return component;
  }

  for (const retired of [undefined, { element: document.createElement("div") }]) {
    it(`retires a queued ${retired ? "emptied" : "unmounted"} line and retries after a fresh render`, (t) => {
      const line = { id: "retired-line", startPixelColumn: 10 };
      const component = componentFor(line);
      if (retired) component.lineComponentsByScreenLineId.set(line.id, retired);
      assert.doesNotThrow(() => component.measureLongestLineWidth());
      assert.equal(component.measurements.longestLineWidth, 120);
      assert.equal(component.longestLineToMeasure, null);

      component.queryLongestLine();
      assert.deepEqual(globalThis.callArgs(component.requestLineToMeasure), [[0, line]]);
      const element = document.createElement("div");
      element.appendChild(document.createElement("span"));
      t.mock.method(
        element.firstChild,
        "getBoundingClientRect",
        (
          (result) => () =>
            result
        )({ width: 100 }),
      );
      component.lineComponentsByScreenLineId.set(line.id, { element });
      component.measureLongestLineWidth();
      assert.equal(component.measurements.longestLineWidth, 180);
      assert.equal(component.longestLineToMeasure, null);
    });
  }

  it("does not clear a newer measurement queued during a DOM read", (t) => {
    const line = { id: "current" },
      next = { id: "next" };
    const component = componentFor(line);
    const element = document.createElement("div");
    element.appendChild(document.createElement("span"));
    t.mock.method(element.firstChild, "getBoundingClientRect", () => {
      component.longestLineToMeasure = next;
      return { width: 160 };
    });
    component.lineComponentsByScreenLineId.set(line.id, { element });
    component.measureLongestLineWidth();
    assert.equal(component.longestLineToMeasure, next);
  });
});
