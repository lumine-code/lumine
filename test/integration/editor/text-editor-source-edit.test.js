const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");

describe("Snapshot-backed editor operations", () => {
  let editor;
  afterEach(() => editor?.destroy());

  function hugeSource() {
    let text = new PieceTree("abc\n".repeat(1024));
    while (text.length <= 536870888) text = text.replace(text.length, text.length, text);
    return text;
  }

  it("duplicates a selection larger than the runtime string limit with exact undo", (testContext) => {
    const source = hugeSource();
    const buffer = new TextBuffer();
    buffer.setTextInRange(buffer.getRange(), source, { normalizeLineEndings: false });
    buffer.setPreferredLineEnding("\n");
    buffer.clearUndoStack();
    editor = new TextEditor({ buffer, softWrapped: false, autoHeight: false });
    editor.selectAll();
    const range = editor.getSelectedBufferRange();
    testContext.mock.method(
      editor,
      "getTextInBufferRange",
      mockResults.throws("Whole-selection materialization"),
    );
    editor.duplicateLines();
    const duplicated = buffer.getTextSnapshot();
    assert.equal(duplicated.length, source.length * 2);
    assert.equal(duplicated.subtext(0, source.length).equals(source), true);
    assert.equal(duplicated.subtext(source.length).equals(source), true);
    assert.deepEqual(editor.getSelectedBufferRange(), range.translate([source.lineCount - 1, 0]));
    editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(source), true);
    assert.deepEqual(editor.getSelectedBufferRange(), range);
    editor.redo();
    assert.equal(buffer.getTextSnapshot().equals(duplicated), true);
  });

  it("retains duplicate-line normalization and the missing final newline", () => {
    const buffer = new TextBuffer("first\r\nsecond\nlast");
    buffer.setPreferredLineEnding("\r\n");
    editor = new TextEditor({ buffer });
    editor.selectAll();
    editor.duplicateLines();
    assert.equal(buffer.getText(), "first\r\nsecond\nlast\r\nfirst\r\nsecond\r\nlast");
    editor.undo();
    assert.equal(buffer.getText(), "first\r\nsecond\nlast");
  });
  it("normalizes a large duplicate cooperatively and maps reversed selections across lone CRs", async () => {
    const text = "head\r" + "x".repeat(1048577) + "\rtail";
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    buffer.setPreferredLineEnding("\n");
    editor.setSelectedBufferRange(
      [
        [0, 1],
        [0, text.length - 1],
      ],
      { reversed: true },
    );
    const originalRange = editor.getSelectedBufferRange();
    buffer.clearUndoStack();
    const pending = editor.duplicateLines();
    assert.equal(typeof pending.then, "function");
    assert.equal(buffer.getLength(), text.length);
    await pending;
    assert.equal(buffer.getText(), text + "\n" + text.replace(/\r/g, "\n"));
    assert.deepEqual(
      editor.getSelectedBufferRange(),
      new (require("../../../src/text/range"))([1, 1], [3, 3]),
    );
    assert.equal(editor.getLastSelection().isReversed(), true);
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRange(), originalRange);
    editor.redo();
    assert.deepEqual(
      editor.getSelectedBufferRange(),
      new (require("../../../src/text/range"))([1, 1], [3, 3]),
    );
  });
  it("cancels large duplicate normalization when the selection moves", async () => {
    const text = "x\r".repeat(600000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    buffer.setPreferredLineEnding("\n");
    editor.selectAll();
    const pending = editor.duplicateLines();
    editor.setCursorBufferPosition([0, 0]);
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(buffer.getText(), text);
    assert.equal(buffer.undo(), false);
  });
  it("publishes normalized copies of separate selections using original source offsets", async () => {
    const line = "x".repeat(1048577) + "\rz";
    const text = "prefix\n" + line + "\nend\n";
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    buffer.setPreferredLineEnding("\n");
    editor.setSelectedBufferRanges([
      [
        [0, 1],
        [0, 4],
      ],
      [
        [1, 0],
        [1, line.length],
      ],
    ]);
    const before = editor.getSelectedBufferRanges();
    await editor.duplicateLines();
    assert.equal(
      buffer.getText(),
      "prefix\nprefix\n" + line + "\n" + line.replace(/\r/g, "\n") + "\nend\n",
    );
    assert.deepEqual(editor.getSelectedBufferRanges(), [
      new (require("../../../src/text/range"))([1, 1], [1, 4]),
      new (require("../../../src/text/range"))([3, 0], [4, 1]),
    ]);
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
  });
  it("rejects a prepared source edit when a will-change observer invalidates its owner", async () => {
    const buffer = new TextBuffer("original");
    editor = new TextEditor({ buffer, autoHeight: false });
    let current = true;
    const subscription = buffer.onWillChange(() => {
      current = false;
    });
    try {
      await assert.rejects(
        buffer.applyTextEdits(
          [
            {
              range: [
                [0, 0],
                [0, 1],
              ],
              text: "X",
            },
          ],
          { isCurrent: () => current },
        ),
        { code: "ERR_STALE_EDIT" },
      );
      assert.equal(buffer.getText(), "original");
      assert.equal(buffer.undo(), false);
    } finally {
      subscription.dispose();
    }
  });
  it("cancels empty edit batches before consuming the rest of a no-match scan", async () => {
    const buffer = new TextBuffer("unchanged");
    editor = new TextEditor({ buffer });
    const controller = new AbortController();
    let visited = 0;
    async function* batches() {
      for (let i = 0; i < 10000; i++) {
        visited++;
        controller.abort();
        yield [];
      }
    }
    await assert.rejects(buffer.applyTextEdits(batches(), { signal: controller.signal }), {
      name: "AbortError",
    });
    assert.equal(visited, 1);
    assert.equal(buffer.getText(), "unchanged");
  });
  it("applies a source diff whose exact inserted span exceeds the native string limit", () => {
    const source = hugeSource();
    const buffer = new TextBuffer("prefix\n");
    editor = new TextEditor({ buffer, autoHeight: false });
    const expected = source.replace(0, 0, "prefix\n");
    buffer.setTextViaDiff(expected);
    assert.equal(buffer.getTextSnapshot().equals(expected), true);
    editor.undo();
    assert.equal(buffer.getText(), "prefix\n");
    editor.redo();
    assert.equal(buffer.getTextSnapshot().equals(expected), true);
  });

  it("normalizes snapshot endings across piece boundaries including lone CR and Unicode", () => {
    const buffer = new TextBuffer("before\n");
    editor = new TextEditor({ buffer });
    let source = new PieceTree("x".repeat(65535) + "\r");
    source = source.replace(source.length, source.length, "\n😀\r\nz\rx\n\r");
    buffer.setPreferredLineEnding("\n");
    const inserted = buffer.append(source);
    const text = buffer.getTextInRange(inserted);
    assert.equal(text, "x".repeat(65535) + "\n😀\nz\nx\n\n");
    assert.equal(source.slice(65535), "\r\n😀\r\nz\rx\n\r");
    const captured = buffer.getTextSnapshotInRange([
      [1, 65535],
      [2, 2],
    ]);
    assert.equal(captured.toString(), "\n😀");
    buffer.append("later");
    assert.equal(captured.toString(), "\n😀");
  });

  it("applies independent source replacements over huge deleted ranges without reading their strings", (testContext) => {
    const buffer = new TextBuffer();
    editor = new TextEditor({ buffer, autoHeight: false });
    const source = hugeSource();
    buffer.setTextInRange(buffer.getRange(), source, { normalizeLineEndings: false });
    buffer.clearUndoStack();
    testContext.mock.method(
      buffer,
      "getTextInRange",
      mockResults.throws("Whole-range string read"),
    );
    assert.equal(
      buffer.setTextInIndependentRanges([{ range: buffer.getRange(), text: source }]),
      false,
    );
    const tail = source.subtext(source.length - 8);
    buffer.setTextInIndependentRanges([{ range: buffer.getRange(), text: tail }]);
    assert.equal(buffer.getTextSnapshot().equals(tail), true);
    editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(source), true);
    buffer.setTextInIndependentRanges([{ range: buffer.getRange(), text: "" }]);
    assert.equal(buffer.getLength(), 0);
    editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(source), true);
  });

  it("streams edits with scalar CRLF marker semantics and restores them with undo", async () => {
    const text = "a\rb\ncd\r\nef\n";
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    const scalar = new TextBuffer(text);
    const range = [
      [0, 1],
      [2, 1],
    ];
    const marker = buffer.markRange(range, { invalidate: "touch" });
    const expectedMarker = scalar.markRange(range, { invalidate: "touch" });
    const edits = [
      {
        range: [
          [0, 2],
          [0, 3],
        ],
        text: "",
      },
      {
        range: [
          [1, 1],
          [1, 2],
        ],
        text: "\r",
      },
    ];
    const source = buffer.getTextSnapshot();
    let delta = 0;
    for (const edit of edits) {
      const start = source.offsetAt({ row: edit.range[0][0], column: edit.range[0][1] });
      const end = source.offsetAt({ row: edit.range[1][0], column: edit.range[1][1] });
      scalar.setTextInRange(
        [
          scalar.positionForCharacterIndex(start + delta),
          scalar.positionForCharacterIndex(end + delta),
        ],
        edit.text,
        { normalizeLineEndings: false },
      );
      delta += edit.text.length - (end - start);
    }
    await buffer.applyTextEdits(edits);
    assert.equal(buffer.getText(), scalar.getText());
    assert.deepEqual(marker.getRange(), expectedMarker.getRange());
    assert.equal(marker.isValid(), expectedMarker.isValid());
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(
      marker.getRange(),
      new (require("../../../src/text/range"))(range[0], range[1]),
    );
    scalar.destroy();
  });

  it("discards cancelled or invalid edit streams without publishing a partial prefix", async () => {
    const buffer = new TextBuffer("a\nb\nc\n");
    editor = new TextEditor({ buffer, autoHeight: false });
    const original = buffer.getTextSnapshot();
    const controller = new AbortController();
    async function* cancelled() {
      yield {
        range: [
          [0, 0],
          [0, 1],
        ],
        text: "x",
      };
      controller.abort();
      yield {
        range: [
          [1, 0],
          [1, 1],
        ],
        text: "y",
      };
    }
    await assert.rejects(buffer.applyTextEdits(cancelled(), { signal: controller.signal }), {
      name: "AbortError",
    });
    assert.equal(buffer.getTextSnapshot().equals(original), true);
    await assert.rejects(
      buffer.applyTextEdits([
        {
          range: [
            [1, 0],
            [1, 1],
          ],
          text: "x",
        },
        {
          range: [
            [0, 0],
            [0, 1],
          ],
          text: "y",
        },
      ]),
    );
    assert.equal(buffer.getTextSnapshot().equals(original), true);
  });

  it("indents and outdents many selected rows atomically while preserving empty lines and undo", async () => {
    const text = "a\r\n\n  b\n".repeat(2000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 2, softTabs: true });
    editor.selectAll();
    const before = editor.getSelectedBufferRange();
    buffer.clearUndoStack();
    await editor.indentSelectedRows();
    assert.equal(buffer.getText(), "  a\r\n\n    b\n".repeat(2000));
    await editor.outdentSelectedRows();
    assert.equal(buffer.getText(), text);
    editor.undo();
    assert.equal(buffer.getText(), "  a\r\n\n    b\n".repeat(2000));
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRange(), before);
  });

  it("keeps mixed bulk Tab selections and inline cursor indentation in one undo operation", async () => {
    const text = "  word\n".repeat(6000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 2, softTabs: true });
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [5000, 0],
      ],
      [
        [5500, 0],
        [5500, 0],
      ],
    ]);
    const original = editor.getSelectedBufferRanges();
    buffer.clearUndoStack();
    await editor.indent({ autoIndent: false });
    const after = editor.getSelectedBufferRanges();
    assert.equal(buffer.lineForRow(0), "    word");
    assert.equal(buffer.lineForRow(5000), "  word");
    assert.equal(buffer.lineForRow(5500), "    word");
    assert.deepEqual(after[1], new (require("../../../src/text/range"))([5500, 4], [5500, 4]));
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), original);
    editor.redo();
    assert.deepEqual(editor.getSelectedBufferRanges(), after);
  });

  it("counts overlapping row indents once per hint across separated cursors", async () => {
    const text = "  word\n".repeat(4200);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 2, softTabs: true });
    const ranges = [
      [
        [0, 0],
        [0, 0],
      ],
      [
        [0, 3],
        [0, 4],
      ],
      [
        [2, 0],
        [2, 0],
      ],
      [
        [2, 3],
        [2, 4],
      ],
      [
        [2, 5],
        [2, 6],
      ],
      [
        [3, 0],
        [3, 0],
      ],
      [
        [4, 0],
        [4160, 0],
      ],
      [
        [4170, 0],
        [4170, 0],
      ],
    ];
    editor.setSelectedBufferRanges(ranges.reverse());
    const mode = buffer.getLanguageMode();
    mode.suggestedIndentForBufferRowsAtRows = (rows) => {
      assert.deepEqual(rows, [0, 2, 3, 4170]);
      return new Map([
        [0, 5],
        [2, 5],
        [3, 5],
        [4170, undefined],
      ]);
    };
    const before = editor.getSelectedBufferRanges();
    buffer.clearUndoStack();
    await editor.indent({ autoIndent: true });
    for (const row of [0, 2, 3]) assert.equal(buffer.lineForRow(row), "          word");
    for (const row of [4, 4159, 4170]) assert.equal(buffer.lineForRow(row), "    word");
    assert.equal(buffer.lineForRow(4160), "  word");
    const after = editor.getSelectedBufferRanges();
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
    editor.redo();
    assert.deepEqual(editor.getSelectedBufferRanges(), after);
  });

  it("cancels mixed indentation after a deferred hint without publishing partial edits", async () => {
    const text = "\tword\r\n".repeat(4200);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 4, softTabs: false });
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [4100, 0],
      ],
      [
        [4150, 0],
        [4150, 0],
      ],
    ]);
    const before = editor.getSelectedBufferRanges();
    const layers = Object.keys(buffer.markerLayers);
    const controller = new AbortController();
    const hints = Promise.withResolvers();
    buffer.getLanguageMode().suggestedIndentForBufferRowsAtRows = () => hints.promise;
    const operation = editor.indent({ autoIndent: true, signal: controller.signal });
    controller.abort();
    hints.resolve(new Map([[4150, 4]]));
    await assert.rejects(operation, { name: "AbortError" });
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
    assert.deepEqual(Object.keys(buffer.markerLayers), layers);
  });

  it("collapses newline runs across source chunks without consuming retained blank-line markers", async () => {
    const text = "x".repeat(32766) + "\r\n\r\n\r\n\r\n" + "a\r\n\n\r\r\nb".repeat(5000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    const marker = buffer.markPosition([1, 0], { invalidate: "touch" });
    const expected = text.replace(/(?:\r\n|\n|\r(?!\n)){3,}/g, (run) =>
      run
        .match(/\r\n|\n|\r/g)
        .slice(0, 2)
        .join(""),
    );
    await editor.collapseBlankLines();
    assert.equal(buffer.getText(), expected);
    assert.equal(marker.isValid(), true);
    assert.deepEqual(marker.getStartPosition(), new (require("../../../src/text/point"))(1, 0));
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("collapses content spaces across chunks while retaining every indentation prefix", async () => {
    const text =
      "x".repeat(32767) +
      "    y\n" +
      " \t   one    two\t   three\r\n\t   \r\n\u00a0    four\n".repeat(2000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    const expected = text
      .split("\n")
      .map((line) => {
        const indent = line.match(/^[ \t]*/)[0];
        return indent + line.slice(indent.length).replace(/ {2,}/g, " ");
      })
      .join("\n");
    await editor.collapseContentSpaces();
    assert.equal(buffer.getText(), expected);
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("collapses several runs synchronously without rereading a long row after each edit", (testContext) => {
    const indent = " \t" + " ".repeat(8193);
    const word = "文😀".repeat(4096);
    const text = indent + word + "   one  two    three\r\n" + indent + "\r\n\u00a0    four";
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    testContext.mock.method(buffer, "lineForRow", mockResults.throws("Whole-line read"));

    editor.collapseContentSpaces();
    assert.equal(
      buffer.getText(),
      indent + word + " one two three\r\n" + indent + "\r\n\u00a0 four",
    );
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("shares the tab-aligned comment column across long synchronous rows and blank lines", (testContext) => {
    const tail = " ".repeat(8193) + "文".repeat(8192);
    const text = " \t" + tail + "\r\n   two\r\n\t ";
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 4, softTabs: true });
    testContext.mock.method(buffer, "lineForRow", mockResults.throws("Whole-line read"));
    const options = { commentStrings: { commentStartString: "//" } };

    editor.toggleLineCommentsForBufferRows(0, 2, options);
    assert.equal(buffer.getText(), " \t// " + tail + "\r\n   // two\r\n   // ");
    editor.toggleLineCommentsForBufferRows(0, 2, options);
    assert.equal(buffer.getText(), " \t" + tail + "\r\n   two\r\n   ");
    editor.undo();
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("keeps cursors inside synchronous block comments and skips long Unicode whitespace", (testContext) => {
    const indent = " \u00a0".repeat(4097);
    const body = "文😀".repeat(4096);
    const row = indent + body;
    const text = row + "\r\n" + row;
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    editor.setCursorBufferPosition([0, row.length]);
    editor.addCursorAtBufferPosition([1, row.length]);
    const original = editor.getCursorBufferPositions();
    testContext.mock.method(buffer, "lineForRow", mockResults.throws("Whole-line read"));
    const options = { commentStrings: { commentStartString: "/*", commentEndString: "*/" } };

    editor.toggleLineCommentsInSelection(options);
    const commented = indent + "/* " + body + " */";
    assert.equal(buffer.getText(), commented + "\r\n" + commented);
    assert.deepEqual(
      editor.getCursorBufferPositions(),
      original.map((point) => point.translate([0, 3])),
    );
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getCursorBufferPositions(), original);

    buffer.setText(commented + indent + "\r\n" + commented + " extra");
    editor.toggleLineCommentsForBufferRows(0, 0, options);
    editor.toggleLineCommentsForBufferRows(1, 1, options);
    assert.equal(buffer.getText(), row + indent + "\r\n" + commented + " extra");
  });

  it("comments large row ranges with exact indentation and one undo without retaining line strings", async (testContext) => {
    const text = "\talpha\r\n    beta\n  \n".repeat(2000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, tabLength: 4, softTabs: true });
    const options = { commentStrings: { commentStartString: "//" } };
    const readLine = buffer.lineForRow.bind(buffer);
    testContext.mock.method(buffer, "lineForRow", (row) => {
      if (buffer.lineLengthForRow(row) > 4096) throw new Error("Unbounded line read");
      return readLine(row);
    });
    await editor.toggleLineCommentsForBufferRows(0, 5999, options);
    const commented = "\t// alpha\r\n    // beta\n    // \n".repeat(2000);
    assert.equal(buffer.getText(), commented);
    await editor.toggleLineCommentsForBufferRows(0, 5999, options);
    assert.equal(buffer.getText(), "\talpha\r\n    beta\n    \n".repeat(2000));
    editor.undo();
    assert.equal(buffer.getText(), commented);
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("adds and removes block delimiters around a line above the string limit", async (testContext) => {
    let source = new PieceTree("text".repeat(8192));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    const buffer = new TextBuffer();
    buffer.setTextInRange(buffer.getRange(), source, { normalizeLineEndings: false });
    editor = new TextEditor({ buffer, autoHeight: false });
    editor.selectAll();
    const options = {
      commentStrings: { commentStartString: "/*", commentEndString: "*/" },
      correctSelection: true,
      selection: editor.getLastSelection(),
    };
    testContext.mock.method(buffer, "lineForRow", mockResults.throws("Whole-line reads forbidden"));
    await editor.toggleLineCommentsForBufferRows(0, 0, options);
    assert.equal(buffer.getLength(), source.length + 6);
    assert.equal(buffer.getTextSnapshot().slice(0, 7), "/* text");
    assert.equal(buffer.getTextSnapshot().slice(buffer.getLength() - 7), "text */");
    assert.deepEqual(
      editor.getSelectedBufferRange(),
      new (require("../../../src/text/range"))([0, 3], [0, source.length + 3]),
    );
    await editor.toggleLineCommentsForBufferRows(0, 0, options);
    assert.equal(buffer.getTextSnapshot().equals(source), true);
  });

  it("comments separate large selections in one atomic history entry", async () => {
    const text = "word\n".repeat(16000);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false });
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [5000, 0],
      ],
      [
        [10000, 0],
        [15000, 0],
      ],
    ]);
    buffer.clearUndoStack();
    await editor.toggleLineCommentsInSelection({ commentStrings: { commentStartString: "//" } });
    assert.equal(buffer.lineForRow(0), "// word");
    assert.equal(buffer.lineForRow(5000), "word");
    assert.equal(buffer.lineForRow(10000), "// word");
    assert.equal(buffer.lineForRow(15000), "word");
    editor.undo();
    assert.equal(buffer.getText(), text);
  });

  it("corrects every cursor inside a grouped long-row block comment", async () => {
    const text = "x".repeat(1048577);
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, autoHeight: false, unwrappedLineLengthLimit: Infinity });
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 4],
      ],
      [
        [0, text.length],
        [0, text.length],
      ],
    ]);
    const original = editor.getSelectedBufferRanges();
    buffer.clearUndoStack();
    await editor.toggleLineCommentsInSelection({
      commentStrings: { commentStartString: "/*", commentEndString: "*/" },
    });
    const selections = editor.getSelectedBufferRanges();
    assert.deepEqual(selections[0], new (require("../../../src/text/range"))([0, 3], [0, 7]));
    assert.deepEqual(
      selections[1],
      new (require("../../../src/text/range"))([0, text.length + 3], [0, text.length + 3]),
    );
    editor.undo();
    assert.equal(buffer.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRanges(), original);
  });
});
