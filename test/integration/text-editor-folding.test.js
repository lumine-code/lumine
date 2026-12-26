const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");

async function languageModeReady(editor) {
  let languageMode = editor.getBuffer().getLanguageMode();
  if (languageMode.ready) {
    await languageMode.ready;
  }
}
describe("TextEditor advanced behavior", () => {
  let editor;
  afterEach(() => editor?.destroy());
  describe("folding", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
    });

    describe(".getFoldableRangeAtBufferRow(bufferRow)", () => {
      it("returns only a fold that starts on the requested row", async (t) => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);
        const languageMode = editor.getBuffer().getLanguageMode();
        t.mock.method(languageMode, "getFoldableRangeContainingPoint", () => {
          throw new Error("must not search backwards");
        });

        const range = editor.getFoldableRangeAtBufferRow(1);
        assert.ok(isEqual([range.start.row, range.end.row], [1, 9]));
        assert.equal(editor.getFoldableRangeAtBufferRow(8), null);
      });

      it("preserves exact-row indentation folds in the null language mode", () => {
        editor = new TextEditor({
          buffer: new TextBuffer({ text: "outer\n\tchild\n  grandchild\nnext\n" }),
        });
        editor.setTabLength(2);

        const range = editor.getFoldableRangeAtBufferRow(0);
        assert.ok(isEqual([range.start.row, range.end.row], [0, 2]));
        assert.equal(editor.getFoldableRangeAtBufferRow(1), null);
      });
    });

    it("maintains cursor buffer position when a folding/unfolding", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      editor.setCursorBufferPosition([5, 5]);
      editor.foldAll();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 5]));
    });

    describe(".unfoldAll()", () => {
      it("unfolds every folded line", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        const initialScreenLineCount = editor.getScreenLineCount();
        editor.foldBufferRow(0);
        editor.foldBufferRow(1);
        assert.ok(editor.getScreenLineCount() < initialScreenLineCount);
        editor.unfoldAll();
        assert.equal(editor.getScreenLineCount(), initialScreenLineCount);
      });

      it("unfolds every folded line with comments", async () => {
        editor = await lumine.workspace.open("sample-with-comments.js", {
          autoIndent: false,
        });
        await languageModeReady(editor);

        const initialScreenLineCount = editor.getScreenLineCount();
        editor.foldBufferRow(0);
        editor.foldBufferRow(5);
        assert.ok(editor.getScreenLineCount() < initialScreenLineCount);
        editor.unfoldAll();
        assert.equal(editor.getScreenLineCount(), initialScreenLineCount);
      });
    });

    describe(".foldAll()", () => {
      it("folds every foldable line", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        editor.foldAll();
        const [fold1, fold2, fold3] = editor.unfoldAll();
        assert.ok(isEqual([fold1.start.row, fold1.end.row], [0, 12]));
        assert.ok(isEqual([fold2.start.row, fold2.end.row], [1, 9]));
        assert.ok(isEqual([fold3.start.row, fold3.end.row], [4, 7]));
      });
    });

    describe(".foldBufferRow(bufferRow)", () => {
      beforeEach(async () => {
        editor = await lumine.workspace.open("sample.js");
        await languageModeReady(editor);
      });

      describe("when bufferRow can be folded", () => {
        it("creates a fold based on the syntactic region starting at the given row", () => {
          editor.foldBufferRow(1);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [1, 9]));
        });
      });

      describe("when bufferRow can't be folded", () => {
        it("searches upward for the first row that begins a syntactic region containing the given buffer row (and folds it)", () => {
          editor.foldBufferRow(8);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [1, 9]));
        });
      });

      describe("when the bufferRow is already folded", () => {
        it("searches upward for the first row that begins a syntactic region containing the folded row (and folds it)", () => {
          editor.foldBufferRow(2);
          assert.equal(editor.isFoldedAtBufferRow(0), false);
          assert.equal(editor.isFoldedAtBufferRow(1), true);

          editor.foldBufferRow(1);
          assert.equal(editor.isFoldedAtBufferRow(0), true);
        });
      });

      describe("when the bufferRow is a single-line comment", () => {
        it("searches upward for the first row that begins a syntactic region containing the folded row (and folds it)", async () => {
          editor.buffer.insert([1, 0], "  //this is a single line comment\n");
          await editor.foldBufferRow(1);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [0, 13]));
        });
      });
    });

    describe(".foldCurrentRow()", () => {
      it("creates a fold at the location of the last cursor", async () => {
        editor = await lumine.workspace.open();
        assert.equal(lumine.grammars.assignLanguageMode(editor, "source.js"), true);
        editor.setText("\nif (x) {\n  y()\n}");
        await editor.getBuffer().getLanguageMode().ready;
        editor.setCursorBufferPosition([1, 0]);
        assert.equal(editor.getScreenLineCount(), 4);
        editor.foldCurrentRow();
        assert.equal(editor.getScreenLineCount(), 2);
      });

      it("does nothing when the current row cannot be folded", async () => {
        editor = await lumine.workspace.open();
        editor.setText("var x;\nx++\nx++");
        editor.setCursorBufferPosition([0, 0]);
        assert.equal(editor.getScreenLineCount(), 3);
        editor.foldCurrentRow();
        assert.equal(editor.getScreenLineCount(), 3);
      });
    });

    describe(".foldAllAtIndentLevel(indentLevel)", () => {
      it("folds blocks of text at the given indentation level", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        editor.foldAllAtIndentLevel(0);
        assert.equal(
          editor.lineTextForScreenRow(0),
          `var quicksort = function () {${editor.displayLayer.foldCharacter}};`,
        );
        assert.equal(editor.getLastScreenRow(), 0);

        editor.foldAllAtIndentLevel(1);
        assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
        assert.equal(
          editor.lineTextForScreenRow(1),
          `  var sort = function(items) {${editor.displayLayer.foldCharacter}};`,
        );
        assert.equal(editor.getLastScreenRow(), 4);

        editor.foldAllAtIndentLevel(2);
        assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
        assert.equal(editor.lineTextForScreenRow(1), "  var sort = function(items) {");
        assert.equal(editor.lineTextForScreenRow(2), "    if (items.length <= 1) return items;");
        assert.equal(editor.getLastScreenRow(), 9);
      });

      it("does not fold anything but the indentLevel", async () => {
        editor = await lumine.workspace.open("sample-with-comments.js", {
          autoIndent: false,
        });
        await languageModeReady(editor);

        editor.foldAllAtIndentLevel(0);
        const folds = editor.unfoldAll();
        assert.equal(folds.length, 1);
        assert.ok(isEqual([folds[0].start.row, folds[0].end.row], [0, 30]));
      });
    });
  });
});
