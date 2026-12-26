const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("None grammar syntax analysis boundary", () => {
  const analysis = path.join(
    require("node:path").resolve(__dirname, "../../../spec"),
    "fixtures/syntax-worker-analysis.js",
  );
  const absentAnalysis = path.join(
    require("node:path").resolve(__dirname, "../../../spec"),
    "fixtures/no-analysis-for-none.js",
  );
  let editor, split, execution;

  beforeEach(async () => {
    execution = lumine.grammars.syntaxExecution;
    const pkg = await lumine.packages.activatePackage("language-javascript");
    await pkg.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("const before = 1;\n");
  });

  afterEach(() => {
    split?.destroy();
    split = null;
    editor.destroy();
    lumine.grammars.syntaxExecution = execution;
  });

  for (const backend of ["inline", "worker"]) {
    it(`does not load an analysis module or read None source with the ${backend} backend`, async (t) => {
      lumine.grammars.syntaxExecution = backend;
      lumine.grammars.assignLanguageMode(editor, lumine.grammars.nullGrammar.scopeName);
      const read = t.mock.method(editor.getBuffer(), "getText");
      await Promise.resolve(editor.analyzeSyntax(absentAnalysis, "scan")).then((result) =>
        assert.deepEqual(result, null),
      );
      await Promise.resolve(editor.getBuffer().analyzeSyntax(absentAnalysis, "scan")).then(
        (result) => assert.deepEqual(result, null),
      );
      assert.equal(read.mock.callCount(), 0);
    });

    it(`cancels old analysis and resumes from current source across split views with ${backend}`, async () => {
      lumine.grammars.syntaxExecution = backend;
      lumine.grammars.assignLanguageMode(editor, "source.js");
      split = editor.copy();
      await editor.whenGrammarSettled();
      const previous = editor.getBuffer().getLanguageMode();
      let started;
      const entered = new Promise((resolve) => (started = resolve));
      const pending = editor.analyzeSyntax(analysis, "waitForCancellation", null, {
        onChunk: () => started(),
      });
      await entered;
      lumine.grammars.assignLanguageMode(split, lumine.grammars.nullGrammar.scopeName);
      assert.equal(split.getGrammar(), lumine.grammars.nullGrammar);
      assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);
      await Promise.resolve(pending).then((result) => assert.deepEqual(result, null));
      if (backend === "worker") {
        assert.equal(previous.session.closed, true);
        assert.equal(
          [...previous.service.sessions.values()].some(
            (entry) => entry.buffer === editor.getBuffer(),
          ),
          false,
        );
      }
      editor.getBuffer().append("const after = 2;\n");
      await Promise.resolve(split.analyzeSyntax(absentAnalysis, "scan")).then((result) =>
        assert.deepEqual(result, null),
      );
      lumine.grammars.assignLanguageMode(split, "source.js");
      const result = await editor.analyzeSyntax(analysis, "summary");
      assert.equal(result.text, "const before = 1;\nconst after = 2;\n");
      assert.equal(result.type, "const");
      assert.notEqual(editor.getBuffer().getLanguageMode(), previous);
      assert.equal(split.getGrammar(), editor.getGrammar());
      if (backend === "worker") {
        assert.notEqual(editor.getBuffer().getLanguageMode().session.id, previous.session.id);
      }
    });
  }
});
