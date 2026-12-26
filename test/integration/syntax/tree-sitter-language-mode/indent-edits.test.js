const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  scm,
  javascript,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
beforeEach(async () => {
  await lumine.packages.activatePackage("whitespace");
  lumine.config.set("whitespace.removeTrailingWhitespace", false);
});
const classBody = "class Example {\n\n}";
const comments = "// this is a comment\n  // and this is another";
const indented = ["  // this is a comment", "    // and this is another", "}"];

for (const {
  title,
  text,
  document = classBody,
  column = 0,
  options = { autoIndent: true },
  expected,
  override,
} of [
  {
    title: "adjusts correctly when text is pasted",
    text: "// this is a comment\n// and this is another",
    column: 2,
    expected: ["  // this is a comment", "  // and this is another"],
    override: true,
  },
  {
    title:
      'skips trying to insert at the correct indentation level when "paste without formatting" is invoked',
    text: comments,
    options: {
      normalizeLineEndings: false,
      autoIndent: false,
      preserveTrailingLineIndentation: true,
    },
    expected: comments.split("\n"),
  },
  {
    title: "preserves relative indentation across pasted text",
    text: comments,
    expected: indented,
  },
  {
    title:
      "preserves relative indentation across pasted text (when the pasted text ends in a newline)",
    text: comments + "\n",
    document: "class Example {\n}",
    expected: indented,
  },
  {
    title: "does not attempt to adjust indent on pasted text without a newline",
    text: "a comment",
    document: "class Example {\n      // this is…\n}",
    column: 18,
    expected: ["      // this is…a comment"],
  },
]) {
  it(title, async (t) => {
    assert.equal(editor.getUndoGroupingInterval(), 300);
    const grammar = await braceGrammar();
    buffer.setText(text);
    const languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
    // An inaccurate single-line suggestion must not affect multi-line pastes.
    if (override) t.mock.method(languageMode, "suggestedIndentForLineAtBufferRow", () => 9);
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
    await languageMode.atGrammarSettlement();
    editor.selectAll();
    editor.cutSelectedText();
    buffer.setText(document);
    assert.equal(await editor.whenGrammarSettled(), true);
    editor.setCursorBufferPosition([1, column]);
    editor.pasteText(options);
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.deepEqual(
      expected.map((_, index) => editor.lineTextForBufferRow(index + 1)),
      expected,
    );
    editor.undo();
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(editor.getText(), document);
  });
}

async function braceGrammar() {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
    ["{"] @indent
    ["}"] @dedent
  `,
  );
  return grammar;
}

it("auto-indents correctly if any change in a transaction wants auto-indentation", async (t) => {
  const grammar = createGrammar(javascript);
  editor.updateAutoIndent(true);

  // Pretend we're in a universe where a line comment should cause the next
  // line to be indented, but only in a class body.
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ["{"] @indent
        ["}"] @dedent
        ((comment) @indent
          (#is? test.descendantOfType class_body))
      `,
  );

  let emptyClassText = dedent`
        class Example {

        }
      `;

  buffer.setText(emptyClassText);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  t.mock.method(languageMode, "suggestedIndentForBufferRow");

  editor.setCursorBufferPosition([0, 15]);
  editor.transact(() => {
    // Each insertion sees the synchronous indentation produced before it.
    editor.insertNewline();
    editor.insertText("// this is a comment", { autoIndent: true, autoDecreaseIndent: true });
    editor.insertNewline();
    editor.insertText("// and this is another", { autoIndent: true, autoDecreaseIndent: true });
    editor.insertNewline();
  });

  assert.equal(languageMode.publicationPending, false);
  assert.notEqual(languageMode.suggestedIndentForBufferRow.mock.callCount(), 0);

  assert.deepEqual(editor.lineTextForBufferRow(1), `  // this is a comment`);

  assert.deepEqual(editor.lineTextForBufferRow(2), `    // and this is another`);

  editor.undo();
  assert.equal(await editor.whenGrammarSettled(), true);

  assert.deepEqual(editor.getText(), emptyClassText);
});

