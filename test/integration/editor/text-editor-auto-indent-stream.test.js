const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");
const { autoIndentRanges } = require("../../../src/editor/operations/auto-indent");

describe("Streamed editor indentation", () => {
  let editor;
  afterEach(() => {
    return editor?.destroy();
  });
  function create(text, options = {}) {
    editor = new TextEditor({
      buffer: new TextBuffer(text),
      autoHeight: false,
      softTabs: true,
      tabLength: 4,
      ...options,
    });
    return editor.getBuffer();
  }
  it("indents thousands of plain rows atomically using virtual preceding indentation", async (t) => {
    const text = "  seed\n" + "       value\n\n".repeat(3000);
    const buffer = create(text);
    editor.setSelectedBufferRange([
      [1, 0],
      [6000, 0],
    ]);
    const selection = editor.getSelectedBufferRange();
    buffer.clearUndoStack();
    t.mock.method(buffer, "lineForRow", () => {
      throw new Error("Whole-line read");
    });
    const result = await editor.autoIndentSelectedRows();
    assert.equal(result.changed, true);
    assert.equal(buffer.getText(), "  seed\n" + "  value\n  \n".repeat(2999) + "  value\n\n");
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRange(), selection);
    assert.equal(buffer.undo(), false);
  });
  it("matches sequential None indentation over sparse ranges and retained tab prefixes", async () => {
    const initial = "  seed\n \tvalue\n\u00a0blank\n\n   other\n\tvalue\n x\n";
    for (const softTabs of [true, false])
      for (const preserveLeadingWhitespace of [false, true]) {
        const reference = new TextEditor({
          buffer: new TextBuffer(initial),
          softTabs,
          tabLength: 4,
          autoHeight: false,
        });
        const rows = [1, 2, 3, 5, 6];
        reference.autoIndentBufferRowsAtRows(rows, { preserveLeadingWhitespace });
        const expected = reference.getText();
        reference.destroy();
        const buffer = create(initial, { softTabs });
        await autoIndentRanges(
          editor,
          [
            [1, 3],
            [5, 6],
          ],
          { preserveLeadingWhitespace },
        );
        assert.equal(buffer.getText(), expected);
        editor.destroy();
      }
  });
  it("cancels a pending stream without changing text, markers or history", async () => {
    const text = "  seed\n" + "value\n".repeat(10000);
    const buffer = create(text);
    const controller = new AbortController();
    const promise = autoIndentRanges(editor, [[1, 10000]], { signal: controller.signal });
    controller.abort();
    let error;
    try {
      await promise;
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.name, "AbortError");
    assert.equal(buffer.getText(), text);
    assert.equal(buffer.undo(), false);
  });
  it("rejects partial or malformed provider streams before publishing any edit", async (t) => {
    for (const batch of [
      [[0, 2]],
      [
        [0, 2],
        [0, 3],
      ],
      [
        [0, 2],
        [1, NaN],
      ],
    ]) {
      const buffer = create("x\ny");
      t.mock.method(buffer.getLanguageMode(), "scanSuggestedIndentation", () =>
        (async function* () {
          yield batch;
        })(),
      );
      let failed = false;
      try {
        await autoIndentRanges(editor, [[0, 1]]);
      } catch {
        failed = true;
      }
      assert.equal(failed, true);
      assert.equal(buffer.getText(), "x\ny");
      assert.equal(buffer.undo(), false);
      editor.destroy();
    }
  });
  it("changes the prefix of a line larger than the native string limit", () => {
    const buffer = create("");
    let source = new PieceTree("data".repeat(1024));
    while (source.length <= 536870888)
      source = source.replace(source.length, source.length, source);
    buffer.setTextInRange(buffer.getRange(), source);
    buffer.clearUndoStack();
    editor.applyIndentationLevels(new Map([[0, 2]]));
    assert.equal(buffer.getLength(), source.length + 8);
    assert.equal(buffer.getTextSnapshot().slice(0, 12), "        data");
    editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(source), true);
  });
  it("refuses millions of cursors before changing the original selection", () => {
    const buffer = create("x\n".repeat(10000));
    editor.selectAll();
    const selection = editor.getSelectedBufferRange();
    assert.throws(() => editor.splitSelectionsIntoLines());
    assert.equal(editor.getSelections().length, 1);
    assert.deepEqual(editor.getSelectedBufferRange(), selection);
    assert.equal(buffer.undo(), false);
  });
  it("coalesces a column-zero Tab cursor with a row-prefix edit", async () => {
    const text = "word\n".repeat(6000);
    const buffer = create(text);
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 0],
      ],
      [
        [0, 1],
        [5000, 0],
      ],
    ]);
    const original = editor.getSelectedBufferRanges();
    await editor.indent({ autoIndent: false });
    assert.equal(buffer.lineForRow(0), "        word");
    assert.equal(buffer.lineForRow(1), "    word");
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), original);
  });
  it("plans a single enormous row without asking for a line string", async (t) => {
    const buffer = create("  first\n" + "word".repeat(300000));
    const before = buffer.getTextSnapshot();
    editor.setCursorBufferPosition([1, 0]);
    t.mock.method(buffer, "lineForRow", () => {
      throw new Error("Whole-line read");
    });
    await editor.autoIndentSelectedRows();
    assert.equal(buffer.getTextSnapshot().slice(8, 16), "  wordwo");
    assert.equal(editor.isBufferRowCommented(1), false);
    editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(before), true);
  });
  it("leaves text intact when a string callback throws or exceeds its input budget", (t) => {
    const buffer = create("small");
    editor.selectAll();
    assert.throws(
      () =>
        editor.replaceSelectedText({}, () => {
          throw new Error("failed callback");
        }),
      { message: "failed callback" },
    );
    assert.equal(buffer.getText(), "small");
    const source = new PieceTree("x".repeat(8 * 1024 * 1024 + 1));
    buffer.setTextInRange(buffer.getRange(), source);
    buffer.clearUndoStack();
    editor.selectAll();
    const callback = t.mock.fn();
    assert.throws(() => editor.replaceSelectedText({}, callback));
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(buffer.getTextSnapshot().equals(source), true);
    assert.equal(buffer.undo(), false);
  });
  it("declines optional tab detection when a syntax query reaches its budget", (t) => {
    const buffer = create("  word");
    const query = t.mock.method(buffer.getLanguageMode(), "isRowCommented", () => {
      throw Object.assign(new Error("bounded query"), { code: "ERR_SYNTAX_QUERY_BUDGET" });
    });
    assert.equal(editor.usesSoftTabs(), undefined);
    query.mock.mockImplementation(() => {
      throw new Error("unrelated failure");
    });
    assert.throws(() => editor.usesSoftTabs(), { message: "unrelated failure" });
  });
});
