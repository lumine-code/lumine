const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Synchronous warm Tree-sitter updates", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let editor;
  beforeEach(async () => {
    for (const name of ["language-python", "language-ipython", "language-gfm"]) {
      await lumine.packages.activatePackage(name);
    }
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, softTabs: true, tabLength: 4 });
  });
  afterEach(() => {
    return editor?.destroy();
  });
  async function start(text) {
    editor.setText(text);
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode();
    // An exhausted initial-load budget must not defer warm edits.
    mode.syncTimeoutMicros = 0;
    await new Promise((resolve) => setImmediate(resolve));
    testMocks.method(mode, "parseAsync");
    return mode;
  }
  function current(mode) {
    assert.equal(mode.publicationPending, false);
    assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
    for (const layer of mode.getAllLanguageLayers()) {
      assert.equal(layer.tree.revision, editor.getBuffer().getTextRevision());
      assert.equal(layer.tree.input, editor.getText());
    }
    assert.equal(mode.parseAsync.mock.callCount(), 0);
  }
  it("publishes edits, undo and redo before their methods return", async () => {
    const mode = await start("value = 1\r\n");
    const previous = mode.tree;
    editor.setCursorBufferPosition([0, 5]);
    editor.insertText("_changed");
    current(mode);
    assert.equal(previous.rootNode.text, "value = 1\r\n");
    editor.undo();
    current(mode);
    assert.equal(editor.getText(), "value = 1\r\n");
    editor.redo();
    current(mode);
    assert.equal(editor.getText(), "value_changed = 1\r\n");
  });
  it("publishes comment and uncomment scopes without a promise or repaint delay", async () => {
    const mode = await start("@cdb.limit\r\ndef get(ls):\r\n    return dict(value=ls.value)\r\n");
    editor.selectAll();
    editor.toggleLineCommentsInSelection();
    current(mode);
    assert.equal(
      editor
        .scopeDescriptorForBufferPosition([1, 2])
        .getScopesArray()
        .some((scope) => scope.startsWith("comment.")),
      true,
    );
    editor.toggleLineCommentsInSelection();
    current(mode);
    assert.equal(
      editor
        .scopeDescriptorForBufferPosition([1, 1])
        .getScopesArray()
        .some((scope) => scope.startsWith("comment.")),
      false,
    );
  });
  it("keeps warm syntax synchronous while tracking multicursor indentation", async () => {
    const mode = await start("def first():\r\n    one = 1\r\ndef second():\r\n    two = 2\r\n");
    editor.setSelectedBufferRanges([
      [
        [1, 11],
        [1, 11],
      ],
      [
        [3, 11],
        [3, 11],
      ],
    ]);
    editor.insertNewline();
    current(mode);
    await editor.whenGrammarSettled();
    current(mode);
    assert.equal(editor.lineTextForBufferRow(2), "    ");
    assert.equal(editor.lineTextForBufferRow(5), "    ");
    editor.undo();
    current(mode);
  });

  it("keeps in-transaction indentation parses incremental when repeating Enter near row 10000", async (t) => {
    const source = 'def work():\n    value = "😀"\n'.repeat(5000);
    editor.setText(source);
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode();
    mode.ensureQueriesForLayersSync("indentsQuery");
    const previous = mode.tree;
    const parse = t.mock.method(mode, "parse");
    editor.setCursorBufferPosition([9999, Infinity]);
    for (let index = 0; index < 3; index++) {
      editor.insertNewline();
      assert.equal(editor.lineTextForBufferRow(10000 + index), "    ");
      assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
    }
    const trees = parse.mock.calls.map((call) => call.result);
    assert.ok(trees.length > 3);
    assert.equal(
      trees.every((tree) => tree?.incremental === true),
      true,
    );
    assert.equal(previous.rootNode.text, source);
    assert.equal(previous.rootNode.hasChanges, false);
  });

  it("finishes bulk comment, uncomment and undo with current visible scopes despite a zero load budget", async () => {
    const mode = await start('value = "text"\r\n'.repeat(2000));
    // This asserts warm publication, not the host's ability to scan 2000
    // injection candidates within 25 ms. A preempted macOS CI runner may
    // correctly yield on that separate budget; timeout/retry specs exercise
    // that path with an advancing clock.
    mode.queryBudget = { now: () => 0 };
    editor.displayLayer.getScreenLines(800, 820);
    await editor.whenGrammarSettled();
    editor.selectAll();
    for (const commented of [true, false]) {
      editor.toggleLineCommentsInSelection();
      current(mode);
      assert.equal(mode.presentation.promise, null);
      assert.equal(
        editor
          .tokensForScreenRow(800)
          .some((token) => token.scopes.some((scope) => scope.includes("syntax--comment"))),
        commented,
      );
    }
    editor.undo();
    current(mode);
    assert.equal(
      editor
        .tokensForScreenRow(800)
        .some((token) => token.scopes.some((scope) => scope.includes("syntax--comment"))),
      true,
    );
  });
  it("creates newly needed layers synchronously when their grammar is already loaded", async () => {
    const mode = await start(
      "# %% [markdown]\n# Heading\n# %% [raw]\n# Another\n# %%\nvalue = 1\n",
    );
    editor.setTextInBufferRange(
      [
        [2, 6],
        [2, 9],
      ],
      "markdown",
    );
    current(mode);
    assert.ok(
      editor.scopeDescriptorForBufferPosition([3, 3]).getScopesArray().includes("source.gfm"),
    );
  });
  it("finishes multiline paste indentation and syntax in the same transaction", async () => {
    const original = "def work():\n    \n";
    const mode = await start(original);
    editor.setCursorBufferPosition([1, 4]);
    editor.pasteText({
      autoIndent: true,
      clipboard: { readWithMetadata: () => ({ text: "value = 1\nprint(value)\n", metadata: {} }) },
    });
    current(mode);
    assert.ok(editor.getText().includes("print(value)"));
    editor.undo();
    current(mode);
    assert.equal(editor.getText(), original);
  });

  it("preserves existing indentation when a multiline paste starts after code", async () => {
    const original = "if value:\n        work()\n";
    const mode = await start(original);
    editor.setCursorBufferPosition([1, Infinity]);
    editor.pasteText({
      autoIndent: true,
      clipboard: { readWithMetadata: () => ({ text: "; next()\n other()", metadata: {} }) },
    });
    current(mode);
    assert.equal(editor.lineTextForBufferRow(1), "        work(); next()");
    assert.equal(editor.lineTextForBufferRow(2), " other()");
    editor.undo();
    current(mode);
    assert.equal(editor.getText(), original);
  });
});
