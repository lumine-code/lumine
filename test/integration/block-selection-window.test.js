const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer, TextEditor } = require("lumine");

describe("Block selection on a horizontally windowed row", () => {
  it("uses the complete row end even when only the beginning is painted", () => {
    const length = 30000;
    const editor = new TextEditor({
      buffer: new TextBuffer(`${"x".repeat(length)}\nnext`),
      autoHeight: false,
      softWrapped: false,
      unwrappedLineLengthLimit: Infinity,
    });
    try {
      const element = editor.getElement();
      element.style.cssText = "width: 600px; height: 300px;";
      attachToDOM(element);
      const component = element.getComponent();
      const item = document.createElement("div");
      item.style.height = "10px";
      editor.decorateMarker(editor.markBufferPosition([0, length]), {
        type: "block",
        position: "after",
        item,
      });

      editor.setSelectedBufferRange(
        [
          [0, 0],
          [0, length - 1],
        ],
        { autoscroll: false },
      );
      component.updateSync();
      assert.ok(component.renderedScreenLineForRow(0).lineText.length < length - 1);
      assert.equal(item.hasAttribute("data-block-decoration-selected"), false);

      editor.setSelectedBufferRange(
        [
          [0, length - 1],
          [1, 0],
        ],
        { autoscroll: false },
      );
      component.updateSync();
      assert.equal(item.hasAttribute("data-block-decoration-selected"), true);
    } finally {
      editor.destroy();
    }
  });
});
