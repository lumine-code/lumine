const { test } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

test("only ordered splices can opt into small worker batches", () => {
  const worker = WorkerMode.prototype;
  const inline = require("../../../src/syntax/tree-sitter/language-mode").prototype;
  for (const count of [7, 8, 127, 128]) {
    assert.equal(worker.canBatchTextChanges(count, true), count >= 8);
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
