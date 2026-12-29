const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const { openSampleEditor, enableJavaScript, settleEditor } = require("../../helpers/text-editor");

describe("TextEditor", () => {
  let editor, buffer;
  beforeEach(async () => {
    editor = await openSampleEditor();
    await enableJavaScript(editor);
    buffer = editor.getBuffer();
  });
  afterEach(() => settleEditor(editor));

  describe("when the buffer's language mode changes", () => {
    it("notifies onDidTokenize observers when retokenization is finished", async () => {
      const events = [];
      editor.onDidTokenize((event) => events.push(event));

      await lumine.packages.activatePackage("language-c");
      assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.c"), true);
      await editor.getBuffer().getLanguageMode().ready;
      assert.equal(events.length, 1);
    });

    it("notifies onDidChangeGrammar observers", async () => {
      const events = [];
      editor.onDidChangeGrammar((grammar) => events.push(grammar));

      await lumine.packages.activatePackage("language-c");
      assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.c"), true);
      assert.equal(events.length, 1);
      assert.equal(events[0].name, "C");
    });
  });

  describe("editor.autoIndent", () => {
    describe("when editor.autoIndent is false (default)", () => {
      describe("when `indent` is triggered", () => {
        it("does not auto-indent the line", async () => {
          editor.setCursorBufferPosition([1, 30]);
          await editor.insertText("\n ");
          assert.equal(editor.lineTextForBufferRow(2), " ");

          editor.update({ autoIndent: false });
          await editor.indent();
          assert.equal(editor.lineTextForBufferRow(2), "  ");
        });
      });
    });

    describe("when editor.autoIndent is true", () => {
      beforeEach(() => {
        return editor.update({ autoIndent: true });
      });

      describe("when `indent` is triggered", () => {
        it("auto-indents the line", async () => {
          editor.setCursorBufferPosition([1, 30]);
          await editor.insertText("\n ");
          assert.equal(editor.lineTextForBufferRow(2), " ");

          editor.update({ autoIndent: true });
          await editor.indent();
          assert.equal(editor.lineTextForBufferRow(2), "    ");
        });
      });

      describe("when a newline is added", () => {
        describe("when the line preceding the newline adds a new level of indentation", () => {
          it("indents the newline to one additional level of indentation beyond the preceding line", async () => {
            editor.setCursorBufferPosition([1, Infinity]);
            await editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
          });
        });

        describe("when the line preceding the newline doesn't add a level of indentation", () => {
          it("indents the new line to the same level as the preceding line", async () => {
            editor.setCursorBufferPosition([5, 14]);
            await editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(6), editor.indentationForBufferRow(5));
          });
        });

        describe("when the line preceding the newline is a comment", () => {
          it("maintains the indent of the commented line", async () => {
            editor.setCursorBufferPosition([0, 0]);
            await editor.insertText("    //");
            editor.setCursorBufferPosition([0, Infinity]);
            await editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(1), 2);
          });
        });

        describe("when the line preceding the newline contains only whitespace", () => {
          it("bases the new line's indentation on only the preceding line", async () => {
            editor.setCursorBufferPosition([6, Infinity]);
            await editor.insertText("\n  ");
            assert.deepEqual(editor.getCursorBufferPosition().serialize(), [7, 2]);

            await editor.insertNewline();
            assert.equal(editor.lineTextForBufferRow(8), "  ");
          });
        });

        it("does not indent the line preceding the newline", async () => {
          editor.setCursorBufferPosition([2, 0]);
          await editor.insertText("  var this-line-should-be-indented-more\n");
          assert.equal(editor.indentationForBufferRow(1), 1);

          editor.update({ autoIndent: true });
          editor.setCursorBufferPosition([2, Infinity]);
          await editor.insertText("\n");
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 1);
        });

        describe("when the cursor is before whitespace", () => {
          it("retains the whitespace following the cursor on the new line", async () => {
            editor.setText("  var sort = function() {}");
            editor.setCursorScreenPosition([0, 12]);
            await editor.insertNewline();

            assert.equal(buffer.lineForRow(0), "  var sort =");
            assert.equal(buffer.lineForRow(1), "   function() {}");
            assert.deepEqual(editor.getCursorScreenPosition().serialize(), [1, 2]);
          });
        });
      });

      describe("when inserted text begins with a closing brace", () => {
        describe("when the preceding line opens the block", () => {
          it("decreases the indentation to match that of the preceding line", async () => {
            editor.setCursorBufferPosition([1, Infinity]);
            await editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
            await editor.insertText("}");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1));
          });
        });

        describe("when the preceding line does not open the block", () => {
          it("decreases the indentation to be one level below that of the preceding line", async () => {
            editor.setCursorBufferPosition([3, Infinity]);
            await editor.insertText("\n    ");
            assert.equal(editor.indentationForBufferRow(4), editor.indentationForBufferRow(3));
            await editor.insertText("}");
            assert.equal(editor.indentationForBufferRow(4), editor.indentationForBufferRow(3) - 1);
          });

          it("doesn't break when decreasing the indentation on a row that has no indentation", async () => {
            editor.setCursorBufferPosition([12, Infinity]);
            await editor.insertText("\n}; # too many closing brackets!");
            assert.equal(editor.lineTextForBufferRow(13), "}; # too many closing brackets!");
          });
        });
      });

      describe("when inserted text does not begin a dedented syntax node", () => {
        it("does not decrease the indentation", async () => {
          editor.setCursorBufferPosition([12, 0]);
          await editor.insertText("  ");
          assert.equal(editor.lineTextForBufferRow(12), "  };");
          await editor.insertText("\t\t");
          assert.equal(editor.lineTextForBufferRow(12), "  \t\t};");
        });
      });

      describe("when the current line does not contain a dedented syntax node", () => {
        it("leaves the line unchanged", async () => {
          editor.setCursorBufferPosition([2, 4]);
          assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
          await editor.insertText("foo");
          assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
        });
      });
    });
  });

  describe("atomic soft tabs", () => {
    it("skips tab-length runs of leading whitespace when moving the cursor", () => {
      editor.update({ tabLength: 4, atomicSoftTabs: true });

      editor.setCursorScreenPosition([2, 3]);
      assert.deepEqual(editor.getCursorScreenPosition().serialize(), [2, 4]);

      editor.update({ atomicSoftTabs: false });
      editor.setCursorScreenPosition([2, 3]);
      assert.deepEqual(editor.getCursorScreenPosition().serialize(), [2, 3]);

      editor.update({ atomicSoftTabs: true });
      editor.setCursorScreenPosition([2, 3]);
      assert.deepEqual(editor.getCursorScreenPosition().serialize(), [2, 4]);
    });
  });

  describe(".duplicateLines()", () => {
    it("for each selection, duplicates all buffer lines intersected by the selection", async () => {
      await editor.foldBufferRow(4);
      editor.setCursorBufferPosition([2, 5]);
      editor.addSelectionForBufferRange(
        [
          [3, 0],
          [8, 0],
        ],
        {
          preserveFolds: true,
        },
      );

      editor.duplicateLines();

      assert.equal(
        editor.getTextInBufferRange([
          [2, 0],
          [13, 5],
        ]),
        dedent`
        if (items.length <= 1) return items;
        if (items.length <= 1) return items;
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }\
      `
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n"),
      );
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [3, 5],
            [3, 5],
          ],
          [
            [9, 0],
            [14, 0],
          ],
        ],
      );

      // folds are also duplicated
      assert.equal(editor.isFoldedAtScreenRow(5), true);
      assert.equal(editor.isFoldedAtScreenRow(7), true);
      assert.equal(
        editor.lineTextForScreenRow(7),
        `    while(items.length > 0) {${editor.displayLayer.foldCharacter}}`,
      );
      assert.equal(
        editor.lineTextForScreenRow(8),
        "    return sort(left).concat(pivot).concat(sort(right));",
      );
    });

    it("duplicates all folded lines for empty selections on lines containing folds", async () => {
      await editor.foldBufferRow(4);
      editor.setCursorBufferPosition([4, 0]);

      editor.duplicateLines();

      assert.equal(
        editor.getTextInBufferRange([
          [2, 0],
          [11, 5],
        ]),
        dedent`
        if (items.length <= 1) return items;
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
      `
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n"),
      );
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [8, 0],
        [8, 0],
      ]);
    });

    it("can duplicate the last line of the buffer", () => {
      editor.setSelectedBufferRange([
        [11, 0],
        [12, 2],
      ]);
      editor.duplicateLines();
      assert.equal(
        editor.getTextInBufferRange([
          [11, 0],
          [14, 2],
        ]),
        "  " +
          dedent`
          return sort(Array.apply(this, arguments));
        };
          return sort(Array.apply(this, arguments));
        };
      `.trim(),
      );
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [13, 0],
        [14, 2],
      ]);
    });

    it("only duplicates lines containing multiple selections once", () => {
      editor.setText(dedent`
        aaaaaa
        bbbbbb
        cccccc
        dddddd
      `);
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 2],
        ],
        [
          [0, 3],
          [0, 4],
        ],
        [
          [2, 1],
          [2, 2],
        ],
        [
          [2, 3],
          [3, 1],
        ],
        [
          [3, 3],
          [3, 4],
        ],
      ]);
      editor.duplicateLines();
      assert.equal(
        editor.getText(),
        dedent`
        aaaaaa
        aaaaaa
        bbbbbb
        cccccc
        dddddd
        cccccc
        dddddd
      `,
      );
      assert.deepEqual(
        editor.getSelectedBufferRanges().map((range) => range.serialize()),
        [
          [
            [1, 1],
            [1, 2],
          ],
          [
            [1, 3],
            [1, 4],
          ],
          [
            [5, 1],
            [5, 2],
          ],
          [
            [5, 3],
            [6, 1],
          ],
          [
            [6, 3],
            [6, 4],
          ],
        ],
      );
    });
  });
});
