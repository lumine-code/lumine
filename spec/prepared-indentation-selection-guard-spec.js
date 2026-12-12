const TextEditor = require("../src/text-editor");

describe("Prepared indentation selection guards", () => {
  let editor, mode;

  beforeEach(() => {
    jasmine.useRealClock();
    editor = new TextEditor({ autoIndent: false });
    mode = editor.getBuffer().getLanguageMode();
  });

  afterEach(() => editor.destroy());

  function prepareInsertion() {
    return editor.transactWithAutoIndentation((draft) => {
      draft.insertText("x");
      draft.autoIndentBufferRow(0);
    });
  }

  it("revalidates distributed selections without copying them for each check", async () => {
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
    const copies = spyOn(editor, "getSelections").and.callThrough();
    let guardCopies;
    mode.scanPreparedIndentation = async function* (_changes, _ranges, _tabLength, { isCurrent }) {
      const before = copies.calls.count();
      for (let check = 0; check < 32; check++) expect(isCurrent()).toBe(true);
      guardCopies = copies.calls.count() - before;
      yield [[0, 0]];
    };

    await prepareInsertion();

    expect(guardCopies).toBe(0);
    expect(editor.getText()).toBe("xalue\n".repeat(count));
    expect(editor.getSelections().every((selection, i) => selection === selections[i])).toBe(true);
    expect(editor.getCursorCount()).toBe(count);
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
      expect(isCurrent()).toBe(true);
      editor.avoidMergingSelections(() => {
        editor.addSelectionForBufferRange(range, { reversed: true, autoscroll: false });
        original.destroy();
      });
      expect(editor.getCursorCount()).toBe(1);
      expect(editor.getLastSelection()).not.toBe(original);
      expect(editor.getLastSelection().isReversed()).toBe(true);
      expect(editor.getSelectedBufferRange()).toEqual(range);
      expect(isCurrent()).toBe(false);
    } finally {
      resume.resolve();
    }

    expect(await pending).toBe(false);
    expect(editor.getText()).toBe("value\n");
    expect(editor.getBuffer().undo()).toBe(false);
  });
});
