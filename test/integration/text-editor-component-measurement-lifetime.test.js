const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../src/text-editor-component");

describe("longest-line measurement lifetime", () => {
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
      assert.deepEqual(
        component.requestLineToMeasure.mock.calls.map((call) => call.arguments),
        [[0, line]],
      );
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
