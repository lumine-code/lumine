const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Point = require("../../../src/text/point");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("Package syntax analyses with a worker owner", () => {
  const editors = [];
  const registrations = [];
  let execution;
  beforeEach(async () => {
    execution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    for (const name of [
      "language-javascript",
      "language-html",
      "language-gfm",
      "language-hyperlink",
      "language-python",
    ])
      await lumine.packages.activatePackage(name);
  });
  afterEach(async () => {
    for (const registration of registrations.splice(0)) registration.dispose();
    for (const editor of editors.splice(0)) {
      const mode = editor.getBuffer().getLanguageMode();
      if (!editor.isDestroyed() && mode.asynchronousSyntax) await mode.refresh();
      assert.ok(!mode.error);
      editor.destroy();
    }
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });
  async function build(text, scope) {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.setText(text);
    assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), scope), true);
    await editor.whenGrammarSettled();
    assert.equal(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
    assert.equal(editor.getBuffer().getLanguageMode().rootLanguageLayer, undefined);
    return editor;
  }

  it("awaits syntax commands before displaying their result or scrolling folded content", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const editor = await build("function example() {\n  return 1;\n}\n", "source.js");
    await lumine.workspace.open(editor);
    editor.setCursorBufferPosition([1, 9]);
    const info = t.mock.method(lumine.notifications, "addInfo");
    lumine.commands.dispatch(editor.getElement(), "editor:log-cursor-syntax-tree-scope");
    await conditionPromise(() => info.mock.callCount() > 0);
    assert.equal(info.mock.calls.at(-1).arguments[0], "Syntax tree at Cursor");
    assert.ok(info.mock.calls.at(-1).arguments[1].detail.includes("number"));
    editor.setCursorBufferPosition([0, 5]);
    const scrollStates = [];
    t.mock.method(editor, "scrollToCursorPosition", () =>
      scrollStates.push(editor.isFoldedAtBufferRow(0)),
    );
    lumine.commands.dispatch(editor.getElement(), "editor:fold-current-row");
    await conditionPromise(() => editor.isFoldedAtBufferRow(0));
    assert.ok(scrollStates.includes(true));
    assert.throws(() => editor.getSyntaxNodeAtBufferPosition([0, 0]), { message: /analyzeSyntax/ });
    await assert.rejects(editor.getGrammarQueryCaptureGroups("tagsQuery"), {
      message: /analyzeSyntax/,
    });
  });

  it("streams package symbols from root and injected languages through the public API", async () => {
    const pack = await lumine.packages.activatePackage("symbol-tree-sitter");
    const Provider = require(path.join(pack.path, "lib/tree-sitter-provider"));
    const provider = new Provider();
    try {
      const editor = await build("<script>\nfunction inside() {}\n</script>\n", "text.html.basic");
      const symbols = await provider.getDocumentSymbols(editor, { sourceId: "symbol-tree-sitter" });
      assert.equal(
        symbols.some((symbol) => symbol.name === "inside" && symbol.position.row === 1),
        true,
      );
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.setText(Array.from({ length: 600 }, (_, i) => `function item${i}() {}`).join("\n"));
      const many = await provider.getDocumentSymbols(editor, { sourceId: "symbol-tree-sitter" });
      assert.equal(many.length, 600);
      assert.equal(many[599].name, "item599");
      assert.deepEqual(many[599].position.serialize(), [599, 0]);
    } finally {
      provider.destroy();
    }
  });

  it("uses the local symbol path through the registry before building a full file index", async (t) => {
    const { registry } = (await lumine.packages.activatePackage("symbol")).mainModule;
    await lumine.packages.activatePackage("symbol-tree-sitter");
    // Start from loaded text so edit-idle invalidation cannot cancel this request.
    const buffer = new TextBuffer({
      text: "// Header\nfunction first() {}\nclass Outer {\n  inner() {\n    return 1;\n  }\n}\n",
    });
    const editor = lumine.workspace.buildTextEditor({ buffer });
    editors.push(editor);
    assert.equal(lumine.grammars.assignLanguageMode(buffer, "source.js"), true);
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(buffer.getLanguageMode().asynchronousSyntax, true);
    const fullIndex = t.mock.method(registry, "getFileSymbolTree");
    const result = await registry.getFileSymbolPath(editor, [4, 9]);
    assert.deepEqual(
      result?.path?.map(({ shortName, name }) => shortName ?? name),
      ["Outer", "inner"],
    );
    assert.equal(fullIndex.mock.callCount(), 0);
  });

  it("resolves Markdown references without exposing a syntax node to the link provider", async () => {
    const pack = await lumine.packages.activatePackage("link");
    const editor = await build(
      '[label][ref]\n\n[ref]: https://example.com/a\\(b\\) "Title"\n',
      "source.gfm",
    );
    const target = await pack.mainModule.targetAtPosition(editor, [0, 9]);
    assert.equal(target.url, "https://example.com/a(b)");
    assert.equal(target.range.start.row, 0);
  });

  it("closes a typed HTML tag and preserves its single undo transaction", async (t) => {
    const pack = await lumine.packages.activatePackage("autoclose-html");
    const editor = await build("<span", "text.html.basic");
    pack.mainModule.watchEditor(editor);
    let pending;
    const flush = pack.mainModule.flush.bind(pack.mainModule);
    t.mock.method(pack.mainModule, "flush", (...args) => (pending = flush(...args)));
    editor.setCursorBufferPosition([0, 5]);
    editor.getBuffer().clearUndoStack();
    editor.insertText(">");
    await Promise.resolve();
    await pending;
    assert.equal(editor.getText(), "<span></span>");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 6]);
    editor.undo();
    assert.equal(editor.getText(), "<span");
  });

  it("keeps Python lexical scope checks beside the parser for runtime navigation", async () => {
    const pack = await lumine.packages.loadPackage("jupyter-repl");
    const module = path.join(pack.path, "lib/source-analysis/hyperclick.js");
    const editor = await build("obj.member\ndef outer():\n    local.member\n", "source.python");
    const expression = (range) => editor.analyzeSyntax(module, "expression", { range });
    assert.equal(
      await expression([
        [0, 4],
        [0, 10],
      ]),
      "obj.member",
    );
    assert.equal(
      await expression([
        [2, 10],
        [2, 16],
      ]),
      null,
    );
  });

  it("runs bracket navigation, selection and deletion commands against the worker tree", async () => {
    await lumine.packages.activatePackage("bracket-matcher");
    const editor = await build("fn(a)", "source.js");
    registrations.push(lumine.textEditors.add(editor, { role: "fragment" }));
    const run = (command) =>
      lumine.commands.dispatch(editor.getElement(), `bracket-matcher:${command}`);
    editor.setCursorBufferPosition([0, 2]);
    await run("go-to-matching-bracket");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 5]);
    await run("select-inside-brackets");
    assert.equal(editor.getSelectedText(), "a");
    editor.setCursorBufferPosition([0, 3]);
    await run("remove-matching-brackets");
    assert.equal(editor.getText(), "fna");
    editor.undo();
    assert.equal(editor.getText(), "fn(a)");
    editor.setCursorBufferPosition([0, 2]);
    const pending = run("select-inside-brackets");
    editor.setText("replacement");
    await pending;
    assert.equal(editor.getText(), "replacement");
    assert.equal(editor.getSelectedText(), "");
  });

  it("finishes a bracket command while its presentation match is superseded", async (t) => {
    const pack = await lumine.packages.activatePackage("bracket-matcher");
    const editor = await build("fn(a)", "source.js");
    registrations.push(lumine.textEditors.add(editor, { role: "fragment" }));
    editor.setCursorBufferPosition([0, 2]);
    const mode = editor.getBuffer().getLanguageMode();
    await mode.refresh();
    await conditionPromise(() => pack.mainModule.provideBracketMatcher().getMatchRanges(editor));
    let begin, releaseCommand, releasePaint;
    const started = new Promise((resolve) => {
      begin = resolve;
    });
    const commandGate = new Promise((resolve) => {
      releaseCommand = resolve;
    });
    const paintGate = new Promise((resolve) => {
      releasePaint = resolve;
    });
    const analyze = editor.analyzeSyntax.bind(editor);
    let first = true;
    t.mock.method(editor, "analyzeSyntax", (module, method, params, options) => {
      const result = analyze(module, method, params, options);
      if (method !== "query" || params.method !== "state") return result;
      const gate = first ? commandGate : paintGate;
      if (first) {
        first = false;
        begin();
      }
      return result.then(async (value) => {
        await gate;
        return value;
      });
    });
    try {
      const command = lumine.commands.dispatch(
        editor.getElement(),
        "bracket-matcher:go-to-matching-bracket",
      );
      await started;
      mode.emitter.emit("did-change-highlighting", editor.getBuffer().getRange());
      releaseCommand();
      await command;
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 5]);
    } finally {
      releaseCommand();
      releasePaint();
    }
  });

  it("completes Ruby interpolation after the key appears and keeps undo and selection", async (t) => {
    await lumine.packages.activatePackage("language-ruby");
    const pack = await lumine.packages.activatePackage("bracket-matcher");
    const Matcher = require(path.join(pack.path, "lib/bracket-matcher"));
    const interpolate = Matcher.prototype.insertInterpolation;
    let pending;
    t.mock.method(Matcher.prototype, "insertInterpolation", function (...args) {
      const result = interpolate.apply(this, args);
      pending = this.pendingInterpolation;
      return result;
    });
    const editor = await build('foo = ""', "source.ruby");
    registrations.push(lumine.textEditors.add(editor, { role: "fragment" }));
    assert.equal(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
    assert.equal(editor.getGrammar().scopeName, "source.ruby");
    editor.setCursorBufferPosition([0, 7]);
    editor.getBuffer().clearUndoStack();
    editor.insertText("#");
    assert.equal(editor.getText(), 'foo = "#"');
    await pending;
    assert.equal(editor.getText(), 'foo = "#{}"');
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 9]);
    editor.undo();
    assert.equal(editor.getText(), 'foo = ""');
    editor.setText('foo = "bar"');
    editor.setSelectedBufferRange([
      [0, 7],
      [0, 10],
    ]);
    editor.insertText("#");
    await pending;
    assert.equal(editor.getText(), 'foo = "#{bar}"');
    assert.equal(editor.getSelectedText(), "bar");
    editor.undo();
    assert.equal(editor.getText(), 'foo = "bar"');
    assert.equal(editor.getSelectedText(), "bar");
    editor.setCursorBufferPosition([0, 7]);
    editor.insertText("#");
    editor.insertText("x");
    await pending;
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), 'foo = "#xbar"');
  });

  it("renders LSP display signatures with worker-owned validation and colors", async () => {
    const pack = lumine.packages.loadPackage("ide");
    const { renderDocumentationCodeBlock } = require(
      path.join(pack.path, "lib/documentation-code-block"),
    );
    const source = "class Example(value: str)";
    const pre = await renderDocumentationCodeBlock({ text: source, scopeName: "source.python" });
    assert.notEqual(pre, null);
    assert.equal(pre.textContent, source);
    assert.equal(
      pre.querySelector(".syntax--entity.syntax--name.syntax--type.syntax--class").textContent,
      "Example",
    );
  });

  it("queries scopes and delimiters outside presentation coverage in bounded batches", async () => {
    const editor = await build("// comment\nconst value = 1;\n".repeat(400), "source.js");
    const positions = Array.from({ length: 800 }, (_, row) => [row, 3]);
    const scopes = await editor.getScopeDescriptorsForBufferPositions(positions);
    assert.equal(scopes.length, 800);
    assert.equal(
      scopes[798].getScopesArray().some((scope) => scope.startsWith("comment")),
      true,
    );
    assert.equal(
      scopes[799].getScopesArray().some((scope) => scope.startsWith("comment")),
      false,
    );
    assert.equal(scopes[798], scopes[0]);
    assert.equal(Object.isFrozen(scopes[0].getScopesArray()), true);
    const comments = await editor.getCommentDelimitersForBufferPositions([[799, 3]]);
    assert.equal(comments[0].line.trim(), "//");
    const pending = editor.getScopeDescriptorsForBufferPositions(
      Array.from({ length: 4097 }, () => [0, 3]),
    );
    editor.getBuffer().append("// changed\n");
    assert.equal(await pending, null);
  });

  it("shares IPython projection across splits and obtains cell structure from its root tree", async () => {
    const language = await lumine.packages.activatePackage("language-ipython");
    const packageWithCells = await lumine.packages.activatePackage("jupyter-cells");
    const service = language.mainModule.provideIPythonSource();
    const cells = packageWithCells.mainModule.provideJupyterCells();
    const source = "# %%\nvalue = !echo hi\n# %% [raw]\nraw bytes\n# %%\nafter = 2\n";
    const editor = await build(source, "source.python.ipy");
    const projected = await service.project(editor);
    assert.equal(projected.source, source);
    assert.ok(projected.text.includes("value = eval('')"));
    assert.ok(!projected.text.includes("raw bytes"));
    const split = editor.copy();
    editors.push(split);
    editor.destroy();
    assert.equal(projected.isCurrent(), true);
    assert.equal(await service.project(split), projected);
    const descriptors = await cells.getCellDescriptors(split);
    assert.deepEqual(
      descriptors.map(({ cellType }) => cellType),
      ["code", "raw", "code"],
    );
    assert.equal(descriptors[1].source, "raw bytes");
    const python = await build(
      '# %% first\nvalue = 1\ntext = """\n# %% inside string\n"""\n# %% second\nvalue = 2\n',
      "source.python",
    );
    assert.equal((await cells.getCellDescriptors(python)).length, 2);
  });

  it("plans Python execution blocks in one worker analysis and rejects changed source", async () => {
    const pack = lumine.packages.loadPackage("jupyter-repl");
    const manager = require(path.join(pack.path, "lib/code-manager"));
    const editor = await build(
      "@decorator\ndef work():\n    value = 1\n    return value\n\nwork()\n",
      "source.python",
    );
    const context = { kernel: { language: "python" }, cellsService: null };
    const block = await manager.findCodeBlockAtRow(editor, 0, context);
    assert.ok(block.code.includes("return value"));
    assert.equal(block.range.start.row, 0);
    assert.equal(block.row, 3);
    const blocks = await manager.findCodeBlocksInRange(
      editor,
      0,
      editor.getLastBufferRow(),
      context,
    );
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].code, "work()");
    const pending = manager.findCodeBlockAtRow(editor, 0, context);
    editor.setText("changed = 1");
    assert.equal(await pending, null);
  });

  it("prepares the minimap's full coverage independently of the editor viewport", async (t) => {
    const workspace = lumine.workspace.getElement();
    workspace.style.width = "900px";
    workspace.style.height = "450px";
    globalThis.attachToDOM(workspace);
    lumine.config.set("minimap.autoToggle", true);
    lumine.config.set("minimap.redrawDelay", 0);
    await lumine.packages.activatePackage("marker");
    await lumine.packages.activatePackage("minimap");
    const editor = await build("const value = 1; // comment\n".repeat(600), "source.js");
    await lumine.workspace.open(editor);
    const element = editor.getElement();
    await conditionPromise(() => element.querySelector("lumine-text-editor-minimap"));
    const view = element.querySelector("lumine-text-editor-minimap");
    const mode = editor.getBuffer().getLanguageMode();
    t.mock.method(view.minimap, "getFirstVisibleScreenRow", () => 0);
    t.mock.method(view.minimap, "getLastVisibleScreenRow", () => 250);
    view.displayCodeHighlights = true;
    view.offscreenFirstRow = null;
    view.updateCanvas();
    await mode.refresh();
    const paintContext = JSON.stringify({
      warmupPaused: mode.warmupPaused,
      cache: mode.cache.getStats(),
      requested: mode.requestsByOwner.get(view)?.ranges,
      row200: mode.cache.snapshots
        .filter((snapshot) => snapshot.start.row <= 200 && snapshot.end.row >= 200)
        .map(({ start, end, quality, reason }) => ({ start, end, quality, reason })),
    });
    assert.equal(mode.cache.covers(new Point(0, 0), new Point(250, 0)), true, paintContext);
    const tokens = editor.tokensForScreenRow(200, { highlightingOwner: view });
    assert.equal(
      tokens.some((token) => token.scopes.some((scope) => scope.includes("syntax--comment"))),
      true,
      paintContext,
    );
    assert.equal(
      editor.tokensForScreenRow(200, { highlightingOwner: view, maxTokens: 2 }).length,
      2,
      paintContext,
    );
    view.destroy();
    assert.deepEqual(mode.requestsByOwner.get(view)?.ranges ?? [], []);
  });

  it("scans colors outside the renderer while keeping contributed handler closures and exact offsets", async (t) => {
    const pack = lumine.packages.loadPackage("color-inline");
    const CandidateScanner = require(path.join(pack.path, "lib/candidate-scanner"));
    const Registry = require(path.join(pack.path, "lib/expressions-registry"));
    const Expression = require(path.join(pack.path, "lib/color-expression"));
    const { scanBufferForColorsAsync, scanTextForColors } = require(
      path.join(pack.path, "lib/buffer-scanner"),
    );
    const registry = new Registry(Expression);
    const red = 0.75;
    registry.createExpression("test:trimmed", "prefix:a a", 10, ["*"], function () {
      this.rgba = [red, 0, 0, 1];
      this.colorExpression = "a";
    });
    registry.createExpression("test:letter", "a", 0, ["*"], function () {
      this.rgba = [0, red, 0, 1];
    });
    registry.createExpression("test:large", "blob\\(x{70000}\\)", 20, ["*"], function () {
      this.rgba = [0, 0, red, 1];
    });
    const text =
      "// \ud83d\ude00\r\n" + "prefix:a a\r\n".repeat(150) + "blob(" + "x".repeat(70000) + ")";
    const editor = await build(text, "source.js");
    const scanner = new CandidateScanner();
    const analyzeSyntax = t.mock.method(editor, "analyzeSyntax");
    const options = { registry, scanner, scope: "css", bufferPath: "colors.css" };
    const normalize = (results) =>
      results.map(({ range, line, match, color }) => ({ range, line, match, rgba: color.rgba }));
    try {
      const expected = scanTextForColors(text, options);
      const actual = await scanBufferForColorsAsync(editor, options);
      assert.equal(actual.length, 301);
      assert.deepEqual(normalize(actual), normalize(expected));
      const pending = scanBufferForColorsAsync(editor, options);
      editor.getBuffer().append("changed");
      assert.equal(await pending, null);
      assert.equal(analyzeSyntax.mock.callCount(), 0);
    } finally {
      scanner.dispose();
      registry.dispose();
    }
  });

  it("classifies color markers in one batch and scans log scopes by ranges", async (t) => {
    const pack = lumine.packages.loadPackage("color-inline");
    const ColorBuffer = require(path.join(pack.path, "lib/color-buffer"));
    const ColorMarker = require(path.join(pack.path, "lib/color-marker"));
    const editor = await build("const a = '#fff';\n// #fff\n", "source.js");
    const buffer = Object.assign(Object.create(ColorBuffer.prototype), {
      editor,
      initialized: true,
      ignoredScopes: [/comment/],
      emitter: { emit: t.mock.fn() },
    });
    const query = t.mock.method(editor, "getScopeDescriptorsForBufferPositions");
    const markers = [
      new ColorMarker({
        marker: editor.markBufferRange([
          [0, 11],
          [0, 15],
        ]),
        color: {},
        text: "#fff",
        colorBuffer: buffer,
      }),
      new ColorMarker({
        marker: editor.markBufferRange([
          [1, 3],
          [1, 7],
        ]),
        color: {},
        text: "#fff",
        colorBuffer: buffer,
      }),
    ];
    try {
      await buffer.scopeCheckPromise;
      assert.equal(query.mock.callCount(), 1);
      assert.deepEqual(
        markers.map((marker) => marker.isIgnored()),
        [false, true],
      );
      assert.equal(buffer.emitter.emit.mock.callCount(), 1);
      const log = lumine.packages.loadPackage("log-filter");
      const Filter = require(path.join(log.path, "lib/filter"));
      const filter = new Filter(editor);
      try {
        const scopes = await editor.getScopeDescriptorsForBufferPositions([[1, 3]]);
        await filter.filterLevels(
          scopes[0].getScopesArray().filter((scope) => scope.startsWith("comment")),
        );
        assert.deepEqual(filter.hiddenRows.levels.toArray(1), [1]);
      } finally {
        filter.destroy();
      }
    } finally {
      buffer.destroyed = true;
      buffer.scopeCheckController?.abort();
      for (const marker of markers) marker.destroy();
    }
  });

  it("triggers completion in an injection and prepares snippet comments before accepting a commit character", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("autocomplete.enableAutoActivation", false);
    lumine.config.set("autocomplete.autoActivationDelay", 0);
    lumine.config.set("autocomplete.commitCharacters", true);
    await lumine.packages.activatePackage("snippets");
    const pack = await lumine.packages.activatePackage("autocomplete");
    await pack.mainModule.autocompleteManager.prepareCompletion();
    const calls = [];
    registrations.push(
      pack.mainModule.consumeAutocomplete({
        scopeSelector: ".source.js",
        inclusionPriority: 100,
        excludeLowerPriority: true,
        triggerCharacters: new Set(["."]),
        getSuggestions(options) {
          calls.push(options);
          return [
            {
              snippet: "${LINE_COMMENT} result",
              displayText: "result",
              replacementPrefix: "",
              commitCharacters: ["("],
            },
            { text: "other", replacementPrefix: "" },
          ];
        },
      }),
    );
    const editor = await build(
      "<!-- heading -->\n".repeat(150) + "<script>\nconsole\n</script>",
      "text.html.basic",
    );
    await lumine.workspace.open(editor);
    editor.setCursorBufferPosition([151, 7]);
    editor.getElement().focus();
    await editor.dispatchTextInput({ kind: "insert", text: "." }, () => editor.insertText("."));
    await conditionPromise(
      () => editor.getElement().querySelectorAll(".autocomplete li").length === 2,
    );
    assert.equal(calls[0].triggerCharacter, ".");
    assert.ok(calls[0].scopeDescriptor.getScopesArray().includes("source.js"));
    const query = t.mock.method(editor, "getCommentDelimitersForBufferPositions");
    await editor.dispatchTextInput({ kind: "insert", text: "(" }, () => editor.insertText("("));
    await conditionPromise(() => editor.lineTextForBufferRow(151) === "console.// result(");
    assert.equal(query.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.lineTextForBufferRow(151), "console.(");
  });

  it("indents multiline completions after additional edits and keeps one undo step", async () => {
    const autocomplete = (await lumine.packages.activatePackage("autocomplete")).mainModule
      .autocompleteManager;
    await autocomplete.prepareCompletion();
    const source = "// header\nfunction first() {\n  ab\n}\nfunction second() {\n  ab\n}\n";
    const editor = await build(source, "source.js");
    editor.update({ tabLength: 2, softTabs: true });
    editor.setCursorBufferPosition([2, 4]);
    editor.addCursorAtBufferPosition([5, 4]);
    editor.getBuffer().clearUndoStack();
    autocomplete.updateCurrentEditor(editor);
    await autocomplete.insertSuggestion(
      {
        text: "block",
        insertTextMode: 2,
        textEdit: {
          range: [
            [5, 2],
            [5, 4],
          ],
          newText: "if (ready) {\nwork();\n}",
        },
        additionalTextEdits: [
          {
            range: [
              [0, 0],
              [0, 0],
            ],
            newText: "import 'ready';\n",
          },
        ],
      },
      editor.getCursorBufferPosition(),
    );
    assert.equal(
      editor.getText(),
      "import 'ready';\n// header\nfunction first() {\n  if (ready) {\n    work();\n  }\n}\nfunction second() {\n  if (ready) {\n    work();\n  }\n}\n",
    );
    editor.undo();
    assert.equal(editor.getText(), source);

    const pending = autocomplete.insertSuggestion(
      {
        text: "block",
        insertTextMode: 2,
        textEdit: {
          range: [
            [5, 2],
            [5, 4],
          ],
          newText: "if (ready) {\nwork();\n}",
        },
      },
      editor.getCursorBufferPosition(),
    );
    editor.getBuffer().append("// independent edit\n");
    const manuallyEdited = editor.getText();
    await pending;
    assert.equal(editor.getText(), manuallyEdited);
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("publishes a prefix completion and its import together before notifying the provider", async (t) => {
    const autocomplete = (await lumine.packages.activatePackage("autocomplete")).mainModule
      .autocompleteManager;
    await autocomplete.prepareCompletion();
    const source = "// header\nco";
    const editor = await build(source, "source.js");
    editor.update({ autoIndent: true });
    editor.setCursorBufferPosition([1, 2]);
    editor.getBuffer().clearUndoStack();
    autocomplete.updateCurrentEditor(editor);
    const onDidInsertSuggestion = t.mock.fn();
    const pending = autocomplete.insertSuggestion(
      {
        text: "console",
        replacementPrefix: "co",
        additionalTextEdits: [
          {
            range: [
              [0, 0],
              [0, 0],
            ],
            newText: "import 'logger';\n",
          },
        ],
        provider: { onDidInsertSuggestion },
      },
      editor.getCursorBufferPosition(),
    );
    assert.equal(editor.getText(), source);
    assert.equal(onDidInsertSuggestion.mock.callCount(), 0);
    assert.equal(await pending, true);
    assert.equal(editor.getText(), "import 'logger';\n// header\nconsole");
    assert.equal(onDidInsertSuggestion.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  for (const cold of [false, true])
    it(`keeps ${cold ? "cold" : "prepared"} completion input through automatic newline indentation`, async (t) => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      lumine.config.set("autocomplete.enableAutoActivation", cold);
      lumine.config.set("autocomplete.autoActivationDelay", 0);
      lumine.config.set("autocomplete.enableAutoConfirmSingleSuggestion", false);
      const editor = await build("if (ok) {\n}", "source.js");
      await lumine.workspace.open(editor);
      let release, prepare;
      if (cold) {
        const pack = lumine.packages.loadPackage("autocomplete");
        const Manager = require(path.join(pack.path, "lib/autocomplete-manager"));
        prepare = Manager.prototype.prepareCompletion;
        const waiting = new Promise((resolve) => (release = resolve));
        t.mock.method(Manager.prototype, "prepareCompletion", () => waiting);
      }
      const pack = await lumine.packages.activatePackage("autocomplete");
      const manager = pack.mainModule.autocompleteManager;
      if (!cold) await manager.prepareCompletion();
      const requests = [];
      registrations.push(
        pack.mainModule.consumeAutocomplete({
          scopeSelector: "*",
          inclusionPriority: 100,
          excludeLowerPriority: true,
          getSuggestions(options) {
            requests.push(options);
            return [{ text: "work" }, { text: "word" }];
          },
        }),
      );
      manager.updateCurrentEditor(editor);
      editor.update({ autoIndent: true, tabLength: 2, softTabs: true });
      editor.setCursorBufferPosition([0, 9]);
      editor.getElement().focus();
      const newline = editor.dispatchTextInput({ kind: "insert", text: "\n" }, () =>
        editor.insertNewline(),
      );
      const typed = editor.dispatchTextInput({ kind: "insert", text: "w" }, () =>
        editor.insertText("w"),
      );
      const original = cold
        ? null
        : lumine.commands.dispatch(editor.getElement(), "autocomplete:activate");
      await Promise.all([newline, typed]);
      await editor.whenGrammarSettled();
      if (cold) release(await prepare.call(manager, true));
      await original;
      await conditionPromise(() => requests.length > 0);
      assert.equal(editor.lineTextForBufferRow(1), "  w");
      assert.deepEqual(requests.at(-1).bufferPosition.serialize(), [1, 3]);
      assert.equal(requests.at(-1).prefix, "w");
      assert.equal(Boolean(requests.at(-1).activatedManually), !cold);
    });

  it("expands a snippet immediately after Enter without losing the pending indentation", async () => {
    const snippets = (await lumine.packages.activatePackage("snippets")).mainModule;
    const editor = await build("if (ok) {\n}", "source.js");
    editor.update({ autoIndent: true, tabLength: 2, softTabs: true });
    editor.setCursorBufferPosition([0, 9]);
    editor.getBuffer().clearUndoStack();
    editor.insertNewline();
    await snippets.expandSnippet(editor, "work(${1:value});");
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), "if (ok) {\n  work(value);\n}");
    editor.undo();
    assert.equal(editor.getText(), "if (ok) {\n  \n}");
    editor.undo();
    assert.equal(editor.getText(), "if (ok) {\n}");
    editor.setCursorBufferPosition([0, 9]);
    editor.insertNewline();
    const pending = snippets.expandSnippet(editor, "shouldNotAppear();");
    editor.insertText("typed");
    assert.equal(await pending, false);
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), "if (ok) {\n  typed\n}");
  });

  it("cancels manual completion while leaving previously accepted input intact", async () => {
    lumine.config.set("autocomplete.enableAutoActivation", false);
    const editor = await build("if (ok) {\n}", "source.js");
    await lumine.workspace.open(editor);
    const pack = await lumine.packages.activatePackage("autocomplete");
    const manager = pack.mainModule.autocompleteManager;
    await manager.prepareCompletion();
    manager.updateCurrentEditor(editor);
    const requests = [];
    registrations.push(
      pack.mainModule.consumeAutocomplete({
        scopeSelector: "*",
        inclusionPriority: 100,
        excludeLowerPriority: true,
        getSuggestions(options) {
          requests.push(options);
          return [{ text: "work" }];
        },
      }),
    );
    editor.update({ autoIndent: true, tabLength: 2, softTabs: true });
    editor.setCursorBufferPosition([0, 9]);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    editor.getBuffer().getLanguageMode().prepareInputIndentation = async () => {
      await gate;
      return { kind: "ready", levels: [[1, 1]] };
    };
    const inserting = editor.insertNewline();
    const activation = lumine.commands.dispatch(editor.getElement(), "autocomplete:activate");
    lumine.commands.dispatch(editor.getElement(), "autocomplete:cancel");
    release();
    await inserting;
    await activation;
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), "if (ok) {\n  \n}");
    assert.deepEqual(requests, []);
    assert.equal(manager.shouldDisplaySuggestions, false);
  });

  it("prepares syntax-dependent snippet variables before editing every cursor", async (t) => {
    const pack = await lumine.packages.activatePackage("snippets");
    const snippets = pack.mainModule;
    const source = "<div>html</div>\n<script>\nvalue\n</script>";
    const editor = await build(source, "text.html.basic");
    editor.setSelectedBufferRanges([
      [
        [0, 5],
        [0, 5],
      ],
      [
        [2, 5],
        [2, 5],
      ],
    ]);
    const query = t.mock.method(editor, "getCommentDelimitersForBufferPositions");
    await snippets.expandSnippet(editor, "${BLOCK_COMMENT_START}x${BLOCK_COMMENT_END}");
    assert.equal(editor.lineTextForBufferRow(0), "<div><!--x-->html</div>");
    assert.equal(editor.lineTextForBufferRow(2), "value/*x*/");
    assert.equal(query.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), source);
    const autocomplete = (await lumine.packages.activatePackage("autocomplete")).mainModule
      .autocompleteManager;
    await autocomplete.prepareCompletion();
    const js = await build("ab\nab", "source.js");
    js.setSelectedBufferRanges([
      [
        [0, 2],
        [0, 2],
      ],
      [
        [1, 2],
        [1, 2],
      ],
    ]);
    autocomplete.updateCurrentEditor(js);
    autocomplete.setSnippetsManager(snippets.provideSnippets());
    await autocomplete.insertSuggestion(
      { snippet: "${LINE_COMMENT} result", replacementPrefix: "ab" },
      js.getCursorBufferPosition(),
    );
    assert.equal(js.getText(), "// result\n// result");
    js.undo();
    assert.equal(js.getText(), "ab\nab");
  });
});