it("does not auto-indent if no change in a transaction wants auto-indentation", async () => {
  const grammar = createGrammar(javascript);

  // Pretend we're in a universe where a line comment should cause the next
  // line to be indented, but only in a class body.
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ["{"] @indent
        ["}"] @dedent
        ((comment) @indent
          (#is? test.descendantOfType class_body))
      `,
  );

  let emptyClassText = dedent`
        class Example {

        }
      `;

  buffer.setText(emptyClassText);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  editor.setCursorBufferPosition([1, 0]);
  editor.transact(() => {
    editor.insertText("// this is a comment", { autoIndent: false });
    editor.insertNewline();
    editor.insertText("// and this is another", { autoIndent: false });
    editor.insertNewline();
  });
  assert.equal(await editor.whenGrammarSettled(), true);

  assert.deepEqual(editor.lineTextForBufferRow(1), `// this is a comment`);

  assert.deepEqual(editor.lineTextForBufferRow(2), `// and this is another`);

  editor.undo();
  assert.equal(await editor.whenGrammarSettled(), true);

  assert.deepEqual(editor.getText(), emptyClassText);
});

it("auto-dedents exactly once and not after each new insertion on a line", async () => {
  editor.updateAutoIndent(true);
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ["{"] @indent
        ["}"] @dedent
      `,
  );

  let emptyClassText = dedent`
        class Example {
          if (foo) {

        }
      `;

  buffer.setText(emptyClassText);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();
  editor.setCursorBufferPosition([2, 0]);
  editor.insertText("    ");
  assert.equal(await editor.whenGrammarSettled(), true);
  editor.insertText("}", { autoIndent: true });

  assert.equal(await editor.whenGrammarSettled(), true);
  assert.deepEqual(editor.lineTextForBufferRow(2), `  }`);

  editor.indentSelectedRows();
  editor.insertText(" ", { autoIndent: true });
  assert.equal(await editor.whenGrammarSettled(), true);
  assert.deepEqual(editor.lineTextForBufferRow(2), `    } `);
});

for (const trim of [true, false]) {
  it(`maintains indent level through multiple newlines (removeTrailingWhitespace: ${trim})`, async () => {
    editor.updateAutoIndent(true);
    lumine.config.set("whitespace.removeTrailingWhitespace", trim);
    const grammar = await braceGrammar();
    buffer.setText(classBody);
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    editor.setCursorBufferPosition([1, 0]);
    editor.indent();
    assert.equal(await editor.whenGrammarSettled(), true);
    editor.insertText("// this is a comment", { autoIndent: true });
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(editor.lineTextForBufferRow(1), "  // this is a comment");
    for (const row of [2, 3, 4]) {
      editor.insertNewline();
      assert.equal(await editor.whenGrammarSettled(), true);
      assert.equal(editor.lineTextForBufferRow(row), "  ");
    }
  });
}

it(`can indent properly in a multi-cursor environment without auto-indenting large ranges of the buffer`, async (t) => {
  const grammar = createGrammar(javascript);

  assert.equal(editor.getUndoGroupingInterval(), 300);

  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ["{"] @indent
        ["}"] @dedent
      `,
  );

  const languageMode = new TreeSitterLanguageMode({
    grammars: lumine.grammars,
    grammar,
    buffer,
  });
  t.mock.method(languageMode, "suggestedIndentForBufferRows");
  buffer.setLanguageMode(languageMode);
  await languageMode.ready;

  // No spaces after the `{`s in these examples so that we can more easily
  // compare expected output to actual output.
  buffer.setText(dedent`
        function test () {return }

        function test () {return }

        function test () {return }
      `);

  assert.equal(languageMode.suggestedIndentForBufferRows.mock.callCount(), 0);

  editor.setCursorBufferPosition([0, 18]);
  editor.addCursorAtBufferPosition([2, 18]);
  editor.addCursorAtBufferPosition([4, 18]);

  editor.insertNewline({
    autoIndent: true,
    autoIndentNewline: true,
    autoDecreaseIndent: true,
  });

  await editor.whenGrammarSettled();

  assert.equal(
    buffer.getText(),
    dedent`
        function test () {
          return }

        function test () {
          return }

        function test () {
          return }
      `,
  );
});
