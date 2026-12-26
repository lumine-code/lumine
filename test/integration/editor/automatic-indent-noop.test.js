const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");

describe("Automatic indentation identity changes", () => {
  let editor;
  beforeEach(() => {
    editor = new TextEditor({ tabLength: 2, softTabs: true });
  });
  afterEach(() => editor.destroy());

  for (const preserveLeadingWhitespace of [false, true])
    it(`skips an identical replaced prefix with preserveLeadingWhitespace=${preserveLeadingWhitespace}`, () => {
      editor.setText("  value\n");
      editor.getBuffer().clearUndoStack();
      const buffer = editor.getBuffer(),
        revision = buffer.getTextRevision();
      const marker = buffer.markRange(
        [
          [0, 0],
          [0, 2],
        ],
        { invalidate: "touch" },
      );
      let changes = 0,
        markers = 0;
      buffer.onDidApplyChanges(() => changes++);
      marker.onDidChange(() => markers++);
      const range = editor.setIndentationForBufferRow(0, preserveLeadingWhitespace ? 0 : 1, {
        preserveLeadingWhitespace,
      });
      assert.deepEqual(range.serialize(), [
        [0, 0],
        [0, preserveLeadingWhitespace ? 0 : 2],
      ]);
      assert.equal(buffer.getTextRevision(), revision);
      assert.equal(changes, 0);
      assert.equal(markers, 0);
      assert.equal(marker.isValid(), true);
      assert.equal(buffer.undo(), false);
    });

  it("lets an explicit setter normalize tabs and preserves additive leading whitespace", () => {
    editor.setText("\tvalue");
    editor.getBuffer().clearUndoStack();
    editor.setIndentationForBufferRow(0, 1);
    assert.equal(editor.getText(), "  value");
    editor.setIndentationForBufferRow(0, 1, { preserveLeadingWhitespace: true });
    assert.equal(editor.getText(), "    value");
    editor.undo();
    assert.equal(editor.getText(), "  value");
    editor.undo();
    assert.equal(editor.getText(), "\tvalue");
  });

  for (const asynchronous of [false, true])
    for (const prefix of ["  ", "\t"])
      it(`does not normalize equal indentation during typing (async=${asynchronous}, prefix=${JSON.stringify(prefix)})`, async () => {
        editor.setText(prefix + "word");
        editor.getBuffer().clearUndoStack();
        const mode = editor.getBuffer().getLanguageMode();
        mode.suggestedIndentForEditedBufferRow = () => (asynchronous ? Promise.resolve(1) : 1);
        const buffer = editor.getBuffer(),
          revision = buffer.getTextRevision();
        let changes = 0;
        buffer.onDidApplyChanges(() => changes++);
        await editor.autoDecreaseIndentForBufferRow(0);
        assert.equal(editor.getText(), prefix + "word");
        assert.equal(changes, 0);
        assert.equal(buffer.getTextRevision(), revision);
      });

  it("still performs a real dedent and rejects hints for obsolete tab settings", async () => {
    editor.setText("    }");
    editor.getBuffer().clearUndoStack();
    const mode = editor.getBuffer().getLanguageMode();
    mode.suggestedIndentForEditedBufferRow = () => Promise.resolve(1);
    await editor.autoDecreaseIndentForBufferRow(0);
    assert.equal(editor.getText(), "  }");
    editor.undo();
    assert.equal(editor.getText(), "    }");
    let release;
    mode.suggestedIndentForEditedBufferRow = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const pending = editor.autoDecreaseIndentForBufferRow(0);
    editor.setTabLength(4);
    release(0);
    await pending;
    assert.equal(editor.getText(), "    }");
  });
});
