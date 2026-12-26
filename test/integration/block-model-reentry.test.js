const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("block cleanup model reentry", () => {
  it("keeps a same-model no-op during cleanup from cancelling the requested replacement", (t) => {
    const first = lumine.workspace.buildTextEditor();
    const second = lumine.workspace.buildTextEditor();
    let element;
    try {
      first.setText("content\n".repeat(30));
      second.setText("content\n".repeat(30));
      const previous = document.createElement("div");
      previous.style.height = "40px";
      previous.setAttribute("data-block-decoration-selected", "true");
      first.decorateMarker(first.markBufferPosition([2, 0]), { type: "block", item: previous });
      const replacement = document.createElement("div");
      replacement.style.height = "60px";
      second.decorateMarker(second.markBufferPosition([2, 0]), {
        type: "block",
        item: replacement,
      });
      element = first.getElement();
      element.style.cssText = "width: 600px; height: 300px;";
      attachToDOM(element);
      const component = element.getComponent();
      component.updateSync();
      const removeAttribute = previous.removeAttribute.bind(previous);
      let reentered = false;
      t.mock.method(previous, "removeAttribute", (name) => {
        removeAttribute(name);
        if (name === "data-block-decoration-selected" && !reentered) {
          reentered = true;
          element.setModel(first);
        }
      });

      element.setModel(second);
      component.updateSync();

      assert.equal(reentered, true);
      assert.equal(element.getModel(), second);
      assert.equal(component.blockDecorationOwner?.model, second);
      assert.equal(component.pixelPositionAfterBlocksForRow(2), 2 * component.getLineHeight() + 60);
      first.destroy();
      assert.equal(component.pixelPositionAfterBlocksForRow(2), 2 * component.getLineHeight() + 60);
    } finally {
      first.destroy();
      second.destroy();
      element?.remove();
    }
  });
});
