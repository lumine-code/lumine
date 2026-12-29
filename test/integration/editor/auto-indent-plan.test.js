const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
describe("Auto-indent plans", () => {
  const editors = [];
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-javascript");
    await lumine.packages.activatePackage("language-python");
  });
  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
  });
  async function build(text, scope = "source.js") {
    const editor = await lumine.workspace.open();
    editors.push(editor);
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    editor.setText(text);
    assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), scope), true);
    await editor.whenGrammarSettled();
    editor.getBuffer().clearUndoStack();
    return editor;
  }

  // Query-capture overrides, resolver events and the deferred marker paste
  // path belong to the in-process language mode. Worker paste has its own
  // atomic preparation and cancellation tests in prepared-paste.test.js.
  async function buildInline(...args) {
    const previous = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "inline";
    try {
      const editor = await build(...args);
      assert.notEqual(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
      return editor;
    } finally {
      lumine.grammars.syntaxExecution = previous;
    }
  }

  it("carries preceding indentation through a sparse plain-text plan", async () => {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.update({ tabLength: 2, softTabs: true });
    editor.setText("  first\nsecond\nthird\nuntouched");
    const before = editor.getText();
    await editor.autoIndentBufferRowsAtRows([2, 1, 2]);
    assert.equal(editor.getText(), "  first\n  second\n  third\nuntouched");
    editor.undo();
    assert.equal(editor.getText(), before);
  });

  it("carries absolute indentation between rows while returning additive hints", async () => {
    const editor = await build("if (ok) {\n    foo();\nbar();\n}");
    const mode = editor.getBuffer().getLanguageMode();
    const levels = await mode.suggestedIndentForBufferRows(1, 2, 4, {
      preserveLeadingWhitespace: true,
    });
    assert.deepEqual(
      [...levels],
      [
        [1, 0],
        [2, 1],
      ],
    );
    await editor.autoIndentBufferRows(1, 2, { preserveLeadingWhitespace: true });
    assert.equal(editor.getText(), "if (ok) {\n    foo();\n    bar();\n}");
    editor.undo();
    assert.equal(editor.getText(), "if (ok) {\n    foo();\nbar();\n}");
  });

  it("indents adjacent new rows consistently when multiple cursors split one line", async () => {
    const source = "if (ok) {    foo();bar();}";
    const editor = await build(source);
    editor.setSelectedBufferRanges(
      [9, source.indexOf("bar")].map((column) => [
        [0, column],
        [0, column],
      ]),
    );
    await editor.insertNewline();
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), "if (ok) {\n    foo();\n    bar();}");
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("does not interpret a missing batch hint as zero indentation", async (t) => {
    const editor = await build("    first\n        second", "source.python");
    const mode = editor.getBuffer().getLanguageMode();
    t.mock.method(
      mode,
      "suggestedIndentForBufferRows",
      mockResults.returns(
        new Map([
          [0, null],
          [1, undefined],
        ]),
      ),
    );
    t.mock.method(editor, "suggestedIndentForBufferRow", () => null);
    await editor.autoIndentBufferRows(0, 1);
    assert.equal(editor.getText(), "    first\n        second");
  });

  it("ignores invalid scalar hints instead of erasing indentation", async (t) => {
    const editor = await build("    value();");
    const suggest = t.mock.method(editor, "suggestedIndentForBufferRow", () => {});
    const dedent = t.mock.method(
      editor.getBuffer().getLanguageMode(),
      "suggestedIndentForEditedBufferRow",
      () => {},
    );
    for (const hint of [null, undefined, NaN, Infinity, -1, "2"]) {
      suggest.mock.mockImplementation(() => hint);
      dedent.mock.mockImplementation(() => hint);
      await editor.autoIndentBufferRow(0);
      await editor.autoDecreaseIndentForBufferRow(0);
      assert.equal(editor.getText(), "    value();");
    }
  });

  it("continues to typing dedent rules when a reindent-only capture does not apply", async (t) => {
    const editor = await buildInline("if (ok) {\n    }");
    const mode = editor.getBuffer().getLanguageMode();
    mode.ensureQueriesForLayersSync("indentsQuery");
    const query = mode.rootLanguageLayer.queries.indentsQuery;
    const captures = query.captures.bind(query);
    t.mock.method(query, "captures", (...args) => {
      const result = captures(...args);
      const closing = result.find((c) => c.node.startPosition.row === 1);
      return closing
        ? [
            {
              ...closing,
              assertedProperties: { ...closing.assertedProperties, "indent.reindent": "true" },
            },
            ...result,
          ]
        : result;
    });
    assert.equal(mode.suggestedIndentForEditedBufferRow(1, 4), 0);
  });

  it("uses resulting tab-stop columns rather than adding indentation levels arithmetically", async () => {
    const source = "      if (ok) {\n\tfoo();\nbar();\n}";
    const editor = await build(source);
    await editor.autoIndentBufferRows(1, 2, { preserveLeadingWhitespace: true });
    assert.equal(editor.indentationForBufferRow(1), 2);
    assert.equal(editor.indentationForBufferRow(2), 2);
  });

  it("treats CRLF insertion like Enter for single and multiple cursors", async () => {
    for (const count of [1, 3]) {
      const editor = await build("if (ok) {x();}\r\n".repeat(count));
      editor.setSelectedBufferRanges(
        Array.from({ length: count }, (_, row) => [
          [row, 9],
          [row, 9],
        ]),
      );
      await editor.insertText("\r\n");
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), "if (ok) {\r\n    x();}\r\n".repeat(count));
    }
  });

  it("applies a large indentation plan as one display update and one undo step", async (t) => {
    const editor = await build("if (ok) {\nfoo();\n}\n".repeat(100));
    const original = editor.getText();
    const layout = t.mock.method(editor.getBuffer(), "updateDisplayLayersForChange");
    await editor.autoIndentBufferRows(0, editor.getLastBufferRow());
    assert.equal(editor.getText(), "if (ok) {\n    foo();\n}\n".repeat(100));
    assert.equal(layout.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("leaves a cursor inside already-correct indentation in place", async () => {
    const editor = await build("if (ok) {\n    foo();\n}");
    editor.setCursorBufferPosition([1, 2]);
    const revision = editor.getBuffer().getTextRevision();
    await editor.autoIndentBufferRows(1, 1);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 2]);
    assert.equal(editor.getBuffer().getTextRevision(), revision);
  });

  it("discards a plan when an indent observer changes the buffer during planning", async () => {
    const editor = await buildInline("if (ok) {\nfoo();\n}");
    const resolver = editor.getBuffer().getLanguageMode().indentResolver;
    const subscription = resolver.onDidSuggestIndent(() => {
      subscription.dispose();
      editor.getBuffer().append("\n// later");
    });
    await editor.autoIndentBufferRows(0, 2);
    assert.equal(editor.getText(), "if (ok) {\nfoo();\n}\n// later");
  });

  it("waits for asynchronous syntax before planning and discards stale requests", async (t) => {
    for (const stale of [false, true]) {
      const editor = await build("if (ok) {\nfoo();\n}");
      const mode = editor.getBuffer().getLanguageMode();
      let resolve;
      mode.publicationPending = true;
      t.mock.method(mode, "shouldParseSynchronously", () => false);
      t.mock.method(
        mode,
        "atGrammarSettlement",
        mockResults.returns(
          new Promise((done) => {
            resolve = done;
          }),
        ),
      );
      const suggest = t.mock.method(mode, "suggestedIndentForBufferRows");
      const pending = editor.autoIndentBufferRows(0, 2);
      assert.equal(suggest.mock.callCount(), 0);
      if (stale) editor.getBuffer().append("\n// later");
      mode.publicationPending = false;
      resolve();
      await pending;
      assert.equal(
        editor.getText(),
        stale ? "if (ok) {\nfoo();\n}\n// later" : "if (ok) {\n    foo();\n}",
      );
    }
  });

  it("keeps automatic transaction repair in typing mode rather than structural reindent", async (t) => {
    const editor = await build("if True:\nvalue = 1", "source.python");
    const mode = editor.getBuffer().getLanguageMode();
    mode.useAsyncParsing = mode.useAsyncIndent = true;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    t.mock.method(
      mode,
      "atTransactionEnd",
      mockResults.resolves({
        range: editor.getBuffer().getRange(),
        autoIndentRequests: 1,
      }),
    );
    await editor.scheduleIndentAdjustment(true);
    assert.equal(editor.getText(), "if True:\n    value = 1");
  });

  it("owns each deferred paste range and releases markers on completion or cancellation", async (t) => {
    for (const stale of [false, true]) {
      const original = "if (one) {\n\n}\nif (two) {\n\n}\n";
      const editor = await buildInline(original);
      const mode = editor.getBuffer().getLanguageMode();
      t.mock.method(mode, "shouldParseSynchronously", () => false);
      editor.setSelectedBufferRanges([
        [
          [1, 0],
          [1, 0],
        ],
        [
          [4, 0],
          [4, 0],
        ],
      ]);
      const markers = [];
      const mark = editor.markBufferRange.bind(editor);
      t.mock.method(editor, "markBufferRange", (...args) => {
        const marker = mark(...args);
        markers.push(marker);
        return marker;
      });
      const events = [];
      editor.onDidInsertText((event) => events.push(event.text));
      const pending = editor.pasteText({
        clipboard: { readWithMetadata: () => ({ text: "foo();\nbar();", metadata: {} }) },
        autoIndent: true,
      });
      assert.deepEqual(events, ["foo();\nbar();", "foo();\nbar();"]);
      if (stale) editor.getBuffer().append("// newer");
      await pending;
      await editor.whenGrammarSettled();
      assert.equal(markers.length, 2);
      assert.equal(
        markers.every((marker) => marker.isDestroyed()),
        true,
      );
      if (stale) assert.equal(editor.getText().endsWith("// newer"), true);
      else {
        assert.equal(
          editor.getText(),
          "if (one) {\n    foo();\n    bar();\n}\nif (two) {\n    foo();\n    bar();\n}\n",
        );
        assert.deepEqual(events, ["foo();\nbar();", "foo();\nbar();"]);
        editor.undo();
        assert.equal(editor.getText(), original);
      }
    }
  });

  it("keeps blank-line indentation with multiple cursors when whitespace cleans the old rows", async () => {
    await lumine.packages.activatePackage("whitespace");
    lumine.config.set("whitespace.removeTrailingWhitespace", true);
    lumine.config.set("whitespace.ignoreWhitespaceOnlyLines", false);
    try {
      const editor = await build("    \n    ");
      editor.setSelectedBufferRanges([
        [
          [0, 4],
          [0, 4],
        ],
        [
          [1, 4],
          [1, 4],
        ],
      ]);
      await editor.insertNewline();
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), "\n    \n\n    ");
      editor.undo();
      assert.equal(editor.getText(), "    \n    ");
    } finally {
      await lumine.packages.deactivatePackage("whitespace");
    }
  });

  for (const [scope, text] of [
    ["source.js", "if (ok) {\n\nfoo();\nif (other) {\nbar();\n}\n}"],
    ["source.python", "if ok:\n\n    value = [\n1,\n2\n]\n"],
  ]) {
    it(`matches sequential indentation across blank lines in ${scope}`, async () => {
      const batch = await build(text, scope),
        scalar = await build(text, scope);
      for (let row = 0; row <= scalar.getLastBufferRow(); row++)
        await scalar.autoIndentBufferRow(row);
      await batch.autoIndentBufferRows(0, batch.getLastBufferRow());
      assert.equal(batch.getText(), scalar.getText());
      const once = batch.getText();
      await batch.autoIndentBufferRows(0, batch.getLastBufferRow());
      assert.equal(batch.getText(), once);
    });
  }
});
