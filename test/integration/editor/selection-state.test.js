const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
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

  afterEach(() => {
    return editor.destroy();
  });

  it("distinguishes direction changes from moving the selection endpoints", () => {
    const same = editor.captureSelectionState();
    const rangesOnly = editor.captureSelectionState({ includeDirection: false });
    const [selection] = editor.getSelections();
    assert.equal(editor.hasNonEmptySelection(), true);
    selection.setBufferRange(first, { reversed: true });
    assert.equal(same(), false);
    assert.equal(rangesOnly(), true);
    assert.equal(editor.hasSelectedBufferRanges([first, last]), true);
    selection.clear();
    assert.equal(editor.hasNonEmptySelection(), false);
    assert.equal(rangesOnly(), false);
    selection.setBufferRange(first, { reversed: false });
    assert.equal(same(), true);
    assert.equal(rangesOnly(), true);
  });

  it("checks creation order and allows the same ranges on new selection objects", () => {
    const same = editor.captureSelectionState();
    const records = editor.getSelections().map((selection) => ({
      selection,
      reversed: selection.isReversed(),
      range: selection.getBufferRange(),
    }));
    assert.equal(editor.matchesSelectionState(records), true);
    assert.equal(editor.hasSelectedBufferRanges([last, first]), false);
    editor.getLastSelection().destroy();
    assert.equal(same(), false);
    editor.addSelectionForBufferRange(last);
    assert.equal(same(), true);
    assert.equal(editor.matchesSelectionState(records), false);
    editor.setSelectedBufferRanges([last, first]);
    assert.equal(same(), false);
  });

  it("orders the cached endpoints even when a tailless marker hides its direction", () => {
    const marker = editor.markBufferRange(first, { reversed: true, tailed: false });
    const subscription = marker.onDidChange(() => {});
    assert.equal(marker.matchesBufferRange(marker.getBufferRange()), true);
    subscription.dispose();
    marker.destroy();
  });

  it("retains object identity for a deferred mutation after replacing a selection", () => {
    const current = editor.captureTextMutationGuard();
    const same = editor.captureSelectionState();
    const removed = editor.getLastSelection();
    removed.destroy();
    editor.addSelectionForBufferRange(last);
    assert.equal(same(), true);
    assert.equal(current(), false);
    assert.equal(editor.captureTextMutationGuard({}, [removed])(), false);
  });

  it("observes movements before a listener runs and during buffer transactions", () => {
    const same = editor.captureSelectionState();
    const observed = [];
    const subscription = editor.onDidChangeSelectionBufferRange(() => observed.push(same()));
    editor.getLastCursor().setBufferPosition([2, 2]);
    subscription.dispose();
    assert.deepEqual(observed, [false]);
    editor.getLastCursor().setBufferPosition(last.start);
    assert.equal(same(), true);
    editor.transact(() => {
      editor.getBuffer().insert([1, 0], "\n");
      assert.equal(same(), false);
    });
    assert.equal(same(), false);
    editor.undo();
    assert.equal(same(), true);
    editor.redo();
    assert.equal(same(), false);
  });

  it("does not copy ranges or revisit unchanged markers on repeated checks", (t) => {
    editor.setText("ab".repeat(512));
    editor.setSelectedBufferRanges(
      Array.from({ length: 512 }, (_, i) => new Range([0, i * 2], [0, i * 2 + 1])),
    );
    const same = editor.captureSelectionState();
    const compare = t.mock.method(editor, "hasSelectedBufferRanges");
    const copy = t.mock.method(editor, "getSelectedBufferRanges");
    for (let i = 0; i < 1000; i++) assert.equal(same(), true);
    assert.equal(compare.mock.callCount(), 0);
    editor.getLastSelection().clear();
    for (let i = 0; i < 1000; i++) assert.equal(same(), false);
    assert.equal(compare.mock.callCount(), 1);
    assert.equal(copy.mock.callCount(), 0);
  });

  it("rejects a destroyed editor without recreating a cursor", () => {
    const same = editor.captureSelectionState();
    editor.destroy();
    assert.equal(same(), false);
    assert.equal(editor.captureSelectionState()(), false);
    assert.equal(editor.hasSelectedBufferRanges([first, last]), false);
  });

  it("uses merge boundaries for adjacent selections and empty cursors", () => {
    editor.setText("abc".repeat(512));
    for (const count of [2, 512]) {
      editor.setSelectedBufferRanges(
        Array.from({ length: count }, (_, i) => new Range([0, i * 3], [0, i * 3 + 2])),
      );
      const gap = new Range([0, 2], [0, 3]);
      assert.equal(editor.selectionIntersectsBufferRange(gap), true);
      assert.equal(editor.selectionIntersectsBufferRange(gap, { forMerge: true }), false);
      assert.equal(
        editor.selectionIntersectsBufferRange(
          [
            [0, 2],
            [0, 2],
          ],
          { forMerge: true },
        ),
        true,
      );
      assert.equal(
        editor.selectionIntersectsBufferRange(
          [
            [0, 1],
            [0, 3],
          ],
          { forMerge: true },
        ),
        true,
      );
      editor.getSelections()[1].setBufferRange([
        [0, 3],
        [0, 3],
      ]);
      assert.equal(editor.selectionIntersectsBufferRange(gap, { forMerge: true }), true);
    }
  });
});
