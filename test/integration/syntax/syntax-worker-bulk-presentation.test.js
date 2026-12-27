const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

describe("Worker presentation during atomic source edits", () => {
  for (const scope of ["source.python", "source.python.ipy"])
    for (const operation of [
      "stream",
      "stream-tracked",
      "replace-all",
      "replace-all-tracked",
      "independent-127",
      "independent-128",
      "independent-256",
    ])
      it(`retains unchanged token roles before publication, undo and redo: ${scope} ${operation}`, async (t) => {
        await lumine.packages.activatePackage("language-python");
        if (scope.endsWith("ipy")) await lumine.packages.activatePackage("language-ipython");
        const service = new Service(lumine.grammars);
        const editor = lumine.workspace.buildTextEditor();
        const buffer = editor.getBuffer();
        const source = 'value = "old"; untouched = 42\n'.repeat(300);
        editor.setText(source);
        const trackedSources = [];
        if (operation.endsWith("-tracked")) {
          const layer = buffer.addMarkerLayer({
            trackRanges(entries) {
              trackedSources.push(buffer.getTextSnapshot());
              return entries.map(({ id }) => ({ id, range: buffer.getRange() }));
            },
          });
          layer.markRange(buffer.getRange(), { invalidate: "never" });
        }
        const mode = new WorkerMode({
          buffer,
          grammar: lumine.grammars.grammarForScopeName(scope),
          service,
        });
        buffer.setLanguageMode(mode);
        const tokens = () => editor.tokensForScreenRow(64, { highlightingOwner: editor });
        try {
          await editor.whenGrammarSettled();
          mode.requestHighlighting(editor, [[60, 70]]);
          await mode.refresh();
          const before = tokens();
          assert.ok(before.length > 5);
          const refresh = t.mock.method(mode, "refresh", async () => {});
          buffer.clearUndoStack();
          const count = operation.startsWith("stream") ? 256 : Number(operation.split("-")[1]);
          const edits = Array.from({ length: count }, (_, row) => ({
            range: [
              [row, 9],
              [row, 12],
            ],
            text: "new",
          }));
          if (operation.startsWith("stream")) await buffer.applyTextEdits(edits);
          else if (operation.startsWith("replace-all"))
            await buffer.replaceAllMatches(/old/g, "new");
          else buffer.setTextInIndependentRanges(edits);
          if (operation.endsWith("-tracked")) {
            assert.equal(trackedSources.length, operation.startsWith("stream") ? 256 : 300);
            assert.ok(
              trackedSources[0]
                .slice(0, source.indexOf("\n") * 2 + 2)
                .includes('value = "new"; untouched = 42\nvalue = "old"'),
            );
            assert.equal(trackedSources.at(-1).equals(buffer.getTextSnapshot()), true);
          }
          const expected = before.map((token) => ({
            ...token,
            text: token.text === "old" ? "new" : token.text,
          }));
          assert.deepEqual(tokens(), expected);
          await new Promise(requestAnimationFrame);
          assert.deepEqual(tokens(), expected);
          editor.undo();
          assert.equal(editor.getText(), source);
          assert.deepEqual(tokens(), before);
          await new Promise(requestAnimationFrame);
          assert.deepEqual(tokens(), before);
          editor.redo();
          assert.deepEqual(tokens(), expected);
          refresh.mock.restore();
          await editor.whenGrammarSettled();
          await mode.refresh();
          assert.deepEqual(tokens(), expected);
        } finally {
          editor.destroy();
          await service.dispose();
        }
      });

  it("keeps unchanged roles during grouped moves and their history before the worker replies", async (t) => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor({ autoIndent: false });
    const buffer = editor.getBuffer();
    const prefix = 'value = "',
      symbol = "👩🏽‍💻",
      suffix = '"; untouched = 42\r\n';
    const count = 128;
    const source = (prefix + symbol + "old" + suffix).repeat(count);
    const changed = (prefix + "old" + symbol + suffix).repeat(count);
    editor.setText(source);
    const mode = new WorkerMode({
      buffer,
      grammar: lumine.grammars.grammarForScopeName("source.python.ipy"),
      service,
    });
    buffer.setLanguageMode(mode);
    const paint = () => {
      const tokens = editor.tokensForScreenRow(64, { highlightingOwner: editor });
      return tokens.flatMap((token) => Array(token.text.length).fill(token.scopes));
    };
    try {
      await editor.whenGrammarSettled();
      mode.requestHighlighting(editor, [[60, 70]]);
      await mode.refresh();
      const before = paint();
      assert.ok(new Set(before.map((scopes) => scopes.join(" "))).size > 4);
      const column = prefix.length + symbol.length;
      editor.setSelectedBufferRanges(
        Array.from({ length: count }, (_, row) => [
          [row, column],
          [row, column + 3],
        ]),
        { autoscroll: false },
      );
      const refresh = t.mock.method(mode, "refresh", async () => {});
      for (const action of ["moveSelectionLeft", "undo", "redo"]) {
        editor[action]();
        assert.equal(editor.getText(), action === "undo" ? source : changed);
        assert.deepEqual(paint(), before);
        await new Promise(requestAnimationFrame);
        assert.deepEqual(paint(), before);
      }
      refresh.mock.restore();
      await editor.whenGrammarSettled();
      await mode.refresh();
      assert.deepEqual(paint(), before);
    } finally {
      editor.destroy();
      await service.dispose();
    }
  });

  it("translates retained rows across multiline source edits and grouped history", async (t) => {
    await lumine.packages.activatePackage("language-python");
    const service = new Service(lumine.grammars);
    const editor = lumine.workspace.buildTextEditor(),
      buffer = editor.getBuffer();
    editor.setText('head = 1\nkeep = "colored"\ntail = 3\n');
    const mode = new WorkerMode({
      buffer,
      grammar: lumine.grammars.grammarForScopeName("source.python"),
      service,
    });
    buffer.setLanguageMode(mode);
    const tokens = (row) => editor.tokensForScreenRow(row, { highlightingOwner: editor });
    try {
      await editor.whenGrammarSettled();
      mode.requestHighlighting(editor, [[0, 3]]);
      await mode.refresh();
      const before = tokens(1);
      t.mock.method(mode, "refresh", async () => {});
      buffer.clearUndoStack();
      await buffer.applyTextEdits([
        {
          range: [
            [0, 7],
            [0, 8],
          ],
          text: "2\nextra = 4",
        },
      ]);
      assert.deepEqual(tokens(2), before);
      buffer.append("# more\n");
      buffer.groupLastChanges();
      editor.undo();
      assert.deepEqual(tokens(1), before);
      editor.redo();
      assert.deepEqual(tokens(2), before);
    } finally {
      editor.destroy();
      await service.dispose();
    }
  });
});
