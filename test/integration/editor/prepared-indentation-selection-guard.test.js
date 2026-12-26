const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");

describe("Prepared indentation selection guards", () => {
  let editor, mode;

  beforeEach(() => {
    editor = new TextEditor({ autoIndent: false });
    mode = editor.getBuffer().getLanguageMode();
  });

  afterEach(() => {
    return editor.destroy();
  });

  function prepareInsertion() {
    return editor.transactWithAutoIndentation((draft) => {
      draft.insertText("x");
      draft.autoIndentBufferRow(0);
    });
  }

  it("revalidates distributed selections without copying them for each check", async (t) => {
    const count = 64;
    editor.setText("value\n".repeat(count));
    editor.setSelectedBufferRanges(
      Array.from({ length: count }, (_, row) => [
        [row, 0],
        [row, 1],
      ]),
      { reversed: true },
    );
    const selections = editor.getSelections();
    const copies = t.mock.method(editor, "getSelections");
    let guardCopies;
    mode.scanPreparedIndentation = async function* (_changes, _ranges, _tabLength, { isCurrent }) {
      const before = copies.mock.callCount();
      for (let check = 0; check < 32; check++) assert.equal(isCurrent(), true);
      guardCopies = copies.mock.callCount() - before;
      yield [[0, 0]];
    };

    await prepareInsertion();

    assert.equal(guardCopies, 0);
    assert.equal(editor.getText(), "xalue\n".repeat(count));
    assert.equal(
      editor.getSelections().every((selection, i) => selection === selections[i]),
      true,
    );
    assert.equal(editor.getCursorCount(), count);
  });

  it("rejects an edit when a selection is replaced at the same range and direction", async () => {
    editor.setText("value\n");
    editor.setSelectedBufferRange(
      [
        [0, 0],
        [0, 1],
      ],
      { reversed: true },
    );
    editor.getBuffer().clearUndoStack();
    const original = editor.getLastSelection();
    const range = original.getBufferRange();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    mode.scanPreparedIndentation = async function* (_changes, _ranges, _tabLength, { isCurrent }) {
      entered.resolve(isCurrent);
      await resume.promise;
      yield [[0, 0]];
    };
    const pending = prepareInsertion();
    try {
      const isCurrent = await entered.promise;
      assert.equal(isCurrent(), true);
      editor.avoidMergingSelections(() => {
        editor.addSelectionForBufferRange(range, { reversed: true, autoscroll: false });
        original.destroy();
      });
      assert.equal(editor.getCursorCount(), 1);
      assert.notEqual(editor.getLastSelection(), original);
      assert.equal(editor.getLastSelection().isReversed(), true);
      assert.deepEqual(editor.getSelectedBufferRange(), range);
      assert.equal(isCurrent(), false);
    } finally {
      resume.resolve();
    }

    assert.equal(await pending, false);
    assert.equal(editor.getText(), "value\n");
    assert.equal(editor.getBuffer().undo(), false);
  });
});
