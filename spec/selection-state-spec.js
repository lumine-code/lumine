const { Range, TextEditor } = require("lumine");

describe("TextEditor selection state", () => {
  let editor;
  const first = new Range([0, 0], [0, 2]);
  const last = new Range([2, 1], [2, 1]);

  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("abc\r\ndef\nxyz");
    editor.setSelectedBufferRanges([first, last]);
  });

  afterEach(() => editor.destroy());

  it("distinguishes direction changes from moving the selection endpoints", () => {
    const same = editor.captureSelectionState();
    const rangesOnly = editor.captureSelectionState({ includeDirection: false });
    const [selection] = editor.getSelections();
    expect(editor.hasNonEmptySelection()).toBeTrue();
    selection.setBufferRange(first, { reversed: true });
    expect(same()).toBeFalse();
    expect(rangesOnly()).toBeTrue();
    expect(editor.hasSelectedBufferRanges([first, last])).toBeTrue();
    selection.clear();
    expect(editor.hasNonEmptySelection()).toBeFalse();
    expect(rangesOnly()).toBeFalse();
    selection.setBufferRange(first, { reversed: false });
    expect(same()).toBeTrue();
    expect(rangesOnly()).toBeTrue();
  });

  it("checks creation order and allows the same ranges on new selection objects", () => {
    const same = editor.captureSelectionState();
    const records = editor.getSelections().map((selection) => ({
      selection,
      reversed: selection.isReversed(),
      range: selection.getBufferRange(),
    }));
    expect(editor.matchesSelectionState(records)).toBeTrue();
    expect(editor.hasSelectedBufferRanges([last, first])).toBeFalse();
    editor.getLastSelection().destroy();
    expect(same()).toBeFalse();
    editor.addSelectionForBufferRange(last);
    expect(same()).toBeTrue();
    expect(editor.matchesSelectionState(records)).toBeFalse();
    editor.setSelectedBufferRanges([last, first]);
    expect(same()).toBeFalse();
  });

  it("orders the cached endpoints even when a tailless marker hides its direction", () => {
    const marker = editor.markBufferRange(first, { reversed: true, tailed: false });
    const subscription = marker.onDidChange(() => {});
    expect(marker.matchesBufferRange(marker.getBufferRange())).toBeTrue();
    subscription.dispose();
    marker.destroy();
  });

  it("retains object identity for a deferred mutation after replacing a selection", () => {
    const current = editor.captureTextMutationGuard();
    const same = editor.captureSelectionState();
    const removed = editor.getLastSelection();
    removed.destroy();
    editor.addSelectionForBufferRange(last);
    expect(same()).toBeTrue();
    expect(current()).toBeFalse();
    expect(editor.captureTextMutationGuard({}, [removed])()).toBeFalse();
  });

  it("observes movements before a listener runs and during buffer transactions", () => {
    const same = editor.captureSelectionState();
    const observed = [];
    const subscription = editor.onDidChangeSelectionBufferRange(() => observed.push(same()));
    editor.getLastCursor().setBufferPosition([2, 2]);
    subscription.dispose();
    expect(observed).toEqual([false]);
    editor.getLastCursor().setBufferPosition(last.start);
    expect(same()).toBeTrue();
    editor.transact(() => {
      editor.getBuffer().insert([1, 0], "\n");
      expect(same()).toBeFalse();
    });
    expect(same()).toBeFalse();
    editor.undo();
    expect(same()).toBeTrue();
    editor.redo();
    expect(same()).toBeFalse();
  });

  it("does not copy ranges or revisit unchanged markers on repeated checks", () => {
    editor.setText("ab".repeat(512));
    editor.setSelectedBufferRanges(
      Array.from({ length: 512 }, (_, i) => new Range([0, i * 2], [0, i * 2 + 1])),
    );
    const same = editor.captureSelectionState();
    const compare = spyOn(editor, "hasSelectedBufferRanges").and.callThrough();
    const copy = spyOn(editor, "getSelectedBufferRanges").and.callThrough();
    for (let i = 0; i < 1000; i++) expect(same()).toBeTrue();
    expect(compare).not.toHaveBeenCalled();
    editor.getLastSelection().clear();
    for (let i = 0; i < 1000; i++) expect(same()).toBeFalse();
    expect(compare).toHaveBeenCalledTimes(1);
    expect(copy).not.toHaveBeenCalled();
  });

  it("rejects a destroyed editor without recreating a cursor", () => {
    const same = editor.captureSelectionState();
    editor.destroy();
    expect(same()).toBeFalse();
    expect(editor.captureSelectionState()()).toBeFalse();
    expect(editor.hasSelectedBufferRanges([first, last])).toBeFalse();
  });

  it("uses merge boundaries for adjacent selections and empty cursors", () => {
    editor.setText("abc".repeat(512));
    for (const count of [2, 512]) {
      editor.setSelectedBufferRanges(
        Array.from({ length: count }, (_, i) => new Range([0, i * 3], [0, i * 3 + 2])),
      );
      const gap = new Range([0, 2], [0, 3]);
      expect(editor.selectionIntersectsBufferRange(gap)).toBeTrue();
      expect(editor.selectionIntersectsBufferRange(gap, { forMerge: true })).toBeFalse();
      expect(
        editor.selectionIntersectsBufferRange(
          [
            [0, 2],
            [0, 2],
          ],
          { forMerge: true },
        ),
      ).toBeTrue();
      expect(
        editor.selectionIntersectsBufferRange(
          [
            [0, 1],
            [0, 3],
          ],
          { forMerge: true },
        ),
      ).toBeTrue();
      editor.getSelections()[1].setBufferRange([
        [0, 3],
        [0, 3],
      ]);
      expect(editor.selectionIntersectsBufferRange(gap, { forMerge: true })).toBeTrue();
    }
  });
});
