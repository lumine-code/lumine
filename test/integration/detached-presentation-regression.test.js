const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("detached presentation DOM boundaries", () => {
  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => lumine.workspace.discardEditorWindows());

  it("snaps text and gutter scrolling to the destination monitor's pixel grid", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("pixel grid\n".repeat(100));
    const extra = await lumine.workspace.detachItem(editor);
    const component = editor.getElement().getComponent();
    await conditionPromise(() => component.hasInitialMeasurements);
    t.mock.getter(window, "devicePixelRatio", () => 1);
    t.mock.getter(extra.getDOMWindow(), "devicePixelRatio", () => 2);
    t.mock.method(
      component,
      "getScrollTop",
      ((value) => () => {
        return value;
      })(0.3),
    );
    t.mock.method(
      component,
      "getScrollLeft",
      ((value) => () => {
        return value;
      })(0.3),
    );
    component.updateContentScrollTransform();
    assert.equal(component.renderedScrollTop, 0.5);
    assert.equal(component.renderedScrollLeft, 0.5);
    component.refs.gutterContainer.updateScrollTop(0.3);
    assert.equal(component.refs.gutterContainer.innerElement.style.transform, "translateY(-0.5px)");
  });

  for (const wrapped of [false, true]) {
    it(`accepts a ${wrapped ? "custom row view" : "row element"} constructed in another presentation`, async (t) => {
      const extra = await lumine.workspace.openEditorWindow({ show: false });
      const row = extra.getDocument().createElement("li");
      row.textContent = "Auxiliary row";
      const destroy = t.mock.fn();
      const list = lumine.workspace.buildSelectList({
        items: ["row"],
        renderItem: () => (wrapped ? { element: row, destroy } : row),
      });
      try {
        const element = list.getElement();
        assert.equal(element.querySelector("li"), row);
        assert.ok(element.textContent.includes("Auxiliary row"));
      } finally {
        await list.destroy();
      }
      if (wrapped) assert.equal(destroy.mock.callCount(), 1);
    });
  }

  it("restores the local editor after a custom auxiliary modal closes", async (t) => {
    const editor = await lumine.workspace.open();
    const extra = await lumine.workspace.detachItem(editor);
    const document = extra.getDocument();
    editor.getElement().focus();
    const input = document.createElement("input");
    const panel = extra.addModalPanel({
      item: input,
      visible: false,
      autoFocus: input,
      restoreFocus: true,
    });
    try {
      panel.show();
      assert.equal(document.activeElement, input);
      panel.hide();
      assert.equal(editor.getElement().contains(document.activeElement), true);
      t.mock.method(
        lumine.workspace,
        "getFocusedWindow",
        ((value) => () => {
          return value;
        })(extra),
      );
      assert.equal(lumine.workspace.getFocusedTextEditor(), editor);
    } finally {
      panel.destroy();
    }
  });
});
