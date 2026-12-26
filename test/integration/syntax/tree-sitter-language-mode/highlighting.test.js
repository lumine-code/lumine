const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const { Point } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  expectTokensToEqual,
  javascript,
  python,
  cLanguage,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
it("honors an explicit highlight query end row of zero", async (t) => {
  const grammar = createGrammar(javascript);
  buffer.setText("first\nsecond");
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  const rootLayer = languageMode.rootLanguageLayer;
  const buildLayerHighlightIterator = rootLayer.buildHighlightIterator.bind(rootLayer);
  const endRows = [];
  t.mock.method(rootLayer, "buildHighlightIterator", () => {
    const iterator = buildLayerHighlightIterator();
    const seek = iterator.seek.bind(iterator);
    iterator.seek = (start, endRow) => {
      endRows.push(endRow);
      return seek(start, endRow);
    };
    return iterator;
  });

  languageMode.buildHighlightIterator().seek(Point(0, 0), 0);
  assert.deepEqual(endRows, [0]);
});

it("queries a comment-heavy CRLF viewport once", async (t) => {
  const grammar = createGrammar(python, { injectionNames: ["py", "python"] });
  await grammar.setQueryForTest("highlightsQuery", "(comment) @comment");
  buffer.setText(Array.from({ length: 72 }, (_, row) => `value_${row} = 1 # comment`).join("\r\n"));
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  const buildHighlightIterator = languageMode.buildPresentationHighlightIterator.bind(languageMode);
  const seekCalls = [];
  t.mock.method(languageMode, "buildPresentationHighlightIterator", () => {
    const iterator = buildHighlightIterator();
    const seek = iterator.seek.bind(iterator);
    iterator.seek = (start, endRow) => {
      seekCalls.push({ start: Point(start.row, start.column), endRow });
      return seek(start, endRow);
    };
    return iterator;
  });

  assert.equal(editor.displayLayer.getScreenLines(0, 72).length, 72);
  assert.deepEqual(seekCalls, [{ start: Point(0, 0), endRow: 71 }]);
});

it("reuses a scope descriptor at the same point until highlighting changes", async (t) => {
  const grammar = createGrammar(javascript);
  buffer.setText("const value = 1;");
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  t.mock.method(languageMode, "buildHighlightIterator");

  const first = languageMode.scopeDescriptorForPosition([0, 7]);
  const second = languageMode.scopeDescriptorForPosition([0, 7]);
  assert.equal(second, first);
  assert.equal(languageMode.buildHighlightIterator.mock.callCount(), 1);

  buffer.setTextInRange(
    [
      [0, 6],
      [0, 11],
    ],
    "other",
  );
  await languageMode.atTransactionEnd();
  languageMode.scopeDescriptorForPosition([0, 7]);
  assert.equal(languageMode.buildHighlightIterator.mock.callCount(), 2);
});

it("applies the most specific scope mapping to each node in the syntax tree", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (member_expression object: (identifier) @support)

        (call_expression
          function: (identifier) @support)

        (assignment_expression
          left: (member_expression
            property: (property_identifier) @variable))

        ["="] @keyword

        ["." "(" ")" ";"] @punctuation
      `,
  );

  buffer.setText("aa.bbb = cc(d.eee());");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [
      { text: "aa", scopes: ["support"] },
      { text: ".", scopes: ["punctuation"] },
      { text: "bbb", scopes: ["variable"] },
      { text: " ", scopes: [] },
      { text: "=", scopes: ["keyword"] },
      { text: " ", scopes: [] },
      { text: "cc", scopes: ["support"] },
      { text: "(", scopes: ["punctuation"] },
      { text: "d", scopes: ["support"] },
      { text: ".", scopes: ["punctuation"] },
      { text: "eee", scopes: [] },
      { text: "(", scopes: ["punctuation"] },
      { text: ")", scopes: ["punctuation"] },
      { text: ")", scopes: ["punctuation"] },
      { text: ";", scopes: ["punctuation"] },
    ],
  ]);
});

it("can start or end multiple scopes at the same position", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (member_expression object: (identifier) @support)

        (call_expression
          function: (identifier) @call)

        (call_expression
          function: (member_expression
            property: (property_identifier) @call))

        (assignment_expression left: (identifier) @variable)
        (assignment_expression
          left: (member_expression
            property: (property_identifier) @variable))

        (member_expression object: (identifier) @object
          property: (_) @member)

        "(" @open-paren
        ")" @close-paren
      `,
  );

  buffer.setText("a = bb.ccc();");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [
      { text: "a", scopes: ["variable"] },
      { text: " = ", scopes: [] },
      { text: "bb", scopes: ["support", "object"] },
      { text: ".", scopes: [] },
      { text: "ccc", scopes: ["call", "member"] },
      { text: "(", scopes: ["open-paren"] },
      { text: ")", scopes: ["close-paren"] },
      { text: ";", scopes: [] },
    ],
  ]);
});

