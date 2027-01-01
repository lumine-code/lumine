const { test } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

test("only ordered splices and distinct selection rows can lower the worker batch threshold", () => {
  const worker = WorkerMode.prototype;
  const inline = require("../../../src/syntax/tree-sitter/language-mode").prototype;
  for (const count of [7, 8, 63, 64, 127, 128]) {
    assert.equal(worker.canBatchTextChanges(count, true), count >= 8);
    assert.equal(worker.canBatchTextChanges(count, false, true), count >= 64);
    assert.equal(inline.canBatchTextChanges(count, false, true), count >= 128);
    assert.equal(worker.canBatchTextChanges(count), count >= 128);
    assert.equal(inline.canBatchTextChanges(count, true), count >= 128);
    assert.equal(inline.canBatchTextChanges(count), count >= 128);
  }
});

for (const count of [127, 128]) {
  test(
    "joining CRLF rows publishes " + count + " ordered splices with current tokens",
    async (t) => {
      await lumine.packages.activatePackage("language-python");
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor();
      const lines = Array(65).fill("a=1;");
      if (count === 127) lines[12] = "";
      const source = lines.join("\r\n");
      const expected = lines.filter(Boolean).join(" ");
      try {
        editor.setText(source);
        editor.setSoftWrapped(false);
        const buffer = editor.getBuffer();
        const mode = new WorkerMode({
          buffer,
          grammar: lumine.grammars.grammarForScopeName("source.python"),
          service,
        });
        buffer.setLanguageMode(mode);
        const refresh = async () => {
          await editor.whenGrammarSettled();
          mode.requestHighlighting(editor, [[0, editor.getLastBufferRow()]]);
          await mode.refresh();
        };
        const paint = () =>
          Array.from({ length: editor.getLineCount() }, (_, row) =>
            editor.tokensForScreenRow(row, { highlightingOwner: editor }),
          );
        await refresh();
        const before = paint();
        assert.ok(before[0].length > 2);
        const batch = t.mock.method(mode, "bufferDidChangeBatch");
        buffer.clearUndoStack();
        editor.selectAll();
        editor.joinLines();
        assert.equal(editor.getText(), expected);
        assert.equal(batch.mock.callCount(), 1);
        const [, actualCount, changes] = batch.mock.calls[0].arguments;
        assert.equal(actualCount, count);
        assert.equal(changes.length, count);
        let replay = source;
        for (const { startIndex, oldEndIndex, oldText, newText } of changes) {
          assert.equal(replay.slice(startIndex, oldEndIndex), oldText);
          replay = replay.slice(0, startIndex) + newText + replay.slice(oldEndIndex);
        }
        assert.equal(replay, expected);
        const immediate = paint();
        editor.undo();
        assert.equal(editor.getText(), source);
        assert.deepEqual(paint(), before);
        editor.redo();
        assert.equal(editor.getText(), expected);
        assert.deepEqual(paint(), immediate);
        await refresh();
        assert.deepEqual(paint(), immediate);
        editor.undo();
        await refresh();
        assert.deepEqual(paint(), before);
      } finally {
        editor.destroy();
        await service.dispose();
      }
    },
  );
}

for (const count of [64, 127, 128]) {
  test(
    "a column of " + count + " Python edits keeps its markers and syntax through undo",
    async (t) => {
      await lumine.packages.activatePackage("language-python");
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor({ autoIndent: false });
      try {
        const source = Array(count).fill('code = "x" + name').join("\r\n");
        editor.setText(source);
        editor.setSoftWrapped(false);
        const buffer = editor.getBuffer();
        const mode = new WorkerMode({
          buffer,
          grammar: lumine.grammars.grammarForScopeName("source.python"),
          service,
        });
        buffer.setLanguageMode(mode);
        const refresh = async () => {
          await editor.whenGrammarSettled();
          mode.requestHighlighting(editor, [[0, editor.getLastBufferRow()]]);
          await mode.refresh();
        };
        const rows = (fn) => Array.from({ length: count }, (_, row) => fn(row));
        const paint = () =>
          rows((row) => editor.tokensForScreenRow(row, { highlightingOwner: editor }));
        await refresh();
        const before = paint();
        assert.ok(
          before.every((tokens) => tokens.length > 2),
          "highlighted initial lines",
        );
        const layer = editor.addMarkerLayer();
        layer.setRangeTracker(
          (ranges, change) => {
            const shift = change.newRange.end.column - change.oldRange.end.column;
            return ranges.map(({ id, range }) => ({
              id,
              range: [range.start, [range.end.row, range.end.column + shift]],
            }));
          },
          { changesOnly: true },
        );
        const markers = rows((row) =>
          layer.markBufferRange(
            [
              [row, 0],
              [row, 4],
            ],
            { exclusive: true, invalidate: "never" },
          ),
        );
        const cursors = (column) =>
          rows((row) => [
            [row, column],
            [row, column],
          ]);
        const check = (column, length) => {
          assert.deepEqual(
            editor.getSelectedBufferRanges().map((range) => range.serialize()),
            cursors(column),
          );
          assert.deepEqual(
            markers.map((marker) => marker.getBufferRange().serialize()),
            rows((row) => [
              [row, 0],
              [row, length],
            ]),
          );
          assert.ok(
            markers.every((marker) => marker.isValid()),
            "all tracked words remain valid",
          );
        };
        const batch = t.mock.method(mode, "bufferDidChangeBatch");
        buffer.clearUndoStack();
        editor.setSelectedBufferRanges(cursors(2));
        editor.insertText("ł");
        assert.equal(batch.mock.callCount(), 1);
        const [, actualCount, changes] = batch.mock.calls[0].arguments;
        assert.equal(actualCount, count);
        assert.equal(changes.length, count);
        check(3, 5);
        const expected = source.replaceAll("code", "cołde");
        assert.equal(editor.getText(), expected);
        const painted = paint();
        assert.equal(
          painted.map((tokens) => tokens.map((token) => token.text).join("")).join("\r\n"),
          expected,
        );
        await refresh();
        assert.deepEqual(paint(), painted);
        editor.undo();
        check(2, 4);
        assert.equal(editor.getText(), source);
        await refresh();
        assert.deepEqual(paint(), before);
        editor.redo();
        check(3, 5);
        assert.equal(editor.getText(), expected);
        await refresh();
        assert.deepEqual(paint(), painted);
      } finally {
        editor.destroy();
        await service.dispose();
      }
    },
  );
}
