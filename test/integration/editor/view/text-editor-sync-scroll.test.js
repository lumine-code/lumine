const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("same-frame scroll synchronization", () => {
  const { buildComponent } = useEditorComponents();
  const build = () =>
    buildComponent({ text: ("abcdefghij".repeat(12) + "\n").repeat(100), width: 250, height: 100 });

  it("applies vertical then horizontal movement in one paint and skips a repeat", () => {
    const source = build();
    const { element } = build();
    const calls = [];
    element.onDidChangeScrollTop(() => calls.push("top"));
    element.onDidChangeScrollLeft(() => calls.push("left"));
    element.onDidLayoutVisibleLines(({ scrollTop, scrollLeft }) =>
      calls.push([scrollTop, scrollLeft]),
    );
    source.element.setScrollTop(6.5);
    source.element.setScrollLeft(45.25);
    element.syncScrollFrom(source.element, { horizontal: true });
    element.syncScrollFrom(source.element, { horizontal: true });
    assert.deepEqual(calls, ["top", "left", [6.5, 45.25]]);
  });

  it("includes a new source offset during notification without echoing clamped offsets", () => {
    const source = build();
    const { element } = buildComponent({ text: "row\n".repeat(20), width: 250, height: 100 });
    const frames = [];
    source.element.setScrollTop(1000);
    const subscription = element.onDidChangeScrollTop(() => {
      subscription.dispose();
      source.element.syncScrollFrom(element);
      assert.equal(source.element.getScrollTop(), 1000);
      source.element.setScrollTop(40);
      element.syncScrollFrom(source.element);
    });
    element.onDidLayoutVisibleLines(({ scrollTop }) => frames.push(scrollTop));
    element.syncScrollFrom(source.element);
    assert.deepEqual(frames, [40]);
  });

  it("stops when the link is aborted between axes", () => {
    const source = build();
    const { element } = build();
    const controller = new AbortController();
    const frames = [];
    element.onDidLayoutVisibleLines((frame) => frames.push(frame));
    element.onDidChangeScrollTop(() => controller.abort());
    source.element.setScrollTop(85);
    source.element.setScrollLeft(65);
    element.syncScrollFrom(source.element, { horizontal: true, signal: controller.signal });
    assert.equal(element.getScrollTop(), 85);
    assert.equal(element.getScrollLeft(), 0);
    assert.deepEqual(frames, []);
  });

  it("does not construct missing components and resumes once the view is initialized", () => {
    const { element } = build();
    const other = document.createElement("lumine-text-editor");
    element.syncScrollFrom(other);
    other.syncScrollFrom(element);
    assert.equal(other.getModelIfCreated(), undefined);
    const model = other.getModel();
    try {
      model.update({ autoHeight: false });
      model.setText("text\n".repeat(100));
      other.style.cssText = "width:250px;height:100px";
      globalThis.attachToDOM(other);
      element.setScrollTop(120);
      other.syncScrollFrom(element);
      assert.equal(other.getScrollTop(), 120);
      other.setScrollTop(40);
      element.syncScrollFrom(other);
      assert.equal(element.getScrollTop(), 40);
    } finally {
      model.destroy();
      other.remove();
    }
  });

  it("releases the link after a failed offset update", (t) => {
    const source = build();
    const { element, component } = build();
    source.element.setScrollTop(45);
    const setter = t.mock.method(component, "setScrollTop", () => {
      throw new Error("Scroll failed");
    });
    assert.throws(() => element.syncScrollFrom(source.element), /Scroll failed/);
    setter.mock.restore();
    element.syncScrollFrom(source.element);
    assert.equal(element.getScrollTop(), 45);
  });
});
