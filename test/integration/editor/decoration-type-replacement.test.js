const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("decoration type replacement", () => {
  let editor;

  afterEach(() => editor?.destroy());

  it("removes an overlay from the registry when replacement properties omit its type", () => {
    editor = lumine.workspace.buildTextEditor();
    const item = document.createElement("div");
    const marker = editor.markBufferPosition([0, 0]);
    const decoration = editor.decorateMarker(marker, { type: ["overlay", "line"], item });
    assert.ok(editor.getOverlayDecorations().includes(decoration));

    decoration.setProperties({ class: "no-decoration-type" });
    assert.equal(decoration.isType("overlay"), false);
    assert.ok(!editor.getOverlayDecorations().includes(decoration));

    decoration.setProperties({ type: "overlay", item });
    assert.ok(editor.getOverlayDecorations().includes(decoration));
    decoration.setProperties({ type: "line", class: "ordinary-line" });
    assert.ok(!editor.getOverlayDecorations().includes(decoration));
  });
});
