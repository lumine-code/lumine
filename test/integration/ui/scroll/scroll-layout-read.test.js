const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Scroll layout reads", () => {
  let editor, element, component;
  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    editor.setText("short row\n".repeat(100));
    element = editor.element;
    element.style.cssText = "width:800px;height:200px";
    globalThis.attachToDOM(element);
    element.setUpdatedSynchronously(true);
    component = element.component;
    component.updateSync();
  });
  afterEach(() => {
    editor.destroy();
    element.remove();
  });

  it("does not read visibility to measure an empty block-decoration queue", (t) => {
    assert.equal(component.blockDecorationsToMeasure.size, 0);
    assert.ok(!component.remeasureAllBlockDecorations);
    const visible = t.mock.method(component, "isVisible");
    component.setScrollTop(100);
    component.updateSync();
    assert.equal(visible.mock.callCount(), 0);
  });

  it("does not measure horizontal window bounds when every line is already fully rendered", (t) => {
    t.mock.method(component, "canScrollHorizontally", () => true);
    const measure = t.mock.method(component.refs.lineTiles, "getBoundingClientRect");
    assert.equal(component.horizontalWindowMissesViewport(), false);
    assert.equal(measure.mock.callCount(), 0);
  });
});
