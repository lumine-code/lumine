const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const { PieceTree } = require("../../../src/text/model/text-model");

describe("Selection callback preparation", () => {
  let editor;
  beforeEach(() => {
    editor = new TextEditor();
  });
  afterEach(() => {
    return editor.destroy();
  });

  function selectWords() {
    editor.setText("one\ntwo");
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 3],
      ],
      [
        [1, 0],
        [1, 3],
      ],
    ]);
    editor.getBuffer().clearUndoStack();
  }

  it("accepts the legacy null and undefined options forms", () => {
    editor.replaceSelectedText(null, () => "one");
    assert.equal(editor.getText(), "one");
    editor.replaceSelectedText(undefined, () => "two");
    assert.equal(editor.getText(), "two");
  });

  it("does not change an earlier selection when a later callback throws", () => {
    selectWords();
    const ranges = editor.getSelectedBufferRanges();
    assert.throws(
      () =>
        editor.replaceSelectedText({}, (text) => {
          if (text === "two") throw new Error("later callback failed");
          return "replacement";
        }),
      { message: "later callback failed" },
    );
    assert.equal(editor.getText(), "one\ntwo");
    assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("preflights the aggregate selection length before invoking callbacks or reading strings", (t) => {
    let source = new PieceTree("x\n".repeat(16384));
    for (let index = 0; index < 9; index++)
      source = source.replace(source.length, source.length, source);
    editor.setText(source);
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [3000000, 0],
      ],
      [
        [3100000, 0],
        [6100000, 0],
      ],
    ]);
    const ranges = editor.getSelectedBufferRanges();
    const callback = t.mock.fn();
    assert.throws(() => editor.replaceSelectedText({}, callback), { message: /in total/ });
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
  });

  it("checks aggregate output before the first edit and rejects invalid return values", () => {
    selectWords();
    const text = "x".repeat(5 * 1024 * 1024);
    assert.throws(() => editor.replaceSelectedText({}, () => text), { message: /in total/ });
    assert.equal(editor.getText(), "one\ntwo");
    assert.throws(
      () => editor.replaceSelectedText({}, (value) => (value === "one" ? "new" : undefined)),
      { message: /must return a string/ },
    );
    assert.equal(editor.getText(), "one\ntwo");
  });

  it("keeps word expansion private until every callback succeeds", () => {
    editor.setText("one\ntwo");
    editor.setCursorBufferPosition([0, 1]);
    editor.addCursorAtBufferPosition([1, 1]);
    const ranges = editor.getSelectedBufferRanges();
    assert.throws(
      () =>
        editor.replaceSelectedText({ selectWordIfEmpty: true }, (text) => {
          if (text === "two") throw new Error("later word failed");
          return "ONE";
        }),
      { message: "later word failed" },
    );
    assert.equal(editor.getText(), "one\ntwo");
    assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
    editor.replaceSelectedText({ selectWordIfEmpty: true }, (text) => text.toUpperCase());
    assert.equal(editor.getText(), "ONE\nTWO");
    editor.undo();
    assert.equal(editor.getText(), "one\ntwo");
  });

  it("does not overwrite explicit edits made by an impure callback", () => {
    selectWords();
    assert.throws(
      () =>
        editor.replaceSelectedText({}, () => {
          editor.setText("callback edit");
          return "replacement";
        }),
      { message: /changed its source/ },
    );
    assert.equal(editor.getText(), "callback edit");
  });
});
