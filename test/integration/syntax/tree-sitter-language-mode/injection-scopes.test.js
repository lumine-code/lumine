const { it, beforeEach } = require("node:test");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  expectTokensToEqual,
  createInjectionGrammars,
  JSDOC_INJECTION_POINT,
  javascript,
  jsdoc,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
it("only covers scope boundaries in parent layers if a nested layer has a boundary at the same position", async () => {
  const jsdocGrammar = createGrammar(jsdoc);

  await jsdocGrammar.setQueryForTest("highlightsQuery", "");
  const { jsGrammar } = await createInjectionGrammars(createGrammar);

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(jsdocGrammar);

  editor.setGrammar(jsGrammar);
  editor.setText("/**\n*/\n{\n}");

  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  expectTokensToEqual(editor, [
    [{ text: "/**", scopes: ["comment"] }],
    [{ text: "*/", scopes: ["comment"] }],
    [{ text: "{", scopes: [] }],
    [{ text: "}", scopes: [] }],
  ]);
});

it("reports scopes from shallower layers when they are at the start or end of an injection", async () => {
  const jsdocGrammar = createGrammar(jsdoc);
  await jsdocGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ((ERROR) @comment.block.js
            (#is? test.root true))
          (document) @comment.block.js

          (tag_name) @storage.type.class.jsdoc
        `,
  );

  const jsGrammar = createGrammar(javascript);
  jsGrammar.addInjectionPoint(JSDOC_INJECTION_POINT);
  await jsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          ["{" "}"] @punctuation.brace
        `,
  );

  lumine.grammars.addGrammar(jsGrammar);
  lumine.grammars.addGrammar(jsdocGrammar);

  editor.setGrammar(jsGrammar);
  editor.setText("/** @babel */\n{\n}");
  let languageMode = buffer.getLanguageMode();
  if (languageMode.ready) {
    await languageMode.ready;
    await languageMode.nextTransaction;
  }
  expectTokensToEqual(editor, [
    [
      { text: "/** ", scopes: ["comment block js"] },
      {
        text: "@babel",
        scopes: ["comment block js", "storage type class jsdoc"],
      },
      {
        text: " */",
        scopes: ["comment block js"],
      },
    ],
    [
      {
        text: "{",
        scopes: ["punctuation brace"],
      },
    ],
    [
      {
        text: "}",
        scopes: ["punctuation brace"],
      },
    ],
  ]);
});

it("respects the `includeChildren` property of injection points", async () => {
  const selfInjectingJsGrammar = createGrammar(javascript);

  lumine.grammars.addInjectionPoint("source.js", {
    type: "call_expression",
    language() {
      return "javascript";
    },
    content(node) {
      return node.lastChild;
    },
    includeChildren: true,
    languageScope: null,
    coverShallowerScopes: true,
  });

  await selfInjectingJsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          (call_expression
            function: (identifier) @macro
            (#set! capture.final true))

          (call_expression
            function: (member_expression
              property: (property_identifier) @function)
              (#set! capture.final true))

          ((property_identifier) @property
            (#set! capture.final true))

          ((identifier) @variable
            (#set! capture.shy true))
        `,
  );

  lumine.grammars.addGrammar(selfInjectingJsGrammar);

  // Call within another call.
  buffer.setText("assertEq(a.b.c(), vec(d.e())); f.g();");

  const languageMode = attachLanguageMode(buffer, selfInjectingJsGrammar);
  await languageMode.ready;

  // There should not be duplicate scopes due to the root layer
  // and for the injected javascript layer.
  expectTokensToEqual(editor, [
    [
      { text: "assertEq", scopes: ["macro"] },
      { text: "(", scopes: [] },
      { text: "a", scopes: ["variable"] },
      { text: ".", scopes: [] },
      { text: "b", scopes: ["property"] },
      { text: ".", scopes: [] },
      { text: "c", scopes: ["function"] },
      { text: "(), ", scopes: [] },
      { text: "vec", scopes: ["macro"] },
      { text: "(", scopes: [] },
      { text: "d", scopes: ["variable"] },
      { text: ".", scopes: [] },
      { text: "e", scopes: ["function"] },
      { text: "())); ", scopes: [] },
      { text: "f", scopes: ["variable"] },
      { text: ".", scopes: [] },
      { text: "g", scopes: ["function"] },
      { text: "();", scopes: [] },
    ],
  ]);
});
