const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");

describe("TextEditor advanced behavior", () => {
  let editor;
  afterEach(() => editor?.destroy());
  describe(".toggleLineCommentsInSelection()", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open("sample.js");
    });

    it("toggles comments on the selected lines", () => {
      editor.setSelectedBufferRange([
        [4, 5],
        [7, 5],
      ]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "    //   current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    // }");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [4, 8],
          [7, 8],
        ]),
      );

      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "      current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    }");
    });

    it("does not comment the last line of a non-empty selection if it ends at column 0", () => {
      editor.setSelectedBufferRange([
        [4, 5],
        [7, 0],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "    //   current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    }");
    });

    it("uncomments lines if all lines match the comment regex", () => {
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 1],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// // var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "//   var sort = function(items) {");
      assert.equal(editor.lineTextForBufferRow(2), "//     if (items.length <= 1) return items;");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "  var sort = function(items) {");
      assert.equal(editor.lineTextForBufferRow(2), "    if (items.length <= 1) return items;");

      editor.setSelectedBufferRange([
        [0, 0],
        [0, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "var quicksort = function () {");
    });

    it("uncomments commented lines separated by an empty line", () => {
      editor.setSelectedBufferRange([
        [0, 0],
        [1, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "//   var sort = function(items) {");

      editor.getBuffer().insert([0, Infinity], "\n");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "");
      assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
    });

    it("preserves selection emptiness", () => {
      editor.setCursorBufferPosition([4, 0]);
      editor.toggleLineCommentsInSelection();
      assert.ok(editor.getLastSelection().isEmpty());
    });

    it("does not explode if the current language mode has no comment regex", () => {
      const editor = new TextEditor({
        buffer: new TextBuffer({ text: "hello" }),
      });
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 5],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "hello");
    });

    it("does nothing for empty lines and null grammar", () => {
      lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "");
    });

    it("uncomments when the line lacks the trailing whitespace in the comment regex", () => {
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(10), "// ");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [10, 3],
          [10, 3],
        ]),
      );
      editor.backspace();
      assert.equal(editor.lineTextForBufferRow(10), "//");

      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [10, 0],
          [10, 0],
        ]),
      );
    });

    it("uncomments when the line has leading whitespace", () => {
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(10), "// ");
      editor.moveToBeginningOfLine();
      editor.insertText("  ");
      editor.setSelectedBufferRange([
        [10, 0],
        [10, 0],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "  ");
    });
  });

  describe(".toggleLineCommentsForBufferRows", () => {
    describe("xml", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-xml");
        editor = await lumine.workspace.open("test.xml");
        editor.setText("<!-- test -->");
      });

      it("removes the leading whitespace from the comment end pattern match when uncommenting lines", () => {
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "test");
      });

      it("does not select the new delimiters", () => {
        editor.setText("<!-- test -->");
        let delimLength = "<!--".length;
        let selection = editor.addSelectionForBufferRange([
          [0, delimLength],
          [0, delimLength],
        ]);

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, 0);
        }

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, delimLength + 1);
        }

        {
          selection.setBufferRange([
            [0, delimLength],
            [0, delimLength + 1 + "test".length],
          ]);
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, 0);
          assert.equal(range.end.column, "test".length);
        }

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, delimLength + 1);
          assert.equal(range.end.column, delimLength + 1 + "test".length);
        }

        {
          editor.setText("    test");
          selection.setBufferRange([
            [0, 4],
            [0, 4],
          ]);
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, 4 + delimLength + 1);
        }

        {
          editor.setText("    test");
          selection.setBufferRange([
            [0, 8],
            [0, 8],
          ]);
          selection.selectToBeginningOfWord();
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, 4 + delimLength + 1);
          assert.equal(range.end.column, 4 + delimLength + 1 + 4);
        }
      });
    });

    describe("a commentStart inherited from a less specific scope", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-source");
        await lumine.packages.activatePackage("language-javascript");
        editor = await lumine.workspace.open("sample.js");
      });

      it("only uses the `commentEnd` pattern if it comes from the same grammar as the `commentStart` when commenting lines", () => {
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      });
    });

    describe("css", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-css");
        editor = await lumine.workspace.open("css.css");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "/* body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px; */");
        assert.equal(editor.lineTextForBufferRow(2), "  width: 110%;");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");

        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(0), "/* body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px; */");
        assert.equal(editor.lineTextForBufferRow(2), "  /* width: 110%; */");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");

        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px;");
        assert.equal(editor.lineTextForBufferRow(2), "  /* width: 110%; */");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");
      });

      it("uncomments lines with leading whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "  /* width: 110%; */",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "  width: 110%;");
      });

      it("uncomments lines with trailing whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "/* width: 110%; */  ",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "width: 110%;  ");
      });

      it("uncomments lines with leading and trailing whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "   /* width: 110%; */ ",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "   width: 110%; ");
      });
    });

    describe("python", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-python");
        editor = await lumine.workspace.open("python.py");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(4, 6);
        assert.equal(editor.lineTextForBufferRow(4), "    # pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    # left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
      });

      it("comments/uncomments empty lines", () => {
        editor.toggleLineCommentsForBufferRows(4, 7);
        assert.equal(editor.lineTextForBufferRow(4), "    # pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    # left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
        assert.equal(editor.lineTextForBufferRow(7), "    # ");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
        assert.equal(editor.lineTextForBufferRow(7), "    # ");
      });
    });

    describe("javascript", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-javascript");
        editor = await lumine.workspace.open("sample.js");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(4, 7);
        assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
        assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
        assert.equal(
          editor.lineTextForBufferRow(6),
          "    //   current < pivot ? left.push(current) : right.push(current);",
        );
        assert.equal(editor.lineTextForBufferRow(7), "    // }");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
        assert.equal(editor.lineTextForBufferRow(5), "      current = items.shift();");
        assert.equal(
          editor.lineTextForBufferRow(6),
          "    //   current < pivot ? left.push(current) : right.push(current);",
        );
        assert.equal(editor.lineTextForBufferRow(7), "    // }");

        editor.setText("\tvar i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "\t// var i;");

        editor.setText("var i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "// var i;");

        editor.setText(" var i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), " // var i;");

        editor.setText("  ");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "  // ");

        editor.setText("    a\n  \n    b");
        editor.toggleLineCommentsForBufferRows(0, 2);
        assert.equal(editor.lineTextForBufferRow(0), "    // a");
        assert.equal(editor.lineTextForBufferRow(1), "    // ");
        assert.equal(editor.lineTextForBufferRow(2), "    // b");

        editor.setText("    \n    // var i;");
        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "    ");
        assert.equal(editor.lineTextForBufferRow(1), "    var i;");
      });
    });
  });
});
