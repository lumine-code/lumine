const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../src/text-editor");
const { Range } = require("../../src/text-buffer");
const { PieceTree } = require("../../src/text-model");

describe("Selection", () => {
  let buffer, editor, selection;

  beforeEach(() => {
    buffer = lumine.project.bufferForPathSync("sample.js");
    editor = new TextEditor({ buffer, tabLength: 2 });
    selection = editor.getLastSelection();
  });

  afterEach(() => {
    return buffer.destroy();
  });

  describe(".copy() indentation metadata", () => {
    it("copies a tiny fragment beyond the string limit without materializing its line prefix", (t) => {
      let source = new PieceTree("x".repeat(32768));
      while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH + 6) {
        source = source.replace(source.length, source.length, source);
      }
      source = source.replace(0, 0, " \t ");
      source = source.replace(source.length - 6, source.length, "needle");
      const range = new Range([0, source.length - 6], [0, source.length]);
      t.mock.method(selection, "isEmpty", () => false);
      t.mock.method(selection, "getBufferRange", () => range);
      t.mock.method(buffer, "getTextSnapshot", () => source);
      const read = t.mock.method(editor, "getTextInRange", (value) => {
        const requested = Range.fromObject(value);
        assert.deepEqual(requested, range);
        return source.slice(requested.start.column, requested.end.column);
      });
      const clipboard = { write: t.mock.fn() };

      selection.copy(false, false, clipboard);

      assert.equal(read.mock.callCount(), 1);
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [
          [
            "needle",
            {
              indentBasis: 1.5,
              fullLine: false,
            },
          ],
        ],
      );
    });

    for (const [text, start, end, expectedLevel] of [
      [" \t \t😀needle", 6, 12, 2],
      ["\u00a0\t needle", 3, 9, 0],
      ["  \t  tail", 2, 3, 0.5],
      [`${" ".repeat(4095)}\t  needle`, 4098, 4104, 1024.5],
    ]) {
      it(`preserves exact indentation at columns ${start}–${end} with level ${expectedLevel}`, (t) => {
        editor.setTabLength(4);
        buffer.setText(text);
        selection.setBufferRange([
          [0, start],
          [0, end],
        ]);
        const clipboard = { write: t.mock.fn() };

        selection.copy(false, false, clipboard);

        assert.deepEqual(
          clipboard.write.mock.calls.map((call) => call.arguments),
          [
            [
              text.slice(start, end),
              {
                indentBasis: expectedLevel,
                fullLine: false,
              },
            ],
          ],
        );
      });
    }
  });

  describe(".deleteSelectedText()", () => {
    describe("when nothing is selected", () => {
      it("deletes nothing", () => {
        selection.setBufferRange([
          [0, 3],
          [0, 3],
        ]);
        selection.deleteSelectedText();
        assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
      });
    });

    describe("when one line is selected", () => {
      it("deletes selected text and clears the selection", () => {
        selection.setBufferRange([
          [0, 4],
          [0, 14],
        ]);
        selection.deleteSelectedText();
        assert.equal(buffer.lineForRow(0), "var = function () {");

        const endOfLine = buffer.lineForRow(0).length;
        selection.setBufferRange([
          [0, 0],
          [0, endOfLine],
        ]);
        selection.deleteSelectedText();
        assert.equal(buffer.lineForRow(0), "");

        assert.ok(selection.isEmpty());
      });
    });

    describe("when multiple lines are selected", () => {
      it("deletes selected text and clears the selection", () => {
        selection.setBufferRange([
          [0, 1],
          [2, 39],
        ]);
        selection.deleteSelectedText();
        assert.equal(buffer.lineForRow(0), "v;");
        assert.ok(selection.isEmpty());
      });
    });

    describe("when the cursor precedes the tail", () => {
      it("deletes selected text and clears the selection", () => {
        selection.cursor.setScreenPosition([0, 13]);
        selection.selectToScreenPosition([0, 4]);

        selection.delete();
        assert.equal(buffer.lineForRow(0), "var  = function () {");
        assert.ok(selection.isEmpty());
      });
    });
  });

  describe(".isReversed()", () => {
    it("returns true if the cursor precedes the tail", () => {
      selection.cursor.setScreenPosition([0, 20]);
      selection.selectToScreenPosition([0, 10]);
      assert.ok(selection.isReversed());

      selection.selectToScreenPosition([0, 25]);
      assert.ok(!selection.isReversed());
    });
  });

  describe(".selectLine(row)", () => {
    describe("when passed a row", () => {
      it("selects the specified row", () => {
        selection.setBufferRange([
          [2, 4],
          [3, 4],
        ]);
        selection.selectLine(5);
        assert.deepEqual(selection.getBufferRange().serialize(), [
          [5, 0],
          [6, 0],
        ]);
      });
    });

    describe("when not passed a row", () => {
      it("selects all rows spanned by the selection", () => {
        selection.setBufferRange([
          [2, 4],
          [3, 4],
        ]);
        selection.selectLine();
        assert.deepEqual(selection.getBufferRange().serialize(), [
          [2, 0],
          [4, 0],
        ]);
      });
    });
  });

  describe("when the selection's range is moved", () => {
    it("does not report range changes for marker metadata or an empty marker's tail", (t) => {
      selection.cursor.setBufferPosition([0, 1]);
      selection.marker.clearTail();
      const rangeChanged = t.mock.fn();
      const editorRangeChanged = t.mock.fn();
      selection.onDidChangeRange(rangeChanged);
      editor.onDidChangeSelectionRange(editorRangeChanged);

      selection.marker.setProperties({ kind: "selection" });
      selection.marker.plantTail();
      selection.marker.clearTail();
      assert.equal(rangeChanged.mock.callCount(), 0);
      assert.equal(editorRangeChanged.mock.callCount(), 0);

      selection.cursor.setBufferPosition([0, 2]);
      assert.equal(rangeChanged.mock.callCount(), 1);
      assert.equal(editorRangeChanged.mock.callCount(), 1);
    });

    it("continues to report a marker validity change with unchanged positions", (t) => {
      const rangeChanged = t.mock.fn();
      selection.onDidChangeRange(rangeChanged);
      const marker = selection.marker.bufferMarker;
      marker.update(marker.getRange(), { valid: false });

      assert.equal(rangeChanged.mock.callCount(), 1);
      const event = rangeChanged.mock.calls.at(-1).arguments[0];
      assert.deepEqual(event.newBufferRange, event.oldBufferRange);
      assert.equal(selection.marker.isValid(), false);
    });

    it("notifies ::onDidChangeRange observers", (t) => {
      selection.setBufferRange([
        [2, 0],
        [2, 10],
      ]);
      const changeScreenRangeHandler = t.mock.fn();
      selection.onDidChangeRange(changeScreenRangeHandler);
      buffer.insert([2, 5], "abc");
      assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
      assert.notEqual(changeScreenRangeHandler.mock.calls.at(-1).arguments[0], undefined);
    });

    it("reports the final range after a cursor observer moves it reentrantly", () => {
      selection.setBufferRange([
        [0, 0],
        [0, 0],
      ]);
      const rangeEvents = [];
      selection.onDidChangeRange((event) => rangeEvents.push(event));
      let movedReentrantly = false;
      editor.onDidChangeCursorPosition(({ cursor }) => {
        if (!movedReentrantly) {
          movedReentrantly = true;
          cursor.setBufferPosition([0, 2]);
        }
      });

      selection.selectRight();

      assert.deepEqual(selection.getBufferRange().serialize(), [
        [0, 0],
        [0, 2],
      ]);
      assert.deepEqual(rangeEvents[rangeEvents.length - 1].newBufferRange.serialize(), [
        [0, 0],
        [0, 2],
      ]);
    });
  });

  describe("when only the selection's tail is moved (regression)", () => {
    it("notifies ::onDidChangeRange observers", (t) => {
      selection.setBufferRange(
        [
          [2, 0],
          [2, 10],
        ],
        { reversed: true },
      );
      const changeScreenRangeHandler = t.mock.fn();
      selection.onDidChangeRange(changeScreenRangeHandler);

      buffer.insert([2, 5], "abc");
      assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
      assert.notEqual(changeScreenRangeHandler.mock.calls.at(-1).arguments[0], undefined);
    });
  });

  describe("when the selection is destroyed", () => {
    it("destroys its marker", () => {
      selection.setBufferRange([
        [2, 0],
        [2, 10],
      ]);
      const { marker } = selection;
      selection.destroy();
      assert.ok(marker.isDestroyed());
    });
  });

  describe(".insertText(text, options)", () => {
    it("allows pasting white space only lines when autoIndent is enabled", () => {
      selection.setBufferRange([
        [0, 0],
        [0, 0],
      ]);
      selection.insertText("    \n    \n\n", { autoIndent: true });
      assert.equal(buffer.lineForRow(0), "    ");
      assert.equal(buffer.lineForRow(1), "    ");
      assert.equal(buffer.lineForRow(2), "");
    });

    it("auto-indents if only a newline is inserted", () => {
      selection.setBufferRange([
        [2, 0],
        [3, 0],
      ]);
      selection.insertText("\n", { autoIndent: true });
      assert.equal(buffer.lineForRow(2), "  ");
    });

    it("auto-indents if only a carriage return + newline is inserted", () => {
      selection.setBufferRange([
        [2, 0],
        [3, 0],
      ]);
      selection.insertText("\r\n", { autoIndent: true });
      assert.equal(buffer.lineForRow(2), "  ");
    });

    it("does not adjust the indent of trailing lines if preserveTrailingLineIndentation is true", () => {
      selection.setBufferRange([
        [5, 0],
        [5, 0],
      ]);
      selection.insertText("      foo\n    bar\n", {
        preserveTrailingLineIndentation: true,
        indentBasis: 1,
      });
      assert.equal(buffer.lineForRow(6), "    bar");
    });
  });

  describe(".fold()", () => {
    it("folds the buffer range spanned by the selection", () => {
      selection.setBufferRange([
        [0, 3],
        [1, 6],
      ]);
      selection.fold();

      assert.deepEqual(selection.getScreenRange().serialize(), [
        [0, 4],
        [0, 4],
      ]);
      assert.deepEqual(selection.getBufferRange().serialize(), [
        [1, 6],
        [1, 6],
      ]);
      assert.equal(
        editor.lineTextForScreenRow(0),
        `var${editor.displayLayer.foldCharacter}sort = function(items) {`,
      );
      assert.equal(editor.isFoldedAtBufferRow(0), true);
    });

    it("doesn't create a fold when the selection is empty", () => {
      selection.setBufferRange([
        [0, 3],
        [0, 3],
      ]);
      selection.fold();

      assert.deepEqual(selection.getScreenRange().serialize(), [
        [0, 3],
        [0, 3],
      ]);
      assert.deepEqual(selection.getBufferRange().serialize(), [
        [0, 3],
        [0, 3],
      ]);
      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
      assert.equal(editor.isFoldedAtBufferRow(0), false);
    });
  });

  describe("within a read-only editor", () => {
    beforeEach(() => {
      editor.setReadOnly(true);
      selection.setBufferRange([
        [0, 0],
        [0, 13],
      ]);
    });

    const modifications = [
      {
        name: "insertText",
        op: (opts) => selection.insertText("yes", opts),
      },
      {
        name: "backspace",
        op: (opts) => selection.backspace(opts),
      },
      {
        name: "deleteToPreviousWordBoundary",
        op: (opts) => selection.deleteToPreviousWordBoundary(opts),
      },
      {
        name: "deleteToNextWordBoundary",
        op: (opts) => selection.deleteToNextWordBoundary(opts),
      },
      {
        name: "deleteToBeginningOfWord",
        op: (opts) => selection.deleteToBeginningOfWord(opts),
      },
      {
        name: "deleteToBeginningOfLine",
        op: (opts) => selection.deleteToBeginningOfLine(opts),
      },
      {
        name: "delete",
        op: (opts) => selection.delete(opts),
      },
      {
        name: "deleteToEndOfLine",
        op: (opts) => selection.deleteToEndOfLine(opts),
      },
      {
        name: "deleteToEndOfWord",
        op: (opts) => selection.deleteToEndOfWord(opts),
      },
      {
        name: "deleteToBeginningOfSubword",
        op: (opts) => selection.deleteToBeginningOfSubword(opts),
      },
      {
        name: "deleteToEndOfSubword",
        op: (opts) => selection.deleteToEndOfSubword(opts),
      },
      {
        name: "deleteSelectedText",
        op: (opts) => selection.deleteSelectedText(opts),
      },
      {
        name: "deleteLine",
        op: (opts) => selection.deleteLine(opts),
      },
      {
        name: "joinLines",
        op: (opts) => selection.joinLines(opts),
      },
      {
        name: "outdentSelectedRows",
        op: (opts) => selection.outdentSelectedRows(opts),
      },
      {
        name: "autoIndentSelectedRows",
        op: (opts) => selection.autoIndentSelectedRows(opts),
      },
      {
        name: "toggleLineComments",
        op: (opts) => selection.toggleLineComments(opts),
      },
      {
        name: "cutToEndOfLine",
        op: (opts) => selection.cutToEndOfLine(false, opts),
      },
      {
        name: "cutToEndOfBufferLine",
        op: (opts) => selection.cutToEndOfBufferLine(false, opts),
      },
      {
        name: "cut",
        op: (opts) => selection.cut(false, false, opts.bypassReadOnly),
      },
      {
        name: "indent",
        op: (opts) => selection.indent(opts),
      },
      {
        name: "indentSelectedRows",
        op: (opts) => selection.indentSelectedRows(opts),
      },
    ];

    describe("without bypassReadOnly", () => {
      for (const { name, op } of modifications) {
        it(`throws an error on ${name}`, () => {
          assert.throws(op);
        });
      }
    });

    describe("with bypassReadOnly", () => {
      for (const { name, op } of modifications) {
        it(`permits ${name}`, () => {
          op({ bypassReadOnly: true });
        });
      }
    });
  });
});
