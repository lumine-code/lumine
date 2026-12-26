const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { openSampleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });

  describe("selection", () => {
    it("does not share selections between different edit sessions for the same buffer", async () => {
      lumine.workspace.getActivePane().splitRight();
      const editor2 = await lumine.workspace.open(editor.getPath());

      assert.equal(editor2.getText(), editor.getText());
      editor.setSelectedBufferRanges([
        [
          [1, 2],
          [3, 4],
        ],
        [
          [5, 6],
          [7, 8],
        ],
      ]);
      editor2.setSelectedBufferRanges([
        [
          [8, 7],
          [6, 5],
        ],
        [
          [4, 3],
          [2, 1],
        ],
      ]);
      assert.ok(!isEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges()));
    });
  });
  describe(".destroy()", () => {
    it("destroys marker layers associated with the text editor", () => {
      buffer.retain();
      const selectionsMarkerLayerId = editor.selectionsMarkerLayer.id;
      const foldsMarkerLayerId = editor.displayLayer.foldsMarkerLayer.id;
      editor.destroy();
      assert.equal(buffer.getMarkerLayer(selectionsMarkerLayerId), undefined);
      assert.equal(buffer.getMarkerLayer(foldsMarkerLayerId), undefined);
      buffer.release();
    });

    it("notifies ::onDidDestroy observers when the editor is destroyed", () => {
      let destroyObserverCalled = false;
      editor.onDidDestroy(() => (destroyObserverCalled = true));

      editor.destroy();
      assert.equal(destroyObserverCalled, true);
    });

    it("does not blow up when query methods are called afterward", () => {
      editor.destroy();
      editor.getGrammar();
      editor.getLastCursor();
      editor.lineTextForBufferRow(0);
    });

    it("emits the destroy event after destroying the editor's buffer", () => {
      const events = [];
      editor.getBuffer().onDidDestroy(() => {
        assert.equal(editor.isDestroyed(), true);
        events.push("buffer-destroyed");
      });
      editor.onDidDestroy(() => {
        assert.equal(buffer.isDestroyed(), true);
        events.push("editor-destroyed");
      });
      editor.destroy();
      assert.ok(isEqual(events, ["buffer-destroyed", "editor-destroyed"]));
    });
  });
});
