const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createSampleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach((t) => {
    editor = createSampleEditor(t);
    buffer = editor.getBuffer();
  });

  describe(".replaceSelectedText(options, fn)", () => {
    describe("when no text is selected", () => {
      it("inserts the text returned from the function at the cursor position", () => {
        editor.replaceSelectedText({}, () => "123");
        assert.equal(buffer.lineForRow(0), "123var quicksort = function () {");

        editor.setCursorBufferPosition([0]);
        editor.replaceSelectedText({ selectWordIfEmpty: true }, () => "var");
        assert.equal(buffer.lineForRow(0), "var quicksort = function () {");

        editor.setCursorBufferPosition([10]);
        editor.replaceSelectedText(null, () => "");
        assert.equal(buffer.lineForRow(10), "");
      });
    });

    describe("when text is selected", () => {
      it("replaces the selected text with the text returned from the function", () => {
        editor.setSelectedBufferRange([
          [0, 1],
          [0, 3],
        ]);
        editor.replaceSelectedText({}, () => "ia");
        assert.equal(buffer.lineForRow(0), "via quicksort = function () {");
      });

      it("replaces the selected text and selects the replacement text", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 9],
        ]);
        editor.replaceSelectedText({}, () => "whatnot");
        assert.equal(buffer.lineForRow(0), "var whatnotsort = function () {");
        assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
          [0, 4],
          [0, 11],
        ]);
      });
    });
  });

  describe(".transpose()", () => {
    it("swaps two characters", () => {
      editor.buffer.setText("abc");
      editor.setCursorScreenPosition([0, 1]);
      editor.transpose();
      assert.equal(editor.lineTextForBufferRow(0), "bac");
    });

    it("reverses a selection", () => {
      editor.buffer.setText("xabcz");
      editor.setSelectedBufferRange([
        [0, 1],
        [0, 4],
      ]);
      editor.transpose();
      assert.equal(editor.lineTextForBufferRow(0), "xcbaz");
    });
  });

  for (const [command, label, word, expectedWord, text, expectedText] of [
    ["upperCase", "upper", "aBc", "ABC", "abc", "ABc"],
    ["lowerCase", "lower", "aBC", "abc", "ABC", "abC"],
  ]) {
    describe("." + command + "()", () => {
      describe("when there is no selection", () => {
        it(label + " cases the current word", () => {
          editor.buffer.setText(word);
          editor.setCursorScreenPosition([0, 1]);
          editor[command]();
          assert.equal(editor.lineTextForBufferRow(0), expectedWord);
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [0, 0],
            [0, 3],
          ]);
        });
      });
      describe("when there is a selection", () => {
        it(label + " cases the current selection", () => {
          editor.buffer.setText(text);
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 2],
          ]);
          editor[command]();
          assert.equal(editor.lineTextForBufferRow(0), expectedText);
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [0, 0],
            [0, 2],
          ]);
        });
      });
    });
  }

  describe(".setTabLength(tabLength)", () => {
    it("clips atomic soft tabs to the given tab length", (t) => {
      assert.equal(editor.getTabLength(), 2);
      assert.deepEqual(
        editor.clipScreenPosition([5, 1], { clipDirection: "forward" }).serialize(),
        [5, 2],
      );

      editor.setTabLength(6);
      assert.equal(editor.getTabLength(), 6);
      assert.deepEqual(
        editor.clipScreenPosition([5, 1], { clipDirection: "forward" }).serialize(),
        [5, 6],
      );

      const changeHandler = t.mock.fn();
      editor.onDidChange(changeHandler);
      editor.setTabLength(6);
      assert.equal(changeHandler.mock.callCount(), 0);
    });

    it("does not change its tab length when the given tab length is null", () => {
      editor.setTabLength(4);
      editor.setTabLength(null);
      assert.equal(editor.getTabLength(), 4);
    });
  });

  describe(".indentLevelForLine(line)", () => {
    it("returns the indent level when the line has only leading whitespace", () => {
      assert.equal(editor.indentLevelForLine("    hello"), 2);
      assert.equal(editor.indentLevelForLine("   hello"), 1.5);
    });

    it("returns the indent level when the line has only leading tabs", () => {
      return assert.equal(editor.indentLevelForLine("\t\thello"), 2);
    });

    it("returns the indent level based on the character starting the line when the leading whitespace contains both spaces and tabs", () => {
      assert.equal(editor.indentLevelForLine("\t  hello"), 2);
      assert.equal(editor.indentLevelForLine("  \thello"), 2);
      assert.equal(editor.indentLevelForLine("  \t hello"), 2.5);
      assert.equal(editor.indentLevelForLine("    \t \thello"), 4);
      assert.equal(editor.indentLevelForLine("     \t \thello"), 4);
      assert.equal(editor.indentLevelForLine("     \t \t hello"), 4.5);
    });
  });

  describe(".collapseBlankLines()", () => {
    it("collapses runs of blank lines across the whole buffer and preserves line endings", () => {
      buffer.setText("one\r\n\r\n\r\n\r\ntwo\r\n\r\n\r\nthree\r\n");
      buffer.clearUndoStack();

      editor.collapseBlankLines();

      assert.equal(buffer.getText(), "one\r\n\r\ntwo\r\n\r\nthree\r\n");
      editor.undo();
      assert.equal(buffer.getText(), "one\r\n\r\n\r\n\r\ntwo\r\n\r\n\r\nthree\r\n");
    });

    it("does not rewrite a single blank CRLF line or move its cursor", () => {
      buffer.setText("one\r\n\r\ntwo\r\n");
      buffer.clearUndoStack();
      editor.setCursorBufferPosition([1, 0]);
      const changes = [];
      buffer.onDidChange(({ changes: eventChanges }) => changes.push(...eventChanges));

      editor.collapseBlankLines();

      assert.equal(buffer.getText(), "one\r\n\r\ntwo\r\n");
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
      assert.deepEqual(changes, []);
      assert.equal(buffer.undo(), false);
    });
  });

  describe(".collapseContentSpaces()", () => {
    it("collapses repeated content spaces without changing indentation", () => {
      buffer.setText("  one    two\n \t  three  four\nfive\t  six\n    \n");
      buffer.clearUndoStack();

      editor.collapseContentSpaces();

      assert.equal(buffer.getText(), "  one two\n \t  three four\nfive\t six\n    \n");
      editor.undo();
      assert.equal(buffer.getText(), "  one    two\n \t  three  four\nfive\t  six\n    \n");
    });
  });

  describe(".deleteToNextLineContent()", () => {
    it("deletes from an empty selection through the next line's indentation", () => {
      buffer.setText("one tail\n  two\nthree");
      editor.setCursorBufferPosition([0, 3]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "onetwo\nthree");
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 3]);
    });

    it("uses the logical selection range regardless of selection direction", () => {
      buffer.setText("zero\none tail\n\t  two\nthree");
      editor.setSelectedBufferRange(
        [
          [0, 2],
          [1, 3],
        ],
        { reversed: true },
      );

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "zetwo\nthree");
    });

    it("treats a selection ending at column zero as ending on the preceding line", () => {
      buffer.setText("zero\none\n  two\nthree");
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 0],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "zeone\n  two\nthree");
    });

    it("handles multiple selections in one transaction", () => {
      buffer.setText("a tail\n  b\nc tail\n\td\ne");
      buffer.clearUndoStack();
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 1],
        ],
        [
          [2, 1],
          [2, 1],
        ],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "ab\ncd\ne");
      editor.undo();
      assert.equal(buffer.getText(), "a tail\n  b\nc tail\n\td\ne");
    });

    it("does nothing for an empty selection on the final line", () => {
      buffer.setText("one\ntwo");
      editor.setCursorBufferPosition([1, 1]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "one\ntwo");
    });

    it("deletes a non-empty final-line selection through the end of the buffer", () => {
      buffer.setText("one\ntwo tail");
      editor.setSelectedBufferRange([
        [1, 1],
        [1, 3],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "one\nt");
    });
  });

  describe(".joinLines()", () => {
    describe("when no text is selected", () => {
      describe("when the line below isn't empty", () => {
        it("joins the line below with the current line separated by a space and moves the cursor to the start of line that was moved up", () => {
          editor.setCursorBufferPosition([0, Infinity]);
          editor.insertText("  ");
          editor.setCursorBufferPosition([0]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(0),
            "var quicksort = function () { var sort = function(items) {",
          );
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 29]);
        });
      });

      describe("when the line below is empty", () => {
        it("deletes the line below and moves the cursor to the end of the line", () => {
          editor.setCursorBufferPosition([9]);
          editor.joinLines();
          assert.equal(editor.lineTextForBufferRow(9), "  };");
          assert.equal(
            editor.lineTextForBufferRow(10),
            "  return sort(Array.apply(this, arguments));",
          );
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [9, 4]);
        });
      });

      describe("when the cursor is on the last row", () => {
        it("does nothing", () => {
          editor.setCursorBufferPosition([Infinity, Infinity]);
          editor.joinLines();
          assert.equal(editor.lineTextForBufferRow(12), "};");
        });
      });

      describe("when the line is empty", () => {
        it("joins the line below with the current line with no added space", () => {
          editor.setCursorBufferPosition([10]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(10),
            "return sort(Array.apply(this, arguments));",
          );
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [10, 0]);
        });
      });
    });

    describe("when text is selected", () => {
      describe("when the selection does not span multiple lines", () => {
        it("joins the line below with the current line separated by a space and retains the selected text", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [0, 3],
          ]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(0),
            "var quicksort = function () { var sort = function(items) {",
          );
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [0, 1],
            [0, 3],
          ]);
        });
      });

      describe("when the selection spans multiple lines", () => {
        it("joins all selected lines separated by a space and retains the selected text", () => {
          editor.setSelectedBufferRange([
            [9, 3],
            [12, 1],
          ]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(9),
            "  }; return sort(Array.apply(this, arguments)); };",
          );
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
            [9, 3],
            [9, 49],
          ]);
        });
      });
    });
  });

  for (const [kind, pair] of [
    ["surrogate pair characters", "\uD835\uDF97"],
    ["variation sequence character pairs", "\u2714\uFE0E"],
  ]) {
    describe("when the editor contains " + kind, () => {
      for (const [command, label, start] of [
        ["backspace", "backspaces", "moveToBottom"],
        ["delete", "deletes", "moveToTop"],
      ]) {
        it("correctly " + label + " over them", () => {
          editor.setText(pair.repeat(3));
          editor[start]();
          for (const remaining of [2, 1, 0]) {
            editor[command]();
            assert.equal(editor.getText(), pair.repeat(remaining));
          }
        });
      }
      it("correctly moves over them", () => {
        editor.setText(pair.repeat(3) + "\n");
        editor.moveToTop();
        for (const target of [
          [0, 2],
          [0, 4],
          [0, 6],
          [1, 0],
        ]) {
          editor.moveRight();
          assert.deepEqual(editor.getCursorBufferPosition().toArray(), target);
        }
        for (const target of [
          [0, 6],
          [0, 4],
          [0, 2],
          [0, 0],
        ]) {
          editor.moveLeft();
          assert.deepEqual(editor.getCursorBufferPosition().toArray(), target);
        }
      });
    });
  }

  describe(".setIndentationForBufferRow", () => {
    describe("when the editor uses soft tabs but the row has hard tabs", () => {
      it("only replaces whitespace characters", () => {
        editor.setSoftWrapped(true);
        editor.setText("\t1\n\t2");
        editor.setCursorBufferPosition([0, 0]);
        editor.setIndentationForBufferRow(0, 2);
        assert.equal(editor.getText(), "    1\n\t2");
      });
    });

    describe("when the indentation level is a non-integer", () => {
      it("does not throw an exception", () => {
        editor.setSoftWrapped(true);
        editor.setText("\t1\n\t2");
        editor.setCursorBufferPosition([0, 0]);
        editor.setIndentationForBufferRow(0, 2.1);
        assert.equal(editor.getText(), "    1\n\t2");
      });
    });
  });

  describe(".normalizeTabsInBufferRange()", () => {
    it("normalizes tabs depending on the editor's soft tab/tab length settings", () => {
      editor.setTabLength(1);
      editor.setSoftTabs(true);
      editor.setText("\t\t\t");
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [0, 1],
      ]);
      assert.equal(editor.getText(), " \t\t");

      editor.setTabLength(2);
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [Infinity, Infinity],
      ]);
      assert.equal(editor.getText(), "     ");

      editor.setSoftTabs(false);
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [Infinity, Infinity],
      ]);
      assert.equal(editor.getText(), "     ");
    });
  });
});
