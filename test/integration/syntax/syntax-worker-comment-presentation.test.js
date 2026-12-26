const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");

describe("Worker comment typing presentation", () => {
  beforeEach(async () => {
    for (const name of ["language-python", "language-ipython", "language-javascript"])
      await lumine.packages.activatePackage(name);
  });

  for (const [scope, text] of [
    ["source.python", "# kombinacje efektów oddziaływań"],
    ["source.python.ipy", "# kombinacje efektów oddziaływań"],
    ["source.js", "// a comment"],
  ]) {
    it(`colors appended characters before any worker repaint in ${scope}`, async (t) => {
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor();
      const grammar = lumine.grammars.grammarForScopeName(scope);
      editor.setText(text);
      const mode = new WorkerMode({ buffer: editor.getBuffer(), grammar, service });
      editor.getBuffer().setLanguageMode(mode);
      const paint = (row = 0) => editor.tokensForScreenRow(row, { highlightingOwner: editor });
      try {
        await editor.whenGrammarSettled();
        mode.requestHighlighting(editor, [[0, 1]]);
        await mode.refresh();
        assert.equal(
          paint()
            .at(-1)
            .scopes.some((scope) => scope.includes("syntax--comment")),
          true,
        );
        editor.setCursorBufferPosition([0, Infinity]);
        editor.getBuffer().clearUndoStack();
        // Hold only worker paint: no fast reply can hide an uncolored frame.
        const refresh = t.mock.method(mode, "refresh", async () => {});
        for (const letter of ["x", "ą", " ", "z"]) {
          editor.insertText(letter);
          assert.equal(
            paint()
              .at(-1)
              .scopes.some((scope) => scope.includes("syntax--comment")),
            true,
          );
          await new Promise(requestAnimationFrame);
          assert.equal(
            paint()
              .at(-1)
              .scopes.some((scope) => scope.includes("syntax--comment")),
            true,
          );
        }
        editor.undo();
        assert.equal(
          paint()
            .at(-1)
            .scopes.some((scope) => scope.includes("syntax--comment")),
          true,
        );
        editor.insertText("\n");
        editor.insertText("next");
        assert.equal(
          paint(1)
            .at(-1)
            .scopes.some((scope) => scope.includes("syntax--comment")),
          false,
        );
        refresh.mock.restore();
        await editor.whenGrammarSettled();
        await mode.refresh();
        const fresh = lumine.workspace.buildTextEditor();
        try {
          fresh.setText(editor.getText());
          fresh.getBuffer().setLanguageMode(
            new InlineMode({
              buffer: fresh.getBuffer(),
              grammar,
              grammars: lumine.grammars,
              config: lumine.config,
            }),
          );
          await fresh.whenGrammarSettled();
          for (let row = 0; row < editor.getLineCount(); row++)
            assert.deepEqual(paint(row), fresh.tokensForScreenRow(row));
        } finally {
          fresh.destroy();
        }
      } finally {
        editor.destroy();
        await service.dispose();
      }
    });
  }
});
