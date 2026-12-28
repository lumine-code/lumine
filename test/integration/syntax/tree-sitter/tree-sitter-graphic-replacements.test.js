const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterParser = require("../../../../src/syntax/tree-sitter/parser");
const grammarPath = require.resolve("language-text/grammars/text.json");
const config = require("@lumine-code/season").readFileSync(grammarPath);
const analysis = require.resolve("../../../../spec/fixtures/syntax-worker-analysis.js");

describe("Tree-sitter dense graphic replacements", () => {
  const editors = [];
  let execution, grammar;

  beforeEach(() => {
    execution = lumine.grammars.syntaxExecution;
  });
  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
    grammar?.deactivate();
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });

  function register(owner, optIn = true) {
    lumine.grammars.syntaxExecution = owner;
    const treeSitter = { ...config.treeSitter };
    if (optIn) treeSitter.interchangeableAsciiGraphicCharacters = true;
    else delete treeSitter.interchangeableAsciiGraphicCharacters;
    grammar = new TreeSitterGrammar(lumine.grammars, grammarPath, {
      ...config,
      treeSitter,
      scopeName: "text.graphic-test",
      fileTypes: [],
      injectionNames: [],
    });
    grammar.activate();
  }

  function document(value) {
    return Array.from(
      { length: 129 },
      (_, i) => `item_${i}=${value};\r\ncontext ${i} ${".".repeat(170)}`,
    ).join("\n");
  }

  async function build(text) {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.setText(text);
    assert.ok(lumine.grammars.assignLanguageMode(editor.getBuffer(), grammar.scopeName));
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode();
    assert.equal(!!mode.asynchronousSyntax, lumine.grammars.syntaxExecution === "worker");
    if (!mode.asynchronousSyntax) mode.syncTimeoutMicros = mode.editTimeoutMicros = 1000000;
    return editor;
  }

  async function inspect(editor) {
    await editor.whenGrammarSettled();
    const scopes = await editor.getScopeDescriptorsForBufferPositions([
      [0, 3],
      [128, 5],
      [257, 12],
    ]);
    return {
      tree: await editor.analyzeSyntax(analysis, "structure"),
      children: await editor.analyzeSyntax(analysis, "rootChildren"),
      scopes: scopes.map((scope) => scope.getScopesArray()),
    };
  }

  for (const owner of ["inline", "worker"]) {
    it(`matches fresh ${owner} trees, text and scopes through undo and redo`, async (t) => {
      register(owner);
      const initial = document("0"),
        updated = document("~");
      const editor = await build(initial);
      const buffer = editor.getBuffer();
      const original = await inspect(editor);
      const expected = await inspect(await build(updated));
      const mode = buffer.getLanguageMode();
      const previous = mode.tree?.rootNode;
      const reuse = t.mock.method(TreeSitterParser, "reuseAsciiGraphics");
      await new Promise((resolve) => setImmediate(resolve));
      buffer.setTextViaDiff(updated);
      assert.deepEqual(await inspect(editor), expected);
      if (owner === "inline") {
        assert.ok(reuse.mock.calls.some((call) => call.result));
        assert.equal(mode.tree.revision, buffer.getTextRevision());
        assert.ok(previous.text === initial);
        assert.ok(mode.tree.rootNode.text === updated);
      }
      assert.ok(buffer.undo());
      assert.deepEqual(await inspect(editor), original);
      assert.ok(buffer.redo());
      assert.deepEqual(await inspect(editor), expected);
    });
  }

  it("reparses embedded languages even when the host can reuse graphic characters", async (t) => {
    register("inline");
    await lumine.packages.activatePackage("language-javascript");
    const point = lumine.grammars.addInjectionPoint(grammar.scopeName, {
      type: "line",
      language: (node) => (node.startPosition.row === 0 ? "javascript" : null),
      content: (node) => node,
      includeChildren: true,
    });
    t.after(() => point.dispose());
    const editor = await build(document("0"));
    assert.ok(editor.languageMode.rootLanguageLayer.hasInjectionDescendants());
    const reuse = t.mock.method(TreeSitterParser, "reuseAsciiGraphics");
    const updated = document("x");
    editor.getBuffer().setTextViaDiff(updated);
    const actual = await inspect(editor);
    assert.ok(actual.tree.some((layer) => layer.scope === "source.js"));
    assert.deepEqual(actual, await inspect(await build(updated)));
    assert.equal(reuse.mock.callCount(), 0);
  });

  it("requires the grammar to opt in", async (t) => {
    register("inline", false);
    const editor = await build(document("x"));
    const reuse = t.mock.method(TreeSitterParser, "reuseAsciiGraphics");
    editor.getBuffer().setTextViaDiff(document("!"));
    await editor.whenGrammarSettled();
    assert.equal(reuse.mock.callCount(), 0);
    assert.ok(editor.languageMode.tree.rootNode.text === document("!"));
  });

  it("reparses whitespace, non-ASCII and width changes", async (t) => {
    register("inline");
    const editor = await build(document("x"));
    const reuse = t.mock.method(TreeSitterParser, "reuseAsciiGraphics");
    for (const value of [" ", "!", "\t", "ą", "zz"]) {
      const updated = document(value);
      editor.getBuffer().setTextViaDiff(updated);
      assert.deepEqual(await inspect(editor), await inspect(await build(updated)));
    }
    assert.ok(reuse.mock.callCount() > 0);
    assert.ok(reuse.mock.calls.every((call) => call.result === null));
  });
});
