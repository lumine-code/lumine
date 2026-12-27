const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });
  afterEach(() => settleEditor(editor));

  describe("when the editor is deserialized", () => {
    for (const scrollAnchor of [
      { type: "bottom", bottomOffset: 4.5 },
      { type: "row", bufferPosition: [8, 2], offset: 17.25 },
    ]) {
      it(`retains a ${scrollAnchor.type} scroll anchor across serialization before attachment`, async () => {
        editor.update({ scrollPastEnd: true });
        const state = JSON.parse(JSON.stringify(editor.serialize()));
        state.viewState.scrollAnchor = scrollAnchor;
        const restoredBuffer = await TextBuffer.deserialize(editor.buffer.serialize());
        const restoredEditor = TextEditor.deserialize(state, {
          assert: lumine.assert,
          project: { bufferForIdSync: () => restoredBuffer },
        });

        try {
          assert.equal(restoredEditor.getScrollPastEnd(), true);
          const nextState = JSON.parse(JSON.stringify(restoredEditor.serialize()));
          assert.deepEqual(nextState.viewState.scrollAnchor, scrollAnchor);
        } finally {
          restoredEditor.destroy();
        }
      });
    }

    for (const scrollAnchor of [undefined, { type: "bottom", bottomOffset: -1 }]) {
      it(`restores the logical scroll row with an ${scrollAnchor ? "invalid" : "absent"} anchor`, async () => {
        const state = JSON.parse(JSON.stringify(editor.serialize()));
        state.initialScrollTopRow = 3;
        state.viewState.scrollAnchor = scrollAnchor;
        const restoredBuffer = await TextBuffer.deserialize(editor.buffer.serialize());
        const restoredEditor = TextEditor.deserialize(state, {
          assert: lumine.assert,
          project: { bufferForIdSync: () => restoredBuffer },
        });

        try {
          assert.equal(restoredEditor.getScrollTopRow(), 3);
        } finally {
          restoredEditor.destroy();
        }
      });
    }

    it("restores selections and folds based on markers in the buffer", async () => {
      await enableJavaScript(editor);
      editor.setSelectedBufferRange([
        [1, 2],
        [3, 4],
      ]);
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [7, 5],
        ],
        { reversed: true },
      );
      editor.foldBufferRow(4);
      assert.ok(editor.isFoldedAtBufferRow(4));

      const buffer2 = await TextBuffer.deserialize(editor.buffer.serialize());
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return buffer2;
          },
        },
      });

      assert.equal(editor2.id, editor.id);
      assert.equal(editor2.getBuffer().getPath(), editor.getBuffer().getPath());
      assert.deepEqual(
        editor2.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [1, 2],
            [3, 4],
          ],
          [
            [5, 6],
            [7, 5],
          ],
        ],
      );
      assert.ok(editor2.getSelections()[1].isReversed());
      assert.ok(editor2.isFoldedAtBufferRow(4));
      editor2.destroy();
    });

    it("restores the editor's layout configuration", async () => {
      editor.update({
        softTabs: true,
        atomicSoftTabs: false,
        tabLength: 12,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
        softWrapHangingIndentLength: 8,
        invisibles: { space: "S" },
        showInvisibles: true,
        editorWidthInChars: 120,
      });

      // Force buffer and display layer to be deserialized as well, rather than
      // reusing the same buffer instance
      const buffer2 = await TextBuffer.deserialize(editor.buffer.serialize());
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return buffer2;
          },
        },
      });

      assert.equal(editor2.getSoftTabs(), editor.getSoftTabs());
      assert.equal(editor2.hasAtomicSoftTabs(), editor.hasAtomicSoftTabs());
      assert.equal(editor2.getTabLength(), editor.getTabLength());
      assert.equal(editor2.getSoftWrapColumn(), editor.getSoftWrapColumn());
      assert.equal(editor2.getSoftWrapMinColumn(), 20);
      assert.equal(editor2.getSoftWrapMaxColumn(), 80);
      assert.equal(
        editor2.getSoftWrapHangingIndentLength(),
        editor.getSoftWrapHangingIndentLength(),
      );
      assert.deepEqual(editor2.getInvisibles(), editor.getInvisibles());
      assert.equal(editor2.getEditorWidthInChars(), editor.getEditorWidthInChars());
      assert.equal(editor2.displayLayer.tabLength, editor2.getTabLength());
      assert.equal(editor2.displayLayer.softWrapColumn, editor2.getSoftWrapColumn());
      editor2.destroy();
    });

    it("ignores buffers with retired IDs", () => {
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return null;
          },
        },
      });

      assert.equal(editor2, null);
    });

    it("ignores serialized editors without a buffer ID", (t) => {
      const state = editor.serialize();
      delete state.bufferId;
      const project = { bufferForIdSync: t.mock.fn() };

      assert.equal(
        TextEditor.deserialize(state, {
          assert: lumine.assert,
          project,
        }),
        null,
      );
      assert.equal(project.bufferForIdSync.mock.callCount(), 0);
    });
  });

  describe(".serializeViewState()", () => {
    it("round-trips multiple selections and their direction through JSON", () => {
      editor.setSelectedBufferRange(
        [
          [1, 2],
          [3, 4],
        ],
        { reversed: true, autoscroll: false },
      );
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [5, 6],
        ],
        { autoscroll: false },
      );
      const state = JSON.parse(JSON.stringify(editor.serializeViewState()));

      editor.setSelectedBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        { autoscroll: false },
      );
      editor.restoreViewState(state);

      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [1, 2],
            [3, 4],
          ],
          [
            [5, 6],
            [5, 6],
          ],
        ],
      );
      assert.deepEqual(
        editor.getSelections().map((selection) => selection.isReversed()),
        [true, false],
      );
    });
  });

  describe(".copy()", () => {
    it("keeps a copied read-only document locked with independent input and gutter settings", () => {
      editor.setReadOnly(true);
      editor.enableKeyboardInput(false);
      editor.setLineNumberGutterVisible(false);
      const before = editor.getText();
      const copy = editor.copy();
      try {
        assert.equal(copy.getBuffer(), editor.getBuffer());
        assert.equal(copy.getElement().hasAttribute("readonly"), true);
        assert.equal(copy.isKeyboardInputEnabled(), false);
        assert.equal(copy.isLineNumberGutterVisible(), false);
        assert.throws(() => copy.setText("unexpected change"), /read-only/);
        assert.equal(editor.getText(), before);
        copy.setReadOnly(false);
        copy.enableKeyboardInput(true);
        copy.setLineNumberGutterVisible(true);
        assert.equal(editor.isReadOnly(), true);
        assert.equal(editor.isKeyboardInputEnabled(), false);
        assert.equal(editor.isLineNumberGutterVisible(), false);
      } finally {
        copy.destroy();
      }
    });

    it("returns a different editor with the same initial state", async () => {
      await enableJavaScript(editor);
      editor.setSoftWrapped(false);
      assert.ok(!editor.getAutoHeight());
      assert.ok(!editor.getAutoWidth());

      const element = editor.getElement();
      element.setHeight(100);
      element.setWidth(100);
      globalThis.attachToDOM(element);

      editor.setSelectedBufferRange([
        [1, 2],
        [3, 4],
      ]);
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [7, 8],
        ],
        { reversed: true },
      );
      editor.setScrollTopRow(3);
      assert.equal(editor.getScrollTopRow(), 3);
      editor.setScrollLeftColumn(4);
      assert.equal(editor.getScrollLeftColumn(), 4);
      editor.foldBufferRow(4);
      assert.ok(editor.isFoldedAtBufferRow(4));

      const editor2 = editor.copy();
      const element2 = editor2.getElement();
      element2.setHeight(100);
      element2.setWidth(100);
      globalThis.attachToDOM(element2);
      assert.notEqual(editor2.id, editor.id);
      assert.deepEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges());
      assert.ok(editor2.getSelections()[1].isReversed());
      assert.equal(editor2.getScrollTopRow(), 3);
      assert.equal(editor2.getScrollLeftColumn(), 4);
      assert.ok(editor2.isFoldedAtBufferRow(4));
      assert.equal(editor2.getAutoWidth(), false);
      assert.equal(editor2.getAutoHeight(), false);

      // editor2 can now diverge from its origin edit session
      editor2.getLastSelection().setBufferRange([
        [2, 1],
        [4, 3],
      ]);
      assert.notDeepEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges());
      editor2.unfoldBufferRow(4);
      assert.notEqual(editor2.isFoldedAtBufferRow(4), editor.isFoldedAtBufferRow(4));
    });
  });

  describe(".update()", () => {
    it("settles an idle view's shared update promise without scheduling a frame", async (t) => {
      const detached = new TextEditor({
        softWrapped: true,
        editorWidthInChars: 10,
        softWrapMinColumn: 20,
      });
      try {
        const component = detached.getElement().getComponent();
        const render = t.mock.method(component, "updateSync");
        const reset = t.mock.fn();
        detached.displayLayer.onDidReset(reset);

        const updatePromise = detached.update({ editorWidthInChars: 15 });
        assert.equal(updatePromise, component.getNextUpdatePromise());
        await updatePromise;

        assert.equal(detached.getSoftWrapColumn(), 20);
        assert.equal(reset.mock.callCount(), 0);
        assert.equal(render.mock.callCount(), 0);
      } finally {
        detached.destroy();
      }
    });

    it("updates the editor with the supplied config parameters", (t) => {
      let changeSpy;
      const { element } = editor; // force element initialization
      element.setUpdatedSynchronously(false);
      editor.update({ showInvisibles: true });
      editor.onDidChange((changeSpy = t.mock.fn()));

      const returnedPromise = editor.update({
        tabLength: 6,
        softTabs: false,
        softWrapped: true,
        editorWidthInChars: 40,
        showInvisibles: false,
        mini: false,
        lineNumberGutterVisible: false,
        scrollPastEnd: true,
        autoHeight: false,
        unwrappedLineLengthLimit: 1000,
      });

      assert.equal(returnedPromise, element.component.getNextUpdatePromise());
      assert.equal(changeSpy.mock.callCount(), 1);
      assert.equal(editor.getTabLength(), 6);
      assert.equal(editor.getSoftTabs(), false);
      assert.equal(editor.isSoftWrapped(), true);
      assert.equal(editor.getEditorWidthInChars(), 40);
      assert.deepEqual(editor.getInvisibles(), {});
      assert.equal(editor.isMini(), false);
      assert.equal(editor.isLineNumberGutterVisible(), false);
      assert.equal(editor.getScrollPastEnd(), true);
      assert.equal(editor.getAutoHeight(), false);
    });
  });
});
