const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("scroll anchor handles", () => {
  const { buildComponent } = useEditorComponents();
  function build() {
    const view = buildComponent({ text: "abc\n".repeat(100), height: 100, width: 200 });
    view.component.updateSync();
    return view;
  }

  it("releases only the owning handle when the same snapshot is reused", () => {
    const { component, element } = build();
    const anchor = element.captureScrollAnchor({ anchorTop: true });
    const first = element.holdScrollAnchor(anchor);
    const second = element.holdScrollAnchor(anchor);
    assert.equal(first.restore(), false);
    first.dispose();
    assert.ok(second.isActive());
    assert.ok(element.restoreLayoutScrollAnchor());
    component.updateSync();
    assert.ok(second.restore());
    component.pendingReflowScrollAnchor = component.settlingScrollAnchor;
    second.dispose();
    second.dispose();
    assert.equal(second.isActive(), false);
    assert.equal(element.restoreLayoutScrollAnchor(), false);
    assert.equal(component.pendingReflowScrollAnchor, null);
    assert.equal(component.settlingScrollAnchor, null);
    assert.equal(component.pendingScrollAnchor, null);
  });

  it("tracks the supplied row and respects a later manual scroll", () => {
    const { component, element } = build();
    const snapshot = { type: "row", bufferPosition: [10, 0], offset: -3 };
    const handle = element.holdScrollAnchor(snapshot);
    snapshot.bufferPosition[0] = 0;
    component.updateSync();
    assert.equal(element.getScrollTop(), element.pixelPositionBeforeBlocksForScreenRow(10) + 3);
    element.setScrollTop(1);
    assert.equal(handle.restore(), false);
    handle.dispose();
    component.updateSync();
    assert.equal(element.getScrollTop(), 1);
  });

  it("keeps a bottom anchor when a new request is invalid", () => {
    const { component, element } = build();
    const handle = element.holdScrollAnchor({ type: "bottom", bottomOffset: 4 });
    assert.throws(() => element.holdScrollAnchor({ type: "row", offset: NaN }), TypeError);
    assert.ok(handle.isActive());
    component.updateSync();
    assert.equal(element.getScrollTop(), element.getMaxScrollTop() - 4);
    handle.dispose();
  });
});
