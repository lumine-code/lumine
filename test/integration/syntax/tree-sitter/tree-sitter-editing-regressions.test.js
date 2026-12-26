const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Tree-sitter editing and history", () => {
  let editor;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, undoGroupingInterval: 10000 });
  });
  afterEach(() => {
    return editor?.destroy();
  });

  async function settle() {
    await editor.whenGrammarSettled();
    await editor.autoIndentAtTransactionEndPromise;
    await editor.whenGrammarSettled();
  }
  async function start(text) {
    editor.setText(text);
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
    await settle();
    editor.getBuffer().historyProvider.clearUndoStack();
  }
  const screen = () =>
    editor.displayLayer
      .getScreenLines(0, editor.getScreenLineCount())
      .map((line) => ({ text: line.lineText, tags: [...line.tags] }));

  it("keeps repeated spaces grouped across asynchronous indentation checks", async () => {
    const original = "value = 1\n";
    await start(original);
    editor.setCursorBufferPosition([0, 9]);
    for (let i = 0; i < 4; i++) {
      editor.insertText(" ", { groupUndo: true });
      await settle();
    }
    assert.equal(editor.getText(), "value = 1    \n");
    editor.undo();
    await settle();
    assert.equal(editor.getText(), original);
  });

  it("groups repeated newline commands including asynchronous indentation", async () => {
    const original = "def work():\n    value = 1\n";
    await start(original);
    editor.setCursorBufferPosition([1, 13]);
    for (let i = 0; i < 4; i++) {
      lumine.commands.dispatch(editor.getElement(), "editor:newline");
      await settle();
    }
    assert.equal(editor.getLineCount(), 7);
    editor.undo();
    await settle();
    assert.equal(editor.getText(), original);
  });

  it("restores rendered highlights after multicursor newlines and undo", async () => {
    const original =
      "# %% First\r\nvalue = 1\r\nprint(r'''hello\r\nworld''')\r\n# %% Next\r\nother = 2\r\nprint('done')\r\n";
    await start(original);
    const before = screen();
    editor.setSelectedBufferRanges([
      [
        [1, 0],
        [1, 0],
      ],
      [
        [5, 0],
        [5, 0],
      ],
      [
        [6, 0],
        [6, 0],
      ],
    ]);
    editor.insertNewline();
    screen();
    await settle();
    editor.undo();
    screen();
    await settle();
    assert.equal(editor.getText(), original);
    const mode = editor.getBuffer().getLanguageMode();
    assert.ok(mode.tree);
    for (const layer of mode.getAllLanguageLayers()) assert.ok(layer.tree);
    assert.deepEqual(screen(), before);
  });

  it("restores highlights when a burst is undone before parsing completes", async () => {
    const original = "# %% First\r\nvalue = 1\r\n# %% Next\r\nother = 2\r\n";
    await start(original);
    const before = screen();
    editor.setSelectedBufferRanges([
      [
        [1, 0],
        [1, 0],
      ],
      [
        [3, 0],
        [3, 0],
      ],
    ]);
    for (let i = 0; i < 20; i++) {
      editor.insertText(" ", { groupUndo: true });
      screen();
    }
    editor.undo();
    screen();
    await settle();
    assert.equal(editor.getText(), original);
    assert.deepEqual(screen(), before);
  });

  it("does not apply delayed indentation after a newline burst has been undone", async () => {
    const original = "def work():\r\n    value = 1\r\n    return value\r\n";
    await start(original);
    const before = screen();
    editor.setCursorBufferPosition([1, 13]);
    for (let i = 0; i < 12; i++) {
      lumine.commands.dispatch(editor.getElement(), "editor:newline");
      screen();
    }
    editor.undo();
    screen();
    await settle();
    assert.equal(editor.getText(), original);
    assert.deepEqual(screen(), before);
  });

  it("reuses fold query windows when commenting and uncommenting a whole document", async (t) => {
    const original = "# %% Code\n" + "value = max(1, 2)\n".repeat(1800);
    await start(original);
    const mode = editor.getBuffer().getLanguageMode();
    mode.ensureQueriesForLayersSync("foldsQuery");
    const layer = mode
      .getAllInjectionLayers()
      .find((item) => item.grammar.scopeName === "source.python");
    const query = layer.queries.foldsQuery;
    t.mock.method(query, "captures");
    for (let i = 0; i < 2; i++) {
      query.captures.mock.resetCalls();
      editor.selectAll();
      editor.toggleLineCommentsInSelection();
      await settle();
      // Off-screen fold warming is optional under the shared budget. Ask for
      // the viewport's folds before checking reuse of their query windows.
      for (let row = 0; row < 80; row++) mode.isFoldableAtRowForRendering(row);
      assert.ok(query.captures.mock.callCount() > 0);
      assert.ok(query.captures.mock.callCount() < 20);
    }
    assert.equal(editor.getText(), original);
  });

  it("publishes commented Python scopes before the editing command returns", async (t) => {
    const original = [
      "@cdb.limit",
      "def get(ls):",
      "    item = sof.limit(ls).find(",
      "        name = 'nodes_dissup',",
      "        idcs = [11975],",
      "        comp = lambda b, i: b.d_z < i.d_z,",
      "        grps = [21, 22, 23, 24],",
      "    )",
      "    v_max = ls.meta['val']/3.6 if ls.meta['val']>2 else dyn.parsed['t',1,1].v_max",
      "    return dict(d_z_Ed=item.d_z, v_max=v_max)",
      "",
    ].join("\r\n");
    await start(original);
    screen();
    const mode = editor.getBuffer().getLanguageMode();
    mode.syncTimeoutMicros = 1000000;
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.method(mode, "parseAsync");
    editor.selectAll();
    editor.toggleLineCommentsInSelection();
    assert.equal(mode.parseAsync.mock.callCount(), 0);
    assert.equal(mode.publicationPending, false);
    const painted = screen().filter((line) => line.text.trim());
    assert.equal(painted.length, 10);
    for (const line of painted) assert.ok(line.tags.filter((tag) => tag < 0).length > 2);
    for (let row = 0; row < 10; row++) {
      const column = editor.lineTextForBufferRow(row).indexOf("#");
      const scopes = editor.scopeDescriptorForBufferPosition([row, column]).getScopesArray();
      assert.equal(
        scopes.some((scope) => scope.startsWith("comment.")),
        true,
      );
    }
  });
});