it("can resume highlighting on a line that starts with whitespace", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (member_expression object: (_) @variable)

        (call_expression
          (member_expression property: (_) @function))
      `,
  );

  buffer.setText("a\n  .b();");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [{ text: "a", scopes: ["variable"] }],
    [
      { text: "  ", scopes: ["leading-whitespace"] },
      { text: ".", scopes: [] },
      { text: "b", scopes: ["function"] },
      { text: "();", scopes: [] },
    ],
  ]);
});

it("correctly skips over tokens with zero size", async () => {
  const grammar = createGrammar(cLanguage);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (primitive_type) @storage
        (declaration declarator: (identifier) @variable)
        (function_declarator declarator: (identifier) @entity)
      `,
  );
  buffer.setText("int main() {\n  int a\n  int b;\n}");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();
  // editor.displayLayer.getScreenLines(0, Infinity);

  assert.equal(
    languageMode.tree.rootNode.descendantForPosition(Point(1, 2), Point(1, 6)).toString(),
    "(declaration type: (primitive_type)" + ' declarator: (identifier) (MISSING ";"))',
  );

  languageMode.emitRangeUpdate(buffer.getRange());

  expectTokensToEqual(editor, [
    [
      { text: "int", scopes: ["storage"] },
      { text: " ", scopes: [] },
      { text: "main", scopes: ["entity"] },
      { text: "() {", scopes: [] },
    ],
    [
      { text: "  ", scopes: ["leading-whitespace"] },
      { text: "int", scopes: ["storage"] },
      { text: " ", scopes: [] },
      { text: "a", scopes: ["variable"] },
    ],
    [
      { text: "  ", scopes: ["leading-whitespace"] },
      { text: "int", scopes: ["storage"] },
      { text: " ", scopes: [] },
      { text: "b", scopes: ["variable"] },
      { text: ";", scopes: [] },
    ],
    [{ text: "}", scopes: [] }],
  ]);
});

it("updates lines' highlighting when they are affected by distant changes", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (call_expression (identifier) @function)
        (property_identifier) @member
      `,
  );

  buffer.setText("a(\nb,\nc\n");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  // missing closing paren
  expectTokensToEqual(editor, [
    [{ text: "a(", scopes: [] }],
    [{ text: "b,", scopes: [] }],
    [{ text: "c", scopes: [] }],
    [],
  ]);

  buffer.append(")");

  await languageMode.nextTransaction;

  expectTokensToEqual(editor, [
    [
      { text: "a", scopes: ["function"] },
      { text: "(", scopes: [] },
    ],
    [{ text: "b,", scopes: [] }],
    [{ text: "c", scopes: [] }],
    [{ text: ")", scopes: [] }],
  ]);
});

it("updates the range of the current node in the tree when highlight.invalidateOnChange is set", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        ((template_string) @lorem
          (#match? @lorem "lorem")
          (#set! highlight.invalidateOnChange true))
        ((template_string) @ipsum
          (#not-match? @ipsum "lorem")
          (#set! highlight.invalidateOnChange true))
      `,
  );

  buffer.setText(dedent`\`


        lore


      \``);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [{ text: "`", scopes: ["ipsum"] }],
    [],
    [],
    [
      { text: "  ", scopes: ["ipsum", "leading-whitespace"] },
      { text: "lore", scopes: ["ipsum"] },
    ],
    [],
    [],
    [{ text: "`", scopes: ["ipsum"] }],
  ]);

  editor.setCursorBufferPosition([3, 6]);
  editor.insertText("m");

  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [{ text: "`", scopes: ["lorem"] }],
    [],
    [],
    [
      { text: "  ", scopes: ["lorem", "leading-whitespace"] },
      { text: "lorem", scopes: ["lorem"] },
    ],
    [],
    [],
    [{ text: "`", scopes: ["lorem"] }],
  ]);
});

