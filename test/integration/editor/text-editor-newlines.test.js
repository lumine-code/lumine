const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("buffer manipulation", () => {
    describe(".insertNewlineBelow()", () => {
      describe("when the operation is undone", () => {
        it("places the cursor back at the previous location", () => {
          editor.setCursorBufferPosition([0, 2]);
          editor.insertNewlineBelow();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
          editor.undo();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
        });
      });

      it("inserts a newline below the cursor's current line, autoindents it, and moves the cursor to the end of the line", async () => {
        await enableJavaScript(editor);
        editor.update({ autoIndent: true });
        editor.insertNewlineBelow();
        await editor.getBuffer().getLanguageMode().atTransactionEnd();
        assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        assert.equal(buffer.lineForRow(1), "  ");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
      });
    });

    describe(".insertNewlineAbove()", () => {
      describe("when the cursor is on first line", () => {
        it("inserts a newline on the first line and moves the cursor to the first line", () => {
          editor.setCursorBufferPosition([0]);
          editor.insertNewlineAbove();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
          assert.equal(editor.lineTextForBufferRow(0), "");
          assert.equal(editor.lineTextForBufferRow(1), "var quicksort = function () {");
          assert.equal(editor.buffer.getLineCount(), 14);
        });
      });

      describe("when the cursor is not on the first line", () => {
        it("inserts a newline above the current line and moves the cursor to the inserted line", () => {
          editor.setCursorBufferPosition([3, 4]);
          editor.insertNewlineAbove();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 0]);
          assert.equal(editor.lineTextForBufferRow(3), "");
          assert.equal(
            editor.lineTextForBufferRow(4),
            "    var pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(editor.buffer.getLineCount(), 14);

          editor.undo();
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 4]);
        });
      });

      it("indents the new line to the correct level when editor.autoIndent is true", async () => {
        await enableJavaScript(editor);
        editor.update({ autoIndent: true });

        editor.setText("  var test");
        editor.setCursorBufferPosition([0, 2]);
        editor.insertNewlineAbove();

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
        assert.equal(editor.lineTextForBufferRow(0), "  ");
        assert.equal(editor.lineTextForBufferRow(1), "  var test");

        editor.setText("\n  var test");
        editor.setCursorBufferPosition([1, 2]);
        editor.insertNewlineAbove();

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
        assert.equal(editor.lineTextForBufferRow(0), "");
        assert.equal(editor.lineTextForBufferRow(1), "  ");
        assert.equal(editor.lineTextForBufferRow(2), "  var test");

        editor.setText("function() {\n}");
        editor.setCursorBufferPosition([1, 1]);
        editor.insertNewlineAbove();

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
        assert.equal(editor.lineTextForBufferRow(0), "function() {");
        assert.equal(editor.lineTextForBufferRow(1), "  ");
        assert.equal(editor.lineTextForBufferRow(2), "}");
      });
    });

    describe(".insertNewLine()", () => {
      describe("when a new line is appended before a closing tag (e.g. by pressing enter before a selection)", () => {
        it("moves the line down and keeps the indentation level the same when editor.autoIndent is true", async () => {
          await enableJavaScript(editor);
          editor.update({ autoIndent: true });
          editor.setCursorBufferPosition([9, 2]);
          editor.insertNewline();
          assert.equal(editor.lineTextForBufferRow(10), "  };");
        });
      });

      describe("when a newline is appended with a trailing closing tag behind the cursor (e.g. by pressing enter in the middel of a line)", () => {
        it("indents the new line to the correct level when editor.autoIndent is true and using a curly-bracket language", async () => {
          await enableJavaScript(editor);
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.js");
          editor.setText("var test = () => {\n  return true;};");
          editor.setCursorBufferPosition([1, 14]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
        });

        it("keeps the current indent with the parserless null grammar", () => {
          lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
          editor.update({ autoIndent: true });
          editor.setText("  if true");
          editor.setCursorBufferPosition([0, 8]);
          editor.insertNewline();
          assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);
          assert.equal(editor.indentationForBufferRow(0), 1);
          assert.equal(editor.indentationForBufferRow(1), 1);
        });

        it("indents the new line to the correct level when editor.autoIndent is true and using an off-side rule language", async () => {
          await lumine.packages.activatePackage("language-python");
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.python");
          editor.setText("if True:\n  return Trueelse:\n  return False");
          editor.setCursorBufferPosition([1, 13]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
          assert.equal(editor.indentationForBufferRow(3), 1);
        });
      });

      describe("when a newline follows a continued call in an off-side language", () => {
        it("indents the new line to the correct level when editor.autoIndent is true", async () => {
          await lumine.packages.activatePackage("language-python");
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.python");
          editor.setText('print("some%s",\n  "thing")');
          editor.setCursorBufferPosition([1, 10]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
        });
      });
    });
  });
});
