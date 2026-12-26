const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { autoIndentRanges } = require("../../../src/editor/operations/auto-indent");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

describe("Streamed editor grammar indentation", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-javascript");
  });
  for (const worker of [false, true]) {
    it(`publishes one exact undo step from ${worker ? "worker" : "inline"} grammar batches`, async (t) => {
      const service = worker ? new Service(lumine.grammars) : null;
      const editor = lumine.workspace.buildTextEditor({
        autoHeight: false,
        tabLength: 2,
        softTabs: true,
      });
      const original = "function work() {\nif (ready) {\n" + "value();\n".repeat(40) + "}\n}\n";
      const expected =
        "function work() {\n  if (ready) {\n" + "    value();\n".repeat(40) + "  }\n}\n";
      try {
        editor.setText(original);
        const buffer = editor.getBuffer();
        if (worker)
          buffer.setLanguageMode(
            new WorkerMode({
              buffer,
              grammar: lumine.grammars.grammarForScopeName("source.js"),
              service,
            }),
          );
        else lumine.grammars.assignLanguageMode(buffer, "source.js");
        await editor.whenGrammarSettled();
        buffer.clearUndoStack();
        const changes = t.mock.fn();
        const subscription = buffer.onDidChange(changes);
        const result = await autoIndentRanges(editor, [[0, buffer.getLastRow()]]);
        subscription.dispose();
        assert.equal(result.changed, true);
        assert.equal(editor.getText(), expected);
        assert.equal(changes.mock.callCount(), 1);
        editor.undo();
        assert.equal(editor.getText(), original);
        assert.equal(buffer.undo(), false);
        editor.redo();
        assert.equal(editor.getText(), expected);
      } finally {
        editor.destroy();
        await service?.dispose();
      }
    });
  }
});
