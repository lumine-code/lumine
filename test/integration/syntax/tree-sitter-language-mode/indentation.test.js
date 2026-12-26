const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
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
it("interprets @indent and @dedent captures", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "indentsQuery",
    `
        "if" @indent
        "else" @dedent
      `,
  );

  const originalText = "if (foo)";
  buffer.setText(originalText);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  editor.setCursorBufferPosition([0, 8]);
  editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
  await new Promise(process.nextTick);

  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(1, 2)");

  editor.insertText('console.log("bar");\n', { autoIndent: true, autoIndentNewline: true });

  editor.insertText("else", { autoIndent: true });
  await new Promise(process.nextTick);

  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(2, 4)");

  editor.undo();
  editor.undo();
  editor.undo();

  assert.deepEqual(buffer.getText(), originalText);
});

it("honors refuted indentation predicates", async () => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ("if" @indent
          (#is-not? indent.matchesComparisonRow startPosition))
      `,
  );
  buffer.setText("if (foo)");
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  editor.setCursorBufferPosition([0, 8]);
  editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
  assert.equal(await editor.whenGrammarSettled(), true);

  assert.deepEqual(editor.getLastCursor().getBufferPosition()?.serialize(), [1, 0]);
});

it("allows @dedents to cancel out @indents when appropriate", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        "{" @indent
        "}" @dedent
      `,
  );

  buffer.setText("if (foo) { bar(); }");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  editor.setCursorBufferPosition([0, 19]);
  editor.insertText("\n", { autoIndentNewline: true });
  assert.equal(await editor.whenGrammarSettled(), true);
  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(1, 0)");

  // a } that comes before a { should not cancel it out.
  buffer.setText("} else if (foo) {");
  editor.setCursorBufferPosition([0, 17]);
  assert.equal(await editor.whenGrammarSettled(), true);
  editor.insertText("\n", { autoIndent: true, autoIndentNewline: true });
  assert.equal(await editor.whenGrammarSettled(), true);

  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(1, 2)");
});

it("allows @dedent.next to decrease the indent of the next line before any typing takes place", async () => {
  const grammar = createGrammar(javascript);

  // Pretend we're in a universe where lines after comments should be
  // dedented.
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        (comment) @dedent.next
      `,
  );

  buffer.setText("  // lorem ipsum");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  editor.setCursorBufferPosition([0, 14]);
  editor.insertText("\n", { autoIndentNewline: true });
  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(1, 0)");
});

it("allows @match.next to decrease the indent of the next line before any typing takes place", async () => {
  const grammar = createGrammar(javascript);

  // When the comparison row contains the end of a lexical declaration, we
  // want the next line to match the indentation of whichever line _began_
  // that lexical declaration. (But for this test we'll add an offset of 1
  // so we can be sure we're not just defaulting to column 0 for some other
  // reason.)
  await grammar.setQueryForTest(
    "indentsQuery",
    scm`
        ((lexical_declaration) @match.next
          (#is? indent.matchesComparisonRow endPosition)
          (#set! indent.match startPosition)
          (#set! indent.offset 1)
        )
      `,
  );

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  buffer.setText(dedent`
        let foo = longMethodWithArguments(1, 2, 3, 4, 5,
                    6, 7, 8);
      `);

  assert.equal(await editor.whenGrammarSettled(), true);

  editor.setCursorBufferPosition([1, 21]);
  editor.insertText("\n", { autoIndentNewline: true });
  assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(2, 2)");
});

for (const [title, query] of [
  [
    "resolves @match captures",
    scm`
        (template_string
          "\`" @match
          (#is? test.last true)
          (#set! indent.matchIndentOf parent.firstChild.startPosition))
      `,
  ],
  [
    "prefers a @match capture even if a @dedent matches first",
    scm`
        (template_string
          "\`" @dedent @match
          (#is? test.last true)
          (#set! indent.match parent.firstChild.startPosition))
      `,
  ],
]) {
  it(title, async () => {
    const grammar = createGrammar(javascript);
    await grammar.setQueryForTest("indentsQuery", query);
    buffer.setText(dedent`
        \`
                  this is a ridiculous amount of indentation
      `);

    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    await languageMode.atGrammarSettlement();

    editor.setCursorBufferPosition([1, 52]);
    editor.getLastCursor().moveToEndOfLine();
    editor.insertText("\n", { autoDecreaseIndent: true, autoIndentNewline: true });
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(2, 10)");

    editor.insertText("`", { autoIndent: true, autoDecreaseIndent: true });
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(editor.getLastCursor().getBufferPosition().toString(), "(2, 1)");
  });
}