it("rebases invalidateOnChange coverage when one transaction moves and edits a captured node", async (t) => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        ((template_string) @before (#not-match? @before "lorem") (#set! highlight.invalidateOnChange true))
        ((template_string) @after (#match? @after "lorem") (#set! highlight.invalidateOnChange true))
      `,
  );
  buffer.setText(["`", ...Array(100).fill(""), "lore", ...Array(100).fill(""), "`"].join("\n"));
  const mode = attachLanguageMode(buffer, grammar);
  await mode.atGrammarSettlement();
  editor.displayLayer.getScreenLines(0, 10);
  const updates = t.mock.method(mode, "emitRangeUpdate");
  buffer.transact(() => {
    buffer.insert([0, 0], "\n".repeat(80));
    buffer.insert([181, 4], "m");
  });
  await mode.atGrammarSettlement();
  assert.equal(
    globalThis.callArgs(updates).some(([range]) => range.start.row <= 80 && range.end.row >= 282),
    true,
  );
});

it("handles edits after tokens that end between CR and LF characters (regression)", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (comment) @comment
        (string) @string
        (property_identifier) @property
      `,
  );

  buffer.setText(["// abc", "", 'a("b").c'].join("\r\n"));

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [{ text: "// abc", scopes: ["comment"] }],
    [],
    [
      { text: "a(", scopes: [] },
      { text: '"b"', scopes: ["string"] },
      { text: ").", scopes: [] },
      { text: "c", scopes: ["property"] },
    ],
  ]);

  buffer.insert([2, 0], "  ");

  await languageMode.nextTransaction;

  expectTokensToEqual(editor, [
    [{ text: "// abc", scopes: ["comment"] }],
    [],
    [
      { text: "  ", scopes: ["leading-whitespace"] },
      { text: "a(", scopes: [] },
      { text: '"b"', scopes: ["string"] },
      { text: ").", scopes: [] },
      { text: "c", scopes: ["property"] },
    ],
  ]);
});

it("handles multi-line nodes with children on different lines (regression)", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (template_string) @string
        ["\${" "}"] @interpolation
      `,
  );

  buffer.setText("`\na${1}\nb${2}\n`;");

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [{ text: "`", scopes: ["string"] }],
    [
      { text: "a", scopes: ["string"] },
      { text: "${", scopes: ["string", "interpolation"] },
      { text: "1", scopes: ["string"] },
      { text: "}", scopes: ["string", "interpolation"] },
    ],
    [
      { text: "b", scopes: ["string"] },
      { text: "${", scopes: ["string", "interpolation"] },
      { text: "2", scopes: ["string"] },
      { text: "}", scopes: ["string", "interpolation"] },
    ],
    [
      { text: "`", scopes: ["string"] },
      { text: ";", scopes: [] },
    ],
  ]);
});

it("handles folds inside of highlighted tokens", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (comment) @comment
        (call_expression (identifier) @function)
      `,
  );

  buffer.setText(dedent`
        /*
         * Hello
         */

        hello();
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  editor.foldBufferRange([
    [0, 2],
    [2, 0],
  ]);

  expectTokensToEqual(editor, [
    [
      { text: "/*", scopes: ["comment"] },
      { text: "…", scopes: ["fold-marker"] },
      { text: " */", scopes: ["comment"] },
    ],
    [],
    [
      { text: "hello", scopes: ["function"] },
      { text: "();", scopes: [] },
    ],
  ]);
});

it("applies regex match rules when specified", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        ((identifier) @global
          (#match? @global "^(exports|document|window|global)$"))

        ((identifier) @constant
          (#match? @constant "^[A-Z_]+$")
          (#set! capture.final true))

        ((identifier) @constructor
          (#match? @constructor "^[A-Z]"))

        ((identifier) @variable
          (#set! capture.shy true))
      `,
  );
  buffer.setText(`exports.object = Class(SOME_CONSTANT, x)`);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [
      { text: "exports", scopes: ["global"] },
      { text: ".object = ", scopes: [] },
      { text: "Class", scopes: ["constructor"] },
      { text: "(", scopes: [] },
      { text: "SOME_CONSTANT", scopes: ["constant"] },
      { text: ", ", scopes: [] },
      { text: "x", scopes: ["variable"] },
      { text: ")", scopes: [] },
    ],
  ]);
});

it("handles nodes that start before their first child and end after their last child", async () => {
  const grammar = createGrammar(python, { injectionNames: ["py", "python"] });

  await grammar.setQueryForTest(
    "highlightsQuery",
    `
        (string) @string
        (interpolation) @embedded
        ["{" "}"] @punctuation
      `,
  );

  // The interpolation node `{d}` has one named child, the identifier `d`,
  // and that child starts later and ends earlier than the interpolation.
  buffer.setText('a = f"bc{d}ef"');

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  await languageMode.atGrammarSettlement();

  expectTokensToEqual(editor, [
    [
      { text: "a = ", scopes: [] },
      { text: 'f"bc', scopes: ["string"] },
      { text: "{", scopes: ["string", "embedded", "punctuation"] },
      { text: "d", scopes: ["string", "embedded"] },
      { text: "}", scopes: ["string", "embedded", "punctuation"] },
      { text: 'ef"', scopes: ["string"] },
    ],
  ]);
});
